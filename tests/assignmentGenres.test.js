'use strict';
// The five genres added in December 2026: Future Plan, Cause and Effect, Compare and Contrast, Persuasive, Classification.
// Each one is saved, edited, duplicated and reported as its own text; its guidance reaches every AI request that makes a rubric from the
// assignment and the AI request that marks the essay. The older genres get no guidance: their prompts and stored hashes are exactly as before.
// In-memory MongoDB, real routes, pipeline and evaluation. The AI answers are fakes (no network), so what a real model does with the guidance
// is NOT tested here. Synthetic text only.
process.env.JWT_SECRET = 'assignment-genres-secret';
process.env.NODE_ENV = 'test';
process.env.OPENROUTER_API_KEY = 'mock-only';
process.env.UPLOAD_BASE_PATH = `uploads/assignment-genres-${process.pid}`;

const RUBRIC = { title: 'Rubric', totalPoints: 100, levels: [{ title: 'Strong', maxPoints: 100 }, { title: 'Developing', maxPoints: 70 }, { title: 'Beginning', maxPoints: 40 }],
  criteria: [{ title: 'Ideas', weight: 34, cells: ['A', 'B', 'C'] }, { title: 'Organization', weight: 33, cells: ['A', 'B', 'C'] }, { title: 'Language', weight: 33, cells: ['A', 'B', 'C'] }] };
const mockCompleteRubric = jest.fn();
jest.mock('../src/services/rubricCompletion.service', () => ({ ...jest.requireActual('../src/services/rubricCompletion.service'),
  completeRubric: (...args) => mockCompleteRubric(...args) }));
jest.mock('../src/services/visionOcr.service', () => ({ ...jest.requireActual('../src/services/visionOcr.service'), extractOcrFromImageFile: jest.fn() }));

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { signTestJwt } = require('./helpers/auth');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const File = require('../src/models/File');
const Assignment = require('../src/models/assignment.model');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const guidance = require('../src/services/genreGuidance.service');
const gateway = require('../src/services/aiGateway.service');
const vision = require('../src/services/visionOcr.service');
const rubricAI = require('../src/services/semanticRubricAssessment.service');
const correctionAI = require('../src/services/semanticWritingCorrections.service');
const coordinator = require('../src/services/semanticCorrectionCoordinator.service');
const evaluation = require('../src/services/canonicalEvaluation.service');
const pipeline = require('../src/services/canonicalCorrectionsPipeline.service');
const reevaluation = require('../src/services/reevaluation.service');
const recovery = require('../src/services/assessmentRecovery.service');
const stale = require('../src/services/staleAssignmentEvaluation.service');
const ocr = require('../src/services/ocrPipeline.service');
const { autoGenerateRubricDesignerForSubmission } = require('../src/services/autoRubricDesigner.service');
const { runtimeContractFingerprint } = require('../src/services/runtimeContractFingerprint.service');

jest.setTimeout(120000);
const NEW = ['Future Plan', 'Cause and Effect', 'Compare and Contrast', 'Persuasive', 'Classification'];
// As the assignment form stores them ("Problem\u2013Solution" has an en dash), plus the internal types and no genre at all.
const OLD = ['Personal', 'Descriptive', 'Narrative', 'Opinion', 'Advantages and Disadvantages', 'Problem\u2013Solution', 'Argumentative', 'For-and-Against',
  'Discursive', 'Report', 'Review', 'Informal Letter/Email', 'Formal Letter/Email', 'Message/Note', 'Postcard', 'Instructional / Process (How-to)',
  'essay', 'worksheet', 'flashcard', 'speaking', 'Persuasive letter', '', null, undefined, 42, { a: 1 }, 'constructor', '__proto__'];
const textOf = genre => guidance.GENRES.find(item => item.genre === genre).guidance;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const ESSAY = 'Social media helps students share notes with classmates after lectures. It also distracts them during study time. '
  + 'Students should silence notifications while reading and protect their privacy online.';
const promptInput = (assignment, extra = {}) => ({ submissionId: 's', transcript: ESSAY, sourceHash: 'h', assignment, corrections: [], statistics: {}, pageManifest: [],
  transcriptComplete: true, policy: { strictness: 'balanced', checks: { grammarSpelling: true, coherenceLogic: true, factChecking: false } }, includeLanguageCategories: true, ...extra });
const MODELS = ['openai/gpt-6-astra', gateway.GEMINI_RUBRIC_MODEL];

