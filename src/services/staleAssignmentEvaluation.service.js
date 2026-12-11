'use strict';

const crypto = require('crypto');
const Submission = require('../models/Submission');
const SubmissionFeedback = require('../models/SubmissionFeedback');
const canonicalEvaluation = require('./canonicalEvaluation.service');
const correctionCanonical = require('./correctionCanonical.service');
const { CANONICAL_TRANSCRIPT_LAYOUT_VERSION } = require('../utils/ocrTranscriptNormalizer');
const { currentEvaluationSettings } = require('./evaluationSettingsContext.service');
const { buildCanonicalResultState } = require('./canonicalResultState.service');
const logger = require('../utils/logger');
const reevaluation = require('./reevaluation.service');

const DEFAULT_CONCURRENCY = 3;

function isReadyForEvaluation(submission) {
  if (submission?.correctionStatus !== 'completed' || submission?.semanticStatus !== 'completed'
    || !submission?.correctionSourceHash || !Array.isArray(submission?.writingCorrections)
    || submission?.correctionVersion !== correctionCanonical.VERSION
    || submission?.correctionTranscriptLayoutVersion !== CANONICAL_TRANSCRIPT_LAYOUT_VERSION) return false;
  const canonical = correctionCanonical.computeCanonicalCorrectionStatistics(submission.writingCorrections);
  const persisted = submission.correctionStatistics?.toObject?.() || submission.correctionStatistics;
  return ['content', 'organization', 'grammar', 'vocabulary', 'mechanics', 'total'].every((key) =>
    Number.isFinite(Number(persisted?.[key])) && Number(persisted[key]) === Number(canonical[key]));
}

async function currentHashes(assignment) {
  return currentEvaluationSettings(assignment);
}

async function classify(assignment) {
  // Essay evaluations only: a speaking result (sourceKind 'audio') has its own assessor and is never re-run by this pass.
  const submissions = await Submission.find({ assignment: assignment._id, sourceKind: { $ne: 'audio' } });
  const ids = submissions.map((submission) => submission._id);
  const feedback = ids.length
    ? await SubmissionFeedback.find({ submissionId: { $in: ids } }).lean()
    : [];
  const feedbackBySubmission = new Map(feedback.map((item) => [String(item.submissionId), item]));
  const hashes = await currentHashes(assignment);
  const result = {
    eligible: [],
    eligibleCount: 0,
    skippedOverrideCount: 0,
    skippedProcessingCount: 0,
    skippedNotReadyCount: 0
  };

  for (const submission of submissions) {
    const savedFeedback = feedbackBySubmission.get(String(submission._id));
    const freshness = buildCanonicalResultState({
      submission,
      feedback: savedFeedback || null,
      currentSettings: hashes
    });
    if (freshness.evaluationFreshness === 'overridden') {
      result.skippedOverrideCount += 1;
      continue;
    }
    if (freshness.evaluationFreshness === 'processing') {
      result.skippedProcessingCount += 1;
      continue;
    }
    if (!freshness.requiresCanonicalReevaluation) continue;
    if (!isReadyForEvaluation(submission)) {
      result.skippedNotReadyCount += 1;
      continue;
    }
    result.eligible.push(submission);
  }
  result.eligibleCount = result.eligible.length;
  // What each re-evaluation needs (reevaluation.plan): a re-score of the existing corrections, or a full re-analysis. The AI grading policy is
  // the assignment's, the same for all its essays.
  result.context = reevaluation.correctionAssignment(assignment);
  const policy = result.eligible.length ? (await canonicalEvaluation.resolveAssessmentPolicy(result.eligible[0])).policy : null;
  result.plans = new Map(result.eligible.map(submission => [String(submission._id),
    reevaluation.plan({ submission, assignment: result.context, policy })]));
  const full = [...result.plans.values()].filter(plan => plan.mode === 'full');
  result.rescoreCount = result.eligibleCount - full.length;
  result.fullCount = full.length;
  result.fullReasons = { settings: full.filter(plan => plan.reason === 'settings').length, context: full.filter(plan => plan.reason === 'context').length };
  return result;
}

