'use strict';
// A teacher who paid must get the plan (also after an old recurring subscription ended), and a payment PayPal is still processing must
// wait for PayPal's answer instead of being locked for review. In-memory database and a fake PayPal client only.
Object.assign(process.env, { NODE_ENV: 'test', PAYMENT_PROVIDER: 'paypal', PAYPAL_ENV: 'sandbox', FRONTEND_URL: 'http://localhost:4200',
  JWT_SECRET: 'paid-plan-recovery-in-memory-test-secret', GCE_METADATA_DISABLED: 'true',
  PAYPAL_SANDBOX_WEBHOOK_ID: 'WH-TEST', PAYPAL_SANDBOX_PLAN_ESSENTIAL_MONTHLY: 'P-ESSENTIAL-MONTHLY' });
require('./helpers/phase1Setup');
const mockPayPal = { createOrder: jest.fn(), captureOrder: jest.fn(), getOrder: jest.fn(), getCapture: jest.fn(), verifyWebhookSignature: jest.fn() };
jest.mock('../src/services/paypal/paypalClient.service', () => ({
  PayPalClient: jest.fn(() => mockPayPal), PayPalApiError: class PayPalApiError extends Error {}
}));
const crypto = require('crypto');
const request = require('supertest');
const app = require('../src/app');
const { signTestJwt } = require('./helpers/auth');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const [Plan, User, Entitlement, Attempt, Promo, Usage, Wallet, Account, Quote, ProviderEvent, Audit] = ['Plan', 'user.model', 'PlanEntitlement',
  'PaymentPurchaseAttempt', 'PromoCode', 'PromoUsage', 'CreditWallet', 'BillingAccount', 'BillingQuote', 'PaymentProviderEvent', 'AdminAuditLog']
  .map(name => require(`../src/models/${name}`));
const Billing = require('../src/services/planBilling.service');
const Promos = require('../src/services/promoCode.service');
const Purchase = require('../src/services/paypal/paypalPlanPurchase.service');
const Terms = require('../src/services/planEntitlement.service');
const Credits = require('../src/services/credit.service');
const { ensureActivePlan } = require('../src/middlewares/usage.middleware');
jest.setTimeout(60000);

const DAY = 86400000;
let free, essential, pro, user, admin, orders;
const fresh = () => User.findById(user._id);
const attemptOf = attemptId => Attempt.findOne({ attemptId });
const slot = async () => (await Account.findOne({ userId: user._id }))?.pendingAttempt || null;

/** A fake PayPal order for this attempt; `state` can be changed to what PayPal reports later. */
function order(attemptId, amount, state = {}) {
  const o = { capture: 'COMPLETED', amount, currency: 'USD', customId: `paypal-plan:${attemptId}`, refunded: null, ...state };
  o.id = `ORDER-${attemptId}`; o.captureId = `CAP-${attemptId}`; orders.set(o.id, o); return o;
}
const orderBody = o => ({ id: o.id, status: 'COMPLETED', purchase_units: [{ reference_id: o.customId.split(':')[1], custom_id: o.customId,
  amount: { value: o.amount, currency_code: o.currency }, payments: { captures: [{ id: o.captureId, status: o.capture,
    amount: { value: o.amount, currency_code: o.currency } }] } }] });
async function pay(planSlug = 'essential', state = {}, options = {}) {
  const quote = await Billing.createQuote({ userId: user._id, planSlug, billingPeriod: 'monthly', promoCode: options.promoCode });
  const attemptId = crypto.randomUUID(); const paypal = order(attemptId, quote.finalAmount, state);
  await Purchase.createOrder({ user: await fresh(), planSlug, billingPeriod: 'monthly', quoteId: quote.quoteId, attemptId, client: mockPayPal });
  let result, error;
  try { result = await Purchase.captureOrder({ user: await fresh(), attemptId, client: mockPayPal }); } catch (cause) { error = cause; }
  return { attemptId, paypal, result, error, quote };
}
const send = (type, paypal, id = crypto.randomUUID()) => request(app).post('/api/webhooks/paypal').set({ 'paypal-auth-algo': 'a', 'paypal-cert-url': 'c',
  'paypal-transmission-id': 't', 'paypal-transmission-sig': 's', 'paypal-transmission-time': 'now' }).send({ id, event_type: type,
  resource: { id: paypal.captureId, supplementary_data: { related_ids: { order_id: paypal.id } } } });
