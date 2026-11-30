'use strict';
// "Re-evaluate" a speaking submission: POST /api/speaking/submissions/:id/reevaluate (owning teacher, header Idempotency-Key). The assessment
// runs again from the stored transcript (no speech-to-text call), costs 1 Assessment Credit from the wallet the class uses (the owning
// teacher's, or the institution's; the teacher pays for a guest), charged only when the new result is stored. While it runs the student
// and the guest see the "being re-marked" state with a message. A run that fails, is blocked or cannot be assessed puts the previous
// result back, uncharged. One click, one run, one charge. Synthetic text and a fake model only.
process.env.JWT_SECRET = 'speaking-reevaluate-secret';
process.env.NODE_ENV = 'test';
process.env.UPLOAD_BASE_PATH = `uploads/speaking-reevaluate-${process.pid}`;
for (const name of ['AUTH_READ_RATE_LIMIT_MAX', 'AUTH_WRITE_RATE_LIMIT_MAX', 'BASELINE_RATE_LIMIT_MAX', 'COARSE_IP_RATE_LIMIT_MAX', 'SENSITIVE_RATE_LIMIT_MAX',
  'AI_GENERATION_RATE_LIMIT_MAX']) process.env[name] = '1000000';
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const realNetwork = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); });
const originalFetch = globalThis.fetch;
beforeAll(() => { globalThis.fetch = jest.fn(async () => realNetwork()); });
afterAll(() => { globalThis.fetch = originalFetch; });
afterEach(() => expect(realNetwork).not.toHaveBeenCalled());

const request = require('supertest');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { seedSpeaking } = require('./helpers/speakingFixtures');
const h = require('./helpers/speakingAssessmentFixtures');
const { TEXTS } = require('./fixtures/audio/speakingBenchmark.cjs');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const AudioRecording = require('../src/models/AudioRecording');
const AudioUsageLedger = require('../src/models/AudioUsageLedger');
const CreditWallet = require('../src/models/CreditWallet');
const InstitutionCreditWallet = require('../src/models/InstitutionCreditWallet');
const assessment = require('../src/services/audio/speakingAssessment.service');
const { REMARKING_MESSAGE } = require('../src/services/audio/speakingReevaluation.service');

jest.setTimeout(120000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
const auth = token => ({ Authorization: `Bearer ${token}` });
let f;
beforeAll(connectInMemoryMongo);
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans(); await AudioRecording.createIndexes();
  process.env.AUDIO_STT_ENABLED = 'true';
  f = await seedSpeaking();
  await h.personalCredits(f.teacher.user, 5);
});
afterEach(() => { delete process.env.AUDIO_STT_ENABLED; });

const run = (recordingId, reply) => assessment.runSpeakingAssessment(recordingId, { env: h.TEST_ENV, fetchImpl: h.fakeOpenRouter(reply) });
async function assessed({ level = 'Developing' } = {}) {
  const made = await h.readyRecording(f, TEXTS.WEAK);
  await assessment.enqueueAssessment(made.recording._id);
  const outcome = await run(made.recording._id, h.output({ level }));
  expect(outcome.status).toBe('completed');
  return made;
}
const reevaluate = (id, key = `k-${Math.random()}`, token = f.teacher.token) => {
  const req = request(app).post(`/api/speaking/submissions/${id}/reevaluate`).set(auth(token));
  return key === null ? req.send({}) : req.set('Idempotency-Key', key).send({});
};
const studentResult = id => request(app).get(`/api/speaking/submissions/${id}/result`).set(auth(f.student.token));
const teacherResult = id => request(app).get(`/api/speaking/submissions/${id}/result`).set(auth(f.teacher.token));
const credits = async () => (await CreditWallet.findOne({ userId: f.teacher.user._id }).lean())?.purchasedCredits;
const state = async id => Submission.findById(id).select('evaluationStatus evaluationJobId +speakingReevaluation').lean();

