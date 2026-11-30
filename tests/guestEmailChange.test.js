'use strict';
// A teacher corrects the email address of a guest submission (essay or speaking): PATCH /api/submissions/:id/guest-email
// { email, revision, requestId, sendLink }. Only the owning teacher (404 for anyone else); never a registered student's account email.
// The old address may be a stranger's, so every link of THIS submission (the submit link, the result link, the recovery links: all were sent
// to that address) stops working, nothing is ever sent to the old address, and a recovery-portal session of the old address no longer opens
// it. A fresh link goes to the new address when the teacher keeps the box ticked. Audit without any email; logs without any email.
process.env.JWT_SECRET = 'guest-email-change-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.FRONTEND_URL = 'https://school.example';
process.env.UPLOAD_BASE_PATH = 'uploads/guest-email-change-' + process.pid;
jest.mock('../src/services/assessmentRecovery.service', () => ({ scheduleSubmissionAnalysis: jest.fn() }));
jest.mock('../src/services/visionOcr.service', () => ({ extractOcrFromImageFile: jest.fn() }));
jest.mock('../src/services/email.service', () => ({ sendGuestSubmissionEmail: jest.fn(async () => ({ success: true })),
  sendTeacherSubmissionEmail: jest.fn(async () => ({ success: true })), sendRecoveryPortalEmail: jest.fn(async () => ({ success: true })),
  sendGuestRecoveryEmail: jest.fn(async () => ({ success: true })), sendTeacherRecoveryEmail: jest.fn(async () => ({ success: true })) }));
jest.mock('../src/services/assessmentCreditRouter.service', () => ({ canRunAssessment: jest.fn(async () => ({ allowed: true })) }));
jest.mock('../src/services/imagePreflight.service', () => ({ evaluateImage: jest.fn(async () => ({ ready: true, checks: [] })) }));
jest.mock('../src/middlewares/rateLimit.middleware', () => {
  const original = jest.requireActual('../src/middlewares/rateLimit.middleware');
  return { ...original, createSensitiveRateLimiter: options => original.createSensitiveRateLimiter({ ...options, limit: 100000 }),
    createEmailRateLimiter: options => original.createEmailRateLimiter({ ...options, limit: 100000 }),
    createUserRateLimiter: options => original.createUserRateLimiter({ ...options, limit: options.reason === 'guest_email_change' ? options.limit : 100000 }) };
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
const RecoveryToken = require('../src/models/RecoveryToken');
const RecoveryLinkAudit = require('../src/models/RecoveryLinkAudit');
const SubmissionEmailChange = require('../src/models/SubmissionEmailChange');
const SimilarityFingerprint = require('../src/models/SimilarityFingerprint');
const access = require('../src/services/guestAccess.service');
const email = require('../src/services/email.service');
const logger = require('../src/utils/logger');

jest.setTimeout(180000);
const OLD = 'jane.typo@example.com';
const NEW = 'jane.student@example.com';
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
let png, teacher, other, studentUser, klass, assignment, second, tokenTeacher, tokenOther, tokenStudent;
const logged = [];

beforeAll(async () => {
  await connectInMemoryMongo();
  await Promise.all([Submission.init(), RecoveryToken.init(), RecoveryLinkAudit.init(), SubmissionEmailChange.init()]);
  png = await pageImage();
  for (const level of ['info', 'warn', 'error', 'debug']) {
    const original = logger[level];
    if (typeof original === 'function') jest.spyOn(logger, level).mockImplementation((...args) => { logged.push(JSON.stringify(args)); });
  }
});
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans(); email.sendTeacherRecoveryEmail.mockClear(); email.sendRecoveryPortalEmail.mockClear();
  email.sendGuestSubmissionEmail.mockClear(); logged.length = 0;
  delete process.env.SIMILARITY_ENABLED;
  [teacher, other, studentUser] = await User.create(['teacher', 'teacher', 'student'].map((role, i) => ({ firebaseUid: crypto.randomUUID(),
    email: `account${i}@example.com`, role, displayName: `Account ${i}` })));
  klass = await Class.create({ name: 'Writing 7B', teacher: teacher._id, joinCode: 'GE-' + crypto.randomUUID().slice(0, 6) });
  [assignment, second] = await Assignment.create(['Weekend essay', 'Town essay'].map(title => ({ title, class: klass._id, teacher: teacher._id,
    instructions: 'Write about it.', qrToken: `qr-${crypto.randomUUID()}`, allowGuestSubmission: true })));
  const token = user => signTestJwt({ id: user._id, role: user.role, firebaseUid: user.firebaseUid });
  [tokenTeacher, tokenOther, tokenStudent] = [teacher, other, studentUser].map(token);
});

