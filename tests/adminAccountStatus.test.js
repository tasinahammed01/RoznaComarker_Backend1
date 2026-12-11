'use strict';
// Admin account management (accountStatus.service.js, adminUsers.routes.js): suspend and unsuspend, remove and restore, teacher to student,
// the audit log, the old PATCH /api/users/:id/deactivate, the session checks (JWT, Firebase, notification stream) and the intake of a
// suspended teacher's classes. Firebase Admin is a mock: no real account is touched. Synthetic people only.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.NODE_ENV = 'test';

const mockFirebase = { updateUser: jest.fn(async () => ({})), revokeRefreshTokens: jest.fn(async () => undefined), verifyIdToken: jest.fn() };
jest.mock('../src/config/firebase', () => ({ auth: () => mockFirebase }));
// The image quality check passes (it is not what is tested here; the teacher check comes after it).
jest.mock('../src/services/imagePreflight.service', () => ({ ...jest.requireActual('../src/services/imagePreflight.service'), evaluateImage: async () => ({ ready: true, checks: [] }) }));

const { EventEmitter } = require('events');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Membership = require('../src/models/membership.model');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const InstitutionMember = require('../src/models/InstitutionMember');
const CreditWallet = require('../src/models/CreditWallet');
const AdminAuditLog = require('../src/models/AdminAuditLog');
const accounts = require('../src/services/accountStatus.service');
const realtime = require('../src/services/notificationRealtime.service');
const { BLOCKED_MESSAGE } = require('../src/constants/accountStatus');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');

/** A token issued `secondsAgo` seconds ago (a browser that signed in before the change). */
const tokenFor = (user, secondsAgo = 0) => jwt.sign({ id: String(user._id), firebaseUid: user.firebaseUid, role: user.role,
  iat: Math.floor(Date.now() / 1000) - secondsAgo }, process.env.JWT_SECRET, { expiresIn: '1h' });
const bearer = token => ({ Authorization: `Bearer ${token}` });
const ACTIONS = ['suspend', 'unsuspend', 'remove', 'restore'];
// What an admin response may carry about an account, and nothing else.
const PUBLIC_KEYS = ['_id', 'accountStatus', 'createdAt', 'displayName', 'email', 'isActive', 'role'];

