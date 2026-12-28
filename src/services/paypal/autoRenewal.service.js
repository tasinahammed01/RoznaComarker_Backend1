'use strict';
// Auto-renewing PayPal subscriptions (sandbox only, behind PAYPAL_AUTO_RENEWAL_ENABLED; docs/paypal-auto-renewal.md).
//
// The rule: PayPal saying a subscription is ACTIVE gives nothing. Only a payment PayPal lists as COMPLETED, for the right subscription, plan,
// owner, amount and currency, creates a paid term - the same PlanEntitlement a prepaid purchase creates, so plan dates and credits follow the
// same rules. reconcile() does this, and is the one way in for the webhooks, the browser's return and the regular check; running it again
// changes nothing. The switch stops new subscriptions only: people who already subscribed keep being renewed, cancelled and refunded.
const mongoose = require('mongoose');
const User = require('../../models/user.model');
const Account = require('../../models/BillingAccount');
const Plan = require('../../models/Plan');
const Subscription = require('../../models/AutoRenewalSubscription');
const Payment = require('../../models/SubscriptionPayment');
const Entitlement = require('../../models/PlanEntitlement');
const Billing = require('../planBilling.service');
const Terms = require('../planEntitlement.service');
const Renewal = require('../renewalState.service');
const { createNotification } = require('../notification.service');
const { fail, minor, money, planMinor } = require('../billingMoney.service');
const { nextAnchorDay } = require('../../utils/omanCalendar');
const { getPaypalEnvironment, getPaypalRedirectUrls, isAutoRenewalEnabled } = require('../../config/paypal');
const PlanPrices = require('./paypalPlanPrices.service');
const logger = require('../../utils/logger');

const HOUR = 3600000;
const DAY = 24 * HOUR;
/** A first charge that waits for a paid term is taken on that term's last day, so the next term is paid before this one ends. */
const CHARGE_BEFORE_END_MS = 12 * HOUR;
const APPROVAL_DAYS = 3;
const REMINDER_DAYS = 7;
const TERMINAL = ['cancelled', 'expired', 'failed'];
const STATUS = { APPROVAL_PENDING: 'approval_pending', APPROVED: 'approval_pending', ACTIVE: 'active', SUSPENDED: 'suspended',
  CANCELLED: 'cancelled', EXPIRED: 'expired' };
const review = message => fail('AUTO_RENEWAL_REVIEW_REQUIRED', message, 409);
const planLabel = slug => { const name = String(slug).replace(/_(monthly|annual)$/u, ''); return name.charAt(0).toUpperCase() + name.slice(1); };
const oman = date => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Muscat' }).format(new Date(date));

// ---- Checkout ----

const notAvailable = (code, statusCode) => fail(code, 'Auto-renewal is not available for this plan right now. You can still pay for one term.', statusCode);

