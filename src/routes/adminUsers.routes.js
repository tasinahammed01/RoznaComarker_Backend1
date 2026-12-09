'use strict';
// Admin only (checked here on the server; any other signed-in role gets 403): find accounts and change a student account to a teacher.
const express = require('express');
const { body, param, query } = require('express-validator');
const { verifyJwtToken } = require('../middlewares/jwtAuth.middleware');
const { requireRole } = require('../middlewares/role.middleware');
const { handleValidationResult } = require('../middlewares/validation.middleware');
const { createUserRateLimiter } = require('../middlewares/rateLimit.middleware');
const roleChange = require('../services/accountRoleChange.service');
const logger = require('../utils/logger');

const router = express.Router();
router.use(verifyJwtToken, requireRole('admin'));

function fail(res, error) {
  if (error instanceof roleChange.RoleChangeError) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
  logger.error({ event: 'admin.users.failed', error: error?.message });
  return res.status(500).json({ success: false, code: 'ADMIN_USERS_FAILED', message: 'Something went wrong. Please try again.' });
}

router.get('/',
  query('q').optional().isString().isLength({ max: 100 }),
  query('page').optional().isInt({ min: 1, max: 10000 }),
  handleValidationResult,
  async (req, res) => {
    try { return res.json({ success: true, ...(await roleChange.search({ q: req.query.q, page: Number(req.query.page) || 1 })) }); }
    catch (error) { return fail(res, error); }
  });

router.get('/:id/role-change',
  param('id').isMongoId(),
  handleValidationResult,
  async (req, res) => {
    try { return res.json({ success: true, ...(await roleChange.preview(req.params.id)) }); }
    catch (error) { return fail(res, error); }
  });

router.post('/:id/change-to-teacher',
  createUserRateLimiter({ limit: 30, windowMs: 15 * 60 * 1000, event: 'API_RATE_LIMITED', reason: 'admin_role_change' }),
  param('id').isMongoId(),
  body('requestId').isString().trim().isLength({ min: 8, max: 200 }),
  body().custom(value => Object.keys(value || {}).every(key => key === 'requestId')).withMessage('Unsupported field.'),
  handleValidationResult,
  async (req, res) => {
    try {
      const result = await roleChange.changeStudentToTeacher({ admin: req.user, targetId: req.params.id, requestId: req.body.requestId.trim() });
      return res.json({ success: true, ...result });
    } catch (error) { return fail(res, error); }
  });

module.exports = router;