async function currentTerm(plan, startsAt, endsAt) {
  const id = crypto.randomUUID();
  const payment = await Attempt.create({ userId: user._id, provider: 'paypal', providerEnvironment: 'sandbox', purpose: 'plan_purchase', attemptId: id,
    planSlug: plan.slug, billingPeriod: 'monthly', expectedAmount: '10.00', currency: 'USD', status: 'fulfilled', providerCaptureId: `OLD-${id}`,
    createRequestId: id, captureRequestId: id });
  await User.updateOne({ _id: user._id }, { $set: { plan: plan._id, planStartedAt: startsAt, planExpiresAt: endsAt } });
  return Entitlement.create({ userId: user._id, planId: plan._id, planSlug: plan.slug, source: 'paypal', status: 'active', billingPeriod: 'monthly',
    startsAt, endsAt, paymentAttemptId: payment._id, providerCaptureId: payment.providerCaptureId });
}
/** The running term ends naturally while the payment is still pending (what the clock and the worker do). */
async function endTermWhilePending(attemptId, term) {
  const endsAt = term.endsAt; const later = new Date(endsAt.getTime() + 1000);
  jest.useFakeTimers({ now: later, doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'hrtime', 'performance', 'queueMicrotask'] });
  await Terms.processExpiriesAndReminders(new Date());
  expect((await Entitlement.findById(term._id)).status).toBe('expired');
  return later;
}

beforeAll(async () => { await connectInMemoryMongo({ replicaSet: true });
  await Promise.all([Plan, User, Entitlement, Attempt, Promo, Usage, Wallet, Account, Quote, ProviderEvent, Audit].map(model => model.init())); });
