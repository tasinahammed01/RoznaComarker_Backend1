'use strict';
// A teacher who changes their own role to student keeps their classes, but AI marking charges a teacher's credits only. So work of a class
// whose owner is now a student is never marked for free: it gets the existing "blocked" state, before any AI call, also when it was queued
// before the change, and a run that was already under way is not left as a free mark. The last tests hold the other side: marking and
// charging for a teacher-owned class give exactly the recorded result (fixtures/roleChange/teacherOwnedMarking.cjs, recorded on the commit
// before this rule; record again with ROLE_MARKING_RECORD=1). In-memory MongoDB, real pipeline, evaluation, completion and wallet; only the
// AI answers are fakes (no network). Synthetic text only.
process.env.JWT_SECRET = 'role-change-marking-secret';
process.env.NODE_ENV = 'test';
process.env.OPENROUTER_API_KEY = 'mock-only';
process.env.UPLOAD_BASE_PATH = `uploads/role-change-marking-${process.pid}`;
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const network = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); });
const originalFetch = globalThis.fetch;
beforeAll(() => { globalThis.fetch = jest.fn(async () => network()); });
afterAll(() => { globalThis.fetch = originalFetch; });

const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { seedSpeaking } = require('./helpers/speakingFixtures');
const h = require('./helpers/speakingAssessmentFixtures');
const { TEXTS } = require('./fixtures/audio/speakingBenchmark.cjs');
const User = require('../src/models/user.model');
const Assignment = require('../src/models/assignment.model');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const AssessmentRun = require('../src/models/AssessmentRun');
const AudioRecording = require('../src/models/AudioRecording');
const CreditTransaction = require('../src/models/CreditTransaction');
const CreditWallet = require('../src/models/CreditWallet');
const pipeline = require('../src/services/canonicalCorrectionsPipeline.service');
const coordinator = require('../src/services/semanticCorrectionCoordinator.service');
const evaluation = require('../src/services/canonicalEvaluation.service');
const completion = require('../src/services/assessmentCompletion.service');
const rubricAI = require('../src/services/semanticRubricAssessment.service');
const recovery = require('../src/services/assessmentRecovery.service');
const reevaluation = require('../src/services/reevaluation.service');
const speakingAssessment = require('../src/services/audio/speakingAssessment.service');
const { buildCanonicalResultState } = require('../src/services/canonicalResultState.service');

jest.setTimeout(120000);
const PAUSED = 'TEACHER_ACCOUNT_INACTIVE';
const GOLDEN = path.join(__dirname, 'fixtures/roleChange/teacherOwnedMarking.cjs');
const ESSAY = 'Social media helps students share notes with classmates after lectures. It also distracts them during study time. '
  + 'Students should silence notifications while reading and protect their privacy online.';
const CORRECTIONS = [['GRAMMAR', 'T', 'It also distracts'], ['MECHANICS', 'SP', 'Social media']].map(([category, symbol, quotedText], index) => ({
  id: `${category}-${index}`, category, symbol, source: 'AI', quotedText, suggestedText: 'Better words', message: 'Revise this wording.',
  correctionKind: 'localized', severity: 'medium', confidence: 0.99, startChar: ESSAY.indexOf(quotedText), endChar: ESSAY.indexOf(quotedText) + quotedText.length, page: 1 }));
const completedRun = () => ({ status: 'completed', corrections: CORRECTIONS.map(item => ({ ...item })), diagnostics: { rawCorrectionCount: CORRECTIONS.length },
  metrics: { attempts: [] }, coverage: { complete: true, coverageComplete: true, totalChunks: 1, successfulChunks: 1, failedChunks: 0,
    structuralPassStatus: 'completed', categoryCoverageComplete: { CONTENT: true, ORGANIZATION: true, VOCABULARY: true, GRAMMAR: true, MECHANICS: true } } });
