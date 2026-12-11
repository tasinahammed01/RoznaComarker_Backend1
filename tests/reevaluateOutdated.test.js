'use strict';
// Bug 3: "Re-evaluate outdated submissions" said "1 submissions queued" but the essay stayed "requires re-evaluation". Cause: the stored
// correction review fingerprint includes the rubric, so after a rubric change canonicalEvaluation.generate refused (CORRECTION_REVIEW_OUT_OF_DATE),
// put the essay back to stale and returned without an error; nothing was logged. Fixed (approved hybrid): a rubric-only change (or an older
// release) re-scores the existing corrections; changed AI grading settings, title or instructions need a confirmed full re-analysis.
// Real models in an in-memory database and the real generate(); only the AI rubric step's result and the credit wallet are mocked.
process.env.JWT_SECRET = 'reevaluate-outdated-secret';
process.env.NODE_ENV = 'test';
const mockAssess = jest.fn();
jest.mock('../src/services/semanticRubricAssessment.service', () => ({
  ...jest.requireActual('../src/services/semanticRubricAssessment.service'), assess: (...args) => mockAssess(...args)
}));
jest.mock('../src/services/assessmentCreditRouter.service', () => ({
  canRunAssessment: jest.fn(async () => ({ allowed: true, availableCredits: 50 })),
  consumeAssessmentCredit: jest.fn(async () => ({ consumed: true }))
}));
const crypto = require('crypto');
const request = require('supertest');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { signTestJwt } = require('./helpers/auth');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const canonical = require('../src/services/correctionCanonical.service');
const { CANONICAL_TRANSCRIPT_LAYOUT_VERSION } = require('../src/utils/ocrTranscriptNormalizer');
const gateway = require('../src/services/aiGateway.service');
const pipeline = require('../src/services/canonicalCorrectionsPipeline.service');
const canonicalEvaluation = require('../src/services/canonicalEvaluation.service');
const stale = require('../src/services/staleAssignmentEvaluation.service');
const reevaluation = require('../src/services/reevaluation.service');
const credits = require('../src/services/assessmentCreditRouter.service');
const logger = require('../src/utils/logger');

jest.setTimeout(180000);
const ESSAY = 'Social media helps students share notes with classmates after lectures. '
  + 'It also distracts them during study time and encourages comparison with others. '
  + 'Students should silence notifications while reading and protect their privacy online.';
// As the Assignment model stores a rubric: criteria { id, name, weight, levels [{ title, score, description }] }.
const criteria = names => names.map(([name, weight], index) => ({ id: `criterion-${index + 1}`, name, weight,
  levels: [{ title: 'Excellent', score: 100, description: 'Fully developed.' }, { title: 'Good', score: 80, description: 'Mostly developed.' },
    { title: 'Satisfactory', score: 60, description: 'Partly developed.' }, { title: 'Needs Improvement', score: 40, description: 'Limited.' }] }));
const RUBRIC_A = { criteria: criteria([['Ideas', 50], ['Language', 50]]) };
const RUBRIC_B = { criteria: criteria([['Ideas', 40], ['Language', 40], ['Use of examples', 20]]) };
const CORRECTIONS = ['CONTENT', 'ORGANIZATION', 'VOCABULARY', 'GRAMMAR', 'MECHANICS'].map((category, index) => ({ id: `${category}-${index}`, category,
  symbol: { CONTENT: 'REL', ORGANIZATION: 'COH', VOCABULARY: 'WC', GRAMMAR: 'T', MECHANICS: 'SP' }[category], source: 'AI',
  quotedText: 'Social media', suggestedText: 'Social networks', message: 'Revise this wording.', correctionKind: 'localized',
  severity: 'medium', confidence: 0.99, startChar: 0, endChar: 12, page: 1 }));