async function runBounded(items, concurrency, worker) {
  let index = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

async function summarize(assignment) {
  const classified = await classify(assignment);
  return {
    assignmentId: String(assignment._id),
    eligibleCount: classified.eligibleCount,
    // re-scored with the current rubric (error marks stay) / full re-analysis (error marks may change), 1 credit each
    rescoreCount: classified.rescoreCount,
    fullCount: classified.fullCount,
    fullReasons: classified.fullReasons,
    creditsNeeded: classified.eligibleCount,
    skippedOverrideCount: classified.skippedOverrideCount,
    skippedProcessingCount: classified.skippedProcessingCount,
    skippedNotReadyCount: classified.skippedNotReadyCount
  };
}

/**
 * Starts the re-evaluations. `confirmFull`: the teacher confirmed the full re-analyses (their error marks may change); without it those
 * essays are not started (needsConfirmationCount). Credits are checked once: essays beyond the available credits are refused, not queued.
 */
async function start(assignment, { concurrency = DEFAULT_CONCURRENCY, user = null, confirmFull = false } = {}) {
  const classified = await classify(assignment);
  const queued = [];
  let skippedProcessingCount = classified.skippedProcessingCount;
  let skippedOverrideCount = classified.skippedOverrideCount;
  let skippedNotReadyCount = classified.skippedNotReadyCount;
  let needsConfirmationCount = 0, refusedNoCreditsCount = 0, fullQueuedCount = 0;
  const fullIds = [];

  let budget = Infinity;
  if (classified.eligible.length) {
    const credit = await require('./assessmentCreditRouter.service').canRunAssessment({ teacherUserId: assignment.teacher,
      submissionId: classified.eligible[0]._id, assignmentId: assignment._id, ...(user ? { user } : {}) });
    budget = !credit?.allowed ? 0 : Number.isFinite(Number(credit.availableCredits)) ? Number(credit.availableCredits) : Infinity;
  }

  for (const submission of classified.eligible) {
    if (await SubmissionFeedback.exists({ submissionId: submission._id, overriddenByTeacher: true })) {
      skippedOverrideCount += 1;
      continue;
    }
    const plan = classified.plans.get(String(submission._id));
    if (plan.mode === 'full' && !confirmFull) { needsConfirmationCount += 1; continue; }
    if (budget < 1) { refusedNoCreditsCount += 1; continue; }
    if (plan.mode === 'full') {
      if (submission.ocrCoordinateSpaceReviewRequired === true) { skippedNotReadyCount += 1; continue; }
      if (!await reevaluation.startFullReanalysis(submission, assignment)) { skippedProcessingCount += 1; continue; }
      fullQueuedCount += 1; budget -= 1; fullIds.push(String(submission._id));
      continue;
    }
    const previousStatus = submission.evaluationStatus;
    const jobId = crypto.randomUUID();
    const accepted = await Submission.updateOne({
      _id: submission._id,
      correctionStatus: 'completed',
      semanticStatus: 'completed',
      evaluationStatus: { $ne: 'processing' }
    }, { $set: {
      evaluationStatus: 'processing',
      evaluationJobId: jobId,
      evaluationError: null,
      evaluationErrorCode: null
    } });
    if (!accepted.modifiedCount) {
      skippedProcessingCount += 1;
      continue;
    }
    submission.evaluationStatus = 'processing';
    submission.evaluationJobId = jobId;
    queued.push({ submission, jobId, previousStatus });
    budget -= 1;
  }

  if (queued.length) {
    setImmediate(() => runBounded(queued, Math.max(1, Math.min(5, Number(concurrency) || DEFAULT_CONCURRENCY)),
      async ({ submission, jobId, previousStatus }) => {
        let result = null, failure = null;
        try {
          result = await canonicalEvaluation.generate({ submission, prelockedJobId: jobId, assignment: classified.context,
            allowRescoreOnOutdatedReview: true });
        } catch (error) {
          failure = error;
          logger.error({
            message: 'Bulk stale evaluation failed',
            assignmentId: String(assignment._id),
            submissionId: String(submission._id),
            error: error?.message || String(error)
          });
        }
        await reevaluation.settle({ submissionId: submission._id, jobId, previousStatus, result, error: failure, source: 'bulk' });
      }).catch((error) => logger.error({
        message: 'Bulk stale evaluation worker failed',
        assignmentId: String(assignment._id),
        error: error?.message || String(error)
      })));
  }

  return {
    assignmentId: String(assignment._id),
    eligibleCount: classified.eligibleCount,
    // startedCount: everything queued (re-scores + full re-analyses), kept for older pages
    startedCount: queued.length + fullQueuedCount,
    rescoreQueuedCount: queued.length,
    fullQueuedCount,
    needsConfirmationCount,
    refusedNoCreditsCount,
    skippedOverrideCount,
    skippedProcessingCount,
    skippedNotReadyCount,
    submissionIds: [...queued.map(({ submission }) => String(submission._id)), ...fullIds]
  };
}

module.exports = {
  DEFAULT_CONCURRENCY,
  isReadyForEvaluation,
  runBounded,
  summarize,
  start
};
