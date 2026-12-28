const express = require('express');

const subscriptionController = require('../controllers/subscription.controller');
const paypalSubscriptionController = require('../controllers/paypalSubscription.controller');
const paypalPlanPurchaseController = require('../controllers/paypalPlanPurchase.controller');
const autoRenewalController = require('../controllers/autoRenewal.controller');
const { verifyJwtToken } = require('../middlewares/jwtAuth.middleware');
const { requireRole } = require('../middlewares/role.middleware');

const { body, query } = require('express-validator');
const { handleValidationResult } = require('../middlewares/validation.middleware');
const { createUserRateLimiter } = require('../middlewares/rateLimit.middleware');

const router = express.Router();

/**
 * @openapi
 * tags:
 *   - name: Subscription
 *     description: Subscription plan and usage endpoints
 */

/**
 * @openapi
 * /api/subscription/me:
 *   get:
 *     tags:
 *       - Subscription
 *     summary: Get my subscription & usage
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Current plan + usage
 *       401:
 *         description: Unauthorized
 */
router.get('/me', verifyJwtToken, subscriptionController.getMySubscription);
router.get('/checkout-plan', verifyJwtToken, requireRole('teacher'), subscriptionController.getCheckoutPlan);
const prepaidBody = [body('planCode').isString().trim().isLength({ min: 1, max: 80 }),
  body('billingPeriod').isIn(['monthly', 'annual']), body('checkoutAttemptId').isUUID(4),
  body('quoteId').optional().isMongoId(),
  body().custom(value => Object.keys(value || {}).every(key => ['planCode', 'billingPeriod', 'checkoutAttemptId', 'quoteId'].includes(key))),
  body('price').not().exists(), body('currency').not().exists(), body('features').not().exists(), body('credits').not().exists()];
router.post('/paypal/orders/create', verifyJwtToken, requireRole('teacher'),
  createUserRateLimiter({ windowMs: 5 * 60 * 1000, limit: 10, event: 'BILLING_RATE_LIMITED', reason: 'paypal_plan_order' }),
  prepaidBody, handleValidationResult, paypalPlanPurchaseController.create);
router.post('/paypal/orders/capture', verifyJwtToken, requireRole('teacher'), body('checkoutAttemptId').isUUID(4),
  body().custom(value => Object.keys(value || {}).every(key => key === 'checkoutAttemptId')),
  handleValidationResult, paypalPlanPurchaseController.capture);
router.post('/paypal/orders/cancel', verifyJwtToken, requireRole('teacher'), body('checkoutAttemptId').isUUID(4),
  body().custom(value => Object.keys(value || {}).every(key => key === 'checkoutAttemptId')),
  handleValidationResult, paypalPlanPurchaseController.cancel);
// Before '/paypal/orders/:attemptId', which would read 'pending' as an attempt id.
router.get('/paypal/orders/pending', verifyJwtToken, requireRole('teacher'), paypalPlanPurchaseController.pending);
router.get('/paypal/orders/:attemptId', verifyJwtToken, requireRole('teacher'), require('express-validator').param('attemptId').isUUID(4),
  handleValidationResult, paypalPlanPurchaseController.status);
