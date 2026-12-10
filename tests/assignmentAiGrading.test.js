'use strict';
// AI grading settings per assignment (services/assignmentAiGrading.service.js) and the essay grading paths that read them.
// Every essay grading path (class submission, guest submission, teacher "Upload work", resubmission, regrade, recovery and correction retry)
// reads its settings through canonicalEvaluation.resolveAssessmentPolicy(submission); the tests below call it with each kind of submission and
// then follow the settings into the real correction and rubric requests and the scoring.
jest.setTimeout(60000);
const mongoose = require('mongoose');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Plan = require('../src/models/Plan');
const service = require('../src/services/assignmentAiGrading.service');
const canonicalEvaluation = require('../src/services/canonicalEvaluation.service');
const { currentEvaluationSettings } = require('../src/services/evaluationSettingsContext.service');
const { evaluationPolicyHash, enabledCorrectionCategories } = require('../src/services/teacherEvaluationPolicy.service');
const semanticWriting = require('../src/services/semanticWritingCorrections.service');
const semanticRubric = require('../src/services/semanticRubricAssessment.service');
const { scoreGrammar, scoreMechanics, applySemanticStrictness } = require('../src/services/rubricLanguageScoring.service');

const settings = (strictness, grammarSpelling = true, coherenceLogic = true) => ({ strictness, checks: { grammarSpelling, coherenceLogic, factChecking: false } });
const DEFAULTS = settings('balanced');

describe('settings rules (unit)', () => {
  test('defaults: Balanced, Grammar on, Coherence on, Fact checking off', () => {
    expect(service.DEFAULT_AI_GRADING).toEqual(DEFAULTS);
    expect(service.isDefault(DEFAULTS)).toBe(true);
    expect(service.isDefault(settings('strict'))).toBe(false);
  });

  test.each([
    [{ strictness: 'strict', checks: { grammarSpelling: false, coherenceLogic: true } }, settings('strict', false, true)],
    [{ strictness: 'friendly', checks: { grammarSpelling: true, coherenceLogic: false, factChecking: false } }, settings('friendly', true, false)]
  ])('parse accepts a complete value and returns it normalised (%#)', (value, expected) => {
    expect(service.parse(value)).toEqual(expected);
  });

  test.each([
    [null, 'aiGrading must be an object'],
    [[], 'aiGrading must be an object'],
    [{ strictness: 'extreme', checks: { grammarSpelling: true, coherenceLogic: true } }, 'strictness'],
    [{ strictness: 'strict' }, 'checks must be an object'],
    [{ strictness: 'strict', checks: { grammarSpelling: 'yes', coherenceLogic: true } }, 'grammarSpelling'],
    [{ strictness: 'strict', checks: { grammarSpelling: true } }, 'coherenceLogic'],
    [{ strictness: 'strict', checks: { grammarSpelling: true, coherenceLogic: true, factChecking: true } }, 'Fact checking is not available yet'],
    [{ strictness: 'strict', checks: { grammarSpelling: true, coherenceLogic: true, extra: true } }, 'unknown fields'],
    [{ strictness: 'strict', checks: { grammarSpelling: true, coherenceLogic: true }, mode: 'x' }, 'unknown fields']
  ])('parse refuses an invalid value with 400 AI_GRADING_INVALID (%#)', (value, message) => {
    expect(() => service.parse(value)).toThrow(expect.objectContaining({ status: 400, code: 'AI_GRADING_INVALID', message: expect.stringContaining(message) }));
  });

  test('settingsFor: the assignment\'s own settings first; an essay without its own uses the profile; speaking never does', () => {
    const profile = { strictness: 'strict', checks: { grammarSpelling: false, coherenceLogic: false, factChecking: true } };
    expect(service.settingsFor({ resourceType: 'essay', aiGrading: settings('friendly') }, profile)).toEqual(settings('friendly'));
    expect(service.settingsFor({ resourceType: 'essay' }, profile)).toEqual(settings('strict', false, false));
    expect(service.settingsFor({}, profile)).toEqual(settings('strict', false, false));
    expect(service.settingsFor({ resourceType: 'essay' }, null)).toEqual(DEFAULTS);
    expect(service.settingsFor({ resourceType: 'speaking' }, profile)).toEqual(DEFAULTS);
    expect(service.settingsFor({ resourceType: 'speaking', aiGrading: settings('strict') }, profile)).toEqual(settings('strict'));
  });

  test('fact checking is always off, whatever is stored on the assignment or the profile', () => {
    const stored = { strictness: 'balanced', checks: { grammarSpelling: true, coherenceLogic: true, factChecking: true } };
    expect(service.settingsFor({ resourceType: 'essay', aiGrading: stored }).checks.factChecking).toBe(false);
    expect(service.settingsFor({ resourceType: 'essay' }, stored).checks.factChecking).toBe(false);
  });

  test('appliesTo: Writing (also without a type) and Speaking only', () => {
    expect([{}, { resourceType: 'essay' }, { resourceType: 'speaking' }].every(service.appliesTo)).toBe(true);
    expect([{ resourceType: 'flashcard' }, { resourceType: 'worksheet' }].some(service.appliesTo)).toBe(false);
  });
});

