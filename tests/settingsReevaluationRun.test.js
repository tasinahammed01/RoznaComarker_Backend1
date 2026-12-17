'use strict';
// A settings re-evaluation run of a handwritten essay through the REAL correction pipeline, with the AI step failing (no network: the
// correction coordinator and the AI gateway are replaced by ones that fail). Checks what the run reuses and what it never does:
//   - the stored transcript is reused: no OCR call, the OCR pages, transcript and OCR job stay exactly as they were;
//   - no notification is created, no similarity provider (Copyleaks) is called, nothing is charged for a run that did not finish;
//   - the failed essay is listed for "Retry marking" (needsRetrySubmissionIds) and the existing retry is allowed.
// Made-up users and text only.
process.env.JWT_SECRET = 'settings-reevaluation-run-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.UPLOAD_BASE_PATH = `uploads/settings-reevaluation-run-${process.pid}`;
process.env.OPENROUTER_API_KEY = 'test-openrouter-key-not-real';   // a configured gateway, so the run reaches the (failing) AI step
for (const name of ['AUTH_READ_RATE_LIMIT_MAX', 'AUTH_WRITE_RATE_LIMIT_MAX', 'BASELINE_RATE_LIMIT_MAX', 'COARSE_IP_RATE_LIMIT_MAX', 'SENSITIVE_RATE_LIMIT_MAX',
  'AI_GENERATION_RATE_LIMIT_MAX', 'AI_USER_RATE_LIMIT_MAX', 'SETTINGS_REEVALUATION_RATE_LIMIT_MAX']) process.env[name] = '1000000';

jest.mock('../src/services/semanticCorrectionCoordinator.service', () => {
  const actual = jest.requireActual('../src/services/semanticCorrectionCoordinator.service');
  return { ...actual, analyze: jest.fn(async () => { throw Object.assign(new Error('All providers failed'), { code: 'AI_CHAIN_EXHAUSTED' }); }) };
});
jest.mock('../src/services/aiGateway.service', () => {
  const actual = jest.requireActual('../src/services/aiGateway.service');
  return { ...actual, generate: jest.fn(async () => { throw Object.assign(new Error('All providers failed'), { code: 'AI_CHAIN_EXHAUSTED' }); }) };
});

const realNetwork = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); });
const originalFetch = globalThis.fetch;
beforeAll(() => { globalThis.fetch = jest.fn(async () => realNetwork()); });
afterAll(() => { globalThis.fetch = originalFetch; });

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const app = require('../src/app');
const Submission = require('../src/models/Submission');
const Feedback = require('../src/models/SubmissionFeedback');
const Assignment = require('../src/models/assignment.model');
const Notification = require('../src/models/notification.model');
const CreditTransaction = require('../src/models/CreditTransaction');
const ocrPipeline = require('../src/services/ocrPipeline.service');
const visionOcr = require('../src/services/visionOcr.service');
const notificationService = require('../src/services/notification.service');
const similarityProvider = require('../src/services/similarity/provider');
const copyleaks = require('../src/services/similarity/providers/copyleaks');
const coordinator = require('../src/services/semanticCorrectionCoordinator.service');
const { buildCanonicalResultState } = require('../src/services/canonicalResultState.service');
const { currentEvaluationSettings } = require('../src/services/evaluationSettingsContext.service');
const { connectInMemoryMongo, disconnectInMemoryMongo } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { signTestJwt } = require('./helpers/auth');
const { seedAnnotationFixture } = require('./helpers/annotationFixture');
const h = require('./helpers/speakingAssessmentFixtures');