describe('a completed result marked again', () => {
  test('queued from the stored transcript; the student sees the re-marking message; the new result replaces it; one credit', async () => {
    const { submission, recording } = await assessed({ level: 'Developing' });
    const before = await teacherResult(submission._id);
    expect(before.body.data).toMatchObject({ state: 'ready', canReevaluate: true });
    const previousJob = (await state(submission._id)).evaluationJobId;
    const ledgerBefore = await AudioUsageLedger.countDocuments();
    const creditsBefore = await credits();
    const res = await reevaluate(submission._id, 'once');
    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({ state: 'assessing', canReevaluate: false });
    expect((await AudioRecording.findById(recording._id).select('+assessmentQueue').lean()).assessmentQueue).toBe(true);
    expect(await credits()).toBe(creditsBefore);                                     // nothing charged yet
    const student = (await studentResult(submission._id)).body.data;
    expect(student).toMatchObject({ state: 'assessing', message: REMARKING_MESSAGE, result: null });
    expect(Object.keys(student).sort()).toEqual(['assessedText', 'corrections', 'fillers', 'fluency', 'marksVisible', 'message', 'reason', 'result', 'state', 'submissionId'].sort());
    expect((await run(recording._id, h.output({ level: 'Good' }))).status).toBe('completed');
    const after = (await teacherResult(submission._id)).body.data;
    expect(after).toMatchObject({ state: 'ready', canReevaluate: true, reevaluationOutcome: null });
    expect(after.result.overallScore).toBeGreaterThan(before.body.data.result.overallScore);
    expect((await studentResult(submission._id)).body.data.message).toBeNull();
    expect((await state(submission._id)).evaluationJobId).not.toBe(previousJob);
    expect(await credits()).toBe(creditsBefore - 1);                                 // charged once, on the new result
    expect(await AudioUsageLedger.countDocuments()).toBe(ledgerBefore);              // no speech-to-text minutes
  });
  test('the same request id again (a double click, before or after it finished) is the same re-evaluation: no second run, no second charge', async () => {
    const { submission, recording } = await assessed();
    expect((await reevaluate(submission._id, 'dup')).status).toBe(202);
    const again = await reevaluate(submission._id, 'dup');
    expect(again.status).toBe(202);
    expect(again.body.data.state).toBe('assessing');
    await run(recording._id, h.output({ level: 'Good' }));
    const creditsAfter = await credits();
    const replay = await reevaluate(submission._id, 'dup');
    expect(replay.status).toBe(202);
    expect(replay.body.data.state).toBe('ready');
    expect((await AudioRecording.findById(recording._id).select('+assessmentQueue').lean()).assessmentQueue).toBeUndefined();
    expect(await credits()).toBe(creditsAfter);
  });
  test('a second request with another id while one runs: 409 in progress, nothing queued twice', async () => {
    const { submission } = await assessed();
    expect((await reevaluate(submission._id, 'a')).status).toBe(202);
    const busy = await reevaluate(submission._id, 'b');
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('SPEAKING_REEVALUATION_IN_PROGRESS');
  });
  test('two different requests at the same moment: exactly one is accepted', async () => {
    const { submission } = await assessed();
    const answers = await Promise.all(['p1', 'p2', 'p3'].map(key => reevaluate(submission._id, key)));
    expect(answers.map(r => r.status).sort()).toEqual([202, 409, 409]);
  });
});

