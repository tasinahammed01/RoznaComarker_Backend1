'use strict';
// Admin only (checked here on the server; signed out gets 401, any other signed-in role 403): find accounts, change a student account to a
// teacher or a teacher account to a student, suspend and unsuspend, remove and restore, and read an account's audit log
// (accountStatus.service.js: no action on the admin's own account or on another admin).
const express = require('express');
const { body, param, query } = require('express-validator');
const { verifyJwtToken } = require('../middlewares/jwtAuth.middleware');
const { requireRole } = require('../middlewares/role.middleware');
const { handleValidationResult } = require('../middlewares/validation.middleware');
const { createUserRateLimiter } = require('../middlewares/rateLimit.middleware');
const roleChange = require('../services/accountRoleChange.service');
const accounts = require('../services/accountStatus.service');
const logger = require('../utils/logger');

const router = express.Router();
router.use(verifyJwtToken, requireRole('admin'));

function fail(res, error) {
  if (error instanceof roleChange.RoleChangeError) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
  if (error instanceof accounts.AccountActionError) {
    return res.status(error.status).json({ success: false, code: error.code, message: error.message, ...(error.details ? { blockers: error.details } : {}) });
  }
  logger.error({ event: 'admin.users.failed', error: error?.message });
  return res.status(500).json({ success: false, code: 'ADMIN_USERS_FAILED', message: 'Something went wrong. Please try again.' });
}

router.get('/',
  query('q').optional().isString().isLength({ max: 100 }),
  query('page').optional().isInt({ min: 1, max: 10000 }),
  query('role').optional().isIn(['teacher', 'student', 'admin']),
  query('status').optional().isIn(['active', 'suspended', 'removed']),
  handleValidationResult,
  async (req, res) => {
    try {
      return res.json({ success: true, ...(await accounts.search({ q: req.query.q, page: Number(req.query.page) || 1, role: req.query.role, status: req.query.status })) });
    } catch (error) { return fail(res, error); }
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

// ---- Account status and teacher to student ----

const actionLimiter = () => createUserRateLimiter({ limit: 60, windowMs: 15 * 60 * 1000, event: 'API_RATE_LIMITED', reason: 'admin_account_action' });
const actionBody = [
  body('requestId').isString().trim().isLength({ min: 8, max: 200 }),
  body('reason').optional({ values: 'null' }).isString().isLength({ max: accounts.REASON_MAX }),
  body().custom(value => Object.keys(value || {}).every(key => ['requestId', 'reason'].includes(key))).withMessage('Unsupported field.')
];

for (const action of Object.keys(accounts.ACTIONS)) {
  router.post(`/:id/${action}`, actionLimiter(), param('id').isMongoId(), ...actionBody, handleValidationResult,
    async (req, res) => {
      try {
        const result = await accounts.changeStatus({ admin: req.user, targetId: req.params.id, action, requestId: req.body.requestId.trim(), reason: req.body.reason });
        return res.json({ success: true, ...result });
      } catch (error) { return fail(res, error); }
    });
}

router.get('/:id/change-to-student',
  param('id').isMongoId(),
  handleValidationResult,
  async (req, res) => {
    try { return res.json({ success: true, ...(await accounts.previewChangeToStudent(req.params.id)) }); }
    catch (error) { return fail(res, error); }
  });

router.post('/:id/change-to-student', actionLimiter(), param('id').isMongoId(), ...actionBody, handleValidationResult,
  async (req, res) => {
    try {
      const result = await accounts.changeTeacherToStudent({ admin: req.user, targetId: req.params.id, requestId: req.body.requestId.trim(), reason: req.body.reason });
      return res.json({ success: true, ...result });
    } catch (error) { return fail(res, error); }
  });

router.get('/:id/audit',
  param('id').isMongoId(),
  handleValidationResult,
  async (req, res) => {
    try { return res.json({ success: true, ...(await accounts.auditLog(req.params.id)) }); }
    catch (error) { return fail(res, error); }
  });

module.exports = router;