describe('the guidance itself', () => {
  test('exactly the five new genres have it, each its own', () => {
    expect(guidance.GENRES.map(item => item.genre).sort()).toEqual([...NEW].sort());
    expect(new Set(guidance.GENRES.map(item => item.guidance)).size).toBe(5);
  });

  test('Persuasive is its own genre, told apart from Argumentative (which has none, as before)', () => {
    expect(guidance.rubricPromptText('Persuasive')).toMatch(/not an argumentative essay/);
    expect(textOf('Persuasive')).toMatch(/call to action/);
    expect(textOf('Persuasive')).toMatch(/counter-argument is not required/);
    expect(guidance.rubricPromptText('Argumentative')).toBe('');
  });

  test('spacing and capitals do not matter; unknown values never match', () => {
    expect(guidance.genreContext({ writingType: '  cause  AND effect ' })).toEqual({ writingType: 'Cause and Effect' });
    for (const old of OLD) {
      expect(guidance.rubricPromptText(old)).toBe('');
      expect(guidance.markingPromptLines({ writingType: old })).toEqual([]);
      expect(guidance.genreContext({ writingType: old })).toEqual({});
    }
    expect(guidance.genreContext(null)).toEqual({});
  });
});

describe('the marking prompt and the stored hashes', () => {
  const base = { title: 'School start times', instructions: 'Write about later school start times.' };

  test('older genres: byte for byte the prompt and the hashes of an assignment without a genre', () => {
    const legacyHash = sha(JSON.stringify({ instructions: base.instructions, title: base.title }));
    const legacyRubricHash = sha(JSON.stringify({ instructions: base.instructions, rubric: null, title: base.title }));
    for (const writingType of OLD) {
      for (const model of MODELS) expect(rubricAI.buildRequest(promptInput({ ...base, writingType }), model).messages).toEqual(rubricAI.buildRequest(promptInput(base), model).messages);
      expect(evaluation.hashBuiltInContext({ ...base, writingType })).toBe(legacyHash);
      expect(evaluation.hashRubric({ ...base, writingType })).toBe(legacyRubricHash);
      expect(Object.keys(reevaluation.correctionAssignment({ ...base, writingType }))).toEqual(['title', 'description', 'rubric', 'rubrics']);
    }
  });

  test.each(NEW)('%s: two lines are added after the assignment, nothing else changes', writingType => {
    for (const model of MODELS) for (const extra of [{}, { includeLanguageCategories: false, customRubric: { criteria: [{ id: 'k1', name: 'Ideas', weight: 100,
      levels: [{ title: 'Low', percentage: 40, description: 'Weak' }, { title: 'High', percentage: 100, description: 'Strong' }] }] } }]) {
      const before = rubricAI.buildRequest(promptInput(base, extra), model).messages, after = rubricAI.buildRequest(promptInput({ ...base, writingType }, extra), model).messages;
      expect(after[0]).toEqual(before[0]);
      const lines = after[1].content.split('\n'), at = lines.findIndex(line => line.startsWith('genreContext='));
      expect(lines[at - 1].startsWith('assignment=')).toBe(true);
      expect(JSON.parse(lines[at].slice('genreContext='.length))).toEqual({ version: 'genre-guidance-v1', genre: writingType, guidance: textOf(writingType) });
      expect(lines[at + 1]).toBe(guidance.GENRE_CONTEXT_RULE);
      expect([...lines.slice(0, at), ...lines.slice(at + 2)]).toEqual(before[1].content.split('\n'));
    }
  });

  test('the rule keeps the teacher in charge and adds nothing to the scoring', () => {
    expect(guidance.GENRE_CONTEXT_RULE).toMatch(/instructions, the rubric and teacherEvaluationPolicy always take priority/);
    expect(guidance.GENRE_CONTEXT_RULE).toMatch(/adds no requirement, criterion, score or output field/);
  });

  test('the correction request and its identity never read the genre', () => {
    const pages = [{ fileId: 'f', fileOrder: 0, pageNumber: 1, pageIndex: 0, startChar: 0, endChar: ESSAY.length }];
    const ask = assignment => JSON.stringify(correctionAI.buildSemanticRequest({ transcript: ESSAY, transcriptHash: 'h', assignment, pageManifest: pages }).messages);
    const withGenre = { ...base, writingType: 'Persuasive' };
    expect(ask(withGenre)).toBe(ask(base));
    expect(pipeline.buildCorrectionSourceHash({ transcript: ESSAY, assignment: withGenre })).toBe(pipeline.buildCorrectionSourceHash({ transcript: ESSAY, assignment: base }));
    expect(pipeline.correctionContextHash(withGenre)).toBe(pipeline.correctionContextHash(base));
    const policy = promptInput(base).policy, model = gateway.CORRECTION_MODEL;
    expect(pipeline.buildCorrectionReviewIdentity({ assignment: withGenre, policy, model })).toBe(pipeline.buildCorrectionReviewIdentity({ assignment: base, policy, model }));
  });

  test('the deployment fingerprint is the one before the genres', () => {
    expect(runtimeContractFingerprint({ NODE_ENV: 'test', APP_DEPLOYMENT_REVISION: 'parity', ASSESSMENT_AI_MODEL: 'openai/gpt-6-astra' }).contractHash).toBe('ac34c94f8d5ce970');
  });
});

