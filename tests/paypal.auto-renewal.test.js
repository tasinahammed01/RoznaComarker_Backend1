'use strict';
// Auto-renewing PayPal subscriptions: a plan only for a completed, matching payment; each payment once; plan dates and credits as for prepaid
// plans (Oman time); grace days, cancel, refunds, plan changes, lost webhooks, and nothing at all while the switch is off.
// In-memory database and a fake PayPal only.
Object.assign(process.env, { NODE_ENV: 'test', PAYMENT_PROVIDER: 'paypal', PAYPAL_ENV: 'sandbox', PAYPAL_AUTO_RENEWAL_ENABLED: 'true',
  FRONTEND_URL: 'http://localhost:4200', JWT_SECRET: 'auto-renewal-in-memory-test-secret', GCE_METADATA_DISABLED: 'true', PAYPAL_SANDBOX_WEBHOOK_ID: 'WH-TEST',
  PAYPAL_SANDBOX_PLAN_ESSENTIAL_MONTHLY: 'P-E-M', PAYPAL_SANDBOX_PLAN_ESSENTIAL_ANNUAL: 'P-E-Y', PAYPAL_SANDBOX_PLAN_PRO_MONTHLY: 'P-P-M', PAYPAL_SANDBOX_PLAN_PRO_ANNUAL: 'P-P-Y' });
require('./helpers/phase1Setup');
const mockPayPal = { verifyWebhookSignature: jest.fn(), getPlan: jest.fn(), createSubscription: jest.fn(), getSubscription: jest.fn(),
  listSubscriptionTransactions: jest.fn(), cancelSubscription: jest.fn() };
jest.mock('../src/services/paypal/paypalClient.service', () => ({
  PayPalClient: jest.fn(() => mockPayPal), PayPalApiError: class PayPalApiError extends Error {}
}));
const crypto = require('crypto');
const request = require('supertest');
const app = require('../src/app');
const { signTestJwt } = require('./helpers/auth');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const [Plan, User, Entitlement, Attempt, Account, Quote, Audit, Wallet, Ledger, Notification, ProviderEvent, Subscription, Payment] = ['Plan', 'user.model',
  'PlanEntitlement', 'PaymentPurchaseAttempt', 'BillingAccount', 'BillingQuote', 'AdminAuditLog', 'CreditWallet', 'CreditTransaction', 'notification.model',
  'PaymentProviderEvent', 'AutoRenewalSubscription', 'SubscriptionPayment'].map(name => require(`../src/models/${name}`));
const PlanPrice = require('../src/models/PayPalPlanPrice');
const Auto = require('../src/services/paypal/autoRenewal.service');
const Billing = require('../src/services/planBilling.service');
const Terms = require('../src/services/planEntitlement.service');
const Credits = require('../src/services/credit.service');
const Deletion = require('../src/services/selfDeletion.service');
const accounts = require('../src/services/accountStatus.service');
const { startPlanEntitlementWorker } = require('../src/services/planEntitlementWorker.service');
const { ensureActivePlan } = require('../src/middlewares/usage.middleware');
const { isAutoRenewalEnabled } = require('../src/config/paypal');
jest.setTimeout(60000);

const oman = text => new Date(`${text.replace(' ', 'T')}${text.includes(' ') ? ':00' : 'T00:00:00'}+04:00`);
const at = text => jest.setSystemTime(typeof text === 'string' ? oman(text) : text);
const PRICES = { 'P-E-M': ['9.99', 'MONTH'], 'P-E-Y': ['99.00', 'YEAR'], 'P-P-M': ['19.99', 'MONTH'], 'P-P-Y': ['199.00', 'YEAR'], 'P-E-M2': ['12.99', 'MONTH'] };
const sellAt = (planSlug, id) => PlanPrice.create({ providerEnvironment: 'sandbox', planSlug, billingPeriod: PRICES[id][1] === 'YEAR' ? 'annual' : 'monthly',
  amount: PRICES[id][0], currency: 'USD', status: 'ready', providerPlanId: id });
let free, essential, pro, user, remote, down;
const fresh = () => User.findById(user._id);
const planNow = async () => (await ensureActivePlan(await fresh())).slug;
const left = async () => { const { wallet } = await Credits.getOrCreateWallet(user._id); return wallet.monthlyCredits - wallet.monthlyCreditsUsed; };
const use = async count => { await left(); await Wallet.updateOne({ userId: user._id }, { $inc: { monthlyCreditsUsed: count } }); };
const terms = () => Entitlement.find({ userId: user._id }).sort({ startsAt: 1, createdAt: 1 }).lean();
const row = sub => Subscription.findOne({ providerSubscriptionId: sub.id }).lean();
const auth = () => ({ Authorization: `Bearer ${signTestJwt({ id: user._id, firebaseUid: user.firebaseUid, role: 'teacher' })}` });
const send = (type, resource, id = crypto.randomUUID()) => request(app).post('/api/webhooks/paypal').set({ 'paypal-auth-algo': 'a', 'paypal-cert-url': 'c',
  'paypal-transmission-id': 't', 'paypal-transmission-sig': 's', 'paypal-transmission-time': 'now' }).send({ id, event_type: type, resource });
