'use strict';
// POST /api/trial/start and GET /api/trial/status with the trial switched on: the human check comes first, then the demo assignment and
// its owner's credits, then the slot. No handwriting read, image check or AI call happens here.
process.env.JWT_SECRET = 'free-trial-start-secret';
process.env.NODE_ENV = 'test';
const crypto = require('crypto');
const request = require('supertest');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { classWithEssay } = require('./helpers/similarityFixtures');
const { createApp } = require('./helpers/freeTrialApp');
const Assignment = require('../src/models/assignment.model');
const User = require('../src/models/user.model');
const Submission = require('../src/models/Submission');
const TrialCounter = require('../src/models/TrialCounter');
const TrialSession = require('../src/models/TrialSession');
const credits = require('../src/services/assessmentCreditRouter.service');
const humanCheck = require('../src/services/freeTrialHumanCheck.service');

jest.setTimeout(60000);
let app, demo, ipSeq = 0;
beforeAll(async () => { await connectInMemoryMongo(); app = createApp(); });
afterAll(disconnectInMemoryMongo);
beforeEach(async () => {
  await clearDatabase();
  await seedTestPlans();
  demo = await classWithEssay({ label: 'demo' });
  await Assignment.updateOne({ _id: demo.assignment._id }, { $set: { rubrics: { criteria: [{ name: 'Ideas', weight: 100, levels: [
    { title: 'Strong', score: 10, description: 'Clear.' }, { title: 'Weak', score: 4, description: 'Unclear.' }] }] } } });
  process.env.FREE_TRIAL_ENABLED = 'true';
  process.env.OCR_SOURCE_MODE = 'gpt_vision_exact';
  process.env.FREE_TRIAL_ASSIGNMENT_ID = String(demo.assignment._id);
});
afterEach(() => {
  jest.restoreAllMocks();
  for (const name of Object.keys(process.env)) if (name.startsWith('FREE_TRIAL_') || name === 'OCR_SOURCE_MODE') delete process.env[name];
});
const start = (visitorId = crypto.randomUUID(), ip = `198.51.100.${++ipSeq}`) =>
  request(app).post('/api/trial/start').set('X-Forwarded-For', ip).send({ visitorId });
const status = async () => (await request(app).get('/api/trial/status')).body.data;
const nothingCounted = async () => {
  expect(await TrialCounter.countDocuments()).toBe(0);
  expect(await TrialSession.countDocuments()).toBe(0);
};

test('a start answers a token and its expiry only, is never cached and creates no submission', async () => {
  expect(await status()).toEqual({ enabled: true, available: true });
  const res = await start();
  expect(res.status).toBe(201);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.body).toEqual({ success: true, data: { token: expect.stringMatching(/^[\w-]{43}$/), expiresAt: expect.any(String) } });
  expect(await Submission.countDocuments()).toBe(0);
});

test('when today is full, status says not available and a start is refused in plain words', async () => {
  process.env.FREE_TRIAL_DAILY_CAP = '1';
  expect((await start()).status).toBe(201);
  expect(await status()).toEqual({ enabled: true, available: false });
  const res = await start();
  expect([res.status, res.body.code]).toEqual([429, 'TRIAL_FULL']);
  expect(res.body.message).toBe("Today's free tries are used up. Try again tomorrow or create a free account.");
});

test('the address comes from the trusted proxy: one address gets 3 tries, and an invented address in front changes nothing', async () => {
  const codes = [];
  for (let i = 0; i < 4; i += 1) codes.push((await start(undefined, '203.0.113.50')).status);
  expect(codes).toEqual([201, 201, 201, 429]);
  expect((await start(undefined, '10.9.9.9, 203.0.113.50')).body.code).toBe('TRIAL_ADDRESS_LIMIT');
});

test('a refused human check stops the start before anything is counted or read', async () => {
  jest.spyOn(humanCheck, 'verifyHuman').mockResolvedValue(false);
  const find = jest.spyOn(Assignment, 'findOne');
  const res = await start();
  expect([res.status, res.body.code]).toEqual([403, 'TRIAL_CHECK_FAILED']);
  expect(find).not.toHaveBeenCalled();
  await nothingCounted();
});

test('a human check that breaks refuses instead of letting the visitor in', async () => {
  jest.spyOn(humanCheck, 'verifyHuman').mockRejectedValue(new Error('synthetic outage'));
  const res = await start();
  expect([res.status, res.body.code]).toEqual([503, 'TRIAL_UNAVAILABLE']);
  expect(JSON.stringify(res.body)).not.toContain('synthetic');
  await nothingCounted();
});

test.each([
  ['the demo assignment is closed', () => Assignment.updateOne({ _id: demo.assignment._id }, { $set: { isActive: false } })],
  ['the demo assignment also accepts ordinary guests', () => Assignment.updateOne({ _id: demo.assignment._id }, { $set: { allowGuestSubmission: true } })],
  ['the demo assignment is not an essay', () => Assignment.updateOne({ _id: demo.assignment._id }, { $set: { resourceType: 'worksheet' } })],
  ['the demo assignment has no complete rubric', () => Assignment.updateOne({ _id: demo.assignment._id }, { $unset: { rubrics: 1, rubric: 1 } })],
  ['the demo teacher is deactivated', () => User.updateOne({ _id: demo.teacher.user._id }, { $set: { isActive: false } })],
  ['the assignment does not exist', () => { process.env.FREE_TRIAL_ASSIGNMENT_ID = '507f1f77bcf86cd799439011'; }]
])('%s: not available, and a start counts nothing', async (_name, change) => {
  await change();
  expect(await status()).toEqual({ enabled: true, available: false });
  const res = await start();
  expect([res.status, res.body.code]).toEqual([503, 'TRIAL_UNAVAILABLE']);
  await nothingCounted();
});

test('no credits left for the demo teacher: told like a full day, before a slot is counted', async () => {
  jest.spyOn(credits, 'canRunAssessment').mockResolvedValue({ allowed: false, availableCredits: 0 });
  const res = await start();
  expect([res.status, res.body.code]).toEqual([429, 'TRIAL_FULL']);
  expect(res.body.message).toBe("Today's free tries are used up. Try again tomorrow or create a free account.");
  await nothingCounted();
});

test('switched off again: a start is 404 and counts nothing', async () => {
  process.env.FREE_TRIAL_ENABLED = 'false';
  expect((await start()).status).toBe(404);
  await nothingCounted();
});

test('a missing browser id is 400', async () => {
  const res = await request(app).post('/api/trial/start').send({});
  expect([res.status, res.body.code]).toEqual([400, 'TRIAL_VISITOR_INVALID']);
});

test('routes that come later are still 404 with the trial on', async () => {
  expect((await request(app).get('/api/trial/result')).status).toBe(404);
});
