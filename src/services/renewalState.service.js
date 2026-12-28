'use strict';
// Auto-renewal as the rest of the server sees it: is renewal on for this user, and the grace term after a renewal that was not paid.
// Database only (no PayPal), so the plan, credit and account services can use it.
const AutoRenewalSubscription = require('../models/AutoRenewalSubscription');
const PlanEntitlement = require('../models/PlanEntitlement');

const GRACE_DAYS = 10;
const GRACE_MS = GRACE_DAYS * 86400000;
const LIVE = { status: { $in: ['active', 'suspended'] }, cancelRequestedAt: null };
const RENEWAL_ACTIVE_MESSAGE = 'Auto-renewal is on for this account. Turn off auto-renewal on the Account & Plan page first.';

/** The user's subscription that will renew, or null. */
const liveRenewal = (userId, session = null) =>
  AutoRenewalSubscription.findOne({ userId, ...LIVE }).sort({ createdAt: -1 }).session(session).lean();

/**
 * The paid term that ended less than GRACE_DAYS ago and whose renewal by `subscription` is still open, or null. A subscription started after
 * the term ended does not renew it: its first payment starts a new term.
 */
async function unpaidRenewalOf(subscription, now, session = null) {
  const last = await PlanEntitlement.findOne({ userId: subscription.userId, status: { $in: ['active', 'scheduled', 'expired'] },
    grace: { $ne: true }, planSlug: { $ne: 'free' }, endsAt: { $ne: null, $lte: now } }).sort({ endsAt: -1 }).session(session).lean();
  return last && new Date(last.endsAt).getTime() + GRACE_MS > now.getTime() && subscription.createdAt < last.endsAt ? last : null;
}

/** When a paid term ends and its renewal is not paid yet: the same plan for GRACE_DAYS more, once per term, with no new credits. */
async function startGrace(userId, now) {
  const subscription = await liveRenewal(userId);
  const last = subscription && await unpaidRenewalOf(subscription, now);
  if (!last || await PlanEntitlement.exists({ graceForTermId: last._id })) return null;
  try {
    return await PlanEntitlement.create({ userId, planId: last.planId, planSlug: last.planSlug, billingPeriod: last.billingPeriod,
      status: 'active', source: 'paypal', paymentProvider: 'paypal', startsAt: last.endsAt,
      endsAt: new Date(new Date(last.endsAt).getTime() + GRACE_MS), autoRenew: true, grace: true, graceForTermId: last._id,
      renewalSubscriptionId: subscription._id, activatedAt: now });
  } catch (error) {
    if (error?.code !== 11000) throw error;   // another request did it first
    return PlanEntitlement.findOne({ userId, status: 'active', startsAt: { $lte: now }, endsAt: { $gt: now } });
  }
}

/** Renewal is off: paid terms stay to their end; a grace term (not paid) ends now, unless another subscription still renews. */
async function renewalStopped(subscription, now) {
  await PlanEntitlement.updateMany({ renewalSubscriptionId: subscription._id, autoRenew: true }, { $set: { autoRenew: false } });
  if (await liveRenewal(subscription.userId)) return;
  await PlanEntitlement.updateMany({ userId: subscription.userId, grace: true, status: 'active' }, { $set: { status: 'revoked', revokedAt: now } });
}

/** An account that can no longer be used must not be charged: the worker asks PayPal to cancel (autoRenewal.service). */
async function stopRenewalsOf(userId, reason) {
  const now = new Date();
  await AutoRenewalSubscription.updateMany({ userId, status: { $in: ['creating', 'approval_pending', 'active', 'suspended'] },
    cancelRequestedAt: null }, { $set: { cancelRequestedAt: now, cancelReason: reason, nextCheckAt: now } });
}

module.exports = { GRACE_DAYS, GRACE_MS, LIVE, RENEWAL_ACTIVE_MESSAGE, liveRenewal, unpaidRenewalOf, startGrace, renewalStopped, stopRenewalsOf };
