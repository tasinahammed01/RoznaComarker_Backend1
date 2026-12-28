const mongoose = require('mongoose');
const CreditWallet = require('../models/CreditWallet');
const CreditTransaction = require('../models/CreditTransaction');
const User = require('../models/user.model');
const PlanEntitlement = require('../models/PlanEntitlement');
const { OMAN_OFFSET_MS, creditPeriod } = require('../utils/omanCalendar');
const { ensureActivePlan } = require('../middlewares/usage.middleware');
const logger = require('../utils/logger');
const { evaluateCreditUsageNudge } = require('./creditUsageNudge.service');

const insufficient = () => Object.assign(new Error('You have used all your Assessment Credits for this billing cycle.'), {
  statusCode: 403, code: 'INSUFFICIENT_ASSESSMENT_CREDITS'
});
const available = (wallet) => Math.max(Number(wallet.monthlyCredits) - Number(wallet.monthlyCreditsUsed), 0) +
  Number(wallet.purchasedCredits || 0) + Number(wallet.bonusCredits);

// Paid plan credits follow the dates of the paid term (utils/omanCalendar.js): one allowance per monthly period, on yearly plans too, reset at
// 00:00 Oman time the day after the period's last day. A monthly term is one period, so new credits need a renewal, and a renewal bought early
// starts only when its own term starts. Unused plan credits are dropped at the reset; purchased and bonus credits never expire.

/** The calendar month (Oman time) that contains `now`: only the stored dates of a Free wallet, whose credits never renew. */
function calendarMonthCycle(now = new Date()) {
  const local = new Date(now.getTime() + OMAN_OFFSET_MS);
  const year = local.getUTCFullYear(), month = local.getUTCMonth();
  return { start: new Date(Date.UTC(year, month, 1) - OMAN_OFFSET_MS), end: new Date(Date.UTC(year, month + 1, 1) - OMAN_OFFSET_MS) };
}

/** The running paid term behind `plan`, or null (older recurring PayPal billing, or a paid account without a stored term). */
async function loadTerm(user, now) {
  if (String(user.paypalSubscriptionStatus || '').toUpperCase() === 'ACTIVE' && user.paypalSubscriptionId) return null;
  return PlanEntitlement.findOne({ userId: user._id, status: 'active', startsAt: { $lte: now },
    $or: [{ endsAt: null }, { endsAt: { $gt: now } }] }).lean();
}
const termOfPlan = (term, plan) => (term && String(term.planId) === String(plan?._id) ? term : null);
/** The paid term an upgrade replaced. Only for PayPal purchases: an admin assignment always starts a full new period. */
const REPLACED = { status: 'superseded', planSlug: { $ne: 'free' }, grace: { $ne: true } };
const loadReplaced = term => (term?.source === 'paypal' ? PlanEntitlement.findOne({ ...REPLACED, userId: term.userId, supersededBy: term._id }).lean() : null);

/** The current credit period: of the term, or, without a stored term, of the plan's start date. */
function cycleFor(user, term, now = new Date()) {
  if (term) return creditPeriod(term, now);
  const recurring = String(user?.paypalSubscriptionStatus || '').toUpperCase() === 'ACTIVE' && user.paypalCurrentPeriodStart;
  const start = new Date(recurring || user?.planStartedAt || user?.createdAt || now);
  return creditPeriod({ startsAt: Number.isFinite(start.getTime()) && start <= now ? start : now }, now);
}

/**
 * What the current period means for a stored paid wallet: 'renew' (full allowance), 'keep' (new dates, used credits still count) or 'none'.
 *   - same term: renew when a new period has started;
 *   - an upgrade: the credits used in the period it replaced still count; the next period is full;
 *   - the grace days after a renewal that was not paid: never new credits, what is left stays usable;
 *   - any other new term (purchase, renewal, downgrade, admin assignment): renew;
 *   - a wallet from before this rule, or no stored term: renew only if a period has started since its last reset.
 */
