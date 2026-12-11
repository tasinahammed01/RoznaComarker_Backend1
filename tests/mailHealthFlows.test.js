'use strict';
// Bug 1, through the app: what a teacher is told when email cannot be sent, that no guest data is lost or half changed, that the
// "feedback ready" queue waits while mail fails for a setup reason (and resumes when it works), and the admin mail-health endpoint.
process.env.JWT_SECRET = 'mail-health-flows-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.FRONTEND_URL = 'https://school.example';
process.env.UPLOAD_BASE_PATH = 'uploads/mail-health-flows-' + process.pid;
jest.mock('../src/services/assessmentRecovery.service', () => ({ scheduleSubmissionAnalysis: jest.fn() }));
jest.mock('../src/services/visionOcr.service', () => ({ extractOcrFromImageFile: jest.fn() }));
jest.mock('../src/services/email.service', () => ({ sendGuestSubmissionEmail: jest.fn(async () => ({ success: true })),
  sendTeacherSubmissionEmail: jest.fn(async () => ({ success: true })), sendRecoveryPortalEmail: jest.fn(async () => ({ success: true })),
  sendGuestRecoveryEmail: jest.fn(async () => ({ success: true })), sendTeacherRecoveryEmail: jest.fn(async () => ({ success: true })),
  verifyConnection: jest.fn(async () => ({ success: false, code: 'SMTP_AUTH_FAILED' })) }));
jest.mock('../src/services/assessmentCreditRouter.service', () => ({ canRunAssessment: jest.fn(async () => ({ allowed: true })) }));
jest.mock('../src/services/imagePreflight.service', () => ({ evaluateImage: jest.fn(async () => ({ ready: true, checks: [] })) }));
jest.mock('../src/middlewares/rateLimit.middleware', () => {
  const original = jest.requireActual('../src/middlewares/rateLimit.middleware');
  return { ...original, createSensitiveRateLimiter: options => original.createSensitiveRateLimiter({ ...options, limit: 100000 }),
    createEmailRateLimiter: options => original.createEmailRateLimiter({ ...options, limit: 100000 }) };
});
const request = require('supertest');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { signTestJwt } = require('./helpers/auth');
const { pageImage } = require('./fixtures/imagePreflightPage');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Submission = require('../src/models/Submission');
const RecoveryLinkAudit = require('../src/models/RecoveryLinkAudit');
const email = require('../src/services/email.service');
const mailHealth = require('../src/services/mailHealth.service');

jest.setTimeout(120000);
const STUDENT = 'jane.student@example.com';
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
let png, teacher, admin, assignment, tokenTeacher, tokenAdmin;

beforeAll(async () => { await connectInMemoryMongo(); await Promise.all([Submission.init(), RecoveryLinkAudit.init()]); png = await pageImage(); });
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans(); jest.clearAllMocks(); mailHealth._reset();
  [teacher, admin] = await User.create(['teacher', 'admin'].map((role, i) => ({ firebaseUid: crypto.randomUUID(), email: `user${i}@example.com`, role })));
  const cls = await Class.create({ name: 'A', teacher: teacher._id, joinCode: 'MH-' + crypto.randomUUID().slice(0, 6) });
  assignment = await Assignment.create({ title: 'Essay', class: cls._id, teacher: teacher._id, instructions: 'Write.',
    qrToken: `qr-${crypto.randomUUID()}`, allowGuestSubmission: true });
  tokenTeacher = signTestJwt({ id: teacher._id, role: 'teacher', firebaseUid: teacher.firebaseUid });
  tokenAdmin = signTestJwt({ id: admin._id, role: 'admin', firebaseUid: admin.firebaseUid });
});

async function guestSubmission(address = STUDENT) {
  const res = await request(app).post(`/api/guest/assignments/${assignment.qrToken}/submit`).set('Idempotency-Key', crypto.randomUUID())
    .field('name', 'Jane').field('email', address).attach('files', png, { filename: 'essay.png', contentType: 'image/png' });
  expect(res.status).toBe(200);
  return String((await Submission.findOne({ assignment: assignment._id }).sort({ submittedAt: -1 }))._id);
}
const stored = id => Submission.findById(id).select('+guest.normalizedEmail +guest.recoveryAccess +guest.emailRevision').lean();
const sendLink = id => request(app).post(`/api/submissions/${id}/guest-access/recovery-link`).set('Authorization', `Bearer ${tokenTeacher}`);

describe('Send recovery link while mail fails', () => {
  test('a password failure: the teacher is told sending is down on our side; no link is added; the limits are given back', async () => {
    const id = await guestSubmission();
    email.sendTeacherRecoveryEmail.mockResolvedValue({ success: false, code: 'SMTP_AUTH_FAILED' });
    const res = await sendLink(id);
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ success: false, code: 'EMAIL_SERVICE_UNAVAILABLE', emailMasked: 'j***@example.com' });
    expect(res.body.message).toMatch(/not working on our side right now/);
    expect(res.body.message).toMatch(/work and existing links are safe/);
    expect(JSON.stringify(res.body)).not.toContain(STUDENT);
    expect((await stored(id)).guest.recoveryAccess || []).toHaveLength(0);
    expect(await RecoveryLinkAudit.findOne({ submissionId: id }).lean()).toMatchObject({ result: 'failed', reason: 'delivery_failed' });
    expect((await sendLink(id)).status).toBe(502);   // not 429: the cool-down was given back
  });

  test('any other failure keeps the existing answer (EMAIL_FAILED, try again)', async () => {
    const id = await guestSubmission();
    email.sendTeacherRecoveryEmail.mockResolvedValue({ success: false, code: 'TIMEOUT' });
    const res = await sendLink(id);
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: 'EMAIL_FAILED', message: 'The email could not be sent. Nothing was changed; please try again.' });
  });
});

