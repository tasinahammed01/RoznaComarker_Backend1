'use strict';
// A free trial is scored on its shown words only: the marks that only the cut made (a sentence-level mark reaching into the unfinished last
// sentence, a punctuation mark on its last word) are dropped in the pipeline BEFORE the corrections are stored, sent to the rubric call or
// scored, so no stored score is ever changed afterwards. The same marks on any other submission are kept. Invented text; the AI and the
// evaluation are stubbed, the pipeline and the merge are real, and the Grammar score is the real scoreGrammar on what reaches scoring.
jest.mock('../src/models/CorrectionLegend', () => ({ findOne: jest.fn(() => ({ lean: async () => null })) }));
jest.mock('../src/models/SubmissionFeedback', () => ({ updateOne: jest.fn(async () => ({ modifiedCount: 1 })) }));
jest.mock('../src/services/semanticCorrectionCoordinator.service', () => ({ ...jest.requireActual('../src/services/semanticCorrectionCoordinator.service'), analyze: jest.fn() }));
jest.mock('../src/services/canonicalEvaluation.service', () => ({
  resolveAssessmentPolicy: jest.fn(async () => { const p = require('../src/services/teacherEvaluationPolicy.service'); const policy = p.normalizeTeacherEvaluationPolicy({}); return { policy, policyHash: p.evaluationPolicyHash(policy) }; }),
  prepareRubricAssessment: jest.fn(async () => ({ semantic: { model: 'test/model', metrics: { attemptCount: 1 } } })),
  persistProvisionalScore: jest.fn(async () => ({ status: 'partial' })),
  generate: jest.fn(async () => null)
}));
const coordinator = require('../src/services/semanticCorrectionCoordinator.service');
const evaluation = require('../src/services/canonicalEvaluation.service');
const pipeline = require('../src/services/canonicalCorrectionsPipeline.service');
const canonical = require('../src/services/correctionCanonical.service');
const { defaultLegend } = require('../src/services/writingCorrections.service');
const { scoreGrammar } = require('../src/services/rubricLanguageScoring.service');
const { reviewedResult } = require('./helpers/astraAssessmentFixtures.cjs');

// 13 words shown, the last sentence cut off after "and".
const TEXT = 'We was happy at the beach. My brother go to the park and';
const mark = (symbol, category, quotedText, suggestion = '') => {
  const startChar = TEXT.indexOf(quotedText);
  return canonical.normalizeCorrection({ symbol, category, quotedText, startChar, endChar: startChar + quotedText.length, suggestedText: suggestion,
    message: 'A grounded issue requires revision.', confidence: .99, correctionKind: symbol === 'FRAG' ? 'global' : 'localized' }, TEXT, [], defaultLegend(), 'AI');
};
const WRITER = () => [mark('AGR', 'GRAMMAR', 'was', 'were'), mark('T', 'GRAMMAR', 'go', 'went')];        // the writer's own mistakes (one inside the cut sentence)
const CUT = () => [mark('FRAG', 'GRAMMAR', 'My brother go to the park and'), mark('P', 'MECHANICS', 'and', 'and.')];   // made by the cut
const states = [];
function docFor(id, extra) {
  const state = { _id: id, ocrJobId: `ocr-${id}`, files: [`file-${id}`], ocrPages: [{ fileId: `file-${id}`, pageNumber: 1, text: TEXT }], writingCorrections: [], ...extra };
  const model = { updateOne: jest.fn(async (q, u) => { if (q.correctionJobId && q.correctionJobId !== state.correctionJobId) return { modifiedCount: 0 }; Object.assign(state, u.$set || {}); return { modifiedCount: 1 }; }),
    findById: jest.fn(async () => ({ ...state, constructor: model })) };
  states.push(state);
  return { ...state, constructor: model };
}
const symbols = list => list.map(item => item.symbol).sort();
const grammarOf = list => scoreGrammar({ corrections: list, wordCount: 13 }).score;

beforeEach(() => {
  process.env.OPENROUTER_API_KEY = 'mock-only'; process.env.CORRECTION_DETECTION_MODEL = 'anthropic/claude-haiku-5.5'; states.length = 0; jest.clearAllMocks();
  jest.spyOn(require('../src/utils/logger'), 'info').mockImplementation(() => {});
  coordinator.analyze.mockImplementation(async input => ({ ...reviewedResult(input, [...WRITER(), ...CUT()]), model: 'anthropic/claude-haiku-5.5', status: 'completed', metrics: { attemptCount: 1 }, coverage: { complete: true } }));
});
afterEach(() => jest.restoreAllMocks());

test('the fixture: all four marks survive the real merge, and the cut marks would lower the Grammar score', async () => {
  await pipeline.generateAndPersist(docFor('plain', {}));
  expect(symbols(states[0].writingCorrections)).toEqual(['AGR', 'FRAG', 'P', 'T']);
  expect(grammarOf(states[0].writingCorrections)).toBeLessThan(grammarOf(states[0].writingCorrections.filter(item => item.symbol !== 'FRAG')));
});

test('a free trial: the cut marks are not stored, not counted, not sent to the rubric call and not scored; the writer\'s marks stay', async () => {
  await pipeline.generateAndPersist(docFor('trial', { freeTrial: true, trialWords: { total: 30, shown: 13 } }));
  const stored = states[0].writingCorrections;
  expect(symbols(stored)).toEqual(['AGR', 'T']);
  expect(states[0].correctionStatistics).toMatchObject({ grammar: 2, mechanics: 0 });
  // The rubric call and the evaluation (which scores Grammar from the stored corrections) get the same two marks.
  expect(symbols(evaluation.prepareRubricAssessment.mock.calls[0][0].submission.writingCorrections)).toEqual(['AGR', 'T']);
  expect(symbols(evaluation.generate.mock.calls[0][0].submission.writingCorrections)).toEqual(['AGR', 'T']);
  // The score that will be stored is the score of the writer's own mistakes: higher than with the cut's Fragment.
  expect(grammarOf(stored)).toBe(grammarOf(WRITER()));
  expect(grammarOf(stored)).toBeGreaterThan(grammarOf([...WRITER(), ...CUT()]));
});

test('a free trial with nothing cut off (all its words shown) keeps every mark: the last sentence is the writer\'s', async () => {
  await pipeline.generateAndPersist(docFor('whole', { freeTrial: true, trialWords: { total: 13, shown: 13 } }));
  expect(symbols(states[0].writingCorrections)).toEqual(['AGR', 'FRAG', 'P', 'T']);
});

test('the same marks on a submission that is not a free trial (even with trial word counts) are all kept', async () => {
  await pipeline.generateAndPersist(docFor('student', { trialWords: { total: 30, shown: 13 } }));
  expect(symbols(states[0].writingCorrections)).toEqual(['AGR', 'FRAG', 'P', 'T']);
  expect(symbols(evaluation.generate.mock.calls[0][0].submission.writingCorrections)).toEqual(['AGR', 'FRAG', 'P', 'T']);
});
