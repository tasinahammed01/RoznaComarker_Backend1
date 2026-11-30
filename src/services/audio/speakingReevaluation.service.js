'use strict';
// "Re-evaluate" a speaking submission at the owning teacher's request: the assessment runs again from the STORED transcript (no speech-to-text
// call, no STT minutes), through the normal assessment run (speakingAssessment.service), with a new run id:
//   cost        1 Assessment Credit through assessmentCreditRouter: the wallet the class uses (the owning teacher's, or the institution's);
//               the teacher pays for a guest's recording, as for every guest assessment. Checked at the click, charged only when the new
//               result is stored (assessmentCompletion, keyed by the run id: a repeat of the same run never charges twice).
//   allowed     a ready recording with a completed (or partial) result that the teacher did not override; never while it is being marked.
//               Failed or blocked results keep the existing "Retry marking".
//   while       the student and the guest see the "being re-marked" state (readResult: REMARKING_MESSAGE).
//   afterwards  the new result replaces the previous one. A run that fails, is blocked, cannot be assessed or is superseded puts the previous
//               result back (status, run id, feedback state), uncharged, and the teacher's page says why (outcome code).
//   one click   requestId (the Idempotency-Key): the same id again is the same re-evaluation; an atomic switch from completed to pending makes
//               concurrent clicks with other ids answer 409.
// Logs carry codes and ids only.
const Submission = require('../../models/Submission');
const SubmissionFeedback = require('../../models/SubmissionFeedback');
const AudioRecording = require('../../models/AudioRecording');
const AssessmentCreditRouter = require('../assessmentCreditRouter.service');
const logger = require('../../utils/logger');

const REMARKING_MESSAGE = 'Your teacher asked for this recording to be marked again. The new result will be back shortly.';
const ALLOWED = Object.freeze(['completed', 'partial']);
const BUSY = Object.freeze(['pending', 'processing']);
const STILL_RUNNING = Object.freeze(['queued', 'waiting', 'skipped']);
const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

/** The owning teacher asks for a new assessment. context: speakingSubmission.accessFor(...) with role 'teacher'. Throws { statusCode, code }. */
async function requestReevaluation({ context, requestId, teacherId, now = () => new Date() }) {
  const { submission, recording, assignment } = context;
  const current = await Submission.findById(submission._id)
    .select('evaluationStatus evaluationJobId assessmentStatus assessmentCompletedAt audioRecording +speakingReevaluation').lean();
  if (current?.speakingReevaluation?.requestId === requestId) return { replay: true };
  if (!recording || recording.status !== 'ready' || String(current?.audioRecording) !== String(recording._id)) {
    throw fail(409, 'SPEAKING_REEVALUATION_NOT_READY', 'The recording is not ready to be marked again.');
  }
  // One left active by a replaced recording (deleted with its queued run) does not count: only one of the current recording does.
  const activeHere = current.speakingReevaluation?.active && String(current.speakingReevaluation.recordingId) === String(recording._id);
  if (BUSY.includes(current.evaluationStatus) || activeHere) {
    throw fail(409, 'SPEAKING_REEVALUATION_IN_PROGRESS', 'This recording is already being marked.');
  }
  if (!ALLOWED.includes(current.evaluationStatus)) {
    throw fail(409, 'SPEAKING_REEVALUATION_NOT_ALLOWED', 'Only a marked recording can be marked again. Use Retry marking for one that failed.');
  }
  if (await SubmissionFeedback.exists({ submissionId: submission._id, overriddenByTeacher: true })) {
    throw fail(409, 'SPEAKING_REEVALUATION_OVERRIDDEN', 'You changed this result yourself, so it cannot be marked again automatically.');
  }
  const credit = await AssessmentCreditRouter.canRunAssessment({ teacherUserId: assignment.teacher, submissionId: submission._id, assignmentId: assignment._id });
  if (!credit?.allowed) throw fail(403, 'INSUFFICIENT_ASSESSMENT_CREDITS', 'You have used all your Assessment Credits for this billing cycle.');
  const feedback = await SubmissionFeedback.findOne({ submissionId: submission._id }).select('evaluationStatus').lean();
  const at = now();
  const claimed = await Submission.updateOne(
    { _id: submission._id, audioRecording: recording._id, evaluationStatus: { $in: ALLOWED },
      $or: [{ 'speakingReevaluation.active': { $ne: true } }, { 'speakingReevaluation.recordingId': { $ne: recording._id } }] },
    { $set: { evaluationStatus: 'pending', evaluationErrorCode: null, evaluationError: null,
      speakingReevaluation: { requestId, active: true, requestedBy: teacherId, requestedAt: at, recordingId: recording._id,
        previousStatus: current.evaluationStatus, previousJobId: current.evaluationJobId || null, previousFeedbackStatus: feedback?.evaluationStatus || null,
        previousAssessmentStatus: current.assessmentStatus || null, previousAssessmentCompletedAt: current.assessmentCompletedAt || null } } });
  if (!claimed.modifiedCount) {
    const now_ = await Submission.findById(submission._id).select('+speakingReevaluation').lean();
    if (now_?.speakingReevaluation?.requestId === requestId) return { replay: true };
    throw fail(409, 'SPEAKING_REEVALUATION_IN_PROGRESS', 'This recording is already being marked.');
  }
  const queued = await AudioRecording.updateOne({ _id: recording._id, status: 'ready' },
    { $set: { assessmentQueue: true, assessmentNextAttemptAt: at, assessmentAttempts: 0, assessmentLeaseUntil: null } });
  if (!queued.modifiedCount) {
    await restore(submission._id, requestId, 'SPEAKING_REEVALUATION_NOT_READY');
    throw fail(409, 'SPEAKING_REEVALUATION_NOT_READY', 'The recording is not ready to be marked again.');
  }
  logger.info({ event: 'speaking_reevaluation_requested', submissionId: String(submission._id) });
  require('./processing').kickAudioWorker();
  return { replay: false };
}