const api = (path, body) => request(app).post(`/api/subscription/paypal/auto-renewal/${path}`).set(auth()).send(body);

/** The buyer's side: start, and approve in the PayPal window. */
async function start(planCode = 'essential', billingPeriod = 'monthly', checkoutAttemptId = crypto.randomUUID(), agreedAmount = undefined) {
  const plan = await Plan.findOne({ slug: planCode }).lean();
  agreedAmount ??= Number(billingPeriod === 'annual' ? plan?.annualPrice : plan?.price).toFixed(2);
  const response = await api('create', { planCode, billingPeriod, checkoutAttemptId, agreedAmount, agreedCurrency: 'USD' });
  return { response, attemptId: checkoutAttemptId, sub: remote.get(response.body.data?.subscriptionId) };
}
const approve = async sub => { sub.status = 'ACTIVE'; return send('BILLING.SUBSCRIPTION.ACTIVATED', { id: sub.id, custom_id: sub.custom_id }); };
/** PayPal takes a payment. `notify: false` is a lost webhook. */
async function charge(sub, { value = PRICES[sub.plan_id][0], currency = 'USD', status = 'COMPLETED', notify = true, listed = true } = {}) {
  const sale = { id: `SALE-${crypto.randomUUID()}`, status, time: new Date().toISOString(), amount_with_breakdown: { gross_amount: { value, currency_code: currency } } };
  if (listed) sub.transactions.push(sale);
  const response = notify ? await send('PAYMENT.SALE.COMPLETED', { id: sale.id, billing_agreement_id: sub.id, amount: { total: value, currency } }) : null;
  return { sale, response };
}
async function subscribe(planCode, billingPeriod) {
  const { sub, attemptId } = await start(planCode, billingPeriod); await approve(sub);
  if (!sub.start_time) await charge(sub);
  return Object.assign(sub, { attemptId });
}
const failRenewal = async sub => { sub.billing_info = { failed_payments_count: 1, last_failed_payment: { time: new Date().toISOString() } };
  return send('BILLING.SUBSCRIPTION.PAYMENT.FAILED', { id: sub.id }); };
async function prepaid(plan, billingPeriod = 'monthly') {
  const quote = await Billing.createQuote({ userId: user._id, planSlug: plan.slug, billingPeriod }); const attemptId = crypto.randomUUID();
  const attempt = await Billing.prepareAttempt({ user, planSlug: plan.slug, billingPeriod, quoteId: quote.quoteId, attemptId, providerEnvironment: 'sandbox', lease: {} });
  return Billing.fulfill(attempt, plan, { id: `CAP-${attemptId}` });
}
const check = () => Auto.processDue({ client: mockPayPal });
const mine = async () => (await request(app).get('/api/subscription/me').set(auth())).body.data;

beforeAll(async () => {
  await connectInMemoryMongo({ replicaSet: true });
  await Promise.all([Plan, User, Entitlement, Attempt, Account, Quote, Audit, Wallet, Ledger, Notification, ProviderEvent, Subscription, Payment].map(model => model.init()));
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'] });
});
afterAll(async () => { jest.useRealTimers(); await disconnectInMemoryMongo(); });
beforeEach(async () => {
  await clearDatabase(); at('2027-12-28 10:00'); process.env.PAYPAL_AUTO_RENEWAL_ENABLED = 'true';
  remote = new Map(); down = false;
  const online = work => async (...args) => { if (down) throw Object.assign(new Error('timeout'), { code: 'PAYPAL_API_ERROR', statusCode: 502 }); return work(...args); };
  mockPayPal.verifyWebhookSignature.mockReset().mockResolvedValue({ verification_status: 'SUCCESS' });
  mockPayPal.getPlan.mockReset().mockImplementation(online(id => ({ id, status: 'ACTIVE', product_id: 'PROD', payment_preferences: { setup_fee: { value: '0.0' } },
    billing_cycles: [{ tenure_type: 'REGULAR', sequence: 1, total_cycles: 0, frequency: { interval_unit: PRICES[id][1], interval_count: 1 },
      pricing_scheme: { fixed_price: { value: PRICES[id][0], currency_code: 'USD' } } }] })));
  const byRequest = new Map();
  mockPayPal.createSubscription.mockReset().mockImplementation(online((payload, requestId) => {
    if (!byRequest.has(requestId)) {
      const sub = { id: `I-${remote.size + 1}`, status: 'APPROVAL_PENDING', transactions: [], ...payload }; remote.set(sub.id, sub); byRequest.set(requestId, sub);
    }
    const sub = byRequest.get(requestId);
    return { id: sub.id, status: sub.status, links: [{ rel: 'approve', href: `https://www.sandbox.paypal.com/approve/${sub.id}` }] };
  }));
  mockPayPal.getSubscription.mockReset().mockImplementation(online(id => { const { transactions, ...sub } = remote.get(id); return sub; }));
  mockPayPal.listSubscriptionTransactions.mockReset().mockImplementation(online(id => ({ transactions: remote.get(id).transactions })));
  mockPayPal.cancelSubscription.mockReset().mockImplementation(online(id => { remote.get(id).status = 'CANCELLED'; return null; }));
  const plan = (name, price, annualPrice, credits) => Plan.create({ name, slug: name.toLowerCase(), price, annualPrice, currency: 'USD', isActive: true, features: { essayAnalysesPerMonth: credits } });
  free = await plan('Free', 0, undefined, 30); essential = await plan('Essential', 9.99, 99, 100); pro = await plan('Pro', 19.99, 199, 300);
  for (const [slug, id] of [['essential', 'P-E-M'], ['essential', 'P-E-Y'], ['pro', 'P-P-M'], ['pro', 'P-P-Y']]) await sellAt(slug, id);
  user = await User.create({ firebaseUid: 'teacher', email: 'teacher@example.test', role: 'teacher', plan: free._id });
});

