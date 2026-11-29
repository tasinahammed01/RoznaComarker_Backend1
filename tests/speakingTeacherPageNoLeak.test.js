'use strict';
// The speaking teacher page work adds teacher-only data: the student's email in the teacher's speaking view, the re-evaluation state, the
// guest email revision and change request id. No student or guest surface (essay and speaking, API) may carry any of it, with the data
// present: a guest essay whose address the teacher changed, and a speaking recording being re-evaluated and one re-evaluated.
process.env.JWT_SECRET = 'speaking-teacher-page-noleak-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.FRONTEND_URL = 'https://school.example';
process.env.UPLOAD_BASE_PATH = `uploads/speaking-page-noleak-${process.pid}`;
for (const name of ['AUTH_READ_RATE_LIMIT_MAX', 'AUTH_WRITE_RATE_LIMIT_MAX', 'BASELINE_RATE_LIMIT_MAX', 'COARSE_IP_RATE_LIMIT_MAX', 'SENSITIVE_RATE_LIMIT_MAX',
  'AI_GENERATION_RATE_LIMIT_MAX']) process.env[name] = '1000000';
jest.mock('../src/services/email.service', () => ({ sendGuestSubmissionEmail: jest.fn(async () => ({ success: true })),
  sendTeacherSubmissionEmail: jest.fn(async () => ({ success: true })), sendRecoveryPortalEmail: jest.fn(async () => ({ success: true })),
  sendTeacherRecoveryEmail: jest.fn(async () => ({ success: true })) }));
const fs = require('fs');
const path = require('path');
const realNetwork = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); });
const originalFetch = globalThis.fetch;
beforeAll(() => { globalThis.fetch = jest.fn(async () => realNetwork()); });
afterAll(() => { globalThis.fetch = originalFetch; });

const request = require('supertest');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { signTestJwt } = require('./helpers/auth');
const { seedAnnotationFixture } = require('./helpers/annotationFixture');
const { surfaces } = require('./helpers/studentSurfaces');
const { seedSpeaking } = require('./helpers/speakingFixtures');
const h = require('./helpers/speakingAssessmentFixtures');
const { TEXTS } = require('./fixtures/audio/speakingBenchmark.cjs');
const Submission = require('../src/models/Submission');
const AudioRecording = require('../src/models/AudioRecording');
const assessment = require('../src/services/audio/speakingAssessment.service');
const access = require('../src/services/guestAccess.service');

