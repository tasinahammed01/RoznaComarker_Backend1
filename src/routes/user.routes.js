const express = require('express');

const userController = require('../controllers/user.controller');
const { verifyJwtToken } = require('../middlewares/jwtAuth.middleware');
const { requireRole } = require('../middlewares/role.middleware');
const { createUserRateLimiter } = require('../middlewares/rateLimit.middleware');

const {
  upload,
  setUploadType,
  handleUploadError,
  validateUploadedFileSignature
} = require('../middlewares/upload.middleware');

const { param, body } = require('express-validator');
const { handleValidationResult } = require('../middlewares/validation.middleware');

const router = express.Router();

router.post(
  '/me/referral',
  verifyJwtToken,
  body('code').isString().trim().isLength({ min: 4, max: 32 }).withMessage('Valid referral code is required'),
  handleValidationResult,
  userController.claimMyReferral
);

/**
 * @openapi
 * tags:
 *   - name: Users
 *     description: User lookup and admin actions
 */

// DEV ONLY - remove before production
/**
 * @openapi
 * /api/users/mock-sync:
 *   post:
 *     tags:
 *       - Users
 *     summary: Create or get a user (Development helper)
 *     description: |
 *       Development helper to create/get a user document without Firebase.
 *       Not protected by JWT in current backend.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - firebaseUid
 *               - email
 *             properties:
 *               firebaseUid:
 *                 type: string
 *                 example: "firebase-uid-123"
 *               email:
 *                 type: string
 *                 example: "user@example.com"
 *               displayName:
 *                 type: string
 *                 nullable: true
 *               photoURL:
 *                 type: string
 *                 nullable: true
 *     responses:
 *       200:
 *         description: User document
 *       400:
 *         description: Validation error
 *       409:
 *         description: User already exists
 */
if (process.env.NODE_ENV === 'development') router.post(
  '/mock-sync',
  body('firebaseUid').isString().trim().notEmpty().withMessage('firebaseUid is required'),
  body('email').isString().trim().notEmpty().withMessage('email is required'),
  body('displayName').optional({ nullable: true }).isString(),
  body('photoURL').optional({ nullable: true }).isString(),
  handleValidationResult,
  userController.createOrGetUser
);

/**
 * @openapi
 * /api/users/firebase/{firebaseUid}:
 *   get:
 *     tags:
 *       - Users
 *     summary: Get user by Firebase UID
 *     parameters:
 *       - in: path
 *         name: firebaseUid
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: User
 *       400:
 *         description: Validation error
 *       404:
 *         description: User not found
 */
router.get(
  '/firebase/:firebaseUid',
  verifyJwtToken,
  param('firebaseUid').isString().trim().notEmpty().isLength({ max: 256 }).withMessage('Invalid firebaseUid'),
  handleValidationResult,
  userController.getUserByFirebaseUid
);

router.get('/me', verifyJwtToken, userController.getMe);

// Bug 2: the account owner deletes their own account (soft; selfDeletion.service.js).
router.get('/me/deletion', verifyJwtToken, userController.getMyDeletionCheck);
router.post(
  '/me/deletion',
  verifyJwtToken,
  createUserRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000, event: 'API_RATE_LIMITED', reason: 'self_delete_account' }),
  body('confirm').optional({ nullable: true }).isString().isLength({ max: 40 }),
  body('requestId').isString().trim().isLength({ min: 8, max: 100 }).withMessage('requestId is required'),
  handleValidationResult,
  userController.deleteMyAccount
);

// The account owner changes their own role between student and teacher (selfRoleChange.service.js).
router.get('/me/role-change', verifyJwtToken, userController.getMyRoleChangeCheck);
router.post(
  '/me/role-change',
  verifyJwtToken,
  createUserRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000, event: 'API_RATE_LIMITED', reason: 'self_role_change' }),
  body('to').isString().isIn(['student', 'teacher']).withMessage('to must be student or teacher'),
  body('requestId').isString().trim().isLength({ min: 8, max: 100 }).withMessage('requestId is required'),
  handleValidationResult,
  userController.changeMyRole
);

router.patch(
  '/me',
  verifyJwtToken,
  body('displayName').optional({ nullable: true }).isString(),
  body('institution').optional({ nullable: true }).isString(),
  body('bio').optional({ nullable: true }).isString(),
  // aiConfig is no longer saved here (AI grading settings are per assignment); an old page that still sends it is not refused.
  body('classroomDefaults').optional({ nullable: true }).isObject(),
  handleValidationResult,
  userController.updateMe
);

router.post(
  '/me/avatar',
  verifyJwtToken,
  setUploadType('avatars'),
  upload.single('file'),
  handleUploadError,
  validateUploadedFileSignature,
  userController.uploadMyAvatar
);

/**
 * @openapi
 * /api/users/{id}:
 *   get:
 *     tags:
 *       - Users
 *     summary: Get user by id
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: User
 *       400:
 *         description: Validation error
 *       404:
 *         description: User not found
 */
router.get(
  '/:id',
  verifyJwtToken,
  param('id').isMongoId().withMessage('Invalid user id'),
  handleValidationResult,
  userController.getUserById
);

/**
 * @openapi
 * /api/users/{id}/deactivate:
 *   patch:
 *     tags:
 *       - Users
 *     summary: Deactivate a user (Admin only)
 *     description: Requires JWT + role `admin`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Updated user
 *       400:
 *         description: Validation error
 *       404:
 *         description: User not found
 */
router.patch(
  '/:id/deactivate',
  verifyJwtToken,
  requireRole('admin'),
  param('id').isMongoId().withMessage('Invalid user id'),
  handleValidationResult,
  userController.deactivateUser
);

router.patch(
  '/me/role',
  verifyJwtToken,
  body('role').isIn(['teacher', 'student']).withMessage('role must be teacher or student'),
  handleValidationResult,
  userController.setMyRole
);

module.exports = router;
