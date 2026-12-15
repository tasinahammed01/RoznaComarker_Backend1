'use strict';
// Regression guard for "a new teacher account saw another teacher's My Classes". The cause was the browser's in-memory cache
// (frontend fix: account-scoped cache); this guard pins that the server never answers one teacher's class list or class
// pages with another teacher's classes, also when both teach in the same institution. Synthetic data only.
process.env.JWT_SECRET = 'class-list-isolation-secret';
process.env.NODE_ENV = 'test';
process.env.FRONTEND_URL = 'https://school.example';
process.env.UPLOAD_BASE_PATH = 'uploads/class-list-isolation';
process.env.SENSITIVE_RATE_LIMIT_MAX = '100000';
for (const name of ['AUTH_READ_RATE_LIMIT_MAX', 'AUTH_WRITE_RATE_LIMIT_MAX', 'BASELINE_RATE_LIMIT_MAX', 'COARSE_IP_RATE_LIMIT_MAX']) process.env[name] = '1000000';
const crypto = require('crypto');
const request = require('supertest');
const app = require('../src/app');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Membership = require('../src/models/membership.model');
const Institution = require('../src/models/Institution');
const InstitutionMember = require('../src/models/InstitutionMember');
const { connectInMemoryMongo, disconnectInMemoryMongo } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { signTestJwt } = require('./helpers/auth');

jest.setTimeout(120000);
let teacherA, teacherB, tokenA, tokenB, classA, studentA;
const as = (token, url) => request(app).get(url).set('Authorization', `Bearer ${token}`);
const MARK = 'ZZALPHA';
const leaks = res => (res.text || '').includes(MARK) || (res.text || '').includes(String(classA._id));
const joinCode = () => `I${crypto.randomBytes(4).toString('hex')}`.toUpperCase();

beforeAll(async () => {
  await connectInMemoryMongo(); await seedTestPlans();
  teacherA = await User.create({ firebaseUid: crypto.randomUUID(), email: 'teacher-a@example.test', role: 'teacher', displayName: 'Teacher Alpha' });
  teacherB = await User.create({ firebaseUid: crypto.randomUUID(), email: 'teacher-b@example.test', role: 'teacher', displayName: 'Teacher Beta' });
  tokenA = signTestJwt({ id: teacherA._id, role: 'teacher', firebaseUid: teacherA.firebaseUid });
  tokenB = signTestJwt({ id: teacherB._id, role: 'teacher', firebaseUid: teacherB.firebaseUid });
  classA = await Class.create({ name: `${MARK}-CLASS-ONE`, description: `${MARK}-DESC`, teacher: teacherA._id, joinCode: joinCode() });
  await Class.create({ name: `${MARK}-CLASS-ARCHIVED`, teacher: teacherA._id, joinCode: joinCode(), status: 'archived' });
  await Assignment.create({ title: `${MARK}-ASSIGNMENT`, class: classA._id, teacher: teacherA._id, qrToken: `qr-${crypto.randomUUID()}`, resourceType: 'essay' });
  studentA = await User.create({ firebaseUid: crypto.randomUUID(), email: 'zzalpha-student@example.test', role: 'student', displayName: `${MARK} Student` });
  await Membership.create({ class: classA._id, student: studentA._id, status: 'active' });
});

afterAll(async () => { await disconnectInMemoryMongo(); });

describe('one teacher never receives another teacher\'s classes', () => {
  it.each(['active', 'archived'])('My Classes (%s) for a new teacher is empty, while the owner still sees theirs', async status => {
    const mine = await as(tokenA, `/api/classes/mine?status=${status}`);
    expect(mine.status).toBe(200);
    expect(mine.body.data.length).toBe(1);
    const other = await as(tokenB, `/api/classes/mine?status=${status}`);
    expect(other.status).toBe(200);
    expect(other.body.data).toEqual([]);
    expect(leaks(other)).toBe(false);
  });

  it('classes offered for a semester copy are only the teacher\'s own', async () => {
    expect((await as(tokenA, '/api/classes/copyable')).body.data.length).toBeGreaterThan(0);
    const other = await as(tokenB, '/api/classes/copyable');
    expect(other.status).toBe(200);
    expect(other.body.data).toEqual([]);
    expect(leaks(other)).toBe(false);
  });

  it('the other teacher\'s class pages are refused and carry none of its data', async () => {
    const id = classA._id;
    for (const url of [`/api/classes/${id}/summary`, `/api/classes/${id}/students`, `/api/classes/${id}/submission-activity`,
      `/api/classes/${id}/invitations`, `/api/classes/${id}/copy-preview`, `/api/classes/${id}/students/${studentA._id}/progress`]) {
      const res = await as(tokenB, url);
      // 403 or 404: the class summary still answers 403 (moving it to 404 is a listed follow-up); never a success.
      expect({ url, refused: res.status >= 400 && res.status < 500 }).toEqual({ url, refused: true });
      expect({ url, leaks: leaks(res) }).toEqual({ url, leaks: false });
    }
    expect((await as(tokenA, `/api/classes/${id}/summary`)).status).toBe(200);
  });

  it('teaching in the same institution does not put a colleague\'s classes in My Classes', async () => {
    const institution = await Institution.create({ name: 'ZZ Test Institution', ownerUserId: teacherA._id, status: 'ACTIVE' });
    await Class.updateMany({ teacher: teacherA._id }, { $set: { institutionId: institution._id } });
    await InstitutionMember.create({ institutionId: institution._id, userId: teacherA._id, role: 'INSTITUTION_OWNER', status: 'ACTIVE', joinedAt: new Date() });
    await InstitutionMember.create({ institutionId: institution._id, userId: teacherB._id, role: 'TEACHER', status: 'ACTIVE', joinedAt: new Date() });
    for (const status of ['active', 'archived']) {
      const other = await as(tokenB, `/api/classes/mine?status=${status}`);
      expect(other.status).toBe(200);
      expect(other.body.data).toEqual([]);
    }
    const summary = await as(tokenB, `/api/classes/${classA._id}/summary`);
    expect(summary.status >= 400 && summary.status < 500).toBe(true);
    expect(leaks(summary)).toBe(false);
  });
});