let teacher, cls, assignment;
beforeAll(connectInMemoryMongo);
afterAll(disconnectInMemoryMongo);
beforeEach(async () => {
  await clearDatabase();
  jest.clearAllMocks();
  credits.canRunAssessment.mockImplementation(async () => ({ allowed: true, availableCredits: 50 }));
  // The AI rubric step's validated result (as tests/canonicalEvaluationLifecycle.test.js): three categories, and a level for every custom criterion.
  mockAssess.mockImplementation(async input => ({ sourceHash: input.sourceHash, status: 'completed', provider: 'openrouter', model: 'google/gemini-3.8-flash',
    categories: Object.fromEntries(['CONTENT', 'ORGANIZATION', 'VOCABULARY'].map(category => [category, { score: 14, maxScore: 20,
      comment: 'Clear but brief.', issueCount: 1, strengthEvidence: [{ quotedText: 'Social media helps students share notes', explanation: 'A clear idea.' }],
      improvementEvidence: [] }])),
    customCriteria: (input.customRubric?.criteria || []).map(criterion => ({ criterionId: criterion.id, levelTitle: 'Satisfactory', percentage: 60,
      comment: 'Some development is present.', evidence: [] })),
    metrics: {} }));
  jest.spyOn(require('../src/services/credit.service'), 'canRunAssessment').mockResolvedValue({ allowed: true, availableCredits: 50 });
  teacher = await User.create({ firebaseUid: crypto.randomUUID(), email: 'teacher@example.com', role: 'teacher', aiConfig: {} });
  cls = await Class.create({ name: 'A', teacher: teacher._id, joinCode: 'RE-' + crypto.randomUUID().slice(0, 6) });
  assignment = await Assignment.create({ title: 'Social media', class: cls._id, teacher: teacher._id, instructions: 'Discuss social media.',
    qrToken: `qr-${crypto.randomUUID()}`, rubrics: RUBRIC_A, resourceType: 'essay' });
});

/** An essay whose corrections were reviewed under the assignment as it is now, then marked once (the real generate()). */
async function markedEssay({ guest = false, legacy = false } = {}) {
  const model = gateway.correctionModel();
  const doc = await Submission.create({ class: cls._id, assignment: assignment._id, status: 'submitted', submittedAt: new Date(),
    ...(guest ? { submissionMode: 'guest', guest: { displayName: 'Jane', normalizedEmail: `g${crypto.randomUUID().slice(0, 6)}@example.com` } }
      : { student: new (require('mongoose').Types.ObjectId)() }),
    ocrStatus: 'completed', ocrPages: [{ text: ESSAY, pageNumber: 1 }], transcriptText: ESSAY, combinedOcrText: ESSAY,
    correctionStatus: 'completed', semanticStatus: 'completed', correctionSourceHash: `source-${crypto.randomUUID()}`,
    correctionVersion: canonical.VERSION, correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
    writingCorrections: CORRECTIONS, correctionStatistics: canonical.computeCanonicalCorrectionStatistics(CORRECTIONS),
    semanticMetrics: { coverage: { coverageComplete: true, totalChunks: 1, successfulChunks: 1, failedChunks: 0, structuralPassStatus: 'not_required' } },
    semanticModel: model, semanticPromptVersion: require('../src/services/semanticWritingCorrections.service').contractVersions(model).promptVersion,
    evaluationStatus: 'pending' });
  const { policy, policyHash } = await canonicalEvaluation.resolveAssessmentPolicy(doc);
  const context = reevaluation.correctionAssignment(assignment.toObject());
  await Submission.updateOne({ _id: doc._id }, { $set: { correctionGenerationConfig: { model, policyHash,
    ...(legacy ? {} : { contextHash: pipeline.correctionContextHash(context) }),
    reviewIdentity: pipeline.buildCorrectionReviewIdentity({ assignment: context, policy, model }) } } });
  const fresh = await Submission.findById(doc._id);
  const first = await canonicalEvaluation.generate({ submission: fresh, assignment: context });
  expect(first).toMatchObject({ status: 'completed' });
  return doc._id;
}