test('Change guest email while mail fails: the address is changed completely and the answer names the cause', async () => {
  const id = await guestSubmission();
  email.sendTeacherRecoveryEmail.mockResolvedValue({ success: false, code: 'SMTP_AUTH_FAILED' });
  const res = await request(app).patch(`/api/submissions/${id}/guest-email`).set('Authorization', `Bearer ${tokenTeacher}`)
    .send({ email: 'new.address@example.com', revision: 0, requestId: 'change-1', sendLink: true });
  expect(res.status).toBe(200);
  expect(res.body.data).toMatchObject({ changed: true, email: 'new.address@example.com', revision: 1, newLink: 'failed', newLinkCode: 'EMAIL_SERVICE_UNAVAILABLE' });
  const doc = await stored(id);
  expect(doc.guest).toMatchObject({ normalizedEmail: 'new.address@example.com', emailRevision: 1 });
  expect(doc.guest.recoveryAccess || []).toHaveLength(0);
});

describe('"feedback ready" queue', () => {
  const resultEmails = () => email.sendGuestSubmissionEmail.mock.calls.filter(([m]) => m.resultReady);
  async function completed() {
    const id = await guestSubmission();
    await Submission.updateOne({ _id: id }, { $set: { assessmentStatus: 'complete' } });
    return id;
  }

  test('waits while a setup failure stands (one login check, no emails), and resumes once mail works', async () => {
    const id = await completed();
    const worker = require('../src/services/guestResultNotification.service');
    mailHealth.record('guest_result_email', 'SMTP_AUTH_FAILED');
    await worker.run(); await worker.run();
    expect(resultEmails()).toHaveLength(0);
    expect(email.verifyConnection).toHaveBeenCalledTimes(1);
    expect((await Submission.findById(id).lean()).guest.resultEmailSentAt).toBeFalsy();

    // Later the login check works (here: the next due check): the same run sends the queued email.
    await mailHealth.probeIfDue(async () => ({ success: true }), { now: new Date(Date.now() + mailHealth.PROBE_INTERVAL_MS + 1000) });
    await worker.run();
    expect(resultEmails()).toHaveLength(1);
    expect((await Submission.findById(id).lean()).guest.resultEmailSentAt).toBeTruthy();
  });

  test('a password failure inside a batch stops that batch: the other emails wait instead of failing too', async () => {
    await completed(); await completed();
    await Submission.updateMany({}, { $set: { submittedAt: new Date() } });
    const worker = require('../src/services/guestResultNotification.service');
    email.sendGuestSubmissionEmail.mockImplementation(async message => {
      if (message.resultReady) { mailHealth.record('guest_result_email', 'SMTP_AUTH_FAILED'); return { success: false, code: 'SMTP_AUTH_FAILED' }; }
      return { success: true };
    });
    await worker.run();
    expect(resultEmails()).toHaveLength(1);
  });

  test('a passing failure (not setup) keeps the existing 15-minute retry and does not pause', async () => {
    await completed();
    const worker = require('../src/services/guestResultNotification.service');
    email.sendGuestSubmissionEmail.mockImplementation(async m => (m.resultReady ? { success: false, code: 'TIMEOUT' } : { success: true }));
    await worker.run();
    expect(resultEmails()).toHaveLength(1);
    expect(email.verifyConnection).not.toHaveBeenCalled();
    expect((await Submission.findOne().lean()).guest.resultEmailNextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 14 * 60 * 1000);
  });
});

describe('GET /api/admin/mail-health', () => {
  test('admin only; codes, counts and times only', async () => {
    process.env.SMTP_USER = 'smtp-user-secret@sender.example'; process.env.SMTP_PASS = 'synthetic-smtp-password-value';
    mailHealth.record('guest_confirmation_email', 'SMTP_AUTH_FAILED');
    mailHealth.record('teacher_recovery_email', 'SMTP_AUTH_FAILED');
    const res = await request(app).get('/api/admin/mail-health').set('Authorization', `Bearer ${tokenAdmin}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toMatchObject({ status: 'failing', failing: true, resultEmailsPaused: true, setupFailure: { code: 'SMTP_AUTH_FAILED' },
      consecutiveFailures: 2, failuresByEmail: { guest_confirmation_email: 1, teacher_recovery_email: 1 } });
    for (const secret of [process.env.SMTP_USER, process.env.SMTP_PASS]) expect(JSON.stringify(res.body)).not.toContain(secret);
    expect((await request(app).get('/api/admin/mail-health').set('Authorization', `Bearer ${tokenTeacher}`)).status).toBe(403);
    expect((await request(app).get('/api/admin/mail-health')).status).toBe(401);
    delete process.env.SMTP_USER; delete process.env.SMTP_PASS;
  });
});
