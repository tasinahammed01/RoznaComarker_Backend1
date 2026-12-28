'use strict';

// A plan from an old PayPal subscription is given only after PayPal lists a completed payment for it.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'paypal-payment-required-secret';
process.env.PAYMENT_PROVIDER = 'paypal';
process.env.PAYPAL_ENV = 'sandbox';
process.env.PAYPAL_CLIENT_ID = 'sandbox-client';
process.env.PAYPAL_CLIENT_SECRET = 'sandbox-secret';
process.env.PAYPAL_PRODUCT_ID = 'PROD-SAFE';
process.env.PAYPAL_ESSENTIAL_MONTHLY_PLAN_ID = 'P-ESSENTIAL-MONTHLY';
process.env.PAYPAL_PRO_MONTHLY_PLAN_ID = 'P-PRO-MONTHLY';
process.env.PAYPAL_WEBHOOK_ID = 'WH-SAFE';
process.env.PAYPAL_CHANGE_PLAN_RETURN_URL = 'http://localhost:4200/billing/paypal/change-plan/success';
process.env.PAYPAL_CHANGE_PLAN_CANCEL_URL = 'http://localhost:4200/billing/paypal/change-plan/cancel';

const paypalMock = { createSubscription: jest.fn(), getSubscription: jest.fn(), listSubscriptionTransactions: jest.fn(),
  getPlan: jest.fn(), reviseSubscription: jest.fn(), cancelSubscription: jest.fn(), verifyWebhookSignature: jest.fn() };
jest.mock('../src/services/paypal/paypalClient.service', () => ({
  PayPalClient: jest.fn(() => paypalMock), PayPalApiError: class PayPalApiError extends Error {}
}));

const request = require('supertest');
const app = require('../src/app');
const Plan = require('../src/models/Plan');
const User = require('../src/models/user.model');
const Checkout = require('../src/models/PaymentCheckoutAttempt');
const Management = require('../src/models/PaymentManagementAttempt');
const ProviderEvent = require('../src/models/PaymentProviderEvent');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { signTestJwt } = require('./helpers/auth');

const ATTEMPT = '00000000-0000-4000-8000-000000000001';
const CHANGE = '00000000-0000-4000-8000-000000000002';
const SUBSCRIPTION = 'I-OLD-PATH';
const DAY = 86400000;
let teacher; let free; let essential;
const auth = () => ({ Authorization: `Bearer ${signTestJwt({ id: teacher._id, firebaseUid: teacher.firebaseUid, role: 'teacher' })}` });
const post = (path, body = {}) => request(app).post(`/api/subscription/paypal/${path}`).set(auth()).send(body);
const planNow = async () => (await request(app).get('/api/subscription/me').set(auth())).body.data.plan.slug;
const remote = (status = 'ACTIVE', planId = 'P-ESSENTIAL-MONTHLY') => ({ id: SUBSCRIPTION, plan_id: planId, custom_id: ATTEMPT, status,
  start_time: new Date(Date.now() - 60000).toISOString(), billing_info: { next_billing_time: new Date(Date.now() + 30 * DAY).toISOString() } });
const gross = (value, currency_code = 'USD') => ({ amount_with_breakdown: { gross_amount: { value, currency_code } } });
const payment = (changes = {}) => ({ id: 'T-1', status: 'COMPLETED', time: new Date(Date.now() - 30000).toISOString(), ...gross('9.99'), ...changes });
const pays = (...transactions) => paypalMock.listSubscriptionTransactions.mockResolvedValue({ transactions });
const webhook = (id, type, resource = { id: SUBSCRIPTION }) => request(app).post('/api/webhooks/paypal')
  .set({ 'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api-m.sandbox.paypal.com/cert', 'paypal-transmission-id': 'tx',
    'paypal-transmission-sig': 'sig', 'paypal-transmission-time': '2026-08-31T00:00:00Z', 'Content-Type': 'application/json' })
  .send({ id, event_type: type, resource });
/** A checkout opened through the old path and approved at PayPal. */
const openCheckout = () => Checkout.create({ provider: 'paypal', attemptId: ATTEMPT, userId: teacher._id, planKey: 'essential_monthly',
  billingInterval: 'monthly', providerPlanId: 'P-ESSENTIAL-MONTHLY', providerSubscriptionId: SUBSCRIPTION, status: 'approval_pending',
  activeOperationKey: `paypal:${teacher._id}` });