/** What the buyer is about to agree to: the price, and when the first and the next charge are. Reads only. */
async function preview({ user, planSlug, billingPeriod, now = new Date() }) {
  if (!isAutoRenewalEnabled()) throw fail('AUTO_RENEWAL_UNAVAILABLE', 'Auto-renewal is not available. You can still pay for one term.', 409);
  const plan = await Billing.selectedPlan(planSlug, billingPeriod);
  const cents = planMinor(plan, billingPeriod);
  if (cents < 1) throw fail('PLAN_PRICE_INVALID', 'Plan checkout requires a positive price.');
  const price = { planSlug: plan.slug, billingPeriod, amount: money(cents), currency: String(plan.currency).toUpperCase() };
  if (!await PlanPrices.readyPlanId(price)) throw notAvailable('AUTO_RENEWAL_PRICE_NOT_READY', 409);
  const ctx = await Billing.context(user._id, now);
  if (Billing.recurring(ctx.user) || Terms.recurringPaidThrough(ctx.user, now))
    throw fail('LEGACY_SUBSCRIPTION_ACTIVE', 'Manage existing recurring billing before starting auto-renewal.', 409);
  const paid = ctx.entitlements.filter(term => !term.grace && term.planSlug !== 'free');
  if (paid.some(term => !term.endsAt)) throw fail('PLAN_ENTITLEMENT_CONFLICT', 'Your plan has no end date, so there is nothing to renew.', 409);
  if (!ctx.entitlements.length && ctx.user.plan) {
    // A paid account without a stored term (from before terms were stored): the same answer as the prepaid checkout.
    const cached = await Plan.findById(ctx.user.plan).select('slug').lean();
    if (cached && cached.slug !== 'free' && (!ctx.user.planExpiresAt || ctx.user.planExpiresAt > now))
      throw fail('LEGACY_ENTITLEMENT_REVIEW_REQUIRED', 'Migrate or review this historical paid term before checkout.', 409);
  }
  const live = await Renewal.liveRenewal(user._id);
  if (live && live.status === 'active' && !live.paymentProblemAt && live.planSlug === plan.slug && live.billingPeriod === billingPeriod)
    throw fail('ALREADY_RENEWING', 'This plan already renews automatically.', 409);
  const paidThrough = paid.length ? new Date(Math.max(...paid.map(term => new Date(term.endsAt).getTime()))) : null;
  const waits = paidThrough && paidThrough.getTime() - CHARGE_BEFORE_END_MS > now.getTime() + HOUR;
  const firstChargeAt = waits ? new Date(paidThrough.getTime() - CHARGE_BEFORE_END_MS) : null;
  return { planId: String(plan._id), ...price,
    firstChargeAt, planStartsAt: paidThrough,
    // The day of the charge after the first one: the last day of the first term.
    nextChargeAt: new Date(Terms.addCalendarPeriod(firstChargeAt || now, billingPeriod).getTime() - 1),
    replaces: live ? { planSlug: live.planSlug, billingPeriod: live.billingPeriod } : null };
}

/** PayPal charges what its own plan says, so that must be exactly the price, currency and period we show. */
async function assertProviderPlan(providerPlanId, terms, client) {
  const problem = PlanPrices.planProblem(await client.getPlan(providerPlanId), providerPlanId, terms);
  if (problem) {
    logger.error({ event: 'auto_renewal_plan_mismatch', planSlug: terms.planSlug, billingPeriod: terms.billingPeriod, problem });
    throw notAvailable('AUTO_RENEWAL_PLAN_MISMATCH', 503);
  }
}

const checkoutDto = row => ({ checkoutAttemptId: row.attemptId, subscriptionId: row.providerSubscriptionId, approvalUrl: row.approvalUrl || null,
  status: row.status, amount: row.amount, currency: row.currency, firstChargeAt: row.firstChargeAt || null });

/**
 * Creates the subscription at PayPal for the buyer to approve. The same attempt again (double click, lost answer) gives the same one.
 * agreedAmount and agreedCurrency: the price on the buyer's page when they agreed. If ours is another one by now, they must agree again.
 */
