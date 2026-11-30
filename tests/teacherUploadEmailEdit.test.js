'use strict';
// A teacher uploads work FOR a student by email (essay photos, or a recording) and the email is misspelled. Through the real upload routes, for
// each kind of address: which record is created, whether the pages show "Edit email" (they show it for submissionMode 'guest'), and what
// correcting the address does. The upload's rule: an active member of the class gets a registered submission; ANY other address (no account,
// or an account outside the class) a guest one. The assignments here do not accept guest submissions, as in a class where only the teacher uploads.
// No real email, AI, OCR or speech-to-text: all mocked or never started. Synthetic people only.
process.env.JWT_SECRET = 'teacher-upload-email-edit-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.AUDIO_STT_ENABLED = 'true';
process.env.OCR_SOURCE_MODE = 'legacy';
process.env.FRONTEND_URL = 'https://school.example';
process.env.UPLOAD_BASE_PATH = `uploads/teacher-upload-email-edit-${process.pid}`;
for (const name of ['SENSITIVE_RATE_LIMIT_MAX', 'AUTH_READ_RATE_LIMIT_MAX', 'AUTH_WRITE_RATE_LIMIT_MAX', 'BASELINE_RATE_LIMIT_MAX', 'COARSE_IP_RATE_LIMIT_MAX']) process.env[name] = '1000000';
jest.mock('../src/services/assessmentRecovery.service', () => ({ scheduleSubmissionAnalysis: jest.fn() }));
jest.mock('../src/services/assessmentCreditRouter.service', () => ({ canRunAssessment: jest.fn(async () => ({ allowed: true, availableCredits: 100 })) }));
jest.mock('../src/services/imagePreflight.service', () => ({ evaluateImage: jest.fn(async () => ({ ready: true, checks: [] })) }));
jest.mock('../src/services/audio/duration', () => ({ ...jest.requireActual('../src/services/audio/duration'),
  measureAudioDuration: jest.fn(async () => ({ durationSeconds: 8, hasVideo: false })) }));
jest.mock('../src/services/email.service', () => Object.fromEntries(['sendTeacherUploadFeedbackEmail', 'sendGuestSubmissionEmail', 'sendTeacherSubmissionEmail',
  'sendRecoveryPortalEmail', 'sendGuestRecoveryEmail', 'sendTeacherRecoveryEmail'].map(name => [name, jest.fn(async () => ({ success: true }))])));
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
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
const samples = require('./helpers/audioSamples');
const email = require('../src/services/email.service');
const emailWorker = require('../src/services/teacherUploadEmail.service');
const Submission = require('../src/models/Submission');
const AudioRecording = require('../src/models/AudioRecording');
const User = require('../src/models/user.model');

jest.setTimeout(60000);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6FYQAAAAASUVORK5CYII=', 'base64');
const TYPO = 'sam.leee@example.com', CORRECT = 'sam.lee@example.com';
let f;

beforeAll(async () => { await connectInMemoryMongo(); await Submission.init(); });
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH), { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans(); await AudioRecording.createIndexes();
  for (const fn of Object.values(email)) fn.mockClear();
  f = await seedSpeaking();      // student: an active member of the class; otherStudent: has an account, not in the class
});

const KINDS = [
  { kind: 'essay', assignment: () => f.essay, uploads: id => `/api/assignments/${id}/teacher-uploads`, guestRead: id => `/api/guest/submissions/${id}/presentation`,
    linkPath: id => new RegExp(id), refused: 410, attach: req => req.attach('files', png, { filename: 'page.png', contentType: 'image/png' }) },
  { kind: 'speaking', assignment: () => f.assignment, uploads: id => `/api/speaking/assignments/${id}/teacher-uploads`, guestRead: id => `/api/guest/speaking/submissions/${id}`,
    linkPath: id => new RegExp(`^/guest/speaking/${id}$`), refused: 404, attach: req => req.attach('audio', samples.wav(8), { filename: 'answer.wav', contentType: 'audio/wav' }) }
];

