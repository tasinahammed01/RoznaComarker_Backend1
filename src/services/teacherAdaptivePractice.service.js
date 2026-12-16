'use strict';

const mongoose = require('mongoose');
const Submission = require('../models/Submission');
const Assignment = require('../models/assignment.model');
const Class = require('../models/class.model');
const AdaptivePracticeSession = require('../models/AdaptivePracticeSession');
const AdaptivePracticeAttempt = require('../models/AdaptivePracticeAttempt');
const adaptivePractice = require('./adaptivePractice.service');
const accessContext = require('./submissionAccessContext.service');
const { ADAPTIVE_PRACTICE_PASS_THRESHOLD } = require('../constants/adaptivePractice.constants');
const { normalizePractice, questionAttemptKey } = require('../utils/adaptivePracticeQuestions');

class TeacherAdaptivePracticeError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

function validId(value, code = 'INVALID_ID') {
  if (!mongoose.Types.ObjectId.isValid(value)) throw new TeacherAdaptivePracticeError(400, code, 'Invalid identifier.');
}

async function loadAuthorizedSubmission(submissionId, teacherId) {
  validId(submissionId, 'INVALID_SUBMISSION_ID');
  const submission = await Submission.findById(submissionId).select('_id student submissionMode assignment class').lean();
  if (!submission) throw new TeacherAdaptivePracticeError(404, 'SUBMISSION_NOT_FOUND', 'Submission not found.');
  const assignment = await Assignment.findById(submission.assignment).select('_id teacher class').lean();
  if (!assignment) throw new TeacherAdaptivePracticeError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment not found.');
  let authorized = String(assignment.teacher) === String(teacherId);
  if (!authorized) {
    const classId = assignment.class || submission.class;
    authorized = Boolean(await Class.exists({ _id: classId, teacher: teacherId }));
  }
  if (!authorized) throw new TeacherAdaptivePracticeError(403, 'FORBIDDEN', 'You cannot view adaptive practice for this submission.');
  return { submission, assignment };
}

function emptyProgress(submissionId, notice) {
  return { state: 'not-started', sourceStatus: 'current', notice, submissionId: String(submissionId), sessionId: null,
    summary: { totalActivities: 0, improvedActivities: 0, progressPercentage: 0, totalAttempts: 0, lastPracticedAt: null }, skills: [] };
}

async function selectSession(submission, sessions) {
  let reassessed = false;
  let assessmentStale = false;
  try {
    // The owner's own source: the caller has already authorized this teacher, and a guest submission has no student account.
    const owner = submission.submissionMode === 'guest' ? accessContext.guestContext(submission) : submission.student;
    const current = await adaptivePractice.loadOwnedSource(submission._id, owner);
    const matching = sessions.find((session) => session.sourceFingerprint === current.sourceFingerprint);
    if (matching) return { session: matching, sourceStatus: 'current', reassessed, assessmentStale };
    reassessed = true;
  } catch (error) {
    assessmentStale = error?.code === 'STALE_EVALUATION';
    // Current assessment source may be incomplete; historical monitoring remains read-only and available.
  }
  return { session: sessions[0] || null, sourceStatus: sessions.length ? 'outdated' : 'current', reassessed, assessmentStale };
}

/** The one thing the teacher should know about this practice, or null. A name only: no error code reaches the page. */
function practiceNotice(state, { sourceStatus, reassessed, assessmentStale }) {
  if (assessmentStale) return 'assessment-stale';
  if (state === 'failed') return reassessed ? 'failed-reassessed' : 'failed';
  return sourceStatus === 'outdated' && state !== 'generating' ? 'earlier-version' : null;
}

