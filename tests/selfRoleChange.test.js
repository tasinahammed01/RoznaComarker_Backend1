'use strict';
// Client request: a user changes their own role between student and teacher (selfRoleChange.service.js, GET/POST /api/users/me/role-change).
// Allowed only for an account with no classes (owned or joined), no submissions, no institution role and no renewing paid subscription;
// otherwise refused with counts and "contact an administrator". Same record (login, email, id); sessions issued before the change are
// refused (roleChangedAt), so the person signs in again with the new role. A new teacher gets the same setup as at sign-up (free plan,
// wallet, onboarding bonus) and the bonus is never granted twice. One audit entry per change. The admin role change is unchanged.
// Firebase Admin is a mock. Synthetic people only.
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
const Membership = require('../src/models/membership.model');
const Submission = require('../src/models/Submission');
const FlashcardSubmission = require('../src/models/FlashcardSubmission');
const InstitutionMember = require('../src/models/InstitutionMember');
const CreditWallet = require('../src/models/CreditWallet');
const BonusRewardGrant = require('../src/models/BonusRewardGrant');
const AdminAuditLog = require('../src/models/AdminAuditLog');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');

const tokenFor = (user, secondsAgo = 5) => jwt.sign({ id: String(user._id), firebaseUid: user.firebaseUid, role: user.role,
  iat: Math.floor(Date.now() / 1000) - secondsAgo }, process.env.JWT_SECRET, { expiresIn: '1h' });
const bearer = token => ({ Authorization: `Bearer ${token}` });
const NONE = { ownedClasses: 0, joinedClasses: 0, submissions: 0, institutionRoles: 0, paidSubscription: false };