async function create({ user, planSlug, billingPeriod, attemptId, agreedAmount, agreedCurrency, client, now = new Date() }) {
  let row = await Subscription.findOne({ attemptId });
  if (row && (String(row.userId) !== String(user._id) || row.planSlug !== planSlug || row.billingPeriod !== billingPeriod))
    throw fail('AUTO_RENEWAL_ATTEMPT_CONFLICT', 'Start a new checkout for this plan.', 409);
  if (row?.providerSubscriptionId) return checkoutDto(row);
  const terms = await preview({ user, planSlug, billingPeriod, now });
  // A row whose PayPal answer was lost keeps the price it was started with.
  const { amount, currency } = row || terms;
  if (agreedAmount !== amount || agreedCurrency !== currency)
    throw fail('AUTO_RENEWAL_PRICE_CHANGED', `The price has changed to ${terms.currency} ${terms.amount}. Please check it and agree again.`, 409);
  // A prepaid order that may still be paid would give the plan twice.
  if ((await Account.findOne({ userId: user._id }).lean())?.pendingAttempt)
    throw fail('BILLING_CHECKOUT_PENDING', 'Finish or cancel the existing plan checkout first.', 409);
  if (!row) {
    const providerPlanId = await PlanPrices.readyPlanId(terms);
    if (!providerPlanId) throw notAvailable('AUTO_RENEWAL_PRICE_NOT_READY', 409);
    await assertProviderPlan(providerPlanId, terms, client);
    try {
      row = await Subscription.create({ userId: user._id, attemptId, providerEnvironment: getPaypalEnvironment(), providerPlanId,
        planId: terms.planId, planSlug, billingPeriod, amount: terms.amount, currency: terms.currency, firstChargeAt: terms.firstChargeAt || undefined,
        nextCheckAt: new Date(now.getTime() + HOUR) });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      row = await Subscription.findOne({ attemptId, userId: user._id });
      if (!row) throw fail('AUTO_RENEWAL_ATTEMPT_CONFLICT', 'Start a new checkout for this plan.', 409);
    }
  }
  const query = { return: { renewal: attemptId }, cancel: { renewal: attemptId } };
  const urls = getPaypalRedirectUrls('subscription', process.env, query);
  const remote = await client.createSubscription({
    plan_id: row.providerPlanId, custom_id: attemptId,
    ...(row.firstChargeAt ? { start_time: row.firstChargeAt.toISOString().replace(/\.\d{3}Z$/u, 'Z') } : {}),
    // One unpaid renewal suspends the subscription, and a missed amount is not added to a later charge.
    plan: { payment_preferences: { auto_bill_outstanding: false, payment_failure_threshold: 1 } },
    application_context: { brand_name: 'Rubrilo', shipping_preference: 'NO_SHIPPING', user_action: 'SUBSCRIBE_NOW',
      return_url: urls.returnUrl, cancel_url: urls.cancelUrl }
  }, `auto-renewal-create:${attemptId}`);
  if (!remote?.id) throw fail('AUTO_RENEWAL_CREATE_FAILED', 'PayPal did not start the subscription. Please try again.', 502);
  row = await Subscription.findOneAndUpdate({ _id: row._id }, { $set: { providerSubscriptionId: String(remote.id),
    approvalUrl: (remote.links || []).find(link => ['approve', 'payer-action'].includes(link.rel))?.href, ...(row.status === 'creating' ? { status: 'approval_pending' } : {}) } },
  { returnDocument: 'after' });
  logger.info({ event: 'auto_renewal_created', userId: String(user._id), planSlug, billingPeriod, subscriptionId: row.providerSubscriptionId });
  return checkoutDto(row);
}

// ---- Payments ----

