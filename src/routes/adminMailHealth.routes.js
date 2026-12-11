'use strict';
// GET /api/admin/mail-health (admin only; any other signed-in role gets 403): whether this server can send email, for the admin warning.
// Codes, counts and times only (mailHealth.snapshot): never an address, a setting, a password or the mail server's text.
const express = require('express');
const { verifyJwtToken } = require('../middlewares/jwtAuth.middleware');
const { requireRole } = require('../middlewares/role.middleware');
const mailHealth = require('../services/mailHealth.service');

const router = express.Router();
router.get('/', verifyJwtToken, requireRole('admin'), (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: mailHealth.snapshot() });
});

module.exports = router;
