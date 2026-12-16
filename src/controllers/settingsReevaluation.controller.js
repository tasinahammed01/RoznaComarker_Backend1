'use strict';
// GET  /api/assignments/:id/evaluations/settings-summary     the owning teacher: submissions graded with other AI settings (counts, credits)
// POST /api/assignments/:id/evaluations/settings-reevaluate  the owning teacher: re-evaluate them (body { requestId, settingsVersion, includeReviewed? })
// Writing and speaking assignments only. Anyone else, and any other assignment type: 404. See services/settingsReevaluation.service.js.
const Assignment = require('../models/assignment.model');
const aiGradingSettings = require('../services/assignmentAiGrading.service');
const service = require('../services/settingsReevaluation.service');
const logger = require('../utils/logger');

const notFound = res => res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Assignment not found' });

async function ownedAssignment(req) {
  const assignment = await Assignment.findOne({ _id: req.params.id, teacher: req.user?._id, isActive: true }).lean();
  return assignment && aiGradingSettings.appliesTo(assignment) ? assignment : null;
}

async function getSummary(req, res) {
  try {
    const assignment = await ownedAssignment(req);
    if (!assignment) return notFound(res);
    return res.json({ success: true, data: await service.summarize(assignment, req.user) });
  } catch (error) {
    logger.error({ event: 'settings_reevaluation_summary_failed', code: error?.code || 'UNEXPECTED_ERROR' });
    return res.status(500).json({ success: false, message: 'Failed to check the evaluations' });
  }
}

async function postReevaluate(req, res) {
  try {
    const assignment = await ownedAssignment(req);
    if (!assignment) return notFound(res);
    const { requestId, settingsVersion, includeReviewed } = req.body || {};
    const data = await service.start(assignment, req.user, { requestId, settingsVersion, includeReviewed: includeReviewed === true });
    return res.status(202).json({ success: true, data });
  } catch (error) {
    if (error?.statusCode && error.code) {
      return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message, ...(error.data ? { data: error.data } : {}) });
    }
    logger.error({ event: 'settings_reevaluation_start_failed', code: error?.code || 'UNEXPECTED_ERROR' });
    return res.status(500).json({ success: false, message: 'Failed to start the re-evaluation' });
  }
}

module.exports = { getSummary, postReevaluate };
