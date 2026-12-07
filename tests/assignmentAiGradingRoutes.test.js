'use strict';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.NODE_ENV = 'test';
process.env.FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:4200';
// AI grading settings through the HTTP API: create, edit, duplicate, semester copy, teacher reads, the access answer, the Pro rule (only an actual
// change needs Pro; admins exempt), ownership (404 to another teacher), students refused, and students and guests never see the settings.
jest.setTimeout(60000);
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Membership = require('../src/models/membership.model');
const Assignment = require('../src/models/assignment.model');
const Plan = require('../src/models/Plan');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { signTestJwt } = require('./helpers/auth');
const { seedTestPlans } = require('./helpers/seedTestPlans');

const settings = (strictness, grammarSpelling = true, coherenceLogic = true) => ({ strictness, checks: { grammarSpelling, coherenceLogic, factChecking: false } });
const DEFAULTS = settings('balanced');
const STRICT = settings('strict', false, true);
const deadline = () => new Date(Date.now() + 7 * 86400000).toISOString();
const PROFILE = { strictness: 'friendly', checks: { grammarSpelling: true, coherenceLogic: false, factChecking: true } };

let free; let pro; let other; let student; let klass; let otherClass;
const token = user => signTestJwt({ id: user._id, firebaseUid: user.firebaseUid, role: user.role });
const as = (user, req) => req.set('Authorization', `Bearer ${token(user)}`);
const stored = async id => (await Assignment.findById(id).lean()).aiGrading;

beforeAll(connectInMemoryMongo);
afterAll(disconnectInMemoryMongo);
beforeEach(async () => {
  await clearDatabase();
  await seedTestPlans();
  const proPlan = await Plan.create({ name: 'Pro', slug: 'pro_monthly', price: 20, isActive: true, limits: { classes: 100, assignments: 1000, students: 1000, submissions: 10000 } });
  free = await User.create({ firebaseUid: 'free-teacher', email: 'free-teacher@example.test', role: 'teacher', aiConfig: PROFILE });
  pro = await User.create({ firebaseUid: 'pro-teacher', email: 'pro-teacher@example.test', role: 'teacher', plan: proPlan._id });
  other = await User.create({ firebaseUid: 'other-teacher', email: 'other-teacher@example.test', role: 'teacher', plan: proPlan._id });
  student = await User.create({ firebaseUid: 'ai-student', email: 'ai-student@example.test', role: 'student' });
  klass = await Class.create({ name: 'Free class', teacher: free._id, joinCode: `F${new mongoose.Types.ObjectId().toString().slice(-7)}` });
  otherClass = await Class.create({ name: 'Second class', teacher: free._id, joinCode: `G${new mongoose.Types.ObjectId().toString().slice(-7)}` });
  await Membership.create({ student: student._id, class: klass._id, status: 'active' });
  process.env.AUDIO_STT_ENABLED = 'true';
});
afterEach(() => { delete process.env.AUDIO_STT_ENABLED; });

const createBody = (classId, extra = {}) => ({ title: 'Essay', writingType: 'essay', classId: String(classId), deadline: deadline(), ...extra });
async function proClass() {
  return Class.create({ name: 'Pro class', teacher: pro._id, joinCode: `P${new mongoose.Types.ObjectId().toString().slice(-7)}` });
}
const essayOf = (teacher, cls, extra = {}) => Assignment.create({ title: 'Essay', writingType: 'essay', resourceType: 'essay', class: cls._id, teacher: teacher._id,
  deadline: new Date(Date.now() + 86400000), qrToken: `qr-${new mongoose.Types.ObjectId()}`, ...extra });

