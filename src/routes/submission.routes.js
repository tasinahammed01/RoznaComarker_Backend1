const express = require('express');

const submissionController = require('../controllers/submission.controller');
const { preflightImage, enforceImagePreflight } = require('../middlewares/imagePreflight.middleware');
const { verifyJwtToken } = require('../middlewares/jwtAuth.middleware');
const { requireRole } = require('../middlewares/role.middleware');
const {
  upload,
  setUploadType,
  handleUploadError,
  validateUploadedFileSignature
} = require('../middlewares/upload.middleware');

const { param } = require('express-validator');
const { handleValidationResult } = require('../middlewares/validation.middleware');
// Essay-only routes refuse a speaking (audio) submission or assignment (tests/audioGuardInventory.test.js).
const { refuseAudioSubmission, refuseSpeakingEssayUpload } = require('../middlewares/essayOnly.middleware');

const { createSensitiveRateLimiter, createUserRateLimiter } = require('../middlewares/rateLimit.middleware');
const { createUserConcurrencyGuard } = require('../middlewares/concurrency.middleware');

const {
  enforceStorageLimitFromUploadedFile
  , enforceStorageLimitFromUploadedFiles
} = require('../middlewares/usage.middleware');

const router = express.Router();
const humanReview=require('../controllers/sourceHumanReview.controller');
const reviewLimiter=createUserRateLimiter({windowMs:60000,limit:40,event:'SOURCE_REVIEW_RATE_LIMITED',reason:'source_human_review'});
router.post('/:submissionId/guest-access/revoke', verifyJwtToken, requireRole('teacher'),
  param('submissionId').isMongoId(), handleValidationResult, require('../controllers/guestSubmission.controller').revoke);
// Teacher-sent recovery link for one guest submission in the teacher's own class (always to the stored email; no input).
router.get('/:submissionId/guest-access/recovery-link', verifyJwtToken, requireRole('teacher'),
  param('submissionId').isMongoId(), handleValidationResult, require('../controllers/teacherRecovery.controller').status);
router.post('/:submissionId/guest-access/recovery-link', createSensitiveRateLimiter({ limit: 30, windowMs: 15 * 60 * 1000, reason: 'teacher_recovery_link' }),
  verifyJwtToken, requireRole('teacher'),
  param('submissionId').isMongoId(), handleValidationResult, require('../controllers/teacherRecovery.controller').send);
// The owning teacher corrects a guest submission's email address (essay or speaking; never an account email). 404 for anyone else.
const guestEmailLimiter = createUserRateLimiter({ windowMs: 15 * 60 * 1000, limit: 20, event: 'RATE_LIMITED', reason: 'guest_email_change' });
router.patch('/:submissionId/guest-email', verifyJwtToken, guestEmailLimiter, require('../controllers/guestEmail.controller').change);
router.get('/:submissionId/guest-email', verifyJwtToken, require('../controllers/guestEmail.controller').status);
const uploadUserLimiter = createUserRateLimiter({
  windowMs: process.env.UPLOAD_USER_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000,
  limit: process.env.UPLOAD_USER_RATE_LIMIT_MAX || 30,
  event: 'UPLOAD_RATE_LIMITED',
  reason: 'submission_upload_user'
});
// The two-phase preview must still support 20 files. Cheap basic requests have
// their own bounded allowance; paid source checks retain the upload allowance.
const basicPreflightLimiter=createUserRateLimiter({windowMs:process.env.UPLOAD_USER_RATE_LIMIT_WINDOW_MS||15*60*1000,
  limit:process.env.UPLOAD_USER_RATE_LIMIT_MAX||30,event:'UPLOAD_RATE_LIMITED',reason:'image_preflight_basic'});
const noStore = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
};

// Temporary upload: basic checks and opt-in private exact source evidence;
// no persisted File/Submission or assessment credits.
router.post('/image-preflight', verifyJwtToken, requireRole('student'),
  createUserConcurrencyGuard({ operation: 'image_preflight', maxConcurrent: 2 }),
  noStore, setUploadType('submissions'), upload.single('file'), handleUploadError,
  validateUploadedFileSignature,
  (req,res,next)=>{
    let admitted=false;
    res.once('finish',()=>{if(!admitted&&req.file?.path)require('fs/promises').unlink(req.file.path).catch(()=>{});});
    return (req.body?.phase==='basic'?basicPreflightLimiter:uploadUserLimiter)(req,res,()=>{admitted=true;next();});
  },preflightImage);

