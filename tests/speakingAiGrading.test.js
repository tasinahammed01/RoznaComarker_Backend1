'use strict';
// Speaking assignments and their AI grading settings (Assignment.aiGrading). The REAL gateway runs against an injected fake OpenRouter (no network).
// - Default settings (also an assignment without its own settings, as every existing speaking assignment is): the prompt, its version and the input
//   hash are exactly what they were before, so existing results stay as they are and a rerun with the defaults is a reuse.
// - Changing the settings never hides or marks stale a stored result; a later run uses the new settings (never a reuse).
// - Strictness adds its rule; Grammar off removes Grammar corrections and gives the Grammar criterion its top level; Coherence off gives only the
//   Organisation criterion its top level, and task relevance (with the off-topic cap) is still assessed. Spelling is never assessed for speech.
process.env.JWT_SECRET = 'speaking-ai-grading-test-secret';
process.env.NODE_ENV = 'test';
process.env.UPLOAD_BASE_PATH = `uploads/speaking-ai-grading-${process.pid}`;
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const realNetwork = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); });
const originalFetch = globalThis.fetch;
beforeAll(() => { globalThis.fetch = jest.fn(async () => realNetwork()); });
afterAll(() => { globalThis.fetch = originalFetch; });
afterEach(() => expect(realNetwork).not.toHaveBeenCalled());

const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { seedSpeaking } = require('./helpers/speakingFixtures');
const h = require('./helpers/speakingAssessmentFixtures');
const { TEXTS } = require('./fixtures/audio/speakingBenchmark.cjs');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const AudioRecording = require('../src/models/AudioRecording');
const CreditTransaction = require('../src/models/CreditTransaction');
const Assignment = require('../src/models/assignment.model');
const assessment = require('../src/services/audio/speakingAssessment.service');
const prompt = require('../src/services/audio/speakingAssessmentPrompt');
const speakingRubric = require('../src/services/audio/speakingRubric');
const { readResult } = require('../src/services/audio/speakingResult.service');

jest.setTimeout(60000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
let f;
const run = (recordingId, fetchImpl) => assessment.runSpeakingAssessment(recordingId, { env: h.TEST_ENV, fetchImpl });
const DEFAULTS = { strictness: 'balanced', checks: { grammarSpelling: true, coherenceLogic: true, factChecking: false } };
const settings = (strictness, grammarSpelling = true, coherenceLogic = true) => ({ strictness, checks: { grammarSpelling, coherenceLogic, factChecking: false } });
const setGrading = aiGrading => Assignment.updateOne({ _id: f.assignment._id }, aiGrading ? { $set: { aiGrading } } : { $unset: { aiGrading: 1 } });
const charges = () => CreditTransaction.countDocuments({ type: 'ASSESSMENT_DEBIT' });
const feedbackOf = submission => SubmissionFeedback.findOne({ submissionId: submission._id }).lean();
const GRAMMAR_FIX = { category: 'GRAMMAR', symbol: 'VF', quotedText: 'It is not very big', occurrence: 1, suggestedText: 'It is not big', message: 'A simpler verb phrase reads better.' };
const VOCAB_FIX = { category: 'VOCABULARY', symbol: 'WC', quotedText: 'noisy', occurrence: 1, suggestedText: 'loud', message: 'Loud is a more precise word here.' };

beforeAll(connectInMemoryMongo);
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans(); await AudioRecording.createIndexes();
  f = await seedSpeaking();
  await h.personalCredits(f.teacher.user, 10);
});
afterEach(() => jest.restoreAllMocks());

async function assessed(text, reply) {
  const made = await h.readyRecording(f, text);
  await assessment.enqueueAssessment(made.recording._id);
  const fetchImpl = h.fakeOpenRouter(reply);
  const outcome = await run(made.recording._id, fetchImpl);
  return { ...made, fetchImpl, outcome };
}
async function rerun(made, reply) {
  await assessment.enqueueAssessment(made.recording._id);
  const fetchImpl = h.fakeOpenRouter(reply);
  return { fetchImpl, outcome: await run(made.recording._id, fetchImpl) };
}
/** The input hash exactly as it was computed before AI grading settings existed. */
async function legacyHash(text) {
  const assignment = await Assignment.findById(f.assignment._id).lean();
  const rubric = await speakingRubric.resolveSpeakingRubric(assignment);
  const input = prompt.buildInput({ assignment, rubric: rubric.rubric, assessedText: text, fluency: h.fluencyFor(text), durationSeconds: 60,
    wordCount: assessment.countWords(text) });
  return crypto.createHash('sha256').update(JSON.stringify({ v: assessment.SOURCE_VERSION, assessedText: text, fluency: input.fluency,
    task: input.task, recording: input.recording })).digest('hex');
}

