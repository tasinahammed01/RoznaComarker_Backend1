const express = require('express');

const classController = require('../controllers/class.controller');
const { verifyJwtToken } = require('../middlewares/jwtAuth.middleware');
const { requireRole } = require('../middlewares/role.middleware');

const { body, param } = require('express-validator');
const { handleValidationResult } = require('../middlewares/validation.middleware');
const { createUserRateLimiter } = require('../middlewares/rateLimit.middleware');

const { enforceUsageLimit, enforceStorageLimitFromUploadedFile } = require('../middlewares/usage.middleware');

const {
  upload,
  setUploadType,
  handleUploadError,
  validateUploadedFileSignature
} = require('../middlewares/upload.middleware');

const router = express.Router();

/**
 * @openapi
 * tags:
 *   - name: Classes
 *     description: Class management (teacher creates classes, students join via join code)
 */

/**
 * @openapi
 * /api/classes:
 *   post:
 *     tags:
 *       - Classes
 *     summary: Create a class (Teacher)
 *     description: |
 *       Requires JWT and role `teacher`.
 *       Usage limit: increments `classes` and enforces plan limit.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *             properties:
 *               name:
 *                 type: string
 *                 example: "Math 101"
 *               description:
 *                 type: string
 *                 nullable: true
 *                 example: "Morning section"
 *     responses:
 *       200:
 *         description: Class created
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden (role or plan limit)
 */
router.post(
  '/',
  verifyJwtToken,
  requireRole('teacher'),
  body('name').isString().trim().notEmpty().withMessage('name is required'),
  body('description').optional({ nullable: true }).isString().withMessage('description must be a string'),
  body('subjectLevel').optional({ nullable: true }).isString().trim().withMessage('subjectLevel must be a string'),
  body('startDate').optional({ nullable: true }).isISO8601().withMessage('startDate must be a valid date'),
  body('endDate').optional({ nullable: true }).isISO8601().withMessage('endDate must be a valid date'),
  body('institutionId').optional({ nullable: true }).isMongoId().withMessage('institutionId must be valid'),
  handleValidationResult,
  enforceUsageLimit('classes', 1),
  classController.createClass
);

/**
 * @openapi
 * /api/classes/mine:
 *   get:
 *     tags:
 *       - Classes
 *     summary: List my classes (Teacher)
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of classes for the authenticated teacher
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 */
router.get(
  '/mine',
  verifyJwtToken,
  requireRole('teacher'),
  classController.getMyClasses
);

router.get(
  '/:classId/students',
  verifyJwtToken,
  requireRole('teacher'),
  param('classId').isMongoId().withMessage('Invalid class id'),
  handleValidationResult,
  classController.getClassStudents
);

router.delete(
  '/:classId/students/:studentId',
  verifyJwtToken,
  requireRole('teacher'),
  param('classId').isMongoId().withMessage('Invalid class id'),
  param('studentId').isMongoId().withMessage('Invalid student id'),
  handleValidationResult,
  classController.removeStudentFromClass
);

router.get('/copyable', verifyJwtToken, requireRole('teacher'), classController.getCopyableClasses);
router.get('/:id/copy-preview', verifyJwtToken, requireRole('teacher'), classController.getSemesterCopyPreview);
router.post('/:id/copy-semester', verifyJwtToken, requireRole('teacher'), classController.copySemester);

router.get(
  '/:classId/students/:studentId/progress',
  verifyJwtToken,
  requireRole(['teacher', 'student']),
  param('classId').isMongoId().withMessage('Invalid class id'),
  param('studentId').isMongoId().withMessage('Invalid student id'),
  handleValidationResult,
  classController.getStudentProgress
);

router.patch(
  '/:id/archive',
  verifyJwtToken,
  requireRole('teacher'),
  param('id').isMongoId().withMessage('Invalid class id'),
  handleValidationResult,
  classController.archiveOwnedClass
);

router.patch(
  '/:id/unarchive',
  verifyJwtToken,
  requireRole('teacher'),
  param('id').isMongoId().withMessage('Invalid class id'),
  handleValidationResult,
  classController.unarchiveOwnedClass
);