/**
 * @openapi
 * tags:
 *   - name: Submissions
 *     description: Student submissions for assignments
 */

/**
 * @openapi
 * /api/submissions/qr/{qrToken}:
 *   post:
 *     tags:
 *       - Submissions
 *     summary: Submit using assignment QR token (Student)
 *     description: |
 *       Requires JWT + role `student`.
 *       Upload a file as `multipart/form-data` field `file`.
 *       Enforces storage limit (plan `storageMB`).
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: qrToken
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required:
 *               - file
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *     responses:
 *       200:
 *         description: Submission created/updated
 *       400:
 *         description: Validation error
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden / limit exceeded / deadline passed
 *       404:
 *         description: Invalid QR / assignment not found
 */
router.post(
  '/qr/:qrToken',
  verifyJwtToken,
  requireRole('student'),
  uploadUserLimiter,
  param('qrToken').isString().trim().notEmpty().withMessage('Invalid QR'),
  handleValidationResult,
  refuseSpeakingEssayUpload('qrToken'),
  setUploadType('submissions'),
  upload.fields([
    { name: 'files', maxCount: 20 },
    { name: 'file', maxCount: 1 }
  ]),
  handleUploadError,
  validateUploadedFileSignature,
  (req, res, next) => {
    const list = Array.isArray(req.files) ? req.files : (req.files && req.files.files ? req.files.files : []);
    const single = req.files && req.files.file ? req.files.file[0] : req.file;
    if (!Array.isArray(req.files)) {
      req.files = [];
      if (Array.isArray(list)) req.files.push(...list);
      if (single) req.files.push(single);
    }
    return next();
  },
  enforceImagePreflight,
  enforceStorageLimitFromUploadedFiles(),
  submissionController.submitByQrToken
);

router.post(
  '/upload',
  verifyJwtToken,
  requireRole('student'),
  uploadUserLimiter,
  setUploadType('submissions'),
  upload.fields([
    { name: 'files', maxCount: 20 },
    { name: 'file', maxCount: 1 }
  ]),
  handleUploadError,
  validateUploadedFileSignature,
  (req, res, next) => {
    const list = Array.isArray(req.files) ? req.files : (req.files && req.files.files ? req.files.files : []);
    const single = req.files && req.files.file ? req.files.file[0] : req.file;
    if (!Array.isArray(req.files)) {
      req.files = [];
      if (Array.isArray(list)) req.files.push(...list);
      if (single) req.files.push(single);
    }
    return next();
  },
  enforceStorageLimitFromUploadedFiles(),
  submissionController.uploadHandwrittenForOcr
);

/**
 * @openapi
 * /api/submissions/{assignmentId}:
 *   post:
 *     tags:
 *       - Submissions
 *     summary: Submit using assignment id (Student)
 *     description: Upload a file as `multipart/form-data` field `file`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: assignmentId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required:
 *               - file
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *     responses:
 *       200:
 *         description: Submission created/updated
 *       400:
 *         description: Validation error
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden / limit exceeded / deadline passed
 *       404:
 *         description: Assignment not found
 *       409:
 *         description: Already submitted (in some race conditions)
 */
router.post(
  '/:assignmentId',
  verifyJwtToken,
  requireRole('student'),
  uploadUserLimiter,
  param('assignmentId').isMongoId().withMessage('Invalid assignment id'),
  handleValidationResult,
  refuseSpeakingEssayUpload('assignmentId'),
  setUploadType('submissions'),
  upload.fields([
    { name: 'files', maxCount: 20 },
    { name: 'file', maxCount: 1 }
  ]),
  handleUploadError,
  validateUploadedFileSignature,
  (req, res, next) => {
    const list = Array.isArray(req.files) ? req.files : (req.files && req.files.files ? req.files.files : []);
    const single = req.files && req.files.file ? req.files.file[0] : req.file;
    if (!Array.isArray(req.files)) {
      req.files = [];
      if (Array.isArray(list)) req.files.push(...list);
      if (single) req.files.push(single);
    }
    return next();
  },
  enforceImagePreflight,
  enforceStorageLimitFromUploadedFiles(),
  submissionController.submitByAssignmentId
);