/** A real guest essay submission (the guest's own link comes back from the submit, and went to the address by email). */
async function guestEssay(target = assignment, address = OLD) {
  const res = await request(app).post(`/api/guest/assignments/${target.qrToken}/submit`).set('Idempotency-Key', crypto.randomUUID())
    .field('name', 'Jane').field('email', address).attach('files', png, { filename: 'essay.png', contentType: 'image/png' });
  expect(res.status).toBe(200);
  const doc = await Submission.findOne({ assignment: target._id, 'guest.normalizedEmail': address }).sort({ submittedAt: -1 });
  return { id: String(doc._id), ownToken: new URL(res.body.data.returnUrl).hash.slice(1) };
}
/** The result link and two recovery links, as the result email and the recovery resends issue them. */
async function moreLinks(id) {
  const result = access.issueToken(), r1 = access.issueToken(), r2 = access.issueToken();
  await Submission.updateOne({ _id: id }, { $set: { 'guest.resultAccessHash': result.accessHash, 'guest.resultExpiresAt': result.expiresAt,
    'guest.recoveryAccess': [r1, r2].map(t => ({ hash: t.accessHash, expiresAt: t.expiresAt, createdAt: new Date() })) } });
  return { result: result.token, recovery: [r1.token, r2.token] };
}
const change = (id, body, token = tokenTeacher) => request(app).patch(`/api/submissions/${id}/guest-email`).set('Authorization', `Bearer ${token}`).send(body);
const opens = async (id, token) => (await request(app).get(`/api/guest/submissions/${id}/presentation`).set('X-Guest-Token', token)).status;
const stored = id => Submission.findById(id).select('+guest.normalizedEmail +guest.accessHash +guest.recoveryAccess +guest.emailChangeRequestId +guest.emailRevision').lean();
async function portalSession(address) {
  const before = email.sendRecoveryPortalEmail.mock.calls.length;
  expect((await request(app).post('/api/recovery/request').send({ email: address })).status).toBe(202);
  for (let i = 0; i < 200 && email.sendRecoveryPortalEmail.mock.calls.length === before; i++) await new Promise(r => setTimeout(r, 10));
  const link = new URL(email.sendRecoveryPortalEmail.mock.calls.at(-1)[0].link);
  const res = await request(app).post('/api/recovery/exchange').send({ token: link.hash.slice(1) });
  expect(res.status).toBe(200);
  return res.body.data.session;
}
const recipients = () => [email.sendTeacherRecoveryEmail, email.sendGuestSubmissionEmail, email.sendRecoveryPortalEmail, email.sendGuestRecoveryEmail]
  .flatMap(fn => fn.mock.calls.map(([m]) => m?.to));