const existingSubscriber = (fields = {}) => User.updateOne({ _id: teacher._id }, { plan: essential._id, paypalSubscriptionId: SUBSCRIPTION,
  paypalPlanId: 'P-ESSENTIAL-MONTHLY', paypalSubscriptionStatus: 'ACTIVE', paypalCurrentPeriodStart: new Date(Date.now() - 10 * DAY),
  paypalCurrentPeriodEnd: new Date(Date.now() + 20 * DAY), planExpiresAt: new Date(Date.now() + 20 * DAY), ...fields });

beforeAll(async () => { await connectInMemoryMongo(); await Promise.all([Checkout.init(), Management.init()]); });
afterAll(disconnectInMemoryMongo);
beforeEach(async () => {
  await clearDatabase(); jest.clearAllMocks();
  const plan = (name, slug, price, credits) => Plan.create({ name, slug, price, currency: 'USD', billingInterval: 'month', isActive: true,
    features: { essayAnalysesPerMonth: credits } });
  free = await plan('Free', 'free', 0, 25); essential = await plan('Essential', 'essential_monthly', 9.99, 300);
  await plan('Pro', 'pro_monthly', 19.99, 500);
  teacher = await User.create({ firebaseUid: `t-${Date.now()}`, email: `t-${Date.now()}@example.com`, role: 'teacher', plan: free._id });
  paypalMock.verifyWebhookSignature.mockResolvedValue({ verification_status: 'SUCCESS' });
  paypalMock.getSubscription.mockResolvedValue(remote());
  paypalMock.getPlan.mockImplementation(async id => ({ id, product_id: 'PROD-SAFE' }));
  paypalMock.reviseSubscription.mockResolvedValue({ links: [{ rel: 'approve', method: 'GET', href: 'https://www.sandbox.paypal.com/approve' }] });
  paypalMock.cancelSubscription.mockResolvedValue(null);
  pays();
});

test('the old create path is closed and never reaches PayPal', async () => {
  const res = await post('create', { planCode: 'essential_monthly', checkoutAttemptId: ATTEMPT });
  expect(res.status).toBe(410); expect(res.body.code).toBe('PAYPAL_SUBSCRIPTION_CHECKOUT_CLOSED');
  expect(paypalMock.createSubscription).not.toHaveBeenCalled(); expect(await Checkout.countDocuments()).toBe(0);
});

describe('a subscription PayPal calls ACTIVE', () => {
  beforeEach(openCheckout);

  test('gives nothing through reconcile while no payment is listed', async () => {
    const res = await post('reconcile', { checkoutAttemptId: ATTEMPT });
    expect(await planNow()).toBe('free');
    expect(res.body.data).toMatchObject({ status: 'ACTIVE', active: false });
    expect((await User.findById(teacher._id)).paypalSubscriptionStatus).toBeNull();
  });

  test.each([
    ['refused', { status: 'DECLINED' }], ['waiting', { status: 'PENDING' }], ['refunded', { status: 'REFUNDED' }],
    ['too small', gross('0.99')], ['in another currency', gross('9.99', 'EUR')], ['unreadable', gross('9.99x')],
    ['from an earlier month', { time: new Date(Date.now() - 40 * DAY).toISOString() }], ['without a time', { time: undefined }]
  ])('gives nothing when the payment is %s', async (_name, changes) => {
    pays(payment(changes));
    const hook = await webhook('WH-1', 'BILLING.SUBSCRIPTION.ACTIVATED');
    await post('reconcile', { checkoutAttemptId: ATTEMPT });
    expect(await planNow()).toBe('free');
    expect(hook.status).toBe(500); expect(hook.body.code).toBe('PAYPAL_SUBSCRIPTION_PAYMENT_PENDING');
  });

  test('gives nothing when the payment list cannot be read', async () => {
    paypalMock.listSubscriptionTransactions.mockRejectedValue(new Error('PayPal down'));
    expect((await webhook('WH-1', 'BILLING.SUBSCRIPTION.ACTIVATED')).status).toBe(500);
    expect(await planNow()).toBe('free');
  });

  test('gives the plan once the payment is there: PayPal sends the same event again', async () => {
    expect((await webhook('WH-1', 'BILLING.SUBSCRIPTION.ACTIVATED')).status).toBe(500);
    pays(payment());
    expect((await webhook('WH-1', 'BILLING.SUBSCRIPTION.ACTIVATED')).status).toBe(200);
    expect(await planNow()).toBe('essential_monthly');
    expect((await ProviderEvent.findOne({ providerEventId: 'WH-1' })).status).toBe('processed');
  });

  test('gives nothing when it is cancelled before any payment, and frees the checkout', async () => {
    paypalMock.getSubscription.mockResolvedValue(remote('CANCELLED'));
    expect((await webhook('WH-1', 'BILLING.SUBSCRIPTION.CANCELLED')).status).toBe(200);
    expect(await planNow()).toBe('free');
    const checkout = await Checkout.findOne({ attemptId: ATTEMPT });
    expect(checkout.status).toBe('cancelled'); expect(checkout.activeOperationKey).toBeUndefined();
  });

  test('suspended then cancelled without a payment gives nothing', async () => {
    paypalMock.getSubscription.mockResolvedValue(remote('SUSPENDED'));
    await webhook('WH-1', 'BILLING.SUBSCRIPTION.SUSPENDED');
    paypalMock.getSubscription.mockResolvedValue(remote('CANCELLED'));
    expect((await webhook('WH-2', 'BILLING.SUBSCRIPTION.CANCELLED')).status).toBe(200);
    expect(await planNow()).toBe('free');
  });
});

