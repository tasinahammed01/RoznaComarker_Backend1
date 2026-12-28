'use strict';
// Plan payments that never reached an outcome (locked for review, or waiting for a PayPal event that did not come). `inspect` only reads;
// `resolve` settles one of them. Both ask PayPal for the order first and only ever read there: nothing is charged, captured or refunded.
// A plan is granted only for a completed capture of this attempt's own order with the expected amount, currency and owner.

const PaymentPurchaseAttempt = require('../../models/PaymentPurchaseAttempt');
const PlanEntitlement = require('../../models/PlanEntitlement');
const BillingAccount = require('../../models/BillingAccount');
const Plan = require('../../models/Plan');
const User = require('../../models/user.model');
const Billing = require('../planBilling.service');
const Purchase = require('./paypalPlanPurchase.service');
const { sameMoney } = require('./paypalPurchase.service');

const STUCK_AFTER_MS = 60 * 60 * 1000;
const LIST_LIMIT = 200;
const fail = (code, message) => Object.assign(new Error(message), { code });
const refuse = reason => ({ action: 'refuse', reason });

/** Only the two reads this tool needs. Whatever client is passed in, it cannot create, capture or refund. */
const readOnly = client => ({ getOrder: id => client.getOrder(id), getCapture: id => client.getCapture(id) });

function stuckFilter(now = new Date()) {
  return { provider: 'paypal', purpose: 'plan_purchase', $or: [{ status: 'review_required' },
    { status: { $in: ['capturing', 'captured', 'failed'] }, captureAttemptedAt: { $lte: new Date(now.getTime() - STUCK_AFTER_MS) } }] };
}

/** What may be done with this payment, from PayPal's own answer and the stored state. Reads only. */
async function decide(attempt, client) {
  if (['fulfilled', 'refunded', 'cancelled'].includes(attempt.status)) return { action: 'none', reason: 'ALREADY_SETTLED' };
  if (['creating', 'approval_pending'].includes(attempt.status)) return refuse('CHECKOUT_STILL_OPEN');
  if (!attempt.pricingSnapshot) return refuse('OLD_ORDER_WITHOUT_QUOTE');
  if (!attempt.providerOrderId) return refuse('NO_PAYPAL_ORDER');
  if (await PlanEntitlement.exists({ paymentAttemptId: attempt._id })) return refuse('PLAN_ALREADY_GRANTED_CHECK_REFUND');
  let order; let capture;
  try { order = await client.getOrder(attempt.providerOrderId); } catch { return refuse('PAYPAL_ORDER_UNREADABLE'); }
  try { capture = Purchase.matchedCapture(order, attempt); }
  catch (error) {
    return refuse(error.code === 'PAYPAL_ENVIRONMENT_MISMATCH' ? 'OTHER_PAYPAL_ENVIRONMENT'
      : String(order?.status || '').toUpperCase() !== 'COMPLETED' ? 'NOT_PAID_AT_PAYPAL' : 'PAYPAL_DETAILS_DO_NOT_MATCH');
  }
  if (Purchase.isDeclinedCapture(capture)) return { action: 'release', reason: 'DECLINED_AT_PAYPAL', capture };
  if (Purchase.isPendingCapture(capture)) {
    return attempt.status === 'capturing' && attempt.failureCode === Purchase.CAPTURE_PENDING
      ? { action: 'none', reason: 'WAITING_FOR_PAYPAL' } : { action: 'wait', reason: 'PENDING_AT_PAYPAL', capture };
  }
  const status = String(capture.status).toUpperCase();
  if (status === 'REFUNDED') {
    let details; try { details = await client.getCapture(capture.id); } catch { return refuse('PAYPAL_CAPTURE_UNREADABLE'); }
    return sameMoney(details?.seller_receivable_breakdown?.total_refunded_amount, attempt.expectedAmount, attempt.currency)
      ? { action: 'refunded', reason: 'FULLY_REFUNDED_AT_PAYPAL', capture } : refuse('REFUND_AMOUNT_UNCLEAR');
  }
  if (status !== 'COMPLETED') return refuse('PAYPAL_STATUS_NEEDS_A_PERSON');
  if (await PaymentPurchaseAttempt.exists({ provider: 'paypal', providerCaptureId: capture.id, _id: { $ne: attempt._id } })
    || await PlanEntitlement.exists({ providerCaptureId: capture.id })) return refuse('CAPTURE_BELONGS_TO_ANOTHER_PAYMENT');
  const account = await BillingAccount.findOne({ userId: attempt.userId }).lean();
  if (account?.pendingAttempt !== attempt.attemptId) return refuse('CHECKOUT_NO_LONGER_HELD');
  if (!await Plan.exists({ slug: attempt.planSlug, isActive: true })) return refuse('PLAN_NOT_AVAILABLE');
  let context; try { context = await Billing.context(attempt.userId); } catch { return refuse('ACCOUNT_NOT_ELIGIBLE'); }
  if (!await Billing.unchangedSinceQuote(context, attempt.pricingSnapshot)) return refuse('ACCOUNT_PLAN_CHANGED');
  return { action: 'grant', reason: 'COMPLETED_AT_PAYPAL', capture };
}

