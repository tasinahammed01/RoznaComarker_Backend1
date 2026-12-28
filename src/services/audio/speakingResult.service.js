'use strict';
// Reading a speaking result (audio + speech-to-text, stage 6): GET /api/speaking/submissions/:id/result. Strict DTOs built field by field
// (never a stored document minus a denylist):
// - student (the owner): state, the rubric result (marks removed when the teacher hides them), the categories that apply to speech,
//   corrections from buildStudentCorrectionView(doc, { overlay: null }) with offsets into assessedText, the fluency figures. Never: provider,
//   model, prompt or schema version, hashes, run ids, lease fields, raw words, edit revisions, teacher-only fields, or why an assessment is
//   waiting for the teacher (credits are the teacher's business).
// - teacher (owner of the assignment and class): the same plus the job state (error code, run status, relevance, dropped corrections).
// The essay canonical result state (canonicalResultState) assumes OCR fields and the essay assessment version, so a speaking result would
// always read as "not current" there; the state below is the speaking equivalent. teacherEvaluation.finalFeedback is applied as for essays.
const Submission = require('../../models/Submission');
const Assignment = require('../../models/assignment.model');
const SubmissionFeedback = require('../../models/SubmissionFeedback');
const AudioRecording = require('../../models/AudioRecording');
const { buildStudentCorrectionView } = require('../studentCorrectionView.service');
const { withholdSuggestions } = require('../suggestionWithholding.service');
const { suggestionsHidden } = require('../assignmentAccessPolicy.service');
const { finalFeedback } = require('../teacherEvaluation.service');
const { hasRubricPoints, presentRubricPoints } = require('../rubricPoints.service');
const { ASSESSMENT_CATEGORY_LABELS } = require('../../constants/assessmentCategories');
const { TERMINAL_MESSAGES } = require('./speakingAssessment.service');
const { OPERATIONAL_CODES, STT_UNAVAILABLE_MESSAGE } = require('./stt/errors');

const APPLICABLE = ['CONTENT', 'ORGANIZATION', 'GRAMMAR', 'VOCABULARY'];
const NOT_ASSESSABLE = new Set(['SPEAKING_NOT_ENGLISH', 'SPEAKING_UNINTELLIGIBLE', 'SPEAKING_TRANSCRIPT_TOO_LONG']);
/** Stage 7d: why a recording is not assessable, as a short code, so pages show their own fixed text (never the server's). */
const NOT_ASSESSABLE_REASON = Object.freeze({ SPEAKING_NOT_ENGLISH: 'not_english', SPEAKING_UNINTELLIGIBLE: 'unintelligible', SPEAKING_TRANSCRIPT_TOO_LONG: 'too_long' });
const CORRECTION_FIELDS = ['id', 'category', 'symbol', 'symbolLabel', 'quotedText', 'startChar', 'endChar', 'message', 'suggestedText'];
const OFF_TOPIC_NOTE = 'This answer did not address the task, so the score is capped.';
/** Where each removed filler stood in the assessed text, for the "show filler words" toggle. Only { offset, text }; out-of-range ones dropped. */
function fillersOf(recording) {
  const text = String(recording?.derived?.assessorText || '');
  const list = recording?.status === 'ready' && Array.isArray(recording.derived?.displayText?.fillers) ? recording.derived.displayText.fillers : [];
  return list.filter(item => Number.isInteger(item?.offset) && item.offset >= 0 && item.offset <= text.length && typeof item.text === 'string' && item.text.trim())
    .map(item => ({ offset: item.offset, text: item.text.slice(0, 40) }));
}
const pick = (object, keys) => Object.fromEntries(keys.filter(key => object?.[key] !== undefined).map(key => [key, object[key]]));

/** One state for both audiences; the student never sees 'blocked' or 'failed' (both are 'awaiting_teacher' for them). */
function stateOf({ recording, submission, feedback, audience }) {
  if (!recording || ['uploaded', 'queued', 'transcribing'].includes(recording.status)) return 'transcribing';
  if (['failed', 'cancelled'].includes(recording.status)) return 'transcription_failed';
  const status = submission.evaluationStatus;
  if (['completed', 'partial'].includes(status) && feedback && ['completed', 'partial'].includes(feedback.evaluationStatus)) return 'ready';
  if (status === 'failed' && submission.evaluationErrorCode === 'SPEAKING_NOT_ENOUGH_SPEECH') return 'not_enough_speech';
  if (status === 'failed' && NOT_ASSESSABLE.has(submission.evaluationErrorCode)) return 'not_assessable';
  if (status === 'blocked') return audience === 'teacher' ? 'blocked' : 'awaiting_teacher';
  if (status === 'failed') return audience === 'teacher' ? 'failed' : 'awaiting_teacher';
  return 'assessing';
}

function resultBlock(feedback, { marksVisible }) {
  const custom = feedback.customRubricScores || {};
  const onRubricScale = hasRubricPoints(custom);
  const speaking = feedback.detailedFeedback?.speaking || {};
  const criteria = (custom.criteria || []).map(c => ({ criterionId: c.criterionId, title: c.title, level: c.selectedLevel, weightPercent: c.normalizedWeight,
    ...(marksVisible ? { points: c.weightedPoints, ...(onRubricScale ? { rubricScore: c.rubricScore, rubricMaxScore: c.rubricMaxScore } : {}) } : {}), comment: c.comment }));
  const categories = APPLICABLE.filter(key => Number(feedback.rubricScores?.[key]?.maxScore) > 0).map(key => ({ key, label: ASSESSMENT_CATEGORY_LABELS[key],
    ...(marksVisible ? { score: feedback.rubricScores[key].score, maxScore: feedback.rubricScores[key].maxScore } : {}), comment: feedback.rubricScores[key].comment || '' }));
  return {
    ...(marksVisible ? { overallScore: feedback.overallScore, maxScore: 100, grade: feedback.grade } : {}),
    criteria, categories,
    summary: speaking.summary || '', strengths: speaking.strengths || [], improvements: speaking.improvements || [],
    actionSteps: (feedback.detailedFeedback?.actionSteps || []).map(step => ({ priority: step.priority, action: step.action })),
    teacherComments: feedback.teacherComments || '',
    scoreNote: feedback.scoringAudit?.offTopicCap?.applied ? OFF_TOPIC_NOTE : null,
    assessedAt: feedback.updatedAt || null
  };
}

