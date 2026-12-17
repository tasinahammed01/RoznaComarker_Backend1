'use strict';
// "Re-evaluate with the new AI settings": after a teacher changes an assignment's AI grading settings (strictness, checks), which of its
// evaluated submissions were graded with OTHER settings, and a re-evaluation of them that the teacher confirms. Writing and speaking.
//   read-only    The count is computed when asked, from the settings each stored result records: an essay its evaluationPolicyHash (feedback
//                first, then the submission; none = "unknown", not counted), a speaking result its scoringAudit.aiGrading (stored only when
//                not the defaults: missing = the defaults). Nothing is stored for it, so changing the settings and back gives 0, and nothing is
//                written to a student's result on save, on reading the count, or on "Not now". canonicalResultState is not changed: a result
//                graded with other settings stays current for the student until a re-evaluation replaces it.
//   counted      completed or partial results with a score. Results still being marked, or failed, pick up the new settings on their own.
//   groups       overridden: a score changed by hand, never re-evaluated. reviewed: already marked reviewed, or with the teacher's own criterion
//                scores; skipped unless the teacher includes them. notReady: corrections not current (essay) or recording not ready (speaking).
//                eligible: the rest.
//   essays       a full re-analysis (new corrections, then a new score; error marks may change), with the same lock as
//                reevaluation.startFullReanalysis, 3 at a time as the existing bulk path. Each essay is checked again and locked only when its
//                turn comes, so an essay already being marked, or graded with the current settings by then, is left alone.
//   speaking     the existing single-submission re-evaluation (audio/speakingReevaluation.requestReevaluation), unchanged: its lock, its
//                idempotency key (one per request and submission), its rollback (the previous result is put back when a run fails). The audio
//                worker marks the queued recordings at its own pace.
//   credits      1 Assessment Credit per submission, charged by those runs when a new result is stored. The whole run is refused when the
//                teacher has fewer credits than it needs (a school teacher: the lower of the school balance and their monthly limit).
//   requests     requestId: the same request again is answered with the first answer and starts nothing. settingsVersion: the settings the
//                dialog showed; refused when they changed since.
const crypto = require('crypto');
const Submission = require('../models/Submission');
const SubmissionFeedback = require('../models/SubmissionFeedback');
const AudioRecording = require('../models/AudioRecording');
const aiGradingSettings = require('./assignmentAiGrading.service');
const { normalizeTeacherEvaluationPolicy, evaluationPolicyHash } = require('./teacherEvaluationPolicy.service');
const { isReadyForEvaluation, runBounded, DEFAULT_CONCURRENCY } = require('./staleAssignmentEvaluation.service');
const reevaluation = require('./reevaluation.service');
const logger = require('../utils/logger');

const EVALUATED = Object.freeze(['completed', 'partial']);
const FEEDBACK_FIELDS = 'submissionId overallScore evaluationStatus evaluationPolicyHash overriddenByTeacher teacherReviewedAt scoringAudit.aiGrading +teacherEvaluation';
// What reevaluation.startFullReanalysis sets when it takes the lock (tests/settingsReevaluation.test.js compares the two).
const FULL_REANALYSIS_LOCK = Object.freeze({ correctionStatus: 'processing', correctionError: null, semanticStatus: 'pending', semanticAttempt: 0,
  semanticNextRetryAt: null, semanticErrorCode: null, evaluationStatus: 'stale', evaluationErrorCode: null, evaluationError: null, evaluationSourceHash: null });
const REPLAY_TTL_MS = 15 * 60 * 1000;
const replays = new Map();

const fail = (statusCode, code, message, data) => Object.assign(new Error(message), { statusCode, code, ...(data ? { data } : {}) });
const kindOf = assignment => (assignment?.resourceType === 'speaking' ? 'speaking' : 'essay');

/** The assignment's current settings, their essay policy hash, and a short version the dialog sends back. */
async function currentSettings(assignment) {
  const settings = await aiGradingSettings.loadSettingsFor(assignment);
  const stored = aiGradingSettings.toStored(settings);
  return { settings, policyHash: evaluationPolicyHash(normalizeTeacherEvaluationPolicy(settings)),
    version: crypto.createHash('sha256').update(JSON.stringify(stored)).digest('hex').slice(0, 24) };
}

/** true / false, or null when an essay result records no settings (unknown). */
function gradedWithOtherSettings(kind, submission, feedback, current) {
  if (kind === 'speaking') {
    const used = feedback?.scoringAudit?.aiGrading || aiGradingSettings.DEFAULT_AI_GRADING;
    return !aiGradingSettings.equal(used, current.settings);
  }
  const stored = feedback?.evaluationPolicyHash || submission?.evaluationPolicyHash || null;
  return stored ? stored !== current.policyHash : null;
}

const hasTeacherCriteria = feedback => {
  const criteria = feedback?.teacherEvaluation?.criteria;
  return Boolean(criteria && typeof criteria === 'object' && Object.keys(criteria).length);
};