router.get(
  '/:classId/submission-activity',
  verifyJwtToken,
  requireRole('teacher'),
  param('classId').isMongoId().withMessage('Invalid class id'),
  handleValidationResult,
  classController.getClassSubmissionActivity
);

router.get(
  '/:classId/summary',
  verifyJwtToken,
  param('classId').isMongoId().withMessage('Invalid class id'),
  handleValidationResult,
  classController.getClassSummary
);

/**
 * @openapi
 * /api/classes/{id}:
 *   put:
 *     tags:
 *       - Classes
 *     summary: Update a class (Teacher)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: MongoDB ObjectId
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 example: "Math 101 (Updated)"
 *               description:
 *                 type: string
 *                 nullable: true
 *     responses:
 *       200:
 *         description: Updated class
 *       400:
 *         description: Validation error
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: Class not found
 */
router.put(
  '/:id',
  verifyJwtToken,
  requireRole('teacher'),
  param('id').isMongoId().withMessage('Invalid class id'),
  body('name').optional().isString().trim().notEmpty().withMessage('name must be a non-empty string'),
  body('description').optional({ nullable: true }).isString().withMessage('description must be a string'),
  body('subjectLevel').optional({ nullable: true }).isString().trim().withMessage('subjectLevel must be a string'),
  body('startDate').optional({ nullable: true }).isISO8601().withMessage('startDate must be a valid date'),
  body('endDate').optional({ nullable: true }).isISO8601().withMessage('endDate must be a valid date'),
  handleValidationResult,
  classController.updateClass
);

router.post(
  '/:id/banner',
  verifyJwtToken,
  requireRole('teacher'),
  param('id').isMongoId().withMessage('Invalid class id'),
  handleValidationResult,
  setUploadType('class-banners'),
  upload.single('file'),
  handleUploadError,
  validateUploadedFileSignature,
  enforceStorageLimitFromUploadedFile(),
  classController.uploadClassBanner
);

/**
 * @openapi
 * /api/classes/{id}:
 *   delete:
 *     tags:
 *       - Classes
 *     summary: Delete (deactivate) a class (Teacher)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: MongoDB ObjectId
 *     responses:
 *       200:
 *         description: Deactivated class
 *       400:
 *         description: Validation error
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: Class not found
 */
router.delete(
  '/:id',
  verifyJwtToken,
  requireRole('teacher'),
  param('id').isMongoId().withMessage('Invalid class id'),
  handleValidationResult,
  classController.deleteClass
);

/**
 * @openapi
 * /api/classes/join/{joinCode}:
 *   get:
 *     tags:
 *       - Classes
 *     summary: Resolve a join code (Public)
 *     description: Returns basic class info if `joinCode` is valid.
 *     parameters:
 *       - in: path
 *         name: joinCode
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Class info for a valid join code
 *       404:
 *         description: Invalid join code
 */
router.post(
  '/:classId/invite',
  verifyJwtToken,
  requireRole('teacher'),
  createUserRateLimiter({ windowMs: 15 * 60 * 1000, limit: 10, event: 'CLASS_INVITE_RATE_LIMITED', reason: 'class_invitation' }),
  param('classId').isMongoId().withMessage('Invalid class id'),
  body('emails').isArray({ min: 1, max: 25 }).withMessage('Enter 1 to 25 email addresses'),
  body('emails.*').isString().trim().isLength({ min: 3, max: 254 }).isEmail().withMessage('All emails must be valid')
    .customSanitizer(value => typeof value === 'string' ? value.toLowerCase() : value),
  handleValidationResult,
  classController.inviteStudents
);

router.get(
  '/:classId/invitations',
  verifyJwtToken,
  requireRole('teacher'),
  param('classId').isMongoId().withMessage('Invalid class id'),
  handleValidationResult,
  classController.getClassInvitations
);

router.get(
  '/join/:joinCode',
  classController.joinByCode
);

module.exports = router;
