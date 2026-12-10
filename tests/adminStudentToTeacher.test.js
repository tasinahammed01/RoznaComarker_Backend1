'use strict';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.NODE_ENV = 'test';

const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Membership = require('../src/models/membership.model');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const Notification = require('../src/models/notification.model');
const CreditWallet = require('../src/models/CreditWallet');
const AdminAuditLog = require('../src/models/AdminAuditLog');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { signTestJwt } = require('./helpers/auth');
const { seedTestPlans } = require('./helpers/seedTestPlans');

/** A token issued `secondsAgo` seconds ago (a browser that signed in before the change). */
const tokenFor = (user, secondsAgo = 0) => jwt.sign({ id: String(user._id), firebaseUid: user.firebaseUid, role: user.role,
  iat: Math.floor(Date.now() / 1000) - secondsAgo }, process.env.JWT_SECRET, { expiresIn: '1h' });
const bearer = token => ({ Authorization: `Bearer ${token}` });

describe('admin changes a student account to a teacher', () => {
  let admin; let teacher; let student; let klass; let assignment; let submission;
  const change = (id, requestId = 'request-0001', as = admin) => request(app).post(`/api/admin/users/${id}/change-to-teacher`)
    .set(bearer(signTestJwt({ id: as._id, firebaseUid: as.firebaseUid, role: as.role }))).send({ requestId });
  const snapshot = async id => ({
    memberships: await Membership.find({ student: id }).sort({ _id: 1 }).lean(),
    submissions: await Submission.find({ student: id }).sort({ _id: 1 }).lean(),
    feedback: await SubmissionFeedback.find({ studentId: id }).sort({ _id: 1 }).lean(),
    notifications: await Notification.find({ recipient: id }).sort({ _id: 1 }).lean()
  });

  beforeAll(connectInMemoryMongo);
  afterAll(disconnectInMemoryMongo);
  beforeEach(async () => {
    await clearDatabase();
    await seedTestPlans();
    admin = await User.create({ firebaseUid: 'stt-admin', email: 'stt-admin@example.com', role: 'admin', displayName: 'Admin One' });
    teacher = await User.create({ firebaseUid: 'stt-teacher', email: 'stt-teacher@example.com', role: 'teacher', displayName: 'Ms Teacher' });
    student = await User.create({ firebaseUid: 'stt-student', email: 'ana.lima@example.com', role: 'student', displayName: 'Ana Lima' });
    klass = await Class.create({ name: 'Writing 7B', teacher: teacher._id, joinCode: 'STT7B' });
    await Membership.create({ student: student._id, class: klass._id, status: 'active' });
    const old = await Class.create({ name: 'Old class', teacher: teacher._id, joinCode: 'STTOLD' });
    await Membership.create({ student: student._id, class: old._id, status: 'left' });
    assignment = await Assignment.create({ title: 'Weekend essay', writingType: 'essay', deadline: new Date(Date.now() + 86400000),
      class: klass._id, teacher: teacher._id, qrToken: 'stt-essay' });
    submission = await Submission.create({ student: student._id, assignment: assignment._id, class: klass._id, status: 'submitted', submittedAt: new Date() });
    await SubmissionFeedback.create({ submissionId: submission._id, classId: klass._id, studentId: student._id, teacherId: teacher._id,
      overallScore: 82, grade: 'B', evaluationStatus: 'completed' });
    await Notification.create({ recipient: student._id, actor: teacher._id, type: 'feedback_ready', title: 'Feedback ready', description: 'Your essay was marked.' });
  });

  test('only admins: no token 401, teacher and student 403 on every route, and nothing changes', async () => {
    const routes = id => [['get', '/api/admin/users?q=ana'], ['get', `/api/admin/users/${id}/role-change`], ['post', `/api/admin/users/${id}/change-to-teacher`]];
    for (const [method, url] of routes(student._id)) {
      expect((await request(app)[method](url).send({ requestId: 'request-0001' })).status).toBe(401);
      for (const who of [teacher, student]) {
        const res = await request(app)[method](url).set(bearer(tokenFor(who))).send({ requestId: 'request-0001' });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('FORBIDDEN');
      }
    }
    expect((await User.findById(student._id).lean()).role).toBe('student');
    expect(await AdminAuditLog.countDocuments()).toBe(0);
  });

  test('search by email or name shows the current role', async () => {
    const auth = bearer(tokenFor(admin));
    const byEmail = await request(app).get('/api/admin/users?q=ana.lima@').set(auth);
    expect(byEmail.status).toBe(200);
    expect(byEmail.body.users).toEqual([expect.objectContaining({ _id: String(student._id), email: 'ana.lima@example.com', displayName: 'Ana Lima', role: 'student' })]);
    const byName = await request(app).get('/api/admin/users?q=teacher').set(auth);
    expect(byName.body.users.map(u => [u.email, u.role])).toEqual([['stt-teacher@example.com', 'teacher']]);
    const regex = await request(app).get('/api/admin/users?q=.*').set(auth);
    expect(regex.body.users).toEqual([]);
    expect(JSON.stringify(byEmail.body)).not.toMatch(/firebaseUid|stripe|paypal/i);
  });

  test('the preview names what the student has; nothing is changed by it', async () => {
    const res = await request(app).get(`/api/admin/users/${student._id}/role-change`).set(bearer(tokenFor(admin)));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ eligible: true, reason: null, user: { email: 'ana.lima@example.com', role: 'student' },
      studentData: { activeClasses: 1, leftClasses: 1, submissions: 1, notifications: 1 } });
    for (const [who, reason] of [[teacher, 'ALREADY_TEACHER'], [admin, 'ADMIN_ACCOUNT']]) {
      const other = await request(app).get(`/api/admin/users/${who._id}/role-change`).set(bearer(tokenFor(admin)));
      expect(other.body).toMatchObject({ eligible: false, reason });
    }
    expect((await User.findById(student._id).lean()).role).toBe('student');
  });

  test('changes the role in place: same id, email and login; plan, wallet and audit; student data and grades untouched', async () => {
    const before = await snapshot(student._id);
    const res = await change(student._id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, idempotent: false, user: { _id: String(student._id), email: 'ana.lima@example.com', role: 'teacher' } });
    const after = await User.findById(student._id).lean();
    expect(after).toMatchObject({ _id: student._id, email: 'ana.lima@example.com', firebaseUid: 'stt-student', role: 'teacher', isActive: true });
    expect(after.roleChangedAt).toBeInstanceOf(Date);
    expect(after.roleChange).toMatchObject({ from: 'student', to: 'teacher', by: admin._id, requestId: 'request-0001' });
    expect(after.plan).toBeTruthy();
    expect(await CreditWallet.countDocuments({ userId: student._id })).toBe(1);
    const audits = await AdminAuditLog.find({ action: 'USER_ROLE_CHANGED' }).lean();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ adminUserId: admin._id, targetType: 'User', targetId: String(student._id),
      before: { role: 'student' }, after: { role: 'teacher' }, status: 'COMPLETED' });
    expect(audits[0].createdAt).toBeInstanceOf(Date);
    expect(await snapshot(student._id)).toEqual(before);
    expect((await SubmissionFeedback.findOne({ submissionId: submission._id }).lean())).toMatchObject({ overallScore: 82, grade: 'B' });
    // The class teacher still sees the work (membership kept).
    const roster = await request(app).get(`/api/classes/${klass._id}/students`).set(bearer(tokenFor(teacher)));
    expect(roster.status).toBe(200);
    expect(JSON.stringify(roster.body)).toContain('ana.lima@example.com');
  });

  test('no stale role: a token from before the change is refused (sign in again); a new one opens teacher routes, not student ones', async () => {
    const oldToken = tokenFor(student, 60);
    expect((await request(app).get('/api/memberships/mine').set(bearer(oldToken))).status).toBe(200);
    expect((await change(student._id)).status).toBe(200);
    for (const url of ['/api/users/me', '/api/memberships/mine', '/api/classes/mine']) {
      const res = await request(app).get(url).set(bearer(oldToken));
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('AUTH_EXPIRED');
    }
    const sse = await request(app).get('/api/notifications/stream').set(bearer(oldToken));
    expect(sse.status).toBe(401);
    const converted = await User.findById(student._id);
    const fresh = tokenFor(converted);
    const me = await request(app).get('/api/users/me').set(bearer(fresh));
    expect(me.body.data.role).toBe('teacher');
    expect((await request(app).get('/api/classes/mine').set(bearer(fresh))).status).toBe(200);
    expect((await request(app).get('/api/credits/wallet').set(bearer(fresh))).status).not.toBe(403);
    expect((await request(app).get('/api/memberships/mine').set(bearer(fresh))).status).toBe(403);
    // Other accounts' tokens are not affected.
    expect((await request(app).get('/api/classes/mine').set(bearer(tokenFor(teacher, 60)))).status).toBe(200);
  });

  test('blocked: already a teacher, an admin, no role chosen yet, a deactivated account; unknown and invalid ids', async () => {
    const noRole = await User.create({ firebaseUid: 'stt-none', email: 'none@example.com' });
    const inactive = await User.create({ firebaseUid: 'stt-off', email: 'off@example.com', role: 'student', isActive: false });
    for (const [who, status, code] of [[teacher, 409, 'ALREADY_TEACHER'], [admin, 409, 'ADMIN_ACCOUNT'], [noRole, 409, 'NOT_A_STUDENT'], [inactive, 409, 'ACCOUNT_INACTIVE']]) {
      const res = await change(who._id);
      expect([res.status, res.body.code]).toEqual([status, code]);
      expect((await User.findById(who._id).lean()).role).toBe(who.role ?? null);
    }
    expect((await change('64b000000000000000000000')).status).toBe(404);
    expect((await change('not-an-id')).status).toBe(400);
    expect(await AdminAuditLog.countDocuments()).toBe(0);
  });

  test('request validation: requestId required, no other fields', async () => {
    const auth = bearer(tokenFor(admin));
    expect((await request(app).post(`/api/admin/users/${student._id}/change-to-teacher`).set(auth).send({})).status).toBe(400);
    expect((await request(app).post(`/api/admin/users/${student._id}/change-to-teacher`).set(auth).send({ requestId: 'request-0001', role: 'admin' })).status).toBe(400);
    expect((await User.findById(student._id).lean()).role).toBe('student');
  });

  test('double click: the same request twice at once changes once, both answered, one audit record', async () => {
    const results = await Promise.all([change(student._id), change(student._id)]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    expect(results.map(r => r.body.idempotent).sort()).toEqual([false, true]);
    expect(await AdminAuditLog.countDocuments({ action: 'USER_ROLE_CHANGED' })).toBe(1);
    expect(await CreditWallet.countDocuments({ userId: student._id })).toBe(1);
    // Later retry of the same request: same answer.
    const again = await change(student._id);
    expect([again.status, again.body.idempotent]).toEqual([200, true]);
    expect(await AdminAuditLog.countDocuments({ action: 'USER_ROLE_CHANGED' })).toBe(1);
  });

  test('two different requests at once: one changes it, the other is told it is already a teacher', async () => {
    const results = await Promise.all([change(student._id, 'request-aaaa'), change(student._id, 'request-bbbb')]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(results.find(r => r.status === 409).body.code).toBe('ALREADY_TEACHER');
    expect(await AdminAuditLog.countDocuments({ action: 'USER_ROLE_CHANGED' })).toBe(1);
  });
});
