'use strict';
const service = require('../services/paypal/autoRenewal.service');
const { PayPalClient } = require('../services/paypal/paypalClient.service');
const logger = require('../utils/logger');

// PayPal's own error texts are not shown: only messages written for the teacher (they carry a status code of ours).
const run = work => async (req, res) => {
  try { return res.json({ success: true, data: await work(req) }); }
  catch (error) {
    const own = error?.statusCode && error.code !== 'PAYPAL_API_ERROR';
    if (!own) logger.error({ event: 'auto_renewal_request_failed', code: error?.code, issue: error?.providerIssue });
    return res.status(error?.statusCode || 500).json({ success: false, code: error?.code || 'AUTO_RENEWAL_FAILED',
      message: own ? error.message : 'PayPal could not complete this request. Please try again.' });
  }
};

module.exports = {
  preview: run(req => service.preview({ user: req.user, planSlug: req.query.planCode, billingPeriod: req.query.billingPeriod })),
  create: run(req => service.create({ user: req.user, planSlug: req.body.planCode, billingPeriod: req.body.billingPeriod,
    attemptId: req.body.checkoutAttemptId, agreedAmount: req.body.agreedAmount, agreedCurrency: req.body.agreedCurrency, client: new PayPalClient() })),
  reconcile: run(req => service.reconcileCheckout({ user: req.user, attemptId: req.body.checkoutAttemptId, client: new PayPalClient() })),
  cancel: run(req => service.cancel({ user: req.user, client: new PayPalClient() }))
};