/** One completed PayPal payment: exactly one paid term, or a row a person must look at. */
async function applyPayment(sub, entry, now) {
  return Billing.transaction(async session => {
    await Billing.lock(sub.userId, session);
    const known = await Payment.findOne({ providerTransactionId: entry.id }).session(session);
    if (known) return known;
    const id = new mongoose.Types.ObjectId();
    const save = async fields => (await Payment.create([{ _id: id, providerTransactionId: entry.id, subscriptionId: sub._id, userId: sub.userId,
      amount: entry.amount, currency: entry.currency, paidAt: entry.paidAt, ...fields }], { session }))[0];
    if (entry.currency !== sub.currency || entry.cents !== minor(sub.amount)) return save({ status: 'review_required', reviewCode: 'AMOUNT_MISMATCH' });
    const running = await Entitlement.find({ userId: sub.userId, status: { $in: ['active', 'scheduled'] }, grace: { $ne: true }, planSlug: { $ne: 'free' },
      $or: [{ endsAt: null }, { endsAt: { $gt: now } }] }).sort({ endsAt: -1 }).session(session).lean();
    if (running.some(term => !term.endsAt)) return save({ status: 'review_required', reviewCode: 'PLAN_WITHOUT_END' });
    // Follows the last paid term. Paid late but within the grace days: from the day the last term ended. Otherwise it starts now.
    const before = running[0] || await Renewal.unpaidRenewalOf(sub, now, session);
    const startsAt = before ? new Date(before.endsAt) : now;
    const anchorDay = before ? nextAnchorDay(before) : undefined;
    const endsAt = Terms.addCalendarPeriod(startsAt, sub.billingPeriod, anchorDay);
    const active = startsAt <= now;
    const termId = new mongoose.Types.ObjectId();
    if (active) {
      await Entitlement.updateMany({ userId: sub.userId, status: { $in: ['active', 'scheduled'] }, endsAt: { $ne: null, $lte: now } },
        { $set: { status: 'expired', expiredAt: now } }, { session });
      await Entitlement.updateMany({ userId: sub.userId, status: 'active' }, { $set: { status: 'superseded', supersededAt: now, supersededBy: termId,
        supersededReason: 'Paid subscription term' } }, { session });
    }
    await Entitlement.create([{ _id: termId, userId: sub.userId, planId: sub.planId, planSlug: sub.planSlug, billingPeriod: sub.billingPeriod,
      status: active ? 'active' : 'scheduled', source: 'paypal', paymentProvider: 'paypal', startsAt, endsAt, anchorDay, autoRenew: true,
      renewalSubscriptionId: sub._id, subscriptionPaymentId: id, paidAmount: entry.amount, paidCurrency: entry.currency,
      ...(active ? { activatedAt: now } : {}) }], { session });
    if (active) await User.updateOne({ _id: sub.userId }, { $set: { plan: sub.planId, planStartedAt: startsAt, planExpiresAt: endsAt } }, { session });
    logger.info({ event: 'auto_renewal_payment_applied', userId: String(sub.userId), planSlug: sub.planSlug, startsAt, endsAt });
    return save({ status: 'applied', entitlementId: termId });
  });
}

/**
 * Money went back. In full: the term it paid for ends, and if that term was running or still to come, renewal stops too (nobody should be
 * charged again right after a refund). In part, or after the payment was used towards an upgrade: a person decides.
 */
async function applyRefund(sub, entry, { full, eventId, now }) {
  return Billing.transaction(async session => {
    await Billing.lock(sub.userId, session);
    const payment = await Payment.findOne({ providerTransactionId: entry.id }).session(session);
    if (!payment) {
      return (await Payment.create([{ providerTransactionId: entry.id, subscriptionId: sub._id, userId: sub.userId, amount: entry.amount, currency: entry.currency,
        paidAt: entry.paidAt, ...(full ? { status: 'refunded', refundedAt: now } : { status: 'review_required', reviewCode: 'PARTIAL_REFUND' }) }], { session }))[0];
    }
    if (payment.status === 'refunded') return payment;
    const term = payment.entitlementId ? await Entitlement.findById(payment.entitlementId).session(session) : null;
    if (!full || payment.prorationAppliedAt || term?.status === 'superseded') {
      payment.status = 'review_required'; payment.reviewCode = full ? 'REFUND_AFTER_PLAN_CHANGE' : 'PARTIAL_REFUND';
      return payment.save({ session });
    }
    payment.status = 'refunded'; payment.refundedAt = now; payment.reviewCode = undefined;
    if (term && ['active', 'scheduled'].includes(term.status)) {
      const unused = term.endsAt > now;
      term.status = 'refunded'; term.revokedAt = now; term.autoRenew = false; if (eventId) term.refundEventId = eventId;
      await term.save({ session });
      if (unused) await Subscription.updateOne({ _id: sub._id, cancelRequestedAt: null },
        { $set: { cancelRequestedAt: now, cancelReason: 'Payment refunded', nextCheckAt: now } }, { session });
    }
    logger.info({ event: 'auto_renewal_payment_refunded', userId: String(sub.userId) });
    return payment.save({ session });
  });
}