/** null (not counted) or the group of one evaluated submission. */
async function groupOf(kind, submission, feedback, current) {
  if (!EVALUATED.includes(String(submission?.evaluationStatus)) || !feedback || typeof feedback.overallScore !== 'number' || !Number.isFinite(feedback.overallScore)) return null;
  if (gradedWithOtherSettings(kind, submission, feedback, current) !== true) return null;
  if (feedback.overriddenByTeacher === true) return 'overridden';
  if (feedback.teacherReviewedAt || hasTeacherCriteria(feedback)) return 'reviewed';
  if (kind === 'speaking') {
    const recording = submission.audioRecording ? await AudioRecording.findById(submission.audioRecording).select('status').lean() : null;
    if (recording?.status !== 'ready') return 'notReady';
  } else if (!isReadyForEvaluation(submission) || submission.ocrCoordinateSpaceReviewRequired === true) return 'notReady';
  return 'eligible';
}

function sourceFilter(kind) {
  return kind === 'speaking' ? { sourceKind: 'audio' } : { sourceKind: { $ne: 'audio' } };
}

async function classify(assignment) {
  const kind = kindOf(assignment);
  const current = await currentSettings(assignment);
  const submissions = await Submission.find({ assignment: assignment._id, ...sourceFilter(kind), evaluationStatus: { $in: EVALUATED } })
    .select(kind === 'speaking' ? '+audioRecording' : '');
  const feedback = submissions.length
    ? await SubmissionFeedback.find({ submissionId: { $in: submissions.map(s => s._id) } }).select(FEEDBACK_FIELDS).lean() : [];
  const byId = new Map(feedback.map(item => [String(item.submissionId), item]));
  const groups = { eligible: [], reviewed: [], overridden: [], notReady: [] };
  for (const submission of submissions) {
    const group = await groupOf(kind, submission, byId.get(String(submission._id)), current);
    if (group) groups[group].push(submission);
  }
  return { kind, current, groups };
}

/**
 * Submissions whose marking failed or is blocked, for the "could not be completed" list (the existing retry on each one uses the current
 * settings). Essays: the canonical state 'failed' or 'blocked', whichever retry it offers at the moment (an automatic correction-only retry may
 * still be under way). Speaking: failed or blocked.
 */
async function needsRetry(assignment, kind) {
  if (kind === 'speaking') {
    return (await Submission.find({ assignment: assignment._id, sourceKind: 'audio', evaluationStatus: { $in: ['failed', 'blocked'] } }).select('_id').lean())
      .map(s => String(s._id));
  }
  const candidates = await Submission.find({ assignment: assignment._id, sourceKind: { $ne: 'audio' },
    $or: [{ evaluationStatus: 'failed' }, { semanticStatus: 'failed' }, { correctionStatus: 'failed' }] });
  if (!candidates.length) return [];
  const feedback = await SubmissionFeedback.find({ submissionId: { $in: candidates.map(s => s._id) } }).lean();
  const byId = new Map(feedback.map(item => [String(item.submissionId), item]));
  const { currentEvaluationSettings } = require('./evaluationSettingsContext.service');
  const { buildCanonicalResultState } = require('./canonicalResultState.service');
  const settings = await currentEvaluationSettings(assignment);
  return candidates.filter((submission) => {
    const state = buildCanonicalResultState({ submission, feedback: byId.get(String(submission._id)) || null, currentSettings: settings });
    return ['failed', 'blocked'].includes(state.evaluationStatus);
  }).map(s => String(s._id));
}

/** Credits the teacher can spend now: personal balance, or the lower of the school balance and the teacher's monthly limit. null if unknown. */
async function availableCredits(assignment, user) {
  try {
    const credit = await require('./assessmentCreditRouter.service').canRunAssessment({ teacherUserId: assignment.teacher, submissionId: null,
      assignmentId: assignment._id, ...(user ? { user } : {}) });
    const balance = Number.isFinite(Number(credit?.availableCredits)) ? Math.max(0, Number(credit.availableCredits)) : 0;
    const limit = credit?.myLimit == null ? Infinity : Math.max(0, Number(credit.myLimit) - Number(credit.myUsage || 0));
    return Math.min(balance, limit);
  } catch (error) {
    logger.warn({ event: 'settings_reevaluation_credit_check_failed', assignmentId: String(assignment._id), code: error?.code || 'UNKNOWN' });
    return null;
  }
}

async function summarize(assignment, user) {
  const { kind, current, groups } = await classify(assignment);
  const count = name => groups[name].length;
  return {
    assignmentId: String(assignment._id), kind, settingsVersion: current.version,
    outdatedCount: count('eligible') + count('reviewed') + count('overridden') + count('notReady'),
    eligibleCount: count('eligible'), reviewedCount: count('reviewed'), overriddenCount: count('overridden'), notReadyCount: count('notReady'),
    creditsNeeded: count('eligible'), creditsNeededWithReviewed: count('eligible') + count('reviewed'),
    availableCredits: await availableCredits(assignment, user),
    // Shown as "evaluated with older settings" on the rows and the submission pages: the ones a re-evaluation can include.
    outdatedSubmissionIds: [...groups.eligible, ...groups.reviewed].map(s => String(s._id)),
    needsRetrySubmissionIds: await needsRetry(assignment, kind)
  };
}