jest.setTimeout(600000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
// The keys and values that are teacher or server only.
const FORBIDDEN_KEYS = ['emailRevision', 'emailChangeRequestId', 'speakingReevaluation', 'reevaluationOutcome', 'canReevaluate', 'studentEmail',
  'studentDisplayName', 'previousJobId', 'previousStatus', 'normalizedEmail'];
let fixture, studentJwt, f, speakingGuestToken, speakingIds;
const NEW_GUEST = 'corrected.guest@example.com';

beforeAll(async () => {
  await connectInMemoryMongo();
  await seedTestPlans();
  fixture = await seedAnnotationFixture({ uploadRoot });
  studentJwt = signTestJwt({ id: fixture.student._id, role: 'student', firebaseUid: fixture.student.firebaseUid });
  // the fixture's guest essay, with its address corrected by the teacher (the fixture's own link is re-issued so its surfaces stay readable)
  const fresh = access.issueToken();
  await Submission.updateOne({ _id: fixture.IDS.guest }, { $set: { 'guest.normalizedEmail': NEW_GUEST, 'guest.emailRevision': 3,
    'guest.emailChangeRequestId': 'NOLEAK_REQUEST_ID', 'guest.accessHash': access.hash(fixture.guestToken), 'guest.expiresAt': fresh.expiresAt } });

  // speaking: one recording being re-evaluated (registered), one re-evaluated and restored (guest)
  process.env.AUDIO_STT_ENABLED = 'true';
  process.env.SPEAKING_COACH_ENABLED = 'true';
  await AudioRecording.createIndexes();
  f = await seedSpeaking();
  await require('../src/models/assignment.model').updateOne({ _id: f.assignment._id }, { $set: { allowGuestSubmission: true } });
  await h.personalCredits(f.teacher.user, 5);
  const assessed = async (owner = f) => {
    const made = await h.readyRecording(owner, TEXTS.WEAK);
    await assessment.enqueueAssessment(made.recording._id);
    await assessment.runSpeakingAssessment(made.recording._id, { env: h.TEST_ENV, fetchImpl: h.fakeOpenRouter(h.output({ level: 'Developing' })) });
    return made;
  };
  const running = await assessed();
  const res = await request(app).post(`/api/speaking/submissions/${running.submission._id}/reevaluate`).set('Authorization', `Bearer ${f.teacher.token}`)
    .set('Idempotency-Key', 'NOLEAK_REEVAL_KEY').send({});
  expect(res.status).toBe(202);
  // a guest recording in the same class, re-evaluated and put back after a failed run
  const other = await assessed({ ...f, student: f.otherStudent });
  await Submission.updateOne({ _id: other.submission._id }, { $set: { submissionMode: 'guest', guest: { displayName: 'Guest Speaker', normalizedEmail: 'speaking.guest@example.com' } },
    $unset: { student: 1 } });
  const own = access.issueToken();
  await Submission.updateOne({ _id: other.submission._id }, { $set: { 'guest.accessHash': own.accessHash, 'guest.expiresAt': own.expiresAt, 'guest.emailRevision': 2,
    'guest.emailChangeRequestId': 'NOLEAK_REQUEST_ID' } });
  await request(app).post(`/api/speaking/submissions/${other.submission._id}/reevaluate`).set('Authorization', `Bearer ${f.teacher.token}`)
    .set('Idempotency-Key', 'NOLEAK_REEVAL_KEY_2').send({});
  await assessment.runSpeakingAssessment(other.recording._id, { env: h.TEST_ENV, fetchImpl: h.fakeOpenRouter('{"broken":true}') });
  speakingGuestToken = own.token;
  speakingIds = { registered: running.submission._id, guest: other.submission._id };
});
afterAll(async () => {
  delete process.env.AUDIO_STT_ENABLED; delete process.env.SPEAKING_COACH_ENABLED;
  await disconnectInMemoryMongo();
  fs.rmSync(uploadRoot, { recursive: true, force: true });
});

function expectClean(name, body) {
  const text = JSON.stringify(body);
  for (const key of FORBIDDEN_KEYS) expect({ name, key, found: text.includes(`"${key}"`) }).toEqual({ name, key, found: false });
  for (const value of [NEW_GUEST, 'speaking.guest@example.com', f.student.user.email, f.teacher.user.email, 'NOLEAK_REQUEST_ID', 'NOLEAK_REEVAL_KEY']) {
    expect({ name, value, found: text.includes(value) }).toEqual({ name, value, found: false });
  }
}

test('the speaking data is really there (positive control): the teacher sees the email and the re-evaluation state', async () => {
  const view = await request(app).get(`/api/speaking/submissions/${speakingIds.registered}`).set('Authorization', `Bearer ${f.teacher.token}`);
  expect(view.body.data.studentEmail).toBe(f.student.user.email);
  const result = await request(app).get(`/api/speaking/submissions/${speakingIds.guest}/result`).set('Authorization', `Bearer ${f.teacher.token}`);
  expect(result.body.data).toMatchObject({ reevaluationOutcome: 'AI_OUTPUT_VALIDATION_FAILED', canReevaluate: true });
  expect((await Submission.findById(fixture.IDS.guest).select('+guest.emailRevision').lean()).guest.emailRevision).toBe(3);
});

test('every essay student and guest surface: none of it', async () => {
  for (const [name, call] of Object.entries(surfaces({ app, ids: fixture.IDS, studentJwt, guestToken: fixture.guestToken }))) {
    const res = await call();
    expect({ name, status: res.status < 500 }).toEqual({ name, status: true });
    expectClean(name, res.body);
  }
});

test('every speaking student and guest surface: none of it (result, status, coach, guest result, guest coach)', async () => {
  const asStudent = url => request(app).get(url).set('Authorization', `Bearer ${f.student.token}`);
  const asGuest = url => request(app).get(url).set('X-Guest-Token', speakingGuestToken);
  const calls = {
    'student: speaking result (being re-marked)': () => asStudent(`/api/speaking/submissions/${speakingIds.registered}/result`),
    'student: speaking status': () => asStudent(`/api/speaking/${f.assignment._id}/my`),
    'student: speaking coach': () => asStudent(`/api/speaking-coach/submissions/${speakingIds.registered}`),
    'guest: speaking result (restored)': () => asGuest(`/api/guest/speaking/submissions/${speakingIds.guest}`),
    'guest: speaking coach': () => asGuest(`/api/guest/speaking/submissions/${speakingIds.guest}/coach`)
  };
  for (const [name, call] of Object.entries(calls)) {
    const res = await call();
    expect({ name, status: res.status }).toEqual({ name, status: 200 });
    expectClean(name, res.body);
  }
  // the student does see the re-marking message (the one thing a re-evaluation shows them)
  const student = await asStudent(`/api/speaking/submissions/${speakingIds.registered}/result`);
  expect(student.body.data.message).toBe(require('../src/services/audio/speakingReevaluation.service').REMARKING_MESSAGE);
});

test('the new teacher routes answer 404 to the student and to a guest link', async () => {
  const student = { Authorization: `Bearer ${f.student.token}` };
  expect((await request(app).get(`/api/speaking/submissions/${speakingIds.registered}/student-preview`).set(student)).status).toBe(404);
  expect((await request(app).post(`/api/speaking/submissions/${speakingIds.registered}/reevaluate`).set(student).set('Idempotency-Key', 'k').send({})).status).toBe(404);
  expect((await request(app).get(`/api/submissions/${speakingIds.registered}/guest-email`).set(student)).status).toBe(404);
  expect((await request(app).patch(`/api/submissions/${speakingIds.guest}/guest-email`).set('X-Guest-Token', speakingGuestToken).send({})).status).toBe(401);
});
