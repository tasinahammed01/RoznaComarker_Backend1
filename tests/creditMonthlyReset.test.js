'use strict';
// Plan credits: paid plans renew on the 1st of every month in Oman time (UTC+4) and unused plan credits do not carry over; Free gives its
// credits once per account and never renews; purchased and bonus credits survive every renewal (credit.service.js). Synthetic data only.
process.env.NODE_ENV = 'test'; process.env.JWT_SECRET = process.env.JWT_SECRET || 'credit-monthly-reset-secret';
jest.mock('../src/services/ocrPipeline.service', () => ({ runOcrAndPersist: jest.fn(), runOcrAndPersistForFiles: jest.fn() }));
const mongoose = require('mongoose');
const request = require('supertest');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { signTestJwt } = require('./helpers/auth');
const Plan = require('../src/models/Plan');
const User = require('../src/models/user.model');
const CreditWallet = require('../src/models/CreditWallet');
const CreditTransaction = require('../src/models/CreditTransaction');
const service = require('../src/services/credit.service');
const { notificationCopy } = require('../src/services/creditUsageNudge.service');

const at = iso => new Date(iso);
// Oman midnight of the 1st, as UTC instants.
const OMAN_JAN_2027 = at('2026-12-31T20:00:00.000Z');
const OMAN_DEC_2026 = at('2026-11-30T20:00:00.000Z');
const OMAN_FEB_2027 = at('2027-01-31T20:00:00.000Z');
let free, essential, pro, essentialYearly, teacher;

beforeAll(connectInMemoryMongo);
afterAll(disconnectInMemoryMongo);
beforeEach(async () => {
  await clearDatabase();
  free = await Plan.create({ name: 'Free', slug: 'free', isActive: true, billingInterval: 'month', features: { essayAnalysesPerMonth: 30 } });
  essential = await Plan.create({ name: 'Essential', slug: 'essential', isActive: true, billingInterval: 'month', features: { essayAnalysesPerMonth: 100 } });
  pro = await Plan.create({ name: 'Pro', slug: 'pro', isActive: true, billingInterval: 'month', features: { essayAnalysesPerMonth: 200 } });
  essentialYearly = await Plan.create({ name: 'Essential Yearly', slug: 'essential_yearly', isActive: true, billingInterval: 'year', price: 249,
    features: { essayAnalysesPerMonth: 100 } });
  teacher = await User.create({ firebaseUid: `credit-reset-${Date.now()}`, email: `credit-reset-${Date.now()}@example.com`, role: 'teacher', plan: free._id,
    planStartedAt: at('2026-10-31T06:00:00Z') });   // started on the 31st, no stored term: every period ends with the month (creditTermPeriods has the other days)
});

/** A stored wallet, as earlier code or this code left it. */
function wallet(fields) {
  return CreditWallet.create({ userId: teacher._id, monthlyCredits: 100, monthlyCreditsUsed: 0, purchasedCredits: 0, bonusCredits: 0,
    billingCycleStart: OMAN_DEC_2026, billingCycleEnd: OMAN_JAN_2027, lastCreditReset: OMAN_DEC_2026, createdAt: at('2026-09-01T00:00:00Z'), ...fields });
}
const reset = (doc, plan, now) => service.resetMonthlyCreditsIfNeeded(teacher, plan, doc, now);
const remaining = doc => Math.max(doc.monthlyCredits - doc.monthlyCreditsUsed, 0);

describe('the calendar month in Oman time (the stored dates of a Free wallet)', () => {
  test.each([
    ['last millisecond of December in Oman', '2026-12-31T19:59:59.999Z', '2026-11-30T20:00:00.000Z', '2026-12-31T20:00:00.000Z'],
    ['first millisecond of January in Oman (still 31 December in UTC)', '2026-12-31T20:00:00.000Z', '2026-12-31T20:00:00.000Z', '2027-01-31T20:00:00.000Z'],
    ['UTC midnight of 1 January is already January in Oman', '2027-01-01T00:00:00.000Z', '2026-12-31T20:00:00.000Z', '2027-01-31T20:00:00.000Z'],
    ['29 February in a leap year', '2028-02-29T12:00:00.000Z', '2028-01-31T20:00:00.000Z', '2028-02-29T20:00:00.000Z'],
    ['1 March after a leap day', '2028-02-29T20:00:00.000Z', '2028-02-29T20:00:00.000Z', '2028-03-31T20:00:00.000Z'],
    ['February in a common year', '2027-02-15T00:00:00.000Z', '2027-01-31T20:00:00.000Z', '2027-02-28T20:00:00.000Z'],
  ])('%s', (_label, now, start, end) => {
    expect(service.calendarMonthCycle(at(now))).toEqual({ start: at(start), end: at(end) });
  });
});