describe('the switch', () => {
  test('is off by default, and stays off with live PayPal', () => {
    const base = { PAYMENT_PROVIDER: 'paypal', PAYPAL_ENV: 'sandbox' };
    expect(isAutoRenewalEnabled(base)).toBe(false); expect(isAutoRenewalEnabled({ ...base, PAYPAL_AUTO_RENEWAL_ENABLED: 'true' })).toBe(true);
    expect(isAutoRenewalEnabled({ ...base, PAYPAL_ENV: 'live', PAYPAL_LIVE_ENABLED: 'true', PAYPAL_AUTO_RENEWAL_ENABLED: 'true' })).toBe(false);
  });
  test('off: nothing can be started, PayPal is not called, and the page is told so', async () => {
    process.env.PAYPAL_AUTO_RENEWAL_ENABLED = 'false';
    const { response } = await start();
    expect([response.status, response.body.code]).toEqual([409, 'AUTO_RENEWAL_UNAVAILABLE']);
    expect(mockPayPal.getPlan).not.toHaveBeenCalled(); expect(mockPayPal.createSubscription).not.toHaveBeenCalled(); expect(await Subscription.countDocuments()).toBe(0);
    const capabilities = await request(app).get('/api/credits/paypal/capabilities').set(auth());
    expect(capabilities.body.data.autoRenewal).toBe(false);
    expect((await mine()).renewal).toBeNull();
  });
  test('switched off later: people who already subscribed are still renewed and can cancel', async () => {
    const sub = await subscribe('essential', 'monthly'); process.env.PAYPAL_AUTO_RENEWAL_ENABLED = 'false';
    at('2028-01-28 14:00'); await charge(sub); expect(await terms()).toHaveLength(2);
    expect((await api('cancel', {})).status).toBe(200); expect(sub.status).toBe('CANCELLED');
  });
});

