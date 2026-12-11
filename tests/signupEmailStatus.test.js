'use strict';
// Client request: signing up with the email of a removed account (deleted by its owner or removed by an admin) says
// "This email belongs to a deleted account. Contact your administrator to restore it." instead of "An account already exists".
// Firebase already tells anyone that an email is in use (auth/email-already-in-use); this check adds only whether that email is a
// removed account. It says nothing for active, suspended or unknown emails (all answer false, with the same shape), changes nothing,
// and is rate limited. Synthetic people only.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = 'true';   // as in production (behind Nginx): each test request has its own address

const request = require('supertest');
const app = require('../src/app');
const User = require('../src/models/user.model');
const AdminAuditLog = require('../src/models/AdminAuditLog');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');

const URL = '/api/auth/signup-email-status';
const ask = (email, ip = '10.0.0.1') => request(app).post(URL).set('X-Forwarded-For', ip).send(email === undefined ? {} : { email });

describe('signup email status (removed accounts only)', () => {
  beforeAll(connectInMemoryMongo);
  afterAll(disconnectInMemoryMongo);
  beforeEach(async () => {
    await clearDatabase();
    await User.create([
      { firebaseUid: 'se-active', email: 'active.person@example.com', role: 'student' },
      { firebaseUid: 'se-suspended', email: 'paused.person@example.com', role: 'teacher', accountStatus: 'suspended', isActive: false },
      { firebaseUid: 'se-old-inactive', email: 'old.inactive@example.com', role: 'student', isActive: false },
      { firebaseUid: 'se-self-deleted', email: 'gone.self@example.com', role: 'student', accountStatus: 'removed', isActive: false,
        statusChange: { from: 'active', to: 'removed', at: new Date() } },
      { firebaseUid: 'se-admin-removed', email: 'gone.admin@example.com', role: 'teacher', accountStatus: 'removed', isActive: false }
    ]);
  });

  test('reproduction: a removed account email (owner-deleted or admin-removed) answers removedAccount true', async () => {
    for (const [email, ip] of [['gone.self@example.com', '10.0.1.1'], ['  Gone.Admin@Example.COM ', '10.0.1.2']]) {
      const res = await ask(email, ip);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, data: { removedAccount: true } });
    }
  });

  test('active, suspended, older deactivated and unknown emails all answer the same false (nothing about them is revealed)', async () => {
    const answers = [];
    for (const [i, email] of ['active.person@example.com', 'paused.person@example.com', 'old.inactive@example.com', 'nobody@example.com'].entries()) {
      const res = await ask(email, `10.0.2.${i + 1}`);
      answers.push([res.status, res.body]);
    }
    expect(answers).toEqual(Array(4).fill([200, { success: true, data: { removedAccount: false } }]));
  });

  test('nothing is changed or audited', async () => {
    const before = await User.find().sort({ email: 1 }).lean();
    await ask('gone.self@example.com', '10.0.3.1');
    await ask('active.person@example.com', '10.0.3.1');
    expect(await User.find().sort({ email: 1 }).lean()).toEqual(before);
    expect(await AdminAuditLog.countDocuments()).toBe(0);
  });

  test('invalid requests are refused without a lookup', async () => {
    expect((await ask(undefined, '10.0.4.1')).status).toBe(400);
    expect((await ask('not-an-email', '10.0.4.1')).status).toBe(400);
    expect((await ask(['gone.self@example.com'], '10.0.4.1')).status).toBe(400);
    expect((await ask({ $ne: null }, '10.0.4.1')).status).toBe(400);
    expect((await ask(`${'a'.repeat(320)}@example.com`, '10.0.4.1')).status).toBe(400);
  });

  test('rate limited per email (10 in 15 minutes) and per address (30 in 15 minutes)', async () => {
    for (let i = 0; i < 10; i += 1) expect((await ask('limit.check@example.com', `10.0.5.${i + 1}`)).status).toBe(200);
    const limited = await ask('limit.check@example.com', '10.0.5.200');   // counters last 15 minutes: a fresh email
    expect(limited.status).toBe(429);
    expect(limited.body.data).toBeUndefined();
    for (let i = 0; i < 30; i += 1) expect((await ask(`person${i}@example.com`, '10.0.6.1')).status).toBe(200);
    expect((await ask('another@example.com', '10.0.6.1')).status).toBe(429);
  });
});