describe('a paid plan started on the 31st resets on the 1st, and unused plan credits do not carry over', () => {
  test('nothing changes until the first millisecond of the month in Oman, then the full allowance, purchased and bonus kept', async () => {
    let doc = await wallet({ allowanceKind: 'monthly', monthlyCreditsUsed: 70, purchasedCredits: 5, bonusCredits: 3 });
    doc = await reset(doc, essential, at('2026-12-31T19:59:59.999Z'));
    expect(doc).toMatchObject({ monthlyCredits: 100, monthlyCreditsUsed: 70, purchasedCredits: 5, bonusCredits: 3 });
    expect(await CreditTransaction.countDocuments({ type: 'MONTHLY_RESET' })).toBe(0);
    doc = await reset(doc, essential, OMAN_JAN_2027);
    expect(doc).toMatchObject({ monthlyCredits: 100, monthlyCreditsUsed: 0, purchasedCredits: 5, bonusCredits: 3 });
    expect(doc.billingCycleStart).toEqual(OMAN_JAN_2027); expect(doc.billingCycleEnd).toEqual(OMAN_FEB_2027);
    expect(service.available(doc)).toBe(108);   // 100 + 5 + 3: the 30 unused December credits are gone
    const rows = await CreditTransaction.find({ type: 'MONTHLY_RESET' }).lean();
    expect(rows.map(r => r.idempotencyKey)).toEqual([`monthly-reset:${teacher._id}:2026-12-31T20:00:00.000Z`]);
  });

  test('running the reset twice, or five times at once, renews once and writes one ledger row', async () => {
    const stale = await wallet({ allowanceKind: 'monthly', monthlyCreditsUsed: 40 });
    const results = await Promise.all(Array.from({ length: 5 }, () => reset(stale, essential, at('2027-01-05T08:00:00Z'))));
    expect(new Set(results.map(r => r.monthlyCreditsUsed))).toEqual(new Set([0]));
    const again = await reset(await CreditWallet.findById(stale._id), essential, at('2027-01-05T09:00:00Z'));
    expect(again).toMatchObject({ monthlyCredits: 100, monthlyCreditsUsed: 0 });
    expect(String(again.updatedAt)).toBe(String((await CreditWallet.findById(stale._id)).updatedAt));
    expect(await CreditTransaction.countDocuments({ type: 'MONTHLY_RESET' })).toBe(1);
  });

  test('a reset working from a stale read never wipes a debit made after the renewal', async () => {
    teacher.plan = essential._id; await teacher.save();
    const stale = await wallet({ allowanceKind: 'monthly', monthlyCreditsUsed: 40, billingCycleStart: at('2026-10-31T20:00:00Z'), billingCycleEnd: OMAN_DEC_2026,
      lastCreditReset: at('2026-10-31T20:00:00Z') });
    await service.consumeAssessmentCredit({ userId: teacher._id, submissionId: new mongoose.Types.ObjectId(), assessmentId: 'after-renewal' });
    expect(await CreditWallet.findById(stale._id).lean()).toMatchObject({ monthlyCreditsUsed: 1 });   // renewed now, then debited
    const late = await reset(stale, essential, new Date());   // a second reader still holding the November wallet
    expect(late.monthlyCreditsUsed).toBe(1);
    expect(await CreditWallet.findById(stale._id).lean()).toMatchObject({ monthlyCreditsUsed: 1 });
  });

  test('over six months the plan credits never exceed one allowance', async () => {
    let doc = await wallet({ allowanceKind: 'monthly', bonusCredits: 2 });
    for (let month = 0; month < 6; month += 1) {
      const now = new Date(Date.UTC(2027, month, 10));
      doc = await reset(await CreditWallet.findById(doc._id), essential, now);
      expect(doc).toMatchObject({ monthlyCredits: 100, monthlyCreditsUsed: 0, bonusCredits: 2 });
      await CreditWallet.updateOne({ _id: doc._id }, { $set: { monthlyCreditsUsed: 10 } });   // 90 left unused every month
    }
    expect(await CreditTransaction.countDocuments({ type: 'MONTHLY_RESET' })).toBe(6);
  });

  test('a yearly plan gets the monthly allowance every month', async () => {
    let doc = await wallet({ allowanceKind: 'monthly', monthlyCreditsUsed: 100 });
    doc = await reset(doc, essentialYearly, OMAN_JAN_2027);
    expect(doc).toMatchObject({ monthlyCredits: 100, monthlyCreditsUsed: 0 });
    await CreditWallet.updateOne({ _id: doc._id }, { $set: { monthlyCreditsUsed: 55 } });
    doc = await reset(await CreditWallet.findById(doc._id), essentialYearly, OMAN_FEB_2027);
    expect(doc).toMatchObject({ monthlyCredits: 100, monthlyCreditsUsed: 0 });
  });

  test('a mid-month upgrade or downgrade keeps the used count (new allowance minus used), never below zero', async () => {
    let doc = await wallet({ allowanceKind: 'monthly', monthlyCreditsUsed: 80, purchasedCredits: 4, bonusCredits: 1 });
    doc = await reset(doc, pro, at('2026-12-15T10:00:00Z'));
    expect(doc).toMatchObject({ monthlyCredits: 200, monthlyCreditsUsed: 80, purchasedCredits: 4, bonusCredits: 1 });
    await CreditWallet.updateOne({ _id: doc._id }, { $set: { monthlyCreditsUsed: 150 } });
    doc = await reset(await CreditWallet.findById(doc._id), essential, at('2026-12-20T10:00:00Z'));
    expect(doc).toMatchObject({ monthlyCredits: 100, monthlyCreditsUsed: 150 });
    expect(remaining(doc)).toBe(0); expect(service.available(doc)).toBe(5);
    doc = await reset(doc, essential, OMAN_JAN_2027);
    expect(doc).toMatchObject({ monthlyCredits: 100, monthlyCreditsUsed: 0, purchasedCredits: 4, bonusCredits: 1 });
  });
});