describe('the change', () => {
  test('saved trimmed and lowercased; every link of this submission revoked; a fresh link to the new address opens it; nothing to the old address', async () => {
    const { id, ownToken } = await guestEssay();
    const links = await moreLinks(id);
    expect(await opens(id, ownToken)).toBe(200);
    email.sendGuestSubmissionEmail.mockClear();
    const res = await change(id, { email: `  ${NEW.toUpperCase()} `, revision: 0, requestId: 'c-1' });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ changed: true, email: NEW, emailMasked: 'j***@example.com', revision: 1,
      revoked: { submitLink: true, resultLink: true, recoveryLinks: 2 }, newLink: 'sent', usedElsewhereInClass: false });
    const doc = await stored(id);
    expect(doc.guest).toMatchObject({ normalizedEmail: NEW, emailRevision: 1 });
    expect(doc.guest.accessHash).toBeUndefined();
    expect(doc.guest.revokedAt).toBeFalsy();
    for (const token of [ownToken, links.result, ...links.recovery]) expect(await opens(id, token)).toBe(410);
    expect(email.sendTeacherRecoveryEmail).toHaveBeenCalledTimes(1);
    const sent = email.sendTeacherRecoveryEmail.mock.calls[0][0];
    expect(sent.to).toBe(NEW);
    expect(await opens(id, new URL(sent.link).hash.slice(1))).toBe(200);
    expect(recipients()).not.toContain(OLD);
  });
  test('the guest\'s data keeps working through the new link: result, feedback, drafts', async () => {
    const { id } = await guestEssay();
    await change(id, { email: NEW, revision: 0, requestId: 'c-data' });
    const fresh = new URL(email.sendTeacherRecoveryEmail.mock.calls[0][0].link).hash.slice(1);
    for (const suffix of ['', 'presentation', 'drafts']) {
      expect({ suffix, status: (await request(app).get(`/api/guest/submissions/${id}/${suffix}`).set('X-Guest-Token', fresh)).status }).toEqual({ suffix, status: 200 });
    }
  });
  test('box unticked: no email at all, the links are still revoked, the teacher can send one later', async () => {
    const { id, ownToken } = await guestEssay();
    const res = await change(id, { email: NEW, revision: 0, requestId: 'c-2', sendLink: false });
    expect(res.body.data).toMatchObject({ changed: true, newLink: 'skipped' });
    expect(email.sendTeacherRecoveryEmail).not.toHaveBeenCalled();
    expect(await opens(id, ownToken)).toBe(410);
    const later = await request(app).post(`/api/submissions/${id}/guest-access/recovery-link`).set('Authorization', `Bearer ${tokenTeacher}`).send();
    expect(later.status).toBe(200);
    expect(email.sendTeacherRecoveryEmail.mock.calls[0][0].to).toBe(NEW);
  });
  test('the new link could not be sent (address limit): the change stands, the answer says so', async () => {
    const { id } = await guestEssay();
    email.sendTeacherRecoveryEmail.mockImplementationOnce(async () => ({ success: false }));
    const res = await change(id, { email: NEW, revision: 0, requestId: 'c-fail' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ changed: true, newLink: 'failed' });
    expect((await stored(id)).guest.normalizedEmail).toBe(NEW);
  });
  test('a recovery-portal session of the old address no longer opens it; one of the new address does', async () => {
    const { id } = await guestEssay();
    const oldSession = await portalSession(OLD);
    const read = session => request(app).get(`/api/guest/submissions/${id}/presentation`).set('X-Recovery-Session', session);
    expect((await read(oldSession)).status).toBe(200);
    await change(id, { email: NEW, revision: 0, requestId: 'c-portal', sendLink: false });
    expect((await read(oldSession)).status).toBe(404);
    expect((await read(await portalSession(NEW))).status).toBe(200);
    // other submissions of the old address are untouched (only this submission's tokens are revoked)
    const elsewhere = await guestEssay(second, OLD);
    expect((await request(app).get(`/api/guest/submissions/${elsewhere.id}/presentation`).set('X-Recovery-Session', oldSession)).status).toBe(200);
    expect(await opens(elsewhere.id, elsewhere.ownToken)).toBe(200);
  });
  test('the same address (any case, spaces): nothing changes, nothing is sent, the links keep working', async () => {
    const { id, ownToken } = await guestEssay();
    const res = await change(id, { email: ` ${OLD.toUpperCase()} `, revision: 0, requestId: 'c-same' });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ changed: false, email: OLD, emailMasked: 'j***@example.com', revision: 0 });
    expect(await opens(id, ownToken)).toBe(200);
    expect(email.sendTeacherRecoveryEmail).not.toHaveBeenCalled();
    expect(await SubmissionEmailChange.countDocuments()).toBe(0);
  });
  test('the same request id again (a double click): the same answer, one email, one audit record', async () => {
    const { id } = await guestEssay();
    const first = await change(id, { email: NEW, revision: 0, requestId: 'c-dup' });
    const again = await change(id, { email: NEW, revision: 0, requestId: 'c-dup' });
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual(first.body.data);
    expect(email.sendTeacherRecoveryEmail).toHaveBeenCalledTimes(1);
    expect(await SubmissionEmailChange.countDocuments()).toBe(1);
  });
  test('two changes at the same moment with the same revision: one wins, the other is a conflict', async () => {
    const { id } = await guestEssay();
    const answers = await Promise.all([['a', 'one@example.com'], ['b', 'two@example.com']].map(([key, address]) => change(id, { email: address, revision: 0, requestId: key, sendLink: false })));
    expect(answers.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await stored(id)).guest.emailRevision).toBe(1);
  });
  test('a stale revision: 409 with the current address and revision, nothing changed', async () => {
    const { id } = await guestEssay();
    await change(id, { email: NEW, revision: 0, requestId: 'c-first', sendLink: false });
    const stale = await change(id, { email: 'other.one@example.com', revision: 0, requestId: 'c-stale' });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'REVISION_CONFLICT', data: { email: NEW, revision: 1 } });
    expect((await stored(id)).guest.normalizedEmail).toBe(NEW);
  });
  test('changed and changed back (A to B to A): a client still on revision 0 is refused, although the address looks the same', async () => {
    const { id } = await guestEssay();
    await change(id, { email: NEW, revision: 0, requestId: 'aba-1', sendLink: false });
    await change(id, { email: OLD, revision: 1, requestId: 'aba-2', sendLink: false });
    const stale = await change(id, { email: 'third.one@example.com', revision: 0, requestId: 'aba-3', sendLink: false });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'REVISION_CONFLICT', data: { email: OLD, revision: 2 } });
  });
  test('an audit record without any email; logs without any email', async () => {
    const { id } = await guestEssay();
    await change(id, { email: NEW, revision: 0, requestId: 'c-audit' });
    const record = await SubmissionEmailChange.findOne({ submissionId: id }).lean();
    expect(record).toMatchObject({ teacherId: teacher._id, assignmentId: assignment._id, classId: klass._id, requestId: 'c-audit', sourceKind: 'essay',
      revoked: { submitLink: true, resultLink: false, recoveryLinks: 0 }, newLink: 'sent' });
    expect(JSON.stringify(record)).not.toMatch(/@/u);
    expect(logged.join('\n')).not.toMatch(/jane\.(typo|student)@example\.com/u);
  });
  test('similarity: the essay\'s fingerprint follows the new owner key', async () => {
    process.env.SIMILARITY_ENABLED = 'true';
    const { id } = await guestEssay();
    const fileId = (await Submission.findById(id).lean()).files[0];
    const text = 'one two three four five six seven eight nine ten';
    await Submission.updateOne({ _id: id }, { $set: { ocrPages: [{ fileId, fileOrder: 0, pageIndex: 0, pageNumber: 1, text,
      words: text.split(' ').map((w, i) => ({ id: `w${i}`, text: w, page: 1 })) }] } });
    await require('../src/services/similarity/internal.service').indexSubmission(id);
    const before = (await SimilarityFingerprint.findOne({ submissionId: id }).lean())?.ownerKey;
    await change(id, { email: NEW, revision: 0, requestId: 'c-sim', sendLink: false });
    const after = (await SimilarityFingerprint.findOne({ submissionId: id }).lean())?.ownerKey;
    expect(before).toMatch(/^guest:/u);
    expect(after).toMatch(/^guest:/u);
    expect(after).not.toBe(before);
  });
});