describe('a run that does not finish restores the previous result, uncharged', () => {
  test('the model fails: the previous result and score are back for the student and the teacher; the teacher sees why', async () => {
    const { submission, recording } = await assessed({ level: 'Developing' });
    const previous = (await teacherResult(submission._id)).body.data.result.overallScore;
    const previousJob = (await state(submission._id)).evaluationJobId;
    const creditsBefore = await credits();
    await reevaluate(submission._id);
    expect((await run(recording._id, '{"broken":true}')).status).toBe('failed');
    const teacher = (await teacherResult(submission._id)).body.data;
    expect(teacher).toMatchObject({ state: 'ready', canReevaluate: true, reevaluationOutcome: 'AI_OUTPUT_VALIDATION_FAILED' });
    expect(teacher.result.overallScore).toBe(previous);
    expect((await studentResult(submission._id)).body.data).toMatchObject({ state: 'ready', message: null });
    expect((await state(submission._id)).evaluationJobId).toBe(previousJob);
    expect((await SubmissionFeedback.findOne({ submissionId: submission._id }).lean())).toMatchObject({ evaluationStatus: 'completed', evaluationJobId: previousJob });
    expect(await credits()).toBe(creditsBefore);
  });
  test('the credits ran out after the click: blocked, previous result back, not charged', async () => {
    const { submission, recording } = await assessed();
    const previous = (await teacherResult(submission._id)).body.data.result.overallScore;
    await reevaluate(submission._id);
    await h.personalCredits(f.teacher.user, 0);
    expect((await run(recording._id, h.output({ level: 'Good' }))).status).toBe('blocked');
    expect((await teacherResult(submission._id)).body.data).toMatchObject({ state: 'ready', reevaluationOutcome: 'INSUFFICIENT_ASSESSMENT_CREDITS' });
    expect((await teacherResult(submission._id)).body.data.result.overallScore).toBe(previous);
    expect(await credits()).toBe(0);
  });
  test('the model now says it cannot be assessed: previous result back', async () => {
    const { submission, recording } = await assessed();
    await reevaluate(submission._id);
    expect((await run(recording._id, h.output({ assessable: false, reason: 'unintelligible' }))).status).toBe('not_assessable');
    expect((await teacherResult(submission._id)).body.data).toMatchObject({ state: 'ready', reevaluationOutcome: 'SPEAKING_UNINTELLIGIBLE' });
  });
  test('a retryable model error first: still re-marking (no restore yet), then the new result', async () => {
    const { submission, recording } = await assessed({ level: 'Developing' });
    await reevaluate(submission._id);
    expect((await run(recording._id, { status: 503 })).status).toBe('queued');
    expect((await studentResult(submission._id)).body.data).toMatchObject({ state: 'assessing', message: REMARKING_MESSAGE });
    await AudioRecording.updateOne({ _id: recording._id }, { $set: { assessmentNextAttemptAt: new Date(0) } });
    expect((await run(recording._id, h.output({ level: 'Good' }))).status).toBe('completed');
    expect((await teacherResult(submission._id)).body.data).toMatchObject({ state: 'ready', reevaluationOutcome: null });
  });
  test('the recording was replaced meanwhile: the re-evaluation ends without touching the new recording', async () => {
    const { submission, recording } = await assessed();
    await reevaluate(submission._id);
    const other = await AudioRecording.create({ owner: f.student.user._id, requestId: 'replacement', audioFileId: recording.audioFileId, contentType: 'audio/wav',
      sizeBytes: 10, durationSeconds: 8, storageChargedTo: f.student.user._id, storageChargedMB: 0, minutesChargedTo: f.teacher.user._id, status: 'queued', submissionId: submission._id });
    await Submission.updateOne({ _id: submission._id }, { $set: { audioRecording: other._id, evaluationStatus: 'pending' } });
    expect((await run(recording._id, h.output({ level: 'Good' }))).status).toBe('discarded');
    const after = await state(submission._id);
    expect(after.evaluationStatus).toBe('pending');
    expect(after.speakingReevaluation.active).toBe(false);
  });
});