router.get(
  '/assignment/:assignmentId/my',
  noStore,
  verifyJwtToken,
  requireRole('student'),
  param('assignmentId').isMongoId().withMessage('Invalid assignment id'),
  handleValidationResult,
  submissionController.getMySubmissionByAssignmentId
);

/**
 * @openapi
 * /api/submissions/assignment/{assignmentId}:
 *   get:
 *     tags:
 *       - Submissions
 *     summary: List submissions for an assignment (Teacher)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: assignmentId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Submissions list
 *       400:
 *         description: Validation error
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: Assignment/Class not found
 */
router.get(
  '/assignment/:assignmentId',
  noStore,
  verifyJwtToken,
  requireRole('teacher'),
  param('assignmentId').isMongoId().withMessage('Invalid assignment id'),
  handleValidationResult,
  submissionController.getSubmissionsByAssignment
);

/**
 * @openapi
 * /api/submissions/my:
 *   get:
 *     tags:
 *       - Submissions
 *     summary: List my submissions (Student)
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Submissions list
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 */
router.get('/my', noStore, verifyJwtToken, requireRole('student'), submissionController.getMySubmissions);

router.get(
  '/:submissionId/draft-comparison',
  noStore,
  verifyJwtToken,
  requireRole(['student', 'teacher']),
  param('submissionId').isMongoId().withMessage('Invalid submission id'),
  handleValidationResult,
  refuseAudioSubmission,
  submissionController.getDraftComparison
);

router.delete(
  '/:submissionId',
  verifyJwtToken,
  requireRole('teacher'),
  param('submissionId').isMongoId().withMessage('Invalid submission id'),
  handleValidationResult,
  submissionController.removeSubmission
);

const getOcrCorrectionsMiddleware = [
  noStore,
  verifyJwtToken,
  requireRole(['student', 'teacher']),
  param('submissionId').isMongoId().withMessage('Invalid submission id'),
  handleValidationResult,
  refuseAudioSubmission,
  submissionController.getOcrCorrections
];

