'use strict';
// Read-only report for the plan-credit rule (paid plan credits follow the dates of the paid term, Oman time; Free credits are given once). It says,
// for every credit wallet, what the next wallet read will do under the new rule, and gives summary counts. It only reads (find/aggregate):
// it never writes, never calls the code that renews wallets, and has no write mode. Ids only, never emails or names. Safe to run on
// production at any time and any number of times.
//   npm run report:credit-reset              summary
//   npm run report:credit-reset -- --details summary and one row per wallet (ids only)
require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

const MAX_TIME_MS = 120000;
const BONUS_TYPES = ['BONUS_CREDIT', 'ADMIN_CREDIT', 'REFERRAL_REFERRER_BONUS', 'REFERRAL_REFERRED_BONUS', 'BONUS_REWARD'];

const remaining = wallet => Math.max(Number(wallet.monthlyCredits || 0) - Number(wallet.monthlyCreditsUsed || 0), 0);
const time = value => (value ? new Date(value).getTime() : NaN);

/** What the next read of this wallet does, mirroring credit.service.js resetMonthlyCreditsIfNeeded (pure; no database access). */
function classify(wallet, plan, now, account = {}) {
  const Credits = require('../src/services/credit.service');
  const kind = wallet.allowanceKind || 'legacy';
  const allowance = Math.max(0, Number(plan?.features?.essayAnalysesPerMonth) || 0);
  if (!plan) return { kind, action: 'no_plan_on_account' };
  if (Credits.isOneTimePlan(plan)) {
    if (kind === 'one_time') return { kind, action: 'none' };
    if (kind === 'legacy') {
      // Keeps its current remainder, never refilled again. More plan credits than the Free allowance usually means a paid term that
      // lapsed before this rule: it cannot be told apart from a Free wallet, so it also keeps what it has (never reduced).
      return { kind, action: 'free_keeps_balance_no_more_refills', aboveFreeAllowance: Number(wallet.monthlyCredits || 0) > allowance };
    }
    return { kind, action: wallet.freeAllowanceGrantedAt ? 'returns_to_free_with_remainder' : 'returns_to_free_first_grant' };
  }
  if (kind === 'one_time') return { kind, action: 'paid_plan_starts_full' };
  const term = Credits.termOfPlan(account.term, plan); const cycle = Credits.cycleFor(account.user, term, now);
  const change = Credits.periodChange(wallet, term, term ? account.replaced : null, cycle, now);
  if (change === 'renew') return { kind, action: 'renews_now' };
  if (Number(wallet.monthlyCredits) !== allowance) return { kind, action: 'allowance_changes_keeps_used' };
  if (change === 'keep' || time(wallet.billingCycleEnd) !== cycle.end.getTime()) return { kind, action: 'dates_move_to_the_plan_term' };
  return { kind, action: kind === 'legacy' ? 'marked_monthly_only' : 'none' };
}