router.post(
  '/paypal/create',
  verifyJwtToken,
  requireRole('teacher'),
  createUserRateLimiter({ windowMs: 5 * 60 * 1000, limit: 10, event: 'BILLING_RATE_LIMITED', reason: 'paypal_checkout_user' }),
  body('planCode').isString().trim().notEmpty(),
  body('checkoutAttemptId').isUUID(4),
  body('billingPeriod').optional().isIn(['monthly', 'annual']),
  body().custom(value => Object.keys(value || {}).every(key => ['planCode', 'checkoutAttemptId', 'billingPeriod'].includes(key))),
  body('price').not().exists(), body('currency').not().exists(), body('planId').not().exists(),
  body('credits').not().exists(), body('entitlements').not().exists(),
  handleValidationResult,
  paypalSubscriptionController.create
);
router.post(
  '/paypal/cancel',
  verifyJwtToken,
  requireRole('teacher'),
  createUserRateLimiter({ windowMs: 5 * 60 * 1000, limit: 10, event: 'BILLING_RATE_LIMITED', reason: 'paypal_cancel_user' }),
  body('subscriptionId').not().exists(), body('paypalSubscriptionId').not().exists(),
  body('reason').not().exists(),
  handleValidationResult,
  paypalSubscriptionController.cancel
);
router.post('/paypal/reconcile', verifyJwtToken, requireRole('teacher'),
  createUserRateLimiter({ windowMs: 5 * 60 * 1000, limit: 20, event: 'BILLING_RATE_LIMITED', reason: 'paypal_reconcile_user' }),
  body('checkoutAttemptId').isUUID(4),
  body('billingPeriod').optional().isIn(['monthly', 'annual']),
  body().custom((value) => Object.keys(value || {}).every((key) => key === 'checkoutAttemptId')),
  handleValidationResult, paypalSubscriptionController.reconcile);
router.post(
  '/paypal/change-plan',
  verifyJwtToken,
  requireRole('teacher'),
  createUserRateLimiter({ windowMs: 5 * 60 * 1000, limit: 10, event: 'BILLING_RATE_LIMITED', reason: 'paypal_change_plan_user' }),
  body('targetPlanCode').isString().trim().isLength({ min: 1, max: 80 }),
  body('billingPeriod').optional().isIn(['monthly', 'annual']),
  body('changeAttemptId').isUUID(4),
  body('targetPayPalPlanId').not().exists(), body('providerSubscriptionId').not().exists(),
  body('subscriptionId').not().exists(), body('price').not().exists(), body('credits').not().exists(),
  handleValidationResult,
  paypalSubscriptionController.changePlan
);
router.post(
  '/paypal/change-plan/cancelled',
  verifyJwtToken,
  requireRole('teacher'),
  body('changeAttemptId').isUUID(4),
  body('subscriptionId').not().exists(), body('targetPayPalPlanId').not().exists(),
  handleValidationResult,
  paypalSubscriptionController.changePlanCancelled
);
router.post(
  '/paypal/reconcile-management',
  verifyJwtToken,
  requireRole('teacher'),
  createUserRateLimiter({ windowMs: 5 * 60 * 1000, limit: 20, event: 'BILLING_RATE_LIMITED', reason: 'paypal_reconcile_management_user' }),
  body('subscriptionId').not().exists(), body('paypalSubscriptionId').not().exists(),
  body('providerSubscriptionId').not().exists(), body('userId').not().exists(),
  body('status').not().exists(), body('cancelled').not().exists(), body('planId').not().exists(),
  handleValidationResult,
  paypalSubscriptionController.reconcileManagement
);
router.post(
  '/paypal/change-plan/context',
  verifyJwtToken,
  requireRole('teacher'),
  createUserRateLimiter({ windowMs: 5 * 60 * 1000, limit: 20, event: 'BILLING_RATE_LIMITED', reason: 'paypal_change_plan_context_user' }),
  body('targetPlanCode').isString().trim().isLength({ min: 1, max: 80 }),
  body('billingPeriod').optional().isIn(['monthly', 'annual']),
  body('changeAttemptId').isUUID(4),
  body('providerSubscriptionId').not().exists(), body('targetPayPalPlanId').not().exists(),
  handleValidationResult,
  paypalSubscriptionController.getChangePlanContext
);
router.post(
  '/paypal/change-plan/reconcile',
  verifyJwtToken,
  requireRole('teacher'),
  createUserRateLimiter({ windowMs: 5 * 60 * 1000, limit: 20, event: 'BILLING_RATE_LIMITED', reason: 'paypal_change_plan_reconcile_user' }),
  body('changeAttemptId').isUUID(4),
  body('providerSubscriptionId').not().exists(), body('targetPlanCode').not().exists(),
  handleValidationResult,
  paypalSubscriptionController.reconcilePlanChange
);
/**
 * @openapi
 * /api/subscription/set:
 *   post:
 *     tags:
 *       - Subscription
 *     summary: Set a user's subscription (Admin)
 *     description: Provide `userId` and either `planId` or `planName`.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - userId
 *             properties:
 *               userId:
 *                 type: string
 *                 example: "65a000000000000000000001"
 *               planId:
 *                 type: string
 *                 nullable: true
 *               planName:
 *                 type: string
 *                 nullable: true
 *                 example: "Pro"
 *               startedAt:
 *                 type: string
 *                 nullable: true
 *                 example: "2026-01-01T00:00:00.000Z"
 *     responses:
 *       200:
 *         description: Subscription updated
 *       400:
 *         description: Validation error
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: User/Plan not found
 */