describe('Free: credits once per account, never renewed', () => {
  test('a new Free wallet holds the Free allowance once; months later it has not refilled', async () => {
    const state = await service.getOrCreateWallet(teacher);
    expect(state.wallet).toMatchObject({ allowanceKind: 'one_time', monthlyCredits: 30, monthlyCreditsUsed: 0 });
    expect(state.wallet.freeAllowanceGrantedAt).toBeInstanceOf(Date);
    await CreditWallet.updateOne({ _id: state.wallet._id }, { $set: { monthlyCreditsUsed: 30 } });
    let doc = await CreditWallet.findById(state.wallet._id);
    for (const now of [OMAN_JAN_2027, OMAN_FEB_2027, at('2028-06-01T00:00:00Z')]) doc = await reset(doc, free, now);
    expect(doc).toMatchObject({ monthlyCredits: 30, monthlyCreditsUsed: 30 });
    expect(service.available(doc)).toBe(0);
    expect(await CreditTransaction.countDocuments({ userId: teacher._id })).toBe(0);
  });

  test('raising the Free allowance in the admin panel does not top up a wallet that already had its Free credits', async () => {
    let doc = await wallet({ allowanceKind: 'one_time', freeAllowanceGrantedAt: OMAN_DEC_2026, monthlyCredits: 30, monthlyCreditsUsed: 12 });
    await Plan.updateOne({ _id: free._id }, { $set: { 'features.essayAnalysesPerMonth': 45 } });
    doc = await reset(doc, await Plan.findById(free._id), OMAN_FEB_2027);
    expect(doc).toMatchObject({ monthlyCredits: 30, monthlyCreditsUsed: 12 });
  });

  test('a Free wallet from before this rule keeps its current remaining balance and gets no more refills', async () => {
    let doc = await wallet({ monthlyCredits: 25, monthlyCreditsUsed: 13, bonusCredits: 2, billingCycleStart: at('2026-09-10T00:00:00Z'),
      billingCycleEnd: at('2026-10-10T00:00:00Z') });   // last refilled in September; the old code would refill it now
    doc = await reset(doc, free, at('2026-12-26T10:00:00Z'));
    expect(doc).toMatchObject({ allowanceKind: 'one_time', monthlyCredits: 25, monthlyCreditsUsed: 13, bonusCredits: 2 });
    expect(service.available(doc)).toBe(14);
    doc = await reset(doc, free, OMAN_FEB_2027);
    expect(doc).toMatchObject({ monthlyCredits: 25, monthlyCreditsUsed: 13 });
    expect(await CreditTransaction.find({ userId: teacher._id }).distinct('idempotencyKey')).toEqual([`free-one-time:${teacher._id}`]);
  });

  test('Free -> paid -> Free: the paid plan starts full, and Free comes back with only what was left of the 30', async () => {
    let doc = await wallet({ allowanceKind: 'one_time', freeAllowanceGrantedAt: OMAN_DEC_2026, monthlyCredits: 30, monthlyCreditsUsed: 10, purchasedCredits: 3 });
    doc = await reset(doc, essential, at('2026-12-28T10:00:00Z'));   // subscribed on 28 December: full allowance, no proration
    expect(doc).toMatchObject({ allowanceKind: 'monthly', monthlyCredits: 100, monthlyCreditsUsed: 0, freeCreditsRemaining: 20, purchasedCredits: 3 });
    expect(doc.billingCycleEnd).toEqual(OMAN_JAN_2027);
    doc = await reset(doc, essential, OMAN_JAN_2027);                 // and the full allowance again on the 1st
    expect(doc).toMatchObject({ monthlyCredits: 100, monthlyCreditsUsed: 0 });
    await CreditWallet.updateOne({ _id: doc._id }, { $set: { monthlyCreditsUsed: 60 } });
    doc = await reset(await CreditWallet.findById(doc._id), free, at('2027-03-02T10:00:00Z'));   // the paid term ended
    expect(doc).toMatchObject({ allowanceKind: 'one_time', monthlyCredits: 20, monthlyCreditsUsed: 0, purchasedCredits: 3 });
    await CreditWallet.updateOne({ _id: doc._id }, { $set: { monthlyCreditsUsed: 5 } });
    doc = await reset(await CreditWallet.findById(doc._id), pro, at('2027-04-02T10:00:00Z'));
    expect(doc).toMatchObject({ monthlyCredits: 200, monthlyCreditsUsed: 0, freeCreditsRemaining: 15 });
    doc = await reset(doc, free, at('2027-06-02T10:00:00Z'));
    expect(doc).toMatchObject({ monthlyCredits: 15, monthlyCreditsUsed: 0 });
  });

  test('a paid wallet from before this rule, read on its paid plan after this rule, gets no new Free credits when it drops to Free', async () => {
    let doc = await wallet({ monthlyCredits: 100, monthlyCreditsUsed: 40, purchasedCredits: 6, bonusCredits: 2 });
    doc = await reset(doc, essential, at('2026-12-26T10:00:00Z'));
    expect(doc).toMatchObject({ allowanceKind: 'monthly', freeCreditsRemaining: 0 });
    doc = await reset(doc, free, at('2027-02-10T10:00:00Z'));
    expect(doc.toObject()).toMatchObject({ allowanceKind: 'one_time', monthlyCredits: 0, monthlyCreditsUsed: 0, purchasedCredits: 6, bonusCredits: 2 });
    expect(service.available(doc)).toBe(8);
  });

  test('a wallet from before this rule first read when already on Free keeps what it has (never reduced), with no refill', async () => {
    // It cannot be told apart from a long-time Free wallet, so decision 5 applies: keep the current remainder, never refill.
    let doc = await wallet({ monthlyCredits: 100, monthlyCreditsUsed: 40 });
    doc = await reset(doc, free, at('2026-12-26T10:00:00Z'));
    expect(doc.toObject()).toMatchObject({ allowanceKind: 'one_time', monthlyCredits: 100, monthlyCreditsUsed: 40 });
    doc = await reset(doc, free, OMAN_FEB_2027);
    expect(doc.toObject()).toMatchObject({ monthlyCredits: 100, monthlyCreditsUsed: 40 });
  });

  test('a wallet first created on a paid plan gets its one Free grant the first time it is on Free, and only once', async () => {
    teacher.plan = essential._id; await teacher.save();
    const state = await service.getOrCreateWallet(teacher);
    expect(state.wallet).toMatchObject({ allowanceKind: 'monthly', monthlyCredits: 100 });
    expect(state.wallet.freeAllowanceGrantedAt).toBeUndefined();
    let doc = await reset(state.wallet, free, at('2030-01-15T00:00:00Z'));
    expect(doc).toMatchObject({ allowanceKind: 'one_time', monthlyCredits: 30, monthlyCreditsUsed: 0 });
    await CreditWallet.updateOne({ _id: doc._id }, { $set: { monthlyCreditsUsed: 30 } });
    doc = await reset(await CreditWallet.findById(doc._id), essential, at('2030-02-15T00:00:00Z'));
    doc = await reset(doc, free, at('2030-04-15T00:00:00Z'));
    expect(doc).toMatchObject({ monthlyCredits: 0, monthlyCreditsUsed: 0 });
  });

  test('the wallet answer shows no reset date for Free and the end of the period for a paid plan', async () => {
    const freeState = await service.getOrCreateWallet(teacher);
    expect(service.toDto(freeState)).toMatchObject({ creditsRenew: false, resetDate: null, monthlyCredits: 30 });
    const paidDoc = await reset(freeState.wallet, essential, new Date());
    expect(service.toDto({ plan: essential, wallet: paidDoc })).toMatchObject({ creditsRenew: true,
      resetDate: service.calendarMonthCycle(new Date()).end });
  });

  test('the usage warnings say "Free credits" for a Free wallet and keep the monthly wording for paid plans', () => {
    const usage = { monthlyAllowance: 30, monthlyUsed: 15, monthlyRemaining: 15, additionalCreditsRemaining: 0 };
    expect(notificationCopy(50, usage, true).title).toBe('Half of your Free credits used');
    expect(notificationCopy(100, { ...usage, monthlyUsed: 30, monthlyRemaining: 0 }, true).description).not.toMatch(/month|cycle/i);
    expect(notificationCopy(50, usage).title).toBe('Half of your monthly credits used');
  });
});

