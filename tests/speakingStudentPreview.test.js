'use strict';
// "Student preview" of a speaking submission for its owning teacher: GET /api/speaking/submissions/:id/student-preview returns exactly what the
// student's own requests return (their status for the assignment, the result as the student sees it, the assignment, and their Speaking
// Coach session view), read only: no write, no model or STT call. 404 for anyone but the owning teacher. No email, no teacher id.
process.env.JWT_SECRET = 'speaking-student-preview-secret';
process.env.NODE_ENV = 'test';
process.env.UPLOAD_BASE_PATH = `uploads/speaking-preview-${process.pid}`;
for (const name of ['AUTH_READ_RATE_LIMIT_MAX', 'AUTH_WRITE_RATE_LIMIT_MAX', 'BASELINE_RATE_LIMIT_MAX', 'COARSE_IP_RATE_LIMIT_MAX', 'SENSITIVE_RATE_LIMIT_MAX',
  'UPLOAD_USER_RATE_LIMIT_MAX']) process.env[name] = '1000000';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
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
const { person } = require('./helpers/speakingFixtures');
const { seedSpeaking } = require('./helpers/speakingFixtures');
const h = require('./helpers/speakingAssessmentFixtures');
const { TEXTS } = require('./fixtures/audio/speakingBenchmark.cjs');
const Submission = require('../src/models/Submission');
const Assignment = require('../src/models/assignment.model');
const AudioRecording = require('../src/models/AudioRecording');
const SpeakingPracticeSession = require('../src/models/SpeakingPracticeSession');
const assessment = require('../src/services/audio/speakingAssessment.service');

jest.setTimeout(120000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
const auth = token => ({ Authorization: `Bearer ${token}` });
const NOT_FOUND = { success: false, code: 'NOT_FOUND', message: 'Not found.' };
let f;
beforeAll(connectInMemoryMongo);
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans(); await AudioRecording.createIndexes(); await SpeakingPracticeSession.createIndexes();
  Object.assign(process.env, { AUDIO_STT_ENABLED: 'true', OPENROUTER_API_KEY: '' });
  delete process.env.SPEAKING_COACH_ENABLED;
  f = await seedSpeaking();
  await h.personalCredits(f.teacher.user, 5);
});
afterEach(() => { delete process.env.AUDIO_STT_ENABLED; delete process.env.SPEAKING_COACH_ENABLED; });

async function assessed(text = TEXTS.WEAK) {
  const made = await h.readyRecording(f, text);
  await assessment.enqueueAssessment(made.recording._id);
  await assessment.runSpeakingAssessment(made.recording._id, { env: h.TEST_ENV, fetchImpl: h.fakeOpenRouter(h.output({ level: 'Developing' })) });
  return made;
}
const preview = (id, token = f.teacher.token) => request(app).get(`/api/speaking/submissions/${id}/student-preview`).set(auth(token));
const studentGet = (url) => request(app).get(url).set(auth(f.student.token));
async function snapshot() {
  const out = {};
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) {
    out[name] = crypto.createHash('sha256').update(JSON.stringify(await mongoose.connection.db.collection(name).find({}).sort({ _id: 1 }).toArray())).digest('hex');
  }
  return out;
}