const summary = (attempt, decision) => ({ attemptId: attempt.attemptId, userId: String(attempt.userId), plan: attempt.planSlug,
  period: attempt.billingPeriod, amount: attempt.expectedAmount, currency: attempt.currency, status: attempt.status,
  failureCode: attempt.failureCode || null, createdAt: attempt.createdAt, action: decision.action, reason: decision.reason });

async function inspect({ client, attemptId }) {
  const paypal = readOnly(client);
  const attempts = await PaymentPurchaseAttempt.find(attemptId ? { provider: 'paypal', purpose: 'plan_purchase', attemptId } : stuckFilter())
    .sort({ createdAt: 1 }).limit(LIST_LIMIT);
  if (attemptId && !attempts.length) throw fail('PAYMENT_NOT_FOUND', 'No plan payment has this attempt id.');
  const rows = [];
  for (const attempt of attempts) rows.push(summary(attempt, await decide(attempt, paypal)));
  return rows;
}

async function wait(attempt, capture, resolution) {
  return Billing.transaction(async session => {
    const saved = await PaymentPurchaseAttempt.findById(attempt._id).session(session);
    if (saved.status !== attempt.status) throw fail('PAYMENT_CHANGED', 'The payment changed meanwhile. Run the check again.');
    await Billing.auditResolution(saved, resolution, 'waiting', session);
    Object.assign(saved, { status: 'capturing', providerCaptureId: capture.id, captureAttemptedAt: saved.captureAttemptedAt || new Date(),
      failureClass: undefined, failureCode: Purchase.CAPTURE_PENDING, safeFailureMessage: Purchase.PENDING_MESSAGE, processingLeaseExpiresAt: new Date() });
    return saved.save({ session });
  });
}

/** Settles one payment. The billing service checks the state again inside its transaction, so a repeated or parallel run changes nothing. */
async function resolve({ client, attemptId, adminEmail, reason }) {
  if (!attemptId) throw fail('ATTEMPT_REQUIRED', 'Name one payment.');
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500) throw fail('REASON_REQUIRED', 'Give a reason of at most 500 characters.');
  const admin = await User.findOne({ email: String(adminEmail || '').trim().toLowerCase(), role: 'admin', isActive: { $ne: false } }).select('_id').lean();
  if (!admin) throw fail('ADMIN_REQUIRED', 'Give the email of an active admin account.');
  const attempt = await PaymentPurchaseAttempt.findOne({ provider: 'paypal', purpose: 'plan_purchase', attemptId });
  if (!attempt) throw fail('PAYMENT_NOT_FOUND', 'No plan payment has this attempt id.');
  const decision = await decide(attempt, readOnly(client));
  const resolution = { adminUserId: admin._id, reason: reason.trim() };
  if (decision.action === 'grant') {
    await Billing.fulfill(attempt, await Plan.findOne({ slug: attempt.planSlug, isActive: true }), decision.capture, new Date(), { resolution });
  } else if (decision.action === 'release') {
    await Billing.settleDeclined(attempt, { failureCode: Purchase.CAPTURE_DECLINED, message: Purchase.DECLINED_MESSAGE, resolution });
  } else if (decision.action === 'refunded') {
    await Billing.settleRefunded(attempt, { resolution });
  } else if (decision.action === 'wait') {
    await wait(attempt, decision.capture, resolution);
  }
  const saved = await PaymentPurchaseAttempt.findById(attempt._id);
  return { ...summary(attempt, decision), changed: !['none', 'refuse'].includes(decision.action), statusNow: saved.status };
}

module.exports = { STUCK_AFTER_MS, inspect, resolve };