/** PayPal's payment list for a subscription, as { id, status, amount, cents, currency, paidAt }. */
async function transactionsOf(sub, client, now) {
  const from = new Date(Math.max(new Date(sub.createdAt).getTime() - DAY, now.getTime() - 400 * DAY));
  const list = await client.listSubscriptionTransactions(sub.providerSubscriptionId, from.toISOString(), now.toISOString());
  return (list?.transactions || []).filter(item => item?.id).map(item => {
    const gross = item.amount_with_breakdown?.gross_amount || {}; const amount = String(gross.value ?? '');
    let cents = -1; try { cents = minor(amount); } catch { /* not a payment amount: refused by applyPayment */ }
    return { id: String(item.id), status: String(item.status || '').toUpperCase(), amount, cents, currency: String(gross.currency_code || '').toUpperCase(),
      paidAt: item.time ? new Date(item.time) : undefined };
  }).filter(item => !item.amount.startsWith('-'));   // money going back is read from the payment's own status
}

// ---- Keeping in step with PayPal ----

async function remoteOf(sub, client) {
  const remote = await client.getSubscription(sub.providerSubscriptionId);
  if (String(remote?.id || '') !== sub.providerSubscriptionId || String(remote.plan_id || '') !== sub.providerPlanId
    || String(remote.custom_id || '') !== sub.attemptId || !STATUS[String(remote.status || '').toUpperCase()]) {
    await Subscription.updateOne({ _id: sub._id }, { $set: { reviewCode: 'SUBSCRIPTION_MISMATCH', nextCheckAt: new Date(Date.now() + DAY) } });
    throw review('The PayPal subscription does not match the checkout.');
  }
  return remote;
}
const remoteStatus = remote => STATUS[String(remote.status).toUpperCase()];

async function notifyProblem(sub, problemAt) {
  await createNotification({ recipientId: sub.userId, type: 'plan_payment_problem', category: 'ACCOUNT', priority: 'HIGH',
    title: `We could not renew your ${planLabel(sub.planSlug)} plan`,
    description: `The payment did not go through. Your plan stays on for ${Renewal.GRACE_DAYS} days after its last paid day, with no new credits until it is paid. Check your card or PayPal account, or subscribe again.`,
    data: { route: { path: '/billing/paypal/manage' } }, idempotencyKey: `renewal-problem:${sub._id}:${problemAt.toISOString()}` });
}

function nextCheck(sub, status, covered, now) {
  const age = now.getTime() - new Date(sub.createdAt).getTime();
  if (status === 'approval_pending') return new Date(now.getTime() + HOUR);
  // Kept in view while a paid term runs, so a refund is seen even if its webhook is lost.
  if (TERMINAL.includes(status)) return covered ? new Date(now.getTime() + DAY) : null;
  if (sub.cancelRequestedAt) return new Date(now.getTime() + HOUR);
  if (!covered && status === 'active') return new Date(now.getTime() + (age < DAY ? HOUR / 4 : 6 * HOUR));   // approved, payment not seen yet
  const billing = sub.nextBillingAt ? sub.nextBillingAt.getTime() + HOUR : Infinity;
  return new Date(billing > now.getTime() ? Math.min(now.getTime() + DAY, billing) : now.getTime() + 6 * HOUR);
}