describe('wallets from before this rule, on a paid plan', () => {
  test('a cycle that started this month keeps its credits and takes the dates of the plan', async () => {
    let doc = await wallet({ monthlyCredits: 100, monthlyCreditsUsed: 35, billingCycleStart: at('2026-12-20T00:00:00Z'), billingCycleEnd: at('2027-01-20T00:00:00Z') });
    doc = await reset(doc, essential, at('2026-12-26T10:00:00Z'));
    expect(doc).toMatchObject({ allowanceKind: 'monthly', monthlyCredits: 100, monthlyCreditsUsed: 35, freeCreditsRemaining: 0 });
    expect(doc.billingCycleEnd).toEqual(OMAN_JAN_2027);
    expect(await CreditTransaction.countDocuments({ userId: teacher._id })).toBe(0);
  });

  test('a cycle whose reset is overdue renews at once (never fewer credits than before)', async () => {
    let doc = await wallet({ monthlyCredits: 100, monthlyCreditsUsed: 90, billingCycleStart: at('2026-11-28T00:00:00Z'), billingCycleEnd: at('2026-12-28T00:00:00Z'),
      lastCreditReset: at('2026-11-28T00:00:00Z') });
    doc = await reset(doc, essential, at('2026-12-26T10:00:00Z'));
    expect(doc).toMatchObject({ monthlyCredits: 100, monthlyCreditsUsed: 0 });
    expect(doc.billingCycleStart).toEqual(OMAN_DEC_2026);
  });
});