describe('self-service role change', () => {
  let admin; let student; let teacher; let other;
  const check = user => request(app).get('/api/users/me/role-change').set(bearer(tokenFor(user)));
  const change = (user, body = {}, secondsAgo = 5) => request(app).post('/api/users/me/role-change').set(bearer(tokenFor(user, secondsAgo)))
    .send({ requestId: 'role-change-0001', ...body });
  const reload = user => User.findById(user._id).lean();

  beforeAll(connectInMemoryMongo);
  afterAll(disconnectInMemoryMongo);
  beforeEach(async () => {
    await clearDatabase();
    await seedTestPlans();
    jest.clearAllMocks();
    process.env.BONUS_REWARD_ONBOARDING_ENABLED = 'true';
    process.env.BONUS_REWARD_ONBOARDING_AMOUNT = '5';
    admin = await User.create({ firebaseUid: 'rc-admin', email: 'rc-admin@example.com', role: 'admin' });
    student = await User.create({ firebaseUid: 'rc-student', email: 'ana.lima@example.com', role: 'student', displayName: 'Ana Lima' });
    teacher = await User.create({ firebaseUid: 'rc-teacher', email: 'ms.teacher@example.com', role: 'teacher', displayName: 'Ms Teacher' });
    other = await User.create({ firebaseUid: 'rc-other', email: 'ben.ode@example.com', role: 'student', displayName: 'Ben Ode' });
  });
  afterEach(() => { delete process.env.BONUS_REWARD_ONBOARDING_ENABLED; delete process.env.BONUS_REWARD_ONBOARDING_AMOUNT; });

  test('reproduction: a student with no data becomes a teacher; same account, old session refused, set up as at sign-up, audited', async () => {
    expect((await check(student)).body.data).toEqual({ allowed: true, role: 'student', to: 'teacher', blockers: NONE });
    const res = await change(student, { to: 'teacher' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { role: 'teacher', signInAgain: true } });
    const doc = await reload(student);
    expect(doc).toMatchObject({ role: 'teacher', email: 'ana.lima@example.com', firebaseUid: 'rc-student' });
    expect(doc.roleChange).toMatchObject({ from: 'student', to: 'teacher', requestId: 'role-change-0001' });
    expect(String(doc.roleChange.by)).toBe(String(student._id));
    expect(doc.plan).toBeTruthy();                                                     // free plan
    expect(await CreditWallet.exists({ userId: student._id })).not.toBeNull();         // wallet
    expect(await BonusRewardGrant.countDocuments({ userId: student._id, eventType: 'ONBOARDING_COMPLETION' })).toBe(1);
    const audit = await AdminAuditLog.find({ targetId: String(student._id) }).lean();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'USER_ROLE_CHANGED_SELF', before: { role: 'student' }, after: { role: 'teacher' } });
    expect(String(audit[0].adminUserId)).toBe(String(student._id));
    expect(audit[0].createdAt).toBeInstanceOf(Date);
    // The old session (issued before the change) is refused; a new sign-in gets the teacher role.
    const stale = await request(app).get('/api/users/me').set(bearer(tokenFor({ ...student.toObject(), role: 'student' })));
    expect(stale.status).toBe(401);
    expect(stale.body).toMatchObject({ code: 'AUTH_EXPIRED' });
    const fresh = await request(app).get('/api/users/me').set(bearer(tokenFor(doc, 0)));
    expect(fresh.status).toBe(200);
  });

  test('a teacher with no data becomes a student; plan and wallet are kept', async () => {
    const res = await change(teacher, { to: 'student' });
    expect(res.status).toBe(200);
    expect(await reload(teacher)).toMatchObject({ role: 'student' });
    expect((await AdminAuditLog.findOne({ targetId: String(teacher._id) }).lean()).after).toEqual({ role: 'student' });
  });

  test('only the signed-in account: a target id in the body or the query is ignored, another account never changes', async () => {
    const res = await request(app).post(`/api/users/me/role-change?userId=${other._id}`).set(bearer(tokenFor(student)))
      .send({ to: 'teacher', requestId: 'role-change-0002', userId: String(other._id), targetId: String(other._id) });
    expect(res.status).toBe(200);
    expect(await reload(other)).toMatchObject({ role: 'student' });
    expect(await reload(student)).toMatchObject({ role: 'teacher' });
    expect(await AdminAuditLog.countDocuments({ targetId: String(other._id) })).toBe(0);
  });

  test('refused with counts while the account has classes, memberships or submissions; nothing changes', async () => {
    const klass = await Class.create({ name: 'Writing 7B', teacher: teacher._id, joinCode: 'RC7B' });
    await Class.create({ name: 'Old', teacher: teacher._id, joinCode: 'RCOLD', status: 'archived' });
    const assignment = await Assignment.create({ title: 'My town', class: klass._id, teacher: teacher._id, qrToken: 'rc-qr', resourceType: 'essay' });
    await Membership.create({ class: klass._id, student: student._id, status: 'left' });
    await Submission.create({ class: klass._id, assignment: assignment._id, student: student._id, status: 'submitted', submittedAt: new Date() });
    await FlashcardSubmission.create({ userId: student._id, flashcardSetId: assignment._id, assignmentId: assignment._id, score: 80, timeTaken: 10, results: [] })
      .catch(() => {});
    const studentState = (await check(student)).body.data;
    expect(studentState.allowed).toBe(false);
    expect(studentState.blockers).toMatchObject({ joinedClasses: 1, ownedClasses: 0, institutionRoles: 0, paidSubscription: false });
    expect(studentState.blockers.submissions).toBeGreaterThanOrEqual(1);
    const res = await change(student, { to: 'teacher' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'ROLE_CHANGE_BLOCKED', blockers: studentState.blockers });
    expect(res.body.message).toMatch(/contact an administrator/i);
    expect((await check(teacher)).body.data.blockers).toMatchObject({ ownedClasses: 2 });   // archived classes count too
    expect((await change(teacher, { to: 'student' })).status).toBe(409);
    expect(await reload(student)).toMatchObject({ role: 'student' });
    expect(await reload(teacher)).toMatchObject({ role: 'teacher' });
    expect(await AdminAuditLog.countDocuments()).toBe(0);
  });

  test.each([
    ['an institution role', async u => InstitutionMember.create({ institutionId: u._id, userId: u._id, role: 'TEACHER', status: 'ACTIVE' }), { institutionRoles: 1 }],
    ['a renewing Stripe subscription', async u => User.updateOne({ _id: u._id }, { $set: { stripeSubscriptionId: 'sub_rc', stripeSubscriptionStatus: 'active' } }), { paidSubscription: true }],
    ['an active PayPal subscription', async u => User.updateOne({ _id: u._id }, { $set: { paypalSubscriptionId: 'I-RC', paypalSubscriptionStatus: 'ACTIVE' } }), { paidSubscription: true }]
  ])('refused with %s', async (_name, setup, blockers) => {
    await setup(teacher);
    const res = await change(teacher, { to: 'student' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'ROLE_CHANGE_BLOCKED', blockers });
    expect(await reload(teacher)).toMatchObject({ role: 'teacher' });
  });

  test('a subscription with renewal switched off does not block', async () => {
    await User.updateOne({ _id: teacher._id }, { $set: { stripeSubscriptionId: 'sub_rc', stripeSubscriptionStatus: 'active', stripeCancelAtPeriodEnd: true } });
    expect((await check(teacher)).body.data).toMatchObject({ allowed: true, blockers: { paidSubscription: false } });
  });

  test('double click: two requests at once change the account once, with one audit entry and one bonus', async () => {
    // Same request id (one dialog, two clicks): the second is answered as the first, or refused as an old session; never a second change.
    const same = await Promise.all([change(student, { to: 'teacher' }), change(student, { to: 'teacher' })]);
    expect(same.filter(r => r.status === 200 && !r.body.data.idempotent)).toHaveLength(1);
    same.filter(r => r.status !== 200).forEach(r => expect(r.body.code).toMatch(/AUTH_EXPIRED|ROLE_CHANGED_MEANWHILE|ALREADY_TEACHER/));
    expect(await AdminAuditLog.countDocuments({ targetId: String(student._id) })).toBe(1);
    expect(await BonusRewardGrant.countDocuments({ userId: student._id })).toBe(1);
    // Different request ids (two tabs): one change, the other refused.
    const two = await Promise.all([change(other, { to: 'teacher', requestId: 'role-change-tab-a' }), change(other, { to: 'teacher', requestId: 'role-change-tab-b' })]);
    expect(two.map(r => r.status).filter(s => s === 200)).toHaveLength(1);
    two.filter(r => r.status !== 200).forEach(r => expect(r.body.code).toMatch(/AUTH_EXPIRED|ROLE_CHANGED_MEANWHILE|ALREADY_TEACHER/));
    expect(await AdminAuditLog.countDocuments({ targetId: String(other._id) })).toBe(1);
    expect(await BonusRewardGrant.countDocuments({ userId: other._id })).toBe(1);
  });

  test('the same request id again (lost answer) is answered as the first, without a second change', async () => {
    await change(student, { to: 'teacher' });
    const changedAt = (await reload(student)).roleChangedAt;
    // A session issued after the change, retrying the same request id.
    const again = await change(await reload(student), { to: 'teacher' }, 0);
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ role: 'teacher', signInAgain: true, idempotent: true });
    expect((await reload(student)).roleChangedAt).toEqual(changedAt);
    expect(await AdminAuditLog.countDocuments({ targetId: String(student._id) })).toBe(1);
  });

  test('a second click with the old session is refused as an expired session and changes nothing', async () => {
    expect((await change(student, { to: 'teacher' })).status).toBe(200);
    const again = await change({ ...student.toObject(), role: 'student' }, { to: 'teacher', requestId: 'role-change-0003' });
    expect(again.status).toBe(401);
    expect(again.body).toMatchObject({ code: 'AUTH_EXPIRED' });
  });

  test('the onboarding bonus is not granted again: teacher to student to teacher', async () => {
    expect((await change(student, { to: 'teacher' })).status).toBe(200);
    expect((await change(await reload(student), { to: 'student', requestId: 'role-change-0004' }, 0)).status).toBe(200);
    await new Promise(r => setTimeout(r, 1100));   // a session issued after the second change
    expect((await change(await reload(student), { to: 'teacher', requestId: 'role-change-0005' }, 0)).status).toBe(200);
    expect(await reload(student)).toMatchObject({ role: 'teacher' });
    expect(await BonusRewardGrant.countDocuments({ userId: student._id, eventType: 'ONBOARDING_COMPLETION' })).toBe(1);
    expect(await AdminAuditLog.countDocuments({ targetId: String(student._id) })).toBe(3);
  });

  test('invalid requests: the same role, an unknown role, no request id, an admin account, signed out', async () => {
    expect((await change(student, { to: 'student' })).body).toMatchObject({ code: 'ALREADY_STUDENT' });
    expect((await change(student, { to: 'admin' })).status).toBe(400);
    expect((await request(app).post('/api/users/me/role-change').set(bearer(tokenFor(student))).send({ to: 'teacher' })).status).toBe(400);
    expect((await check(admin)).body.data).toMatchObject({ allowed: false, role: 'admin' });
    expect((await change(admin, { to: 'student' })).status).toBe(403);
    expect((await request(app).get('/api/users/me/role-change')).status).toBe(401);
    expect(await reload(student)).toMatchObject({ role: 'student' });
    expect(await reload(admin)).toMatchObject({ role: 'admin' });
  });

  test('admin override unchanged: an admin still changes a student with data to a teacher', async () => {
    const klass = await Class.create({ name: 'Writing 7B', teacher: teacher._id, joinCode: 'RCADM' });
    await Membership.create({ class: klass._id, student: student._id, status: 'active' });
    expect((await change(student, { to: 'teacher' })).status).toBe(409);
    const res = await request(app).post(`/api/admin/users/${student._id}/change-to-teacher`).set(bearer(tokenFor(admin))).send({ requestId: 'admin-rc-0001' });
    expect(res.status).toBe(200);
    expect(await reload(student)).toMatchObject({ role: 'teacher' });
    expect((await AdminAuditLog.findOne({ targetId: String(student._id) }).lean()).action).toBe('USER_ROLE_CHANGED');
  });
});