/** Brings one subscription in step with PayPal: its status, a cancellation we asked for, and every payment not stored yet. */
async function reconcile(subscriptionId, { client, now = new Date() }) {
  let sub = await Subscription.findById(subscriptionId);
  if (!sub.providerSubscriptionId) {
    // The answer to the create call was lost. A webhook brings the id (handleEvent); without one nobody can have approved it.
    if (now.getTime() - sub.createdAt.getTime() > APPROVAL_DAYS * DAY) { sub.status = 'failed'; sub.nextCheckAt = undefined; await sub.save(); }
    return sub;
  }
  const cancelAsked = Boolean(sub.cancelRequestedAt);
  let remote = await remoteOf(sub, client);
  if (sub.cancelRequestedAt && ['active', 'suspended'].includes(remoteStatus(remote))) {
    try {
      await client.cancelSubscription(sub.providerSubscriptionId, sub.cancelReason || 'Cancelled by the subscriber', `auto-renewal-cancel:${sub.attemptId}`);
      remote = await remoteOf(sub, client);
    } catch (error) {
      logger.error({ event: 'auto_renewal_cancel_failed', userId: String(sub.userId), subscriptionId: sub.providerSubscriptionId, code: error?.code });
    }
  }
  let status = remoteStatus(remote);
  if (status === 'approval_pending' && now.getTime() - sub.createdAt.getTime() > APPROVAL_DAYS * DAY) status = 'expired';   // never approved; a later approval is a webhook
  const info = remote.billing_info || {};
  const nextBillingAt = info.next_billing_time ? new Date(info.next_billing_time) : null;
  const failing = status === 'suspended' || Number(info.failed_payments_count || 0) > 0;
  const failedAt = info.last_failed_payment?.time ? new Date(info.last_failed_payment.time) : now;
  const problemAt = failing ? sub.paymentProblemAt || failedAt : null;
  sub = await Subscription.findOneAndUpdate({ _id: sub._id }, { $set: { status, nextBillingAt, paymentProblemAt: problemAt, lastCheckedAt: now } }, { returnDocument: 'after' });

  if (status !== 'approval_pending') {
    for (const entry of await transactionsOf(sub, client, now)) {
      if (entry.status === 'COMPLETED') {
        const payment = await applyPayment(sub, entry, now);
        if (payment.status === 'review_required') logger.error({ event: 'auto_renewal_payment_review', userId: String(sub.userId), transactionId: entry.id, code: payment.reviewCode });
      } else if (entry.status === 'REFUNDED' || entry.status === 'PARTIALLY_REFUNDED') {
        await applyRefund(sub, entry, { full: entry.status === 'REFUNDED', now });
      }
    }
  }
  sub = await Subscription.findById(sub._id);
  if (sub.cancelRequestedAt && !cancelAsked) return reconcile(sub._id, { client, now });   // a refund just switched it off: tell PayPal now
  if (TERMINAL.includes(status) || sub.cancelRequestedAt) await Renewal.renewalStopped(sub, now);
  // One subscription per account: the newest. A plan change is a new one, so the older ones stop as soon as it is approved.
  const live = await Subscription.find({ userId: sub.userId, ...Renewal.LIVE }).sort({ createdAt: -1 });
  for (const older of live.slice(1)) await requestCancel(older, 'Replaced by a newer subscription', { client, now });

  const user = await User.findById(sub.userId);
  const effective = user ? await Terms.resolveEffectivePlan(user, now) : null;
  const covered = Boolean(effective?.entitlement);
  sub = await Subscription.findById(sub._id);
  if (failing && Renewal.LIVE.status.$in.includes(status) && !sub.cancelRequestedAt) {
    if (covered) await notifyProblem(sub, problemAt);   // a first payment that failed is shown at checkout; there is no plan to keep
    // Suspended and the grace days are over: it is switched off, so a payment months later cannot surprise anyone.
    if (status === 'suspended' && !covered) return requestCancel(sub, 'Renewal was not paid', { client, now });
  }
  sub.nextCheckAt = nextCheck(sub, sub.status, covered, now) || undefined;
  await sub.save();
  return sub;
}

