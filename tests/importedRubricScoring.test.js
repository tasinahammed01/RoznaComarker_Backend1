'use strict';
// A submission marked with the client's imported rubric (marks 5 to 1 as rows, no weights): the Word file goes through the real import, the
// teacher saves it, and the real marking pipeline scores an essay. Checks each criterion on the teacher's scale and the overall score.
// In-memory MongoDB; only the AI's network answer is made up, and it passes the same strict checks as a real one. Synthetic text only.
process.env.JWT_SECRET = 'imported-rubric-scoring-secret';
process.env.NODE_ENV = 'test';
process.env.OPENROUTER_API_KEY = 'mock-only';
process.env.UPLOAD_BASE_PATH = `uploads/imported-rubric-${process.pid}`;
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const request = require('supertest');

const network = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); });
const originalFetch = globalThis.fetch;
beforeAll(() => { globalThis.fetch = jest.fn(async () => network()); });
afterAll(() => { globalThis.fetch = originalFetch; });

const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { seedSpeaking } = require('./helpers/speakingFixtures');
const { personalCredits } = require('./helpers/speakingAssessmentFixtures');
const { word, levelRows, CRITERIA } = require('./helpers/rubricDocx');
const Assignment = require('../src/models/assignment.model');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const pipeline = require('../src/services/canonicalCorrectionsPipeline.service');
const coordinator = require('../src/services/semanticCorrectionCoordinator.service');
const rubricAI = require('../src/services/semanticRubricAssessment.service');
const reevaluation = require('../src/services/reevaluation.service');

jest.setTimeout(120000);
const MODEL = 'google/gemini-3.8-flash';
const ENV = { OPENROUTER_API_KEY: 'mock-only', ASSESSMENT_AI_MODEL: MODEL, ASSESSMENT_AI_PRIMARY_RETRIES: '0' };
const ESSAY = 'Social media helps students share notes with classmates after lectures. It also distracts them during study time. '
  + 'Students should silence notifications while reading and protect their privacy online.';
const noCorrections = () => ({ status: 'completed', corrections: [], diagnostics: { rawCorrectionCount: 0 }, metrics: { attempts: [] },
  coverage: { complete: true, coverageComplete: true, totalChunks: 1, successfulChunks: 1, failedChunks: 0, structuralPassStatus: 'completed',
    categoryCoverageComplete: { CONTENT: true, ORGANIZATION: true, VOCABULARY: true, GRAMMAR: true, MECHANICS: true } } });

const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
let f; let marks;
/** The AI's answer on the wire: the chosen mark for each criterion, by title. */
const wire = input => {
  const { evidenceCatalog } = rubricAI.buildRequest(input, MODEL);
  const evidence = [{ evidenceId: evidenceCatalog[0].evidenceId, explanation: 'The opening answers the task.' }];
  return { sourceHash: input.sourceHash,
    categories: Object.fromEntries(rubricAI.DEGRADED_CATEGORIES.map(category => [category, { score: 20, maxScore: 20, comment: 'Clear work.', strengthEvidence: evidence, improvementEvidence: [] }])),
    customCriteria: input.customRubric.criteria.map(criterion => {
      const level = criterion.levels.find(item => item.percentage === marks[criterion.title] * 20);
      return { criterionId: criterion.id, percentage: level.percentage, levelTitle: level.title, comment: 'As described.', evidenceIds: evidenceCatalog.map(item => item.evidenceId) };
    }) };
};
beforeAll(connectInMemoryMongo);
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans();
  f = await seedSpeaking();
  await personalCredits(f.teacher.user, 5);
  jest.spyOn(coordinator, 'analyze').mockImplementation(async () => noCorrections());
  const assess = rubricAI.assess;
  jest.spyOn(rubricAI, 'assess').mockImplementation((input, options = {}) => assess(input, { ...options, env: ENV, disableEvidenceRepair: true,
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ model: MODEL,
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(wire(input)) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) }) }));
});
afterEach(() => { jest.restoreAllMocks(); expect(network).not.toHaveBeenCalled(); });

