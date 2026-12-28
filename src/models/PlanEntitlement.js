'use strict';

const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  planId: { type: mongoose.Schema.Types.ObjectId, ref: 'Plan', required: true },
  planSlug: { type: String, required: true, trim: true, lowercase: true },
  billingPeriod: { type: String, required: true, enum: ['monthly', 'annual', 'custom'] },
  status: { type: String, required: true, enum: ['active', 'scheduled', 'expired', 'revoked', 'refunded', 'superseded'], index: true },
  source: { type: String, required: true, enum: ['paypal', 'admin'], index: true },
  startsAt: { type: Date, required: true },
  endsAt: { type: Date, default: null },
  // The plan's day of the month in Oman time (utils/omanCalendar.js). Set when a renewal continues a term; otherwise it is the start day.
  anchorDay: { type: Number, min: 1, max: 31 },
  autoRenew: { type: Boolean, required: true, default: false },
  // Auto-renewal: the subscription and the payment behind this term. A grace term (after a renewal that was not paid) has no payment.
  renewalSubscriptionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AutoRenewalSubscription' },
  subscriptionPaymentId: { type: mongoose.Schema.Types.ObjectId, ref: 'SubscriptionPayment' },
  grace: { type: Boolean },
  graceForTermId: { type: mongoose.Schema.Types.ObjectId, ref: 'PlanEntitlement' },
  paymentProvider: { type: String, enum: ['paypal'], default: undefined },
  paymentAttemptId: { type: mongoose.Schema.Types.ObjectId, ref: 'PaymentPurchaseAttempt' },
  providerOrderId: { type: String, trim: true },
  providerCaptureId: { type: String, trim: true },
  activatedAt: Date,
  expiredAt: Date,
  revokedAt: Date,
  supersededAt: Date,
  supersededBy: { type: mongoose.Schema.Types.ObjectId, ref: 'PlanEntitlement' },
  supersededReason: String,
  adminOperationId: String,
  adminQuoteId: String,
  paidAmount: String,
  paidCurrency: String,
  refundEventId: { type: String, trim: true },
  adminReason: { type: String, trim: true, maxlength: 500 },
  assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true, versionKey: false });

schema.index({ providerCaptureId: 1 }, { unique: true,
  partialFilterExpression: { providerCaptureId: { $type: 'string' } } });
schema.index({ userId: 1, status: 1 }, { unique: true,
  partialFilterExpression: { status: 'active' } });
schema.index({ userId: 1, status: 1, startsAt: 1, endsAt: 1 });
schema.index({ status: 1, endsAt: 1 });
schema.index({ adminOperationId: 1 }, { unique: true, partialFilterExpression: { adminOperationId: { $type: 'string' } } });
schema.index({ graceForTermId: 1 }, { unique: true, name: 'plan_entitlement_grace_v1',
  partialFilterExpression: { graceForTermId: { $type: 'objectId' } } });

module.exports = mongoose.model('PlanEntitlement', schema);
