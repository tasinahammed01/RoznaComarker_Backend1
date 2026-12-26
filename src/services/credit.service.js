const mongoose = require('mongoose');
const CreditWallet = require('../models/CreditWallet');
const CreditTransaction = require('../models/CreditTransaction');
const User = require('../models/user.model');
const { ensureActivePlan } = require('../middlewares/usage.middleware');
const logger = require('../utils/logger');
const { evaluateCreditUsageNudge } = require('./creditUsageNudge.service');

const DAY = 24 * 60 * 60 * 1000;
const insufficient = () => Object.assign(new Error('You have used all your Assessment Credits for this billing cycle.'), {
  statusCode: 403, code: 'INSUFFICIENT_ASSESSMENT_CREDITS'
});
const available = (wallet) => Math.max(Number(wallet.monthlyCredits) - Number(wallet.monthlyCreditsUsed), 0) +
  Number(wallet.purchasedCredits || 0) + Number(wallet.bonusCredits);

// Paid plan credits renew at 00:00 on the 1st of every month in Oman time (UTC+4, no daylight saving), for everyone, monthly and yearly
// plans alike. Unused plan credits are dropped at the renewal; purchased and bonus credits are separate buckets and never expire.
const OMAN_OFFSET_MS = 4 * 60 * 60 * 1000;

/** The calendar month (Oman time) that contains `now`, as UTC instants: [start, end). */
function calendarMonthCycle(now = new Date()) {
  const local = new Date(now.getTime() + OMAN_OFFSET_MS);
  const year = local.getUTCFullYear(), month = local.getUTCMonth();
  return { start: new Date(Date.UTC(year, month, 1) - OMAN_OFFSET_MS), end: new Date(Date.UTC(year, month + 1, 1) - OMAN_OFFSET_MS) };
}

/** Kept for callers of the old signature: the current plan-credit cycle. */
function cycleFor(user, plan, now = new Date()) {
  const cycle = calendarMonthCycle(now);
  return { ...cycle, anchor: cycle.start };
}