describe('the same as what the student gets', () => {
  test('status, result and assignment equal the student\'s own responses; marks shown', async () => {
    const { submission } = await assessed();
    const res = await preview(submission._id);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const own = await studentGet(`/api/speaking/${f.assignment._id}/my`);
    const result = await studentGet(`/api/speaking/submissions/${submission._id}/result`);
    expect(res.body.data.status).toEqual(own.body.data);
    expect(res.body.data.result).toEqual(result.body.data);
    expect(res.body.data.result.state).toBe('ready');
    expect(res.body.data.result.marksVisible).toBe(true);
    expect(res.body.data.assignment).toEqual({ id: String(f.assignment._id), title: 'Describe your town', instructions: null,
      deadline: f.assignment.deadline.toISOString() });
    expect(res.body.data.coach).toBeNull();   // the coach is off
    expect(res.body.data.audience).toBe('student');
  });
  test('marks hidden by the teacher: hidden in the preview as for the student', async () => {
    const { submission } = await assessed();
    await Assignment.updateOne({ _id: f.assignment._id }, { $set: { showMarksToStudent: false } });
    const res = await preview(submission._id);
    expect(res.body.data.result.marksVisible).toBe(false);
    expect(res.body.data.result).toEqual((await studentGet(`/api/speaking/submissions/${submission._id}/result`)).body.data);
  });
  test('a recording still being marked: the student\'s processing state', async () => {
    const made = await h.readyRecording(f, TEXTS.WEAK);
    await assessment.enqueueAssessment(made.recording._id);
    const res = await preview(made.submission._id);
    expect(res.body.data.result).toEqual((await studentGet(`/api/speaking/submissions/${made.submission._id}/result`)).body.data);
    expect(res.body.data.result.state).not.toBe('ready');
  });
  test('Speaking Coach on: the student\'s own coach view, before and after the student starts practice', async () => {
    process.env.SPEAKING_COACH_ENABLED = 'true';
    const { submission } = await assessed();
    const before = await preview(submission._id);
    expect(before.body.data.coach).toEqual((await studentGet(`/api/speaking-coach/submissions/${submission._id}`)).body.data);
    const started = await request(app).post(`/api/speaking-coach/submissions/${submission._id}/start`).set(auth(f.student.token)).send({});
    expect(started.status).toBeLessThan(300);
    const after = await preview(submission._id);
    expect(after.body.data.coach).toEqual((await studentGet(`/api/speaking-coach/submissions/${submission._id}`)).body.data);
    expect(after.body.data.coach.session).not.toBeNull();
  });
  test('a guest recording: the guest\'s result and coach view (the student layout shows it)', async () => {
    process.env.SPEAKING_COACH_ENABLED = 'true';
    const { submission } = await assessed();
    await Submission.updateOne({ _id: submission._id }, { $set: { submissionMode: 'guest', guest: { displayName: 'Guest Speaker', normalizedEmail: 'guest.preview@example.com' } },
      $unset: { student: 1 } });
    const res = await preview(submission._id);
    expect(res.status).toBe(200);
    expect(res.body.data.audience).toBe('guest');
    expect(res.body.data.result.state).toBe('ready');
    expect(res.body.data.status.submission.id).toBe(String(submission._id));
    expect(res.body.data.coach.notice).toEqual(expect.objectContaining({ accepted: false }));
  });
});

describe('read only, private, and only for the owning teacher', () => {
  test('no write of any kind, no model or STT call', async () => {
    process.env.SPEAKING_COACH_ENABLED = 'true';
    const { submission } = await assessed();
    const before = await snapshot();
    for (let i = 0; i < 2; i++) expect((await preview(submission._id)).status).toBe(200);
    expect(await snapshot()).toEqual(before);
  });
  test('no email, teacher id or internal field in the preview', async () => {
    process.env.SPEAKING_COACH_ENABLED = 'true';
    const { submission } = await assessed();
    const body = JSON.stringify((await preview(submission._id)).body);
    for (const secret of [f.student.user.email, f.teacher.user.email, String(f.teacher.user._id), 'guest.preview@example.com']) expect(body).not.toContain(secret);
    expect(body).not.toMatch(/evaluationJobId|sourceHash|attemptKey|leaseUntil|minutesChargedTo|storageCharged|openrouter|deepgram|"provider"/i);
  });
  test('an archived assignment (the student would not see it either): 404', async () => {
    const { submission } = await assessed();
    await Assignment.updateOne({ _id: f.assignment._id }, { $set: { isActive: false } });
    expect((await preview(submission._id)).body).toEqual(NOT_FOUND);
  });
  test('404 for another teacher, the student, an unknown id, a bad id and an essay submission; 401 without sign-in', async () => {
    const { submission } = await assessed();
    expect((await preview(submission._id, f.otherTeacher.token)).body).toEqual(NOT_FOUND);
    expect((await preview(submission._id, f.otherTeacher.token)).status).toBe(404);
    expect((await preview(submission._id, f.student.token)).status).toBe(404);
    expect((await preview(new mongoose.Types.ObjectId())).status).toBe(404);
    expect((await preview('nope')).status).toBe(404);
    const essay = await Submission.create({ student: f.student.user._id, assignment: f.essay._id, class: f.klass._id, status: 'submitted', submittedAt: new Date(), files: [] });
    expect((await preview(essay._id)).status).toBe(404);
    expect((await request(app).get(`/api/speaking/submissions/${submission._id}/student-preview`)).status).toBe(401);
    const admin = await person('admin', 'preview-admin');
    expect((await preview(submission._id, admin.token)).status).toBe(404);
  });
});