jest.setTimeout(240000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
const STRICT = { strictness: 'strict', checks: { grammarSpelling: true, coherenceLogic: true, factChecking: false } };
const spyAll = mod => Object.keys(mod).filter(key => typeof mod[key] === 'function').map(key => jest.spyOn(mod, key));
let fx, jwt, ocrSpies, notifySpies, similaritySpies, before, transactionsBefore;

beforeAll(async () => {
  await connectInMemoryMongo(); await seedTestPlans();
  fx = await seedAnnotationFixture({ uploadRoot });
  await Feedback.updateMany({}, { $set: { overriddenByTeacher: false } });
  await h.personalCredits(fx.teacher, 10);
  jwt = signTestJwt({ id: fx.teacher._id, firebaseUid: 'fixture-teacher', role: 'teacher' });
  before = await Submission.findById(fx.IDS.registered).select('ocrPages transcriptText ocrJobId ocrStatus files').lean();
  ocrSpies = [...spyAll(ocrPipeline), ...spyAll(visionOcr)];
  notifySpies = spyAll(notificationService);
  similaritySpies = [...spyAll(similarityProvider), ...spyAll(copyleaks)];
  transactionsBefore = await CreditTransaction.countDocuments();
  await Assignment.updateOne({ _id: fx.IDS.assignment }, { $set: { aiGrading: STRICT } });
  const summary = await request(app).get(`/api/assignments/${fx.IDS.assignment}/evaluations/settings-summary`).set('Authorization', `Bearer ${jwt}`);
  expect(summary.body.data.eligibleCount).toBe(2);
  const started = await request(app).post(`/api/assignments/${fx.IDS.assignment}/evaluations/settings-reevaluate`).set('Authorization', `Bearer ${jwt}`)
    .send({ requestId: 'r'.repeat(32), settingsVersion: summary.body.data.settingsVersion });
  expect(started.status).toBe(202);
  // Each essay is locked only when its turn comes: wait until both reached the AI step and their run ended.
  for (let i = 0; i < 3000; i++) {
    const subs = await Submission.find({}).select('correctionStatus semanticStatus evaluationStatus').lean();
    if (coordinator.analyze.mock.calls.length >= 2
      && subs.every(s => s.correctionStatus !== 'processing' && !['pending', 'processing', 'retry_wait'].includes(s.semanticStatus)
        && !['pending', 'processing'].includes(s.evaluationStatus))) break;
    await new Promise(r => setTimeout(r, 20));
  }
});
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });

test('the run went through the real pipeline (the AI step was asked, and failed)', () => {
  expect(coordinator.analyze).toHaveBeenCalledTimes(2);
  expect(realNetwork).not.toHaveBeenCalled();
});

test('a handwritten essay reuses its stored transcript: no OCR call, OCR pages, transcript and OCR job unchanged', async () => {
  for (const spy of ocrSpies) expect(spy).not.toHaveBeenCalled();
  const after = await Submission.findById(fx.IDS.registered).select('ocrPages transcriptText ocrJobId ocrStatus files').lean();
  expect(JSON.stringify(after)).toBe(JSON.stringify(before));
});

test('no notification, no similarity provider (Copyleaks) call, no charge for a run that did not finish', async () => {
  for (const spy of notifySpies) expect(spy).not.toHaveBeenCalled();
  expect(await Notification.countDocuments()).toBe(0);
  for (const spy of similaritySpies) expect(spy).not.toHaveBeenCalled();
  expect(await CreditTransaction.countDocuments()).toBe(transactionsBefore);
});

// What the existing pipeline leaves when the AI fails: corrections partial, the evaluation failed, no score, and its own automatic
// correction-only retry under way (correctionStageRetry, Task 20); the teacher's retry opens once that ends.
test('the failed essay is the existing "blocked" state (no score; the existing retry engaged), and the summary lists it for retry', async () => {
  const submission = await Submission.findById(fx.IDS.registered).lean();
  expect(submission).toMatchObject({ correctionStatus: 'partial', semanticStatus: 'failed', evaluationStatus: 'failed', evaluationErrorCode: 'AI_CHAIN_EXHAUSTED' });
  const feedback = await Feedback.findOne({ submissionId: fx.IDS.registered }).lean();
  const state = buildCanonicalResultState({ submission, feedback, currentSettings: await currentEvaluationSettings(await Assignment.findById(fx.IDS.assignment).lean()) });
  expect(state).toMatchObject({ evaluationStatus: 'blocked', score: null });
  expect(state.correctionRetryActive || state.manualRetryAllowed).toBe(true);
  const data = (await request(app).get(`/api/assignments/${fx.IDS.assignment}/evaluations/settings-summary`).set('Authorization', `Bearer ${jwt}`)).body.data;
  expect([...data.needsRetrySubmissionIds].sort()).toEqual([String(fx.IDS.registered), String(fx.IDS.guest)].sort());
  expect(data.outdatedCount).toBe(0);
});

test('teacher comments are never written', async () => {
  const feedback = await Feedback.find({}).lean();
  expect(feedback.map(f => f.teacherComments)).toEqual(['Teacher review complete.', 'Teacher review complete.']);
});

test('the new service never requires a notification module', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/services/settingsReevaluation.service.js'), 'utf8');
  expect(source).not.toMatch(/notification/i);
  expect(source).not.toMatch(/similarity/i);
});
