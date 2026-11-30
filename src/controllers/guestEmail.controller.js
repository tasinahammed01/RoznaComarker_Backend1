'use strict';
// PATCH /api/submissions/:submissionId/guest-email { email, revision, requestId, sendLink }: the owning teacher corrects a guest submission's
// address (services/guestEmail.service.js). Anyone else, a student included, gets the same 404. Coded errors; never an address in a log.
const service = require('../services/guestEmail.service');
const logger = require('../utils/logger');

const NOT_FOUND = Object.freeze({ success: false, code: 'NOT_FOUND', message: 'Not found.' });

const endpoint = run => async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.user?.role !== 'teacher') return res.status(404).json(NOT_FOUND);
  try {
    return res.json({ success: true, data: await run(req) });
  } catch (error) {
    const status = Number(error?.statusCode);
    if (status === 404) return res.status(404).json(NOT_FOUND);
    if (Number.isInteger(status) && status >= 400 && status < 500 && error.code) {
      return res.status(status).json({ success: false, code: error.code, message: error.message, ...(error.data ? { data: error.data } : {}) });
    }
    logger.warn({ event: 'guest_email_change_failed', reason: error?.name || 'Error' });
    return res.status(503).json({ success: false, code: 'GUEST_EMAIL_UNAVAILABLE', message: 'The address could not be changed right now. Please try again.' });
  }
};

const change = endpoint(req => {
  const { email, revision, requestId, sendLink } = req.body || {};
  return service.changeGuestEmail({ teacherId: req.user._id, submissionId: req.params.submissionId, email, revision, requestId, sendLink });
});
const status = endpoint(req => service.status({ teacherId: req.user._id, submissionId: req.params.submissionId }));

module.exports = { change, status };