/** Switches renewal off. If PayPal cannot be reached it stays requested, and the regular check asks again. */
async function requestCancel(sub, reason, { client, now = new Date() }) {
  await Subscription.updateOne({ _id: sub._id, cancelRequestedAt: null }, { $set: { cancelRequestedAt: now, cancelReason: reason, nextCheckAt: new Date(now.getTime() + HOUR) } });
  await Renewal.renewalStopped(sub, now);
  try { return await reconcile(sub._id, { client, now }); }
  catch (error) {
    logger.error({ event: 'auto_renewal_cancel_pending', userId: String(sub.userId), code: error?.code });
    return Subscription.findById(sub._id);
  }
}

/** The teacher switches auto-renewal off. The plan stays to the end of what is paid. */
async function cancel({ user, client }) {
  const rows = await Subscription.find({ userId: user._id, status: { $in: ['active', 'suspended'] } }).sort({ createdAt: -1 });
  if (!rows.length) throw fail('AUTO_RENEWAL_NOT_FOUND', 'Auto-renewal is not on for this account.', 404);
  const results = [];
  for (const row of rows) results.push(await requestCancel(row, 'Cancelled by the subscriber', { client }));
  const pending = results.some(row => !TERMINAL.includes(row.status));
  const last = await Entitlement.findOne({ userId: user._id, status: { $in: ['active', 'scheduled'] }, planSlug: { $ne: 'free' }, endsAt: { $gt: new Date() } }).sort({ endsAt: -1 }).lean();
  return { pending, planEndsAt: last?.endsAt || null };
}

/** The browser is back from PayPal. `state`: active (paid), scheduled (approved, charged later), pending, review or ended. */
async function reconcileCheckout({ user, attemptId, client }) {
  const own = await Subscription.findOne({ attemptId, userId: user._id });
  if (!own) throw fail('AUTO_RENEWAL_NOT_FOUND', 'This checkout was not found.', 404);
  const row = await reconcile(own._id, { client });
  const payment = await Payment.findOne({ subscriptionId: row._id }).sort({ createdAt: -1 }).lean();
  const state = payment?.status === 'applied' ? 'active' : payment?.status === 'review_required' ? 'review' : TERMINAL.includes(row.status) ? 'ended'
    : row.status === 'active' && row.firstChargeAt > new Date() ? 'scheduled' : 'pending';
  const term = payment?.entitlementId ? await Entitlement.findById(payment.entitlementId).lean() : null;
  return { state, planSlug: row.planSlug, billingPeriod: row.billingPeriod, amount: row.amount, currency: row.currency,
    firstChargeAt: row.firstChargeAt || null, nextChargeAt: row.nextBillingAt || null, planStartsAt: term?.startsAt || null, planEndsAt: term?.endsAt || null };
}

/** For the plan page: the subscription that renews, or null. Nothing from PayPal but dates and the price. */
async function summary(userId) {
  const row = await Renewal.liveRenewal(userId);
  if (!row) return null;
  const grace = await Entitlement.findOne({ userId, status: 'active', grace: true, endsAt: { $gt: new Date() } }).lean();
  return { planSlug: row.planSlug, billingPeriod: row.billingPeriod, amount: row.amount, currency: row.currency,
    nextChargeAt: row.nextBillingAt || row.firstChargeAt || null, paymentProblem: Boolean(row.paymentProblemAt), graceEndsAt: grace?.endsAt || null };
}

// ---- Webhooks (the signature is already verified) ----

const refundTotal = resource => {
  const value = resource?.total_refunded_amount?.value ?? resource?.amount?.total ?? resource?.amount?.value;
  try { return minor(String(value).replace(/^-/u, '')); } catch { return 0; }
};

