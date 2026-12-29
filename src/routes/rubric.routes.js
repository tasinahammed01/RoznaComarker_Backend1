const express = require('express');

const rubricController = require('../controllers/rubric.controller');

const { verifyJwtToken } = require('../middlewares/jwtAuth.middleware');
const { requireRole } = require('../middlewares/role.middleware');

const { createSensitiveRateLimiter } = require('../middlewares/rateLimit.middleware');

const multer = require('multer');

const rubricConversionLimiter = require('../middlewares/rubricConversionLimiter');

const router = express.Router();

const rubricUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});
const receiveRubricFile = (req, res, next) => rubricUpload.single('file')(req, res, (error) => {
  if (error?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ success: false, message: 'Each file must be 10 MB or smaller.' });
  return next(error);
});
// A PDF is always read by the AI, so it counts as an AI rubric conversion.
const limitPdfConversions = (req, res, next) => (rubricController.isPdfUpload(req.file) ? rubricConversionLimiter(req, res, next) : next());

router.get('/', verifyJwtToken, requireRole('teacher'), rubricController.listSavedRubrics);
router.post('/', verifyJwtToken, requireRole('teacher'), rubricController.createSavedRubric);
router.post(
  '/from-assignment/:assignmentId',
  verifyJwtToken,
  requireRole('teacher'),
  rubricController.createSavedRubricFromAssignment
);

router.post(
  '/parse-rubric-file',
  createSensitiveRateLimiter(),
  verifyJwtToken,
  requireRole('teacher'),
  rubricUpload.single('file'),
  rubricController.parseRubricFile
);

router.get('/:id', verifyJwtToken, requireRole('teacher'), rubricController.getSavedRubric);
router.patch('/:id', verifyJwtToken, requireRole('teacher'), rubricController.updateSavedRubric);
router.post('/:id/duplicate', verifyJwtToken, requireRole('teacher'), rubricController.duplicateSavedRubric);
router.delete('/:id', verifyJwtToken, requireRole('teacher'), rubricController.archiveSavedRubric);

router.post(
  '/parse-template',
  createSensitiveRateLimiter(),
  verifyJwtToken,
  requireRole('teacher'),
  receiveRubricFile,
  limitPdfConversions,
  rubricController.parseRubricTemplate
);

module.exports = router;
