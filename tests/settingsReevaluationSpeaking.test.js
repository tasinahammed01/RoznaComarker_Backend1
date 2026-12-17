'use strict';
// Re-evaluate after a SPEAKING assignment's AI grading settings change. The settings a speaking result was graded with are in its
// scoringAudit.aiGrading, stored only when they were not the defaults: a missing field means the defaults. The bulk run reuses the existing
// single-submission re-evaluation (speakingReevaluation.requestReevaluation) unchanged: its lock, its idempotency key, its rollback (the
// previous result is put back when a run fails) and its charge (1 credit when the new result is stored). Synthetic text and a fake model only.
process.env.JWT_SECRET = 'settings-reevaluation-speaking-secret';
process.env.NODE_ENV = 'test';
process.env.UPLOAD_BASE_PATH = `uploads/settings-reevaluation-speaking-${process.pid}`;
for (const name of ['AUTH_READ_RATE_LIMIT_MAX', 'AUTH_WRITE_RATE_LIMIT_MAX', 'BASELINE_RATE_LIMIT_MAX', 'COARSE_IP_RATE_LIMIT_MAX', 'SENSITIVE_RATE_LIMIT_MAX',
  'AI_GENERATION_RATE_LIMIT_MAX', 'AI_USER_RATE_LIMIT_MAX', 'SETTINGS_REEVALUATION_RATE_LIMIT_MAX']) process.env[name] = '1000000';
const fs = require('fs');
const path = require('path');

const realNetwork = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); });
const originalFetch = globalThis.fetch;
beforeAll(() => { globalThis.fetch = jest.fn(async () => realNetwork()); });
afterAll(() => { globalThis.fetch = originalFetch; });
afterEach(() => expect(realNetwork).not.toHaveBeenCalled());

const request = require('supertest');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { seedSpeaking, person } = require('./helpers/speakingFixtures');
const h = require('./helpers/speakingAssessmentFixtures');
const { TEXTS } = require('./fixtures/audio/speakingBenchmark.cjs');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const AudioRecording = require('../src/models/AudioRecording');
const Assignment = require('../src/models/assignment.model');
const Membership = require('../src/models/membership.model');
const CreditWallet = require('../src/models/CreditWallet');
const Notification = require('../src/models/notification.model');
const assessment = require('../src/services/audio/speakingAssessment.service');
const { REMARKING_MESSAGE } = require('../src/services/audio/speakingReevaluation.service');