describe('admin account management', () => {
  let admin; let teacher; let student; let other; let klass; let assignment; let submission;
  const act = (id, action, { as = admin, requestId = 'request-0001', reason } = {}) => request(app).post(`/api/admin/users/${id}/${action}`)
    .set(bearer(tokenFor(as, 5))).send({ requestId, ...(reason === undefined ? {} : { reason }) });
  const me = token => request(app).get('/api/users/me').set(bearer(token));
  const grades = async () => ({ feedback: await SubmissionFeedback.find().sort({ _id: 1 }).lean(), submissions: await Submission.find().sort({ _id: 1 }).lean(),
    classes: await Class.find().sort({ _id: 1 }).lean(), assignments: await Assignment.find().sort({ _id: 1 }).lean() });

  beforeAll(connectInMemoryMongo);
  afterAll(disconnectInMemoryMongo);
  beforeEach(async () => {
    await clearDatabase();
    await seedTestPlans();
    jest.clearAllMocks();
    mockFirebase.updateUser.mockImplementation(async () => ({}));
    mockFirebase.revokeRefreshTokens.mockImplementation(async () => undefined);
    admin = await User.create({ firebaseUid: 'acc-admin', email: 'acc-admin@example.com', role: 'admin', displayName: 'Admin One' });
    teacher = await User.create({ firebaseUid: 'acc-teacher', email: 'acc-teacher@example.com', role: 'teacher', displayName: 'Ms Teacher' });
    student = await User.create({ firebaseUid: 'acc-student', email: 'ana.lima@example.com', role: 'student', displayName: 'Ana Lima' });
    other = await User.create({ firebaseUid: 'acc-other', email: 'ben.ode@example.com', role: 'student', displayName: 'Ben Ode' });
    klass = await Class.create({ name: 'Writing 7B', teacher: teacher._id, joinCode: 'ACC7B' });
    await Membership.create({ student: student._id, class: klass._id, status: 'active' });
    assignment = await Assignment.create({ title: 'Weekend essay', writingType: 'essay', deadline: new Date(Date.now() + 86400000),
      class: klass._id, teacher: teacher._id, qrToken: 'acc-essay' });
    submission = await Submission.create({ student: student._id, assignment: assignment._id, class: klass._id, status: 'submitted', submittedAt: new Date() });
    await SubmissionFeedback.create({ submissionId: submission._id, classId: klass._id, studentId: student._id, teacherId: teacher._id,
      overallScore: 82, grade: 'B', evaluationStatus: 'completed' });
  });

  test('only admins: signed out 401, teacher and student 403 on every new route, and nothing changes', async () => {
    const routes = id => [['get', '/api/admin/users?status=suspended'], ['get', `/api/admin/users/${id}/audit`], ['get', `/api/admin/users/${id}/change-to-student`],
      ['post', `/api/admin/users/${id}/change-to-student`], ...ACTIONS.map(a => ['post', `/api/admin/users/${id}/${a}`]), ['patch', `/api/users/${id}/deactivate`]];
    for (const [method, url] of routes(other._id)) {
      expect([url, (await request(app)[method](url).send({ requestId: 'request-0001' })).status]).toEqual([url, 401]);
      for (const who of [teacher, student]) {
        const res = await request(app)[method](url).set(bearer(tokenFor(who))).send({ requestId: 'request-0001' });
        expect([url, res.status]).toEqual([url, 403]);
      }
    }
    expect(await User.findById(other._id).lean()).toMatchObject({ isActive: true, role: 'student' });
    expect((await User.findById(other._id).lean()).accountStatus).toBeUndefined();
    expect(await AdminAuditLog.countDocuments()).toBe(0);
    expect(mockFirebase.updateUser).not.toHaveBeenCalled();
  });

  test('no action on the admin\'s own account or on another admin; the last admin keeps access', async () => {
    const second = await User.create({ firebaseUid: 'acc-admin-2', email: 'acc-admin-2@example.com', role: 'admin', displayName: 'Admin Two' });
    for (const action of [...ACTIONS, 'change-to-student']) {
      const self = await act(admin._id, action);
      expect([action, self.status, self.body.code]).toEqual([action, 403, 'CANNOT_TARGET_SELF']);
      const peer = await act(second._id, action);
      expect([action, peer.status, peer.body.code]).toEqual([action, 403, 'CANNOT_TARGET_ADMIN']);
    }
    const legacySelf = await request(app).patch(`/api/users/${admin._id}/deactivate`).set(bearer(tokenFor(admin, 5)));
    expect([legacySelf.status, legacySelf.body.code]).toEqual([403, 'CANNOT_TARGET_SELF']);
    const legacyPeer = await request(app).patch(`/api/users/${second._id}/deactivate`).set(bearer(tokenFor(admin, 5)));
    expect([legacyPeer.status, legacyPeer.body.code]).toEqual([403, 'CANNOT_TARGET_ADMIN']);
    for (const id of [admin._id, second._id]) expect(await User.findById(id).lean()).toMatchObject({ isActive: true, role: 'admin' });
    expect(await AdminAuditLog.countDocuments()).toBe(0);
    // The last active admin (defence in depth below the admin refusal).
    await User.deleteOne({ _id: second._id });
    await expect(accounts.assertAdminsRemain(admin)).rejects.toMatchObject({ status: 409, code: 'LAST_ADMIN' });
    const again = await User.create({ firebaseUid: 'acc-admin-3', email: 'acc-admin-3@example.com', role: 'admin' });
    await expect(accounts.assertAdminsRemain(admin)).resolves.toBeUndefined();
    await User.updateOne({ _id: again._id }, { $set: { isActive: false } });
    await expect(accounts.assertAdminsRemain(admin)).rejects.toMatchObject({ code: 'LAST_ADMIN' });
  });

  test('suspend: blocked at once (old session 403 with the message), Firebase disabled and revoked, audit, minimal response; unsuspend: the old session stays refused', async () => {
    const before = await grades();
    const oldToken = tokenFor(student, 60);
    expect((await me(oldToken)).status).toBe(200);
    const res = await act(student._id, 'suspend', { reason: '  Repeated   misuse of the chat.  ' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, changed: true, idempotent: false, firebase: 'ok' });
    expect(Object.keys(res.body.user).sort()).toEqual(PUBLIC_KEYS);
    expect(res.body.user).toMatchObject({ accountStatus: 'suspended', isActive: false, email: 'ana.lima@example.com' });
    expect(JSON.stringify(res.body)).not.toMatch(/firebaseUid|acc-student|stripe|paypal|subscription|plan/i);
    const stored = await User.findById(student._id).lean();
    expect(stored).toMatchObject({ accountStatus: 'suspended', isActive: false, statusChange: { from: 'active', to: 'suspended', requestId: 'request-0001' } });
    expect(stored.sessionsRevokedAt).toBeInstanceOf(Date);
    expect(mockFirebase.updateUser).toHaveBeenCalledWith('acc-student', { disabled: true });
    expect(mockFirebase.revokeRefreshTokens).toHaveBeenCalledWith('acc-student');
    // Every request with the old session: 403 and the message the page shows.
    const blocked = await me(oldToken);
    expect(blocked.status).toBe(403);
    expect(blocked.body).toEqual({ success: false, code: 'ACCOUNT_INACTIVE', message: BLOCKED_MESSAGE });
    expect((await me(tokenFor(student, 0))).status).toBe(403);   // a new token too, while suspended
    const [audit] = await AdminAuditLog.find({ targetId: String(student._id) }).lean();
    expect(audit).toMatchObject({ action: 'USER_SUSPENDED', targetType: 'User', adminUserId: admin._id, reason: 'Repeated misuse of the chat.',
      before: { accountStatus: 'active', isActive: true }, after: { accountStatus: 'suspended', isActive: false }, status: 'COMPLETED' });
    expect(audit.createdAt).toBeInstanceOf(Date);

    // Unsuspend: the account works again with a new sign-in; a token from before the suspension stays refused (no stale session).
    await new Promise(r => setTimeout(r, 1100));
    const back = await act(student._id, 'unsuspend', { requestId: 'request-0002' });
    expect(back.status).toBe(200);
    expect(back.body.user).toMatchObject({ accountStatus: 'active', isActive: true });
    expect(mockFirebase.updateUser).toHaveBeenLastCalledWith('acc-student', { disabled: false });
    const stale = await me(oldToken);
    expect([stale.status, stale.body.code]).toEqual([401, 'AUTH_EXPIRED']);
    expect((await me(tokenFor(student, 0))).status).toBe(200);
    expect((await AdminAuditLog.find({ targetId: String(student._id) }).sort({ createdAt: 1 }).lean()).map(a => a.action)).toEqual(['USER_SUSPENDED', 'USER_UNSUSPENDED']);
    // Grades, scores, submissions, classes and assignments are untouched.
    expect(await grades()).toEqual(before);
  });

  test('double click: the same request id twice and two different ids at once change the account once, with one audit entry', async () => {
    const [a, b] = await Promise.all([act(other._id, 'suspend', { requestId: 'request-aaaa' }), act(other._id, 'suspend', { requestId: 'request-bbbb' })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.body.changed, b.body.changed].sort()).toEqual([false, true]);
    const repeat = await act(other._id, 'suspend', { requestId: (a.body.changed ? 'request-aaaa' : 'request-bbbb') });
    expect(repeat.body).toMatchObject({ changed: false, idempotent: true });
    expect(await AdminAuditLog.countDocuments({ targetId: String(other._id), action: 'USER_SUSPENDED' })).toBe(1);
    expect((await User.findById(other._id).lean()).accountStatus).toBe('suspended');
  });

  test('Firebase failing does not leave the account usable: the server refuses it, the audit notes it, running it again retries Firebase', async () => {
    mockFirebase.updateUser.mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'app/network-error' }));
    const res = await act(other._id, 'suspend');
    expect(res.body).toMatchObject({ changed: true, firebase: 'failed' });
    expect((await me(tokenFor(other, 5))).status).toBe(403);
    expect((await AdminAuditLog.findOne({ targetId: String(other._id) }).lean()).note).toBe('firebase: failed');
    const retry = await act(other._id, 'suspend', { requestId: 'request-0009' });
    expect(retry.body).toMatchObject({ changed: false, firebase: 'ok' });
    expect(mockFirebase.updateUser).toHaveBeenLastCalledWith('acc-other', { disabled: true });
  });

  test('sign-in: a Firebase-disabled account and a suspended account both get 403 ACCOUNT_INACTIVE with the message', async () => {
    const { verifyFirebaseToken } = require('../src/middlewares/firebaseAuth.middleware');
    const run = async () => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }; const next = jest.fn();
      await verifyFirebaseToken({ headers: { authorization: 'Bearer id-token' } }, res, next);
      return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0], next: next.mock.calls.length };
    };
    mockFirebase.verifyIdToken.mockRejectedValueOnce(Object.assign(new Error('disabled'), { code: 'auth/user-disabled' }));
    expect(await run()).toEqual({ status: 403, body: { success: false, code: 'ACCOUNT_INACTIVE', message: BLOCKED_MESSAGE }, next: 0 });
    // Firebase could not be disabled (the account still signs in there): the server refuses it.
    await act(other._id, 'suspend');
    mockFirebase.verifyIdToken.mockResolvedValueOnce({ uid: 'acc-other', email: 'ben.ode@example.com', email_verified: true, firebase: { sign_in_provider: 'password' } });
    expect(await run()).toEqual({ status: 403, body: { success: false, code: 'ACCOUNT_INACTIVE', message: BLOCKED_MESSAGE }, next: 0 });
  });

  test('notification stream: closed when the account is suspended here, and at the next ping when it was suspended elsewhere', async () => {
    const res = Object.assign(new EventEmitter(), { end: jest.fn(), write: jest.fn() });
    realtime.registerStream({ userId: other._id, res });
    await act(other._id, 'suspend');
    expect(res.end).toHaveBeenCalledTimes(1);
    // Another process changed the account: this process's stream ends at its next ping (25 s).
    const { streamMyNotifications } = require('../src/controllers/notification.controller');
    const sseToken = require('../src/services/sseToken.service').issueToken(student._id);
    const stream = Object.assign(new EventEmitter(), { status: jest.fn().mockReturnThis(), setHeader: jest.fn(), flushHeaders: jest.fn(), write: jest.fn(), end: jest.fn() });
    const req = Object.assign(new EventEmitter(), { query: { sseToken }, headers: {} });
    await streamMyNotifications(req, stream);
    expect(stream.write).toHaveBeenCalledWith('event: ready\ndata: {}\n\n');
    await User.updateOne({ _id: student._id }, { $set: { isActive: false, accountStatus: 'suspended', sessionsRevokedAt: new Date() } });
    await new Promise(r => setTimeout(r, 26000));
    expect(stream.end).toHaveBeenCalledTimes(1);
    req.emit('close');
  }, 40000);

  test('remove and restore: hidden from the normal list, cannot sign in, data kept; restore brings it back; wrong order is refused', async () => {
    const before = await grades();
    const removed = await act(student._id, 'remove', { reason: 'Left the school.' });
    expect(removed.body.user).toMatchObject({ accountStatus: 'removed', isActive: false });
    expect((await me(tokenFor(student, 5))).status).toBe(403);
    const list = async query => (await request(app).get(`/api/admin/users${query}`).set(bearer(tokenFor(admin, 5)))).body.users.map(u => u.email);
    expect(await list('')).not.toContain('ana.lima@example.com');
    expect(await list('?q=ana')).toEqual([]);
    expect(await list('?status=removed')).toEqual(['ana.lima@example.com']);
    expect((await act(student._id, 'unsuspend', { requestId: 'request-0002' })).body.code).toBe('INVALID_STATUS');
    expect((await act(student._id, 'suspend', { requestId: 'request-0003' })).body.code).toBe('INVALID_STATUS');
    expect(await grades()).toEqual(before);   // nothing deleted: submissions, grades, classes, assignments
    const restored = await act(student._id, 'restore', { requestId: 'request-0004' });
    expect(restored.body.user).toMatchObject({ accountStatus: 'active', isActive: true });
    expect(await list('?q=ana')).toEqual(['ana.lima@example.com']);
    expect((await me(tokenFor(student, 0))).status).toBe(200);
    expect((await act(student._id, 'restore', { requestId: 'request-0005' })).body).toMatchObject({ changed: false });
    // A suspended account can be removed directly.
    await act(other._id, 'suspend', { requestId: 'request-0006' });
    expect((await act(other._id, 'remove', { requestId: 'request-0007' })).body.user.accountStatus).toBe('removed');
  });

  test('accounts deactivated before this change (isActive false, no accountStatus) are listed and handled as suspended', async () => {
    const legacy = await User.create({ firebaseUid: 'acc-legacy', email: 'old.account@example.com', role: 'student', isActive: false });
    expect(accounts.accountStatusOf(await User.findById(legacy._id).lean())).toBe('suspended');
    const list = async query => (await request(app).get(`/api/admin/users${query}`).set(bearer(tokenFor(admin, 5)))).body.users;
    expect((await list('?status=suspended')).map(u => [u.email, u.accountStatus])).toEqual([['old.account@example.com', 'suspended']]);
    expect((await list('?status=active')).map(u => u.email)).not.toContain('old.account@example.com');
    // In this synthetic database: one account would be shown as suspended by reading (no stored change).
    expect(await User.countDocuments(accounts.statusFilter('suspended'))).toBe(1);
    expect(await User.countDocuments({ accountStatus: null, isActive: false })).toBe(1);
    const res = await act(legacy._id, 'unsuspend');
    expect(res.body.user).toMatchObject({ accountStatus: 'active', isActive: true });
    expect((await AdminAuditLog.findOne({ targetId: String(legacy._id) }).lean()).before).toEqual({ accountStatus: 'suspended', isActive: false });
  });

  test('filters: role and status; the list shows role and status and no internal fields', async () => {
    await act(other._id, 'suspend');
    const res = await request(app).get('/api/admin/users?role=student&status=suspended').set(bearer(tokenFor(admin, 5)));
    expect(res.body.users).toEqual([expect.objectContaining({ email: 'ben.ode@example.com', role: 'student', accountStatus: 'suspended' })]);
    for (const user of res.body.users) expect(Object.keys(user).sort()).toEqual(PUBLIC_KEYS);
    expect((await request(app).get('/api/admin/users?role=teacher').set(bearer(tokenFor(admin, 5)))).body.users.map(u => u.email)).toEqual(['acc-teacher@example.com']);
    expect((await request(app).get('/api/admin/users?status=nope').set(bearer(tokenFor(admin, 5)))).status).toBe(400);
  });

  test('audit log of one account: newest first, who, when, before and after, reason; reason length is limited', async () => {
    await act(other._id, 'suspend', { reason: 'First warning.' });
    await act(other._id, 'unsuspend', { requestId: 'request-0002' });
    const res = await request(app).get(`/api/admin/users/${other._id}/audit`).set(bearer(tokenFor(admin, 5)));
    expect(res.status).toBe(200);
    expect(res.body.entries.map(e => e.action)).toEqual(['USER_UNSUSPENDED', 'USER_SUSPENDED']);
    expect(res.body.entries[1]).toMatchObject({ by: { email: 'acc-admin@example.com', displayName: 'Admin One' }, reason: 'First warning.',
      before: { accountStatus: 'active' }, after: { accountStatus: 'suspended' } });
    expect(Date.parse(res.body.entries[1].at)).not.toBeNaN();
    expect((await act(other._id, 'suspend', { requestId: 'request-0003', reason: 'x'.repeat(501) })).status).toBe(400);
    expect((await request(app).post(`/api/admin/users/${other._id}/suspend`).set(bearer(tokenFor(admin, 5))).send({ requestId: 'request-0004', extra: 1 })).status).toBe(400);
    expect((await request(app).get('/api/admin/users/64b000000000000000000000/audit').set(bearer(tokenFor(admin, 5)))).status).toBe(404);
  });

  test('old PATCH /api/users/:id/deactivate: the suspend rules, an audit entry, and only the public account in the response', async () => {
    const res = await request(app).patch(`/api/users/${other._id}/deactivate`).set(bearer(tokenFor(admin, 5)));
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data).sort()).toEqual(PUBLIC_KEYS);
    expect(JSON.stringify(res.body)).not.toMatch(/firebaseUid|acc-other|referral|plan|wallet|stripe|paypal/i);
    expect(res.body.data).toMatchObject({ accountStatus: 'suspended', isActive: false });
    expect(await AdminAuditLog.findOne({ targetId: String(other._id) }).lean()).toMatchObject({ action: 'USER_SUSPENDED', reason: 'Deactivated through PATCH /api/users/:id/deactivate' });
    expect(mockFirebase.updateUser).toHaveBeenCalledWith('acc-other', { disabled: true });
    const again = await request(app).patch(`/api/users/${other._id}/deactivate`).set(bearer(tokenFor(admin, 5)));
    expect(again.status).toBe(200);
    expect(await AdminAuditLog.countDocuments({ targetId: String(other._id) })).toBe(1);
  });

  test('a suspended teacher: no new work or members; students keep reading their existing work', async () => {
    const png = await require('./fixtures/imagePreflightPage').pageImage();
    await act(teacher._id, 'suspend');
    const studentToken = tokenFor(student, 0);
    const upload = await request(app).post(`/api/submissions/${assignment._id}`).set(bearer(studentToken)).attach('files', png, { filename: 'page.png', contentType: 'image/png' });
    expect([upload.status, upload.body.code]).toEqual([403, 'TEACHER_ACCOUNT_INACTIVE']);
    const join = await request(app).post('/api/memberships/join').set(bearer(tokenFor(other, 0))).send({ joinCode: 'ACC7B' });
    expect([join.status, join.body.code]).toEqual([403, 'TEACHER_ACCOUNT_INACTIVE']);
    expect(await Membership.countDocuments({ student: other._id })).toBe(0);
    const check = await request(app).get('/api/classes/join/ACC7B');
    expect([check.status, check.body.code]).toEqual([403, 'TEACHER_ACCOUNT_INACTIVE']);
    // Speaking: the student's upload is refused before any file is read.
    const spoken = await Assignment.create({ title: 'Talk about a place', writingType: 'speaking', resourceType: 'speaking', class: klass._id, teacher: teacher._id,
      deadline: new Date(Date.now() + 86400000), qrToken: 'acc-speaking', speaking: { maxRecordingSeconds: 180 } });
    await expect(require('../src/services/audio/speakingSubmission.service').prepareStudentUpload({ user: student, assignmentId: String(spoken._id),
      requestId: 'speaking-request-0001' })).rejects.toMatchObject({ code: 'TEACHER_ACCOUNT_INACTIVE' });
    // Flashcards: no new study submission on the teacher's set.
    const set = await require('../src/models/FlashcardSet').create({ title: 'Verbs', ownerId: teacher._id, cards: [{ front: 'go', back: 'went' }] });
    const study = await request(app).post(`/api/flashcards/${set._id}/submissions`).set(bearer(studentToken)).send({ results: [], score: 1, timeTaken: 10 });
    expect([study.status, study.body.code]).toEqual([403, 'TEACHER_ACCOUNT_INACTIVE']);
    expect(await require('../src/models/FlashcardSubmission').countDocuments()).toBe(0);
    // Read access stays.
    const mine = await request(app).get('/api/submissions/my').set(bearer(studentToken));
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).toContain(String(submission._id));
    // Unsuspended: the class takes members again (and the class check does not send the teacher id).
    await act(teacher._id, 'unsuspend', { requestId: 'request-0002' });
    const open = await request(app).get('/api/classes/join/ACC7B');
    expect(open.status).toBe(200);
    expect(open.body.data.teacher).toBeUndefined();
    expect((await request(app).post('/api/memberships/join').set(bearer(tokenFor(other, 0))).send({ joinCode: 'ACC7B' })).status).toBe(200);
    expect((await request(app).post(`/api/flashcards/${set._id}/submissions`).set(bearer(studentToken)).send({ results: [], score: 1, timeTaken: 10 })).status).toBe(201);
  });

  test('teacher to student: blocked with counts while the teacher owns classes, assignments with work or an institution role', async () => {
    const preview = await request(app).get(`/api/admin/users/${teacher._id}/change-to-student`).set(bearer(tokenFor(admin, 5)));
    expect(preview.body).toMatchObject({ eligible: false, reason: 'TEACHER_HAS_DATA', blockers: { classes: 1, assignmentsWithWork: 1, institutionRoles: 0 } });
    const blocked = await act(teacher._id, 'change-to-student');
    expect(blocked.status).toBe(409);
    expect(blocked.body).toMatchObject({ code: 'TEACHER_HAS_DATA', blockers: { classes: 1, assignmentsWithWork: 1, institutionRoles: 0 } });
    const staff = await User.create({ firebaseUid: 'acc-staff', email: 'staff@example.com', role: 'teacher' });
    await InstitutionMember.create({ institutionId: klass._id, userId: staff._id, role: 'INSTITUTION_ADMIN', status: 'ACTIVE' });
    expect((await act(staff._id, 'change-to-student')).body.blockers).toEqual({ classes: 0, assignmentsWithWork: 0, institutionRoles: 1 });
    expect((await act(student._id, 'change-to-student')).body.code).toBe('ALREADY_STUDENT');
    for (const id of [teacher._id, staff._id]) expect((await User.findById(id).lean()).role).toBe('teacher');
    expect(await AdminAuditLog.countDocuments()).toBe(0);
  });

  test('teacher to student: same login, email and id; old session refused; plan, wallet and credits kept; audit; repeat is idempotent', async () => {
    const free = await User.create({ firebaseUid: 'acc-free', email: 'free.teacher@example.com', role: 'teacher', displayName: 'Free Teacher' });
    await require('../src/services/credit.service').getOrCreateWallet(free);
    const walletBefore = await CreditWallet.findOne({ userId: free._id }).lean();
    const planBefore = (await User.findById(free._id).lean()).plan;
    const oldToken = tokenFor(free, 60);
    expect((await me(oldToken)).status).toBe(200);
    const preview = await request(app).get(`/api/admin/users/${free._id}/change-to-student`).set(bearer(tokenFor(admin, 5)));
    expect(preview.body).toMatchObject({ eligible: true, reason: null, blockers: { classes: 0, assignmentsWithWork: 0, institutionRoles: 0 } });
    const res = await act(free._id, 'change-to-student', { requestId: 'request-role-1' });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ _id: String(free._id), email: 'free.teacher@example.com', role: 'student', accountStatus: 'active' });
    expect(res.body.keeps).toEqual({ plan: expect.anything(), credits: expect.any(Number) });
    const stored = await User.findById(free._id).lean();
    expect(stored).toMatchObject({ firebaseUid: 'acc-free', role: 'student', roleChange: { from: 'teacher', to: 'student', requestId: 'request-role-1' } });
    expect(String(stored.plan)).toBe(String(planBefore));
    expect(await CreditWallet.findOne({ userId: free._id }).lean()).toEqual(walletBefore);
    expect([(await me(oldToken)).status, (await me(oldToken)).body.code]).toEqual([401, 'AUTH_EXPIRED']);
    await new Promise(r => setTimeout(r, 1100));
    const fresh = await me(jwt.sign({ id: String(free._id), firebaseUid: 'acc-free', role: 'student' }, process.env.JWT_SECRET, { expiresIn: '1h' }));
    expect(fresh.status).toBe(200);
    const repeat = await act(free._id, 'change-to-student', { requestId: 'request-role-1' });
    expect(repeat.body).toMatchObject({ idempotent: true });
    const audit = await AdminAuditLog.find({ targetId: String(free._id) }).lean();
    expect(audit).toEqual([expect.objectContaining({ action: 'USER_ROLE_CHANGED', before: { role: 'teacher' }, after: { role: 'student' } })]);
    expect(audit[0].note).toMatch(/^kept: plan .+, credits \d+/);
  });
});