describe('refused, with a clear code', () => {
  test('validation: missing, not a string, malformed, too long; revision and request id required', async () => {
    const { id } = await guestEssay();
    for (const value of [undefined, null, 42, '', '   ', 'no-at-sign', 'a@b', 'two@@example.com', `${'a'.repeat(250)}@example.com`, 'x..y@example.com']) {
      const res = await change(id, { email: value, revision: 0, requestId: 'v' });
      expect({ value, status: res.status, code: res.body.code }).toEqual({ value, status: 400, code: 'INVALID_EMAIL' });
    }
    expect((await change(id, { email: NEW, requestId: 'v' })).status).toBe(400);
    expect((await change(id, { email: NEW, revision: -1, requestId: 'v' })).status).toBe(400);
    expect((await change(id, { email: NEW, revision: 0 })).status).toBe(400);
    expect((await change(id, { email: NEW, revision: 0, requestId: 'bad id with spaces' })).status).toBe(400);
    expect((await change(id, { email: NEW, revision: 0, requestId: 'v', sendLink: 'yes' })).status).toBe(400);
    expect((await stored(id)).guest.normalizedEmail).toBe(OLD);
  });
  test('the address of a Rubrilo account (student or teacher): 409 ACCOUNT_EMAIL, nothing moved', async () => {
    const { id, ownToken } = await guestEssay();
    for (const [index, address] of [studentUser.email, other.email].entries()) {
      const res = await change(id, { email: address, revision: 0, requestId: `acct-${index}` });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'ACCOUNT_EMAIL', message: expect.stringMatching(/belongs to a Rubrilo account/u) });
    }
    expect((await stored(id)).guest.normalizedEmail).toBe(OLD);
    expect(await opens(id, ownToken)).toBe(200);
  });
  test('another guest submission of the same assignment has it: 409 EMAIL_IN_USE; one in another assignment is fine', async () => {
    const { id } = await guestEssay();
    await guestEssay(assignment, 'someone.else@example.com');
    expect((await change(id, { email: 'someone.else@example.com', revision: 0, requestId: 'dup-1' })).body.code).toBe('EMAIL_IN_USE');
    await guestEssay(second, 'in.other.assignment@example.com');
    expect((await change(id, { email: 'in.other.assignment@example.com', revision: 0, requestId: 'dup-2', sendLink: false })).status).toBe(200);
  });
  test('the address is also used by a guest in another assignment of this class: allowed, and the answer says so (a repeat too)', async () => {
    const { id } = await guestEssay();
    await guestEssay(second, NEW);
    const body = { email: NEW, revision: 0, requestId: 'c-class' };
    expect((await change(id, body)).body.data).toMatchObject({ changed: true, usedElsewhereInClass: true });
    expect((await change(id, body)).body.data).toMatchObject({ changed: true, usedElsewhereInClass: true });
  });
  test('a guest with the address in another class is never mentioned', async () => {
    const elsewhere = await Class.create({ name: 'Other class', teacher: other._id, joinCode: 'GE-' + crypto.randomUUID().slice(0, 6) });
    const theirs = await Assignment.create({ title: 'Theirs', class: elsewhere._id, teacher: other._id, instructions: 'Write.',
      qrToken: `qr-${crypto.randomUUID()}`, allowGuestSubmission: true });
    const { id } = await guestEssay();
    await guestEssay(theirs, NEW);
    expect((await change(id, { email: NEW, revision: 0, requestId: 'c-other' })).body.data.usedElsewhereInClass).toBe(false);
  });
  test('a registered student\'s submission: 409 REGISTERED_ACCOUNT (the account email never changes here)', async () => {
    const sub = await Submission.create({ student: studentUser._id, assignment: assignment._id, class: klass._id, status: 'submitted', submittedAt: new Date(), files: [] });
    const res = await change(sub._id, { email: NEW, revision: 0, requestId: 'reg' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('REGISTERED_ACCOUNT');
    expect((await User.findById(studentUser._id).lean()).email).toBe('account2@example.com');
  });
  test('guest access revoked by the teacher: 409 GUEST_ACCESS_REVOKED', async () => {
    const { id } = await guestEssay();
    await Submission.updateOne({ _id: id }, { $set: { 'guest.revokedAt': new Date() } });
    expect((await change(id, { email: NEW, revision: 0, requestId: 'rev' })).body.code).toBe('GUEST_ACCESS_REVOKED');
  });
  test('an email to the address is being sent right now: 409 EMAIL_SENDING (it would go to the old address)', async () => {
    const { id } = await guestEssay();
    await Submission.updateOne({ _id: id }, { $set: { 'guest.resultEmailLeaseUntil': new Date(Date.now() + 60000) } });
    expect((await change(id, { email: NEW, revision: 0, requestId: 'send-1' })).body.code).toBe('EMAIL_SENDING');
    await Submission.updateOne({ _id: id }, { $set: { 'guest.resultEmailLeaseUntil': new Date(Date.now() - 1000),
      teacherUpload: { uploadedBy: teacher._id, batchId: 'b', uploadedAt: new Date(), email: { status: 'sending', leaseUntil: new Date(Date.now() + 60000) } } } });
    expect((await change(id, { email: NEW, revision: 0, requestId: 'send-2' })).body.code).toBe('EMAIL_SENDING');
    await Submission.updateOne({ _id: id }, { $set: { 'teacherUpload.email.status': 'queued' } });
    expect((await change(id, { email: NEW, revision: 0, requestId: 'send-3', sendLink: false })).status).toBe(200);
  });
  test('404 for another teacher, a student, an unknown id and a bad id; 401 without sign-in', async () => {
    const { id } = await guestEssay();
    const body = { email: NEW, revision: 0, requestId: 'who' };
    expect((await change(id, body, tokenOther)).status).toBe(404);
    expect((await change(id, body, tokenStudent)).status).toBe(404);
    expect((await change('0123456789abcdef01234567', body)).status).toBe(404);
    expect((await change('nope', body)).status).toBe(404);
    expect((await request(app).patch(`/api/submissions/${id}/guest-email`).send(body)).status).toBe(401);
    expect((await stored(id)).guest.normalizedEmail).toBe(OLD);
  });
  test('the per-teacher limit: 20 changes per 15 minutes, then 429', async () => {
    const { id } = await guestEssay();
    let last;
    for (let i = 0; i < 21; i++) last = await change(id, { email: `limit${i}@example.com`, revision: 0, requestId: `lim-${i}` });
    expect(last.status).toBe(429);
  });
});