jest.setTimeout(180000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
const DEFAULTS = { strictness: 'balanced', checks: { grammarSpelling: true, coherenceLogic: true, factChecking: false } };
const STRICT = { strictness: 'strict', checks: { grammarSpelling: true, coherenceLogic: true, factChecking: false } };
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
/** One marked recording of a new made-up student of the class. */
async function marked(label) {
  const student = await person('student', label);
  await Membership.create({ student: student.user._id, class: f.klass._id, status: 'active' });
  const made = await h.readyRecording({ ...f, student }, TEXTS.WEAK);
  await assessment.enqueueAssessment(made.recording._id);
  expect((await run(made.recording._id, h.output({ level: 'Developing' }))).status).toBe('completed');
  return { ...made, student };
}
const summary = () => request(app).get(`/api/assignments/${f.assignment._id}/evaluations/settings-summary`).set(auth(f.teacher.token));
const start = body => request(app).post(`/api/assignments/${f.assignment._id}/evaluations/settings-reevaluate`).set(auth(f.teacher.token)).send(body);
const credits = async () => (await CreditWallet.findOne({ userId: f.teacher.user._id }).lean())?.purchasedCredits;
const setSettings = settings => Assignment.updateOne({ _id: f.assignment._id }, { $set: { aiGrading: settings } });

test('graded with the defaults (no stored settings): counted after a change, and 0 again after changing back', async () => {
  const a = await marked('speaker-a');
  expect((await SubmissionFeedback.findOne({ submissionId: a.submission._id }).lean()).scoringAudit.aiGrading).toBeUndefined();
  await setSettings(STRICT);
  const data = (await summary()).body.data;
  expect(data).toMatchObject({ kind: 'speaking', outdatedCount: 1, eligibleCount: 1, creditsNeeded: 1, availableCredits: 4 });   // the first marking used 1
  expect(data.outdatedSubmissionIds).toEqual([String(a.submission._id)]);
  await setSettings(DEFAULTS);
  expect((await summary()).body.data.outdatedCount).toBe(0);
});

test('graded with custom settings: current while they stay, counted when they change', async () => {
  await setSettings(STRICT);
  await marked('speaker-b');
  expect((await summary()).body.data.outdatedCount).toBe(0);
  await setSettings(DEFAULTS);
  expect((await summary()).body.data.outdatedCount).toBe(1);
});

test('bulk run: each recording is queued through the existing re-evaluation; the student sees the re-marking message; 1 credit each when stored; no notification', async () => {
  const a = await marked('speaker-c');
  const b = await marked('speaker-d');
  await setSettings(STRICT);
  const data = (await summary()).body.data;
  const creditsBefore = await credits();
  const notificationsBefore = await Notification.find({}).lean();
  const res = await start({ requestId: 's'.repeat(32), settingsVersion: data.settingsVersion });
  expect(res.status).toBe(202);
  expect(res.body.data).toMatchObject({ queuedCount: 2, replay: false });
  for (const made of [a, b]) {
    expect((await AudioRecording.findById(made.recording._id).select('+assessmentQueue').lean()).assessmentQueue).toBe(true);
    const sub = await Submission.findById(made.submission._id).select('+speakingReevaluation').lean();
    expect(sub.speakingReevaluation).toMatchObject({ active: true, requestId: `b:${'s'.repeat(32)}:${made.submission._id}` });
  }
  expect(await credits()).toBe(creditsBefore);
  const own = await request(app).get(`/api/speaking/submissions/${a.submission._id}/result`).set(auth(a.student.token));
  expect(own.body.data).toMatchObject({ state: 'assessing', message: REMARKING_MESSAGE, result: null });
  for (const made of [a, b]) expect((await run(made.recording._id, h.output({ level: 'Good' }))).status).toBe('completed');
  expect(await credits()).toBe(creditsBefore - 2);
  expect(await Notification.countDocuments()).toBe(notificationsBefore.length);
  expect((await summary()).body.data.outdatedCount).toBe(0);
  const after = await request(app).get(`/api/speaking/submissions/${a.submission._id}/result`).set(auth(a.student.token));
  expect(after.body.data).toMatchObject({ state: 'ready', message: null });
});

test('a guest\'s recording beside a student\'s: both counted and queued, each charged to the teacher when stored', async () => {
  const guest = await marked('speaker-guest');
  await Submission.updateOne({ _id: guest.submission._id }, { $set: { submissionMode: 'guest',
    guest: { displayName: 'Guest Speaker', normalizedEmail: 'settings.guest@example.test' } }, $unset: { student: 1 } });
  const student = await marked('speaker-student');
  await setSettings(STRICT);
  const data = (await summary()).body.data;
  expect(data).toMatchObject({ outdatedCount: 2, eligibleCount: 2, creditsNeeded: 2 });
  expect([...data.outdatedSubmissionIds].sort()).toEqual([String(guest.submission._id), String(student.submission._id)].sort());
  const creditsBefore = await credits();
  const res = await start({ requestId: 'g'.repeat(32), settingsVersion: data.settingsVersion });
  expect(res.status).toBe(202);
  expect(res.body.data).toMatchObject({ queuedCount: 2, refusedCount: 0 });
  expect([...res.body.data.submissionIds].sort()).toEqual([String(guest.submission._id), String(student.submission._id)].sort());
  const queued = await Submission.findById(guest.submission._id).select('+speakingReevaluation').lean();
  expect(queued).toMatchObject({ submissionMode: 'guest', speakingReevaluation: { active: true } });
  for (const made of [guest, student]) expect((await run(made.recording._id, h.output({ level: 'Good' }))).status).toBe('completed');
  expect(await credits()).toBe(creditsBefore - 2);
  expect((await summary()).body.data.outdatedCount).toBe(0);
});

test('a re-mark that fails puts the previous result back, uncharged (the existing rollback)', async () => {
  const a = await marked('speaker-e');
  const previous = (await SubmissionFeedback.findOne({ submissionId: a.submission._id }).lean()).overallScore;
  await setSettings(STRICT);
  const data = (await summary()).body.data;
  const creditsBefore = await credits();
  await start({ requestId: 't'.repeat(32), settingsVersion: data.settingsVersion }).expect(202);
  expect((await run(a.recording._id, '{"broken":true}')).status).toBe('failed');
  const feedback = await SubmissionFeedback.findOne({ submissionId: a.submission._id }).lean();
  expect(feedback).toMatchObject({ evaluationStatus: 'completed', overallScore: previous });
  expect(await credits()).toBe(creditsBefore);
  expect((await summary()).body.data.outdatedCount).toBe(1);   // still graded with the old settings: the note stays
});

test('the same request again does nothing more; another request while it runs queues nothing twice', async () => {
  const a = await marked('speaker-f');
  await setSettings(STRICT);
  const data = (await summary()).body.data;
  const first = await start({ requestId: 'u'.repeat(32), settingsVersion: data.settingsVersion });
  const again = await start({ requestId: 'u'.repeat(32), settingsVersion: data.settingsVersion });
  expect(again.body.data).toMatchObject({ queuedCount: first.body.data.queuedCount, replay: true });
  const other = await start({ requestId: 'v'.repeat(32), settingsVersion: data.settingsVersion });
  expect(other.status).toBe(202);
  expect(other.body.data.queuedCount).toBe(0);
  const sub = await Submission.findById(a.submission._id).select('+speakingReevaluation').lean();
  expect(sub.speakingReevaluation.requestId).toBe(`b:${'u'.repeat(32)}:${a.submission._id}`);
});

test('too few credits: refused as a whole, nothing queued', async () => {
  await marked('speaker-g');
  await marked('speaker-h');
  await setSettings(STRICT);
  await h.personalCredits(f.teacher.user, 1);
  const data = (await summary()).body.data;
  const res = await start({ requestId: 'w'.repeat(32), settingsVersion: data.settingsVersion });
  expect(res.status).toBe(403);
  expect(res.body.message).toBe('You need 2 credits and have 1.');
  expect(await Submission.countDocuments({ 'speakingReevaluation.active': true })).toBe(0);
});

test('a hand-overridden speaking result is skipped and counted', async () => {
  const a = await marked('speaker-i');
  await SubmissionFeedback.updateOne({ submissionId: a.submission._id }, { $set: { overriddenByTeacher: true } });
  await setSettings(STRICT);
  expect((await summary()).body.data).toMatchObject({ outdatedCount: 1, overriddenCount: 1, eligibleCount: 0 });
});

test('a recording that is no longer ready is counted as not ready, never queued', async () => {
  const a = await marked('speaker-not-ready');
  await AudioRecording.updateOne({ _id: a.recording._id }, { $set: { status: 'failed' } });
  await setSettings(STRICT);
  const data = (await summary()).body.data;
  expect(data).toMatchObject({ outdatedCount: 1, eligibleCount: 0, notReadyCount: 1, creditsNeeded: 0 });
  expect(data.outdatedSubmissionIds).toEqual([]);
});

test('after a failed re-mark, the same request repeated once the replay memory is gone (a restart) queues nothing and charges nothing', async () => {
  const a = await marked('speaker-replay');
  await setSettings(STRICT);
  const data = (await summary()).body.data;
  const body = { requestId: 'x'.repeat(32), settingsVersion: data.settingsVersion };
  expect((await start(body)).body.data.queuedCount).toBe(1);
  expect((await run(a.recording._id, '{"broken":true}')).status).toBe('failed');
  const creditsBefore = await credits();
  const realNow = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(realNow + 16 * 60 * 1000);
  try {
    const again = await start(body);
    expect(again.status).toBe(202);
    expect(again.body.data).toMatchObject({ queuedCount: 0, refusedCount: 0, replay: false });
    expect(again.body.data.submissionIds).toEqual([]);
  } finally { clock.mockRestore(); }
  expect((await Submission.findById(a.submission._id).lean()).evaluationStatus).toBe('completed');
  expect(await credits()).toBe(creditsBefore);
});