describe('existing subscribers', () => {
  test('keep their plan, and cancelling keeps it to the end of the paid time', async () => {
    await existingSubscriber();
    expect((await webhook('WH-1', 'BILLING.SUBSCRIPTION.UPDATED')).status).toBe(200);
    expect(await planNow()).toBe('essential_monthly');
    paypalMock.getSubscription.mockResolvedValue(remote('CANCELLED'));
    expect((await webhook('WH-2', 'BILLING.SUBSCRIPTION.CANCELLED')).status).toBe(200);
    expect(await planNow()).toBe('essential_monthly');
  });

  test('a suspended one gets the plan back only after paying', async () => {
    await existingSubscriber({ paypalSubscriptionStatus: 'SUSPENDED', plan: free._id });
    await webhook('WH-1', 'BILLING.SUBSCRIPTION.UPDATED');
    expect(await planNow()).toBe('free');
    pays(payment());
    await webhook('WH-1', 'BILLING.SUBSCRIPTION.UPDATED');
    expect(await planNow()).toBe('essential_monthly');
  });

  describe('changing to a higher plan', () => {
    beforeEach(async () => {
      await existingSubscriber(); pays(payment());   // the running month, paid at the old price
      expect((await post('change-plan', { targetPlanCode: 'pro_monthly', changeAttemptId: CHANGE })).status).toBe(200);
      paypalMock.getSubscription.mockResolvedValue(remote('ACTIVE', 'P-PRO-MONTHLY'));
      expect((await webhook('WH-1', 'BILLING.SUBSCRIPTION.UPDATED')).status).toBe(200);
    });

    test('keeps the paid plan until the higher price is paid, then changes', async () => {
      expect(await planNow()).toBe('essential_monthly');
      const waiting = await post('change-plan/reconcile', { changeAttemptId: CHANGE });
      expect(waiting.body.data.status).toBe('provider_pending');
      pays(payment(), payment({ id: 'T-2', ...gross('19.99') }));
      expect((await webhook('WH-2', 'PAYMENT.SALE.COMPLETED', { id: 'T-2', billing_agreement_id: SUBSCRIPTION })).status).toBe(200);
      expect(await planNow()).toBe('pro_monthly');
      expect((await Management.findOne({ attemptId: CHANGE })).status).toBe('completed');
    });

    test('can still be cancelled, and keeps only the plan that was paid for', async () => {
      expect((await post('cancel')).status).toBe(200);
      paypalMock.getSubscription.mockResolvedValue(remote('CANCELLED', 'P-PRO-MONTHLY'));
      expect((await webhook('WH-2', 'BILLING.SUBSCRIPTION.CANCELLED')).status).toBe(200);
      expect(await planNow()).toBe('essential_monthly');
      expect((await Management.findOne({ attemptId: CHANGE })).status).toBe('cancelled');
    });

    test('changing back before paying leaves nothing waiting', async () => {
      const back = '00000000-0000-4000-8000-000000000003';
      expect((await post('change-plan', { targetPlanCode: 'essential_monthly', changeAttemptId: back })).status).toBe(200);
      paypalMock.getSubscription.mockResolvedValue(remote());
      expect((await webhook('WH-2', 'BILLING.SUBSCRIPTION.UPDATED')).status).toBe(200);
      expect(await planNow()).toBe('essential_monthly');
      expect((await Management.find().sort({ attemptId: 1 })).map(item => item.status)).toEqual(['cancelled', 'completed']);
    });
  });
});

test('a sale that belongs to no known subscription is ignored', async () => {
  const res = await webhook('WH-1', 'PAYMENT.SALE.COMPLETED', { id: 'T-9', billing_agreement_id: 'I-SOMEONE-ELSE' });
  expect(res.status).toBe(200); expect(res.body.ignored).toBe(true); expect(paypalMock.getSubscription).not.toHaveBeenCalled();
});
