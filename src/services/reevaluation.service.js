'use strict';
// A teacher's re-evaluation of an essay whose result is out of date: one essay (the essay page) or all of an assignment's
// (staleAssignmentEvaluation.service). Shared rules:
//   plan     'score': re-score the existing corrections under the current rubric (error marks stay; the AI scores the rubric, 1 credit).
//            'full':  a full re-analysis, new corrections then a new score (error marks may change; 1 credit), when the corrections were
//                     reviewed under other AI grading settings, or another title or instructions (canonicalCorrectionsPipeline.correctionReviewChange).
//   lock     a run that ends without using its lock (refused, superseded, failed) gives the essay back in the state it had, so it is never
//            left "re-evaluating" forever; the refusal is logged with its code.
// Teacher overrides are never re-evaluated (callers check first).
const Submission = require('../models/Submission');
const logger = require('../utils/logger');

/** { mode: 'score' | 'full', reason } for one essay. `policy` from canonicalEvaluation.resolveAssessmentPolicy. */
function plan({ submission, assignment, policy }) {
  const change = require('./canonicalCorrectionsPipeline.service').correctionReviewChange({ submission, assignment, policy });
  return change.mode === 'full' ? change : { mode: 'score', reason: change.reason };
}

/** The assignment context every correction pipeline passes (title, description first then instructions, rubric). */
const correctionAssignment = assignment => (assignment ? { title: assignment.title || '', description: assignment.description || assignment.instructions || '',
  rubric: assignment.rubric || null, rubrics: assignment.rubrics || null,
  ...require('./genreGuidance.service').genreContext(assignment) } : {});

/**
 * Starts a full re-analysis (corrections, then the evaluation) of an essay whose corrections are complete. Returns false when one is
 * already running. The same steps as "Generate AI Feedback" on an essay without usable corrections (regenerateCanonicalCorrections).
 */
async function startFullReanalysis(submission, assignment) {
  const accepted = await Submission.updateOne({ _id: submission._id, correctionStatus: { $ne: 'processing' } }, { $set: {
    correctionStatus: 'processing', correctionError: null, semanticStatus: 'pending', semanticAttempt: 0,
    semanticNextRetryAt: null, semanticErrorCode: null, evaluationStatus: 'stale',
    evaluationErrorCode: null, evaluationError: null, evaluationSourceHash: null
  } });
  if (!accepted.modifiedCount) return false;
  submission.correctionStatus = 'processing';
  setImmediate(() => require('./canonicalCorrectionsPipeline.service').generateAndPersist(submission, { force: true, assignment: correctionAssignment(assignment) })
    .catch(error => logger.error({ message: 'Authorized correction regeneration failed', submissionId: String(submission._id), error: error?.message || error })));
  return true;
}

const FINISHED = new Set(['completed', 'reused', 'partial']);

/**
 * After a locked re-score: logs anything that did not finish, and gives back a lock the run left behind (still 'processing' with this job),
 * restoring the status the essay had before. `previousStatus` is the evaluationStatus before the lock was taken.
 */
async function settle({ submissionId, jobId, previousStatus, result, error = null, source }) {
  const status = error ? 'crashed' : String(result?.status || 'superseded');
  if (FINISHED.has(status)) return;
  const errorCode = error ? (error.code || 'REEVALUATION_FAILED') : (result?.errorCode || null);
  logger.warn({ event: 'reevaluation_refused', source, submissionId: String(submissionId), status, errorCode,
    reason: result?.reviewChange || null });
  await Submission.updateOne({ _id: submissionId, evaluationJobId: jobId, evaluationStatus: 'processing' }, { $set: {
    evaluationStatus: previousStatus && previousStatus !== 'processing' ? previousStatus : 'stale',
    evaluationErrorCode: errorCode || 'REEVALUATION_NOT_STARTED'
  } }).catch(() => {});
}

module.exports = { plan, correctionAssignment, startFullReanalysis, settle };