describe('a guest speaking submission', () => {
  test('the same change: its speaking page link stops, the fresh link opens the speaking page', async () => {
    process.env.AUDIO_STT_ENABLED = 'true';
    try {
      const speaking = await Assignment.create({ title: 'Describe your town', writingType: 'speaking', resourceType: 'speaking', class: klass._id,
        teacher: teacher._id, qrToken: `qr-${crypto.randomUUID()}`, allowGuestSubmission: true, speaking: { maxRecordingSeconds: null, rubricRef: null } });
      const own = access.issueToken();
      const sub = await Submission.create({ submissionMode: 'guest', guest: { displayName: 'Jane', normalizedEmail: OLD, accessHash: own.accessHash, expiresAt: own.expiresAt },
        assignment: speaking._id, class: klass._id, sourceKind: 'audio', status: 'submitted', submittedAt: new Date(), files: [] });
      const read = token => request(app).get(`/api/guest/speaking/submissions/${sub._id}`).set('X-Guest-Token', token);
      const before = (await read(own.token)).status;
      const res = await change(sub._id, { email: NEW, revision: 0, requestId: 'sp' });
      expect(res.body.data).toMatchObject({ changed: true, newLink: 'sent', revoked: { submitLink: true } });
      expect(before).toBe(200);
      expect((await read(own.token)).status).toBe(404);   // the speaking guest routes answer every refused link with the same 404
      const link = new URL(email.sendTeacherRecoveryEmail.mock.calls[0][0].link);
      expect(link.pathname).toBe(`/guest/speaking/${sub._id}`);
      expect((await SubmissionEmailChange.findOne({ submissionId: sub._id }).lean()).sourceKind).toBe('audio');
    } finally { delete process.env.AUDIO_STT_ENABLED; }
  });
});

