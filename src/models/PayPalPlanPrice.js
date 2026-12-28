'use strict';
// A PayPal billing plan for one plan, period and price (services/paypal/paypalPlanPrices.service.js). PayPal plans have a fixed price here: a new
// price is a new row and a new PayPal plan, and rows are never deleted, so a subscription on an earlier price is still recognised.
const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  providerEnvironment: { type: String, required: true, enum: ['sandbox', 'live'] },
  planSlug: { type: String, required: true, trim: true, lowercase: true },
  billingPeriod: { type: String, required: true, enum: ['monthly', 'annual'] },
  amount: { type: String, required: true },
  currency: { type: String, required: true, uppercase: true },
  // creating: PayPal was asked, or will be. ready: read back from PayPal and exactly this price. Only a ready row is used at checkout.
  status: { type: String, required: true, enum: ['creating', 'ready'] },
  // false: kept only to recognise subscriptions that already use it (another plan has this price, or PayPal no longer offers it).
  forCheckout: { type: Boolean, required: true, default: true },
  providerPlanId: { type: String, trim: true },
  // Sent to PayPal with the create call: asking again after a lost answer returns the same PayPal plan.
  requestId: { type: String, trim: true },
  source: { type: String, enum: ['admin', 'script', 'env'] }
}, { timestamps: true, versionKey: false });

schema.index({ providerEnvironment: 1, planSlug: 1, billingPeriod: 1, amount: 1, currency: 1 },
  { unique: true, name: 'paypal_plan_price_v1', partialFilterExpression: { forCheckout: true } });
schema.index({ providerPlanId: 1 }, { unique: true, name: 'paypal_plan_price_provider_v1', partialFilterExpression: { providerPlanId: { $type: 'string' } } });

module.exports = mongoose.model('PayPalPlanPrice', schema);
