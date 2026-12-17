'use strict';
// Re-evaluate after an assignment's AI grading settings change (essays): GET /api/assignments/:id/evaluations/settings-summary and
// POST /api/assignments/:id/evaluations/settings-reevaluate. The count is computed at read time from the settings each stored result records;
// nothing is written to a student's result on save, on reading the count or on "Not now". The AI step (canonicalCorrectionsPipeline
// .generateAndPersist) is replaced here so each run can be held and released; tests/settingsReevaluationRun.test.js runs the real one.
// Made-up users and text only.
process.env.JWT_SECRET = 'settings-reevaluation-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.UPLOAD_BASE_PATH = `uploads/settings-reevaluation-${process.pid}`;
for (const name of ['AUTH_READ_RATE_LIMIT_MAX', 'AUTH_WRITE_RATE_LIMIT_MAX', 'BASELINE_RATE_LIMIT_MAX', 'COARSE_IP_RATE_LIMIT_MAX', 'SENSITIVE_RATE_LIMIT_MAX',
  'AI_GENERATION_RATE_LIMIT_MAX', 'AI_USER_RATE_LIMIT_MAX', 'SETTINGS_REEVALUATION_RATE_LIMIT_MAX']) process.env[name] = '1000000';

const held = [];
jest.mock('../src/services/canonicalCorrectionsPipeline.service', () => {
  const actual = jest.requireActual('../src/services/canonicalCorrectionsPipeline.service');
  return { ...actual, generateAndPersist: jest.fn((submission) => new Promise((resolve) => { held.push({ id: String(submission._id), resolve }); })) };
});

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const app = require('../src/app');
const Submission = require('../src/models/Submission');
const Feedback = require('../src/models/SubmissionFeedback');
const Assignment = require('../src/models/assignment.model');
const User = require('../src/models/user.model');
const Plan = require('../src/models/Plan');
const CreditTransaction = require('../src/models/CreditTransaction');
const InstitutionMember = require('../src/models/InstitutionMember');
const pipeline = require('../src/services/canonicalCorrectionsPipeline.service');
const reevaluation = require('../src/services/reevaluation.service');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { signTestJwt } = require('./helpers/auth');
const { seedAnnotationFixture } = require('./helpers/annotationFixture');
const h = require('./helpers/speakingAssessmentFixtures');

jest.setTimeout(180000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
const DEFAULTS = { strictness: 'balanced', checks: { grammarSpelling: true, coherenceLogic: true, factChecking: false } };
const STRICT = { strictness: 'strict', checks: { grammarSpelling: true, coherenceLogic: true, factChecking: false } };
const NO_GRAMMAR = { strictness: 'balanced', checks: { grammarSpelling: false, coherenceLogic: true, factChecking: false } };
let fx, teacherJwt, otherJwt, studentJwt;

beforeAll(connectInMemoryMongo);
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans();
  held.length = 0; pipeline.generateAndPersist.mockClear();
  fx = await seedAnnotationFixture({ uploadRoot });
  // The fixture stores a hand-overridden result; these tests start from ordinary AI results graded with the default settings.
  await Feedback.updateMany({}, { $set: { overriddenByTeacher: false } });
  await h.personalCredits(fx.teacher, 10);   // before the plan: it saves the teacher document it is given
  const pro = await Plan.create({ name: 'Pro', slug: 'pro_monthly', price: 20, isActive: true, limits: { classes: 100, assignments: 1000, students: 1000, submissions: 10000 } });
  await User.updateOne({ _id: fx.teacher._id }, { $set: { plan: pro._id } });
  teacherJwt = signTestJwt({ id: fx.teacher._id, firebaseUid: 'fixture-teacher', role: 'teacher' });
  otherJwt = signTestJwt({ id: fx.otherTeacher._id, firebaseUid: 'fixture-other', role: 'teacher' });
  studentJwt = signTestJwt({ id: fx.student._id, firebaseUid: 'fixture-student', role: 'student' });
});