function allowance(plan) {
  const value = plan?.features?.essayAnalysesPerMonth;
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/** Free (the plan ensureActivePlan falls back to: slug 'free', or the name 'Free') gives its credits once per account and never renews. */
const isOneTimePlan = plan => String(plan?.slug || '').trim().toLowerCase() === 'free' || (!plan?.slug && plan?.name === 'Free');
const monthlyRemaining = wallet => Math.max(Number(wallet.monthlyCredits || 0) - Number(wallet.monthlyCreditsUsed || 0), 0);

async function getUser(userOrId) {
  if (userOrId && userOrId._id && typeof userOrId.role !== 'undefined') return userOrId;
  const user = await User.findById(userOrId);
  if (!user) throw Object.assign(new Error('User not found'), { statusCode: 404 });
  return user;
}

async function getOrCreateWallet(userOrId) {
  const user = await getUser(userOrId);
  if (user.role !== 'teacher') throw Object.assign(new Error('Credit wallets are available to teachers only'), { statusCode: 403 });
  const plan = await ensureActivePlan(user);
  const now = new Date(); const cycle = calendarMonthCycle(now); const monthlyCredits = allowance(plan);
  // A wallet created on Free holds the account's one Free grant; one created on a paid plan gets it the first time it is on Free.
  const kind = isOneTimePlan(plan) ? { allowanceKind: 'one_time', freeAllowanceGrantedAt: now } : { allowanceKind: 'monthly' };
  let wallet = await CreditWallet.findOneAndUpdate({ userId: user._id }, { $setOnInsert: {
    userId: user._id, monthlyCredits, monthlyCreditsUsed: 0, purchasedCredits: 0, bonusCredits: 0,
    billingCycleStart: cycle.start, billingCycleEnd: cycle.end, lastCreditReset: cycle.start, ...kind
  } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  if (wallet.createdAt && wallet.createdAt.getTime() === wallet.updatedAt.getTime()) logger.info({ event: 'credit.wallet.created', userId: String(user._id) });
  wallet = await resetMonthlyCreditsIfNeeded(user, plan, wallet, now);
  return { user, plan, wallet };
}

/** The fields that start a fresh nudge cycle (50/80/100 % warnings) for the given cycle. */
const freshNudges = (cycle, now) => ({ nudgeCycleStart: cycle.start, nudge80AcknowledgedAt: null,
  usageNudges: { cycleKey: `${cycle.start.toISOString()}_${cycle.end.toISOString()}`, handledThresholds: [], updatedAt: now } });

/**
 * Writes `set` only if the wallet is still the one read (updatedAt): of two concurrent readers, one applies the change and the other gets
 * the stored result. The winner records one ledger row under `entry.key` (idempotent), so a repeated or concurrent run adds nothing.
 */
async function applyAllowanceChange(user, plan, wallet, set, entry) {
  const updated = await CreditWallet.findOneAndUpdate({ _id: wallet._id, updatedAt: wallet.updatedAt }, { $set: set }, { new: true });
  if (!updated) return CreditWallet.findById(wallet._id);
  if (entry) {
    await CreditTransaction.updateOne({ idempotencyKey: entry.key }, { $setOnInsert: { userId: user._id, type: entry.type, amount: 0,
      balanceAfter: available(updated), reason: entry.reason, idempotencyKey: entry.key, metadata: { plan: plan.slug || plan.name } } }, { upsert: true });
    logger.info({ event: entry.event, userId: String(user._id), remainingCredits: available(updated) });
  }
  return updated;
}

/**
 * Free: one grant of credits per account, never renewed, never changed by a later change of the Free plan's allowance.
 *   - a wallet already on the one-time rule: unchanged;
 *   - a wallet from before this rule: keeps its current remaining balance, and gets no more refills;
 *   - back from a paid plan: what is left of the account's one Free grant, never a new one. A wallet that never had it (created on a
 *     paid plan after this rule) gets it now.
 */
async function applyOneTimeAllowance(user, plan, wallet, now) {
  if (wallet.allowanceKind === 'one_time') return wallet;
  const cycle = calendarMonthCycle(now);
  if (!wallet.allowanceKind) {
    return applyAllowanceChange(user, plan, wallet, { allowanceKind: 'one_time', freeAllowanceGrantedAt: wallet.freeAllowanceGrantedAt || now },
      { key: `free-one-time:${user._id}`, type: 'PLAN_ALLOWANCE_CHANGE', reason: 'Free credits no longer refill', event: 'credit.free_one_time' });
  }
  const credits = wallet.freeAllowanceGrantedAt ? Number(wallet.freeCreditsRemaining || 0) : allowance(plan);
  return applyAllowanceChange(user, plan, wallet, { allowanceKind: 'one_time', freeAllowanceGrantedAt: wallet.freeAllowanceGrantedAt || now,
    freeCreditsRemaining: 0, monthlyCredits: credits, monthlyCreditsUsed: 0, billingCycleStart: cycle.start, billingCycleEnd: cycle.end,
    lastCreditReset: now, ...freshNudges(cycle, now) },
  { key: `allowance-kind:${user._id}:one_time:${new Date(wallet.updatedAt).toISOString()}`, type: 'PLAN_ALLOWANCE_CHANGE',
    reason: 'Returned to the Free plan', event: 'credit.free_returned' });
}

/**
 * A paid plan: the full allowance each calendar month (Oman time); unused plan credits do not carry over. A plan change within the month
 * keeps what was used (new allowance minus used). Coming from Free, the paid plan starts with its full allowance (no proration) and what is
 * left of the Free grant is kept for a later return to Free. A wallet from before this rule is treated as having had its Free grant.
 */
async function applyMonthlyAllowance(user, plan, wallet, now) {
  const cycle = calendarMonthCycle(now); const nextAllowance = allowance(plan);
  if (wallet.allowanceKind === 'one_time') {
    return applyAllowanceChange(user, plan, wallet, { allowanceKind: 'monthly', freeCreditsRemaining: monthlyRemaining(wallet),
      monthlyCredits: nextAllowance, monthlyCreditsUsed: 0, billingCycleStart: cycle.start, billingCycleEnd: cycle.end, lastCreditReset: now,
      ...freshNudges(cycle, now) },
    { key: `allowance-kind:${user._id}:monthly:${new Date(wallet.updatedAt).toISOString()}`, type: 'PLAN_ALLOWANCE_CHANGE',
      reason: 'Paid plan started', event: 'credit.paid_plan_started' });
  }
  const legacy = wallet.allowanceKind ? {} : { allowanceKind: 'monthly', freeCreditsRemaining: 0,
    freeAllowanceGrantedAt: wallet.freeAllowanceGrantedAt || wallet.createdAt || now };
  const expired = new Date(wallet.billingCycleEnd) <= now || new Date(wallet.billingCycleStart) < cycle.start;
  const changed = Number(wallet.monthlyCredits) !== nextAllowance;
  if (expired) {
    return applyAllowanceChange(user, plan, wallet, { ...legacy, monthlyCredits: nextAllowance, monthlyCreditsUsed: 0,
      billingCycleStart: cycle.start, billingCycleEnd: cycle.end, lastCreditReset: now, ...freshNudges(cycle, now) },
    { key: `monthly-reset:${user._id}:${cycle.start.toISOString()}`, type: 'MONTHLY_RESET', reason: 'Monthly credit reset', event: 'credit.monthly_reset' });
  }
  const end = new Date(wallet.billingCycleEnd).getTime() !== cycle.end.getTime() ? { billingCycleEnd: cycle.end } : {};
  if (changed) {
    return applyAllowanceChange(user, plan, wallet, { ...legacy, ...end, monthlyCredits: nextAllowance },
      { key: `allowance-change:${user._id}:${nextAllowance}:${cycle.start.toISOString()}`, type: 'PLAN_ALLOWANCE_CHANGE',
        reason: 'Plan allowance change', event: 'credit.plan_allowance_change' });
  }
  // A wallet from before this rule whose cycle started this month: same credits, its cycle now ends on the 1st of next month.
  return Object.keys({ ...legacy, ...end }).length ? applyAllowanceChange(user, plan, wallet, { ...legacy, ...end }) : wallet;
}

/**
 * The plan credits left once resetMonthlyCreditsIfNeeded has run for this plan at `now`, without writing anything (the same rules as the
 * functions above). For lists that read stored wallets, so a teacher who has not been active since the 1st is not shown last month's
 * remainder. No wallet yet: the plan's allowance (what the first read creates).
 */
function projectedMonthlyRemaining(wallet, plan, now = new Date()) {
  const next = allowance(plan);
  if (!wallet) return next;
  const used = Number(wallet.monthlyCreditsUsed || 0);
  if (isOneTimePlan(plan)) {
    if (wallet.allowanceKind !== 'monthly') return monthlyRemaining(wallet);
    return wallet.freeAllowanceGrantedAt ? Math.max(Number(wallet.freeCreditsRemaining || 0), 0) : next;
  }
  if (wallet.allowanceKind === 'one_time') return next;
  const cycle = calendarMonthCycle(now);
  const expired = new Date(wallet.billingCycleEnd) <= now || new Date(wallet.billingCycleStart) < cycle.start;
  return expired ? next : Math.max(next - used, 0);
}

async function resetMonthlyCreditsIfNeeded(user, plan, wallet, now = new Date()) {
  return isOneTimePlan(plan) ? applyOneTimeAllowance(user, plan, wallet, now) : applyMonthlyAllowance(user, plan, wallet, now);
}

async function canRunAssessment(userOrId) {
  const state = await getOrCreateWallet(userOrId); const count = available(state.wallet);
  logger.info({ event: 'credit.assessment.checked', userId: String(state.user._id), remainingCredits: count });
  return { ...state, availableCredits: count, allowed: count >= 1 };
}

async function consumeAssessmentCredit({ userId, submissionId, assignmentId, assessmentId, reason = 'AI Assessment' }) {
  const state = await getOrCreateWallet(userId);
  const result = await require('./durableCreditMutation.service').mutate({
    walletId: state.wallet._id,
    entry: { userId, type: 'ASSESSMENT_DEBIT', amount: -1, reason, submissionId, assignmentId, assessmentId,
      idempotencyKey: `assessment:${submissionId}:${assessmentId}` },
    available,
    decide(wallet) {
      if (available(wallet) < 1) throw insufficient();
      if (wallet.monthlyCreditsUsed < wallet.monthlyCredits) return { increments: { monthlyCreditsUsed: 1 }, bucket: 'monthly' };
      if (wallet.purchasedCredits > 0) return { increments: { purchasedCredits: -1 }, bucket: 'purchased' };
      return { increments: { bonusCredits: -1 }, bucket: 'bonus' };
    }
  });
  if (result.transaction?.status === 'committed') {
    try {
      await evaluateCreditUsageNudge({ userId, beforeWallet: result.beforeWallet,
        afterWallet: result.afterWallet || await CreditWallet.findById(state.wallet._id), transaction: result.transaction });
    } catch (error) {
      logger.error({ event: 'credit_usage_nudge_failed', userId: String(userId), error: error?.message });
    }
  }
  return result;
}

/**
 * Improved Writing Model: one credit for an AI draft of a model answer, charged after the draft was produced and saved (like an assessment,
 * which is charged on completion). Same wallet, buckets and durable, idempotent mutation; its own ledger type so it is never counted as an
 * assessment. Personal wallets only (the caller refuses institution-funded classes).
 */
async function consumeWritingModelCredit({ userId, assignmentId, requestId, reason = 'Improved Writing Model draft' }) {
  const state = await getOrCreateWallet(userId);
  return require('./durableCreditMutation.service').mutate({
    walletId: state.wallet._id,
    entry: { userId, type: 'WRITING_MODEL_DEBIT', amount: -1, reason, assignmentId, assessmentId: String(requestId),
      idempotencyKey: `writing-model:${assignmentId}:${requestId}` },
    available,
    decide(wallet) {
      if (available(wallet) < 1) throw insufficient();
      if (wallet.monthlyCreditsUsed < wallet.monthlyCredits) return { increments: { monthlyCreditsUsed: 1 }, bucket: 'monthly' };
      if (wallet.purchasedCredits > 0) return { increments: { purchasedCredits: -1 }, bucket: 'purchased' };
      return { increments: { bonusCredits: -1 }, bucket: 'bonus' };
    }
  });
}

async function adjustBonusCredits({ userId, amount, reason, idempotencyKey, actorId, metadata = {}, transactionType, referralId, rewardGrantId }) {
  if (!Number.isInteger(amount) || amount === 0) throw Object.assign(new Error('amount must be a non-zero integer'), { statusCode: 400 });
  if (!reason || !String(reason).trim()) throw Object.assign(new Error('reason is required'), { statusCode: 400 });
  const state = await getOrCreateWallet(userId);
  const result = await require('./durableCreditMutation.service').mutate({
    walletId: state.wallet._id, available,
    entry: { userId, amount, reason: String(reason).trim(), idempotencyKey, referralId, rewardGrantId,
      type: transactionType || (actorId ? (amount > 0 ? 'ADMIN_CREDIT' : 'ADMIN_DEBIT') : 'BONUS_CREDIT'),
      metadata: { ...metadata, ...(actorId ? { adminActorId: String(actorId) } : {}) } },
    decide(wallet) {
      if (amount > 0) return { increments: { bonusCredits: amount }, bucket: 'bonus' };
      const monthly = Math.max(wallet.monthlyCredits - wallet.monthlyCreditsUsed, 0);
      if (monthly + wallet.bonusCredits < -amount) throw Object.assign(new Error('Insufficient available credits'), { statusCode: 409, code: 'INSUFFICIENT_ASSESSMENT_CREDITS' });
      const fromMonthly = Math.min(monthly, -amount);
      return { increments: { monthlyCreditsUsed: fromMonthly, bonusCredits: amount + fromMonthly }, bucket: 'monthly_bonus' };
    }
  });
  return result.transaction;
}

const toDto = ({ plan, wallet }) => ({ plan: plan.slug || plan.name, monthlyCredits: wallet.monthlyCredits,
  monthlyCreditsUsed: wallet.monthlyCreditsUsed, monthlyCreditsRemaining: Math.max(wallet.monthlyCredits - wallet.monthlyCreditsUsed, 0),
  purchasedCredits: Number(wallet.purchasedCredits || 0), bonusCredits: wallet.bonusCredits, availableCredits: available(wallet),
  billingCycleStart: wallet.billingCycleStart, billingCycleEnd: wallet.billingCycleEnd,
  // Free credits are given once: no reset date. Paid plan credits renew on the 1st of each month (Oman time).
  creditsRenew: wallet.allowanceKind !== 'one_time', resetDate: wallet.allowanceKind === 'one_time' ? null : wallet.billingCycleEnd,
  usagePercent: wallet.monthlyCredits > 0 ? Math.min(100, Math.round((wallet.monthlyCreditsUsed / wallet.monthlyCredits) * 100)) : 100,
  nudgeThresholds: { soft: plan.assessmentCreditNudges?.softThresholdPercent ?? 50,
    warning: plan.assessmentCreditNudges?.warningThresholdPercent ?? 80 },
  warningAcknowledged: !!wallet.nudge80AcknowledgedAt &&
    String(wallet.nudgeCycleStart || wallet.billingCycleStart) === String(wallet.billingCycleStart) });

async function acknowledgeNudge(userOrId, threshold) {
  if (Number(threshold) !== 80) throw Object.assign(new Error('Only the 80% warning can be acknowledged'), { statusCode: 400 });
  const state = await getOrCreateWallet(userOrId);
  const percent = state.wallet.monthlyCredits > 0 ? (state.wallet.monthlyCreditsUsed / state.wallet.monthlyCredits) * 100 : 100;
  const warning = state.plan.assessmentCreditNudges?.warningThresholdPercent ?? 80;
  if (percent < warning) throw Object.assign(new Error('The usage warning is not active'), { statusCode: 409 });
  state.wallet = await CreditWallet.findByIdAndUpdate(state.wallet._id, { $set: { nudgeCycleStart: state.wallet.billingCycleStart,
    nudge80AcknowledgedAt: new Date() } }, { new: true });
  return state;
}

module.exports = { consumeWritingModelCredit, cycleFor, calendarMonthCycle, isOneTimePlan, OMAN_OFFSET_MS, projectedMonthlyRemaining, available, allowance, getOrCreateWallet, resetMonthlyCreditsIfNeeded, canRunAssessment,
  consumeAssessmentCredit, addBonusCredits: adjustBonusCredits, adjustBonusCredits, acknowledgeNudge, toDto, insufficient };