async function getProgress(submissionId, teacherId) {
  const { submission } = await loadAuthorizedSubmission(submissionId, teacherId);
  const sessions = await AdaptivePracticeSession.find({ submissionId: submission._id, studentId: submission.student })
    .sort({ createdAt: -1, _id: -1 })
    .select('_id submissionId studentId assignmentId status sourceFingerprint sourceSnapshot targetSkills activities.activityId activities.skillId activities.category activities.questions.questionId createdAt updatedAt')
    .lean();
  const selected = await selectSession(submission, sessions);
  if (!selected.session) return emptyProgress(submission._id, practiceNotice('not-started', selected));
  const session = selected.session;
  const attempts = await AdaptivePracticeAttempt.find({ sessionId: session._id, studentId: session.studentId })
    .sort({ createdAt: 1, attemptNumber: 1 })
    .select('_id activityId attemptNumber status result.score result.passed createdAt updatedAt')
    .lean();
  const sourceSkills = new Map((session.sourceSnapshot?.skills || []).map((skill) => [skill.id, skill]));
  const skills = (session.activities || []).map((rawActivity) => {
    const activity = normalizePractice(rawActivity);
    const legacy = !(Array.isArray(rawActivity.questions) && rawActivity.questions.length);
    const keys = new Set(activity.questions.map((question) => questionAttemptKey(activity.activityId, question.questionId, legacy)));
    const matching = attempts.filter((attempt) => keys.has(attempt.activityId));
    const ready = matching.filter((attempt) => attempt.status === 'ready' && Number.isFinite(Number(attempt.result?.score)));
    const latest = ready.at(-1) || null;
    const questionScores = activity.questions.map((question) => {
      const key = questionAttemptKey(activity.activityId, question.questionId, legacy);
      const questionAttempts = ready.filter((attempt) => attempt.activityId === key);
      return questionAttempts.length ? Math.max(...questionAttempts.map((attempt) => Number(attempt.result.score))) : null;
    });
    const bestScore = questionScores.some((score) => score !== null)
      ? Math.round(questionScores.reduce((sum, score) => sum + (score || 0), 0) / questionScores.length) : null;
    const source = sourceSkills.get(activity.skillId);
    return { skillId: activity.skillId, label: activity.category, originalEarnedPoints: source?.earnedPoints ?? null,
      originalMaximumPoints: source?.maximumPoints ?? null, originalPercentage: source?.percentage ?? null,
      activityId: activity.activityId, attemptCount: matching.length, latestScore: latest ? Number(latest.result.score) : null,
      bestScore, improved: questionScores.length > 0 && questionScores.every((score) => score !== null && score >= ADAPTIVE_PRACTICE_PASS_THRESHOLD),
      lastAttemptAt: matching.length ? (matching.at(-1).createdAt || matching.at(-1).updatedAt) : null };
  });
  const improvedActivities = skills.filter((skill) => skill.improved).length;
  const totalActivities = skills.length;
  const lastAttempt = attempts.at(-1);
  const abandoned = adaptivePractice.generationAbandoned(session);
  let state = session.status === 'failed' || abandoned ? 'failed' : session.status === 'generating' ? 'generating' : totalActivities > 0 && improvedActivities === totalActivities ? 'completed' : 'in-progress';
  return { state, sourceStatus: selected.sourceStatus, notice: practiceNotice(state, selected), submissionId: String(submission._id), sessionId: String(session._id),
    summary: { totalActivities, improvedActivities, progressPercentage: totalActivities ? Math.round(improvedActivities / totalActivities * 100) : 0,
      totalAttempts: attempts.length, lastPracticedAt: lastAttempt ? (lastAttempt.createdAt || lastAttempt.updatedAt) : null }, skills };
}

async function getAttempts(sessionId, activityId, teacherId, pageValue, limitValue) {
  validId(sessionId, 'INVALID_SESSION_ID');
  const session = await AdaptivePracticeSession.findById(sessionId).select('_id submissionId studentId activities.activityId').lean();
  if (!session) throw new TeacherAdaptivePracticeError(404, 'SESSION_NOT_FOUND', 'Practice session not found.');
  await loadAuthorizedSubmission(session.submissionId, teacherId);
  if (!(session.activities || []).some((activity) => activity.activityId === activityId)) throw new TeacherAdaptivePracticeError(404, 'ACTIVITY_NOT_FOUND', 'Practice activity not found.');
  const page = Math.max(1, Number(pageValue) || 1);
  const limit = Math.min(25, Math.max(1, Number(limitValue) || 10));
  const filter = { sessionId: session._id, studentId: session.studentId,
    $or: [{ activityId }, { practiceId: activityId }] };
  const [total, attempts] = await Promise.all([
    AdaptivePracticeAttempt.countDocuments(filter),
    AdaptivePracticeAttempt.find(filter).sort({ createdAt: -1, attemptNumber: -1 }).skip((page - 1) * limit).limit(limit)
      .select('_id questionId attemptNumber status response result.score result.passed result.summary result.strength result.nextImprovement result.checklist result.suggestedRevision createdAt').lean()
  ]);
  return { sessionId: String(session._id), activityId, attempts: attempts.map((attempt) => ({ id: String(attempt._id), questionId: attempt.questionId || null, attemptNumber: attempt.attemptNumber,
    status: attempt.status, response: attempt.response, practiceScore: attempt.status === 'ready' ? attempt.result?.score ?? null : null,
    improved: attempt.status === 'ready' && Number(attempt.result?.score) >= ADAPTIVE_PRACTICE_PASS_THRESHOLD,
    summary: attempt.status === 'ready' ? attempt.result?.summary || '' : '', strength: attempt.status === 'ready' ? attempt.result?.strength || '' : '',
    nextImprovement: attempt.status === 'ready' ? attempt.result?.nextImprovement || '' : '', checklist: attempt.status === 'ready' ? attempt.result?.checklist || [] : [],
    suggestedRevision: attempt.status === 'ready' ? attempt.result?.suggestedRevision || '' : '', attemptedAt: attempt.createdAt })),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit), hasMore: page * limit < total } };
}

module.exports = { TeacherAdaptivePracticeError, loadAuthorizedSubmission, selectSession, getProgress, getAttempts };