/** Puts the previous result back (the run did not finish with a new one). Only while this re-evaluation is the active one. */
async function restore(submissionId, requestId, outcome, at = new Date()) {
  const sub = await Submission.findOne({ _id: submissionId, 'speakingReevaluation.active': true, 'speakingReevaluation.requestId': requestId })
    .select('+speakingReevaluation').lean();
  if (!sub) return false;
  const r = sub.speakingReevaluation;
  const done = await Submission.updateOne({ _id: submissionId, 'speakingReevaluation.active': true, 'speakingReevaluation.requestId': requestId },
    { $set: { evaluationStatus: r.previousStatus, evaluationJobId: r.previousJobId, evaluationErrorCode: null, evaluationError: null,
      ...(r.previousAssessmentStatus ? { assessmentStatus: r.previousAssessmentStatus } : {}), assessmentErrorCode: null,
      ...(r.previousAssessmentCompletedAt ? { assessmentCompletedAt: r.previousAssessmentCompletedAt } : {}),
      'speakingReevaluation.active': false, 'speakingReevaluation.outcome': outcome, 'speakingReevaluation.finishedAt': at } });
  if (!done.modifiedCount) return false;
  await SubmissionFeedback.updateOne({ submissionId }, { $set: { evaluationStatus: r.previousFeedbackStatus || r.previousStatus, evaluationJobId: r.previousJobId,
    evaluationErrorCode: null } });
  logger.warn({ event: 'speaking_reevaluation_restored', submissionId: String(submissionId), code: outcome });
  return true;
}

/** After each assessment run of a recording: ends an active re-evaluation of it (new result kept, or the previous one put back). */
async function settleReevaluation(recordingId, outcome, { now = () => new Date() } = {}) {
  const status = outcome?.status;
  if (!status || STILL_RUNNING.includes(status)) return;
  const sub = await Submission.findOne({ 'speakingReevaluation.active': true, 'speakingReevaluation.recordingId': recordingId })
    .select('_id audioRecording +speakingReevaluation').lean();
  if (!sub) return;
  const requestId = sub.speakingReevaluation.requestId;
  const mine = { _id: sub._id, 'speakingReevaluation.active': true, 'speakingReevaluation.requestId': requestId };
  if (status === 'completed') {
    await Submission.updateOne(mine, { $set: { 'speakingReevaluation.active': false, 'speakingReevaluation.outcome': null, 'speakingReevaluation.finishedAt': now() } });
    return;
  }
  // replaced or removed meanwhile: the new recording has its own state; nothing is put back over it
  if (status === 'discarded' || String(sub.audioRecording) !== String(recordingId)) {
    await Submission.updateOne(mine, { $set: { 'speakingReevaluation.active': false, 'speakingReevaluation.outcome': 'SPEAKING_RECORDING_REPLACED',
      'speakingReevaluation.finishedAt': now() } });
    return;
  }
  const code = /^[A-Z0-9_]{1,64}$/.test(String(outcome.code || '')) ? outcome.code : `SPEAKING_REEVALUATION_${String(status).toUpperCase()}`.slice(0, 64);
  await restore(sub._id, requestId, code, now());
}

module.exports = { REMARKING_MESSAGE, requestReevaluation, settleReevaluation };