// Teacher annotations: the controller answers 404 to anyone but the owning teacher (no role middleware, which would say 403).
// Writes are limited per teacher, not per IP: one essay can need dozens of edits and a school shares one address.
// ANNOTATION_RATE_LIMIT_MAX (default 120) per ANNOTATION_RATE_LIMIT_WINDOW_MS (default 15 minutes).
const teacherAnnotations = require('../controllers/teacherAnnotation.controller');
const annotationLimiter = createUserRateLimiter({
  windowMs: Number(process.env.ANNOTATION_RATE_LIMIT_WINDOW_MS) > 0 ? Number(process.env.ANNOTATION_RATE_LIMIT_WINDOW_MS) : 15 * 60 * 1000,
  limit: Number(process.env.ANNOTATION_RATE_LIMIT_MAX) > 0 ? Number(process.env.ANNOTATION_RATE_LIMIT_MAX) : 120,
  event: 'ANNOTATION_RATE_LIMITED', reason: 'teacher_annotation_user', responseCode: 'ANNOTATION_RATE_LIMITED'
});
router.get('/:submissionId/teacher-annotations', verifyJwtToken, refuseAudioSubmission, teacherAnnotations.get);
router.get('/:submissionId/teacher-annotations/history', verifyJwtToken, refuseAudioSubmission, teacherAnnotations.history);
router.get('/:submissionId/teacher-annotations/preview', verifyJwtToken, refuseAudioSubmission, teacherAnnotations.preview);
router.post('/:submissionId/teacher-annotations', verifyJwtToken, refuseAudioSubmission, annotationLimiter, teacherAnnotations.mutate);
router.post('/:submissionId/teacher-annotations/bulk', verifyJwtToken, refuseAudioSubmission, annotationLimiter, teacherAnnotations.bulk);
router.post('/:submissionId/teacher-annotations/score-review', verifyJwtToken, refuseAudioSubmission, annotationLimiter, teacherAnnotations.scoreReview);
// Improved Writing Model, one per submission (IMPROVED_WRITING_MODEL_ENABLED). Student: their own submission's submitted text or
// { available: false }. Teacher (owner of the submission's assignment and class; other teachers 404, students 403): the panel, save/submit,
// and an AI draft from this student's writing. WRITING_MODEL_RATE_LIMIT_MAX (saves, default 60) and WRITING_MODEL_AI_RATE_LIMIT_MAX (AI
// drafts, default 10) per 15 minutes per teacher; an AI draft also runs one at a time per teacher.
// Similarity: the essay's own student sees the overall percentage only, when the teacher shows it ({ shown, percent? }).
router.get('/:submissionId/similarity', noStore, verifyJwtToken, refuseAudioSubmission, require('../controllers/similarityStudent.controller').forStudent);
const writingModel = require('../controllers/writingModel.controller');
const wmLimit = (name, fallback) => Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback;
router.get('/:submissionId/writing-model', noStore, verifyJwtToken, refuseAudioSubmission, writingModel.forStudent);
router.get('/:submissionId/writing-model/teacher', noStore, verifyJwtToken, requireRole('teacher'), refuseAudioSubmission, writingModel.get);
router.put('/:submissionId/writing-model/teacher', noStore, verifyJwtToken, requireRole('teacher'), refuseAudioSubmission,
  createUserRateLimiter({ windowMs: 15 * 60 * 1000, limit: wmLimit('WRITING_MODEL_RATE_LIMIT_MAX', 60), event: 'WRITING_MODEL_RATE_LIMITED', reason: 'writing_model_save', responseCode: 'WRITING_MODEL_RATE_LIMITED' }),
  writingModel.save);
router.post('/:submissionId/writing-model/teacher/generate-draft', noStore, verifyJwtToken, requireRole('teacher'), refuseAudioSubmission,
  createUserRateLimiter({ windowMs: 15 * 60 * 1000, limit: wmLimit('WRITING_MODEL_AI_RATE_LIMIT_MAX', 10), event: 'AI_GENERATION_RATE_LIMITED', reason: 'writing_model_draft', responseCode: 'WRITING_MODEL_RATE_LIMITED' }),
  createUserConcurrencyGuard({ operation: 'writing_model_draft', maxConcurrent: 1 }), writingModel.generateDraft);

// Phase B2: teacher edits of the evaluation scores and comments. Same owner rule (404 for everyone else); off unless TEACHER_EVALUATION_EDIT_ENABLED.
// Saves are limited per teacher: TEACHER_EVALUATION_RATE_LIMIT_MAX (default 60) per TEACHER_EVALUATION_RATE_LIMIT_WINDOW_MS (default 15 minutes).
const teacherEvaluation = require('../controllers/teacherEvaluation.controller');
const evaluationLimiter = createUserRateLimiter({
  windowMs: Number(process.env.TEACHER_EVALUATION_RATE_LIMIT_WINDOW_MS) > 0 ? Number(process.env.TEACHER_EVALUATION_RATE_LIMIT_WINDOW_MS) : 15 * 60 * 1000,
  limit: Number(process.env.TEACHER_EVALUATION_RATE_LIMIT_MAX) > 0 ? Number(process.env.TEACHER_EVALUATION_RATE_LIMIT_MAX) : 60,
  event: 'TEACHER_EVALUATION_RATE_LIMITED', reason: 'teacher_evaluation_user', responseCode: 'TEACHER_EVALUATION_RATE_LIMITED'
});
router.get('/:submissionId/teacher-evaluation', verifyJwtToken, refuseAudioSubmission, teacherEvaluation.get);
router.post('/:submissionId/teacher-evaluation', verifyJwtToken, refuseAudioSubmission, evaluationLimiter, teacherEvaluation.save);

router.get(
  '/:submissionId/ocr-corrections',
  ...getOcrCorrectionsMiddleware
);