describe('through the app', () => {
  let teacher, student, klass, target, token, assess;
  const originalFetch = globalThis.fetch, network = jest.fn();
  beforeAll(async () => { await connectInMemoryMongo(); globalThis.fetch = jest.fn(async () => { network(); throw new Error('REAL_NETWORK_CALL_BLOCKED'); }); });
  afterAll(async () => { globalThis.fetch = originalFetch; await disconnectInMemoryMongo(); });
  beforeEach(async () => {
    await clearDatabase(); await seedTestPlans();
    mockCompleteRubric.mockReset().mockImplementation(async () => JSON.parse(JSON.stringify(RUBRIC)));
    teacher = await User.create({ firebaseUid: 'genre-teacher', email: 'genre-teacher@example.com', role: 'teacher' });
    student = await User.create({ firebaseUid: 'genre-student', email: 'genre-student@example.com', role: 'student' });
    klass = await Class.create({ name: 'Writing', teacher: teacher._id, joinCode: 'GENRE1' });
    target = await Class.create({ name: 'Writing 2', teacher: teacher._id, joinCode: 'GENRE2' });
    token = signTestJwt({ id: teacher._id, firebaseUid: teacher.firebaseUid, role: 'teacher' });
    jest.spyOn(require('../src/services/assessmentCreditRouter.service'), 'canRunAssessment').mockResolvedValue({ allowed: true, availableCredits: 50 });
    jest.spyOn(require('../src/services/assessmentCreditRouter.service'), 'consumeAssessmentCredit').mockResolvedValue({ consumed: true });
    jest.spyOn(require('../src/services/credit.service'), 'canRunAssessment').mockResolvedValue({ allowed: true, availableCredits: 50 });
    jest.spyOn(coordinator, 'analyze').mockImplementation(async () => ({ status: 'completed', corrections: CORRECTIONS.map(item => ({ ...item })),
      diagnostics: { rawCorrectionCount: CORRECTIONS.length }, metrics: { attempts: [] }, coverage: { complete: true, coverageComplete: true, totalChunks: 1, successfulChunks: 1,
        failedChunks: 0, structuralPassStatus: 'completed', categoryCoverageComplete: { CONTENT: true, ORGANIZATION: true, VOCABULARY: true, GRAMMAR: true, MECHANICS: true } } }));
    assess = jest.spyOn(rubricAI, 'assess').mockImplementation(async input => ({ sourceHash: input.sourceHash, status: 'completed', provider: 'openrouter', model: 'google/gemini-3.8-flash',
      categories: Object.fromEntries(['CONTENT', 'ORGANIZATION', 'VOCABULARY', 'GRAMMAR', 'MECHANICS'].map(category => [category, { score: 15, maxScore: 20, comment: 'Clear but brief.',
        issueCount: 1, strengthEvidence: [{ quotedText: 'Social media helps students share notes', explanation: 'A clear idea.' }], improvementEvidence: [] }])),
      customCriteria: [], metrics: {} }));
  });
  afterEach(() => { jest.restoreAllMocks(); });

  const CORRECTIONS = [['GRAMMAR', 'T', 'It also distracts'], ['MECHANICS', 'SP', 'Social media']].map(([category, symbol, quotedText], index) => ({
    id: `${category}-${index}`, category, symbol, source: 'AI', quotedText, suggestedText: 'Better words', message: 'Revise this wording.', correctionKind: 'localized',
    severity: 'medium', confidence: 0.99, startChar: ESSAY.indexOf(quotedText), endChar: ESSAY.indexOf(quotedText) + quotedText.length, page: 1 }));
  const auth = call => call.set('Authorization', `Bearer ${token}`);
  const soon = () => new Date(Date.now() + 5 * 86400000).toISOString();
  const create = (writingType, extra = {}) => Assignment.create({ title: 'Phones in school', writingType, instructions: 'Write about phones in school.', deadline: soon(),
    class: klass._id, teacher: teacher._id, resourceType: 'essay', qrToken: crypto.randomUUID(), ...extra });
  const queued = (assignment, extra = {}) => Submission.create({ class: klass._id, assignment: assignment._id, student: student._id, status: 'submitted', submittedAt: new Date(),
    ocrStatus: 'completed', ocrJobId: crypto.randomUUID(), ocrPages: [{ text: ESSAY, pageNumber: 1 }], transcriptText: ESSAY, combinedOcrText: ESSAY,
    correctionStatus: 'pending', semanticStatus: 'pending', evaluationStatus: 'pending', ...extra });
  const lean = id => Assignment.findById(id).lean();
  /** The real marking prompt built from exactly what the marking step received. */
  const markingPrompt = () => rubricAI.buildRequest(assess.mock.calls.at(-1)[0], MODELS[0]).messages[1].content;
  const rubricPrompt = () => mockCompleteRubric.mock.calls.at(-1)[0].userPrompt;

  test.each(NEW)('%s: created, edited, duplicated and reported as itself', async writingType => {
    const created = await auth(request(app).post('/api/assignments')).send({ title: 'Phones', writingType, classId: String(klass._id), deadline: soon(), instructions: 'Write.' });
    expect(created.status).toBe(200);
    const id = created.body.data._id;
    expect((await lean(id)).writingType).toBe(writingType);

    const renamed = await auth(request(app).patch(`/api/assignments/${id}`)).send({ title: 'Phones, new title', writingType });
    expect(renamed.status).toBe(200);
    expect(await lean(id)).toMatchObject({ title: 'Phones, new title', writingType });

    const copy = await auth(request(app).post(`/api/assignments/${id}/duplicate`)).send({ title: 'Copy', targetClassId: String(target._id), deadline: soon() });
    expect(copy.status).toBeLessThan(300);
    expect((await Assignment.findOne({ class: target._id }).lean()).writingType).toBe(writingType);

    const report = await auth(request(app).get(`/api/assignments/${id}/report`));
    expect(report.status).toBe(200);
    expect(report.body.data.assignment.writingType).toBe(writingType);
  });

  test('an older assignment can be changed to a new genre and back', async () => {
    const { _id } = await create('Argumentative');
    for (const writingType of ['Persuasive', 'Argumentative']) {
      expect((await auth(request(app).patch(`/api/assignments/${_id}`)).send({ writingType })).status).toBe(200);
      expect((await lean(_id)).writingType).toBe(writingType);
    }
  });

  test.each(NEW)('%s: its guidance reaches every rubric request made from the assignment', async writingType => {
    const assignment = await create(writingType), submission = await queued(assignment);
    const calls = [
      () => auth(request(app).post('/api/assignments/generate-rubric-prompt')).send({ prompt: 'Make a rubric', title: 'Phones', writingType, instructions: 'Write.' }),
      () => auth(request(app).post(`/api/assignments/${assignment._id}/generate-rubric-prompt`)).send({ prompt: 'Make a rubric' }),
      () => auth(request(app).post(`/api/feedback/${submission._id}/generate-rubric-context`)).send({}),
      () => autoGenerateRubricDesignerForSubmission({ submissionId: submission._id })
    ];
    for (const [index, call] of calls.entries()) {
      await SubmissionFeedback.deleteMany({});
      mockCompleteRubric.mockClear();
      const response = await call();
      if (response.status) expect([index, response.status, response.body.message]).toEqual([index, 200, response.body.message]);
      expect(mockCompleteRubric).toHaveBeenCalledTimes(1);
      expect(rubricPrompt()).toContain(`Genre guidance (${writingType}): ${textOf(writingType)}`);
    }
  });

  test('an older genre: the rubric request has no guidance', async () => {
    await auth(request(app).post('/api/assignments/generate-rubric-prompt')).send({ prompt: 'Make a rubric', title: 'Phones', writingType: 'Argumentative', instructions: 'Write.' });
    expect(rubricPrompt()).toBe('Make a rubric\n\nCreate a rubric for this unsaved assignment draft.\nTitle: Phones\nWriting type: Argumentative\nInstructions: Write.\nUse rubric title: Rubric: Phones.');
  });

  test.each(NEW)('%s: an essay is marked with its guidance and gets a complete result', async writingType => {
    const assignment = await create(writingType), doc = await queued(assignment);
    await pipeline.generateAndPersist(await Submission.findById(doc._id), { assignment: await lean(assignment._id) });
    expect(markingPrompt()).toContain(JSON.stringify(textOf(writingType)));
    const [submission, feedback] = [await Submission.findById(doc._id).lean(), await SubmissionFeedback.findOne({ submissionId: doc._id }).lean()];
    expect(submission).toMatchObject({ evaluationStatus: 'completed', correctionStatus: 'completed' });
    expect(feedback.overallScore).toBeGreaterThan(0);
    expect(JSON.stringify(feedback)).not.toContain('genreContext');
    expect(coordinator.analyze).toHaveBeenCalledTimes(1);
  });

  test('the same essay gets the same score for an old and a new genre when the AI answers the same (the formula does not know the genre)', async () => {
    const scores = [];
    for (const writingType of ['Argumentative', 'Persuasive']) {
      const assignment = await create(writingType), doc = await queued(assignment, { student: new mongoose.Types.ObjectId() });
      await pipeline.generateAndPersist(await Submission.findById(doc._id), { assignment: await lean(assignment._id) });
      expect(markingPrompt().includes('genreContext=')).toBe(writingType === 'Persuasive');
      scores.push((await SubmissionFeedback.findOne({ submissionId: doc._id }).lean()).overallScore);
    }
    expect(scores[0]).toBe(scores[1]);
  });

  test('the recovery worker and re-evaluation mark with the guidance too', async () => {
    const assignment = await create('Classification'), doc = await queued(assignment);
    await recovery.processSubmission(doc._id, doc.ocrJobId);
    expect(assess).toHaveBeenCalled();
    expect(markingPrompt()).toContain(JSON.stringify(textOf('Classification')));
    assess.mockClear();
    await pipeline.generateAndPersist(await Submission.findById(doc._id), { force: true, assignment: reevaluation.correctionAssignment(await lean(assignment._id)) });
    expect(markingPrompt()).toContain(JSON.stringify(textOf('Classification')));
  });

  test('the reading step passes the genre on to marking', async () => {
    const folder = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH), file = path.join(folder, 'submissions', 'essay.jpg');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    try {
      const assignment = await create('Cause and Effect');
      const stored = await File.create({ originalName: 'essay.jpg', filename: 'essay.jpg', path: `${process.env.UPLOAD_BASE_PATH}/submissions/essay.jpg`, url: '/x', uploadedBy: student._id, role: 'student', type: 'submissions' });
      const doc = await queued(assignment, { ocrStatus: 'pending', file: stored._id, files: [stored._id], ocrPages: [], transcriptText: '', combinedOcrText: '' });
      vision.extractOcrFromImageFile.mockResolvedValue({ transcriptText: ESSAY, fullText: ESSAY, words: [], pages: [{ pageNumber: 1, words: [] }] });
      const next = jest.spyOn(pipeline, 'generateAndPersist').mockResolvedValue({});
      await ocr.runOcrAndPersistForFiles({ fileIds: [stored._id], targetDoc: await Submission.findById(doc._id), jobId: doc.ocrJobId });
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][1].assignment.writingType).toBe('Cause and Effect');
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  });

  test('genre changed after marking: outdated only when a new genre is involved, and only re-scored (error marks stay)', async () => {
    const outdated = async (from, to) => {
      const assignment = await create(from), doc = await queued(assignment, { student: new mongoose.Types.ObjectId() });
      await pipeline.generateAndPersist(await Submission.findById(doc._id), { assignment: await lean(assignment._id) });
      expect((await stale.summarize(await lean(assignment._id))).eligibleCount).toBe(0);
      await Assignment.updateOne({ _id: assignment._id }, { $set: { writingType: to } });
      const { eligibleCount, rescoreCount, fullCount } = await stale.summarize(await lean(assignment._id));
      return { eligibleCount, rescoreCount, fullCount };
    };
    expect(await outdated('Opinion', 'Argumentative')).toEqual({ eligibleCount: 0, rescoreCount: 0, fullCount: 0 });
    expect(await outdated('Argumentative', 'Persuasive')).toEqual({ eligibleCount: 1, rescoreCount: 1, fullCount: 0 });
    expect(await outdated('Persuasive', 'Classification')).toEqual({ eligibleCount: 1, rescoreCount: 1, fullCount: 0 });
  });

  test('no real AI or network call was made', () => { expect(network).not.toHaveBeenCalled(); });
});