describe('a re-evaluation that its own run never ends', () => {
  // The teacher upload's replace: the submission points at a new recording, and the old one (with its queued run) is deleted.
  async function replaced(submission, recording) {
    const next = await AudioRecording.create({ owner: f.student.user._id, requestId: 'replacement', audioFileId: recording.audioFileId, contentType: 'audio/wav',
      sizeBytes: 10, durationSeconds: 8, storageChargedTo: f.student.user._id, storageChargedMB: 0, minutesChargedTo: f.teacher.user._id, status: 'ready',
      submissionId: submission._id, derived: (await AudioRecording.findById(recording._id).select('+derived').lean()).derived });
    await Submission.updateOne({ _id: submission._id }, { $set: { audioRecording: next._id, evaluationStatus: 'pending' }, $unset: { evaluationJobId: 1 } });
    await AudioRecording.deleteOne({ _id: recording._id });
    return next;
  }
  test('replaced while queued: the first marking of the new recording is not shown as a re-marking, and it can be re-evaluated once marked', async () => {
    const { submission, recording } = await assessed();
    await reevaluate(submission._id, 'old');
    const next = await replaced(submission, recording);
    expect((await studentResult(submission._id)).body.data).toMatchObject({ state: 'assessing', message: null });
    await assessment.enqueueAssessment(next._id);
    expect((await run(next._id, h.output({ level: 'Good' }))).status).toBe('completed');
    expect((await teacherResult(submission._id)).body.data).toMatchObject({ state: 'ready', canReevaluate: true, reevaluationOutcome: null });
    expect((await reevaluate(submission._id, 'new')).status).toBe(202);
    const after = await state(submission._id);
    expect(after.speakingReevaluation).toMatchObject({ requestId: 'new', active: true });
    expect(String(after.speakingReevaluation.recordingId)).toBe(String(next._id));
  });
  test('an outcome of the replaced recording is not shown on the new one', async () => {
    const { submission, recording } = await assessed();
    await reevaluate(submission._id, 'old');
    expect((await run(recording._id, '{"broken":true}')).status).toBe('failed');
    expect((await teacherResult(submission._id)).body.data.reevaluationOutcome).toBe('AI_OUTPUT_VALIDATION_FAILED');
    await replaced(submission, recording);
    expect((await teacherResult(submission._id)).body.data.reevaluationOutcome).toBeNull();
  });
  test('attempts used up by interrupted runs (the sweep ends it): the previous result is back, uncharged, and can be marked again', async () => {
    const { submission, recording } = await assessed();
    const before = (await teacherResult(submission._id)).body.data.result.overallScore;
    const previousJob = (await state(submission._id)).evaluationJobId;
    const creditsBefore = await credits();
    await reevaluate(submission._id, 'crash');
    await Submission.updateOne({ _id: submission._id }, { $set: { evaluationStatus: 'processing', evaluationJobId: 'crashed-run' } });
    await SubmissionFeedback.updateOne({ submissionId: submission._id }, { $set: { evaluationJobId: 'crashed-run' } });
    await AudioRecording.updateOne({ _id: recording._id }, { $set: { assessmentAttempts: 2, assessmentLeaseUntil: new Date(0) } });
    expect((await assessment.sweepAssessments({ env: h.TEST_ENV, fetchImpl: () => { throw new Error('no model call expected'); } })).exhausted).toBe(1);
    const teacher = (await teacherResult(submission._id)).body.data;
    expect(teacher).toMatchObject({ state: 'ready', canReevaluate: true, reevaluationOutcome: 'SPEAKING_ASSESSMENT_ATTEMPTS_EXHAUSTED' });
    expect(teacher.result.overallScore).toBe(before);
    expect((await state(submission._id)).evaluationJobId).toBe(previousJob);
    expect(await credits()).toBe(creditsBefore);
  });
  test('a student cannot replace a recording while it is being re-marked', async () => {
    const { submission } = await assessed();
    await reevaluate(submission._id);
    const { isMarked } = require('../src/services/audio/speakingSubmission.service');
    expect(await isMarked(await Submission.findById(submission._id).lean())).toBe(true);
  });
});

