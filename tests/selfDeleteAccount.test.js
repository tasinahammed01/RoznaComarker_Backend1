'use strict';
// Bug 2: "Delete Account" on the profile pages did nothing (the button had no action and no server route existed). Approved: a soft delete
// the account owner starts (selfDeletion.service.js, GET/POST /api/users/me/deletion), with the same "removed" status an admin sets
// (accountStatus.service.js): the account is disabled, its sessions are refused, it is audited and an admin can restore it. Submissions,
// grades, the wallet and audit logs are kept. A teacher with active classes or a paid subscription that still renews is refused, with the
// counts. The same email cannot start a new account while the removed one exists. Confirmed by typing DELETE.
// Firebase Admin is a mock: no real account is touched. Synthetic people only.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.NODE_ENV = 'test';

const mockFirebase = { updateUser: jest.fn(async () => ({})), revokeRefreshTokens: jest.fn(async () => undefined), verifyIdToken: jest.fn() };
jest.mock('../src/config/firebase', () => ({ auth: () => mockFirebase }));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const CreditWallet = require('../src/models/CreditWallet');
const AdminAuditLog = require('../src/models/AdminAuditLog');
const { BLOCKED_MESSAGE } = require('../src/constants/accountStatus');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');

const tokenFor = (user, secondsAgo = 5) => jwt.sign({ id: String(user._id), firebaseUid: user.firebaseUid, role: user.role,
  iat: Math.floor(Date.now() / 1000) - secondsAgo }, process.env.JWT_SECRET, { expiresIn: '1h' });
const bearer = token => ({ Authorization: `Bearer ${token}` });

