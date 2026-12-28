'use strict';
// One PayPal subscription started by the auto-renewal checkout (services/paypal/autoRenewal.service.js). It never gives a plan itself: every
// completed payment does (SubscriptionPayment), as a paid term in PlanEntitlement. The older recurring billing on the user record is separate.
const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  // Made by the browser for one checkout; sent to PayPal as custom_id, so a PayPal subscription is tied to its owner.
  attemptId: { type: String, required: true, trim: true },
  providerEnvironment: { type: String, required: true, enum: ['sandbox', 'live'] },
  providerSubscriptionId: { type: String, trim: true },
  providerPlanId: { type: String, required: true, trim: true },
  planId: { type: mongoose.Schema.Types.ObjectId, ref: 'Plan', required: true },
  planSlug: { type: String, required: true, trim: true, lowercase: true },
  billingPeriod: { type: String, required: true, enum: ['monthly', 'annual'] },
  amount: { type: String, required: true },
  currency: { type: String, required: true, uppercase: true },
  status: { type: String, required: true, default: 'creating',
    enum: ['creating', 'approval_pending', 'active', 'suspended', 'cancelled', 'expired', 'failed'] },
  // The first charge, when it waits for the end of a term that is already paid. Empty: charged at once.
  firstChargeAt: Date,
  approvalUrl: String,
  nextBillingAt: Date,
  paymentProblemAt: Date,
  // Set when renewal is switched off here. PayPal is asked until it confirms (status cancelled).
  cancelRequestedAt: Date,
  cancelReason: String,
  reviewCode: String,
  nextCheckAt: Date,
  lastCheckedAt: Date
}, { timestamps: true, versionKey: false });

schema.index({ attemptId: 1 }, { unique: true, name: 'auto_renewal_attempt_v1' });
schema.index({ providerSubscriptionId: 1 }, { unique: true, name: 'auto_renewal_provider_v1',
  partialFilterExpression: { providerSubscriptionId: { $type: 'string' } } });
schema.index({ userId: 1, status: 1 }, { name: 'auto_renewal_user_status_v1' });
schema.index({ nextCheckAt: 1 }, { name: 'auto_renewal_next_check_v1', partialFilterExpression: { nextCheckAt: { $type: 'date' } } });

module.exports = mongoose.model('AutoRenewalSubscription', schema);