const rubricAnswer = input => ({ sourceHash: input.sourceHash, status: 'completed', provider: 'openrouter', model: 'google/gemini-3.8-flash',
  categories: Object.fromEntries([['CONTENT', 14], ['ORGANIZATION', 15], ['VOCABULARY', 13], ['GRAMMAR', 16], ['MECHANICS', 17]].map(([category, score]) => [category, {
    score, maxScore: 20, comment: 'Clear but brief.', issueCount: 1,
    strengthEvidence: [{ quotedText: 'Social media helps students share notes', explanation: 'A clear idea.' }], improvementEvidence: [] }])),
  customCriteria: [], metrics: {} });

const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
let f; let corrections; let rubric;
beforeAll(connectInMemoryMongo);
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans(); await AudioRecording.createIndexes();
  f = await seedSpeaking();
  await h.personalCredits(f.teacher.user, 5);
  corrections = jest.spyOn(coordinator, 'analyze').mockImplementation(async () => completedRun());
  rubric = jest.spyOn(rubricAI, 'assess').mockImplementation(async input => rubricAnswer(input));
});
afterEach(() => { jest.restoreAllMocks(); expect(network).not.toHaveBeenCalled(); });

const becomes = role => User.updateOne({ _id: f.teacher.user._id }, { $set: { role, roleChangedAt: new Date() } });
const stored = async id => ({ submission: await Submission.findById(id).lean(), feedback: await SubmissionFeedback.findOne({ submissionId: id }).lean() });
const charges = () => CreditTransaction.find({ type: 'ASSESSMENT_DEBIT' }).lean();
/** Marking that was started in the background: the charge is its last step. */
const charged = async () => { for (let i = 0; i < 200 && !(await charges()).length; i += 1) await new Promise(r => setTimeout(r, 50)); };
const context = async () => reevaluation.correctionAssignment(await Assignment.findById(f.essay._id).lean());

/** An essay whose text was read and whose marking is queued. */
const queuedEssay = (extra = {}) => Submission.create({ class: f.klass._id, assignment: f.essay._id, student: f.student.user._id, status: 'submitted', submittedAt: new Date(),
  ocrStatus: 'completed', ocrJobId: crypto.randomUUID(), ocrPages: [{ text: ESSAY, pageNumber: 1 }], transcriptText: ESSAY, combinedOcrText: ESSAY,
  correctionStatus: 'pending', semanticStatus: 'pending', evaluationStatus: 'pending', ...extra });
const guestEssay = () => queuedEssay({ student: undefined, submissionMode: 'guest', guest: { displayName: 'Guest One', normalizedEmail: 'guest.one@example.com' } });
const mark = async doc => pipeline.generateAndPersist(await Submission.findById(doc._id), { assignment: await context() });
/** The result a student or guest would see: no score, not "still working". */
async function expectBlockedForFree(id) {
  const { submission, feedback } = await stored(id);
  expect(submission).toMatchObject({ evaluationStatus: 'blocked', evaluationErrorCode: PAUSED });
  const state = buildCanonicalResultState({ submission, feedback });
  expect(state.score).toBeNull();
  expect(state.processingActive).toBe(false);
  expect(await charges()).toHaveLength(0);
}