const auth = jwt => ({ Authorization: `Bearer ${jwt}` });
const summary = (jwt = teacherJwt, id = fx.IDS.assignment) => request(app).get(`/api/assignments/${id}/evaluations/settings-summary`).set(auth(jwt));
const start = (body, jwt = teacherJwt) => request(app).post(`/api/assignments/${fx.IDS.assignment}/evaluations/settings-reevaluate`).set(auth(jwt)).send(body);
const setSettings = settings => Assignment.updateOne({ _id: fx.IDS.assignment }, { $set: { aiGrading: settings } });
const ids = () => [String(fx.IDS.registered), String(fx.IDS.guest)].sort();
// Every stored field of both essays and their results: proves that nothing was written.
async function studentData() {
  const subs = await Submission.find({}).select('+teacherAnnotations').sort({ _id: 1 }).lean();
  const feedback = await Feedback.find({}).select('+teacherEvaluation').sort({ _id: 1 }).lean();
  return JSON.stringify({ subs, feedback });
}
const flush = () => new Promise(resolve => setImmediate(resolve));
async function until(check, tries = 200) {
  for (let i = 0; i < tries; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 10)); }
  throw new Error('condition not reached');
}

describe('the count of submissions graded with other settings', () => {
  test('saving a change through the real edit route writes nothing to the results; the count names both essays and the credits', async () => {
    const before = await studentData();
    const saved = await request(app).patch(`/api/assignments/${fx.IDS.assignment}`).set(auth(teacherJwt)).send({ aiGrading: STRICT });
    expect(saved.status).toBe(200);
    const res = await summary();
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ assignmentId: String(fx.IDS.assignment), kind: 'essay', outdatedCount: 2, eligibleCount: 2, reviewedCount: 0,
      overriddenCount: 0, notReadyCount: 0, creditsNeeded: 2, creditsNeededWithReviewed: 2, availableCredits: 10 });
    expect([...res.body.data.outdatedSubmissionIds].sort()).toEqual(ids());
    expect(typeof res.body.data.settingsVersion).toBe('string');
    expect(await studentData()).toBe(before);
  });

  test('settings A -> B -> A: the count goes back to 0, and the stored results never changed (the policy revert incident)', async () => {
    const before = await studentData();
    await setSettings(NO_GRAMMAR);
    expect((await summary()).body.data.outdatedCount).toBe(2);
    await setSettings(DEFAULTS);
    const back = (await summary()).body.data;
    expect(back).toMatchObject({ outdatedCount: 0, eligibleCount: 0, creditsNeeded: 0 });
    expect(back.outdatedSubmissionIds).toEqual([]);
    expect(await studentData()).toBe(before);
  });

  test('a harmless change (title, deadline, hide suggestions) counts nothing', async () => {
    await request(app).patch(`/api/assignments/${fx.IDS.assignment}`).set(auth(teacherJwt))
      .send({ title: 'Renamed essay', hideSuggestionsFromStudents: true, deadline: new Date(Date.now() + 5 * 86400000).toISOString() }).expect(200);
    expect((await summary()).body.data.outdatedCount).toBe(0);
  });

  test('an essay result with no stored settings hash is unknown and not counted', async () => {
    await Submission.updateOne({ _id: fx.IDS.guest }, { $unset: { evaluationPolicyHash: 1 } });
    await Feedback.updateOne({ submissionId: fx.IDS.guest }, { $unset: { evaluationPolicyHash: 1 } });
    await setSettings(STRICT);
    const data = (await summary()).body.data;
    expect(data.outdatedCount).toBe(1);
    expect(data.outdatedSubmissionIds).toEqual([String(fx.IDS.registered)]);
  });

  test('a result without a score is not counted (there is nothing to re-evaluate)', async () => {
    await Feedback.updateOne({ submissionId: fx.IDS.guest }, { $set: { overallScore: null } });
    await setSettings(STRICT);
    const data = (await summary()).body.data;
    expect(data).toMatchObject({ outdatedCount: 1, eligibleCount: 1 });
    expect(data.outdatedSubmissionIds).toEqual([String(fx.IDS.registered)]);
  });

  test('an essay that is not ready to be evaluated again (its marks need a coordinate review) is counted as not ready, never run', async () => {
    await Submission.updateOne({ _id: fx.IDS.guest }, { $set: { ocrCoordinateSpaceReviewRequired: true } });
    await setSettings(STRICT);
    const data = (await summary()).body.data;
    expect(data).toMatchObject({ outdatedCount: 2, eligibleCount: 1, notReadyCount: 1, creditsNeeded: 1 });
    expect(data.outdatedSubmissionIds).toEqual([String(fx.IDS.registered)]);
  });

  test('a hand-overridden score is always skipped and counted; reviewed and teacher criterion edits are skipped by default', async () => {
    await Feedback.updateOne({ submissionId: fx.IDS.registered }, { $set: { overriddenByTeacher: true } });
    await Feedback.updateOne({ submissionId: fx.IDS.guest }, { $set: { teacherReviewedAt: new Date() } });
    await setSettings(STRICT);
    let data = (await summary()).body.data;
    expect(data).toMatchObject({ outdatedCount: 2, eligibleCount: 0, reviewedCount: 1, overriddenCount: 1, creditsNeeded: 0, creditsNeededWithReviewed: 1 });
    expect(data.outdatedSubmissionIds).toEqual([String(fx.IDS.guest)]);
    await Feedback.updateOne({ submissionId: fx.IDS.guest }, { $unset: { teacherReviewedAt: 1 },
      $set: { teacherEvaluation: { version: 1, revision: 1, draftNumber: 1, criteria: { GRAMMAR: { score: 20 } } } } });
    data = (await summary()).body.data;
    expect(data).toMatchObject({ reviewedCount: 1, eligibleCount: 0 });
  });

  test('results still being marked or failed are not counted (they pick up the new settings on their own)', async () => {
    await Submission.updateOne({ _id: fx.IDS.guest }, { $set: { evaluationStatus: 'processing' } });
    await Submission.updateOne({ _id: fx.IDS.registered }, { $set: { evaluationStatus: 'failed' } });
    await setSettings(STRICT);
    expect((await summary()).body.data.outdatedCount).toBe(0);
  });

  test('another teacher gets 404; a student cannot read it; a flashcard assignment is 404', async () => {
    await setSettings(STRICT);
    expect((await summary(otherJwt)).status).toBe(404);
    expect([403, 404]).toContain((await summary(studentJwt)).status);
    expect((await start({ requestId: 'a'.repeat(32), settingsVersion: 'x' }, otherJwt)).status).toBe(404);
    await Assignment.updateOne({ _id: fx.IDS.assignment }, { $set: { resourceType: 'flashcard' } });
    expect((await summary()).status).toBe(404);
  });

  test('a school teacher: the available credits are the lower of the school balance and their monthly limit', async () => {
    const institution = await h.institutionCredits({ teacher: { user: fx.teacher }, klass: { _id: fx.IDS.class } }, 10);
    await InstitutionMember.updateOne({ institutionId: institution._id, userId: fx.teacher._id }, { $set: { monthlyCreditLimit: 1 } });
    await setSettings(STRICT);
    expect((await summary()).body.data.availableCredits).toBe(1);
  });
});