describe('who may change the settings', () => {
  beforeAll(connectInMemoryMongo);
  afterAll(disconnectInMemoryMongo);
  beforeEach(clearDatabase);

  async function teacherOn(slug) {
    const free = await Plan.findOne({ slug: 'free' }) || await Plan.create({ name: 'Free', slug: 'free', price: 0, isActive: true });
    const plan = slug === 'free' ? free : await Plan.create({ name: slug, slug, price: 10, isActive: true });
    return User.create({ firebaseUid: `t-${slug}-${new mongoose.Types.ObjectId()}`, email: `${slug}-${Date.now()}@example.test`, role: 'teacher', plan: plan._id });
  }

  test.each([['free', false], ['essential_monthly', false], ['essential_annual', false], ['pro_monthly', true], ['pro_annual', true], ['pro', true]])(
    'a teacher on %s: canCustomize = %s', async (slug, expected) => {
      expect(await service.canCustomize(await teacherOn(slug))).toBe(expected);
    });

  test('an admin may; a student and no user may not', async () => {
    expect(await service.canCustomize({ role: 'admin' })).toBe(true);
    expect(await service.canCustomize({ role: 'student' })).toBe(false);
    expect(await service.canCustomize(null)).toBe(false);
  });

  test('assertMaySave: saving the same settings needs no plan; a change on Free is refused with 403 AI_GRADING_PRO_REQUIRED', async () => {
    const free = await teacherOn('free');
    await expect(service.assertMaySave(free, { current: settings('strict', false), next: settings('strict', false) })).resolves.toBeUndefined();
    await expect(service.assertMaySave(free, { current: settings('strict', false), next: settings('strict', true) }))
      .rejects.toMatchObject({ status: 403, code: 'AI_GRADING_PRO_REQUIRED' });
    await expect(service.assertMaySave(await teacherOn('pro_monthly'), { current: DEFAULTS, next: settings('friendly', false, false) })).resolves.toBeUndefined();
  });
});