describe('default settings keep speaking grading exactly as before', () => {
  test.each([['no settings stored (an existing speaking assignment)', null], ['the defaults stored (after the migration)', DEFAULTS]])(
    '%s: the same prompt, version and input hash', async (_label, aiGrading) => {
      await setGrading(aiGrading);
      const { submission, fetchImpl, outcome } = await assessed(TEXTS.MEDIUM, h.output());
      expect(outcome.status).toBe('completed');
      expect(fetchImpl.bodies[0].messages[0].content).toBe(prompt.SYSTEM);
      const fb = await feedbackOf(submission);
      expect(fb.scoringAudit.promptVersion).toBe(prompt.PROMPT_VERSION);
      expect(fb.scoringAudit).not.toHaveProperty('aiGrading');
      expect(fb.evaluationSourceHash).toBe(await legacyHash(TEXTS.MEDIUM));
    });

  test('the speaking assignment never reads the teacher profile settings', async () => {
    await require('../src/models/user.model').updateOne({ _id: f.teacher.user._id },
      { $set: { aiConfig: { strictness: 'strict', checks: { grammarSpelling: false, coherenceLogic: false, factChecking: true } } } });
    const { fetchImpl, outcome } = await assessed(TEXTS.MEDIUM, h.output());
    expect(outcome.status).toBe('completed');
    expect(fetchImpl.bodies[0].messages[0].content).toBe(prompt.SYSTEM);
  });

  test('storing the defaults later (the migration) makes a rerun a reuse: no AI call, no second charge', async () => {
    const made = await assessed(TEXTS.MEDIUM, h.output());
    await setGrading(DEFAULTS);
    const again = await rerun(made, h.output());
    expect(again.outcome).toMatchObject({ status: 'completed', reused: true });
    expect(again.fetchImpl).not.toHaveBeenCalled();
    expect(await charges()).toBe(1);
  });
});

describe('a settings change never hides or marks stale an existing speaking result', () => {
  test('the stored result, its score and its state stay; the next run uses the new settings', async () => {
    const made = await assessed(TEXTS.MEDIUM, h.output({ level: 'Good' }));
    const before = await feedbackOf(made.submission);
    const read = async () => readResult({ role: 'teacher', submission: made.submission, recording: await AudioRecording.findById(made.recording._id).lean() });
    const resultBefore = await read();

    await setGrading(settings('strict', false, false));
    const after = await feedbackOf(made.submission);
    expect(after).toMatchObject({ evaluationStatus: 'completed', overallScore: before.overallScore, evaluationSourceHash: before.evaluationSourceHash });
    expect((await Submission.findById(made.submission._id).lean()).evaluationStatus).toBe('completed');
    expect(await read()).toEqual(resultBefore);

    const again = await rerun(made, h.output({ level: 'Good' }));
    expect(again.outcome.status).toBe('completed');
    expect(again.outcome.reused).toBeUndefined();
    expect(again.fetchImpl).toHaveBeenCalledTimes(1);
    const rerated = await feedbackOf(made.submission);
    expect(rerated.evaluationSourceHash).not.toBe(before.evaluationSourceHash);
    expect(rerated.scoringAudit).toMatchObject({ promptVersion: prompt.POLICY_PROMPT_VERSION, aiGrading: settings('strict', false, false) });
  });
});