afterAll(disconnectInMemoryMongo);
afterEach(() => jest.useRealTimers());
beforeEach(async () => {
  await clearDatabase(); jest.clearAllMocks(); orders = new Map();
  mockPayPal.verifyWebhookSignature.mockResolvedValue({ verification_status: 'SUCCESS' });
  mockPayPal.createOrder.mockImplementation(async body => { const id = `ORDER-${body.purchase_units[0].reference_id}`;
    return { id, links: [{ rel: 'approve', method: 'GET', href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}` }] }; });
  mockPayPal.captureOrder.mockImplementation(async id => orderBody(orders.get(id)));
  mockPayPal.getOrder.mockImplementation(async id => orderBody(orders.get(id)));
  mockPayPal.getCapture.mockImplementation(async id => { const o = [...orders.values()].find(item => item.captureId === id);
    return { id, status: o.capture, amount: { value: o.amount, currency_code: o.currency },
      ...(o.refunded ? { seller_receivable_breakdown: { total_refunded_amount: { value: o.refunded, currency_code: o.currency } } } : {}) }; });
  free = await Plan.create({ name: 'Free', slug: 'free', price: 0, currency: 'USD', features: { essayAnalysesPerMonth: 30 } });
  essential = await Plan.create({ name: 'Essential', slug: 'essential', price: 10, annualPrice: 100, currency: 'USD', billingInterval: 'month',
    features: { essayAnalysesPerMonth: 100 } });
  pro = await Plan.create({ name: 'Pro', slug: 'pro', price: 20, annualPrice: 200, currency: 'USD', billingInterval: 'month',
    features: { essayAnalysesPerMonth: 200 } });
  user = await User.create({ firebaseUid: 'teacher', email: 'teacher@example.test', role: 'teacher', plan: free._id });
  admin = await User.create({ firebaseUid: 'admin', email: 'admin@example.test', role: 'admin' });
});

describe('a paid term counts after an old recurring subscription ended', () => {
  const recurring = (status, periodEnd) => User.updateOne({ _id: user._id }, { $set: { paypalSubscriptionId: 'I-OLD', paypalPlanId: 'P-ESSENTIAL-MONTHLY',
    paypalSubscriptionStatus: status, paypalCurrentPeriodEnd: periodEnd } });

  test.each(['EXPIRED', 'CANCELLED', 'FAILED'])('%s subscription, then a prepaid purchase: the paid plan and its credits', async status => {
    await recurring(status, new Date(Date.now() - DAY));
    expect((await ensureActivePlan(await fresh())).slug).toBe('free');
    const { result } = await pay('pro');
    expect(result.fulfilled).toBe(true);
    expect((await ensureActivePlan(await fresh())).slug).toBe('pro');
    expect((await Credits.getOrCreateWallet(user._id)).wallet).toMatchObject({ monthlyCredits: 200, allowanceKind: 'monthly' });
    const stored = await fresh();
    expect(String(stored.plan)).toBe(String(pro._id));
    expect(stored.planExpiresAt).toEqual((await Entitlement.findOne({ userId: user._id })).endsAt);
  });
  test('a teacher already stored on Free gets the running term back on the next request', async () => {
    await currentTerm(pro, new Date(Date.now() - DAY), new Date(Date.now() + 20 * DAY));
    await recurring('EXPIRED', new Date(Date.now() - 5 * DAY));
    await User.updateOne({ _id: user._id }, { $set: { plan: free._id, planExpiresAt: null } });
    expect((await ensureActivePlan(await fresh())).slug).toBe('pro');
  });
  test('the paid term still ends: Free afterwards', async () => {
    await currentTerm(pro, new Date(Date.now() - 31 * DAY), new Date(Date.now() - DAY));
    await recurring('EXPIRED', new Date(Date.now() - 40 * DAY));
    expect((await ensureActivePlan(await fresh())).slug).toBe('free');
  });
  test('a refunded term gives nothing', async () => {
    const term = await currentTerm(pro, new Date(Date.now() - DAY), new Date(Date.now() + 20 * DAY));
    await Entitlement.updateOne({ _id: term._id }, { $set: { status: 'refunded' } });
    await recurring('EXPIRED', new Date(Date.now() - 40 * DAY));
    expect((await ensureActivePlan(await fresh())).slug).toBe('free');
  });
  test.each([['ACTIVE', DAY], ['CANCELLED', 10 * DAY]])('%s and paid up: the recurring plan stays first', async (status, ahead) => {
    await currentTerm(pro, new Date(Date.now() - DAY), new Date(Date.now() + 20 * DAY));
    await recurring(status, new Date(Date.now() + ahead));
    expect((await ensureActivePlan(await fresh())).slug).toBe('essential');
  });
});

describe('a payment PayPal is still processing', () => {
  test('waits: no plan, not under review, not cancellable, no second checkout, no second charge', async () => {
    const { attemptId, result, error } = await pay('essential', { capture: 'PENDING' });
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ status: 'capturing', fulfilled: false, failureCode: 'PAYPAL_CAPTURE_PENDING' });
    expect(result.message).toContain('Do not pay again');
    expect(await Entitlement.countDocuments()).toBe(0);
    expect((await ensureActivePlan(await fresh())).slug).toBe('free');
    await expect(Purchase.cancel({ user, attemptId })).rejects.toMatchObject({ code: 'BILLING_RECONCILIATION_REQUIRED' });
    await expect(pay('essential')).rejects.toMatchObject({ code: 'BILLING_CHECKOUT_PENDING' });
    await Attempt.updateOne({ attemptId }, { $set: { checkoutExpiresAt: new Date(0) } });
    await Billing.expireReservations();
    expect((await attemptOf(attemptId)).status).toBe('capturing');
    expect((await Purchase.captureOrder({ user, attemptId, client: mockPayPal })).failureCode).toBe('PAYPAL_CAPTURE_PENDING');
    expect(mockPayPal.captureOrder).toHaveBeenCalledTimes(1);
  });
  test('completed later: exactly one plan, starting when the money arrived, promo used once', async () => {
    await Billing.transaction(session => Promos.save({ code: 'SAVE20', active: true, discountType: 'PERCENT', discountValue: '20', currency: 'USD', plans: [],
      billingPeriods: [], totalLimit: null, perUserLimit: null }, admin._id, null, session));
    const { attemptId, paypal } = await pay('essential', { capture: 'PENDING' }, { promoCode: 'SAVE20' });
    expect(await Promo.findOne()).toMatchObject({ allocated: 1, consumed: 0 });
    const before = Date.now(); paypal.capture = 'COMPLETED';
    const replies = await Promise.all([send('PAYMENT.CAPTURE.COMPLETED', paypal), send('PAYMENT.CAPTURE.COMPLETED', paypal)]);
    expect(replies.some(reply => reply.status === 200)).toBe(true);
    expect((await send('PAYMENT.CAPTURE.COMPLETED', paypal)).status).toBe(200);
    const terms = await Entitlement.find();
    expect(terms).toHaveLength(1);
    expect(terms[0]).toMatchObject({ planSlug: 'essential', status: 'active', paidAmount: '8.00' });
    expect(terms[0].startsAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(await Purchase.get({ user, attemptId })).toMatchObject({ status: 'fulfilled', fulfilled: true });
    expect((await Purchase.get({ user, attemptId })).failureCode).toBeUndefined();
    expect(await Promo.findOne()).toMatchObject({ allocated: 1, consumed: 1 });
    expect(await slot()).toBeNull();
    expect((await Credits.getOrCreateWallet(user._id)).wallet.monthlyCredits).toBe(100);
  });
  test('a completed event while PayPal still answers pending is retried, never lost', async () => {
    const { paypal } = await pay('essential', { capture: 'PENDING' }); const eventId = 'WH-EARLY';
    expect((await send('PAYMENT.CAPTURE.COMPLETED', paypal, eventId)).status).toBe(500);
    expect(await Entitlement.countDocuments()).toBe(0);
    paypal.capture = 'COMPLETED';
    expect((await send('PAYMENT.CAPTURE.COMPLETED', paypal, eventId)).status).toBe(200);
    expect(await Entitlement.countDocuments()).toBe(1);
  });
  test.each([['PAYMENT.CAPTURE.DENIED', 'DECLINED'], ['PAYMENT.CAPTURE.DECLINED', 'DECLINED'], ['PAYMENT.CAPTURE.DENIED', 'DENIED'],
    ['PAYMENT.CAPTURE.DECLINED', 'FAILED']])('%s (%s): no plan, promo and checkout released, the teacher can buy again', async (type, status) => {
    await Billing.transaction(session => Promos.save({ code: 'SAVE20', active: true, discountType: 'PERCENT', discountValue: '20', currency: 'USD', plans: [],
      billingPeriods: [], totalLimit: null, perUserLimit: 1 }, admin._id, null, session));
    const { attemptId, paypal } = await pay('essential', { capture: 'PENDING' }, { promoCode: 'SAVE20' });
    paypal.capture = status;
    expect((await send(type, paypal)).status).toBe(200); expect((await send(type, paypal)).status).toBe(200);
    expect(await Purchase.get({ user, attemptId })).toMatchObject({ status: 'cancelled', fulfilled: false, failureCode: 'PAYPAL_CAPTURE_DECLINED' });
    expect(await Entitlement.countDocuments()).toBe(0); expect(await slot()).toBeNull();
    expect(await Promo.findOne()).toMatchObject({ allocated: 0, consumed: 0 });
    expect((await pay('essential', {}, { promoCode: 'SAVE20' })).result.fulfilled).toBe(true);
  });
  test('a denied event is checked with PayPal: still pending is retried, nothing is released', async () => {
    const { attemptId, paypal } = await pay('essential', { capture: 'PENDING' });
    expect((await send('PAYMENT.CAPTURE.DENIED', paypal)).status).toBe(500);
    expect(await slot()).toBe(attemptId);
  });
  test('a payment declined at once releases the checkout and does not block an admin plan change', async () => {
    const { result } = await pay('essential', { capture: 'DECLINED' });
    expect(result).toMatchObject({ status: 'cancelled', failureCode: 'PAYPAL_CAPTURE_DECLINED' });
    const preview = await Billing.previewAdmin({ actor: admin._id, email: user.email, planSlug: 'pro', billingPeriod: 'monthly', reason: 'Support' });
    await Billing.assignAdmin({ actor: admin._id, quoteId: preview.quoteId, operationId: crypto.randomUUID() });
    expect((await ensureActivePlan(await fresh())).slug).toBe('pro');
  });
  test('refunded before it was granted: no plan, checkout released, a late completed event changes nothing', async () => {
    const { attemptId, paypal } = await pay('essential', { capture: 'PENDING' });
    Object.assign(paypal, { capture: 'REFUNDED', refunded: '10.00' });
    expect((await send('PAYMENT.CAPTURE.REFUNDED', paypal)).status).toBe(200);
    expect((await attemptOf(attemptId)).status).toBe('refunded'); expect(await slot()).toBeNull();
    paypal.capture = 'COMPLETED'; await send('PAYMENT.CAPTURE.COMPLETED', paypal);
    expect(await Entitlement.countDocuments()).toBe(0);
    expect((await pay('essential')).result.fulfilled).toBe(true);
  });
  test('a refund of a granted plan still ends it', async () => {
    const { paypal, attemptId } = await pay('essential'); Object.assign(paypal, { capture: 'REFUNDED', refunded: '10.00' });
    expect((await send('PAYMENT.CAPTURE.REFUNDED', paypal)).status).toBe(200);
    expect((await Entitlement.findOne()).status).toBe('refunded'); expect((await attemptOf(attemptId)).status).toBe('refunded');
    expect((await ensureActivePlan(await fresh())).slug).toBe('free');
  });
});

describe('never a plan without a completed payment that matches', () => {
  test.each([['amount', { amount: '1.00' }], ['currency', { currency: 'EUR' }], ['owner', { customId: 'paypal-plan:someone-else' }]])(
    'wrong %s goes to review, completed or pending', async (_name, wrong) => {
      const completed = await pay('essential', wrong);
      expect(completed.error).toBeDefined(); expect((await attemptOf(completed.attemptId)).status).toBe('review_required');
      await clearSlot();
      const pending = await pay('essential', { ...wrong, capture: 'PENDING' });
      expect(pending.error).toBeDefined(); expect((await attemptOf(pending.attemptId)).status).toBe('review_required');
      expect(await Entitlement.countDocuments()).toBe(0);
    });
  test.each([['amount', { amount: '1.00' }], ['currency', { currency: 'EUR' }], ['owner', { customId: 'paypal-plan:someone-else' }]])(
    'pending, then completed with another %s: review, no plan', async (_name, wrong) => {
      const { attemptId, paypal } = await pay('essential', { capture: 'PENDING' });
      Object.assign(paypal, wrong, { capture: 'COMPLETED' });
      expect((await send('PAYMENT.CAPTURE.COMPLETED', paypal)).status).not.toBe(200);
      expect((await attemptOf(attemptId)).status).toBe('review_required'); expect(await Entitlement.countDocuments()).toBe(0);
    });
  const clearSlot = () => Account.updateOne({ userId: user._id }, { $set: { pendingAttempt: null } });
});

describe('the account changes while the payment is pending', () => {
  const soon = () => [new Date(Date.now() - 29 * DAY), new Date(Date.now() + 5 * 60000)];

  test.each([['renewal', 'essential'], ['upgrade', 'pro']])('%s whose old term simply ended: the paid plan starts now', async (transition, slug) => {
    const term = await currentTerm(essential, ...soon());
    const { attemptId, paypal, quote } = await pay(slug, { capture: 'PENDING' });
    expect(quote.transition).toBe(transition);
    const later = await endTermWhilePending(attemptId, term);
    paypal.capture = 'COMPLETED';
    expect((await send('PAYMENT.CAPTURE.COMPLETED', paypal)).status).toBe(200);
    const granted = await Entitlement.findOne({ status: 'active' });
    expect(granted.planSlug).toBe(slug);
    expect(granted.startsAt.getTime()).toBeGreaterThanOrEqual(later.getTime());
    expect(await Entitlement.countDocuments()).toBe(2);
  });
  test('upgrade while the old term still runs replaces it', async () => {
    const term = await currentTerm(essential, new Date(Date.now() - DAY), new Date(Date.now() + 20 * DAY));
    const { paypal } = await pay('pro', { capture: 'PENDING' }); paypal.capture = 'COMPLETED';
    expect((await send('PAYMENT.CAPTURE.COMPLETED', paypal)).status).toBe(200);
    expect((await Entitlement.findById(term._id)).status).toBe('superseded');
    expect((await ensureActivePlan(await fresh())).slug).toBe('pro');
  });
  test('any other plan change goes to review and grants nothing', async () => {
    const { attemptId, paypal } = await pay('essential', { capture: 'PENDING' });
    await Entitlement.create({ userId: user._id, planId: pro._id, planSlug: 'pro', source: 'admin', status: 'active', billingPeriod: 'monthly',
      startsAt: new Date(), endsAt: new Date(Date.now() + 30 * DAY), adminOperationId: 'x' });
    paypal.capture = 'COMPLETED';
    expect((await send('PAYMENT.CAPTURE.COMPLETED', paypal)).status).toBe(500);
    expect((await attemptOf(attemptId)).status).toBe('review_required');
    expect(await Entitlement.countDocuments({ planSlug: 'essential' })).toBe(0);
  });
  test('the old term was refunded, not ended: review', async () => {
    const term = await currentTerm(essential, ...soon());
    const { attemptId, paypal } = await pay('essential', { capture: 'PENDING' });
    await Entitlement.updateOne({ _id: term._id }, { $set: { status: 'refunded' } }); paypal.capture = 'COMPLETED';
    await send('PAYMENT.CAPTURE.COMPLETED', paypal);
    expect((await attemptOf(attemptId)).status).toBe('review_required');
  });
});

test('the denied events of a credit pack are acknowledged and change nothing', async () => {
  const attemptId = crypto.randomUUID(); const paypal = order(attemptId, '4.99', { capture: 'DECLINED' });
  await Attempt.create({ userId: user._id, provider: 'paypal', providerEnvironment: 'sandbox', purpose: 'credit_pack', attemptId, packCode: 'SMALL', credits: 10,
    expectedAmount: '4.99', currency: 'USD', status: 'failed', failureClass: 'retryable', providerOrderId: paypal.id, createRequestId: 'a', captureRequestId: 'b' });
  for (const type of ['PAYMENT.CAPTURE.DENIED', 'PAYMENT.CAPTURE.DECLINED']) expect((await send(type, paypal)).status).toBe(200);
  expect(await attemptOf(attemptId)).toMatchObject({ status: 'failed' });
});

test('the webhook setup script registers exactly the events the server handles', () => {
  const { EVENTS } = require('../scripts/paypal/provisionSandboxWebhook');
  const { SUPPORTED } = require('../src/controllers/paypalWebhook.controller');
  expect([...EVENTS].sort()).toEqual([...SUPPORTED].sort());
  expect(EVENTS).toEqual(expect.arrayContaining(['PAYMENT.CAPTURE.DENIED', 'PAYMENT.CAPTURE.DECLINED']));
});