describe('essays of a class whose teacher became a student', () => {
  test.each([['a class member', queuedEssay], ['a guest', guestEssay]])('reproduction: work of %s queued before the change is blocked without any AI call or charge', async (_name, make) => {
    const doc = await make();
    await becomes('student');
    const result = await mark(doc);
    expect(result).toMatchObject({ semanticSucceeded: false, errorCode: PAUSED });
    expect(corrections).not.toHaveBeenCalled();
    expect(rubric).not.toHaveBeenCalled();
    await expectBlockedForFree(doc._id);
    expect(await AssessmentRun.countDocuments()).toBe(0);
  });

  test('the recovery worker does not pick blocked work up again', async () => {
    const doc = await queuedEssay();
    const due = () => Submission.countDocuments(recovery.dueWorkQuery(new Date(Date.now() + 86400000), 3, 1000));
    expect(await due()).toBe(1);
    await becomes('student');
    await mark(doc);
    expect(await due()).toBe(0);
  });

  test('the work itself stays: text and files are unchanged, and the teacher can mark it, charged once, after changing back', async () => {
    const doc = await queuedEssay();
    await becomes('student');
    await mark(doc);
    expect((await Submission.findById(doc._id).lean()).transcriptText).toBe(ESSAY);
    await becomes('teacher');
    expect(await reevaluation.startFullReanalysis(await Submission.findById(doc._id), await Assignment.findById(f.essay._id).lean())).toBe(true);
    await charged();
    const { submission, feedback } = await stored(doc._id);
    expect(submission).toMatchObject({ evaluationStatus: 'completed', assessmentStatus: 'complete', evaluationErrorCode: null });
    expect(feedback.overallScore).toBeGreaterThan(0);
    expect(await charges()).toHaveLength(1);
  });

  test('corrections finished, then the change: the score step is blocked before the AI', async () => {
    const doc = await queuedEssay();
    await mark(doc);
    await Promise.all([SubmissionFeedback.deleteMany({}), CreditTransaction.deleteMany({}), AssessmentRun.deleteMany({})]);
    await Submission.updateOne({ _id: doc._id }, { $set: { evaluationStatus: 'pending' }, $unset: { evaluationSourceHash: 1, assessmentStatus: 1 } });
    rubric.mockClear();
    await becomes('student');
    const result = await evaluation.generate({ submission: await Submission.findById(doc._id), assignment: await context() });
    expect(result).toMatchObject({ status: 'blocked', errorCode: PAUSED });
    expect(rubric).not.toHaveBeenCalled();
    await expectBlockedForFree(doc._id);
  });

  test('the change comes while the AI works on the corrections: the score is blocked, not free', async () => {
    const doc = await queuedEssay();
    corrections.mockImplementation(async () => { await becomes('student'); return completedRun(); });
    await mark(doc);
    await expectBlockedForFree(doc._id);
  });

  test('the change comes just before the charge: the finished result is not left as a free mark, and a later run charges', async () => {
    const doc = await queuedEssay();
    const complete = completion.complete;
    jest.spyOn(completion, 'complete').mockImplementationOnce(async args => { await becomes('student'); return complete(args); });
    await mark(doc);
    await expectBlockedForFree(doc._id);
    await becomes('teacher');
    await reevaluation.startFullReanalysis(await Submission.findById(doc._id), await Assignment.findById(f.essay._id).lean());
    await charged();
    expect(await charges()).toHaveLength(1);
  });

  test('a result saved but not charged when the server stopped: not released for free after the change', async () => {
    const doc = await queuedEssay();
    jest.spyOn(completion, 'complete').mockRejectedValueOnce(Object.assign(new Error('stopped'), { code: 'ASSESSMENT_COMPLETION_FAILED' }));
    await mark(doc);
    const { submission } = await stored(doc._id);
    expect(submission).toMatchObject({ evaluationStatus: 'completed', assessmentStatus: 'processing' });
    await becomes('student');
    for (const evaluationStatus of ['processing', 'completed']) {
      await Submission.updateOne({ _id: doc._id }, { $set: { evaluationStatus, evaluationErrorCode: null } });
      const result = await evaluation.generate({ submission: await Submission.findById(doc._id), assignment: await context() });
      expect(result).toMatchObject({ status: 'blocked', errorCode: PAUSED });
      await expectBlockedForFree(doc._id);
    }
  });

  test('finished, charged results stay exactly as they were, also when the pipeline or the score step runs again', async () => {
    const doc = await queuedEssay();
    await mark(doc);
    const before = await stored(doc._id);
    expect(before.submission).toMatchObject({ evaluationStatus: 'completed', assessmentStatus: 'complete' });
    await becomes('student');
    expect(await evaluation.generate({ submission: await Submission.findById(doc._id), assignment: await context() })).toMatchObject({ status: 'reused' });
    await pipeline.generateAndPersist(await Submission.findById(doc._id), { assignment: { title: 'Another title' } });   // not the stored input
    const after = await stored(doc._id);
    expect(after.submission).toEqual(before.submission);
    expect(after.feedback).toEqual(before.feedback);
    expect(await charges()).toHaveLength(1);
  });

  test('a score the teacher set by hand stays readable', async () => {
    const doc = await queuedEssay();
    await mark(doc);
    await SubmissionFeedback.updateOne({ submissionId: doc._id }, { $set: { overriddenByTeacher: true, overallScore: 91 } });
    await becomes('student');
    expect(await evaluation.generate({ submission: await Submission.findById(doc._id), assignment: await context() })).toMatchObject({ status: 'reused', overallScore: 91 });
    expect((await stored(doc._id)).submission.evaluationStatus).toBe('completed');
  });
});

