'use strict';
// scripts/creditResetReport.js: classifies every wallet by what its next read will do under the new plan-credit rule, matches what the
// service then really does, and writes nothing. Synthetic data only.
const mongoose = require('mongoose');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const Plan = require('../src/models/Plan');
const User = require('../src/models/user.model');
const CreditWallet = require('../src/models/CreditWallet');
const CreditTransaction = require('../src/models/CreditTransaction');
const service = require('../src/services/credit.service');
const { buildReport } = require('../scripts/creditResetReport');

const NOW = new Date('2026-12-26T10:00:00Z');
const DEC = { billingCycleStart: new Date('2026-11-30T20:00:00Z'), billingCycleEnd: new Date('2026-12-31T20:00:00Z') };
let free; let essential; let n = 0;

beforeAll(connectInMemoryMongo);
afterAll(disconnectInMemoryMongo);
beforeEach(async () => {
  await clearDatabase();
  free = await Plan.create({ name: 'Free', slug: 'free', isActive: true, features: { essayAnalysesPerMonth: 30 } });
  essential = await Plan.create({ name: 'Essential', slug: 'essential', isActive: true, features: { essayAnalysesPerMonth: 100 } });
});

async function account(plan, walletFields) {
  n += 1;
  const user = await User.create({ firebaseUid: `report-${n}`, email: `report-${n}@example.com`, role: 'teacher', plan: plan._id,
    planStartedAt: new Date('2026-10-31T06:00:00Z') });   // started on the 31st: every period ends with the month
  const wallet = await CreditWallet.create({ userId: user._id, monthlyCredits: 100, monthlyCreditsUsed: 0, purchasedCredits: 0, bonusCredits: 0,
    lastCreditReset: DEC.billingCycleStart, createdAt: new Date('2026-01-01T00:00:00Z'), ...DEC, ...walletFields });
  return { user, wallet };
}

async function snapshot() {
  const db = mongoose.connection.db; const out = {};
  for (const { name } of await db.listCollections().toArray()) out[name] = await db.collection(name).find({}).sort({ _id: 1 }).toArray();
  return JSON.stringify(out);
}

