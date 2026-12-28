'use strict';
// The operator tool for plan payments that are already stuck. In-memory database, fake PayPal client.
Object.assign(process.env, { NODE_ENV: 'test', PAYMENT_PROVIDER: 'paypal', PAYPAL_ENV: 'sandbox', FRONTEND_URL: 'http://localhost:4200' });
require('./helpers/phase1Setup');
const crypto = require('crypto');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const [Plan, User, Entitlement, Attempt, Promo, Usage, Account, Quote, Audit] = ['Plan', 'user.model', 'PlanEntitlement', 'PaymentPurchaseAttempt',
  'PromoCode', 'PromoUsage', 'BillingAccount', 'BillingQuote', 'AdminAuditLog'].map(name => require(`../src/models/${name}`));
const Billing = require('../src/services/planBilling.service');
const Promos = require('../src/services/promoCode.service');
const Purchase = require('../src/services/paypal/paypalPlanPurchase.service');
const { run, parseCliArgs } = require('../scripts/paypal/resolveStuckPlanPayments');
jest.setTimeout(60000);

const DAY = 86400000; const output = { log: jest.fn() };
let free, essential, pro, user, admin;
const slot = async () => (await Account.findOne({ userId: user._id }))?.pendingAttempt || null;

/** A payment locked the way the old code did it: status review_required, checkout slot taken, no PayPal capture id stored. */
async function stuck(state = {}, { planSlug = 'essential', promoCode, stored = {} } = {}) {
  const quote = await Billing.createQuote({ userId: user._id, planSlug, billingPeriod: 'monthly', promoCode });
  const attemptId = crypto.randomUUID();
  const paypal = { order: 'COMPLETED', capture: 'COMPLETED', amount: quote.finalAmount, currency: 'USD', customId: `paypal-plan:${attemptId}`, refunded: null, ...state };
  const money = () => ({ value: paypal.amount, currency_code: paypal.currency });
  const forbidden = name => jest.fn(() => { throw new Error(`${name} must never be called`); });
  const client = { captureOrder: forbidden('captureOrder'), createOrder: forbidden('createOrder'),
    getOrder: jest.fn(async id => ({ id, status: paypal.order, purchase_units: [{ reference_id: attemptId, custom_id: paypal.customId, amount: money(),
      payments: paypal.order === 'COMPLETED' ? { captures: [{ id: `CAP-${attemptId}`, status: paypal.capture, amount: money() }] } : undefined }] })),
    getCapture: jest.fn(async id => ({ id, status: paypal.capture, amount: money(), seller_receivable_breakdown: paypal.refunded
      ? { total_refunded_amount: { value: paypal.refunded, currency_code: paypal.currency } } : {} })) };
  await Purchase.createOrder({ user, planSlug, billingPeriod: 'monthly', quoteId: quote.quoteId, attemptId, client: { createOrder: async () => ({
    id: `ORDER-${attemptId}`, links: [{ rel: 'approve', method: 'GET', href: 'https://www.sandbox.paypal.com/checkoutnow?token=x' }] }) } });
  await Attempt.updateOne({ attemptId }, { $set: { status: 'review_required', failureCode: 'BILLING_REVIEW_REQUIRED', retryCount: 1,
    captureAttemptedAt: new Date(Date.now() - 2 * DAY), checkoutExpiresAt: new Date(Date.now() - DAY), ...stored } });
  return { attemptId, client, paypal };
}
const check = ({ attemptId, client }) => run({ argv: [`--attempt=${attemptId}`], client, output });
const apply = ({ attemptId, client }, extra = {}) => run({ client, output, argv: [`--attempt=${attemptId}`, '--apply', '--backup-confirmed',
  `--admin-email=${extra.email || 'admin@example.test'}`, '--reason=Client reported it'] });
const everything = async () => JSON.stringify(await Promise.all([Attempt, Entitlement, Account, User, Audit, Promo, Usage].map(model => model.find().sort({ _id: 1 }).lean())));
async function refused(payment, reason) {
  const before = await everything();
  expect((await check(payment))[0]).toMatchObject({ action: 'refuse', reason });
  expect(await apply(payment)).toMatchObject({ action: 'refuse', reason, changed: false });
  expect(await everything()).toBe(before);
}

beforeAll(async () => { await connectInMemoryMongo({ replicaSet: true });
  await Promise.all([Plan, User, Entitlement, Attempt, Promo, Usage, Account, Quote, Audit].map(model => model.init())); });