test('the projection used by lists matches what the reset produces, in every case above', async () => {
  const cases = [
    [{ allowanceKind: 'monthly', monthlyCreditsUsed: 70 }, essential, OMAN_JAN_2027],
    [{ allowanceKind: 'monthly', monthlyCreditsUsed: 70 }, essential, at('2026-12-20T00:00:00Z')],
    [{ allowanceKind: 'monthly', monthlyCreditsUsed: 80 }, pro, at('2026-12-15T00:00:00Z')],
    [{ allowanceKind: 'monthly', monthlyCreditsUsed: 150, monthlyCredits: 200 }, essential, at('2026-12-15T00:00:00Z')],
    [{ allowanceKind: 'one_time', freeAllowanceGrantedAt: OMAN_DEC_2026, monthlyCredits: 30, monthlyCreditsUsed: 10 }, free, OMAN_FEB_2027],
    [{ allowanceKind: 'one_time', freeAllowanceGrantedAt: OMAN_DEC_2026, monthlyCredits: 30, monthlyCreditsUsed: 10 }, essential, OMAN_FEB_2027],
    [{ allowanceKind: 'monthly', freeAllowanceGrantedAt: OMAN_DEC_2026, freeCreditsRemaining: 12 }, free, OMAN_FEB_2027],
    [{ allowanceKind: 'monthly' }, free, OMAN_FEB_2027],
    [{ monthlyCredits: 25, monthlyCreditsUsed: 13, billingCycleStart: at('2026-09-10T00:00:00Z'), billingCycleEnd: at('2026-10-10T00:00:00Z') }, free, OMAN_FEB_2027],
    [{ monthlyCreditsUsed: 40 }, free, OMAN_FEB_2027],
    [{ allowanceKind: 'monthly', freeAllowanceGrantedAt: OMAN_DEC_2026, freeCreditsRemaining: 0, monthlyCreditsUsed: 40 }, free, OMAN_FEB_2027],
    [{ monthlyCreditsUsed: 35, billingCycleStart: at('2026-12-20T00:00:00Z'), billingCycleEnd: at('2027-01-20T00:00:00Z') }, essential, at('2026-12-26T00:00:00Z')],
    [{ monthlyCreditsUsed: 90, billingCycleStart: at('2026-11-28T00:00:00Z'), billingCycleEnd: at('2026-12-28T00:00:00Z') }, essential, at('2026-12-26T00:00:00Z')],
  ];
  for (const [index, [fields, plan, now]] of cases.entries()) {
    await clearDatabase();
    const doc = await wallet(fields);
    const projected = service.projectedMonthlyRemaining(doc.toObject(), plan, now, { user: teacher });
    expect({ index, projected }).toEqual({ index, projected: remaining(await reset(doc, plan, now)) });
  }
});