describe('GET the current state (for the edit control on both pages)', () => {
  const state = (id, token = tokenTeacher) => request(app).get(`/api/submissions/${id}/guest-email`).set('Authorization', `Bearer ${token}`);
  test('a guest: editable, its address and revision; after a change, the new ones', async () => {
    const { id } = await guestEssay();
    expect((await state(id)).body.data).toEqual({ editable: true, reason: null, email: OLD, emailMasked: 'j***@example.com', revision: 0 });
    await change(id, { email: NEW, revision: 0, requestId: 'st', sendLink: false });
    const res = await state(id);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body.data).toEqual({ editable: true, reason: null, email: NEW, emailMasked: 'j***@example.com', revision: 1 });
  });
  test('a registered student: not editable (account email), no address in the answer; revoked guest access: not editable', async () => {
    const sub = await Submission.create({ student: studentUser._id, assignment: assignment._id, class: klass._id, status: 'submitted', submittedAt: new Date(), files: [] });
    expect((await state(sub._id)).body.data).toEqual({ editable: false, reason: 'registered', email: null, emailMasked: null, revision: 0 });
    const { id } = await guestEssay();
    await Submission.updateOne({ _id: id }, { $set: { 'guest.revokedAt': new Date() } });
    expect((await state(id)).body.data).toMatchObject({ editable: false, reason: 'revoked' });
  });
  test('404 for another teacher, a student and an unknown id', async () => {
    const { id } = await guestEssay();
    expect((await state(id, tokenOther)).status).toBe(404);
    expect((await state(id, tokenStudent)).status).toBe(404);
    expect((await state('0123456789abcdef01234567')).status).toBe(404);
  });
});

test('the route has the per-user mutation limit (source check)', () => {
  const routes = fs.readFileSync(path.join(__dirname, '../src/routes/submission.routes.js'), 'utf8');
  expect(routes).toMatch(/router\.patch\('\/:submissionId\/guest-email', verifyJwtToken, guestEmailLimiter, require\('\.\.\/controllers\/guestEmail\.controller'\)\.change\);/);
});