/** Handles an event that belongs to an auto-renewal subscription. null: it does not, so the caller goes on as before. */
async function handleEvent(event, client) {
  const resource = event.resource || {}; const type = event.event_type;
  if (type.startsWith('BILLING.SUBSCRIPTION.')) {
    const id = String(resource.id || '').trim(); const attemptId = String(resource.custom_id || '').trim();
    let sub = id && await Subscription.findOne({ providerSubscriptionId: id });
    if (!sub && id && attemptId) sub = await Subscription.findOneAndUpdate({ attemptId, providerSubscriptionId: { $exists: false } },
      { $set: { providerSubscriptionId: id } }, { returnDocument: 'after' });
    if (!sub) return null;
    await reconcile(sub._id, { client });
    return { handled: true };
  }
  if (!type.startsWith('PAYMENT.SALE.')) return null;
  const ids = [resource.sale_id, resource.id].map(value => String(value || '').trim()).filter(Boolean);
  const known = await Payment.findOne({ providerTransactionId: { $in: ids } });
  const agreement = String(resource.billing_agreement_id || '').trim();
  const sub = known ? await Subscription.findById(known.subscriptionId) : agreement ? await Subscription.findOne({ providerSubscriptionId: agreement }) : null;
  if (!sub) return { ignored: true };
  await reconcile(sub._id, { client });
  const payment = await Payment.findOne({ providerTransactionId: { $in: ids } });
  // PayPal's payment list can be a moment behind its event. Failing makes PayPal send the event again.
  if (!payment) throw fail('AUTO_RENEWAL_PAYMENT_NOT_LISTED', 'PayPal does not list this payment yet.', 503);
  if (type !== 'PAYMENT.SALE.COMPLETED' && payment.status === 'applied') {
    const full = type === 'PAYMENT.SALE.REVERSED' || refundTotal(resource) >= minor(payment.amount);
    await applyRefund(sub, { id: payment.providerTransactionId }, { full, eventId: event.id, now: new Date() });
    await reconcile(sub._id, { client });
  }
  const after = await Payment.findById(payment._id).lean();
  if (after.status === 'review_required') throw review(`Payment needs review: ${after.reviewCode}`);
  return { handled: true };
}

// ---- The regular check (planEntitlementWorker) ----

/** Finds what a lost webhook missed. Each subscription is claimed first, so two servers never check the same one at once. */
async function processDue({ client, now = new Date(), limit = 25 } = {}) {
  const providerEnvironment = getPaypalEnvironment();
  let checked = 0, failed = 0;
  while (checked + failed < limit) {
    const row = await Subscription.findOneAndUpdate({ providerEnvironment, nextCheckAt: { $type: 'date', $lte: now } },
      { $set: { nextCheckAt: new Date(now.getTime() + HOUR) } }, { sort: { nextCheckAt: 1 } });
    if (!row) break;
    client ||= new (require('./paypalClient.service').PayPalClient)();
    try { await reconcile(row._id, { client, now }); checked += 1; }
    catch (error) { failed += 1; logger.error({ event: 'auto_renewal_check_failed', subscriptionId: row.providerSubscriptionId, code: error?.code }); }
  }
  const soon = await Subscription.find({ providerEnvironment, ...Renewal.LIVE, billingPeriod: 'annual',
    nextBillingAt: { $gt: now, $lte: new Date(now.getTime() + REMINDER_DAYS * DAY) } }).lean();
  for (const row of soon) {
    await createNotification({ recipientId: row.userId, type: 'plan_renewal_reminder', category: 'ACCOUNT', priority: 'HIGH',
      title: `Your yearly ${planLabel(row.planSlug)} plan renews on ${oman(row.nextBillingAt)}`,
      description: `PayPal will charge ${row.amount} ${row.currency}. To stop it, turn off auto-renewal before that day.`,
      data: { route: { path: '/billing/paypal/manage' } }, idempotencyKey: `renewal-reminder:${row._id}:${row.nextBillingAt.toISOString().slice(0, 10)}` });
  }
  return { checked, failed, reminders: soon.length };
}

module.exports = { preview, create, reconcile, reconcileCheckout, cancel, summary, handleEvent, processDue, CHARGE_BEFORE_END_MS };
