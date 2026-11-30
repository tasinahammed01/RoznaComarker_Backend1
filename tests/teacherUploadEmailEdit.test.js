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
const { seedSpeaking, person } = require('./helpers/speakingFixtures');
const samples = require('./helpers/audioSamples');
const email = require('../src/services/email.service');
const emailWorker = require('../src/services/teacherUploadEmail.service');
const Submission = require('../src/models/Submission');
const AudioRecording = require('../src/models/AudioRecording');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Membership = require('../src/models/membership.model');
const SubmissionEmailChange = require('../src/models/SubmissionEmailChange');
const logger = require('../src/utils/logger');

jest.setTimeout(60000);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6FYQAAAAASUVORK5CYII=', 'base64');
const TYPO = 'sam.leee@example.com', CORRECT = 'sam.lee@example.com';
let f;

beforeAll(async () => { await connectInMemoryMongo(); await Submission.init(); });
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH), { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans(); await AudioRecording.createIndexes();
  for (const fn of Object.values(email)) fn.mockClear();
  jest.restoreAllMocks();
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
  async function upload(address, { send = false, mode, assignmentId = assignment()._id } = {}) {
    let req = auth(request(app).post(uploads(assignmentId))).field('name', 'Sam Lee').field('email', address)
      .field('requestKey', crypto.randomUUID()).field('batchId', 'batch-0001');
    if (send) req = req.field('send', 'true');
    if (mode) req = req.field('mode', mode);
    const res = await attach(req);
    expect([200, 201]).toContain(res.status);
    return res.body.data.item.submissionId;
  }
  const stored = id => Submission.findById(id).select('+teacherUpload +guest.normalizedEmail +guest.recoveryAccess +guest.emailRevision').lean();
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

  // Changed on purpose (fix/teacher-upload-email): correcting a teacher upload follows the upload's own rule. Any address that the upload would
  // have kept as a guest submission is accepted, an account outside the class included; only an active member of the class is refused.
  const OUTSIDE = [
    ['a student account outside the class', async () => f.otherStudent.user.email],
    ['a student whose membership ended', async () => { const p = await person('student', 'left-the-class');
      await Membership.create({ student: p.user._id, class: f.klass._id, status: 'left' });
      return p.user.email; }],
    ['a member of another class only', async () => { const p = await person('student', 'elsewhere');
      const other = await Class.create({ name: 'Elsewhere', teacher: f.otherTeacher.user._id, joinCode: `X${crypto.randomUUID().slice(0, 8)}` });
      await Membership.create({ student: p.user._id, class: other._id, status: 'active' }); return p.user.email; }],
    ['another teacher', async () => f.otherTeacher.user.email]
  ];
  test.each(OUTSIDE)('the correct address belongs to %s: accepted, and the record is what an upload to that address makes', async (_label, make) => {
    const address = await make();
    const users = await usersBefore();
    const id = await upload(TYPO, { send: true });
    const res = await change(id, `  ${address.toUpperCase()} `);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ changed: true, email: address, newLink: 'sent' });
    expect(email.sendTeacherRecoveryEmail.mock.calls.map(([m]) => m.to)).toEqual([address]);
    expect(await opens(id, email.sendTeacherRecoveryEmail.mock.calls[0][0].link)).toBe(200);
    const corrected = await stored(id);
    // the same upload sent straight to that address, for a second assignment
    const { _id, __v, createdAt, updatedAt, ...fields } = await Assignment.findById(assignment()._id).lean();
    const twin = await Assignment.create({ ...fields, title: 'Twin', qrToken: crypto.randomUUID() });
    const direct = await stored(await upload(address, { send: true, assignmentId: twin._id }));
    const shape = doc => ({ mode: doc.submissionMode, student: doc.student ?? null, name: doc.guest.displayName, email: doc.guest.normalizedEmail,
      revoked: doc.guest.revokedAt ?? null, uploadedBy: String(doc.teacherUpload.uploadedBy), emailStatus: doc.teacherUpload.email.status });
    expect(shape(corrected)).toEqual(shape(direct));
    expect(shape(corrected)).toMatchObject({ mode: 'guest', student: null });
    expect(await usersBefore()).toEqual(users);       // no account or membership changed
  });

  test('an account outside the class answers exactly like an address with no account (no way to find out who has an account)', async () => {
    const [withAccount, without] = [await upload(TYPO), await upload('second.typo@example.com')];
    const answers = [await change(withAccount, f.otherStudent.user.email), await change(without, 'nobody.at.all@example.com')];
    const plain = res => { const { email: _e, emailMasked: _m, ...rest } = res.body.data; return { status: res.status, keys: Object.keys(res.body.data).sort(), ...rest }; };
    expect(plain(answers[0])).toEqual(plain(answers[1]));
  });

  test('no leak: the account outside the class, signed in, reaches none of it; students and other teachers cannot read or change the address; no address in a log', async () => {
    const logged = [];
    for (const level of ['info', 'warn', 'error', 'debug']) if (typeof logger[level] === 'function') jest.spyOn(logger, level).mockImplementation((...args) => { logged.push(JSON.stringify(args)); });
    const id = await upload(TYPO);
    expect((await change(id, f.otherStudent.user.email)).status).toBe(200);
    for (const who of [f.otherStudent, f.student]) {
      const as = req => req.set('Authorization', `Bearer ${who.token}`);
      expect(JSON.stringify((await as(request(app).get('/api/submissions/my'))).body)).not.toContain(id);
      for (const route of [`/api/speaking/submissions/${id}/result`, `/api/speaking/submissions/${id}/student-preview`, `/api/speaking-coach/submissions/${id}`,
        `/api/submissions/${id}/writing-model`, `/api/submissions/${id}/similarity`, `/api/submissions/${id}/guest-email`]) {
        const res = await as(request(app).get(route));
        expect([route, res.status >= 400 && res.status < 500]).toEqual([route, true]);
        expect(JSON.stringify(res.body)).not.toMatch(/@example\.com/);
      }
      expect((await as(request(app).patch(`/api/submissions/${id}/guest-email`)).send({ email: CORRECT, revision: 1, requestId: 'x-1' })).status).toBe(404);
    }
    const foreign = await request(app).patch(`/api/submissions/${id}/guest-email`).set('Authorization', `Bearer ${f.otherTeacher.token}`)
      .send({ email: CORRECT, revision: 1, requestId: 'x-2' });
    expect(foreign.status).toBe(404);
    const audit = await SubmissionEmailChange.find({ submissionId: id }).lean();
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain('@');
    expect(logged.join('\n')).not.toMatch(/@example\.com/);
    expect((await stored(id)).guest.normalizedEmail).toBe(f.otherStudent.user.email);
  });

  test('the correct address belongs to an active class member: refused with a true message that promises nothing; nothing changes', async () => {
    const id = await upload(TYPO);
    const users = await usersBefore();
    const res = await change(id, f.student.user.email);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ success: false, code: 'CLASS_MEMBER_EMAIL',
      message: 'This address belongs to a student in this class. This work is saved as a guest submission, so it cannot be changed to their address.' });
    const doc = await stored(id);
    expect(doc.guest).toMatchObject({ normalizedEmail: TYPO });
    expect(doc.student).toBeFalsy();
    expect(email.sendTeacherRecoveryEmail).not.toHaveBeenCalled();
    expect(await SubmissionEmailChange.countDocuments()).toBe(0);
    expect(await usersBefore()).toEqual(users);
  });

  test('joined the class after the work was uploaded, before the correction: refused; joined after the correction: the work stays a guest submission', async () => {
    const [early, late] = [await person('student', 'joins-early'), await person('student', 'joins-late')];
    const [first, second] = [await upload(TYPO), await upload('second.typo@example.com')];
    await Membership.create({ student: early.user._id, class: f.klass._id, status: 'active' });
    expect((await change(first, early.user.email)).body.code).toBe('CLASS_MEMBER_EMAIL');
    expect((await change(second, late.user.email)).status).toBe(200);
    await Membership.create({ student: late.user._id, class: f.klass._id, status: 'active' });
    expect(await stored(second)).toMatchObject({ submissionMode: 'guest', guest: { normalizedEmail: late.user.email } });
    expect((await stored(second)).student).toBeFalsy();
  });

  test('a guest who submitted the work themselves is still refused, for an account in the class or outside it, with a true message', async () => {
    const id = await upload(TYPO);
    await Submission.collection.updateOne({ _id: (await stored(id))._id }, { $unset: { teacherUpload: 1 } });
    for (const address of [f.student.user.email, f.otherStudent.user.email, f.otherTeacher.user.email]) {
      const res = await change(id, address);
      expect([res.status, res.body.code]).toEqual([409, 'ACCOUNT_EMAIL']);
      expect(res.body.message).toBe('This address belongs to a Rubrilo account, so this guest submission cannot be changed to it.');
    }
    expect((await stored(id)).guest.normalizedEmail).toBe(TYPO);
  });

  test('another guest submission of the assignment already has the outside account\'s address: still EMAIL_IN_USE', async () => {
    const id = await upload(TYPO);
    await upload(f.otherStudent.user.email);
    expect((await change(id, f.otherStudent.user.email)).body.code).toBe('EMAIL_IN_USE');
  });

  test('at the same moment: two uploads corrected to one outside account (one wins); one upload corrected to two outside accounts (one wins); the same click twice (one change, one email)', async () => {
    const second = await person('student', 'second-outside');
    const [a, b, c] = [await upload('a.typo@example.com'), await upload('b.typo@example.com'), await upload('c.typo@example.com')];
    const same = await Promise.all([change(a, f.otherStudent.user.email, { sendLink: false }), change(b, f.otherStudent.user.email, { sendLink: false })]);
    expect(same.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await Submission.countDocuments({ assignment: assignment()._id, 'guest.normalizedEmail': f.otherStudent.user.email })).toBe(1);
    const two = await Promise.all([change(c, second.user.email, { sendLink: false }), change(c, 'plain.address@example.com', { sendLink: false })]);
    expect(two.map(r => r.status).sort()).toEqual([200, 409]);
    expect(two.find(r => r.status === 409).body.code).toBe('REVISION_CONFLICT');
    const d = await upload('d.typo@example.com'), third = await person('student', 'third-outside');
    const requestId = crypto.randomUUID();
    const twice = await Promise.all([change(d, third.user.email, { requestId }), change(d, third.user.email, { requestId })]);
    expect(twice.map(r => r.status)).toEqual([200, 200]);
    expect((await stored(d)).guest.emailRevision).toBe(1);
    expect(email.sendTeacherRecoveryEmail).toHaveBeenCalledTimes(1);
  });
});