afterAll(disconnectInMemoryMongo);
beforeEach(async () => {
  await clearDatabase(); output.log.mockClear();
  free = await Plan.create({ name: 'Free', slug: 'free', price: 0, currency: 'USD' });
  essential = await Plan.create({ name: 'Essential', slug: 'essential', price: 10, annualPrice: 100, currency: 'USD' });
  pro = await Plan.create({ name: 'Pro', slug: 'pro', price: 20, annualPrice: 200, currency: 'USD' });
  user = await User.create({ firebaseUid: 'teacher', email: 'teacher@example.test', role: 'teacher', plan: free._id });
  admin = await User.create({ firebaseUid: 'admin', email: 'admin@example.test', role: 'admin' });
});

test('listing shows the stuck payment and the action, prints no personal data and changes nothing', async () => {
  const payment = await stuck(); const before = await everything();
  const rows = await run({ client: payment.client, output });
  expect(rows).toEqual([expect.objectContaining({ attemptId: payment.attemptId, action: 'grant', reason: 'COMPLETED_AT_PAYPAL' })]);
  expect(await everything()).toBe(before);
  const printed = output.log.mock.calls.flat().join('\n');
  for (const secret of ['teacher@example.test', 'ORDER-', 'CAP-']) expect(printed).not.toContain(secret);
});
test('a normal unfinished, finished or fresh payment is not listed', async () => {
  const payment = await stuck();
  for (const stored of [{ status: 'approval_pending' }, { status: 'fulfilled' }, { status: 'cancelled' }, { status: 'capturing', captureAttemptedAt: new Date() }]) {
    await Attempt.updateOne({ attemptId: payment.attemptId }, { $set: stored });
    expect(await run({ client: payment.client, output })).toEqual([]);
  }
});
test('completed at PayPal: one plan from today, checkout and promo settled, audited; twice or in parallel gives nothing more', async () => {
  await Billing.transaction(session => Promos.save({ code: 'SAVE20', active: true, discountType: 'PERCENT', discountValue: '20', currency: 'USD', plans: [],
    billingPeriods: [], totalLimit: null, perUserLimit: null }, admin._id, null, session));
  const payment = await stuck({}, { promoCode: 'SAVE20' }); const before = Date.now();
  await Promise.allSettled([apply(payment), apply(payment)]);
  expect(await apply(payment)).toMatchObject({ action: 'none', reason: 'ALREADY_SETTLED', changed: false, statusNow: 'fulfilled' });
  const terms = await Entitlement.find(); expect(terms).toHaveLength(1);
  expect(terms[0]).toMatchObject({ planSlug: 'essential', status: 'active', source: 'paypal', paidAmount: '8.00', providerCaptureId: `CAP-${payment.attemptId}` });
  expect(terms[0].startsAt.getTime()).toBeGreaterThanOrEqual(before);
  expect(String((await User.findById(user._id)).plan)).toBe(String(essential._id));
  expect(await slot()).toBeNull(); expect(await Promo.findOne()).toMatchObject({ allocated: 1, consumed: 1 });
  const log = await Audit.find({ action: 'PAYPAL_STUCK_PAYMENT_RESOLUTION' });
  expect(log).toHaveLength(1);
  expect(log[0]).toMatchObject({ adminUserId: admin._id, targetId: String(user._id), reason: 'Client reported it', status: 'granted',
    before: { attemptId: payment.attemptId, status: 'review_required' } });
  expect((await Attempt.findOne({ attemptId: payment.attemptId })).failureCode).toBeUndefined();
});
test('still pending: waits, then the PayPal event grants it', async () => {
  const payment = await stuck({ capture: 'PENDING' });
  expect(await apply(payment)).toMatchObject({ action: 'wait', changed: true, statusNow: 'capturing' });
  expect(await Entitlement.countDocuments()).toBe(0); expect(await slot()).toBe(payment.attemptId);
  expect(await apply(payment)).toMatchObject({ action: 'none', reason: 'WAITING_FOR_PAYPAL' });
  payment.paypal.capture = 'COMPLETED';
  await Purchase.reconcileCaptureWebhook({ captureId: `CAP-${payment.attemptId}`, client: payment.client });
  expect(await Entitlement.countDocuments()).toBe(1);
});
test.each([['DECLINED', null, 'release', 'cancelled'], ['REFUNDED', '10.00', 'refunded', 'refunded']])(
  '%s: no plan, and the teacher can buy again', async (capture, refunded, action, statusNow) => {
    const payment = await stuck({ capture, refunded });
    expect(await apply(payment)).toMatchObject({ action, changed: true, statusNow });
    expect(await Entitlement.countDocuments()).toBe(0); expect(await slot()).toBeNull();
    expect(await Audit.countDocuments()).toBe(1);
    await expect(stuck()).resolves.toBeDefined();
  });