describe('speaking work of a class whose teacher became a student', () => {
  const run = (recording, fetchImpl) => speakingAssessment.runSpeakingAssessment(recording._id, { env: h.TEST_ENV, fetchImpl });
  async function queued() {
    const made = await h.readyRecording(f, TEXTS.MEDIUM, {});
    await speakingAssessment.enqueueAssessment(made.recording._id);
    return made;
  }

  test('reproduction: a recording queued before the change is blocked without any AI call or charge, and can be marked after changing back', async () => {
    const { submission, recording } = await queued();
    await becomes('student');
    const fetchImpl = h.fakeOpenRouter(h.output());
    expect(await run(recording, fetchImpl)).toEqual({ status: 'blocked', code: PAUSED });
    expect(fetchImpl).not.toHaveBeenCalled();
    const { submission: sub, feedback } = await stored(submission._id);
    expect(sub).toMatchObject({ evaluationStatus: 'blocked', evaluationErrorCode: PAUSED });
    expect(feedback).toBeNull();
    expect(await charges()).toHaveLength(0);
    const waiting = await AudioRecording.findById(recording._id).lean();
    expect(waiting.status).toBe('ready');
    expect(waiting.assessmentQueue).not.toBe(true);
    await becomes('teacher');
    await speakingAssessment.enqueueAssessment(recording._id);
    expect(await run(recording, fetchImpl)).toMatchObject({ status: 'completed' });
    expect(await charges()).toHaveLength(1);
  });

  test('the change comes while the AI marks the recording: the result is not left as a free mark', async () => {
    const { submission, recording } = await queued();
    const answer = h.fakeOpenRouter(h.output());
    const fetchImpl = jest.fn(async (...args) => { await becomes('student'); return answer(...args); });
    expect(await run(recording, fetchImpl)).toEqual({ status: 'blocked', code: PAUSED });
    const { submission: sub } = await stored(submission._id);
    expect(sub).toMatchObject({ evaluationStatus: 'blocked', evaluationErrorCode: PAUSED });
    expect(await charges()).toHaveLength(0);
  });

  test('a finished, charged result stays as it was', async () => {
    const { submission, recording } = await queued();
    const fetchImpl = h.fakeOpenRouter(h.output());
    await run(recording, fetchImpl);
    const before = await stored(submission._id);
    await becomes('student');
    await speakingAssessment.enqueueAssessment(recording._id);
    expect(await run(recording, fetchImpl)).toMatchObject({ status: 'completed', reused: true });
    const after = await stored(submission._id);
    expect(after.feedback).toEqual(before.feedback);
    expect(after.submission).toMatchObject({ evaluationStatus: 'completed', assessmentStatus: 'complete' });
  });
});

