'use strict';
// The landing page's free trial (no account, no email). While it is off only /status answers; everything else is 404.
const express = require('express');
const { freeTrialOn } = require('../config/freeTrial');
const controller = require('../controllers/freeTrial.controller');
const { trialUpload } = require('../middlewares/freeTrialUpload.middleware');
const { createSensitiveRateLimiter } = require('../middlewares/rateLimit.middleware');

const router = express.Router();
const notFound = (_req, res) => res.status(404).json({ success: false, code: 'TRIAL_NOT_FOUND', message: 'Not found.' });

router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.get('/status', controller.status);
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
