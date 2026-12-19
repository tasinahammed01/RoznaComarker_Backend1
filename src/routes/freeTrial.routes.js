'use strict';
// The landing page's free trial (no account, no email). While it is off only /status answers; everything else is 404.
const express = require('express');
const { freeTrialOn } = require('../config/freeTrial');

const router = express.Router();
const notFound = (_req, res) => res.status(404).json({ success: false, code: 'TRIAL_NOT_FOUND', message: 'Not found.' });

router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
// available stays false until a try can really be started.
router.get('/status', (_req, res) => res.json({ success: true, data: { enabled: freeTrialOn(), available: false } }));
router.use((req, res, next) => (freeTrialOn() ? next() : notFound(req, res)));
router.use(notFound);

module.exports = router;