describe('teacher-owned classes: marking and charging are the recorded ones', () => {
  /** Ids, hashes, dates and timings differ on every run; everything else (scores, states, comments, charges) must be identical. */
  function stable(value) {
    const ids = new Map();
    const name = (kind, raw) => { const key = `${kind}:${raw}`; if (!ids.has(key)) ids.set(key, `<${kind}>`); return ids.get(key); };
    const walk = (v, key = '') => {
      if (v instanceof Date) return '<date>';
      if (v && typeof v === 'object' && v._bsontype === 'ObjectId') return name('id', String(v));
      if (Array.isArray(v)) return v.map(item => walk(item, key));
      if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, walk(v[k], k)]));
      if (typeof v === 'number' && /(Ms|At|At[A-Z]\w*)$/.test(key)) return '<time>';
      if (typeof v === 'string') return v.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>').replace(/\b[0-9a-f]{24}\b/g, '<id>')
        .replace(/[0-9a-f]{64}/g, '<hash>').replace(/speaking-[0-9a-f]{12}-/g, 'speaking-<hash>-').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<date>');
      return v;
    };
    return JSON.parse(JSON.stringify(walk(value)));
  }
  async function record(id, result, aiCalls) {
    const wallet = await CreditWallet.findOne({ userId: f.teacher.user._id }).lean();
    return stable({ result, aiCalls, ...(await stored(id)), runs: await AssessmentRun.find().lean(), charges: await charges(),
      wallet: { purchasedCredits: wallet.purchasedCredits, monthlyCreditsUsed: wallet.monthlyCreditsUsed, bonusCredits: wallet.bonusCredits } });
  }
  const inputs = spy => spy.mock.calls.map(([input]) => input);
  const scenarios = {
    async essay() { const doc = await queuedEssay(); const result = await mark(doc); return record(doc._id, result, inputs(rubric)); },
    async guestEssay() { const doc = await guestEssay(); const result = await mark(doc); return record(doc._id, result, inputs(rubric)); },
    async essayNoCredits() { await h.personalCredits(f.teacher.user, 0); const doc = await queuedEssay(); const result = await mark(doc); return record(doc._id, result, inputs(rubric).length); },
    async essayChargeFails() {
      jest.spyOn(require('../src/services/assessmentCreditRouter.service'), 'consumeAssessmentCredit').mockRejectedValue(Object.assign(new Error('no credits'), { code: 'INSUFFICIENT_CREDITS' }));
      const doc = await queuedEssay(); const result = await mark(doc); return record(doc._id, result, inputs(rubric).length);
    },
    async essayAgain() {
      const doc = await queuedEssay(); await mark(doc);
      const result = await evaluation.generate({ submission: await Submission.findById(doc._id), assignment: await context() }); return record(doc._id, result, inputs(rubric).length);
    },
    async speaking(credits = 5) {
      await h.personalCredits(f.teacher.user, credits);
      const made = await h.readyRecording(f, TEXTS.MEDIUM, {}); await speakingAssessment.enqueueAssessment(made.recording._id);
      const fetchImpl = h.fakeOpenRouter(h.output({ levels: { 'speaking-fluency': 'Excellent' } }));
      const result = await speakingAssessment.runSpeakingAssessment(made.recording._id, { env: h.TEST_ENV, fetchImpl });
      return record(made.submission._id, result, fetchImpl.bodies);
    },
    speakingNoCredits: () => scenarios.speaking(0)
  };
  const recording = process.env.ROLE_MARKING_RECORD === '1';
  const golden = fs.existsSync(GOLDEN) ? require(GOLDEN) : {};
  afterAll(() => { if (recording) { fs.mkdirSync(path.dirname(GOLDEN), { recursive: true }); fs.writeFileSync(GOLDEN, `'use strict';\n// Recorded by roleChangeMarking.test.js (ROLE_MARKING_RECORD=1). Synthetic data only.\nmodule.exports = ${JSON.stringify(golden, null, 1)};\n`); } });

  test.each(Object.keys(scenarios))('%s', async name => {
    const now = await scenarios[name]();
    if (recording) golden[name] = now;
    expect(now).toEqual(golden[name]);
  });

  test('the recorded results are real ones: a score and one charge for marked work, no charge without credits', () => {
    for (const name of ['essay', 'guestEssay', 'essayAgain', 'speaking']) {
      expect(golden[name].submission).toMatchObject({ evaluationStatus: 'completed', assessmentStatus: 'complete' });
      expect(golden[name].feedback.overallScore).toBeGreaterThan(0);
      expect(golden[name].charges).toHaveLength(1);
    }
    expect(golden.essayNoCredits.submission).toMatchObject({ evaluationStatus: 'blocked', evaluationErrorCode: 'INSUFFICIENT_ASSESSMENT_CREDITS' });
    expect(golden.speakingNoCredits.submission).toMatchObject({ evaluationStatus: 'blocked', evaluationErrorCode: 'INSUFFICIENT_ASSESSMENT_CREDITS' });
    expect(golden.essayChargeFails.submission).toMatchObject({ evaluationStatus: 'completed', assessmentStatus: 'failed' });
    for (const name of ['essayNoCredits', 'speakingNoCredits', 'essayChargeFails']) expect(golden[name].charges).toHaveLength(0);
  });
});
