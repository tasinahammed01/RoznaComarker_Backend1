'use strict';
// The free trial, commit B3: a submission marked freeTrial is not opened by the ordinary guest routes, never gets an email, is never put in
// the similarity index and never gets the extra handwriting check. Each test also proves that an ordinary submission behaves as before.
process.env.JWT_SECRET = 'free-trial-isolation-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.FRONTEND_URL = 'https://school.example';
jest.mock('../src/services/email.service', () => ({ sendGuestSubmissionEmail: jest.fn(async () => ({ success: true })),
  sendTeacherSubmissionEmail: jest.fn(async () => ({ success: true })), sendRecoveryPortalEmail: jest.fn(async () => ({ success: true })),
  sendGuestRecoveryEmail: jest.fn(async () => ({ success: true })), verifyConnection: jest.fn(async () => ({ success: true })) }));
const express = require('express');
const request = require('supertest');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { classWithEssay, essay, words } = require('./helpers/similarityFixtures');
const hashFixture = require('./helpers/handwritingMechanicsHashFixture');
const Assignment = require('../src/models/assignment.model');
const SimilarityFingerprint = require('../src/models/SimilarityFingerprint');
const Submission = require('../src/models/Submission');
const access = require('../src/services/guestAccess.service');
const portal = require('../src/services/recoveryPortal.service');
const email = require('../src/services/email.service');
const similarity = require('../src/services/similarity/internal.service');
const mechanics = require('../src/services/handwritingMechanics/stage.service');
const pipeline = require('../src/services/canonicalCorrectionsPipeline.service');

jest.setTimeout(120000);
const EMAIL = 'invented.person@example.com';
let app, demo;
beforeAll(async () => {
  await connectInMemoryMongo();
  app = express();
  app.use(express.json());
  app.use('/api/guest', require('../src/routes/guestSubmission.routes'));
});
afterAll(disconnectInMemoryMongo);
beforeEach(async () => {
  await clearDatabase();
  jest.clearAllMocks();
  demo = await classWithEssay({ label: 'demo' });
  // Guests are switched on here on purpose: the marker alone must be enough.
  await Assignment.updateOne({ _id: demo.assignment._id }, { $set: { allowGuestSubmission: true } });
});
afterEach(() => { jest.restoreAllMocks(); delete process.env.FREE_TRIAL_ASSIGNMENT_ID; });

/** One marked ordinary guest submission and one marked trial, the same in everything but the marker, each with a valid link token. */
async function pair() {
  const make = async freeTrial => {
    const issued = access.issueToken();
    const doc = await essay({ ...demo, guestEmail: EMAIL, text: words(freeTrial ? 't' : 'n', 40), extra: { qrToken: demo.assignment.qrToken,
      assessmentStatus: 'complete', ...(freeTrial ? { freeTrial: true } : {}) } });
    await Submission.updateOne({ _id: doc._id }, { $set: { 'guest.accessHash': issued.accessHash, 'guest.expiresAt': issued.expiresAt } });
    return { id: String(doc._id), token: issued.token };
  };
  return { normal: await make(false), trial: await make(true) };
}
async function gate(id, headers, method = 'GET') {
  const req = { method, params: { submissionId: id }, get: name => headers[name] };
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  const next = jest.fn();
  await access.requireGuestAccess(req, res, next);
  return { passed: next.mock.calls.length === 1, code: res.code, body: res.body };
}

describe('ordinary guest access', () => {
  test('a valid token opens an ordinary guest submission and not a trial', async () => {
    const { normal, trial } = await pair();
    expect((await gate(normal.id, { 'X-Guest-Token': normal.token })).passed).toBe(true);
    expect(await gate(trial.id, { 'X-Guest-Token': trial.token })).toEqual({ passed: false, code: 404,
      body: { success: false, message: 'Results unavailable.', code: undefined } });
    expect((await gate(trial.id, { 'X-Guest-Token': trial.token }, 'POST')).passed).toBe(false);
  });
  test('a recovery session of the same address does not open a trial either', async () => {
    const { normal, trial } = await pair();
    const load = id => Submission.findById(id);
    jest.spyOn(portal, 'submissionForSession').mockImplementation(load);
    expect((await gate(normal.id, { 'X-Recovery-Session': 'session' })).passed).toBe(true);
    expect(await gate(trial.id, { 'X-Recovery-Session': 'session' })).toMatchObject({ passed: false, code: 404 });
  });
  test('every ordinary guest result address answers a trial with 404', async () => {
    const { trial } = await pair();
    const routes = require('../src/routes/guestSubmission.routes').stack.filter(layer => layer.route?.path.includes(':submissionId'))
      .flatMap(layer => Object.keys(layer.route.methods).map(method => [method, layer.route.path]))
      .filter(([, path]) => !path.endsWith('/recover')); // opens nothing: it emails a link to a stored address (next test)
    expect(routes.length).toBeGreaterThan(10);
    for (const [method, path] of routes) {
      const url = path.replace(':submissionId', trial.id).replace(/:\w+/g, '507f1f77bcf86cd799439011');
      const res = await request(app)[method](`/api/guest${url}`).set('X-Guest-Token', trial.token).send({});
      expect([method, path, res.status]).toEqual([method, path, 404]);
    }
  });
});

