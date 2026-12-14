'use strict';
// After a self role change (selfRoleChange.service.js) with classes and work in the account. A class whose owner is now a student is paused:
// its students keep reading, new work and new members are refused with the existing message, and it opens again when the owner changes
// back. Nobody joins their own class. A class member who became a teacher stays a class member for their teacher (profile page, uploads of
// their work). Active classes still stop the deletion of the account, whatever the role. Nothing is deleted. Synthetic people only.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.AUDIO_STT_ENABLED = 'true';

const mockFirebase = { updateUser: jest.fn(async () => ({})), revokeRefreshTokens: jest.fn(async () => undefined), verifyIdToken: jest.fn() };
jest.mock('../src/config/firebase', () => ({ auth: () => mockFirebase }));
jest.mock('../src/services/imagePreflight.service', () => ({ ...jest.requireActual('../src/services/imagePreflight.service'), evaluateImage: async () => ({ ready: true, checks: [] }) }));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Membership = require('../src/models/membership.model');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const FlashcardSet = require('../src/models/FlashcardSet');
const accounts = require('../src/services/accountStatus.service');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');

const WORK = 'This class is not accepting new work right now. Contact your teacher.';
const MEMBERS = 'This class is not accepting new students right now. Contact your teacher.';
const tokenFor = (user, secondsAgo = 0) => jwt.sign({ id: String(user._id), firebaseUid: user.firebaseUid, role: user.role,
  iat: Math.floor(Date.now() / 1000) - secondsAgo }, process.env.JWT_SECRET, { expiresIn: '1h' });
const reload = user => User.findById(user._id).lean();

