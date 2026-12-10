'use strict';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.NODE_ENV = 'test';

jest.mock('../src/services/ocrPipeline.service', () => ({
  runOcrAndPersist: jest.fn().mockResolvedValue(undefined),
  runOcrAndPersistForFiles: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('../src/services/autoRubricDesigner.service', () => ({
  autoGenerateRubricDesignerForSubmission: jest.fn().mockResolvedValue(undefined)
}));

const request = require('supertest');
const app = require('../src/app');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Worksheet = require('../src/models/Worksheet');
const { suggestionsHidden } = require('../src/services/assignmentAccessPolicy.service');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { signTestJwt } = require('./helpers/auth');
const { seedTestPlans } = require('./helpers/seedTestPlans');

describe('"Hide error suggestions from students" assignment setting', () => {
  let teacher; let klass; let token;
  const auth = call => call.set('Authorization', `Bearer ${token}`);
  const future = () => new Date(Date.now() + 86400000).toISOString();
  const createEssay = body => auth(request(app).post('/api/assignments'))
    .send({ title: 'Essay', writingType: 'essay', classId: String(klass._id), deadline: future(), ...body });
  const make = overrides => Assignment.create({ title: 'Stored', deadline: new Date(Date.now() + 86400000),
    class: klass._id, teacher: teacher._id, qrToken: `hide-${Math.random()}`, resourceType: 'essay', ...overrides });

  beforeAll(connectInMemoryMongo);
  afterAll(disconnectInMemoryMongo);
  beforeEach(async () => {
    await clearDatabase();
    await seedTestPlans();
    teacher = await User.create({ firebaseUid: 'hide-setting-t', email: 'hide-setting-t@example.com', role: 'teacher' });
    klass = await Class.create({ name: 'Hide Class', teacher: teacher._id, joinCode: 'HIDESET1' });
    token = signTestJwt({ id: teacher._id, firebaseUid: teacher.firebaseUid, role: 'teacher' });
  });

  test('is off by default on create, and existing assignments without the field read as off', async () => {
    const res = await createEssay({});
    expect(res.status).toBeLessThan(300);
    expect((await Assignment.findById(res.body.data._id).lean()).hideSuggestionsFromStudents).toBeUndefined();
    await Assignment.collection.insertOne({ title: 'Legacy', class: klass._id, teacher: teacher._id, deadline: new Date(), qrToken: 'legacy-hide' });
    const legacy = await Assignment.collection.findOne({ qrToken: 'legacy-hide' });
    expect('hideSuggestionsFromStudents' in legacy).toBe(false);
    expect(suggestionsHidden(legacy)).toBe(false);
  });

  test('create stores true for Writing; a non-boolean value is rejected', async () => {
    const on = await createEssay({ hideSuggestionsFromStudents: true });
    expect(on.status).toBeLessThan(300);
    expect((await Assignment.findById(on.body.data._id).lean()).hideSuggestionsFromStudents).toBe(true);
    const bad = await createEssay({ hideSuggestionsFromStudents: 'maybe' });
    expect(bad.status).toBe(400);
  });

  test('edit turns it on and off for Writing and Speaking; Worksheets ignore it', async () => {
    for (const resourceType of ['essay', 'speaking']) {
      const a = await make({ resourceType });
      const on = await auth(request(app).patch(`/api/assignments/${a._id}`)).send({ hideSuggestionsFromStudents: true });
      expect(on.status).toBe(200);
      expect((await Assignment.findById(a._id).lean()).hideSuggestionsFromStudents).toBe(true);
      const off = await auth(request(app).patch(`/api/assignments/${a._id}`)).send({ hideSuggestionsFromStudents: false });
      expect(off.status).toBe(200);
      expect((await Assignment.findById(a._id).lean()).hideSuggestionsFromStudents).toBeUndefined();
    }
    const ws = await Worksheet.create({ title: 'Sheet', assignmentDeadline: new Date(), createdBy: teacher._id });
    const sheet = await make({ resourceType: 'worksheet', resourceId: String(ws._id) });
    const res = await auth(request(app).patch(`/api/assignments/${sheet._id}`)).send({ hideSuggestionsFromStudents: true });
    expect(res.status).toBe(200);
    expect((await Assignment.findById(sheet._id).lean()).hideSuggestionsFromStudents).toBeUndefined();
  });

  test('an edit that does not mention the setting keeps it', async () => {
    const a = await make({ hideSuggestionsFromStudents: true });
    const res = await auth(request(app).patch(`/api/assignments/${a._id}`)).send({ title: 'Renamed' });
    expect(res.status).toBe(200);
    expect((await Assignment.findById(a._id).lean())).toMatchObject({ title: 'Renamed', hideSuggestionsFromStudents: true });
  });

  test('another teacher cannot change it (404)', async () => {
    const a = await make({});
    const other = await User.create({ firebaseUid: 'hide-setting-o', email: 'hide-setting-o@example.com', role: 'teacher' });
    const res = await request(app).patch(`/api/assignments/${a._id}`)
      .set('Authorization', `Bearer ${signTestJwt({ id: other._id, firebaseUid: other.firebaseUid, role: 'teacher' })}`)
      .send({ hideSuggestionsFromStudents: true });
    expect(res.status).toBe(404);
    expect((await Assignment.findById(a._id).lean()).hideSuggestionsFromStudents).toBeUndefined();
  });

  test('duplicate keeps the setting (on and off)', async () => {
    const target = await Class.create({ name: 'Target', teacher: teacher._id, joinCode: 'HIDESET2' });
    for (const value of [true, false]) {
      const a = await make({ hideSuggestionsFromStudents: value, writingType: 'essay' });
      const res = await auth(request(app).post(`/api/assignments/${a._id}/duplicate`))
        .send({ targetClassId: String(target._id), title: `Copy ${value}`, deadline: future() });
      expect(res.status).toBe(200);
      expect((await Assignment.findById(res.body.data._id).lean()).hideSuggestionsFromStudents).toBe(value ? true : undefined);
    }
  });

  test('semester copy keeps the setting', async () => {
    const old = await Class.create({ name: 'Old', teacher: teacher._id, joinCode: 'HIDESET3', status: 'archived', isActive: true });
    const on = await make({ class: old._id, title: 'On', hideSuggestionsFromStudents: true });
    const off = await make({ class: old._id, title: 'Off' });
    const res = await auth(request(app).post(`/api/classes/${old._id}/copy-semester`))
      .send({ requestId: 'hide-copy-1', newClass: { name: 'New' }, assignmentIds: [String(on._id), String(off._id)], deadlineMode: 'unset' });
    expect(res.status).toBe(200);
    const copied = await Assignment.find({ class: res.body.data.class._id }).lean();
    expect(copied.find(x => x.title === 'On').hideSuggestionsFromStudents).toBe(true);
    expect(copied.find(x => x.title === 'Off').hideSuggestionsFromStudents).toBeUndefined();
  });
});