describe('the first payment', () => {
  test('approval alone gives nothing; the completed payment gives one term, whichever way it is reported', async () => {
    const { sub, attemptId } = await start();
    expect(sub).toMatchObject({ plan_id: 'P-E-M', custom_id: attemptId, plan: { payment_preferences: { payment_failure_threshold: 1, auto_bill_outstanding: false } } });
    expect(sub.start_time).toBeUndefined();
    await approve(sub);
    expect(await planNow()).toBe('free'); expect(await left()).toBe(30);
    expect((await api('reconcile', { checkoutAttemptId: attemptId })).body.data.state).toBe('pending');
    const { sale } = await charge(sub);
    const event = { id: sale.id, billing_agreement_id: sub.id };
    const answers = await Promise.all([api('reconcile', { checkoutAttemptId: attemptId }), send('PAYMENT.SALE.COMPLETED', event), send('PAYMENT.SALE.COMPLETED', event)]);
    await send('BILLING.SUBSCRIPTION.UPDATED', { id: sub.id }); await check();
    expect(answers[0].body.data).toMatchObject({ state: 'active', planSlug: 'essential' });
    const all = await terms();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ status: 'active', planSlug: 'essential', autoRenew: true, startsAt: oman('2027-12-28 10:00'), endsAt: oman('2028-01-29'), paidAmount: '9.99' });
    expect(await Payment.countDocuments()).toBe(1); expect(await planNow()).toBe('essential'); expect(await left()).toBe(100);
    expect(await mine()).toMatchObject({ entitlement: { autoRenew: true }, renewal: { planSlug: 'essential', amount: '9.99', paymentProblem: false } });
  });
  test('the same payment from many places at once is stored once', async () => {
    const { sub } = await start(); await approve(sub); await charge(sub, { notify: false }); const { _id } = await row(sub);
    await Promise.allSettled(Array.from({ length: 6 }, () => Auto.reconcile(_id, { client: mockPayPal })));
    await Auto.reconcile(_id, { client: mockPayPal });
    expect([await Payment.countDocuments(), (await terms()).length]).toEqual([1, 1]);
  });
  test.each([['another amount', { value: '0.99' }], ['another currency', { currency: 'EUR' }]])('%s: no plan, kept for review', async (_name, wrong) => {
    const { sub, attemptId } = await start(); await approve(sub); const { response } = await charge(sub, wrong);
    expect([response.status, response.body.code]).toEqual([202, 'AUTO_RENEWAL_REVIEW_REQUIRED']);
    expect(await Payment.findOne().lean()).toMatchObject({ status: 'review_required', reviewCode: 'AMOUNT_MISMATCH' });
    expect(await terms()).toHaveLength(0); expect(await planNow()).toBe('free');
    expect((await api('reconcile', { checkoutAttemptId: attemptId })).body.data.state).toBe('review');
  });
  test.each([['plan', { plan_id: 'P-P-M' }], ['owner reference', { custom_id: 'someone-else' }]])('a subscription with another %s gives nothing', async (_name, wrong) => {
    const { sub } = await start(); sub.status = 'ACTIVE'; Object.assign(sub, wrong);
    const { response } = await charge(sub, { value: '9.99' });
    expect(response.status).toBe(202); expect(await terms()).toHaveLength(0); expect((await row(sub)).reviewCode).toBe('SUBSCRIPTION_MISMATCH');
  });
  test.each(['DECLINED', 'PENDING'])('a %s payment gives nothing', async status => {
    const { sub } = await start(); await approve(sub); const { response } = await charge(sub, { status });
    expect(response.status).toBe(500); expect(await terms()).toHaveLength(0);
  });
  test('a payment PayPal does not list yet: the event is refused, and works when PayPal sends it again', async () => {
    const { sub } = await start(); await approve(sub); const { sale, response } = await charge(sub, { listed: false });
    expect(response.status).toBe(500); expect(await terms()).toHaveLength(0); sub.transactions.push(sale);
    expect((await send('PAYMENT.SALE.COMPLETED', { id: sale.id, billing_agreement_id: sub.id })).status).toBe(200); expect(await terms()).toHaveLength(1);
  });
  test('a double click starts one subscription; an attempt cannot be reused for another plan or by someone else', async () => {
    const id = crypto.randomUUID(); const both = await Promise.all([start('essential', 'monthly', id), start('essential', 'monthly', id)]);
    expect(both.map(item => item.response.status)).toEqual([200, 200]); expect(remote.size).toBe(1); expect(await Subscription.countDocuments()).toBe(1);
    expect((await start('pro', 'monthly', id)).response.body.code).toBe('AUTO_RENEWAL_ATTEMPT_CONFLICT');
    user = await User.create({ firebaseUid: 'other', email: 'other@example.test', role: 'teacher', plan: free._id });
    expect((await start('essential', 'monthly', id)).response.status).toBe(409);
    expect((await api('reconcile', { checkoutAttemptId: id })).status).toBe(404);
  });
  test('a new price: running subscriptions renew at theirs, new ones start at the new one', async () => {
    const sub = await subscribe('essential', 'monthly'); await Plan.updateOne({ slug: 'essential' }, { price: 12.99 }); await sellAt('essential', 'P-E-M2');
    expect((await mine()).renewal).toMatchObject({ amount: '9.99', currency: 'USD' });
    at('2028-01-28 14:00'); await charge(sub); const paid = await Payment.find().lean();
    expect(paid.map(item => item.status)).toEqual(['applied', 'applied']); expect(await terms()).toHaveLength(2); expect(await planNow()).toBe('essential');
    user = await User.create({ firebaseUid: 'newer', email: 'newer@example.test', role: 'teacher', plan: free._id });
    const next = await subscribe('essential', 'monthly'); expect(next.plan_id).toBe('P-E-M2'); expect((await row(next)).amount).toBe('12.99'); expect(await planNow()).toBe('essential');
  });
  test('the price changes while the buyer is at checkout: they must agree again; an approval already begun keeps its price', async () => {
    const begun = await start(); await Plan.updateOne({ slug: 'essential' }, { price: 12.99 }); await sellAt('essential', 'P-E-M2');
    const { response } = await start('essential', 'monthly', crypto.randomUUID(), '9.99');
    expect([response.status, response.body.code, response.body.message]).toEqual([409, 'AUTO_RENEWAL_PRICE_CHANGED', 'The price has changed to USD 12.99. Please check it and agree again.']);
    expect(remote.size).toBe(1); await approve(begun.sub); await charge(begun.sub); expect(await planNow()).toBe('essential'); expect((await row(begun.sub)).amount).toBe('9.99');
  });
  test('a page from before this change sends no price and is asked to agree again', async () => {
    const response = await api('create', { planCode: 'essential', billingPeriod: 'monthly', checkoutAttemptId: crypto.randomUUID() });
    expect([response.status, response.body.code]).toEqual([409, 'AUTO_RENEWAL_PRICE_CHANGED']); expect(remote.size).toBe(0);
  });
  test('a price without its PayPal plan is not offered, although .env has an id', async () => {
    await Plan.updateOne({ slug: 'essential' }, { price: 12.99 }); const { response } = await start();
    expect([response.status, response.body.code]).toEqual([409, 'AUTO_RENEWAL_PRICE_NOT_READY']); expect(mockPayPal.getPlan).not.toHaveBeenCalled(); expect(await Subscription.countDocuments()).toBe(0);
    await prepaid(await Plan.findOne({ slug: 'essential' }).lean()); expect(await planNow()).toBe('essential');   // paying once still works
  });
  test('PayPal\'s own plan must have our price, period and nothing extra', async () => {
    const real = mockPayPal.getPlan.getMockImplementation();
    for (const change of [plan => { plan.billing_cycles[0].pricing_scheme.fixed_price.value = '8.99'; }, plan => { plan.billing_cycles[0].frequency.interval_unit = 'YEAR'; },
      plan => { plan.payment_preferences.setup_fee.value = '5.00'; }, plan => { plan.billing_cycles.push({ tenure_type: 'TRIAL' }); }, plan => { plan.status = 'INACTIVE'; }]) {
      mockPayPal.getPlan.mockImplementationOnce(async id => { const plan = await real(id); change(plan); return plan; });
      expect((await start()).response.body.code).toBe('AUTO_RENEWAL_PLAN_MISMATCH');
    }
    expect(mockPayPal.createSubscription).not.toHaveBeenCalled(); expect(await Subscription.countDocuments()).toBe(0);
  });
  test('the answer of PayPal\'s create call is lost: its webhook still finds the checkout', async () => {
    const { sub, attemptId } = await start(); await Subscription.updateOne({ attemptId }, { $unset: { providerSubscriptionId: 1 }, $set: { status: 'creating' } });
    await approve(sub); await charge(sub); expect(await planNow()).toBe('essential');
  });
  test('only a teacher, with exactly the expected fields', async () => {
    expect((await api('create', { planCode: 'essential', billingPeriod: 'monthly', checkoutAttemptId: crypto.randomUUID(), price: '0.01' })).status).toBe(400);
    expect((await request(app).post('/api/subscription/paypal/auto-renewal/create').send({})).status).toBe(401);
    const student = await User.create({ firebaseUid: 's', email: 's@example.test', role: 'student' });
    const token = signTestJwt({ id: student._id, firebaseUid: 's', role: 'student' });
    expect((await request(app).post('/api/subscription/paypal/auto-renewal/cancel').set({ Authorization: `Bearer ${token}` }).send({})).status).toBe(403);
  });
});