const as = call => call.set('Authorization', `Bearer ${f.teacher.token}`);
/** Import file, then Update: what the Edit assignment form sends. */
async function importAndSave({ numberTitles = false } = {}) {
  const imported = await as(request(app).post('/api/rubrics/parse-template')).attach('file', await word(levelRows()), 'Writing Marking Criteria.docx');
  expect(imported.status).toBe(200);
  expect((await Assignment.findById(f.essay._id).lean()).rubrics?.criteria).toBeUndefined();     // importing saves nothing
  const { levels, criteria } = imported.body.rubric;
  const rubrics = { totalPoints: 100, criteria: criteria.map(row => ({ name: row.title, weight: row.weight,
    levels: levels.map((level, i) => ({ title: numberTitles ? String(level.score) : level.name, score: level.score, description: row.descriptions[i] })) })) };
  const saved = await as(request(app).patch(`/api/assignments/${f.essay._id}`)).send({ rubrics });
  expect([saved.status, saved.body.message]).toEqual([200, saved.body.message]);
}
async function markEssay() {
  const doc = await Submission.create({ class: f.klass._id, assignment: f.essay._id, student: f.student.user._id, status: 'submitted', submittedAt: new Date(),
    ocrStatus: 'completed', ocrJobId: crypto.randomUUID(), ocrPages: [{ text: ESSAY, pageNumber: 1 }], transcriptText: ESSAY, combinedOcrText: ESSAY,
    correctionStatus: 'pending', semanticStatus: 'pending', evaluationStatus: 'pending' });
  await pipeline.generateAndPersist(await Submission.findById(doc._id), { assignment: await reevaluation.correctionAssignment(await Assignment.findById(f.essay._id).lean()) });
  expect(await Submission.findById(doc._id).lean()).toMatchObject({ evaluationStatus: 'completed' });
  return SubmissionFeedback.findOne({ submissionId: doc._id }).lean();
}

test.each([
  ['5, 4, 3, 2 is 14 of 20: 70', [5, 4, 3, 2], [25, 20, 15, 10], 70],
  ['5, 4, 4, 4 is 17 of 20: 85', [5, 4, 4, 4], [25, 20, 20, 20], 85],
  ['the top mark everywhere is 20 of 20: 100', [5, 5, 5, 5], [25, 25, 25, 25], 100],
  ['the lowest mark everywhere is 4 of 20: 20, not 0', [1, 1, 1, 1], [5, 5, 5, 5], 20]
])('%s', async (_name, given, weighted, overall) => {
  await importAndSave();
  marks = Object.fromEntries(CRITERIA.map((title, i) => [title, given[i]]));
  const feedback = await markEssay();
  const { criteria, overallScore } = feedback.customRubricScores;
  expect(criteria.map(row => [row.title, row.rubricScore, row.rubricMaxScore])).toEqual(CRITERIA.map((title, i) => [title, given[i], 5]));
  expect(criteria.map(row => row.normalizedWeight)).toEqual([25, 25, 25, 25]);
  expect(criteria.map(row => row.weightedPoints)).toEqual(weighted);
  expect(overallScore).toBe(overall);
  expect(feedback.overallScore).toBe(overall);
  expect(overall).toBe((given.reduce((sum, mark) => sum + mark, 0) / 20) * 100);
});

test('the same marking gives the same scores with level names as with the numbers 5 to 1 as titles', async () => {
  marks = Object.fromEntries(CRITERIA.map((title, i) => [title, [5, 4, 3, 1][i]]));
  const results = [];
  for (const numberTitles of [true, false]) {
    await importAndSave({ numberTitles });
    const { customRubricScores, overallScore, rubricScores } = await markEssay();
    results.push({ overallScore, custom: customRubricScores.overallScore, rubricScores, titles: customRubricScores.criteria.map(row => row.selectedLevel),
      criteria: customRubricScores.criteria.map(({ title, normalizedWeight, configuredLevelPercentage, weightedPoints, rubricScore, rubricMaxScore }) =>
        ({ title, normalizedWeight, configuredLevelPercentage, weightedPoints, rubricScore, rubricMaxScore })) });
    await Submission.deleteMany({}); await SubmissionFeedback.deleteMany({}); await Assignment.updateOne({ _id: f.essay._id }, { $unset: { rubrics: 1 } });
  }
  const [{ titles: numbers, ...before }, { titles: names, ...after }] = results;
  expect(numbers).toEqual(['5', '4', '3', '1']);
  expect(names).toEqual(['Excellent', 'Very Good', 'Good', 'Poor']);
  expect(after).toEqual(before);
  expect(after.overallScore).toBe(65);
});
