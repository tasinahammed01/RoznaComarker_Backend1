'use strict';
// The landing page's free trial (no account, no email). While it is off only /status and the kept tries answer; everything else is 404.
const express = require('express');
const { freeTrialOn } = require('../config/freeTrial');
const controller = require('../controllers/freeTrial.controller');
const { trialUpload } = require('../middlewares/freeTrialUpload.middleware');
const { createSensitiveRateLimiter, createUserRateLimiter } = require('../middlewares/rateLimit.middleware');
const { verifyJwtToken } = require('../middlewares/jwtAuth.middleware');
const { requireRole } = require('../middlewares/role.middleware');
const kept = require('../controllers/freeTrialKeep.controller');
const full = require('../controllers/freeTrialFull.controller');
const guest = require('../controllers/guestSubmission.controller');
const submissions = require('../controllers/submission.controller');

const router = express.Router();
const notFound = (_req, res) => res.status(404).json({ success: false, code: 'TRIAL_NOT_FOUND', message: 'Not found.' });

router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.get('/status', controller.status);
// A free try kept in a teacher's or student's account. Before the switch below: what is kept stays reachable when the trial is turned off.
const signedIn = [verifyJwtToken, requireRole(['teacher', 'student'])];
const perUser = (limit, reason) => createUserRateLimiter({ windowMs: 15 * 60 * 1000, limit, event: 'API_RATE_LIMITED', reason });
router.post('/keep', ...signedIn, perUser(20, 'free_trial_keep'), kept.keepTry);
router.get('/kept', ...signedIn, perUser(300, 'free_trial_kept'), kept.listKept);
router.get('/kept/:id', ...signedIn, perUser(300, 'free_trial_kept'), kept.keptResult);
router.get('/kept/:id/photo/:page', ...signedIn, perUser(300, 'free_trial_kept_photo'), kept.keptPhoto);
router.delete('/kept/:id', ...signedIn, perUser(20, 'free_trial_kept_delete'), kept.deleteKept);
// Its full result (freeTrialFull): the whole text, checked once per account. `open` checks the owner; the handlers are those of a guest's result.
const owner = (limit, reason) => [...signedIn, perUser(limit, reason), full.open];
const read = owner(600, 'free_trial_full');
router.get('/kept/:id/full', ...signedIn, perUser(600, 'free_trial_full_status'), full.status);
router.post('/kept/:id/full', ...signedIn, perUser(30, 'free_trial_full_start'), full.start);
router.get('/kept/:id/full/results', read, guest.results);
router.get('/kept/:id/full/presentation', read, guest.presentation);
router.get('/kept/:id/full/feedback', read, require('../controllers/feedback.controller').getSubmissionFeedback);
router.get('/kept/:id/full/media/:fileId/:filename', read, guest.media);
router.get('/kept/:id/full/drafts', read, guest.drafts);
router.get('/kept/:id/full/ocr-corrections', read, submissions.getOcrCorrections);
router.get('/kept/:id/full/pdf', owner(20, 'free_trial_full_pdf'), require('../controllers/pdf.controller').downloadSubmissionPdf);
router.get('/kept/:id/full/practice/:sessionId/attempts', read, guest.attempts);
router.get('/kept/:id/full/practice', read, guest.practice);
router.post('/kept/:id/full/practice', owner(10, 'free_trial_full_practice'), guest.practice);
router.post('/kept/:id/full/practice/:sessionId/:activityId', owner(60, 'free_trial_full_practice_check'), guest.attempt);
router.post('/kept/:id/full/corrections/retry', owner(10, 'free_trial_full_corrections'), full.paidWorkOn, submissions.retryCorrectionStage);
router.use((req, res, next) => (freeTrialOn() ? next() : notFound(req, res)));
router.post('/start', createSensitiveRateLimiter({ reason: 'free_trial_start' }), controller.start);
router.get('/try', createSensitiveRateLimiter({ limit: 300, reason: 'free_trial_try' }), controller.loadTry, controller.myTry);
router.get('/result', createSensitiveRateLimiter({ limit: 300, reason: 'free_trial_result' }), controller.loadTry, controller.myResult);
// The visitor's own photo (a PDF: the picture of one page), for the marks on the result page.
router.get('/photo/:page', createSensitiveRateLimiter({ limit: 300, reason: 'free_trial_photo' }), controller.loadTry, controller.myPhoto);
// The slot, the demo owner's credits and the caps are checked before the upload; the file's limits before anything is paid for.
router.post('/image-check', createSensitiveRateLimiter({ reason: 'free_trial_check' }), controller.loadTry, controller.beforeCheck, trialUpload, controller.imageCheck);
router.post('/submit', createSensitiveRateLimiter({ reason: 'free_trial_submit' }), controller.loadTry, controller.beforeSubmit, trialUpload, controller.submit);
router.use(notFound);

module.exports = router;
