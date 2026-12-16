'use strict';

const service = require('../services/adaptivePractice.service');
const attemptService = require('../services/adaptivePracticeAttempt.service');
const teacherService = require('../services/teacherAdaptivePractice.service');
const { withoutInternal } = require('../services/studentTeacherIdentity.service');

function send(res, status, data) {
  return res.status(status).json({ success: true, data });
}
// What a student gets of a practice session or an attempt: no provider, model, prompt, fingerprint (see studentTeacherIdentity.service).
const sendToStudent = (res, status, data) => send(res, status, withoutInternal(data));

function handleError(res, error) {
  const status = Number(error?.status) || 500;
  // A 5xx message is generic, except the service's own fixed sentences for a generation that failed.
  const fixed = error instanceof service.AdaptivePracticeError && ({ AI_REQUEST_REJECTED: service.REQUEST_REJECTED_MESSAGE,
    AI_GENERATION_FAILED: service.GENERATION_FAILED_MESSAGE })[error.code];
  return res.status(status).json({
    success: false,
    code: error?.code || 'ADAPTIVE_PRACTICE_ERROR',
    message: fixed || (status >= 500 ? 'Adaptive practice is temporarily unavailable.' : error.message)
  });
}

async function getSession(req, res) {
  try {
    return sendToStudent(res, 200, await service.getCurrentSession(req.params.submissionId, req.user._id));
  } catch (error) {
    return handleError(res, error);
  }
}

async function generateSession(req, res) {
  const requestReceivedAt = new Date();
  try {
    if (req.body?.regenerate === true) {
      return res.status(400).json({ success: false, code: 'REGENERATION_UNSUPPORTED', message: 'Regeneration is not supported yet.' });
    }
    const data = await service.generateSession(req.params.submissionId, req.user._id, {
      retry: req.body?.retry === true,
      requestReceivedAt
    });
    return sendToStudent(res, data.state === 'generating' ? 202 : 200, data);
  } catch (error) {
    return handleError(res, error);
  }
}

async function checkResponse(req, res) {
  try {
    const data = await attemptService.checkResponse(req.params.sessionId, req.params.activityId, req.user._id, req.body);
    return sendToStudent(res, data.state === 'checking' ? 202 : 200, data);
  } catch (error) { return handleError(res, error); }
}

async function listAttempts(req, res) {
  try { return sendToStudent(res, 200, await attemptService.listAttempts(req.params.sessionId, req.user._id, req.query.activityId, req.query.questionId)); }
  catch (error) { return handleError(res, error); }
}

async function getTeacherProgress(req, res) {
  try { return send(res, 200, await teacherService.getProgress(req.params.submissionId, req.user._id)); }
  catch (error) { return handleError(res, error); }
}

async function getTeacherAttempts(req, res) {
  try { return send(res, 200, await teacherService.getAttempts(req.params.sessionId, req.params.activityId, req.user._id, req.query.page, req.query.limit)); }
  catch (error) { return handleError(res, error); }
}

module.exports = { getSession, generateSession, checkResponse, listAttempts, getTeacherProgress, getTeacherAttempts };