/** The rubric change as the assignment page saves it: new rubric, results marked stale (reason rubric), teacher overrides untouched. */
async function changeRubric() {
  await Assignment.updateOne({ _id: assignment._id }, { $set: { rubrics: RUBRIC_B } });
  await SubmissionFeedback.updateMany({ overriddenByTeacher: { $ne: true } }, { $set: { evaluationStatus: 'stale', evaluationStaleReason: 'rubric' } });
  await Submission.updateMany({}, { $set: { evaluationStatus: 'stale' } });
}
const current = async () => (await Assignment.findById(assignment._id).lean());
async function settled(ids) {
  for (let i = 0; i < 300; i += 1) {
    const docs = await Submission.find({ _id: { $in: ids } }).select('evaluationStatus correctionStatus').lean();
    if (docs.every(doc => doc.evaluationStatus !== 'processing' && doc.correctionStatus !== 'processing')) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('re-evaluation did not finish');
}

describe('rubric-only change: the existing corrections are re-scored and the essay is no longer outdated', () => {
  test('reproduction: after "Re-evaluate outdated submissions" the essay is no longer counted as outdated, and was not refused', async () => {
    const id = await markedEssay();
    await changeRubric();
    expect((await stale.summarize(await current())).eligibleCount).toBe(1);
    expect((await stale.start(await current())).startedCount).toBe(1);   // the page said "1 submissions queued"
    await settled([id]);
    expect((await Submission.findById(id).lean()).evaluationErrorCode).not.toBe('CORRECTION_REVIEW_OUT_OF_DATE');
    expect((await stale.summarize(await current())).eligibleCount).toBe(0);
  });

  test.each([['class submission', false], ['guest submission', true]])('%s, bulk', async (_name, guest) => {
    const id = await markedEssay({ guest });
    await expect(stale.summarize(await current())).resolves.toMatchObject({ eligibleCount: 0 });
    await changeRubric();
    await expect(stale.summarize(await current())).resolves.toMatchObject({ eligibleCount: 1, rescoreCount: 1, fullCount: 0, creditsNeeded: 1 });
    const before = (await Submission.findById(id).lean()).writingCorrections;

    const started = await stale.start(await current());
    expect(started).toMatchObject({ startedCount: 1, rescoreQueuedCount: 1, fullQueuedCount: 0, needsConfirmationCount: 0, refusedNoCreditsCount: 0 });
    await settled([id]);

    await expect(stale.summarize(await current())).resolves.toMatchObject({ eligibleCount: 0 });
    const doc = await Submission.findById(id).lean();
    expect(doc.evaluationStatus).toBe('completed');
    expect(doc.writingCorrections).toEqual(before);                     // error marks stay
    const feedback = await SubmissionFeedback.findOne({ submissionId: id }).lean();
    expect(feedback.customRubricScores.criteria.map(c => c.criterionTitle || c.title)).toHaveLength(3);   // scored on rubric B
    expect(credits.consumeAssessmentCredit).toHaveBeenCalled();
  });

  test('a release changed the correction prompt version: re-scored, never stuck as outdated', async () => {
    const id = await markedEssay();
    await Submission.updateOne({ _id: id }, { $set: { semanticPromptVersion: 'an-older-correction-prompt' } });
    await changeRubric();
    await expect(stale.summarize(await current())).resolves.toMatchObject({ eligibleCount: 1, rescoreCount: 1 });
    await stale.start(await current()); await settled([id]);
    await expect(stale.summarize(await current())).resolves.toMatchObject({ eligibleCount: 0 });
  });

  test('results stored before this release (no title/instructions fingerprint) with unchanged settings are re-scored', async () => {
    const id = await markedEssay({ legacy: true });
    await Assignment.updateOne({ _id: assignment._id }, { $set: { title: 'Social media and study' } });
    await changeRubric();
    await expect(stale.summarize(await current())).resolves.toMatchObject({ eligibleCount: 1, rescoreCount: 1, fullCount: 0 });
    await stale.start(await current()); await settled([id]);
    await expect(stale.summarize(await current())).resolves.toMatchObject({ eligibleCount: 0 });
  });
});

describe('settings, title or instructions changed: a full re-analysis, only once the teacher confirmed it', () => {
  let regenerate;
  beforeEach(() => { regenerate = jest.spyOn(pipeline, 'generateAndPersist').mockResolvedValue({}); });
  afterEach(() => regenerate.mockRestore());

  test.each([
    ['settings', async () => Assignment.updateOne({ _id: assignment._id }, { $set: { aiGrading: { strictness: 'strict', checks: { grammarSpelling: true, coherenceLogic: true } } } })],
    ['context', async () => Assignment.updateOne({ _id: assignment._id }, { $set: { instructions: 'Discuss social media and sleep.' } })]
  ])('%s', async (reason, change) => {
    const id = await markedEssay();
    await change();
    await changeRubric();
    await expect(stale.summarize(await current())).resolves.toMatchObject({ eligibleCount: 1, rescoreCount: 0, fullCount: 1,
      fullReasons: { settings: reason === 'settings' ? 1 : 0, context: reason === 'context' ? 1 : 0 }, creditsNeeded: 1 });

    const unconfirmed = await stale.start(await current());
    expect(unconfirmed).toMatchObject({ startedCount: 0, fullQueuedCount: 0, needsConfirmationCount: 1 });
    expect(regenerate).not.toHaveBeenCalled();
    expect((await Submission.findById(id).lean()).evaluationStatus).toBe('stale');

    const confirmed = await stale.start(await current(), { confirmFull: true });
    expect(confirmed).toMatchObject({ startedCount: 1, fullQueuedCount: 1, rescoreQueuedCount: 0, submissionIds: [String(id)] });
    await new Promise(resolve => setImmediate(resolve));
    expect(regenerate).toHaveBeenCalledTimes(1);
    expect(regenerate.mock.calls[0][1]).toMatchObject({ force: true });
    expect((await Submission.findById(id).lean()).correctionStatus).toBe('processing');
  });
});

describe('what the bulk start reports', () => {
  test('teacher overrides are skipped; essays beyond the available credits are refused, not queued', async () => {
    const [a, b, c] = [await markedEssay(), await markedEssay(), await markedEssay()];
    await SubmissionFeedback.updateOne({ submissionId: c }, { $set: { overriddenByTeacher: true } });
    await changeRubric();
    credits.canRunAssessment.mockResolvedValue({ allowed: true, availableCredits: 1 });
    const started = await stale.start(await current());
    expect(started).toMatchObject({ eligibleCount: 2, startedCount: 1, rescoreQueuedCount: 1, refusedNoCreditsCount: 1, skippedOverrideCount: 1 });
    await settled([a, b]);
    expect(await SubmissionFeedback.countDocuments({ submissionId: c, overriddenByTeacher: true })).toBe(1);
  });

  test('a run that ends without using its lock is logged and the essay is given back (never "re-evaluating" forever)', async () => {
    const id = await markedEssay();
    await changeRubric();
    const warn = jest.spyOn(logger, 'warn');
    const generate = jest.spyOn(canonicalEvaluation, 'generate').mockResolvedValue({ status: 'superseded' });
    try {
      await stale.start(await current());
      await settled([id]);
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'reevaluation_refused', source: 'bulk', submissionId: String(id), status: 'superseded' }));
      expect((await Submission.findById(id).lean())).toMatchObject({ evaluationStatus: 'stale', evaluationErrorCode: 'REEVALUATION_NOT_STARTED' });
    } finally { generate.mockRestore(); warn.mockRestore(); }
  });
});