describe('admin credits list', () => {
  let adminToken;
  beforeEach(async () => {
    const admin = await User.create({ firebaseUid: 'credit-reset-admin', email: 'credit-reset-admin@example.com', role: 'admin', plan: free._id });
    adminToken = signTestJwt({ id: admin._id, firebaseUid: admin.firebaseUid, role: admin.role });
  });
  const list = async () => (await request(app).get('/api/credits/admin/teachers?q=credit-reset-').set('Authorization', `Bearer ${adminToken}`)).body.teachers;

  test('a paid teacher not active since a previous month is shown with this month\'s allowance, not last month\'s remainder', async () => {
    teacher.plan = essential._id; await teacher.save();
    const cycle = service.calendarMonthCycle(new Date());
    await wallet({ allowanceKind: 'monthly', monthlyCreditsUsed: 97, purchasedCredits: 2, bonusCredits: 1,
      billingCycleStart: new Date(cycle.start.getTime() - 31 * 86400000), billingCycleEnd: cycle.start,
      lastCreditReset: new Date(cycle.start.getTime() - 31 * 86400000) });
    const [row] = await list();
    expect(row).toMatchObject({ plan: 'essential', monthlyRemaining: 100, purchasedCredits: 2, bonusCredits: 1, totalAvailable: 103 });
    expect(row).not.toHaveProperty('planRecord'); expect(row).not.toHaveProperty('walletState'); expect(row).not.toHaveProperty('account');
    expect(await CreditWallet.findOne({ userId: teacher._id }).lean()).toMatchObject({ monthlyCreditsUsed: 97 });   // the list writes nothing
  });

  test('a Free teacher is shown with what is left, without a refill', async () => {
    await wallet({ monthlyCredits: 30, monthlyCreditsUsed: 28, billingCycleStart: at('2026-01-01T00:00:00Z'), billingCycleEnd: at('2026-02-01T00:00:00Z') });
    const [row] = await list();
    expect(row).toMatchObject({ plan: 'free', monthlyRemaining: 2, totalAvailable: 2 });
  });

  test('a teacher without a wallet is still listed with 0', async () => {
    const [row] = await list();
    expect(row).toMatchObject({ monthlyRemaining: 0, totalAvailable: 0 });
  });
});

test('a debit still takes plan credits first, then purchased, then bonus, on a one-time Free wallet', async () => {
  const state = await service.getOrCreateWallet(teacher);
  await CreditWallet.updateOne({ _id: state.wallet._id }, { $set: { monthlyCreditsUsed: 29, purchasedCredits: 1, bonusCredits: 1 } });
  for (const id of ['a', 'b', 'c']) await service.consumeAssessmentCredit({ userId: teacher._id, submissionId: new mongoose.Types.ObjectId(), assessmentId: id });
  expect(await CreditWallet.findById(state.wallet._id).lean()).toMatchObject({ monthlyCreditsUsed: 30, purchasedCredits: 0, bonusCredits: 0 });
});
