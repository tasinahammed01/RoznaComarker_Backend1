'use strict';
// Criterion scores on the teacher's rubric scale through the real routes: student, guest and teacher result, a teacher save, hidden marks,
// the draft comparison, and a rubric edited after marking. Nothing stored may change. In-memory MongoDB and made-up data.
process.env.JWT_SECRET = 'rubric-points-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.UPLOAD_BASE_PATH = `uploads/rubric-points-${process.pid}`;
process.env.SENSITIVE_RATE_LIMIT_MAX = '1000';
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const app = require('../src/app');
const Assignment = require('../src/models/assignment.model');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const SubmissionRevision = require('../src/models/SubmissionRevision');
const Submission = require('../src/models/Submission');
const { normalizeAssignmentRubric, hashNormalizedRubric, calculateCustomRubricScore } = require('../src/services/assignmentRubric.service');
const { connectInMemoryMongo, disconnectInMemoryMongo } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { signTestJwt } = require('./helpers/auth');
const { seedAnnotationFixture } = require('./helpers/annotationFixture');

jest.setTimeout(120000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
const rubric = (points = [5, 4, 3]) => ({ totalPoints: 100, criteria: [['Ideas', 70], ['Language', 30]].map(([name, weight], i) => ({ id: `row-${i}`, name, weight,
  levels: ['Excellent', 'Good', 'Fair'].map((title, l) => ({ title, score: points[l], description: `${title} work.` })) })) });
function result(levels) {
  const normalized = normalizeAssignmentRubric({ title: 'Weekend essay', rubrics: rubric() });
  const customRubricScores = calculateCustomRubricScore(normalized.rubric, normalized.rubric.criteria.map((c, i) => ({ criterionId: c.id,
    percentage: c.levels[levels[i]].percentage, levelTitle: c.levels[levels[i]].title, comment: `Comment ${i}`, evidence: [] })));
  return { customRubricScores, overallScore: customRubricScores.overallScore, sourceRubric: normalized.rubric,
    evaluationRubricSourceHash: hashNormalizedRubric(normalized), scoringAudit: { overallMethod: 'custom_rubric_weighted_total' }, evaluationStatus: 'completed' };
}

let f, student, teacher;
beforeAll(async () => {
  await connectInMemoryMongo(); await seedTestPlans();
  f = await seedAnnotationFixture({ uploadRoot });
  student = signTestJwt({ id: f.student._id, role: 'student', firebaseUid: f.student.firebaseUid });
  teacher = signTestJwt({ id: f.teacher._id, role: 'teacher', firebaseUid: f.teacher.firebaseUid });
});
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await Assignment.updateOne({ _id: f.IDS.assignment }, { $set: { rubrics: rubric(), showMarksToStudent: true } });
  await SubmissionFeedback.updateMany({ submissionId: { $in: [f.IDS.registered, f.IDS.guest] } }, { $set: result([1, 2]) });
});

const as = (call, token) => call.set('Authorization', `Bearer ${token}`);
const url = () => `/api/feedback/${f.IDS.registered}`;
const views = {
  student: () => as(request(app).get(url()), student),
  teacher: () => as(request(app).get(url()), teacher),
  guest: () => request(app).get(`/api/guest/submissions/${f.IDS.guest}/feedback`).set('X-Guest-Token', f.guestToken)
};
const shown = body => body.data.customRubricScores.criteria.map(c => (c.rubricMaxScore === undefined ? null : `${c.rubricScore}/${c.rubricMaxScore}`));
const stored = () => SubmissionFeedback.find({}).sort({ _id: 1 }).lean();

test.each(Object.keys(views))('%s: 4/5 and 3/5, the overall score as stored, and nothing written', async who => {
  const before = await stored();
  const res = await views[who]();
  expect(res.status).toBe(200);
  expect(shown(res.body)).toEqual(['4/5', '3/5']);
  expect(res.body.data.overallScore).toBe(result([1, 2]).overallScore);
  expect(res.body.data.customRubricScores.criteria.map(c => c.weightedPoints)).toEqual([56, 18]);
  expect(await stored()).toEqual(before);
});

test.each(Object.keys(views))('%s: a rubric edited after marking keeps the earlier display', async who => {
  await Assignment.updateOne({ _id: f.IDS.assignment }, { $set: { rubrics: rubric([5, 3, 1]) } });
  const res = await views[who]();
  expect(shown(res.body)).toEqual([null, null]);
  expect(res.body.data.customRubricScores.criteria.map(c => c.weightedPoints)).toEqual([56, 18]);
});

test('marks hidden: the student and the guest get no criterion score or maximum; the teacher still does', async () => {
  await Assignment.updateOne({ _id: f.IDS.assignment }, { $set: { showMarksToStudent: false } });
  for (const who of ['student', 'guest']) {
    const res = await views[who]();
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/"(rubricScore|rubricMaxScore|weightedPoints|overallScore)"/);
  }
  expect(shown((await views.teacher()).body)).toEqual(['4/5', '3/5']);
});

test('a teacher save answers with the same scale, and stores no new field on the older result', async () => {
  const res = await as(request(app).put(url()), teacher).send({ overallScore: 88, aiFeedback: { perCategory: [], overallComments: '' },
    rubricScores: Object.fromEntries(['CONTENT', 'ORGANIZATION', 'GRAMMAR', 'VOCABULARY', 'MECHANICS', 'PRESENTATION'].map(key => [key, { score: 3, maxScore: 5, comment: '' }])) });
  expect([res.status, res.body.message]).toEqual([200, res.body.message]);
  expect(shown(res.body)).toEqual(['4/5', '3/5']);
  expect(res.body.data).toMatchObject({ overallScore: 88, overriddenByTeacher: true });
  const doc = await SubmissionFeedback.findOne({ submissionId: f.IDS.registered }).lean();
  expect(JSON.stringify(doc)).not.toMatch(/rubricMaxScore/);
  expect(doc.customRubricScores.criteria.map(c => c.weightedPoints)).toEqual([56, 18]);
});

test('the draft comparison: both drafts on the teacher\'s scale, or neither after a rubric edit', async () => {
  const submission = await Submission.findByIdAndUpdate(f.IDS.registered, { $set: { draftNumber: 2, evaluationStatus: 'completed', assessmentStatus: 'complete' } }, { new: true }).lean();
  await SubmissionRevision.create({ sourceSubmissionId: submission._id, student: submission.student, assignment: submission.assignment, class: submission.class, draftNumber: 1,
    submittedAt: new Date(Date.now() - 86400000), evaluationStatus: 'completed', assessmentStatus: 'complete', assessmentCompletedAt: new Date(Date.now() - 80000000), writingCorrections: [], feedbackSnapshot: result([2, 2]) });
  const read = async () => {
    const res = await as(request(app).get(`/api/submissions/${f.IDS.registered}/draft-comparison`), student);
    expect(res.status).toBe(200);
    return res.body.data.rubricCategories.map(r => [r.name, r.previousScore, r.currentScore, r.delta, r.maxScore]);
  };
  expect(await read()).toEqual([['Ideas', 3, 4, 1, 5], ['Language', 3, 3, 0, 5]]);
  await Assignment.updateOne({ _id: f.IDS.assignment }, { $set: { rubrics: rubric([5, 3, 1]) } });
  expect(await read()).toEqual([['Ideas', 42, 56, 14, 70], ['Language', 18, 18, 0, 30]]);
});