describe('each setting changes the assessment', () => {
  test.each([
    ['friendly', /Strictness: Friendly\. When the evidence sits between two levels, choose the higher level/],
    ['strict', /Strictness: Strict\. When the evidence sits between two levels, choose the lower level/]
  ])('strictness %s adds its rule to the unchanged instructions (spelling is still never assessed)', async (strictness, rule) => {
    await setGrading(settings(strictness));
    const { submission, fetchImpl } = await assessed(TEXTS.MEDIUM, h.output());
    const system = fetchImpl.bodies[0].messages[0].content;
    expect(system.startsWith(prompt.SYSTEM)).toBe(true);
    expect(system).toMatch(rule);
    expect(system).toMatch(/Punctuation, capitalisation and spelling were added by the machine\. Never assess, mention or correct them\./);
    expect((await feedbackOf(submission)).scoringAudit.promptVersion).toBe(prompt.POLICY_PROMPT_VERSION);
  });

  test('the three strictness levels give three different prompts and input hashes for the same answer', async () => {
    const seen = new Map();
    for (const strictness of ['friendly', 'balanced', 'strict']) {
      await setGrading(settings(strictness, strictness !== 'balanced'));   // balanced + grammar off, so it is not the defaults
      // One submission per student and assignment: start each level from a fresh recording.
      await Promise.all([Submission.deleteMany({}), SubmissionFeedback.deleteMany({}), AudioRecording.deleteMany({})]);
      const { submission, fetchImpl } = await assessed(TEXTS.MEDIUM, h.output());
      seen.set(strictness, { system: fetchImpl.bodies[0].messages[0].content, hash: (await feedbackOf(submission)).evaluationSourceHash });
    }
    expect(new Set([...seen.values()].map(v => v.system)).size).toBe(3);
    expect(new Set([...seen.values()].map(v => v.hash)).size).toBe(3);
  });

  test('grammar ON (control): a Grammar correction and a low Grammar level stand', async () => {
    const { submission, outcome } = await assessed(TEXTS.MEDIUM, h.output({ levels: { 'speaking-grammar': 'Beginning' }, corrections: [GRAMMAR_FIX, VOCAB_FIX] }));
    const fb = await feedbackOf(submission);
    expect(fb.customRubricScores.criteria.find(c => c.criterionId === 'speaking-grammar').selectedLevel).toBe('Beginning');
    expect((await Submission.findById(submission._id).lean()).writingCorrections.map(c => c.category)).toEqual(['GRAMMAR', 'VOCABULARY']);
    expect(outcome.overallScore).toBe(65);
  });

  test('grammar OFF: no Grammar corrections, Grammar gets its top level, so the score is not lowered by grammar', async () => {
    await setGrading(settings('balanced', false));
    const { submission, fetchImpl, outcome } = await assessed(TEXTS.MEDIUM,
      h.output({ levels: { 'speaking-grammar': 'Beginning' }, corrections: [GRAMMAR_FIX, VOCAB_FIX] }));
    expect(fetchImpl.bodies[0].messages[0].content).toMatch(/Grammar is not checked: return no corrections in the GRAMMAR category/);
    const fb = await feedbackOf(submission);
    const grammar = fb.customRubricScores.criteria.find(c => c.criterionId === 'speaking-grammar');
    expect(grammar.selectedLevel).toBe('Excellent');
    expect(fb.aiFeedback.perCategory.find(c => c.category === 'Grammar').message).toBe('Grammar was not assessed for this assignment.');
    expect(fb.rubricScores.GRAMMAR).toMatchObject({ score: 25, maxScore: 25 });
    expect((await Submission.findById(submission._id).lean()).writingCorrections.map(c => c.category)).toEqual(['VOCABULARY']);
    expect(fb.scoringAudit.correctionsRemovedByChecks).toBe(1);
    // Same reply with Grammar on scores 65 (control above): Grammar off gives the Grammar criterion (weight 20) 100% instead of 25%: 65 + 15.
    expect(outcome.overallScore).toBe(80);
  });

  test('coherence OFF: only Organisation is freed; a low Task level stands', async () => {
    await setGrading(settings('balanced', true, false));
    const { submission, fetchImpl } = await assessed(TEXTS.MEDIUM,
      h.output({ levels: { 'speaking-organisation': 'Beginning', 'speaking-task': 'Developing' } }));
    expect(fetchImpl.bodies[0].messages[0].content).toMatch(/Organisation and coherence are not checked[^\n]*Still judge whether the answer addresses the task\./);
    const fb = await feedbackOf(submission);
    const level = id => fb.customRubricScores.criteria.find(c => c.criterionId === id).selectedLevel;
    expect(level('speaking-organisation')).toBe('Excellent');
    expect(level('speaking-task')).toBe('Developing');
    expect(fb.rubricScores.ORGANIZATION).toMatchObject({ score: 20, maxScore: 20 });
  });

  test('coherence OFF still applies the off-topic cap (task relevance is assessed)', async () => {
    await setGrading(settings('balanced', true, false));
    const { submission, outcome } = await assessed(TEXTS.OFF_TOPIC, h.output({ relevance: 'off_topic', level: 'Excellent', levels: { 'speaking-task': 'Beginning' } }));
    expect(outcome).toMatchObject({ status: 'completed', overallScore: 50 });
    expect((await feedbackOf(submission)).scoringAudit.offTopicCap).toMatchObject({ applied: true, cap: 50 });
  });
});

describe('applyGradingChecks (unit)', () => {
  const rubric = { criteria: [{ id: 'speaking-grammar', levels: [{ title: 'Low', percentage: 25 }, { title: 'Top', percentage: 100 }] },
    { id: 'speaking-organisation', levels: [{ title: 'Low', percentage: 25 }, { title: 'Top', percentage: 100 }] },
    { id: 'custom-criterion', levels: [{ title: 'Low', percentage: 25 }, { title: 'Top', percentage: 100 }] }] };
  const criteria = rubric.criteria.map(c => ({ criterionId: c.id, levelTitle: 'Low', comment: 'model comment' }));
  const corrections = [{ category: 'GRAMMAR' }, { category: 'VOCABULARY' }];

  test('defaults change nothing', () => {
    expect(assessment.applyGradingChecks({ criteria, corrections, rubric, aiGrading: DEFAULTS })).toEqual({ criteria, corrections, removedCorrections: 0 });
  });

  test('both checks off: only the two default criteria are freed; a custom criterion is left to the model', () => {
    const out = assessment.applyGradingChecks({ criteria, corrections, rubric, aiGrading: settings('strict', false, false) });
    expect(out.criteria.map(c => c.levelTitle)).toEqual(['Top', 'Top', 'Low']);
    expect(out.corrections).toEqual([{ category: 'VOCABULARY' }]);
    expect(out.removedCorrections).toBe(1);
  });

  test('a rubric without the default criteria (a custom saved rubric) is left as the model chose', () => {
    const custom = { criteria: [rubric.criteria[2]] };
    const out = assessment.applyGradingChecks({ criteria: [criteria[2]], corrections: [], rubric: custom, aiGrading: settings('balanced', false, false) });
    expect(out.criteria).toEqual([criteria[2]]);
  });
});