describe('create', () => {
  test('a new Writing or Speaking assignment stores the defaults when none are sent', async () => {
    const essay = await as(free, request(app).post('/api/assignments').send(createBody(klass._id)));
    expect(essay.status).toBe(200);
    expect(await stored(essay.body.data._id)).toEqual(DEFAULTS);
    const speaking = await as(free, request(app).post('/api/assignments').send(createBody(klass._id, { resourceType: 'speaking', writingType: 'speaking' })));
    expect(speaking.status).toBe(200);
    expect(await stored(speaking.body.data._id)).toEqual(DEFAULTS);
  });

  test('a Free teacher may send the defaults but not other settings (403 AI_GRADING_PRO_REQUIRED, nothing created)', async () => {
    expect((await as(free, request(app).post('/api/assignments').send(createBody(klass._id, { aiGrading: DEFAULTS })))).status).toBe(200);
    const refused = await as(free, request(app).post('/api/assignments').send(createBody(klass._id, { title: 'Refused', aiGrading: STRICT })));
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('AI_GRADING_PRO_REQUIRED');
    expect(await Assignment.countDocuments({ title: 'Refused' })).toBe(0);
  });

  test('a Pro teacher creates Writing and Speaking assignments with their own settings', async () => {
    const cls = await proClass();
    const essay = await as(pro, request(app).post('/api/assignments').send(createBody(cls._id, { aiGrading: STRICT })));
    expect(essay.status).toBe(200);
    expect(await stored(essay.body.data._id)).toEqual(STRICT);
    const speaking = await as(pro, request(app).post('/api/assignments').send(createBody(cls._id, { resourceType: 'speaking', writingType: 'speaking',
      aiGrading: settings('friendly', true, false) })));
    expect(speaking.status).toBe(200);
    expect(await stored(speaking.body.data._id)).toEqual(settings('friendly', true, false));
  });

  test.each([
    [{ strictness: 'extreme', checks: { grammarSpelling: true, coherenceLogic: true } }],
    [{ strictness: 'strict', checks: { grammarSpelling: true, coherenceLogic: true, factChecking: true } }],
    ['strict']
  ])('invalid settings are refused with 400 AI_GRADING_INVALID (%#)', async (aiGrading) => {
    const cls = await proClass();
    const response = await as(pro, request(app).post('/api/assignments').send(createBody(cls._id, { aiGrading })));
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('AI_GRADING_INVALID');
  });

  test('a student cannot create an assignment (403)', async () => {
    expect((await as(student, request(app).post('/api/assignments').send(createBody(klass._id, { aiGrading: DEFAULTS })))).status).toBe(403);
  });
});

describe('edit', () => {
  const patch = (user, id, body) => as(user, request(app).patch(`/api/assignments/${id}`).send(body));

  test('a Pro teacher changes the settings; the response shows them', async () => {
    const assignment = await essayOf(pro, await proClass(), { aiGrading: DEFAULTS });
    const response = await patch(pro, assignment._id, { aiGrading: STRICT });
    expect(response.status).toBe(200);
    expect(response.body.data.aiGrading).toEqual(STRICT);
    expect(await stored(assignment._id)).toEqual(STRICT);
  });

  test('a Free teacher edits an assignment with custom settings (title change, same settings sent) but cannot change the settings', async () => {
    const assignment = await essayOf(free, klass, { aiGrading: STRICT });
    const ok = await patch(free, assignment._id, { title: 'Renamed', aiGrading: STRICT });
    expect(ok.status).toBe(200);
    expect((await Assignment.findById(assignment._id).lean()).title).toBe('Renamed');
    const refused = await patch(free, assignment._id, { title: 'Second rename', aiGrading: DEFAULTS });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('AI_GRADING_PRO_REQUIRED');
    const after = await Assignment.findById(assignment._id).lean();
    expect(after.title).toBe('Renamed');
    expect(after.aiGrading).toEqual(STRICT);
  });

  test('without aiGrading in the body the settings are untouched', async () => {
    const assignment = await essayOf(free, klass, { aiGrading: STRICT });
    expect((await patch(free, assignment._id, { title: 'Only title' })).status).toBe(200);
    expect(await stored(assignment._id)).toEqual(STRICT);
  });

  test('an essay not yet migrated: the teacher sees and may re-save the profile settings it grades with', async () => {
    const assignment = await essayOf(free, klass);
    const read = await as(free, request(app).get(`/api/assignments/teacher/${assignment._id}`));
    expect(read.body.data.aiGrading).toEqual(settings('friendly', true, false));
    expect((await patch(free, assignment._id, { aiGrading: settings('friendly', true, false) })).status).toBe(200);
    expect(await stored(assignment._id)).toEqual(settings('friendly', true, false));
  });

  test('another teacher gets 404 and nothing changes; a student gets 403', async () => {
    const assignment = await essayOf(free, klass, { aiGrading: DEFAULTS });
    expect((await patch(other, assignment._id, { aiGrading: STRICT })).status).toBe(404);
    expect((await patch(student, assignment._id, { aiGrading: STRICT })).status).toBe(403);
    expect(await stored(assignment._id)).toEqual(DEFAULTS);
  });

  test('a flashcard assignment refuses AI grading settings (400 AI_GRADING_NOT_APPLICABLE)', async () => {
    const FlashcardSet = require('../src/models/FlashcardSet');
    const set = await FlashcardSet.create({ title: 'Cards', ownerId: pro._id, cards: [{ front: 'a', back: 'b' }] });
    const assignment = await Assignment.create({ title: 'Cards', writingType: 'flashcard', resourceType: 'flashcard', resourceId: String(set._id),
      class: (await proClass())._id, teacher: pro._id, deadline: new Date(Date.now() + 86400000), qrToken: `qr-${new mongoose.Types.ObjectId()}` });
    const response = await patch(pro, assignment._id, { aiGrading: DEFAULTS });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('AI_GRADING_NOT_APPLICABLE');
  });
});

