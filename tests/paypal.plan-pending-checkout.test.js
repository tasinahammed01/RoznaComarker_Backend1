'use strict';
// Unfinished plan checkout: a second create (another tab, a reload) must say
// which checkout is still open, the owner must be able to read and cancel it,
// and a checkout whose capture has started must never be released.
process.env.NODE_ENV = 'test'; process.env.PAYMENT_PROVIDER = 'paypal'; process.env.PAYPAL_ENV = 'sandbox';
process.env.FRONTEND_URL = 'http://localhost:4200';
process.env.JWT_SECRET = 'pending-checkout-in-memory-test-secret';
process.env.GCE_METADATA_DISABLED = 'true';
// Synthetic placeholders so the route can build its PayPal client. No request
// ever reaches PayPal: global fetch is replaced and asserted unused below.
process.env.PAYPAL_SANDBOX_CLIENT_ID = 'synthetic-test-client';
process.env.PAYPAL_SANDBOX_CLIENT_SECRET = 'synthetic-test-secret';
require('./helpers/phase1Setup');
const crypto = require('crypto');
const request = require('supertest');
const { signTestJwt } = require('./helpers/auth');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');

const networkGuard = jest.fn(() => Promise.reject(new Error('Network is not allowed in this test')));
const originalFetch = globalThis.fetch;
globalThis.fetch = networkGuard;
const app = require('../src/app');
const Plan = require('../src/models/Plan');
const User = require('../src/models/user.model');
const Attempt = require('../src/models/PaymentPurchaseAttempt');
const Account = require('../src/models/BillingAccount');
const Billing = require('../src/services/planBilling.service');
const Purchase = require('../src/services/paypal/paypalPlanPurchase.service');
jest.setTimeout(60000);

const SUMMARY_KEYS = ['amount', 'attemptId', 'billingPeriod', 'currency', 'expiresAt', 'planSlug', 'status'];
let free, teacher, other;
const token = account => signTestJwt({ id: account._id, firebaseUid: account.firebaseUid, role: account.role });
const auth = account => ({ Authorization: `Bearer ${token(account)}` });
function fakeClient(attemptId) {
  const orderId = `ORDER-${attemptId}`;
  return { orderId, createOrder: jest.fn().mockResolvedValue({ id: orderId, links: [{ rel: 'approve', method: 'GET',
    href: `https://www.sandbox.paypal.com/checkoutnow?token=${orderId}` }] }) };
}
// Tab 1: a real attempt through the service, with a fake PayPal client.
async function openCheckout(who = teacher, planSlug = 'pro') {
  const quote = await Billing.createQuote({ userId: who._id, planSlug, billingPeriod: 'monthly' });
  const attemptId = crypto.randomUUID(); const client = fakeClient(attemptId);
  await Purchase.createOrder({ user: who, planSlug, billingPeriod: 'monthly', quoteId: quote.quoteId, attemptId, client });
  return { attemptId, orderId: client.orderId };
}
async function createOverHttp(who = teacher, planSlug = 'pro') {
  const quote = await Billing.createQuote({ userId: who._id, planSlug, billingPeriod: 'monthly' });
  return request(app).post('/api/subscription/paypal/orders/create').set(auth(who))
    .send({ planCode: planSlug, billingPeriod: 'monthly', checkoutAttemptId: crypto.randomUUID(), quoteId: quote.quoteId });
}
const getPending = who => request(app).get('/api/subscription/paypal/orders/pending').set(auth(who));
const cancelOverHttp = (who, attemptId) => request(app).post('/api/subscription/paypal/orders/cancel').set(auth(who)).send({ checkoutAttemptId: attemptId });
function expectSafeSummary(summary, attempt) {
  expect(Object.keys(summary).sort()).toEqual(SUMMARY_KEYS);
  const text = JSON.stringify(summary);
  for (const secret of [attempt.orderId, 'plan-capture', 'plan-create', String(teacher._id), String(other._id), 'quoteId', 'fingerprint'])
    expect(text).not.toContain(secret);
}

beforeAll(async () => { await connectInMemoryMongo({ replicaSet: true });
  await Promise.all([Plan, User, Attempt, Account, require('../src/models/PlanEntitlement'), require('../src/models/BillingQuote'),
    require('../src/models/PromoCode'), require('../src/models/PromoUsage')].map(model => model.init())); });
afterAll(async () => { globalThis.fetch = originalFetch; await disconnectInMemoryMongo(); });
beforeEach(async () => {
  await clearDatabase();
  free = await Plan.create({ name: 'Free', slug: 'free', price: 0, currency: 'USD', features: { essayAnalysesPerMonth: 5 } });
  await Plan.create({ name: 'Essential', slug: 'essential', price: 10, annualPrice: 100, currency: 'USD', features: { essayAnalysesPerMonth: 100 } });
  await Plan.create({ name: 'Pro', slug: 'pro', price: 20, annualPrice: 200, currency: 'USD', features: { essayAnalysesPerMonth: 300 } });
  teacher = await User.create({ firebaseUid: 'pending-teacher', email: 'pending-teacher@example.test', role: 'teacher', plan: free._id });
  other = await User.create({ firebaseUid: 'pending-other', email: 'pending-other@example.test', role: 'teacher', plan: free._id });
});
afterEach(() => { expect(networkGuard).not.toHaveBeenCalled(); });