function periodChange(wallet, term, replaced, cycle, now) {
  const adopted = wallet.creditTermId !== undefined; const held = wallet.creditTermId ? String(wallet.creditTermId) : null;
  const started = new Date(wallet.billingCycleStart);
  if (term?.grace) return held === String(term._id) ? 'none' : 'keep';
  if (adopted && held === (term ? String(term._id) : null)) return new Date(wallet.billingCycleEnd) <= now || started < cycle.start ? 'renew' : 'none';
  const lastReset = Math.max(new Date(wallet.lastCreditReset).getTime() || 0, new Date(wallet.createdAt || 0).getTime());
  if (term && replaced && cycle.start.getTime() === new Date(term.startsAt).getTime()) {
    const before = creditPeriod(replaced, new Date(new Date(term.startsAt).getTime() - 1));
    if (held ? held === String(replaced._id) && started >= before.start : lastReset >= before.start.getTime()) return 'keep';
  }
  if (term && (held || (adopted && term.adminOperationId))) return 'renew';
  return lastReset < cycle.start.getTime() ? 'renew' : 'keep';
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

async function getOrCreateWallet(userOrId, retry = true) {
  const user = await getUser(userOrId);
  if (user.role !== 'teacher') throw Object.assign(new Error('Credit wallets are available to teachers only'), { statusCode: 403 });
  const plan = await ensureActivePlan(user);
  const now = new Date(); const cycle = calendarMonthCycle(now); const monthlyCredits = allowance(plan);
  // A wallet created on Free holds the account's one Free grant; one created on a paid plan gets it the first time it is on Free.
  const kind = isOneTimePlan(plan) ? { allowanceKind: 'one_time', freeAllowanceGrantedAt: now } : { allowanceKind: 'monthly' };
  let wallet = await CreditWallet.findOneAndUpdate({ userId: user._id }, { $setOnInsert: {
    userId: user._id, monthlyCredits, monthlyCreditsUsed: 0, purchasedCredits: 0, bonusCredits: 0,
    billingCycleStart: cycle.start, billingCycleEnd: cycle.end, lastCreditReset: now, ...kind
  } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  if (wallet.createdAt && wallet.createdAt.getTime() === wallet.updatedAt.getTime()) logger.info({ event: 'credit.wallet.created', userId: String(user._id) });
  // Read after the wallet: if the plan changed since it was resolved above, start again instead of applying the old plan to the new wallet.
  const term = await loadTerm(user, new Date());
  if (retry && term && !termOfPlan(term, plan)) return getOrCreateWallet(user._id, false);
  wallet = await resetMonthlyCreditsIfNeeded(user, plan, wallet, now, termOfPlan(term, plan));
  return { user, plan, wallet, ...(term?.grace ? { grace: true } : {}) };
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

/** Warnings already shown stay shown when only the dates of the period change. */
function movedNudges(wallet, cycle) {
  const own = wallet.nudgeCycleStart && new Date(wallet.nudgeCycleStart).getTime() === new Date(wallet.billingCycleStart).getTime();
  return { ...(own ? { nudgeCycleStart: cycle.start } : {}),
    ...(wallet.usageNudges ? { 'usageNudges.cycleKey': `${cycle.start.toISOString()}_${cycle.end.toISOString()}` } : {}) };
}

/**
 * A paid plan: see periodChange. Coming from Free, the paid plan starts with its full allowance and what is left of the Free grant is kept
 * for a later return to Free. A wallet without `allowanceKind` is treated as having had its Free grant.
 */
async function applyMonthlyAllowance(user, plan, wallet, now, term) {
  const cycle = cycleFor(user, term, now); const nextAllowance = allowance(plan); const creditTermId = term?._id || null;
  if (wallet.allowanceKind === 'one_time') {
    return applyAllowanceChange(user, plan, wallet, { allowanceKind: 'monthly', creditTermId, freeCreditsRemaining: monthlyRemaining(wallet),
      monthlyCredits: nextAllowance, monthlyCreditsUsed: 0, billingCycleStart: cycle.start, billingCycleEnd: cycle.end, lastCreditReset: now,
      ...freshNudges(cycle, now) },
    { key: `allowance-kind:${user._id}:monthly:${new Date(wallet.updatedAt).toISOString()}`, type: 'PLAN_ALLOWANCE_CHANGE',
      reason: 'Paid plan started', event: 'credit.paid_plan_started' });
  }
  const legacy = wallet.allowanceKind ? {} : { allowanceKind: 'monthly', freeCreditsRemaining: 0,
    freeAllowanceGrantedAt: wallet.freeAllowanceGrantedAt || wallet.createdAt || now };
  const change = periodChange(wallet, term, term && String(wallet.creditTermId) !== String(term._id) ? await loadReplaced(term) : null, cycle, now);
  const changed = Number(wallet.monthlyCredits) !== nextAllowance;
  if (change === 'renew') {
    return applyAllowanceChange(user, plan, wallet, { ...legacy, creditTermId, monthlyCredits: nextAllowance, monthlyCreditsUsed: 0,
      billingCycleStart: cycle.start, billingCycleEnd: cycle.end, lastCreditReset: now, ...freshNudges(cycle, now) },
    { key: `monthly-reset:${user._id}:${cycle.start.toISOString()}`, type: 'MONTHLY_RESET', reason: 'Monthly credit reset', event: 'credit.monthly_reset' });
  }
  const dates = change === 'keep' || new Date(wallet.billingCycleEnd).getTime() !== cycle.end.getTime()
    ? { creditTermId, billingCycleStart: cycle.start, billingCycleEnd: cycle.end, ...movedNudges(wallet, cycle) } : {};
  if (changed) {
    return applyAllowanceChange(user, plan, wallet, { ...legacy, ...dates, monthlyCredits: nextAllowance },
      { key: `allowance-change:${user._id}:${nextAllowance}:${cycle.start.toISOString()}`, type: 'PLAN_ALLOWANCE_CHANGE',
        reason: 'Plan allowance change', event: 'credit.plan_allowance_change' });
  }
  return Object.keys({ ...legacy, ...dates }).length ? applyAllowanceChange(user, plan, wallet, { ...legacy, ...dates }) : wallet;
}

/**
 * The plan credits left once resetMonthlyCreditsIfNeeded has run for this plan at `now`, without writing anything (the same rules as the
 * functions above). For lists that read stored wallets, so a teacher who has not been active since the last reset is not shown the old
 * remainder. `account` holds the user and what termsByUser found for them. No wallet yet: the plan's allowance (what the first read creates).
 */
function projectedMonthlyRemaining(wallet, plan, now = new Date(), { user, term: running, replaced } = {}) {
  const next = allowance(plan);
  if (!wallet) return next;
  const used = Number(wallet.monthlyCreditsUsed || 0);
  if (isOneTimePlan(plan)) {
    if (wallet.allowanceKind !== 'monthly') return monthlyRemaining(wallet);
    return wallet.freeAllowanceGrantedAt ? Math.max(Number(wallet.freeCreditsRemaining || 0), 0) : next;
  }
  if (wallet.allowanceKind === 'one_time') return next;
  const term = termOfPlan(running, plan);
  return periodChange(wallet, term, term ? replaced : null, cycleFor(user, term, now), now) === 'renew' ? next : Math.max(next - used, 0);
}

/** For projectedMonthlyRemaining: each user's running term and the term an upgrade replaced, by user id. Reads only. */
async function termsByUser(users, now = new Date()) {
  const billed = users.filter(user => !(String(user.paypalSubscriptionStatus || '').toUpperCase() === 'ACTIVE' && user.paypalSubscriptionId));
  const terms = await PlanEntitlement.find({ userId: { $in: billed.map(user => user._id) }, status: 'active', startsAt: { $lte: now },
    $or: [{ endsAt: null }, { endsAt: { $gt: now } }] }).lean();
  const bought = terms.filter(term => term.source === 'paypal');
  const replaced = bought.length ? await PlanEntitlement.find({ ...REPLACED, userId: { $in: bought.map(term => term.userId) },
    supersededBy: { $in: bought.map(term => term._id) } }).lean() : [];
  const byNew = new Map(replaced.map(item => [String(item.supersededBy), item]));
  return new Map(terms.map(term => [String(term.userId), { term, replaced: byNew.get(String(term._id)) || null }]));
}

/** `term`: the running paid term of this plan when the caller has read it; left out, it is read here. */
async function resetMonthlyCreditsIfNeeded(user, plan, wallet, now = new Date(), term = undefined) {
  if (isOneTimePlan(plan)) return applyOneTimeAllowance(user, plan, wallet, now);
  return applyMonthlyAllowance(user, plan, wallet, now, term === undefined ? termOfPlan(await loadTerm(user, now), plan) : term);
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

const toDto = ({ plan, wallet, grace }) => ({ plan: plan.slug || plan.name, monthlyCredits: wallet.monthlyCredits,
  monthlyCreditsUsed: wallet.monthlyCreditsUsed, monthlyCreditsRemaining: Math.max(wallet.monthlyCredits - wallet.monthlyCreditsUsed, 0),
  purchasedCredits: Number(wallet.purchasedCredits || 0), bonusCredits: wallet.bonusCredits, availableCredits: available(wallet),
  billingCycleStart: wallet.billingCycleStart, billingCycleEnd: wallet.billingCycleEnd,
  // Free credits are given once: no reset date. A paid plan: the end of the current period (new credits then need a running term).
  creditsRenew: wallet.allowanceKind !== 'one_time', resetDate: grace || wallet.allowanceKind === 'one_time' ? null : wallet.billingCycleEnd,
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

module.exports = { consumeWritingModelCredit, cycleFor, periodChange, termOfPlan, termsByUser, calendarMonthCycle, isOneTimePlan, projectedMonthlyRemaining, available, allowance, getOrCreateWallet, resetMonthlyCreditsIfNeeded, canRunAssessment,
  consumeAssessmentCredit, addBonusCredits: adjustBonusCredits, adjustBonusCredits, acknowledgeNudge, toDto, insufficient };