describe.each(KINDS)('teacher upload for a student: $kind', ({ kind, assignment, uploads, guestRead, linkPath, refused, attach }) => {
  const auth = req => req.set('Authorization', `Bearer ${f.teacher.token}`);
  async function upload(address, { send = false, mode } = {}) {
    let req = auth(request(app).post(uploads(assignment()._id))).field('name', 'Sam Lee').field('email', address)
      .field('requestKey', crypto.randomUUID()).field('batchId', 'batch-0001');
    if (send) req = req.field('send', 'true');
    if (mode) req = req.field('mode', mode);
    const res = await attach(req);
    expect([200, 201]).toContain(res.status);
    return res.body.data.item.submissionId;
  }
  const stored = id => Submission.findById(id).select('+teacherUpload +guest.normalizedEmail +guest.recoveryAccess').lean();
  /** What the page reads to decide on "Edit email": the essay list's submissionMode, or the speaking page's own answer. */
  async function pageMode(id) {
    if (kind === 'speaking') return (await auth(request(app).get(`/api/speaking/submissions/${id}`))).body.data.submissionMode;
    const list = (await auth(request(app).get(`/api/submissions/assignment/${assignment()._id}`))).body.data;
    return list.find(item => String(item._id) === String(id)).submissionMode;
  }
  const editStatus = async id => (await auth(request(app).get(`/api/submissions/${id}/guest-email`))).body.data;
  const change = (id, address, extra = {}) => auth(request(app).patch(`/api/submissions/${id}/guest-email`))
    .send({ email: address, revision: 0, requestId: crypto.randomUUID(), ...extra });
  const opens = async (id, link) => (await request(app).get(guestRead(id)).set('X-Guest-Token', new URL(link).hash.slice(1))).status;
  const usersBefore = () => User.find().sort({ _id: 1 }).select('email role').lean();

  async function correctsFully(id) {
    const users = await usersBefore();
    expect(await editStatus(id)).toMatchObject({ editable: true, reason: null, revision: 0 });
    const res = await change(id, CORRECT);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ changed: true, email: CORRECT, newLink: 'sent' });
    expect((await stored(id)).guest.normalizedEmail).toBe(CORRECT);
    expect(email.sendTeacherRecoveryEmail).toHaveBeenCalledTimes(1);
    const message = email.sendTeacherRecoveryEmail.mock.calls[0][0];
    expect(message.to).toBe(CORRECT);
    expect(new URL(message.link).pathname).toMatch(linkPath(id));
    expect(await opens(id, message.link)).toBe(200);   // although the assignment does not accept guest submissions
    expect(await usersBefore()).toEqual(users);        // no account created or changed
  }

  test('(a) an address with no account: a guest submission; Edit email is shown and corrects it; the new link opens the work', async () => {
    expect(assignment().allowGuestSubmission).not.toBe(true);
    const id = await upload(TYPO);
    const doc = await stored(id);
    expect(doc).toMatchObject({ submissionMode: 'guest', guest: { displayName: 'Sam Lee', normalizedEmail: TYPO } });
    expect(doc.student).toBeFalsy();
    expect(String(doc.teacherUpload.uploadedBy)).toBe(String(f.teacher.user._id));
    expect(await User.exists({ email: TYPO })).toBeNull();
    expect(await pageMode(id)).toBe('guest');
    await correctsFully(id);
  });

  test('(b) an active class member: a registered submission; no Edit email, and the server refuses; the account is untouched', async () => {
    const id = await upload(f.student.user.email);
    const doc = await stored(id);
    expect(doc.submissionMode).toBe('registered');
    expect(String(doc.student)).toBe(String(f.student.user._id));
    expect(doc.guest?.normalizedEmail).toBeFalsy();
    expect(await pageMode(id)).toBe('registered');
    expect(await editStatus(id)).toMatchObject({ editable: false, reason: 'registered', email: null });
    const users = await usersBefore();
    const res = await change(id, CORRECT);
    expect([res.status, res.body.code]).toEqual([409, 'REGISTERED_ACCOUNT']);
    expect(await usersBefore()).toEqual(users);
    expect(String((await stored(id)).student)).toBe(String(f.student.user._id));
  });

  test('(c) an account outside the class: a guest submission, not linked to that account; Edit email is shown and corrects it', async () => {
    const id = await upload(f.otherStudent.user.email);
    const doc = await stored(id);
    expect(doc).toMatchObject({ submissionMode: 'guest', guest: { normalizedEmail: f.otherStudent.user.email } });
    expect(doc.student).toBeFalsy();
    expect(await pageMode(id)).toBe('guest');
    await correctsFully(id);
  });

  test('"Save and send" already emailed the misspelled address: that link stops, and nothing more goes there', async () => {
    const id = await upload(TYPO, { send: true });
    await Submission.updateOne({ _id: id }, { $set: { assessmentStatus: 'complete' } });
    await emailWorker.run();
    const first = email.sendTeacherUploadFeedbackEmail.mock.calls[0][0];
    expect(first.to).toBe(TYPO);
    expect(await opens(id, first.link)).toBe(200);
    await correctsFully(id);
    expect(await opens(id, first.link)).toBe(refused);
    await emailWorker.run();
    expect(email.sendTeacherUploadFeedbackEmail).toHaveBeenCalledTimes(1);
  });

  test('corrected while "Save and send" still waits for marking: the feedback email goes to the new address only', async () => {
    const id = await upload(TYPO, { send: true });
    await correctsFully(id);
    await Submission.updateOne({ _id: id }, { $set: { assessmentStatus: 'complete' } });
    await emailWorker.run();
    expect(email.sendTeacherUploadFeedbackEmail.mock.calls.map(([m]) => m.to)).toEqual([CORRECT]);
    expect(await opens(id, email.sendTeacherUploadFeedbackEmail.mock.calls[0][0].link)).toBe(200);
  });

  test('after the correction the upload screen finds this work under the new address (replace, never a second submission)', async () => {
    const id = await upload(TYPO);
    expect((await change(id, CORRECT, { sendLink: false })).status).toBe(200);
    expect(await upload(CORRECT, { mode: 'replace' })).toBe(id);
    expect(await Submission.countDocuments({ assignment: assignment()._id })).toBe(1);
  });

  // The approved rule (ACCOUNT_EMAIL: work is never moved between accounts), stated for this flow: the typo made a GUEST record, and the
  // student's real address is an account, in the class or not. Today it is refused; nothing changes and no link is sent.
  test.each([['an active class member', () => f.student], ['an account outside the class', () => f.otherStudent]])(
    'the CORRECT address belongs to %s: Edit email is shown, but the change is refused (ACCOUNT_EMAIL)', async (_label, owner) => {
      const id = await upload(TYPO);
      expect(await editStatus(id)).toMatchObject({ editable: true });
      const res = await change(id, owner().user.email);
      expect([res.status, res.body.code]).toEqual([409, 'ACCOUNT_EMAIL']);
      const doc = await stored(id);
      expect(doc.guest.normalizedEmail).toBe(TYPO);
      expect(doc.student).toBeFalsy();
      expect(email.sendTeacherRecoveryEmail).not.toHaveBeenCalled();
    });
});
