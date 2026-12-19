'use strict';
const Assignment = require('../models/assignment.model');
const Class = require('../models/class.model');
const User = require('../models/user.model');
const { assignmentType } = require('../config/assignmentCapabilities');
const { freeTrialOn, readSettings } = require('../config/freeTrial');
const { normalizedIp } = require('../middlewares/rateLimit.middleware');
const { withActiveStatus } = require('../services/classLifecycle.service');
const credits = require('../services/assessmentCreditRouter.service');
const humanCheck = require('../services/freeTrialHumanCheck.service');
const slots = require('../services/freeTrialSlots.service');
const { fail } = require('../services/guestAccess.service');
const logger = require('../utils/logger');

const UNAVAILABLE = 'The free trial is not available right now.';
/** The log gets a fixed reason; the visitor gets one plain answer. */
function unavailable(reason) {
  logger.warn({ event: 'free_trial_unavailable', reason });
  return fail(503, UNAVAILABLE, 'TRIAL_UNAVAILABLE');
}

/** The demo assignment with its class and owner, or null. It must be an active essay that does NOT accept ordinary guests. */
async function demoContext(assignmentId) {
  const assignment = await Assignment.findOne({ _id: assignmentId, isActive: true, allowGuestSubmission: { $ne: true } });
  if (!assignment || assignmentType(assignment) !== 'essay') return null;
  const classDoc = await Class.findOne(withActiveStatus({ _id: assignment.class, teacher: assignment.teacher, isActive: true }));
  const owner = classDoc && await User.findOne({ _id: assignment.teacher, role: 'teacher', isActive: { $ne: false } });
  return owner ? { assignment, classDoc, owner } : null;
}

/** Reads only. Any problem answers "not available" instead of an error, so the page can simply hide the trial. */
async function status(_req, res) {
  const enabled = freeTrialOn();
  let available = false;
  if (enabled) {
    const { settings } = readSettings();
    try { available = await slots.capsOpen({ settings }) && Boolean(await demoContext(settings.assignmentId)); }
    catch (error) { logger.warn({ event: 'free_trial_status_failed', errorName: error?.name || 'Error' }); }
  }
  res.json({ success: true, data: { enabled, available } });
}

async function start(req, res) {
  try {
    if (!(await humanCheck.verifyHuman(req))) throw fail(403, 'We could not confirm that you are a person. Please try again.', 'TRIAL_CHECK_FAILED');
    const { settings } = readSettings();
    const demo = await demoContext(settings.assignmentId);
    if (!demo) throw unavailable('demo_assignment');
    const credit = await credits.canRunAssessment({ teacherUserId: demo.owner._id, assignmentId: demo.assignment._id, user: demo.owner });
    if (!credit.allowed) throw unavailable('demo_credits');
    const { token, expiresAt } = await slots.reserve({ visitorId: req.body?.visitorId, ip: normalizedIp(req), settings });
    res.status(201).json({ success: true, data: { token, expiresAt } });
  } catch (error) {
    const known = /^TRIAL_/.test(error?.code || '');
    if (!known) logger.error({ event: 'free_trial_start_failed', errorName: error?.name || 'Error' });
    res.status(known ? error.statusCode : 503).json({ success: false, code: known ? error.code : 'TRIAL_UNAVAILABLE',
      message: known ? error.message : UNAVAILABLE });
  }
}

module.exports = { status, start };