describe('refuses, and changes nothing', () => {
  test.each([['amount', { amount: '1.00' }], ['currency', { currency: 'EUR' }], ['owner', { customId: 'paypal-plan:someone-else' }]])(
    'another %s at PayPal', async (_name, wrong) => refused(await stuck(wrong), 'PAYPAL_DETAILS_DO_NOT_MATCH'));
  test('not paid', async () => refused(await stuck({ order: 'APPROVED' }), 'NOT_PAID_AT_PAYPAL'));
  test('a partial refund', async () => refused(await stuck({ capture: 'PARTIALLY_REFUNDED', refunded: '3.00' }), 'PAYPAL_STATUS_NEEDS_A_PERSON'));
  test('a refund whose amount is not the whole payment', async () => refused(await stuck({ capture: 'REFUNDED', refunded: '3.00' }), 'REFUND_AMOUNT_UNCLEAR'));
  test('PayPal cannot be reached', async () => {
    const payment = await stuck(); payment.client.getOrder.mockRejectedValue(new Error('down')); await refused(payment, 'PAYPAL_ORDER_UNREADABLE'); });
  test('a payment of the other PayPal environment', async () => refused(await stuck({}, { stored: { providerEnvironment: 'live' } }), 'OTHER_PAYPAL_ENVIRONMENT'));
  test('the plan of the account changed', async () => {
    const payment = await stuck();
    await Entitlement.create({ userId: user._id, planId: pro._id, planSlug: 'pro', source: 'admin', status: 'active', billingPeriod: 'monthly',
      startsAt: new Date(), endsAt: new Date(Date.now() + DAY), adminOperationId: 'x' });
    await refused(payment, 'ACCOUNT_PLAN_CHANGED');
  });
  test('another checkout took the place of this one', async () => {
    const payment = await stuck(); await Account.updateOne({ userId: user._id }, { $set: { pendingAttempt: null } });
    await refused(payment, 'CHECKOUT_NO_LONGER_HELD');
  });
  test('a plan was already granted for it (partial refund review)', async () => {
    const payment = await stuck(); const attempt = await Attempt.findOne({ attemptId: payment.attemptId });
    await Entitlement.create({ userId: user._id, planId: essential._id, planSlug: 'essential', source: 'paypal', status: 'active', billingPeriod: 'monthly',
      startsAt: new Date(), endsAt: new Date(Date.now() + DAY), paymentAttemptId: attempt._id });
    await refused(payment, 'PLAN_ALREADY_GRANTED_CHECK_REFUND');
  });
});

test('--apply needs one payment, a backup, an admin and a reason', async () => {
  const id = crypto.randomUUID(); const all = [`--attempt=${id}`, '--apply', '--backup-confirmed', '--admin-email=a@b.test', '--reason=x'];
  expect(parseCliArgs(all)).toMatchObject({ apply: true, attemptId: id });
  for (const [missing, code] of [[0, 'ATTEMPT_REQUIRED'], [2, 'BACKUP_CONFIRMATION_REQUIRED'], [3, 'ADMIN_REQUIRED'], [4, 'REASON_REQUIRED']])
    expect(() => parseCliArgs(all.filter((_item, index) => index !== missing))).toThrow(code);
  for (const argv of [['--aply'], ['--apply', '--apply'], ['--attempt'], ['--apply=true']]) expect(() => parseCliArgs(argv)).toThrow('UNKNOWN_CLI_ARGUMENT');
  expect(() => parseCliArgs(['--attempt=nope'])).toThrow('ATTEMPT_ID_INVALID');
});
test('a teacher, an unknown or a suspended account cannot sign for it', async () => {
  const payment = await stuck();
  await expect(apply(payment, { email: 'teacher@example.test' })).rejects.toMatchObject({ code: 'ADMIN_REQUIRED' });
  await expect(apply(payment, { email: 'nobody@example.test' })).rejects.toMatchObject({ code: 'ADMIN_REQUIRED' });
  await User.updateOne({ _id: admin._id }, { $set: { isActive: false } });
  await expect(apply(payment)).rejects.toMatchObject({ code: 'ADMIN_REQUIRED' });
  expect(await Entitlement.countDocuments()).toBe(0);
});
test('in production --apply stops before anything is opened', () => {
  const { spawnSync } = require('child_process');
  const script = require.resolve('../scripts/paypal/resolveStuckPlanPayments');
  const result = spawnSync(process.execPath, [script, `--attempt=${crypto.randomUUID()}`, '--apply', '--backup-confirmed', '--admin-email=a@b.test', '--reason=x'],
    { env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, NODE_ENV: 'production' }, encoding: 'utf8' });
  expect(result.status).toBe(1); expect(result.stderr).toContain('--confirm-production');
});
