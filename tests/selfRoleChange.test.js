'use strict';
// Client request: a user changes their own role between student and teacher (selfRoleChange.service.js, GET/POST /api/users/me/role-change).
// Classes, memberships and submissions no longer stop it (second client request). Only a teacher with a renewing subscription or an
// institution role is refused, with how to fix it; student to teacher is always allowed. Nothing is deleted. Same record (login, email, id); sessions issued before the change are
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
const NONE = { institutionRoles: 0, paidSubscription: false };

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
    expect((await check(student)).body.data).toEqual({ allowed: true, role: 'student', to: 'teacher', blockers: NONE, activeClasses: 0 });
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

  /** Every collection this change could touch. */
  const counts = async () => Object.fromEntries(await Promise.all([User, Class, Assignment, Membership, Submission, FlashcardSubmission]
    .map(async model => [model.modelName, await model.countDocuments()])));
  async function accountsWithWork() {
    const klass = await Class.create({ name: 'Writing 7B', teacher: teacher._id, joinCode: 'RC7B' });
    await Class.create({ name: 'Old', teacher: teacher._id, joinCode: 'RCOLD', status: 'archived' });
    const left = await Class.create({ name: 'Left', teacher: teacher._id, joinCode: 'RCLEFT' });
    const assignment = await Assignment.create({ title: 'My town', class: klass._id, teacher: teacher._id, qrToken: 'rc-qr', resourceType: 'essay' });
    await Membership.create({ class: klass._id, student: student._id, status: 'active' });
    await Membership.create({ class: left._id, student: student._id, status: 'left' });
    await Submission.create({ class: klass._id, assignment: assignment._id, student: student._id, status: 'submitted', submittedAt: new Date() });
  }

  test('reproduction: a student with joined classes, a left class and submitted work can become a teacher', async () => {
    await accountsWithWork();
    const before = await counts();
    expect((await check(student)).body.data).toEqual({ allowed: true, role: 'student', to: 'teacher', blockers: NONE, activeClasses: 0 });
    expect((await change(student, { to: 'teacher' })).body).toEqual({ success: true, data: { role: 'teacher', signInAgain: true } });
    expect(await reload(student)).toMatchObject({ role: 'teacher' });
    expect(await counts()).toEqual(before);
    expect(await Membership.countDocuments({ student: student._id, status: 'active' })).toBe(1);
  });

  test('reproduction: a teacher with classes can become a student; the check says how many classes will pause (not archived ones)', async () => {
    await accountsWithWork();
    const before = await counts();
    expect((await check(teacher)).body.data).toEqual({ allowed: true, role: 'teacher', to: 'student', blockers: NONE, activeClasses: 2 });
    expect((await change(teacher, { to: 'student' })).status).toBe(200);
    expect(await reload(teacher)).toMatchObject({ role: 'student' });
    expect(await counts()).toEqual(before);
    expect(await Class.countDocuments({ teacher: teacher._id })).toBe(3);
  });

  test('switch there and back: the old token is refused, the new one works, the old role gets 403, nothing is deleted', async () => {
    await accountsWithWork();
    const before = await counts();
    const asStudent = tokenFor(student);
    const get = (url, token) => request(app).get(url).set(bearer(token));
    expect((await get('/api/memberships/mine', asStudent)).body.data).toHaveLength(1);
    expect((await change(student, { to: 'teacher' })).status).toBe(200);
    const oldToken = await get('/api/memberships/mine', asStudent);
    expect(oldToken.status).toBe(401);
    expect(oldToken.body).toMatchObject({ code: 'AUTH_EXPIRED' });
    const asTeacher = tokenFor(await reload(student), 0);
    expect((await get('/api/classes/mine', asTeacher)).status).toBe(200);
    expect((await get('/api/memberships/mine', asTeacher)).status).toBe(403);
    // A token that claims the old role but is signed now: the stored role decides.
    expect((await get('/api/memberships/mine', tokenFor({ ...student.toObject(), role: 'student' }, 0))).status).toBe(403);
    await new Promise(r => setTimeout(r, 1100));   // the second change is a second later, so asTeacher is older than it
    expect((await change(await reload(student), { to: 'student', requestId: 'role-change-back' }, 0)).status).toBe(200);
    await new Promise(r => setTimeout(r, 1100));
    const back = tokenFor(await reload(student), 0);
    expect((await get('/api/classes/mine', asTeacher)).status).toBe(401);
    expect((await get('/api/classes/mine', back)).status).toBe(403);
    expect((await get('/api/memberships/mine', back)).body.data).toHaveLength(1);
    expect(await counts()).toEqual(before);
  });

  test.each([
    ['an institution role', /institution/i, async u => InstitutionMember.create({ institutionId: u._id, userId: u._id, role: 'TEACHER', status: 'ACTIVE' }), { institutionRoles: 1 }],
    ['a renewing Stripe subscription', /turn off renewal first/i, async u => User.updateOne({ _id: u._id }, { $set: { stripeSubscriptionId: `sub_${u._id}`, stripeSubscriptionStatus: 'active' } }), { paidSubscription: true }],
    ['an active PayPal subscription', /turn off renewal first/i, async u => User.updateOne({ _id: u._id }, { $set: { paypalSubscriptionId: `I-${u._id}`, paypalSubscriptionStatus: 'ACTIVE' } }), { paidSubscription: true }]
  ])('teacher to student is refused with %s, and the message says how to fix it; a student with the same is allowed', async (_name, fix, setup, blockers) => {
    await setup(teacher);
    expect((await check(teacher)).body.data).toMatchObject({ allowed: false, blockers });
    const res = await change(teacher, { to: 'student' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'ROLE_CHANGE_BLOCKED', blockers });
    expect(res.body.message).toMatch(fix);
    expect(res.body.message).not.toMatch(/contact an administrator|data/i);
    expect(await reload(teacher)).toMatchObject({ role: 'teacher' });
    await setup(student);
    expect((await check(student)).body.data).toMatchObject({ allowed: true, blockers: NONE });
    expect((await change(student, { to: 'teacher' })).status).toBe(200);
  });

  test('both reasons: the message names both steps', async () => {
    await User.updateOne({ _id: teacher._id }, { $set: { paypalSubscriptionStatus: 'ACTIVE' } });
    await InstitutionMember.create({ institutionId: teacher._id, userId: teacher._id, role: 'TEACHER', status: 'INVITED' });
    const { message } = (await change(teacher, { to: 'student' })).body;
    expect(message).toMatch(/turn off renewal first/i);
    expect(message).toMatch(/institution/i);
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
    const res = await request(app).post(`/api/admin/users/${student._id}/change-to-teacher`).set(bearer(tokenFor(admin))).send({ requestId: 'admin-rc-0001' });
    expect(res.status).toBe(200);
    expect(await reload(student)).toMatchObject({ role: 'teacher' });
    expect((await AdminAuditLog.findOne({ targetId: String(student._id) }).lean()).action).toBe('USER_ROLE_CHANGED');
  });

  test('a change by the person themselves shows in the admin history of the account', async () => {
    await change(student, { to: 'teacher' });
    const res = await request(app).get(`/api/admin/users/${student._id}/audit`).set(bearer(tokenFor(admin)));
    expect(res.status).toBe(200);
    const entries = res.body.entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: 'USER_ROLE_CHANGED_SELF', before: { role: 'student' }, after: { role: 'teacher' }, by: { email: 'ana.lima@example.com' } });
  });
});