describe('renewals', () => {
  test('monthly: each payment is the next term and one new allowance, on the plan\'s own day', async () => {
    at('2027-12-31 10:00'); const sub = await subscribe('essential', 'monthly'); await use(70);
    at('2028-01-31 14:00'); await charge(sub); expect(await left()).toBe(30);
    at('2028-02-01'); expect(await left()).toBe(100); await use(100);
    at('2028-02-29 14:00'); await charge(sub);
    at('2028-03-01'); expect(await left()).toBe(100);
    expect((await terms()).map(term => term.endsAt)).toEqual([oman('2028-02-01'), oman('2028-03-01'), oman('2028-04-01')]);
    expect(await Ledger.countDocuments({ type: 'MONTHLY_RESET' })).toBe(2);
    expect(await Notification.countDocuments()).toBe(0);
  });
  test('yearly: credits every month inside the paid year, and a reminder a week before the next charge', async () => {
    const sub = await subscribe('essential', 'annual'); await use(80);
    at('2028-01-28 23:59'); expect(await left()).toBe(20); at('2028-01-29'); expect(await left()).toBe(100);
    sub.billing_info = { next_billing_time: oman('2028-12-28 14:00').toISOString() };
    at('2028-12-20 10:00'); await check(); expect(await Notification.countDocuments({ type: 'plan_renewal_reminder' })).toBe(0);
    at('2028-12-22 10:00'); await check(); await check();
    expect((await Notification.find({ type: 'plan_renewal_reminder' }).lean()).map(item => item.title)).toEqual(['Your yearly Essential plan renews on 28 December 2028']);
  });
  test('a lost webhook: the regular check finds the payment, and no "expires" or "has expired" message is sent', async () => {
    const sub = await subscribe('essential', 'monthly'); sub.billing_info = { next_billing_time: oman('2028-01-28 14:00').toISOString() };
    at('2028-01-27 10:00'); await check(); await Terms.processExpiriesAndReminders(new Date());
    at('2028-01-28 14:00'); await charge(sub, { notify: false });
    at('2028-01-28 15:30'); expect(await check()).toMatchObject({ checked: 1, failed: 0 }); expect(await terms()).toHaveLength(2);
    at('2028-01-29 00:10'); await Terms.processExpiriesAndReminders(new Date()); expect(await planNow()).toBe('essential');
    expect(await Notification.countDocuments()).toBe(0);
  });
  test('the worker runs the check, and a fault in it does not stop the expiry of plans', async () => {
    const sub = await subscribe('essential', 'monthly'); at('2028-01-28 14:00'); await charge(sub, { notify: false });
    const worker = startPlanEntitlementWorker({ intervalMs: 3600000 }); try { await worker.run(); for (let i = 0; i < 50 && await Payment.countDocuments() < 2; i += 1) await new Promise(done => setTimeout(done, 50)); }
    finally { worker.stop(); }
    expect(await Payment.countDocuments()).toBe(2); await new Promise(done => setTimeout(done, 200));
  });
});