describe('self-service account deletion (soft)', () => {
  let admin; let teacher; let student; let klass; let assignment; let submission;
  const check = (user) => request(app).get('/api/users/me/deletion').set(bearer(tokenFor(user)));
  const remove = (user, body = {}) => request(app).post('/api/users/me/deletion').set(bearer(tokenFor(user)))
    .send({ confirm: 'DELETE', requestId: 'self-delete-0001', ...body });
  const me = (user, secondsAgo = 5) => request(app).get('/api/users/me').set(bearer(tokenFor(user, secondsAgo)));
  const kept = async () => ({ submissions: await Submission.find().sort({ _id: 1 }).lean(), feedback: await SubmissionFeedback.find().sort({ _id: 1 }).lean(),
    classes: await Class.find().sort({ _id: 1 }).lean(), assignments: await Assignment.find().sort({ _id: 1 }).lean(),
    wallets: await CreditWallet.find().sort({ _id: 1 }).lean() });
  /** The sign-in middleware with a Firebase identity (as POST /api/auth/login). */
  const signIn = async decoded => {
    const { verifyFirebaseToken } = require('../src/middlewares/firebaseAuth.middleware');
    mockFirebase.verifyIdToken.mockResolvedValueOnce({ email_verified: true, firebase: { sign_in_provider: 'password' }, ...decoded });
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }; const next = jest.fn(); const req = { headers: { authorization: 'Bearer id-token' } };
    await verifyFirebaseToken(req, res, next);
    return { status: res.status.mock.calls[0]?.[0] || (next.mock.calls.length ? 200 : null), body: res.json.mock.calls[0]?.[0], user: req.user || null };
  };

  beforeAll(connectInMemoryMongo);
  afterAll(disconnectInMemoryMongo);
  beforeEach(async () => {
    await clearDatabase();
    await seedTestPlans();
    jest.clearAllMocks();
    mockFirebase.updateUser.mockImplementation(async () => ({}));
    mockFirebase.revokeRefreshTokens.mockImplementation(async () => undefined);
    admin = await User.create({ firebaseUid: 'sd-admin', email: 'sd-admin@example.com', role: 'admin', displayName: 'Admin' });
    teacher = await User.create({ firebaseUid: 'sd-teacher', email: 'sd-teacher@example.com', role: 'teacher', displayName: 'Ms Teacher' });
    student = await User.create({ firebaseUid: 'sd-student', email: 'ana.lima@example.com', role: 'student', displayName: 'Ana Lima' });
    klass = await Class.create({ name: 'Writing 7B', teacher: teacher._id, joinCode: 'SD7B' });
    assignment = await Assignment.create({ title: 'My town', class: klass._id, teacher: teacher._id, qrToken: 'sd-qr', resourceType: 'essay' });
    submission = await Submission.create({ class: klass._id, assignment: assignment._id, student: student._id, status: 'submitted', submittedAt: new Date() });
    await SubmissionFeedback.create({ submissionId: submission._id, classId: klass._id, studentId: student._id, teacherId: teacher._id,
      assignmentId: assignment._id, overallScore: 72, grade: 'B' }).catch(() => {});
    await CreditWallet.create({ userId: student._id, ownerType: 'personal', availableCredits: 7 }).catch(() => {});
  });

  test('reproduction: a student deletes their own account; it is removed, signed out everywhere, audited, and the work is kept', async () => {
    const before = await kept();
    const res = await remove(student);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { removed: true } });
    const doc = await User.findById(student._id).lean();
    expect(doc).toMatchObject({ accountStatus: 'removed', isActive: false });
    expect(doc.sessionsRevokedAt).toBeInstanceOf(Date);
    expect(doc.statusChange).toMatchObject({ from: 'active', to: 'removed', requestId: 'self-delete-0001' });
    expect(String(doc.statusChange.by)).toBe(String(student._id));
    expect(mockFirebase.updateUser).toHaveBeenCalledWith('sd-student', { disabled: true });
    expect(mockFirebase.revokeRefreshTokens).toHaveBeenCalledWith('sd-student');
    const audit = await AdminAuditLog.find({ targetId: String(student._id) }).lean();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'USER_SELF_REMOVED', targetType: 'User', before: { accountStatus: 'active' }, after: { accountStatus: 'removed' } });
    expect(String(audit[0].adminUserId)).toBe(String(student._id));
    expect(await kept()).toEqual(before);                                   // submissions, grades, classes, wallet: unchanged
    const after = await me(student);                                        // the old session is refused
    expect(after.status).toBe(403);
    expect(after.body).toMatchObject({ code: 'ACCOUNT_INACTIVE', message: BLOCKED_MESSAGE });
    expect(await signIn({ uid: 'sd-student', email: 'ana.lima@example.com' })).toMatchObject({ status: 403, body: { code: 'ACCOUNT_INACTIVE' } });
  });

  test('without the typed DELETE nothing changes', async () => {
    for (const confirm of [undefined, '', 'delete me', 'yes']) {
      const res = await request(app).post('/api/users/me/deletion').set(bearer(tokenFor(student)))
        .send({ requestId: 'self-delete-0002', ...(confirm === undefined ? {} : { confirm }) });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ success: false, code: 'CONFIRMATION_REQUIRED' });
    }
    expect(await User.findById(student._id).lean()).toMatchObject({ isActive: true });
    expect(mockFirebase.updateUser).not.toHaveBeenCalled();
    expect(await AdminAuditLog.countDocuments()).toBe(0);
  });

  test('a teacher with active classes and a renewing subscription is refused with the counts; nothing changes', async () => {
    await Class.create({ name: 'Writing 8A', teacher: teacher._id, joinCode: 'SD8A' });
    await Class.create({ name: 'Old class', teacher: teacher._id, joinCode: 'SDOLD', status: 'archived' });
    await User.updateOne({ _id: teacher._id }, { $set: { stripeSubscriptionId: 'sub_sd', stripeSubscriptionStatus: 'active', stripeCancelAtPeriodEnd: false } });
    const state = await check(teacher);
    expect(state.status).toBe(200);
    expect(state.body.data).toEqual({ allowed: false, role: 'teacher', blockers: { activeClasses: 2, paidSubscription: true }, confirmWord: 'DELETE' });
    const before = await kept();
    const res = await remove(teacher);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'ACCOUNT_DELETE_BLOCKED', blockers: { activeClasses: 2, paidSubscription: true } });
    expect(res.body.message).toBe('Archive your 2 active classes and cancel your subscription before deleting your account.');
    expect(await User.findById(teacher._id).lean()).toMatchObject({ isActive: true });
    expect(mockFirebase.updateUser).not.toHaveBeenCalled();
    expect(await AdminAuditLog.countDocuments()).toBe(0);
    expect(await kept()).toEqual(before);
  });

  test('after archiving the classes and switching off renewal (cancel at period end) the teacher can delete; classes and work are kept', async () => {
    await Class.updateMany({ teacher: teacher._id }, { $set: { status: 'archived' } });
    await User.updateOne({ _id: teacher._id }, { $set: { stripeSubscriptionId: 'sub_sd', stripeSubscriptionStatus: 'active', stripeCancelAtPeriodEnd: true } });
    expect((await check(teacher)).body.data).toEqual({ allowed: true, role: 'teacher', blockers: { activeClasses: 0, paidSubscription: false }, confirmWord: 'DELETE' });
    const before = await kept();
    expect((await remove(teacher)).status).toBe(200);
    expect(await User.findById(teacher._id).lean()).toMatchObject({ accountStatus: 'removed', isActive: false });
    expect(await kept()).toEqual(before);
  });

  test.each([
    ['PayPal ACTIVE', { paypalSubscriptionId: 'I-SD', paypalSubscriptionStatus: 'ACTIVE' }, true],
    ['PayPal SUSPENDED (payment issue)', { paypalSubscriptionId: 'I-SD', paypalSubscriptionStatus: 'SUSPENDED' }, true],
    ['PayPal CANCELLED', { paypalSubscriptionId: 'I-SD', paypalSubscriptionStatus: 'CANCELLED' }, false],
    ['Stripe past_due', { stripeSubscriptionId: 'sub_sd', stripeSubscriptionStatus: 'past_due' }, true],
    ['Stripe canceled', { stripeSubscriptionId: 'sub_sd', stripeSubscriptionStatus: 'canceled' }, false],
    ['no subscription', {}, false]
  ])('subscription: %s', async (_name, fields, blocks) => {
    await User.updateOne({ _id: student._id }, { $set: fields });
    expect((await check(student)).body.data).toMatchObject({ allowed: !blocks, blockers: { activeClasses: 0, paidSubscription: blocks } });
  });

  test('an admin account cannot delete itself here', async () => {
    expect((await check(admin)).body.data).toMatchObject({ allowed: false, role: 'admin' });
    const res = await remove(admin);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'ADMIN_CANNOT_SELF_DELETE' });
    expect(await User.findById(admin._id).lean()).toMatchObject({ isActive: true });
  });

  test('signed out: 401, nothing changes', async () => {
    expect((await request(app).get('/api/users/me/deletion')).status).toBe(401);
    expect((await request(app).post('/api/users/me/deletion').send({ confirm: 'DELETE', requestId: 'self-delete-0003' })).status).toBe(401);
  });

  test('the same email cannot start a new account while the removed one exists; no account is created', async () => {
    await remove(student);
    const count = await User.countDocuments();
    const fresh = await signIn({ uid: 'brand-new-firebase-uid', email: 'Ana.Lima@example.com' });
    expect(fresh).toMatchObject({ status: 403, body: { success: false, code: 'ACCOUNT_INACTIVE', message: BLOCKED_MESSAGE } });
    expect(await User.countDocuments()).toBe(count);
    expect(await User.exists({ firebaseUid: 'brand-new-firebase-uid' })).toBeNull();
    // Another email still signs up as before.
    expect(await signIn({ uid: 'other-new-uid', email: 'someone.else@example.com' })).toMatchObject({ status: 200 });
    expect(await User.exists({ firebaseUid: 'other-new-uid' })).not.toBeNull();
  });

  test('an admin can restore a self-deleted account; it signs in again', async () => {
    await remove(student);
    const restore = await request(app).post(`/api/admin/users/${student._id}/restore`).set(bearer(tokenFor(admin))).send({ requestId: 'restore-0001' });
    expect(restore.status).toBe(200);
    expect(await User.findById(student._id).lean()).toMatchObject({ accountStatus: 'active', isActive: true });
    expect(await signIn({ uid: 'sd-student', email: 'ana.lima@example.com' })).toMatchObject({ status: 200 });
    expect((await me(await User.findById(student._id).lean(), 0)).status).toBe(200);   // a new session (issued after the removal)
  });

  test('Firebase cannot be reached: the account is still removed and refused by the server; the audit notes it', async () => {
    mockFirebase.updateUser.mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'app/network-error' }));
    const res = await remove(student);
    expect(res.status).toBe(200);
    expect(await User.findById(student._id).lean()).toMatchObject({ accountStatus: 'removed', isActive: false });
    expect((await me(student)).status).toBe(403);
    expect((await AdminAuditLog.findOne({ targetId: String(student._id) }).lean()).note).toBe('firebase: failed');
  });

  test('a second request after the removal (double click, lost answer) is refused as an inactive account and changes nothing', async () => {
    expect((await remove(student)).status).toBe(200);
    const again = await remove(student);
    expect(again.status).toBe(403);
    expect(again.body).toMatchObject({ code: 'ACCOUNT_INACTIVE' });
    expect(await AdminAuditLog.countDocuments({ targetId: String(student._id) })).toBe(1);
  });
});