describe('starting the re-evaluation', () => {
  async function ready() {
    await setSettings(STRICT);
    return (await summary()).body.data;
  }

  test('too few credits: the whole run is refused with "You need N credits and have B.", and nothing is written or started', async () => {
    const data = await ready();
    await h.personalCredits(fx.teacher, 1);
    const before = await studentData();
    const res = await start({ requestId: 'b'.repeat(32), settingsVersion: data.settingsVersion });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'INSUFFICIENT_ASSESSMENT_CREDITS', message: 'You need 2 credits and have 1.' });
    await flush();
    expect(pipeline.generateAndPersist).not.toHaveBeenCalled();
    expect(await studentData()).toBe(before);
  });

  test('exactly enough credits: the run starts', async () => {
    const data = await ready();
    await h.personalCredits(fx.teacher, 2);
    const res = await start({ requestId: 'x'.repeat(32), settingsVersion: data.settingsVersion });
    expect(res.status).toBe(202);
    expect(res.body.data.queuedCount).toBe(2);
    await until(() => held.length === 2);
    held.forEach(item => item.resolve());
  });

  test('a school teacher over their monthly limit is refused the same way', async () => {
    const data = await ready();
    const institution = await h.institutionCredits({ teacher: { user: fx.teacher }, klass: { _id: fx.IDS.class } }, 10);
    await InstitutionMember.updateOne({ institutionId: institution._id, userId: fx.teacher._id }, { $set: { monthlyCreditLimit: 1 } });
    const res = await start({ requestId: 'c'.repeat(32), settingsVersion: data.settingsVersion });
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('You need 2 credits and have 1.');
    await flush();
    expect(pipeline.generateAndPersist).not.toHaveBeenCalled();
  });

  test('settings changed again since the dialog opened: refused, nothing started', async () => {
    const data = await ready();
    await setSettings(NO_GRAMMAR);
    const res = await start({ requestId: 'd'.repeat(32), settingsVersion: data.settingsVersion });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SETTINGS_CHANGED');
    await flush();
    expect(pipeline.generateAndPersist).not.toHaveBeenCalled();
  });

  test('a bad request id or settings version is a 400', async () => {
    await ready();
    expect((await start({ requestId: 'no spaces allowed', settingsVersion: 'x' })).status).toBe(400);
    expect((await start({ requestId: 'e'.repeat(32) })).status).toBe(400);
    expect((await start({ requestId: 'e'.repeat(32), settingsVersion: 'x', includeReviewed: 'yes' })).status).toBe(400);
    // A string is not a choice: "true" sent as text would otherwise be read as not ticked.
    expect((await start({ requestId: 'e'.repeat(32), settingsVersion: 'x', includeReviewed: 'true' })).status).toBe(400);
  });

  test('runs a full re-analysis of each essay with the same lock as the single-essay path, and charges nothing up front', async () => {
    const data = await ready();
    const transactionsBefore = await CreditTransaction.countDocuments();
    const res = await start({ requestId: 'f'.repeat(32), settingsVersion: data.settingsVersion });
    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({ queuedCount: 2, skippedReviewedCount: 0, skippedOverrideCount: 0, skippedNotReadyCount: 0, replay: false });
    await until(() => held.length === 2);
    const [call] = pipeline.generateAndPersist.mock.calls;
    expect(call[1]).toEqual({ force: true, assignment: reevaluation.correctionAssignment(await Assignment.findById(fx.IDS.assignment).lean()) });
    const claimed = await Submission.findById(fx.IDS.registered).lean();
    // The fields reevaluation.startFullReanalysis sets when it takes the lock.
    expect(claimed).toMatchObject({ correctionStatus: 'processing', correctionError: null, semanticStatus: 'pending', semanticAttempt: 0,
      semanticNextRetryAt: null, semanticErrorCode: null, evaluationStatus: 'stale', evaluationErrorCode: null, evaluationError: null, evaluationSourceHash: null });
    expect(await CreditTransaction.countDocuments()).toBe(transactionsBefore);
    held.forEach(item => item.resolve());
  });

  test('the claim is exactly the one reevaluation.startFullReanalysis takes', async () => {
    await ready();
    const a = await Submission.findById(fx.IDS.registered);
    expect(await reevaluation.startFullReanalysis(a, await Assignment.findById(fx.IDS.assignment).lean())).toBe(true);
    const viaSingle = await Submission.findById(fx.IDS.registered).lean();
    await until(() => held.length === 1);
    held.splice(0).forEach(item => item.resolve());
    const data = (await summary()).body.data;
    expect(data.outdatedCount).toBe(1);   // the registered essay is now being re-analysed, not graded with old settings
    await start({ requestId: 'g'.repeat(32), settingsVersion: data.settingsVersion }).expect(202);
    await until(() => held.length === 1);
    const viaBulk = await Submission.findById(fx.IDS.guest).lean();
    const keys = ['correctionStatus', 'correctionError', 'semanticStatus', 'semanticAttempt', 'semanticNextRetryAt', 'semanticErrorCode', 'evaluationStatus',
      'evaluationErrorCode', 'evaluationError', 'evaluationSourceHash'];
    expect(Object.fromEntries(keys.map(k => [k, viaBulk[k]]))).toEqual(Object.fromEntries(keys.map(k => [k, viaSingle[k]])));
    held.forEach(item => item.resolve());
  });

  test('runs 3 at a time, as the existing bulk path: the 4th starts only when one finishes', async () => {
    // Two more made-up essays: copies of the registered one for other students.
    const base = await Submission.findById(fx.IDS.registered).lean();
    const baseFeedback = await Feedback.findOne({ submissionId: fx.IDS.registered }).lean();
    for (let i = 0; i < 2; i++) {
      const student = await User.create({ firebaseUid: `extra-${i}`, email: `extra-${i}@example.com`, role: 'student' });
      const { _id, ...rest } = base;
      const copy = await Submission.create({ ...rest, student: student._id, qrToken: undefined });
      const { _id: fid, ...fb } = baseFeedback;
      await Feedback.create({ ...fb, submissionId: copy._id, studentId: student._id });
    }
    const data = await ready();
    expect(data.eligibleCount).toBe(4);
    await start({ requestId: 'h'.repeat(32), settingsVersion: data.settingsVersion }).expect(202);
    await until(() => held.length === 3);
    await new Promise(r => setTimeout(r, 100));
    expect(held.length).toBe(3);
    held[0].resolve();
    await until(() => held.length === 4);
    held.forEach(item => item.resolve());
  });

  test('reviewed essays are skipped unless the teacher includes them', async () => {
    await Feedback.updateOne({ submissionId: fx.IDS.guest }, { $set: { teacherReviewedAt: new Date() } });
    const data = await ready();
    const res = await start({ requestId: 'i'.repeat(32), settingsVersion: data.settingsVersion });
    expect(res.body.data).toMatchObject({ queuedCount: 1, skippedReviewedCount: 1 });
    await until(() => held.length === 1);
    expect(held[0].id).toBe(String(fx.IDS.registered));
    held.splice(0).forEach(item => item.resolve());
    const again = (await summary()).body.data;
    const included = await start({ requestId: 'j'.repeat(32), settingsVersion: again.settingsVersion, includeReviewed: true });
    expect(included.body.data).toMatchObject({ queuedCount: 1, skippedReviewedCount: 0 });
    await until(() => held.length === 1);
    expect(held[0].id).toBe(String(fx.IDS.guest));
    held.forEach(item => item.resolve());
  });

  test('a hand-overridden score is never re-evaluated, even with reviewed included', async () => {
    await Feedback.updateOne({ submissionId: fx.IDS.guest }, { $set: { overriddenByTeacher: true } });
    const data = await ready();
    const res = await start({ requestId: 'k'.repeat(32), settingsVersion: data.settingsVersion, includeReviewed: true });
    expect(res.body.data).toMatchObject({ queuedCount: 1, skippedOverrideCount: 1 });
    await until(() => held.length === 1);
    await new Promise(r => setTimeout(r, 50));
    expect(held.map(item => item.id)).toEqual([String(fx.IDS.registered)]);
    held.forEach(item => item.resolve());
  });

  test('an essay another run is already working on (correction processing) is not claimed again', async () => {
    await setSettings(STRICT);
    const version = (await summary()).body.data.settingsVersion;
    await Submission.updateOne({ _id: fx.IDS.registered }, { $set: { correctionStatus: 'processing' } });
    const before = await Submission.findById(fx.IDS.registered).lean();
    expect((await start({ requestId: 'busyEssay0001', settingsVersion: version })).status).toBe(202);
    await until(() => pipeline.generateAndPersist.mock.calls.length >= 1);
    await flush(); await flush(); await new Promise(r => setTimeout(r, 200));
    expect(pipeline.generateAndPersist.mock.calls.map(([s]) => String(s._id))).toEqual([String(fx.IDS.guest)]);
    expect(await Submission.findById(fx.IDS.registered).lean()).toEqual(before);
  });

  test('one request sent twice does nothing more; a second request while the first runs starts nothing new', async () => {
    const data = await ready();
    const first = await start({ requestId: 'l'.repeat(32), settingsVersion: data.settingsVersion });
    const replay = await start({ requestId: 'l'.repeat(32), settingsVersion: data.settingsVersion });
    expect(replay.status).toBe(202);
    expect(replay.body.data).toMatchObject({ queuedCount: first.body.data.queuedCount, replay: true });
    const other = await start({ requestId: 'm'.repeat(32), settingsVersion: data.settingsVersion });
    expect(other.status).toBe(202);
    await until(() => held.length === 2);
    await new Promise(r => setTimeout(r, 100));
    expect(pipeline.generateAndPersist).toHaveBeenCalledTimes(2);
    held.forEach(item => item.resolve());
  });

  test('an essay whose settings were changed back before its turn is not re-analysed', async () => {
    const base = await Submission.findById(fx.IDS.registered).lean();
    const baseFeedback = await Feedback.findOne({ submissionId: fx.IDS.registered }).lean();
    for (let i = 0; i < 2; i++) {
      const student = await User.create({ firebaseUid: `late-${i}`, email: `late-${i}@example.com`, role: 'student' });
      const { _id, ...rest } = base;
      const copy = await Submission.create({ ...rest, student: student._id, qrToken: undefined });
      const { _id: fid, ...fb } = baseFeedback;
      await Feedback.create({ ...fb, submissionId: copy._id, studentId: student._id });
    }
    const data = await ready();
    await start({ requestId: 'n'.repeat(32), settingsVersion: data.settingsVersion }).expect(202);
    await until(() => held.length === 3);
    await setSettings(DEFAULTS);   // back to the settings the 4th essay was graded with
    held.forEach(item => item.resolve());
    await new Promise(r => setTimeout(r, 150));
    expect(pipeline.generateAndPersist).toHaveBeenCalledTimes(3);
  });

  test('"Not now" is the absence of a call: reading the count any number of times writes nothing', async () => {
    await setSettings(STRICT);
    const before = await studentData();
    for (let i = 0; i < 3; i++) await summary().expect(200);
    expect(await studentData()).toBe(before);
    expect(pipeline.generateAndPersist).not.toHaveBeenCalled();
  });
});