describe('classes and members after a self role change', () => {
  let teacher; let member; let newcomer; let admin; let klass; let essay; let speaking; let set;
  const as = async user => ({ Authorization: `Bearer ${tokenFor(await reload(user))}` });
  let n = 0;
  async function changeRole(user, to) {
    const res = await request(app).post('/api/users/me/role-change').set(await as(user)).send({ to, requestId: `paused-class-${n += 1}` });
    expect([res.status, res.body.code]).toEqual([200, undefined]);
    // The next token in these tests may be signed in the same second; the server compares whole seconds, so it is accepted.
  }
  const join = async (user, joinCode = 'PAUSE1') => request(app).post('/api/memberships/join').set(await as(user)).send({ joinCode });
  const counts = async () => Object.fromEntries(await Promise.all([User, Class, Assignment, Membership, Submission, SubmissionFeedback, FlashcardSet]
    .map(async model => [model.modelName, await model.countDocuments()])));

  beforeAll(connectInMemoryMongo);
  afterAll(disconnectInMemoryMongo);
  beforeEach(async () => {
    await clearDatabase();
    await seedTestPlans();
    const person = (name, role) => User.create({ firebaseUid: `pc-${name}`, email: `${name}@example.com`, role, displayName: `Test ${name}` });
    [teacher, member, newcomer, admin] = [await person('teacher', 'teacher'), await person('member', 'student'), await person('newcomer', 'student'), await person('admin', 'admin')];
    klass = await Class.create({ name: 'Writing 7B', teacher: teacher._id, joinCode: 'PAUSE1' });
    essay = await Assignment.create({ title: 'My town', class: klass._id, teacher: teacher._id, qrToken: 'pc-essay', resourceType: 'essay', allowGuestSubmission: true });
    speaking = await Assignment.create({ title: 'Talk about a place', writingType: 'speaking', resourceType: 'speaking', class: klass._id, teacher: teacher._id,
      deadline: new Date(Date.now() + 86400000), qrToken: 'pc-speaking', speaking: { maxRecordingSeconds: 180 } });
    set = await FlashcardSet.create({ title: 'Verbs', ownerId: teacher._id, cards: [{ front: 'go', back: 'went' }] });
    await Membership.create({ class: klass._id, student: member._id, status: 'active' });
    const work = await Submission.create({ class: klass._id, assignment: essay._id, student: member._id, status: 'submitted', submittedAt: new Date() });
    await SubmissionFeedback.create({ submissionId: work._id, classId: klass._id, studentId: member._id, teacherId: teacher._id, overallScore: 70 });
  });

  test('reproduction: the classes of a teacher who became a student take no new work and no new members; existing work stays readable', async () => {
    const png = await require('./fixtures/imagePreflightPage').pageImage();
    const before = await counts();
    await changeRole(teacher, 'student');
    const upload = await request(app).post(`/api/submissions/${essay._id}`).set(await as(member)).attach('files', png, { filename: 'page.png', contentType: 'image/png' });
    expect([upload.status, upload.body.code, upload.body.message]).toEqual([403, 'TEACHER_ACCOUNT_INACTIVE', WORK]);
    await expect(require('../src/services/audio/speakingSubmission.service').prepareStudentUpload({ user: member, assignmentId: String(speaking._id),
      requestId: 'speaking-request-0001' })).rejects.toMatchObject({ code: 'TEACHER_ACCOUNT_INACTIVE', message: WORK });
    const study = await request(app).post(`/api/flashcards/${set._id}/submissions`).set(await as(member)).send({ results: [], score: 1, timeTaken: 10 });
    expect([study.status, study.body.code]).toEqual([403, 'TEACHER_ACCOUNT_INACTIVE']);
    const joined = await join(newcomer);
    expect([joined.status, joined.body.code, joined.body.message]).toEqual([403, 'TEACHER_ACCOUNT_INACTIVE', MEMBERS]);
    const code = await request(app).get('/api/classes/join/PAUSE1');
    expect([code.status, code.body.code]).toEqual([403, 'TEACHER_ACCOUNT_INACTIVE']);
    expect((await request(app).get('/api/guest/assignments/pc-essay')).status).toBe(404);
    // Reading goes on.
    expect((await request(app).get('/api/memberships/mine').set(await as(member))).body.data).toHaveLength(1);
    expect((await request(app).get('/api/assignments/my').set(await as(member))).body.data.length).toBeGreaterThanOrEqual(2);
    expect((await request(app).get('/api/submissions/my').set(await as(member))).body.data).toHaveLength(1);
    expect(await counts()).toEqual(before);
  });

  test('the classes open again when the owner changes back', async () => {
    expect(await accounts.teacherAcceptsWork(teacher._id)).toBe(true);
    await changeRole(teacher, 'student');
    expect(await accounts.teacherAcceptsWork(teacher._id)).toBe(false);
    await changeRole(teacher, 'teacher');
    expect(await accounts.teacherAcceptsWork(teacher._id)).toBe(true);
    expect((await join(newcomer)).status).toBe(200);
    expect((await request(app).get('/api/classes/mine').set(await as(teacher))).body.data).toHaveLength(1);
  });

  test('nobody joins their own class; another class can still be joined', async () => {
    await changeRole(teacher, 'student');
    const own = await join(teacher);
    expect([own.status, own.body.code, own.body.message]).toEqual([403, 'OWN_CLASS', 'You cannot join your own class.']);
    expect(await Membership.countDocuments({ student: teacher._id })).toBe(0);
    const colleague = await User.create({ firebaseUid: 'pc-colleague', email: 'colleague@example.com', role: 'teacher' });
    await Class.create({ name: 'Other class', teacher: colleague._id, joinCode: 'OTHER1' });
    expect((await join(teacher, 'OTHER1')).status).toBe(200);
  });

  test('a member who became a teacher: their teacher still opens their profile; strangers and admins stay hidden', async () => {
    const look = async (user, target) => (await request(app).get(`/api/users/${target._id}`).set(await as(user))).status;
    await changeRole(member, 'teacher');
    expect(await look(teacher, member)).toBe(200);
    expect(await look(member, teacher)).toBe(403);                         // a former student gets no access to their teacher's account
    const stranger = await User.create({ firebaseUid: 'pc-stranger', email: 'stranger@example.com', role: 'teacher' });
    expect(await look(stranger, member)).toBe(403);
    expect(await look(teacher, newcomer)).toBe(403);                       // not a member
    await Membership.create({ class: klass._id, student: admin._id, status: 'active' });
    expect(await look(teacher, admin)).toBe(403);
    await Membership.updateOne({ student: member._id }, { $set: { status: 'left' } });
    expect(await look(teacher, member)).toBe(403);
  });

  test('a member who became a teacher: work uploaded for them goes to their own account, not to a second guest record', async () => {
    await changeRole(member, 'teacher');
    const check = async (assignment, email) => (await request(app).post(`/api/assignments/${assignment._id}/teacher-uploads/check`).set(await as(teacher))
      .send({ students: [{ name: 'Test Person', email }] })).body.data.students[0];
    expect((await check(essay, 'member@example.com')).errors).toEqual({ email: 'This student already submitted their own work for this assignment. Open it from the submissions list.' });
    const second = await Assignment.create({ title: 'My school', class: klass._id, teacher: teacher._id, qrToken: 'pc-essay-2', resourceType: 'essay' });
    expect((await check(second, 'member@example.com')).account).toBe('member');
    expect((await check(second, 'newcomer@example.com')).account).toBe('guest');
  });

  test('speaking: the recording of a member who became a teacher goes to their own account', async () => {
    await changeRole(member, 'teacher');
    const check = async email => (await request(app).post(`/api/speaking/assignments/${speaking._id}/teacher-uploads/check`).set(await as(teacher))
      .send({ students: [{ name: 'Test Person', email }] })).body.data?.students?.[0]?.account;
    expect(await check('member@example.com')).toBe('member');
    expect(await check('newcomer@example.com')).toBe('guest');
  });

  test('active classes stop the deletion of the account whatever the role, and the message says what to do', async () => {
    const state = async () => (await request(app).get('/api/users/me/deletion').set(await as(teacher))).body.data;
    expect(await state()).toMatchObject({ allowed: false, blockers: { activeClasses: 1 } });
    await changeRole(teacher, 'student');
    expect(await state()).toMatchObject({ allowed: false, role: 'student', blockers: { activeClasses: 1, paidSubscription: false } });
    const res = await request(app).post('/api/users/me/deletion').set(await as(teacher)).send({ confirm: 'DELETE', requestId: 'paused-delete-01' });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('Change your role back to teacher and archive your 1 active class before deleting your account.');
    expect(await reload(teacher)).toMatchObject({ isActive: true });
    await Class.updateOne({ _id: klass._id }, { $set: { status: 'archived' } });
    expect(await state()).toMatchObject({ allowed: true, blockers: { activeClasses: 0 } });
    expect((await request(app).get('/api/users/me/deletion').set(await as(newcomer))).body.data).toMatchObject({ allowed: true });
  });
});