describe('essay grading paths read the assignment\'s settings', () => {
  let teacher; let classDoc;
  beforeAll(connectInMemoryMongo);
  afterAll(disconnectInMemoryMongo);
  beforeEach(async () => {
    await clearDatabase();
    teacher = await User.create({ firebaseUid: 'essay-teacher', email: 'essay-teacher@example.test', role: 'teacher',
      aiConfig: { strictness: 'strict', checks: { grammarSpelling: false, coherenceLogic: true, factChecking: true } } });
    classDoc = await Class.create({ name: 'Essay class', teacher: teacher._id, joinCode: `E${new mongoose.Types.ObjectId().toString().slice(-7)}` });
  });
  const essay = (extra = {}) => Assignment.create({ title: 'Essay', writingType: 'essay', resourceType: 'essay', class: classDoc._id, teacher: teacher._id, ...extra });
  // The fields resolveAssessmentPolicy reads, for each kind of essay submission (the rest of the record does not matter to it).
  const submissions = assignment => ({
    'class submission': { class: classDoc._id, assignment: assignment._id, student: new mongoose.Types.ObjectId() },
    'guest submission': { class: classDoc._id, assignment: assignment._id, submissionMode: 'guest', guest: { normalizedEmail: 'guest@example.test' } },
    'teacher upload': { class: classDoc._id, assignment: assignment._id, student: new mongoose.Types.ObjectId(), uploadedByTeacher: teacher._id },
    'populated assignment (regrade)': { class: classDoc._id, assignment: { _id: assignment._id, title: 'Essay' } }
  });

  test('each kind of submission grades with the assignment\'s own settings, not the profile', async () => {
    const assignment = await essay({ aiGrading: settings('friendly', true, false) });
    for (const [kind, submission] of Object.entries(submissions(assignment))) {
      const snapshot = await canonicalEvaluation.resolveAssessmentPolicy(submission);
      expect([kind, snapshot.policy]).toEqual([kind, settings('friendly', true, false)]);
      expect(snapshot.policyHash).toBe(evaluationPolicyHash(settings('friendly', true, false)));
      expect(String(snapshot.teacherId)).toBe(String(teacher._id));
    }
  });

  test('an essay assignment not yet migrated keeps grading with the teacher\'s profile (fact checking forced off)', async () => {
    const assignment = await essay();
    const snapshot = await canonicalEvaluation.resolveAssessmentPolicy(submissions(assignment)['class submission']);
    expect(snapshot.policy).toEqual(settings('strict', false, true));
    expect((await currentEvaluationSettings(await Assignment.findById(assignment._id).lean())).policyHash)
      .toBe(evaluationPolicyHash(settings('strict', false, true)));
  });

  test('currentEvaluationSettings follows the assignment\'s own settings', async () => {
    const assignment = await essay({ aiGrading: settings('friendly') });
    expect((await currentEvaluationSettings(await Assignment.findById(assignment._id).lean())).policyHash).toBe(evaluationPolicyHash(settings('friendly')));
  });

  const MATRIX = ['friendly', 'balanced', 'strict'].flatMap(strictness => [[true, true], [false, true], [true, false], [false, false]]
    .map(([grammarSpelling, coherenceLogic]) => [strictness, grammarSpelling, coherenceLogic]));

  test.each(MATRIX)('strictness %s, grammar %s, coherence %s: the settings reach the correction and rubric requests and the scoring',
    async (strictness, grammarSpelling, coherenceLogic) => {
      const assignment = await essay({ aiGrading: settings(strictness, grammarSpelling, coherenceLogic) });
      const { policy } = await canonicalEvaluation.resolveAssessmentPolicy(submissions(assignment)['class submission']);

      // Corrections request: the policy is sent, and only the enabled categories are requested.
      const enabled = enabledCorrectionCategories(policy);
      expect(enabled.includes('GRAMMAR')).toBe(grammarSpelling);
      expect(enabled.includes('MECHANICS')).toBe(grammarSpelling);
      expect(enabled.includes('CONTENT')).toBe(coherenceLogic);
      expect(enabled.includes('ORGANIZATION')).toBe(coherenceLogic);
      expect(enabled).toContain('VOCABULARY');
      const request = JSON.stringify(semanticWriting.buildSemanticRequest({ transcript: 'I goes to school every day. It are fun.', transcriptHash: 'h', policy }));
      expect(request).toContain(JSON.stringify(`teacherEvaluationPolicy=${JSON.stringify(policy)}`).slice(1, -1));

      // Rubric request: the strictness and both check rules.
      const rubric = JSON.stringify(semanticRubric.buildRequest({ sourceHash: 'h', transcript: 'I goes to school.', corrections: [], policy, assignment: { title: 'Essay' } }));
      expect(rubric).toContain(`\\"strictness\\":\\"${strictness}\\"`);
      expect(rubric.includes('do not deduct specifically for spelling')).toBe(!grammarSpelling);
      expect(rubric.includes('Content and Organization review is disabled')).toBe(!coherenceLogic);

      // Scoring: a check that is off never lowers its categories; strictness scales the deductions.
      const corrections = Array.from({ length: 6 }, (_, i) => ({ id: `c${i}`, category: i % 2 ? 'GRAMMAR' : 'MECHANICS', symbol: i % 2 ? 'VF' : 'SP' }));
      const grammar = scoreGrammar({ corrections, wordCount: 120, strictness, enabled: policy.checks.grammarSpelling });
      const mechanics = scoreMechanics({ corrections, wordCount: 120, strictness, enabled: policy.checks.grammarSpelling });
      if (!grammarSpelling) {
        expect(grammar.score).toBe(grammar.maxScore);
        expect(mechanics.score).toBe(mechanics.maxScore);
      } else {
        expect(grammar.score).toBeLessThan(grammar.maxScore);
      }
    });

  test('strictness changes the scores for the same evidence: friendly >= balanced >= strict, with at least one strict difference', () => {
    const corrections = Array.from({ length: 8 }, (_, i) => ({ id: `g${i}`, category: 'GRAMMAR', symbol: 'VF' }));
    const grammar = Object.fromEntries(['friendly', 'balanced', 'strict'].map(s => [s, scoreGrammar({ corrections, wordCount: 150, strictness: s }).score]));
    const semantic = Object.fromEntries(['friendly', 'balanced', 'strict'].map(s => [s, applySemanticStrictness({ score: 12, maxScore: 20 }, s).score]));
    for (const scores of [grammar, semantic]) {
      expect(scores.friendly).toBeGreaterThanOrEqual(scores.balanced);
      expect(scores.balanced).toBeGreaterThanOrEqual(scores.strict);
    }
    expect(grammar.friendly > grammar.strict || semantic.friendly > semantic.strict).toBe(true);
  });
});