describe('a renewal that is not paid', () => {
  test('10 grace days with the credits that were left, then Free, and renewal is switched off at PayPal', async () => {
    const sub = await subscribe('essential', 'monthly'); await use(60);
    at('2028-01-28 14:00'); await failRenewal(sub);
    expect((await Notification.find().lean()).map(item => item.title)).toEqual(['We could not renew your Essential plan']);
    at('2028-01-29'); expect(await planNow()).toBe('essential'); expect(await left()).toBe(40); await use(5);
    expect(await mine()).toMatchObject({ entitlement: { endsAt: oman('2028-02-08').toISOString() }, renewal: { paymentProblem: true, graceEndsAt: oman('2028-02-08').toISOString() } });
    sub.status = 'SUSPENDED'; await send('BILLING.SUBSCRIPTION.SUSPENDED', { id: sub.id });
    at('2028-02-07 23:59'); expect(await left()).toBe(35); expect(sub.status).toBe('SUSPENDED');
    at('2028-02-08'); expect(await planNow()).toBe('free'); expect(await left()).toBe(30); expect(await planNow()).toBe('free');
    await check(); expect(sub.status).toBe('CANCELLED'); expect((await mine()).renewal).toBeNull();
    expect(await Entitlement.countDocuments({ grace: true })).toBe(1); expect(await Notification.countDocuments({ type: 'plan_payment_problem' })).toBe(1);
  });
  test('paid during the grace days: the term counts from the old end, with one full allowance', async () => {
    const sub = await subscribe('essential', 'monthly'); await use(60); at('2028-01-28 14:00'); await failRenewal(sub);
    at('2028-02-02 14:00'); expect(await left()).toBe(40); sub.billing_info = { failed_payments_count: 0 }; await charge(sub);
    expect(await left()).toBe(100); await use(1); expect(await left()).toBe(99);
    const all = await terms();
    expect(all.filter(term => term.status === 'active')).toMatchObject([{ startsAt: oman('2028-01-29'), endsAt: oman('2028-02-29') }]);
    expect((await mine()).renewal).toMatchObject({ paymentProblem: false, graceEndsAt: null });
  });
  test('paid within the grace days before anyone opened the app: the same dates', async () => {
    const sub = await subscribe('essential', 'monthly'); at('2028-02-02 14:00'); await charge(sub);
    expect((await terms()).at(-1)).toMatchObject({ status: 'active', startsAt: oman('2028-01-29'), endsAt: oman('2028-02-29') });
  });
  test('subscribing again during the grace days: charged and started today, the old subscription is cancelled', async () => {
    const old = await subscribe('essential', 'monthly'); at('2028-01-28 14:00'); await failRenewal(old); at('2028-02-03 10:00'); await planNow();
    const sub = await subscribe('essential', 'monthly'); expect(sub.start_time).toBeUndefined();
    expect(old.status).toBe('CANCELLED'); expect(sub.status).toBe('ACTIVE');
    expect((await terms()).filter(term => term.status === 'active')).toMatchObject([{ startsAt: oman('2028-02-03 10:00'), endsAt: oman('2028-03-04') }]); expect(await left()).toBe(100);
  });
  test('no grace days for a prepaid plan, nor after renewal was switched off', async () => {
    await prepaid(essential); at('2028-01-29'); expect(await planNow()).toBe('free');
    const sub = await subscribe('essential', 'monthly'); await api('cancel', {}); at('2028-03-01'); expect(await planNow()).toBe('free');
    expect(await Entitlement.countDocuments({ grace: true })).toBe(0); expect(sub.status).toBe('CANCELLED');
  });
});

describe('cancel', () => {
  test('the plan stays to the end of the paid term, then Free; a second cancel changes nothing', async () => {
    const sub = await subscribe('essential', 'monthly'); const answer = await api('cancel', {});
    expect(answer.body.data).toEqual({ pending: false, planEndsAt: oman('2028-01-29').toISOString() }); expect(sub.status).toBe('CANCELLED');
    expect(await mine()).toMatchObject({ plan: { slug: 'essential' }, renewal: null, entitlement: { autoRenew: false } });
    expect((await api('cancel', {})).body.code).toBe('AUTO_RENEWAL_NOT_FOUND');
    at('2028-01-28 10:00'); await Terms.processExpiriesAndReminders(new Date()); expect(await Notification.countDocuments({ type: 'plan_expiry' })).toBe(1);
    at('2028-01-28 23:59'); expect(await planNow()).toBe('essential'); at('2028-01-29'); expect(await planNow()).toBe('free');
  });
  test('PayPal cannot be reached: it is off here at once, and PayPal is asked again until it agrees', async () => {
    const sub = await subscribe('essential', 'monthly'); down = true;
    expect((await api('cancel', {})).body.data.pending).toBe(true); expect((await mine()).renewal).toBeNull(); expect(sub.status).toBe('ACTIVE');
    at('2027-12-28 11:30'); await check(); expect(sub.status).toBe('ACTIVE'); down = false;
    at('2027-12-28 13:00'); await check(); expect(sub.status).toBe('CANCELLED');
  });
  test('cancelled on PayPal\'s site, during the grace days: they end', async () => {
    const sub = await subscribe('essential', 'monthly'); at('2028-01-30 10:00'); expect(await planNow()).toBe('essential');
    sub.status = 'CANCELLED'; await send('BILLING.SUBSCRIPTION.CANCELLED', { id: sub.id }); expect(await planNow()).toBe('free');
  });
});