describe('who pays', () => {
  test('a guest\'s recording: the owning teacher\'s wallet', async () => {
    const { submission, recording } = await assessed();
    await Submission.updateOne({ _id: submission._id }, { $set: { submissionMode: 'guest', guest: { displayName: 'Guest', normalizedEmail: 'reeval.guest@example.com' } }, $unset: { student: 1 } });
    const before = await credits();
    expect((await reevaluate(submission._id)).status).toBe(202);
    await run(recording._id, h.output({ level: 'Good' }));
    expect(await credits()).toBe(before - 1);
  });
  test('an institution class: the institution\'s wallet, not the teacher\'s', async () => {
    const institution = await h.institutionCredits(f, 3);
    const { submission, recording } = await assessed();
    const wallet = async () => (await InstitutionCreditWallet.findOne({ institutionId: institution._id }).lean());
    const before = await wallet(); const personal = await credits();
    expect((await reevaluate(submission._id)).status).toBe(202);
    await run(recording._id, h.output({ level: 'Good' }));
    const after = await wallet();
    expect(JSON.stringify(after)).not.toBe(JSON.stringify(before));
    expect(await credits()).toBe(personal);
  });
  test('no credits at the click: 403 with the code, nothing queued, the result unchanged', async () => {
    const { submission, recording } = await assessed();
    await h.personalCredits(f.teacher.user, 0);
    const res = await reevaluate(submission._id);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_ASSESSMENT_CREDITS');
    expect((await AudioRecording.findById(recording._id).select('+assessmentQueue').lean()).assessmentQueue).toBeUndefined();
    expect((await state(submission._id)).evaluationStatus).toBe('completed');
  });
});

describe('when it is refused', () => {
  test('a teacher-overridden result: 409, nothing queued', async () => {
    const { submission } = await assessed();
    await SubmissionFeedback.updateOne({ submissionId: submission._id }, { $set: { overriddenByTeacher: true } });
    const res = await reevaluate(submission._id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SPEAKING_REEVALUATION_OVERRIDDEN');
  });
  test('failed or blocked (use Retry marking), still being marked, or a recording not ready: 409 with the reason', async () => {
    const { submission, recording } = await assessed();
    for (const [status, code] of [['failed', 'SPEAKING_REEVALUATION_NOT_ALLOWED'], ['blocked', 'SPEAKING_REEVALUATION_NOT_ALLOWED'],
      ['processing', 'SPEAKING_REEVALUATION_IN_PROGRESS'], ['pending', 'SPEAKING_REEVALUATION_IN_PROGRESS']]) {
      await Submission.updateOne({ _id: submission._id }, { $set: { evaluationStatus: status } });
      const res = await reevaluate(submission._id);
      expect({ status, http: res.status, code: res.body.code }).toEqual({ status, http: 409, code });
    }
    await Submission.updateOne({ _id: submission._id }, { $set: { evaluationStatus: 'completed' } });
    await AudioRecording.updateOne({ _id: recording._id }, { $set: { status: 'failed' } });
    expect((await reevaluate(submission._id)).body.code).toBe('SPEAKING_REEVALUATION_NOT_READY');
  });
  test('404 for another teacher, the student, an unknown id and an essay submission; 400 without a request id', async () => {
    const { submission } = await assessed();
    expect((await reevaluate(submission._id, 'x', f.otherTeacher.token)).status).toBe(404);
    expect((await reevaluate(submission._id, 'x', f.student.token)).status).toBe(404);
    expect((await reevaluate(new mongoose.Types.ObjectId(), 'x')).status).toBe(404);
    const essay = await Submission.create({ student: f.student.user._id, assignment: f.essay._id, class: f.klass._id, status: 'submitted', submittedAt: new Date(), files: [] });
    expect((await reevaluate(essay._id, 'x')).status).toBe(404);
    const noKey = await reevaluate(submission._id, null);
    expect(noKey.status).toBe(400);
    expect((await state(submission._id)).evaluationStatus).toBe('completed');
  });
  test('the route has a per-user AI rate limit (source check)', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../src/routes/speaking.routes.js'), 'utf8');
    expect(routes).toMatch(/router\.post\('\/submissions\/:submissionId\/reevaluate', verifyJwtToken, reevaluateLimiter, controller\.reevaluate\);/);
    expect(routes).toMatch(/const reevaluateLimiter = createUserRateLimiter\(\{[^}]*event: 'AI_GENERATION_RATE_LIMITED'/);
  });
});