describe('duplicate and semester copy keep the original settings', () => {
  test('a Free teacher duplicates an assignment with custom settings: the copy keeps them', async () => {
    const source = await essayOf(free, klass, { aiGrading: STRICT });
    const response = await as(free, request(app).post(`/api/assignments/${source._id}/duplicate`)
      .send({ targetClassId: String(otherClass._id), title: 'Copy', deadline: deadline() }));
    expect(response.status).toBe(200);
    expect(await stored(response.body.data._id)).toEqual(STRICT);
  });

  test('duplicating an essay not yet migrated stores the profile settings it graded with', async () => {
    const source = await essayOf(free, klass);
    const response = await as(free, request(app).post(`/api/assignments/${source._id}/duplicate`)
      .send({ targetClassId: String(otherClass._id), title: 'Copy', deadline: deadline() }));
    expect(response.status).toBe(200);
    expect(await stored(response.body.data._id)).toEqual(settings('friendly', true, false));
  });

  test('semester copy copies each Writing assignment\'s settings', async () => {
    const custom = await essayOf(free, klass, { aiGrading: STRICT });
    const legacy = await essayOf(free, klass, { title: 'Legacy' });
    const response = await as(free, request(app).post(`/api/classes/${klass._id}/copy-semester`).send({ requestId: 'ai-grading-copy-1',
      newClass: { name: 'Next term' }, assignmentIds: [String(custom._id), String(legacy._id)], deadlineMode: 'unset' }));
    expect(response.status).toBe(200);
    const copies = await Assignment.find({ class: { $nin: [klass._id, otherClass._id] }, teacher: free._id }).lean();
    expect(Object.fromEntries(copies.map(c => [c.title, c.aiGrading]))).toEqual({ Essay: STRICT, Legacy: settings('friendly', true, false) });
  });
});

describe('reads', () => {
  test('the class list shows each Writing assignment\'s settings to its teacher', async () => {
    await essayOf(free, klass, { aiGrading: STRICT, title: 'Custom' });
    await essayOf(free, klass, { title: 'Legacy' });
    const response = await as(free, request(app).get(`/api/assignments/class/${klass._id}`));
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.body.data.map(a => [a.title, a.aiGrading]))).toEqual({ Custom: STRICT, Legacy: settings('friendly', true, false) });
  });

  test('access answer: Free false, Pro true; students refused', async () => {
    expect((await as(free, request(app).get('/api/assignments/ai-grading/access'))).body.data).toEqual({ canCustomize: false });
    expect((await as(pro, request(app).get('/api/assignments/ai-grading/access'))).body.data).toEqual({ canCustomize: true });
    expect((await as(student, request(app).get('/api/assignments/ai-grading/access'))).status).toBe(403);
  });

  test('students never receive the settings (assignment, list, QR)', async () => {
    const assignment = await essayOf(free, klass, { aiGrading: STRICT });
    const single = await as(student, request(app).get(`/api/assignments/${assignment._id}`));
    expect(single.status).toBe(200);
    expect(JSON.stringify(single.body)).not.toMatch(/aiGrading|strictness|grammarSpelling/);
    const list = await as(student, request(app).get('/api/assignments/my'));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toMatch(/aiGrading|strictness|grammarSpelling/);
    const qr = await as(student, request(app).get(`/api/assignments/qr/${assignment.qrToken}`));
    expect(qr.status).toBe(200);
    expect(qr.body.data.title).toBe('Essay');
    expect(JSON.stringify(qr.body)).not.toMatch(/aiGrading|strictness|grammarSpelling/);
  });

  test('the student identity filter removes aiGrading at any depth (guests and students)', () => {
    const identity = require('../src/services/studentTeacherIdentity.service');
    expect(identity.withoutInternal({ assignment: { title: 'x', aiGrading: STRICT } })).toEqual({ assignment: { title: 'x' } });
    expect(identity.assignmentForStudent({ title: 'x', aiGrading: STRICT })).not.toHaveProperty('aiGrading');
  });
});