/** The report, from the connected mongoose instance. Reads only. */
async function buildReport({ now = new Date(), details = false } = {}) {
  const Credits = require('../src/services/credit.service');
  const CreditWallet = require('../src/models/CreditWallet');
  const CreditTransaction = require('../src/models/CreditTransaction');
  const User = require('../src/models/user.model');
  const Plan = require('../src/models/Plan');

  const wallets = await CreditWallet.find({}).lean().maxTimeMS(MAX_TIME_MS);
  const users = await User.find({ _id: { $in: wallets.map(w => w.userId) } }).select('_id plan planStartedAt createdAt paypalSubscriptionId paypalSubscriptionStatus paypalCurrentPeriodStart').lean().maxTimeMS(MAX_TIME_MS);
  const plans = await Plan.find({}).lean().maxTimeMS(MAX_TIME_MS);
  const planById = new Map(plans.map(p => [String(p._id), p])); const userById = new Map(users.map(u => [String(u._id), u]));
  const terms = await Credits.termsByUser(users, now);
  const bonusRows = await CreditTransaction.aggregate([
    { $match: { type: { $in: BONUS_TYPES }, status: 'committed', amount: { $gt: 0 } } },
    { $group: { _id: { userId: '$userId', type: '$type' }, credits: { $sum: '$amount' } } },
  ]).option({ maxTimeMS: MAX_TIME_MS });
  const freeNames = plans.filter(p => Credits.isOneTimePlan(p)).flatMap(p => [p.slug, p.name]).filter(Boolean);
  const refillRows = await CreditTransaction.aggregate([
    { $match: { type: 'MONTHLY_RESET', 'metadata.plan': { $in: freeNames.length ? freeNames : ['free'] } } },
    { $group: { _id: '$userId', refills: { $sum: 1 } } },
  ]).option({ maxTimeMS: MAX_TIME_MS });

  const bonusByUser = new Map(); const bonusTotals = {};
  for (const row of bonusRows) {
    const key = String(row._id.userId); const byType = bonusByUser.get(key) || {};
    byType[row._id.type] = row.credits; bonusByUser.set(key, byType);
    bonusTotals[row._id.type] = (bonusTotals[row._id.type] || 0) + row.credits;
  }
  const refillsByUser = new Map(refillRows.map(r => [String(r._id), r.refills]));

  const summary = { wallets: wallets.length, paidPlansWithoutStoredTerm: 0, byKind: {}, byAction: {}, monthlyRemainingGoesDownByAction: {}, legacyFreeAboveFreeAllowance: 0,
    walletsWithBonusLedger: bonusByUser.size, bonusCreditsGrantedByType: bonusTotals, accountsWithPastFreeRefills: refillsByUser.size,
    pastFreeRefills: refillRows.reduce((sum, r) => sum + r.refills, 0) };
  const rows = [];
  for (const wallet of wallets) {
    const user = userById.get(String(wallet.userId)); const plan = user ? planById.get(String(user.plan)) : null;
    const account = user ? { user, ...terms.get(String(user._id)) } : {};
    if (plan && !Credits.isOneTimePlan(plan) && !Credits.termOfPlan(account.term, plan)) summary.paidPlansWithoutStoredTerm += 1;
    const result = user ? classify(wallet, plan, now, account) : { kind: wallet.allowanceKind || 'legacy', action: 'no_account' };
    const before = remaining(wallet); const after = plan ? Credits.projectedMonthlyRemaining(wallet, plan, now, account) : before;
    summary.byKind[result.kind] = (summary.byKind[result.kind] || 0) + 1;
    summary.byAction[result.action] = (summary.byAction[result.action] || 0) + 1;
    // Expected only for a return to Free (what is left of the Free grant) or a smaller plan allowance within a period.
    if (after < before) summary.monthlyRemainingGoesDownByAction[result.action] = (summary.monthlyRemainingGoesDownByAction[result.action] || 0) + 1;
    if (result.aboveFreeAllowance) summary.legacyFreeAboveFreeAllowance += 1;
    if (details) {
      rows.push({ walletId: String(wallet._id), userId: String(wallet.userId), storedPlan: plan ? (plan.slug || plan.name) : null,
        kind: result.kind, action: result.action, monthlyRemainingNow: before, monthlyRemainingAfterNextRead: after,
        purchasedCredits: Number(wallet.purchasedCredits || 0), bonusCredits: Number(wallet.bonusCredits || 0),
        bonusGrantedByType: bonusByUser.get(String(wallet.userId)) || {}, pastFreeRefills: refillsByUser.get(String(wallet.userId)) || 0 });
    }
  }
  return { generatedAt: now.toISOString(), writes: 'none', summary, ...(details ? { wallets: rows } : {}) };
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    console.log(JSON.stringify(await buildReport({ details: process.argv.slice(2).includes('--details') }), null, 2));
  } finally { await mongoose.disconnect(); }
}
if (require.main === module) main().catch(error => { console.error(`Credit reset report failed: ${error.name}`); process.exitCode = 1; });
module.exports = { main, buildReport, classify };