describe('unfinished plan checkout', () => {
  test('a second tab gets 409 BILLING_CHECKOUT_PENDING naming the open checkout, with only safe keys', async () => {
    const first = await openCheckout();
    const second = await createOverHttp();
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('BILLING_CHECKOUT_PENDING');
    expect(second.body.message).toBe('Finish or cancel the existing plan checkout first.');
    expect(second.body.pendingCheckout).toMatchObject({ attemptId: first.attemptId, planSlug: 'pro', billingPeriod: 'monthly',
      amount: '20.00', currency: 'USD', status: 'approval_pending' });
    expect(Number.isNaN(Date.parse(second.body.pendingCheckout.expiresAt))).toBe(false);
    expectSafeSummary(second.body.pendingCheckout, first);
    expect(await Attempt.countDocuments({ purpose: 'plan_purchase' })).toBe(1);
  });

  test('GET pending returns the open checkout with only safe keys, and null when there is none', async () => {
    const empty = await getPending(teacher);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ success: true, data: { pendingCheckout: null } });
    expect(empty.headers['cache-control']).toBe('no-store');
    const first = await openCheckout();
    const response = await getPending(teacher);
    expect(response.status).toBe(200);
    expect(response.body.data.pendingCheckout).toMatchObject({ attemptId: first.attemptId, status: 'approval_pending', amount: '20.00' });
    expectSafeSummary(response.body.data.pendingCheckout, first);
  });

  test('GET pending never shows another teacher\'s checkout', async () => {
    const theirs = await openCheckout(other);
    const mine = await getPending(teacher);
    expect(mine.status).toBe(200);
    expect(mine.body.data.pendingCheckout).toBeNull();
    // A lock that names someone else's attempt id must still not reveal it.
    await Account.updateOne({ userId: teacher._id }, { $set: { pendingAttempt: theirs.attemptId } }, { upsert: true });
    const tampered = await getPending(teacher);
    expect(tampered.body.data.pendingCheckout).toBeNull();
    expect((await getPending(other)).body.data.pendingCheckout.attemptId).toBe(theirs.attemptId);
  });

  test('GET pending shows each teacher their own checkout when both have one', async () => {
    const theirs = await openCheckout(other);
    const mine = await openCheckout(teacher, 'essential');
    expect((await getPending(teacher)).body.data.pendingCheckout).toMatchObject({ attemptId: mine.attemptId, planSlug: 'essential', amount: '10.00' });
    expect((await getPending(other)).body.data.pendingCheckout).toMatchObject({ attemptId: theirs.attemptId, planSlug: 'pro' });
  });

  test('GET pending is for teachers only', async () => {
    const student = await User.create({ firebaseUid: 'pending-student', email: 'pending-student@example.test', role: 'student' });
    expect((await getPending(student)).status).toBe(403);
    expect((await request(app).get('/api/subscription/paypal/orders/pending')).status).toBe(401);
  });

  test('cancel and start again: the open checkout is cancelled and a new create succeeds', async () => {
    const first = await openCheckout();
    const cancelled = await cancelOverHttp(teacher, first.attemptId);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe('cancelled');
    expect((await getPending(teacher)).body.data.pendingCheckout).toBeNull();
    const next = await openCheckout();
    expect(next.attemptId).not.toBe(first.attemptId);
    expect((await getPending(teacher)).body.data.pendingCheckout).toMatchObject({ attemptId: next.attemptId, status: 'approval_pending' });
  });

  test('a checkout whose capture has started is never cancelled and stays pending', async () => {
    const first = await openCheckout();
    await Attempt.updateOne({ attemptId: first.attemptId }, { $set: { status: 'failed', failureClass: 'retryable', captureAttemptedAt: new Date() } });
    const refused = await cancelOverHttp(teacher, first.attemptId);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'BILLING_RECONCILIATION_REQUIRED', message: 'Payment confirmation requires review before cancellation.' });
    expect((await Attempt.findOne({ attemptId: first.attemptId })).status).toBe('failed');
    expect((await Account.findOne({ userId: teacher._id })).pendingAttempt).toBe(first.attemptId);
    expect((await getPending(teacher)).body.data.pendingCheckout).toMatchObject({ attemptId: first.attemptId, status: 'failed' });
    expect((await createOverHttp()).status).toBe(409);
  });

  test('a checkout under billing review is never cancelled', async () => {
    const first = await openCheckout();
    await Attempt.updateOne({ attemptId: first.attemptId }, { $set: { status: 'review_required' } });
    const refused = await cancelOverHttp(teacher, first.attemptId);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('BILLING_RECONCILIATION_REQUIRED');
    expect((await getPending(teacher)).body.data.pendingCheckout).toMatchObject({ attemptId: first.attemptId, status: 'review_required' });
  });
});