// Kept temporarily for backward compatibility with older clients.
router.post(
  '/:submissionId/ocr-corrections',
  ...getOcrCorrectionsMiddleware
);

router.post('/:submissionId/ocr-corrections/regenerate', createSensitiveRateLimiter(), verifyJwtToken, requireRole('teacher'),
  createUserRateLimiter({ event: 'AI_GENERATION_RATE_LIMITED', reason: 'ocr_correction_retry_user' }),
  createUserConcurrencyGuard({ operation: 'ocr_correction_retry', maxConcurrent: 2 }),
  param('submissionId').isMongoId().withMessage('Invalid submission id'), handleValidationResult, refuseAudioSubmission,
  submissionController.regenerateCanonicalCorrections);

// Task 20: retry the failed correction stage only (teacher, student; the guest route is in guestSubmission.routes.js). No credit, no re-score.
router.post('/:submissionId/corrections/retry', createSensitiveRateLimiter(), verifyJwtToken,
  createUserRateLimiter({ event: 'AI_GENERATION_RATE_LIMITED', reason: 'correction_stage_retry_user' }),
  refuseAudioSubmission, submissionController.retryCorrectionStage);

router.post('/:submissionId/evaluation/retry', verifyJwtToken, requireRole('teacher'),
  createSensitiveRateLimiter(),
  createUserRateLimiter({ event: 'AI_GENERATION_RATE_LIMITED', reason: 'evaluation_retry_user' }),
  createUserConcurrencyGuard({ operation: 'evaluation_retry', maxConcurrent: 2 }),
  param('submissionId').isMongoId().withMessage('Invalid submission id'), handleValidationResult, refuseAudioSubmission,
  submissionController.retryCanonicalEvaluation);

router.get(
  '/:assignmentId',
  verifyJwtToken,
  requireRole('student'),
  param('assignmentId').isMongoId().withMessage('Invalid assignment id'),
  handleValidationResult,
  submissionController.getMySubmissionByAssignmentId
);

// Keep the established QR routes ahead of this generic submission-ID prefix.
router.post('/:submissionId/source-review',verifyJwtToken,requireRole('teacher'),reviewLimiter,param('submissionId').isMongoId(),handleValidationResult,refuseAudioSubmission,humanReview.prepare);
router.get('/:submissionId/source-review/:itemId/crop',verifyJwtToken,requireRole('teacher'),reviewLimiter,createUserConcurrencyGuard({operation:'source_review_crop',maxConcurrent:2}),param('submissionId').isMongoId(),param('itemId').matches(/^[a-f0-9]{64}$/),handleValidationResult,refuseAudioSubmission,humanReview.crop);
router.post('/:submissionId/source-review/:itemId/resolve',verifyJwtToken,requireRole('teacher'),reviewLimiter,createUserConcurrencyGuard({operation:'source_review_resolve',maxConcurrent:1}),param('submissionId').isMongoId(),param('itemId').matches(/^[a-f0-9]{64}$/),handleValidationResult,refuseAudioSubmission,humanReview.resolve);
router.get('/:submissionId/source-review/page/:pageIndex',verifyJwtToken,requireRole('teacher'),reviewLimiter,param('submissionId').isMongoId(),param('pageIndex').matches(/^(0|[1-9]\d*)$/),handleValidationResult,refuseAudioSubmission,humanReview.page);
router.get('/:submissionId/source-review/page/:pageIndex/image',verifyJwtToken,requireRole('teacher'),reviewLimiter,createUserConcurrencyGuard({operation:'source_review_page_image',maxConcurrent:2}),param('submissionId').isMongoId(),param('pageIndex').matches(/^(0|[1-9]\d*)$/),handleValidationResult,refuseAudioSubmission,humanReview.pageImage);
router.post('/:submissionId/source-review/page/:pageIndex/resolve',verifyJwtToken,requireRole('teacher'),reviewLimiter,createUserConcurrencyGuard({operation:'source_review_resolve',maxConcurrent:1}),param('submissionId').isMongoId(),param('pageIndex').matches(/^(0|[1-9]\d*)$/),handleValidationResult,refuseAudioSubmission,humanReview.pageResolve);
module.exports = router;