function fluencyBlock(fluency) {
  if (!fluency?.available) return null;
  return { wordsPerMinute: fluency.wordsPerMinute, fillersPer100Words: fluency.fillersPer100Words, pausesOverOneSecond: fluency.pausesOverThreshold,
    longestPauseSeconds: fluency.longestPauseSeconds, repetitions: fluency.repetitionCount };
}

/** An older result without stored points gets them from the assignment's speaking rubric, when it is still the one it was marked with. */
async function onTeacherScale(feedback, assignmentId) {
  if (!feedback?.customRubricScores || hasRubricPoints(feedback.customRubricScores)) return feedback;
  const assignment = await Assignment.findById(assignmentId).select('teacher speaking').lean();
  const rubric = assignment ? await require('./speakingRubric').resolveSpeakingRubric(assignment) : null;
  return rubric?.status === 'valid' ? presentRubricPoints(feedback, rubric.rubricInput) : feedback;
}

/** context: from speakingSubmission.service accessFor ({ role, submission, assignment, recording }). */
async function readResult(context) {
  const audience = context.role === 'teacher' ? 'teacher' : 'student';
  const submission = await Submission.findById(context.submission._id)
    .select('_id assignment evaluationStatus evaluationErrorCode assessmentStatus writingCorrections correctionStatistics +speakingReevaluation').lean();
  // A teacher's "Re-evaluate" (speakingReevaluation.service): while it runs the student and the guest read the "being re-marked" message.
  // Only one of the CURRENT recording counts: one left behind by a replaced recording says nothing about the new one.
  const reevaluation = submission.speakingReevaluation && String(submission.speakingReevaluation.recordingId) === String(context.recording?._id)
    ? submission.speakingReevaluation : null;
  const recording = context.recording ? await AudioRecording.findById(context.recording._id).select('_id status lastErrorCode +derived').lean() : null;
  const stored = await SubmissionFeedback.findOne({ submissionId: submission._id }).lean();
  const feedback = stored ? await onTeacherScale(finalFeedback(stored, submission), submission.assignment) : null;
  const state = stateOf({ recording, submission, feedback, audience });
  const marksVisible = audience === 'teacher' || context.assignment?.showMarksToStudent !== false;
  const ready_ = state === 'ready' && feedback;
  // "Hide error suggestions from students": the student and the guest get every correction without its suggestion (the teacher gets them all).
  const hideSuggestions = audience !== 'teacher' && suggestionsHidden(context.assignment);
  const corrections = ready_ ? buildStudentCorrectionView(submission, { overlay: null }).corrections.map(c => pick(c, CORRECTION_FIELDS)) : [];
  // Speech-to-text out of service (our account or configuration, never the recording): one fixed message and reason, no code, no provider.
  const sttUnavailable = state === 'transcription_failed' && OPERATIONAL_CODES.includes(recording?.lastErrorCode);
  const out = {
    submissionId: String(submission._id), state,
    message: state === 'not_enough_speech' || state === 'not_assessable' ? TERMINAL_MESSAGES[submission.evaluationErrorCode] || null
      : sttUnavailable ? STT_UNAVAILABLE_MESSAGE
        : state === 'assessing' && reevaluation?.active ? require('./speakingReevaluation.service').REMARKING_MESSAGE : null,
    reason: state === 'not_assessable' ? NOT_ASSESSABLE_REASON[submission.evaluationErrorCode] || null : sttUnavailable ? 'stt_unavailable' : null,
    marksVisible,
    assessedText: recording?.status === 'ready' ? String(recording.derived?.assessorText || '') : null,
    fluency: recording?.status === 'ready' ? fluencyBlock(recording.derived?.fluency) : null,
    fillers: fillersOf(recording),
    result: ready_ ? resultBlock(feedback, { marksVisible }) : null,
    corrections
  };
  if (audience !== 'teacher') return hideSuggestions ? withholdSuggestions(out) : out;
  return { ...out, errorCode: ['failed', 'blocked', 'not_enough_speech', 'not_assessable'].includes(state) ? submission.evaluationErrorCode || null : null,
    runStatus: submission.assessmentStatus || null, relevance: stored?.scoringAudit?.relevance || null,
    droppedCorrections: ready_ ? Number(stored?.scoringAudit?.droppedCorrections || 0) : null, rubricSource: stored?.scoringAudit?.rubricSource || null,
    offTopicCap: ready_ && stored?.scoringAudit?.offTopicCap?.applied ? { cap: stored.scoringAudit.offTopicCap.cap, uncappedScore: stored.scoringAudit.offTopicCap.uncappedScore } : null,
    canRetryAssessment: ['failed', 'blocked'].includes(state),
    // "Re-evaluate": a ready result the teacher did not override, not while one runs; and why the last one put the previous result back
    canReevaluate: state === 'ready' && !reevaluation?.active && stored?.overriddenByTeacher !== true && recording?.status === 'ready',
    reevaluationOutcome: reevaluation && !reevaluation.active ? reevaluation.outcome || null : null };
}

module.exports = { readResult, stateOf, OFF_TOPIC_NOTE };
