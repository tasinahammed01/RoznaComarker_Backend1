'use strict';
// Starting the isolated Mongo process can exceed Jest's 5s default on Windows CI.
jest.setTimeout(60000);
// The policy revert incident (results hidden after A -> B -> A settings saves) cannot happen any more: AI grading settings are per assignment and a
// change is used by new grading (older results change only on a re-evaluation the teacher chooses). Changing an assignment's settings, or changing them back, never marks a stored result out of date, never hides
// its score, never re-assesses and never charges.
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Submission = require('../src/models/Submission');
const Feedback = require('../src/models/SubmissionFeedback');
const { evaluationPolicyHash } = require('../src/services/teacherEvaluationPolicy.service');
const { buildCanonicalResultState } = require('../src/services/canonicalResultState.service');
const { currentEvaluationSettings } = require('../src/services/evaluationSettingsContext.service');
const { CANONICAL_TRANSCRIPT_LAYOUT_VERSION } = require('../src/utils/ocrTranscriptNormalizer');
const { ASSESSMENT_VERSION, EVALUATION_VERSION } = require('../src/services/rubricLanguageScoring.service');
const policyA = { strictness: 'balanced', checks: { grammarSpelling: true, coherenceLogic: true, factChecking: false } };
const policyB = { strictness: 'strict', checks: { grammarSpelling: false, coherenceLogic: true, factChecking: false } };
async function seed() {
  const teacher = await User.create({ firebaseUid: 'policy-incident', email: 'teacher@example.test', role: 'teacher' });
  const cls = await Class.create({ teacher: teacher._id, name: 'Fixture class', joinCode: 'POLICYTEST' });
  const assignment = await Assignment.create({ teacher: teacher._id, class: cls._id, title: 'Fixture assignment', aiGrading: policyA });
  const submission = await Submission.create({ student: new (require('mongoose').Types.ObjectId)(), class: cls._id, assignment: assignment._id,
    submittedAt: new Date(), status: 'submitted', ocrStatus: 'completed', correctionStatus: 'completed', semanticStatus: 'completed',
    assessmentStatus: 'complete', evaluationStatus: 'completed', correctionSourceHash: 'fixture-source',
    correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION, evaluationVersion: EVALUATION_VERSION,
    evaluationPolicyHash: evaluationPolicyHash(policyA), evaluationSourceHash: 'fixture-source' });
  await Feedback.create({ submissionId: submission._id, studentId: submission.student, classId: cls._id, teacherId: teacher._id,
    evaluationStatus: 'completed', evaluationSourceHash: 'fixture-source', evaluationPolicyHash: evaluationPolicyHash(policyA),
    assessmentVersion: ASSESSMENT_VERSION, evaluationVersion: EVALUATION_VERSION, overallScore: 82,
    detailedFeedbackSourceHash: 'fixture-source', detailedFeedback: { status: 'completed', strengths: [], areasForImprovement: [], actionSteps: [] } });
  return { assignment, submission };
}
async function readState(submissionId, assignmentId) {
  const submission = await Submission.findById(submissionId).lean();
  const feedback = await Feedback.findOne({ submissionId }).lean();
  const currentSettings = await currentEvaluationSettings(await Assignment.findById(assignmentId).lean());
  return { submission, feedback, state: buildCanonicalResultState({ submission, feedback, currentSettings }) };
}
beforeAll(connectInMemoryMongo); afterAll(disconnectInMemoryMongo); beforeEach(clearDatabase);
test('settings A -> B -> A on the assignment keep the existing result current, with its score, without re-assessment', async () => {
  const { assignment, submission } = await seed();
  for (const settings of [policyB, policyA]) {
    await Assignment.updateOne({ _id: assignment._id }, { $set: { aiGrading: settings } });
    const { submission: stored, feedback, state } = await readState(submission._id, assignment._id);
    expect(stored.evaluationStatus).toBe('completed');
    expect(feedback.evaluationStatus).toBe('completed');
    expect(state).toMatchObject({ evaluationCurrent: true, evaluationStatus: 'completed', evaluationStaleReason: null, score: 82 });
  }
  expect(await require('../src/models/CreditTransaction').countDocuments()).toBe(0);
});
// Results an earlier PROFILE save already marked stale (stored evaluationStatus 'stale', reason 'policy'): this change does not rewrite them. They stay
// hidden as before (no score) and stay in the assignment's "Re-evaluate" count, until the teacher re-evaluates or a separate, approved data fix runs.
test('a result already stored as stale by an earlier profile save is left exactly as it was', async () => {
  const { assignment, submission } = await seed();
  await Submission.updateOne({ _id: submission._id }, { $set: { evaluationStatus: 'stale', writingCorrections: [],
    correctionVersion: require('../src/services/correctionCanonical.service').VERSION,
    correctionStatistics: { content: 0, organization: 0, grammar: 0, vocabulary: 0, mechanics: 0, total: 0 } } });
  await Feedback.updateOne({ submissionId: submission._id }, { $set: { evaluationStatus: 'stale', evaluationStaleReason: 'policy', evaluationStatusBeforeStale: 'completed' } });
  const { submission: stored, feedback, state } = await readState(submission._id, assignment._id);
  expect(stored.evaluationStatus).toBe('stale');
  expect(feedback).toMatchObject({ evaluationStatus: 'stale', evaluationStaleReason: 'policy', overallScore: 82 });
  expect(state).toMatchObject({ evaluationCurrent: false, evaluationStatus: 'stale', evaluationStaleReason: 'policy', score: null });
  const summary = await require('../src/services/staleAssignmentEvaluation.service').summarize(await Assignment.findById(assignment._id).lean());
  expect(summary.eligibleCount).toBe(1);
});