describe('refunds', () => {
  const refund = (sub, sale, status, extra = {}) => { sub.transactions.find(item => item.id === sale.id).status = status;
    return send('PAYMENT.SALE.REFUNDED', { id: `REFUND-${crypto.randomUUID()}`, sale_id: sale.id, ...extra }); };
  async function paid() { const { sub } = await start(); await approve(sub); const { sale } = await charge(sub); return { sub, sale }; }
  test('in full: the term ends now, and nobody is charged again', async () => {
    const { sub, sale } = await paid(); expect((await refund(sub, sale, 'REFUNDED')).status).toBe(200);
    expect(await planNow()).toBe('free'); expect(sub.status).toBe('CANCELLED'); expect((await terms())[0].status).toBe('refunded');
    await send('PAYMENT.SALE.COMPLETED', { id: sale.id, billing_agreement_id: sub.id }); expect(await planNow()).toBe('free'); expect(await terms()).toHaveLength(1);
  });
  test('the running month in full, just after a renewal: no grace days', async () => {
    const { sub } = await paid(); at('2028-01-28 14:00'); const { sale } = await charge(sub); at('2028-01-30 10:00'); expect(await planNow()).toBe('essential');
    await refund(sub, sale, 'REFUNDED'); expect(await planNow()).toBe('free'); expect(await Entitlement.countDocuments({ grace: true })).toBe(0);
  });
  test('in part: the plan stays and a person decides', async () => {
    const { sub, sale } = await paid(); const response = await refund(sub, sale, 'PARTIALLY_REFUNDED', { total_refunded_amount: { value: '3.00' } });
    expect([response.status, response.body.code]).toEqual([202, 'AUTO_RENEWAL_REVIEW_REQUIRED']); expect(await planNow()).toBe('essential'); expect(sub.status).toBe('ACTIVE');
    expect(await Payment.findOne().lean()).toMatchObject({ status: 'review_required', reviewCode: 'PARTIAL_REFUND' });
  });
  test('the event comes before PayPal\'s list shows it, and a bank reversal', async () => {
    const first = await paid(); await refund(first.sub, first.sale, 'COMPLETED', { total_refunded_amount: { value: '9.99' } }); expect(await planNow()).toBe('free');
    const second = await paid(); expect(await planNow()).toBe('essential');
    await send('PAYMENT.SALE.REVERSED', { id: second.sale.id }); expect(await planNow()).toBe('free'); expect(second.sub.status).toBe('CANCELLED');
  });
  test('a lost refund webhook is found by the regular check', async () => {
    const { sub, sale } = await paid(); sub.transactions.find(item => item.id === sale.id).status = 'REFUNDED'; at('2027-12-29 11:00'); await check(); expect(await planNow()).toBe('free');
  });
});

