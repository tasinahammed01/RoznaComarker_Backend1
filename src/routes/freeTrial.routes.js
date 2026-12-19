'use strict';
// The landing page's free trial (no account, no email). While it is off only /status answers; everything else is 404.
const express = require('express');
const { freeTrialOn } = require('../config/freeTrial');
const controller = require('../controllers/freeTrial.controller');
const { createSensitiveRateLimiter } = require('../middlewares/rateLimit.middleware');

const router = express.Router();
const notFound = (_req, res) => res.status(404).json({ success: false, code: 'TRIAL_NOT_FOUND', message: 'Not found.' });

router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.get('/status', controller.status);
router.use((req, res, next) => (freeTrialOn() ? next() : notFound(req, res)));
router.post('/start', createSensitiveRateLimiter({ reason: 'free_trial_start' }), controller.start);
router.use(notFound);

module.exports = router;