function rememberReplay(key, value) {
  const now = Date.now();
  for (const [k, item] of replays) if (item.at < now - REPLAY_TTL_MS) replays.delete(k);
  if (replays.size > 500) replays.delete(replays.keys().next().value);
  replays.set(key, { at: now, value });
}

/** One essay at its turn: still graded with other settings (with the settings as they are now), then the lock, then the existing pipeline. */
async function reanalyseEssay(submissionId, assignmentId, includeReviewed) {
  const Assignment = require('../models/assignment.model');
  const assignment = await Assignment.findById(assignmentId).lean();
  if (!assignment) return 'gone';
  const submission = await Submission.findById(submissionId);
  const feedback = await SubmissionFeedback.findOne({ submissionId }).select(FEEDBACK_FIELDS).lean();
  const group = await groupOf('essay', submission, feedback, await currentSettings(assignment));
  if (!(group === 'eligible' || (includeReviewed && group === 'reviewed'))) return 'skipped';
  const locked = await Submission.updateOne({ _id: submissionId, correctionStatus: { $ne: 'processing' } }, { $set: { ...FULL_REANALYSIS_LOCK } });
  if (!locked.modifiedCount) return 'skipped';
  submission.correctionStatus = 'processing';
  await require('./canonicalCorrectionsPipeline.service').generateAndPersist(submission, { force: true, assignment: reevaluation.correctionAssignment(assignment) });
  return 'done';
}

/**
 * Starts the re-evaluation. Throws { statusCode, code } for a refusal: 409 SETTINGS_CHANGED, 403 INSUFFICIENT_ASSESSMENT_CREDITS. Returns the
 * counts; the runs continue after the answer.
 */
async function start(assignment, user, { requestId, settingsVersion, includeReviewed = false }) {
  const replayKey = `${assignment._id}:${requestId}`;
  const seen = replays.get(replayKey);
  if (seen && seen.at >= Date.now() - REPLAY_TTL_MS) return { ...seen.value, replay: true };

  const { kind, current, groups } = await classify(assignment);
  if (current.version !== settingsVersion) {
    throw fail(409, 'SETTINGS_CHANGED', 'The AI settings changed again. Check the new count and try again.');
  }
  const toRun = [...groups.eligible, ...(includeReviewed ? groups.reviewed : [])];
  if (toRun.length) {
    const available = await availableCredits(assignment, user);
    if (available === null) throw fail(503, 'CREDIT_CHECK_FAILED', "Your Assessment Credits couldn't be checked. Please try again.");
    if (available < toRun.length) {
      throw fail(403, 'INSUFFICIENT_ASSESSMENT_CREDITS', `You need ${toRun.length} credits and have ${available}.`,
        { creditsNeeded: toRun.length, availableCredits: available });
    }
  }

  let queuedCount = 0;
  const submissionIds = [];
  const refused = {};
  if (kind === 'speaking') {
    const speakingSubmission = require('./audio/speakingSubmission.service');
    const speakingReevaluation = require('./audio/speakingReevaluation.service');
    for (const submission of toRun) {
      const context = await speakingSubmission.accessFor(String(submission._id), user);
      if (!context || context.role !== 'teacher') { refused.NOT_FOUND = (refused.NOT_FOUND || 0) + 1; continue; }
      try {
        const outcome = await speakingReevaluation.requestReevaluation({ context, requestId: `b:${requestId}:${submission._id}`, teacherId: user._id });
        if (outcome?.replay) continue;
        queuedCount += 1; submissionIds.push(String(submission._id));
      } catch (error) {
        if (!error?.code) throw error;
        refused[error.code] = (refused[error.code] || 0) + 1;
      }
    }
  } else {
    const items = toRun.map(submission => String(submission._id));
    queuedCount = items.length; submissionIds.push(...items);
    if (items.length) {
      setImmediate(() => runBounded(items, DEFAULT_CONCURRENCY, async (submissionId) => {
        try {
          await reanalyseEssay(submissionId, assignment._id, includeReviewed);
        } catch (error) {
          logger.error({ event: 'settings_reevaluation_essay_failed', assignmentId: String(assignment._id), submissionId, code: error?.code || 'UNEXPECTED_ERROR' });
        }
      }).catch(error => logger.error({ event: 'settings_reevaluation_worker_failed', assignmentId: String(assignment._id), code: error?.code || 'UNEXPECTED_ERROR' })));
    }
  }

  const result = {
    assignmentId: String(assignment._id), kind, queuedCount, submissionIds,
    skippedReviewedCount: includeReviewed ? 0 : groups.reviewed.length,
    skippedOverrideCount: groups.overridden.length,
    skippedNotReadyCount: groups.notReady.length,
    refusedCount: Object.values(refused).reduce((sum, n) => sum + n, 0),
    replay: false
  };
  logger.info({ event: 'settings_reevaluation_started', assignmentId: String(assignment._id), kind, queuedCount, refused });
  rememberReplay(replayKey, result);
  return result;
}

module.exports = { summarize, start, FULL_REANALYSIS_LOCK, gradedWithOtherSettings };