router.post(
  '/set',
  verifyJwtToken,
  requireRole('admin'),
  body('userId').isMongoId().withMessage('Invalid userId'),
  body('planId').optional({ nullable: true }).isString(),
  body('planName').optional({ nullable: true }).isString(),
  body('startedAt').optional({ nullable: true }).isString(),
  body('endsAt').optional({ nullable: true }).isISO8601(),
  body('reason').optional().isString().trim().isLength({ min: 1, max: 500 }),
  handleValidationResult,
  (_req, res) => res.status(409).json({ success: false, code: 'ADMIN_PLAN_CONFIRMATION_REQUIRED',
    message: 'Use the admin billing preview and confirmation workflow to change a plan.' })
);

router.post('/paypal/change-plan/claim-sdk', verifyJwtToken, requireRole('teacher'),
  createUserRateLimiter({ windowMs: 5 * 60 * 1000, limit: 10, event: 'BILLING_RATE_LIMITED', reason: 'paypal_sdk_claim' }),
  body('changeAttemptId').isUUID(4),
  body().custom(value => Object.keys(value || {}).every(key => key === 'changeAttemptId')),
  handleValidationResult, paypalSubscriptionController.claimSdkTransport);
// Auto-renewal (services/paypal/autoRenewal.service.js). Cancel and reconcile work with the switch off too.
const renewalLimit = (limit, reason) => createUserRateLimiter({ windowMs: 5 * 60 * 1000, limit, event: 'BILLING_RATE_LIMITED', reason });
const onlyKeys = (...keys) => body().custom(value => Object.keys(value || {}).every(key => keys.includes(key)));
const planCode = check => check('planCode').isString().trim().isLength({ min: 1, max: 80 });
router.get('/paypal/auto-renewal/preview', verifyJwtToken, requireRole('teacher'), renewalLimit(60, 'auto_renewal_preview'),
  planCode(query), query('billingPeriod').isIn(['monthly', 'annual']), handleValidationResult, autoRenewalController.preview);
router.post('/paypal/auto-renewal/create', verifyJwtToken, requireRole('teacher'), renewalLimit(10, 'auto_renewal_create'),
  planCode(body), body('billingPeriod').isIn(['monthly', 'annual']), body('checkoutAttemptId').isUUID(4),
  onlyKeys('planCode', 'billingPeriod', 'checkoutAttemptId'), handleValidationResult, autoRenewalController.create);
router.post('/paypal/auto-renewal/reconcile', verifyJwtToken, requireRole('teacher'), renewalLimit(30, 'auto_renewal_reconcile'),
  body('checkoutAttemptId').isUUID(4), onlyKeys('checkoutAttemptId'), handleValidationResult, autoRenewalController.reconcile);
router.post('/paypal/auto-renewal/cancel', verifyJwtToken, requireRole('teacher'), renewalLimit(10, 'auto_renewal_cancel'),
  onlyKeys(), handleValidationResult, autoRenewalController.cancel);
module.exports = router;