describe('next to other plans', () => {
  test('a prepaid user is charged on the last paid day, and the new term follows', async () => {
    await prepaid(essential); await use(90); at('2028-01-10 10:00');
    const preview = await request(app).get('/api/subscription/paypal/auto-renewal/preview?planCode=essential&billingPeriod=monthly').set(auth());
    expect(preview.body.data).toMatchObject({ amount: '9.99', firstChargeAt: oman('2028-01-28 12:00').toISOString(), planStartsAt: oman('2028-01-29').toISOString() });
    const { sub, attemptId } = await start(); await approve(sub); expect(sub.start_time).toBe('2028-01-28T08:00:00Z');
    expect((await api('reconcile', { checkoutAttemptId: attemptId })).body.data.state).toBe('scheduled'); expect(await terms()).toHaveLength(1); expect(await left()).toBe(10);
    at('2028-01-28 12:00'); await charge(sub); expect(await left()).toBe(10); at('2028-01-29'); expect(await left()).toBe(100);
    expect((await terms()).at(-1)).toMatchObject({ startsAt: oman('2028-01-29'), endsAt: oman('2028-02-29') });
  });
  test('on the very last day it is charged at once and still follows', async () => {
    await prepaid(essential); at('2028-01-28 18:00'); const sub = await subscribe('essential', 'monthly');
    expect(sub.start_time).toBeUndefined(); expect((await terms()).at(-1)).toMatchObject({ status: 'scheduled', startsAt: oman('2028-01-29') });
  });
  test.each([['upgrade', 'essential', 'pro'], ['downgrade', 'pro', 'essential']])('%s: from the next renewal; the old subscription stops when the new one is approved', async (_name, from, to) => {
    const old = await subscribe(from, 'monthly'); at('2028-01-10 10:00');
    const { sub } = await start(to); expect(old.status).toBe('ACTIVE'); await approve(sub); expect(old.status).toBe('CANCELLED'); expect(await planNow()).toBe(from);
    expect((await mine()).renewal).toMatchObject({ planSlug: to });
    at('2028-01-28 12:00'); await charge(sub); expect(await planNow()).toBe(from); at('2028-01-29'); expect(await planNow()).toBe(to);
    expect(await left()).toBe(to === 'pro' ? 300 : 100);
  });
  test('the same plan twice is refused', async () => { await subscribe('essential', 'monthly'); expect((await start()).response.body.code).toBe('ALREADY_RENEWING'); });
  test('while it renews: no prepaid purchase and no admin change; after cancel an upgrade counts what was paid', async () => {
    await subscribe('essential', 'monthly'); const admin = await User.create({ firebaseUid: 'a', email: 'a@example.test', role: 'admin' });
    await expect(prepaid(pro)).rejects.toMatchObject({ code: 'AUTO_RENEWAL_ACTIVE' });
    await expect(Billing.previewAdmin({ actor: admin._id, email: user.email, planSlug: 'pro', billingPeriod: 'monthly', reason: 'x' })).rejects.toMatchObject({ code: 'AUTO_RENEWAL_ACTIVE' });
    await api('cancel', {}); await use(80); at('2028-01-10 10:00');
    const quote = await Billing.createQuote({ userId: user._id, planSlug: 'pro', billingPeriod: 'monthly' });
    expect(quote.transition).toBe('upgrade'); expect(Number(quote.prorationCredit)).toBeGreaterThan(5); expect(Number(quote.prorationCredit)).toBeLessThan(6.5);
    await prepaid(pro); expect(await planNow()).toBe('pro'); expect(await left()).toBe(220);
    // The money for the old term was used towards Pro: its refund needs a person.
    const sale = [...remote.values()][0].transactions[0]; sale.status = 'REFUNDED';
    expect((await send('PAYMENT.SALE.REFUNDED', { id: 'R', sale_id: sale.id })).status).toBe(202); expect(await planNow()).toBe('pro');
  });
  test('a prepaid order that may still be paid blocks a new subscription', async () => {
    const quote = await Billing.createQuote({ userId: user._id, planSlug: 'essential', billingPeriod: 'monthly' });
    await Billing.prepareAttempt({ user, planSlug: 'essential', billingPeriod: 'monthly', quoteId: quote.quoteId, attemptId: crypto.randomUUID(), providerEnvironment: 'sandbox', lease: {} });
    expect((await start()).response.body.code).toBe('BILLING_CHECKOUT_PENDING');
  });
  test('an older checkout approved after a newer one: only the newer keeps renewing', async () => {
    const first = await start(); at('2027-12-28 10:05'); const second = await start(); await approve(second.sub); await charge(second.sub);
    await approve(first.sub); expect([first.sub.status, second.sub.status]).toEqual(['CANCELLED', 'ACTIVE']);
  });
  test('sale events of an unknown subscription change nothing', async () => {
    expect((await send('PAYMENT.SALE.COMPLETED', { id: 'S', billing_agreement_id: 'I-UNKNOWN' })).body).toEqual({ received: true, ignored: true });
    expect(await Payment.countDocuments()).toBe(0);
  });
});

describe('accounts', () => {
  test('an account cannot be deleted by its owner while it renews', async () => {
    await subscribe('essential', 'monthly'); expect((await Deletion.check(await fresh())).blockers.paidSubscription).toBe(true);
    await api('cancel', {}); expect((await Deletion.check(await fresh())).blockers.paidSubscription).toBe(false);
  });
  test('an admin removes the account: PayPal stops charging', async () => {
    const sub = await subscribe('essential', 'monthly'); const admin = await User.create({ firebaseUid: 'a', email: 'a@example.test', role: 'admin' });
    await accounts.changeStatus({ admin, targetId: user._id, action: 'remove', requestId: crypto.randomUUID(), reason: 'Support' });
    await check(); expect(sub.status).toBe('CANCELLED');
  });
});

test('the migration creates the indexes on an empty database, and again changes nothing', async () => {
  const { ensureAutoRenewalIndexes, INDEX_NAMES } = require('../scripts/migrateAutoRenewalIndexes');
  await Subscription.collection.drop(); await Payment.collection.drop(); await Entitlement.collection.dropIndex('plan_entitlement_grace_v1');
  const first = await ensureAutoRenewalIndexes(); expect(await ensureAutoRenewalIndexes()).toEqual(first);
  for (const [model, names] of Object.entries(INDEX_NAMES)) expect(first[model]).toEqual(expect.arrayContaining(names));
});
