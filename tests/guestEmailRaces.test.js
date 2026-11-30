'use strict';
// Correcting a guest submission's email address at the same moment as something else. Each test forces the bad interleaving (no luck needed):
//   uploads and other corrections of this teacher   never two submissions of one assignment with the same corrected address
//   an email being sent                             never a working link to the OLD address: a send that starts first refuses the correction,
//                                                   and a link is only added while the address it is for is still the stored one
// Everything external is mocked; synthetic people only.
process.env.JWT_SECRET = 'guest-email-races-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.AUDIO_STT_ENABLED = 'true';
process.env.OCR_SOURCE_MODE = 'legacy';
process.env.FRONTEND_URL = 'https://school.example';
process.env.UPLOAD_BASE_PATH = `uploads/guest-email-races-${process.pid}`;
for (const name of ['SENSITIVE_RATE_LIMIT_MAX', 'AUTH_READ_RATE_LIMIT_MAX', 'AUTH_WRITE_RATE_LIMIT_MAX', 'BASELINE_RATE_LIMIT_MAX', 'COARSE_IP_RATE_LIMIT_MAX']) process.env[name] = '1000000';
jest.mock('../src/services/assessmentRecovery.service', () => ({ scheduleSubmissionAnalysis: jest.fn() }));
jest.mock('../src/services/assessmentCreditRouter.service', () => ({ canRunAssessment: jest.fn(async () => ({ allowed: true, availableCredits: 100 })) }));
jest.mock('../src/services/imagePreflight.service', () => ({ evaluateImage: jest.fn(async () => ({ ready: true, checks: [] })) }));
jest.mock('../src/services/email.service', () => Object.fromEntries(['sendTeacherUploadFeedbackEmail', 'sendGuestSubmissionEmail', 'sendTeacherSubmissionEmail',
  'sendRecoveryPortalEmail', 'sendGuestRecoveryEmail', 'sendTeacherRecoveryEmail'].map(name => [name, jest.fn(async () => ({ success: true }))])));
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const request = require('supertest');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { seedSpeaking } = require('./helpers/speakingFixtures');
const email = require('../src/services/email.service');
const quota = require('../src/services/recoveryEmailQuota.service');
const recovery = require('../src/services/guestRecovery.service');
const emailWorker = require('../src/services/teacherUploadEmail.service');
const Submission = require('../src/models/Submission');

jest.setTimeout(60000);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6FYQAAAAASUVORK5CYII=', 'base64');
const OLD = 'old.address@example.com', NEW = 'new.address@example.com';
let f;
beforeAll(async () => { await connectInMemoryMongo(); await Submission.init(); });
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH), { recursive: true, force: true }); });
beforeEach(async () => { await clearDatabase(); await seedTestPlans(); for (const fn of Object.values(email)) fn.mockClear(); f = await seedSpeaking(); });
afterEach(() => jest.restoreAllMocks());

const auth = req => req.set('Authorization', `Bearer ${f.teacher.token}`);
const upload = (address, { send = false } = {}) => {
  let req = auth(request(app).post(`/api/assignments/${f.essay._id}/teacher-uploads`)).field('name', 'Sam Lee').field('email', address)
    .field('requestKey', crypto.randomUUID()).field('batchId', 'batch-0001');
  if (send) req = req.field('send', 'true');
  return req.attach('files', png, { filename: 'page.png', contentType: 'image/png' });
};
const uploaded = async (address, options) => (await upload(address, options)).body.data.item.submissionId;
const change = (id, address, extra = {}) => auth(request(app).patch(`/api/submissions/${id}/guest-email`))
  .send({ email: address, revision: 0, requestId: crypto.randomUUID(), sendLink: false, ...extra });