test('every wallet is classified as its next read will treat it, the projection matches the real result, and nothing is written', async () => {
  const cases = {
    freeOneTime: await account(free, { allowanceKind: 'one_time', freeAllowanceGrantedAt: NOW, monthlyCredits: 30, monthlyCreditsUsed: 4 }),
    legacyFree: await account(free, { monthlyCredits: 25, monthlyCreditsUsed: 5, billingCycleStart: new Date('2026-09-01'), billingCycleEnd: new Date('2026-10-01') }),
    legacyFreeAbove: await account(free, { monthlyCredits: 100, monthlyCreditsUsed: 30 }),
    backToFree: await account(free, { allowanceKind: 'monthly', freeAllowanceGrantedAt: NOW, freeCreditsRemaining: 12, monthlyCreditsUsed: 70 }),
    paidFromFree: await account(essential, { allowanceKind: 'one_time', freeAllowanceGrantedAt: NOW, monthlyCredits: 30, monthlyCreditsUsed: 30 }),
    legacyStale: await account(essential, { monthlyCreditsUsed: 90, lastCreditReset: new Date('2026-11-28T00:00:00Z'), billingCycleStart: new Date('2026-11-28T00:00:00Z'), billingCycleEnd: new Date('2026-12-28T00:00:00Z') }),
    legacyThisMonth: await account(essential, { monthlyCreditsUsed: 35, billingCycleStart: new Date('2026-12-20T00:00:00Z'), billingCycleEnd: new Date('2027-01-20T00:00:00Z') }),
    monthlyCurrent: await account(essential, { allowanceKind: 'monthly', monthlyCreditsUsed: 10, purchasedCredits: 3, bonusCredits: 2 }),
  };
  await CreditTransaction.create([
    { userId: cases.monthlyCurrent.user._id, type: 'ADMIN_CREDIT', amount: 2, reason: 'Support', idempotencyKey: 'r-admin' },
    { userId: cases.legacyFree.user._id, type: 'MONTHLY_RESET', amount: 0, reason: 'Monthly credit reset', idempotencyKey: 'r-refill-1', metadata: { plan: 'free' } },
    { userId: cases.legacyFree.user._id, type: 'MONTHLY_RESET', amount: 0, reason: 'Monthly credit reset', idempotencyKey: 'r-refill-2', metadata: { plan: 'free' } },
    { userId: cases.legacyStale.user._id, type: 'MONTHLY_RESET', amount: 0, reason: 'Monthly credit reset', idempotencyKey: 'r-paid', metadata: { plan: 'essential' } },
  ]);

  const before = await snapshot();
  const report = await buildReport({ now: NOW, details: true });
  expect(await snapshot()).toBe(before);   // read-only

  const row = name => report.wallets.find(w => w.walletId === String(cases[name].wallet._id));
  expect(row('freeOneTime')).toMatchObject({ kind: 'one_time', action: 'none', monthlyRemainingAfterNextRead: 26 });
  expect(row('legacyFree')).toMatchObject({ kind: 'legacy', action: 'free_keeps_balance_no_more_refills', monthlyRemainingAfterNextRead: 20, pastFreeRefills: 2 });
  expect(row('legacyFreeAbove')).toMatchObject({ action: 'free_keeps_balance_no_more_refills', monthlyRemainingAfterNextRead: 70 });
  expect(row('backToFree')).toMatchObject({ action: 'returns_to_free_with_remainder', monthlyRemainingAfterNextRead: 12 });
  expect(row('paidFromFree')).toMatchObject({ action: 'paid_plan_starts_full', monthlyRemainingAfterNextRead: 100 });
  expect(row('legacyStale')).toMatchObject({ action: 'renews_now', monthlyRemainingNow: 10, monthlyRemainingAfterNextRead: 100, pastFreeRefills: 0 });
  expect(row('legacyThisMonth')).toMatchObject({ action: 'dates_move_to_the_plan_term', monthlyRemainingAfterNextRead: 65 });
  expect(row('monthlyCurrent')).toMatchObject({ action: 'dates_move_to_the_plan_term', monthlyRemainingAfterNextRead: 90, purchasedCredits: 3, bonusCredits: 2, bonusGrantedByType: { ADMIN_CREDIT: 2 } });
  expect(report.summary).toMatchObject({ wallets: 8, byKind: { one_time: 2, legacy: 4, monthly: 2 }, monthlyRemainingGoesDownByAction: { returns_to_free_with_remainder: 1 },
    legacyFreeAboveFreeAllowance: 1, accountsWithPastFreeRefills: 1, pastFreeRefills: 2, bonusCreditsGrantedByType: { ADMIN_CREDIT: 2 } });
  expect(report.writes).toBe('none');
  expect(JSON.stringify(report)).not.toMatch(/@example\.com/);

  // The report predicts what the real read then does.
  for (const [name, { user, wallet }] of Object.entries(cases)) {
    const plan = String(user.plan) === String(free._id) ? free : essential;
    const after = await service.resetMonthlyCreditsIfNeeded(user, plan, await CreditWallet.findById(wallet._id), NOW);
    expect({ name, remaining: Math.max(after.monthlyCredits - after.monthlyCreditsUsed, 0) })
      .toEqual({ name, remaining: row(name).monthlyRemainingAfterNextRead });
  }
  // After those reads, nothing is left to do in this period.
  const again = await buildReport({ now: NOW });
  expect(again.summary.byAction).toEqual({ none: 8 });
});

test('a wallet whose account is gone is reported, not touched', async () => {
  await CreditWallet.create({ userId: new mongoose.Types.ObjectId(), monthlyCredits: 30, monthlyCreditsUsed: 0, lastCreditReset: DEC.billingCycleStart, ...DEC });
  const before = await snapshot();
  expect((await buildReport({ now: NOW })).summary.byAction).toEqual({ no_account: 1 });
  expect(await snapshot()).toBe(before);
});