test('asking for a link by email finds an ordinary guest submission and never a trial, which stores no address', async () => {
  const { normal, trial } = await pair();
  await Submission.updateOne({ _id: trial.id }, { $unset: { 'guest.normalizedEmail': 1 } });
  const { resendGuestLink } = require('../src/services/guestRecovery.service');
  const recover = submissionId => resendGuestLink({ emailNormalized: EMAIL, submissionId });
  expect(await recover(trial.id)).toEqual({ sent: false, reason: 'no_submission' });
  expect(email.sendGuestRecoveryEmail).not.toHaveBeenCalled();
  expect(await recover(normal.id)).toMatchObject({ sent: true });
});

describe('the demo assignment through an ordinary guest link', () => {
  const open = () => request(app).get(`/api/guest/assignments/${demo.assignment.qrToken}`);
  test('is refused once it is the demo assignment, and unchanged while no demo assignment is set', async () => {
    expect((await open()).status).toBe(200);
    process.env.FREE_TRIAL_ASSIGNMENT_ID = '507f1f77bcf86cd799439011';
    expect((await open()).status).toBe(200);
    process.env.FREE_TRIAL_ASSIGNMENT_ID = String(demo.assignment._id);
    expect((await open()).status).toBe(404);
  });
});

test('the "feedback ready" worker emails the ordinary guest and leaves the trial untouched', async () => {
  const { normal, trial } = await pair();
  const before = await Submission.collection.findOne({ _id: (await Submission.findById(trial.id))._id });
  await require('../src/services/guestResultNotification.service').run();
  expect(email.sendGuestSubmissionEmail).toHaveBeenCalledTimes(1);
  expect(email.sendGuestSubmissionEmail.mock.calls[0][0].returnUrl).toContain(normal.id);
  expect(await Submission.collection.findOne({ _id: before._id })).toEqual(before);
});

describe('similarity', () => {
  test('marking indexes an ordinary essay and never a trial', async () => {
    const { normal, trial } = await pair();
    await similarity.onAssessmentComplete(normal.id, { SIMILARITY_ENABLED: 'true' });
    await similarity.onAssessmentComplete(trial.id, { SIMILARITY_ENABLED: 'true' });
    expect((await SimilarityFingerprint.find().lean()).map(row => String(row.submissionId))).toEqual([normal.id]);
  });
  test('a trial cannot be loaded for a check, so no text reaches a similarity service', async () => {
    const { normal, trial } = await pair();
    expect(await similarity.loadEssay(normal.id)).toMatchObject({ eligible: true });
    expect(await similarity.loadEssay(trial.id)).toBeNull();
  });
});

describe('handwriting spacing and capitals check', () => {
  const { exactDoc, envOn, envOff, inputs, BASE_CORRECTION_SOURCE_HASH } = hashFixture;
  const trialDoc = { ...exactDoc, freeTrial: true };
  const hashFor = (doc, env) => pipeline.buildCorrectionSourceHash({ ...inputs, doc, env });
  const run = async doc => {
    const providerAttempt = jest.fn(async () => { throw new Error('no provider in tests'); });
    const check = mechanics.start({ doc, transcript: inputs.transcript, pages: inputs.pages, transcriptComplete: true, env: envOn,
      deps: { providerAttempt, loadFile: async () => null, logger: { info() {}, warn() {}, error() {} } } });
    const { status, summary } = await check.settle({ correctionSucceeded: true, waitMs: 500 });
    return { status, summary: Boolean(summary), providerCalls: providerAttempt.mock.calls.length };
  };
  test('switched on: it starts for an ordinary handwritten essay and not for a trial', async () => {
    const off = { status: 'disabled', summary: false, providerCalls: 0 };
    expect(await run(exactDoc)).toMatchObject({ status: expect.not.stringMatching('disabled'), summary: true });
    expect(await run({ _id: 'typed-1' })).toEqual(off);
    expect(await run(trialDoc)).toEqual(off);
  });
  test('the correction hash of a trial has nothing of the check in it; ordinary essays keep theirs', () => {
    expect(hashFor(trialDoc, envOn)).toBe(BASE_CORRECTION_SOURCE_HASH);
    expect(hashFor(trialDoc, envOff)).toBe(BASE_CORRECTION_SOURCE_HASH);
    expect(hashFor(exactDoc, envOff)).toBe(BASE_CORRECTION_SOURCE_HASH);
    expect(hashFor(exactDoc, envOn)).not.toBe(BASE_CORRECTION_SOURCE_HASH);
  });
});