describe('the essay page button (POST /api/submissions/:id/evaluation/retry)', () => {
  const app = require('../src/app');
  const retry = id => request(app).post(`/api/submissions/${id}/evaluation/retry`)
    .set('Authorization', `Bearer ${signTestJwt({ id: teacher._id, role: 'teacher', firebaseUid: teacher.firebaseUid })}`);

  test('rubric changed: re-scores and the essay is current afterwards', async () => {
    const id = await markedEssay();
    await changeRubric();
    const res = await retry(id);
    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({ mode: 'score', evaluationStatus: 'processing' });
    await settled([id]);
    await expect(stale.summarize(await current())).resolves.toMatchObject({ eligibleCount: 0 });
  });

  test('settings changed: asks for a full re-analysis with the reason, and changes nothing', async () => {
    const id = await markedEssay();
    await Assignment.updateOne({ _id: assignment._id }, { $set: { aiGrading: { strictness: 'strict', checks: { grammarSpelling: true, coherenceLogic: true } } } });
    await changeRubric();
    const res = await retry(id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'FULL_REANALYSIS_REQUIRED', data: { reason: 'settings' } });
    expect(res.body.message).toMatch(/AI grading settings changed/);
    expect(res.body.message).toMatch(/error marks may change/);
    expect((await Submission.findById(id).lean()).evaluationStatus).toBe('stale');
  });

  test('a teacher override is still refused', async () => {
    const id = await markedEssay();
    await SubmissionFeedback.updateOne({ submissionId: id }, { $set: { overriddenByTeacher: true } });
    await changeRubric();
    expect((await retry(id)).status).toBe(409);
  });
});
