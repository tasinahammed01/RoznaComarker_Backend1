'use strict';
// One payment PayPal took for an AutoRenewalSubscription. Stored once per PayPal transaction, in the same database transaction as the paid
// term it creates, so the same payment (webhook, browser return, daily check) can never give a second term.
const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  providerTransactionId: { type: String, required: true, trim: true },
  subscriptionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AutoRenewalSubscription', required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  amount: { type: String, required: true },
  currency: { type: String, required: true },
  paidAt: Date,
  // review_required: money arrived or went back in a way a person must look at (reviewCode says why).
  status: { type: String, required: true, enum: ['applied', 'refunded', 'review_required'] },
  reviewCode: String,
  entitlementId: { type: mongoose.Schema.Types.ObjectId, ref: 'PlanEntitlement' },
  refundedAt: Date,
  prorationAppliedAt: Date
}, { timestamps: true, versionKey: false });

schema.index({ providerTransactionId: 1 }, { unique: true, name: 'subscription_payment_transaction_v1' });
schema.index({ subscriptionId: 1, createdAt: 1 }, { name: 'subscription_payment_subscription_v1' });

module.exports = mongoose.model('SubscriptionPayment', schema);