const stored = id => Submission.findById(id).select('+guest.normalizedEmail +guest.recoveryAccess +guest.emailRevision +teacherUpload').lean();
const withAddress = address => Submission.countDocuments({ assignment: f.essay._id, 'guest.normalizedEmail': address });
const sentTo = () => Object.values(email).flatMap(fn => fn.mock.calls.map(([message]) => message?.to)).filter(Boolean);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Runs `before` just before a correction's own save (after all of its checks). */
function beforeTheSave(before) {
  const real = Submission.updateOne.bind(Submission);
  return jest.spyOn(Submission, 'updateOne').mockImplementation((filter, update, ...rest) => {
    if (!update?.$set?.['guest.emailChangeRequestId']) return real(filter, update, ...rest);
    return (async () => { await before(real); return real(filter, update, ...rest); })();
  });
}

describe('uploads and corrections of one teacher', () => {
  test('two submissions corrected to the same address: one is changed, the other is EMAIL_IN_USE', async () => {
    const [a, b] = [await uploaded('a.typo@example.com'), await uploaded('b.typo@example.com')];
    beforeTheSave(() => sleep(300));
    const answers = await Promise.all([change(a, NEW), change(b, NEW)]);
    expect(answers.map(r => r.status).sort()).toEqual([200, 409]);
    expect(answers.find(r => r.status === 409).body.code).toBe('EMAIL_IN_USE');
    expect(await withAddress(NEW)).toBe(1);
  });

  test('corrected to an address while work for that address is being uploaded: never two submissions', async () => {
    const id = await uploaded(OLD);
    let uploading;
    beforeTheSave(async () => { uploading = upload(NEW).then(res => res); await sleep(500); });
    const corrected = await change(id, NEW);
    const res = await uploading;
    expect(corrected.status).toBe(200);
    expect([res.status, res.body.code]).toEqual([409, 'TEACHER_UPLOAD_EXISTS']);
    expect(await withAddress(NEW)).toBe(1);
  });

  test('one submission corrected to two addresses with the same revision: one wins, the other is a conflict', async () => {
    const id = await uploaded(OLD);
    beforeTheSave(() => sleep(200));
    const answers = await Promise.all([change(id, NEW), change(id, 'third.address@example.com')]);
    expect(answers.map(r => r.status).sort()).toEqual([200, 409]);
    expect(answers.find(r => r.status === 409).body.code).toBe('REVISION_CONFLICT');
    expect((await stored(id)).guest.emailRevision).toBe(1);
  });

  test('the lock is busy: 409 TEACHER_UPLOAD_BUSY, nothing changed, and the lock is free again after a refusal', async () => {
    const id = await uploaded(OLD);
    const uploads = require('../src/services/teacherUpload.service');
    const busy = jest.spyOn(uploads, 'withTeacherLease').mockImplementation(async () => {
      throw Object.assign(new Error('Another upload is still being saved. Please try again.'), { statusCode: 409, code: 'TEACHER_UPLOAD_BUSY' });
    });
    const res = await change(id, NEW);
    expect([res.status, res.body.code]).toEqual([409, 'TEACHER_UPLOAD_BUSY']);
    expect((await stored(id)).guest.normalizedEmail).toBe(OLD);
    busy.mockRestore();
    expect((await change(id, 'not an address')).status).toBe(400);
    const started = Date.now();
    expect((await change(id, NEW)).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('an email being sent', () => {
  test('"Save and send" starts between the checks and the save: refused, the address and links stay as they were', async () => {
    const id = await uploaded(OLD, { send: true });
    const link = { hash: 'h'.repeat(64), expiresAt: new Date(Date.now() + 86400000), createdAt: new Date() };
    await Submission.updateOne({ _id: id }, { $set: { assessmentStatus: 'complete', 'guest.recoveryAccess': [link] } });
    beforeTheSave(real => real({ _id: id }, { $set: { 'teacherUpload.email.status': 'sending', 'teacherUpload.email.leaseUntil': new Date(Date.now() + 60000) } }));
    const res = await change(id, NEW);
    expect([res.status, res.body.code]).toEqual([409, 'EMAIL_SENDING']);
    const doc = await stored(id);
    expect(doc.guest).toMatchObject({ normalizedEmail: OLD });
    expect(doc.guest.recoveryAccess).toHaveLength(1);
  });

  test('a guest\'s result email starts between the checks and the save: refused', async () => {
    const id = await uploaded(OLD);
    await Submission.collection.updateOne({ _id: (await stored(id))._id }, { $unset: { teacherUpload: 1 } });   // a guest who submitted themselves
    beforeTheSave(real => real({ _id: id }, { $set: { 'guest.resultEmailLeaseUntil': new Date(Date.now() + 60000) } }));
    const res = await change(id, NEW);
    expect([res.status, res.body.code]).toEqual([409, 'EMAIL_SENDING']);
    expect((await stored(id)).guest.normalizedEmail).toBe(OLD);
  });

  test('a result email whose lease ran out does not block the correction', async () => {
    const id = await uploaded(OLD);
    await Submission.updateOne({ _id: id }, { $set: { 'guest.resultEmailLeaseUntil': new Date(Date.now() - 60000) } });
    expect((await change(id, NEW)).status).toBe(200);
  });

  test('the correction wins: the feedback email that starts just after goes to the new address', async () => {
    const id = await uploaded(OLD, { send: true });
    await Submission.updateOne({ _id: id }, { $set: { assessmentStatus: 'complete' } });
    expect((await change(id, NEW)).status).toBe(200);
    await emailWorker.run();
    expect(sentTo()).toEqual([NEW]);
  });

  /** Corrects the address after a sender has read the old one (it is claiming its place in the limits). */
  function correctWhileClaiming(id) {
    const real = quota.claim;
    let done = false;
    jest.spyOn(quota, 'claim').mockImplementation(async (...args) => {
      if (!done) { done = true; expect((await change(id, NEW)).status).toBe(200); }
      return real(...args);
    });
  }

  test('Send recovery link read the old address first: nothing is sent to it, no link is added, its limits are given back', async () => {
    const id = await uploaded(OLD);
    correctWhileClaiming(id);
    const res = await auth(request(app).post(`/api/submissions/${id}/guest-access/recovery-link`));
    expect([res.status, res.body.code]).toEqual([503, 'ADDRESS_CHANGED']);
    expect(res.body.message).toBe('The email address was changed at the same moment, so no link was sent. Please try again.');
    expect(sentTo()).toEqual([]);
    expect((await stored(id)).guest.recoveryAccess || []).toEqual([]);
    jest.restoreAllMocks();
    expect((await quota.claim(OLD)).granted).toBe(true);   // the old address's own limit was given back
    const again = await auth(request(app).post(`/api/submissions/${id}/guest-access/recovery-link`));
    expect(again.status).toBe(200);
    expect(sentTo()).toEqual([NEW]);
  });

  test('a "lost your link" request for the old address was already running: nothing is sent to it, no link is added', async () => {
    const id = await uploaded(OLD);
    correctWhileClaiming(id);
    expect(await recovery.resendGuestLink({ emailNormalized: OLD, submissionId: id })).toEqual({ sent: false, reason: 'address_changed' });
    expect(sentTo()).toEqual([]);
    expect((await stored(id)).guest.recoveryAccess || []).toEqual([]);
  });

  test('guest access revoked meanwhile is still reported as revoked', async () => {
    const id = await uploaded(OLD);
    const real = quota.claim;
    jest.spyOn(quota, 'claim').mockImplementation(async (...args) => { await Submission.updateOne({ _id: id }, { $set: { 'guest.revokedAt': new Date() } }); return real(...args); });
    const res = await auth(request(app).post(`/api/submissions/${id}/guest-access/recovery-link`));
    expect([res.status, res.body.code]).toEqual([409, 'GUEST_ACCESS_REVOKED']);
  });
});
