const mockFindOneAndUpdate = jest.fn();
const mockFindOne = jest.fn();
const mockClassLean = jest.fn().mockResolvedValue({ teacher: 'teacher-1' });
const mockAssess = jest.fn().mockResolvedValue({ sourceHash: 'hash', status: 'completed', provider: 'openrouter', model: 'google/gemini-3.8-flash',
  categories: {
    CONTENT: { score: 18, maxScore: 20, comment: 'Supported ideas.', issueCount: 0, strengthEvidence: [{ quotedText: 'Essay text.', explanation: 'Clear idea.' }], improvementEvidence: [] },
    ORGANIZATION: { score: 18, maxScore: 20, comment: 'Logical structure.', issueCount: 0, strengthEvidence: [{ quotedText: 'Essay text.', explanation: 'Clear structure.' }], improvementEvidence: [] },
    VOCABULARY: { score: 18, maxScore: 20, comment: 'Precise vocabulary.', issueCount: 0, strengthEvidence: [{ quotedText: 'Essay text.', explanation: 'Clear wording.' }], improvementEvidence: [] }
  }, metrics: {} });

jest.mock('../src/models/SubmissionFeedback', () => ({ findOneAndUpdate: mockFindOneAndUpdate, findOne: mockFindOne }));
jest.mock('../src/models/class.model', () => ({ findById: jest.fn(() => ({ select: () => ({ lean: mockClassLean }) })) }));
jest.mock('../src/models/user.model', () => ({ findById: jest.fn(() => ({ select: () => ({ lean: jest.fn().mockResolvedValue(null) }) })) }));
jest.mock('../src/services/semanticRubricAssessment.service', () => ({
  contractVersions:()=>({promptVersion:'semantic-rubric-assessment-v8-neutral-level-boundary-evidence',schemaVersion:'semantic-rubric-assessment-json-v5'}),
  PROMPT_VERSION: 'semantic-rubric-assessment-v8-neutral-level-boundary-evidence',
  SCHEMA_VERSION: 'semantic-rubric-assessment-json-v5',
  assess: mockAssess
}));

const { generate, prepareRubricAssessment, correctionCoverageState } = require('../src/services/canonicalEvaluation.service');

function submission(jobStillCurrent) {
  const updateOne = jest.fn().mockResolvedValueOnce({ modifiedCount: 1 }).mockResolvedValue({ modifiedCount: 1 });
  const exists = jest.fn().mockResolvedValue(jobStillCurrent ? { _id: 'submission-1' } : null);
  return {
    value: { _id: 'submission-1', class: 'class-1', student: 'student-1', correctionStatus: 'completed',
      correctionSourceHash: 'hash', semanticStatus: 'completed',
      semanticMetrics: { coverage: { coverageComplete: true, totalChunks: 1, successfulChunks: 1,
        failedChunks: 0, structuralPassStatus: 'not_required' } },
      evaluationStatus: 'pending', writingCorrections: [],
      ocrPages: [{ text: 'Essay text.' }],
      correctionStatistics: { content: 0, organization: 0, grammar: 0, vocabulary: 0, mechanics: 0, total: 0 },
      constructor: { updateOne, exists } },
    updateOne, exists
  };
}

describe('canonical evaluation write guards', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFindOneAndUpdate.mockResolvedValue({});
    mockFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
  });
  test('an unattempted rejected prepared placeholder falls through to one real rubric preparation', async () => {
    const record = submission(true);
    const policy = require('../src/services/teacherEvaluationPolicy.service');
    const deadlineAt = Date.now() + 120000;
    const result = await generate({ submission: record.value, assignment: { title: 'Essay' }, deadlineAt,
      assessmentPolicy: { policy: policy.normalizeTeacherEvaluationPolicy({}), policyHash: policy.evaluationPolicyHash({}) },
      preparedRubricRequired: true, preparedRubricAssessment: {
        error: Object.assign(Error('not prepared'), { code: 'PREPARED_RUBRIC_MISSING', attemptCount: 0 }) } });
    expect(result.status).toBe('completed'); expect(mockAssess).toHaveBeenCalledTimes(1);
    expect(mockAssess.mock.calls[0][0].deadlineAt).toBe(deadlineAt);
  });
  test('an already attempted rejected rubric does not create a second preparation', async () => {
    const record = submission(true);
    await generate({ submission: record.value, assignment: { title: 'Essay' },
      preparedRubricRequired: true, preparedRubricAttempted: true,
      preparedRubricAssessment: { error: Object.assign(Error('timeout'), { code: 'AI_ATTEMPT_TIMEOUT', attemptCount: 1 }) } });
    expect(mockAssess).not.toHaveBeenCalled();
    expect(mockFindOneAndUpdate.mock.calls.some(([, update]) => update.$set?.detailedFeedback?.status === 'completed')).toBe(false);
  });
  test.each([
    { semanticModel: 'openai/unapproved-correction-model' },
    { semanticPromptVersion: 'old-review-contract' },
    { correctionGenerationConfig: { reviewIdentity: 'different-policy-or-rubric' } }
  ])('does not combine stale correction authority with a new rubric: %j', stale => {
    const record = submission(true);
    Object.assign(record.value, stale);
    return generate({ submission: record.value, assignment: { title: 'Essay' } }).then(result => {
      expect(result).toMatchObject({ status: 'blocked', errorCode: 'CORRECTION_REVIEW_OUT_OF_DATE' });
      expect(mockAssess).not.toHaveBeenCalled();
      expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
    });
  });
  test.each(['anthropic/claude-haiku-5.5','openai/gpt-6-astra','google/gemini-3.8-flash','openai/gpt-5.4-mini','openai/gpt-4.1-mini'])('accepts %s correction provenance without relabeling history or changing rubric authority',async model=>{
    const record=submission(true),assignment={title:'Essay'};
    record.value.semanticModel=model;
    record.value.semanticPromptVersion=require('../src/services/semanticWritingCorrections.service').contractVersions(model).promptVersion;
    record.value.correctionGenerationConfig={model,reviewIdentity:require('../src/services/canonicalCorrectionsPipeline.service').buildCorrectionReviewIdentity({assignment,policy:{},model})};
    const result=await generate({submission:record.value,assignment});
    expect(result.status).toBe('completed');expect(mockAssess).toHaveBeenCalledTimes(1);expect(record.value.semanticModel).toBe(model);
    expect(require('../src/services/aiGateway.service').getAssessmentAIConfig({OPENROUTER_API_KEY:'mock-only'}).chain[0].model).toBe('google/gemini-3.8-flash');
  });
  test('guest evaluation checks the assignment credit router without a guest wallet', async () => {
    require('../src/models/user.model').findById.mockReturnValueOnce({ select: () => ({ lean: async () => ({ role: 'teacher' }) }) });
    const router = require('../src/services/assessmentCreditRouter.service');
    const routed = jest.spyOn(router, 'canRunAssessment').mockResolvedValue({ allowed: false });
    const personal = jest.spyOn(require('../src/services/credit.service'), 'canRunAssessment');
    // The AI grading settings are read from the assignment (not found here: the profile fallback); the fixture id is not an ObjectId.
    const assignmentLookup = jest.spyOn(require('../src/models/assignment.model'), 'findById')
      .mockReturnValueOnce({ select: () => ({ lean: async () => null }) });
    try {
      const record = submission(true);
      delete record.value.student; record.value.submissionMode = 'guest'; record.value.assignment = 'assignment-1';
      const result = await generate({ submission: record.value, assignment: { title: 'Essay' } });
      expect(result).toMatchObject({ status: 'blocked', errorCode: 'INSUFFICIENT_ASSESSMENT_CREDITS' });
      expect(routed).toHaveBeenCalledWith({ teacherUserId: 'teacher-1', submissionId: 'submission-1', assignmentId: 'assignment-1' });
      expect(personal).not.toHaveBeenCalled(); expect(mockAssess).not.toHaveBeenCalled();
      expect(assignmentLookup).toHaveBeenCalledWith('assignment-1');
    } finally { routed.mockRestore(); personal.mockRestore(); assignmentLookup.mockRestore(); }
  });
  test('guest scoring persists through canonical evaluation without a student identifier', async () => {
    const record = submission(true); delete record.value.student; record.value.submissionMode = 'guest';
    const result = await generate({ submission: record.value, assignment: { title: 'Essay' } });
    expect(result.status).toBe('completed');
    expect(mockFindOneAndUpdate.mock.calls.at(-1)[1].$set).toMatchObject({ submissionMode: 'guest', overallScore: expect.any(Number) });
    expect(mockFindOneAndUpdate.mock.calls.at(-1)[1].$set.studentId).toBeUndefined();
  });

  test('a superseded job cannot persist detailed feedback', async () => {
    const record = submission(false);
    const result = await generate({ submission: record.value, assignment: { title: 'Essay' } });
    expect(result.status).toBe('superseded');
    expect(record.exists).toHaveBeenCalledWith(expect.objectContaining({ correctionSourceHash: 'hash', evaluationJobId: expect.any(String) }));
    expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mockFindOneAndUpdate.mock.calls[0][1].$set).not.toHaveProperty('detailedFeedback');
  });

  test('a current job writes feedback only through its reserved job id', async () => {
    const record = submission(true);
    mockAssess.mockResolvedValueOnce({ ...await mockAssess(), provider: 'openrouter', model: 'google/gemini-3.8-flash',
      metrics: { attempts: [{ attempt: 1, provider: 'google', model: 'gemini-3.6-flash', status: 'provider_refusal', code: 'HTTP_402' },
        { attempt: 2, provider: 'openrouter', model: 'google/gemini-3.8-flash', status: 'completed' }] } });
    const result = await generate({ submission: record.value, assignment: { title: 'Essay' } });
    expect(result).toMatchObject({ status: 'completed', provider: 'openrouter', model: 'google/gemini-3.8-flash', errorCode: null });
    expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(2);
    expect(mockFindOneAndUpdate.mock.calls[1][0]).toMatchObject({ submissionId: 'submission-1', evaluationJobId: expect.any(String) });
    expect(mockFindOneAndUpdate.mock.calls[1][1].$set).toMatchObject({ detailedFeedbackSourceHash: 'hash',
      detailedFeedbackVersion: 'canonical-detailed-feedback-2', evaluationProvider: 'openrouter', evaluationModel: 'google/gemini-3.8-flash' });
    expect(mockFindOneAndUpdate.mock.calls[1][1].$set.scoringAudit).toMatchObject({
      version: 'canonical-scoring-audit-v2',
      overallMethod: 'fixed_six_category_sum',
      categories: [
        expect.objectContaining({ category: 'GRAMMAR', finalScore: 0 }),
        expect.objectContaining({ category: 'MECHANICS', finalScore: 0 })
      ]
    });
  });

  test('reuses one prepared rubric provider result during final score and feedback persistence', async () => {
    const record = submission(true);
    const assignment = { title: 'Essay' };
    const categoryPlan = [
      ['CONTENT', 'REL', 5], ['ORGANIZATION', 'COH', 4], ['VOCABULARY', 'WC', 4],
      ['GRAMMAR', 'T', 29], ['MECHANICS', 'SP', 4]
    ];
    record.value.writingCorrections = categoryPlan.flatMap(([category, symbol, count]) =>
      Array.from({ length: count }, (_, index) => ({ id: `${category}-${index}`, source: 'AI', category, symbol,
        quotedText: 'Essay', suggestedText: 'Revision', message: 'Concise correction.', correctionKind: 'localized',
        severity: 'medium', confidence: 0.99, startChar: 0, endChar: 5, page: 1 })));
    const prepared = await prepareRubricAssessment({ submission: record.value, assignment, sourceHash: 'hash' });
    const result = await generate({ submission: record.value, assignment,
      preparedRubricAssessment: prepared, preparedRubricRequired: true });

    expect(result).toMatchObject({ status: 'completed', overallScore: expect.any(Number) });
    expect(mockAssess).toHaveBeenCalledTimes(1);
    expect(mockFindOneAndUpdate.mock.calls.at(-1)[1].$set).toMatchObject({
      overallScore: expect.any(Number), detailedFeedback: expect.any(Object),
      evaluationProvider: 'openrouter', evaluationModel: 'google/gemini-3.8-flash',
      correctionStats: expect.objectContaining({ total: 46, grammar: 29, mechanics: 4 })
    });
  });

  test.each([[true, 9, 1.5], [false, 6, null]])('exact-source %s: spacing penalty cap reaches the Mechanics score and the audit',
    async (exact, mechanicsScore, cap) => {
      {
        const record = submission(true);
        const text = 'Essay text written by hand for this check.';
        if (exact) {
          const sha = value => require('crypto').createHash('sha256').update(value).digest('hex');
          Object.assign(record.value, { sourceFidelityMode: 'gpt_vision_exact', sourceFidelityStatus: 'GPT_SOURCE_ACCEPTED',
            sourceTranscriptExact: text, sourceTranscriptSha256: sha(text), files: ['file-1'],
            ocrPages: [{ fileId: 'file-1', fileOrder: 0, pageIndex: 0, pageNumber: 1, text, sourceFidelityMode: 'gpt_vision_exact',
              sourceFidelityVersion: require('../src/services/gptVisionExact/contract').VERSION, sourceFidelityStatus: 'GPT_SOURCE_ACCEPTED',
              sourceTextExact: text, sourceTextSha256: sha(text) }] });
          expect(require('../src/utils/sourceFidelity').eligible(record.value)).toBe(true);
        } else Object.assign(record.value, { files: ['file-1'], ocrPages: [{ fileId: 'file-1', pageNumber: 1, text }] });
        const mark = (symbol, index) => ({ id: `${symbol}-${index}`, source: 'AI', category: 'MECHANICS', symbol,
          quotedText: 'Essay', suggestedText: `${symbol}-${index}`, message: 'Concise correction.', correctionKind: 'localized',
          severity: 'low', confidence: 0.99, startChar: 0, endChar: 5, page: 1, defaultDeduction: 0.25, repetitionFactor: 1, appliedDeduction: 0.25 });
        record.value.writingCorrections = [...Array.from({ length: 20 }, (_, i) => mark('SPC', i)), ...Array.from({ length: 3 }, (_, i) => mark('CAP', i))];
        const result = await generate({ submission: record.value, assignment: { title: 'Essay' } });
        expect(result.status).toBe('completed');
        const saved = mockFindOneAndUpdate.mock.calls.at(-1)[1].$set;
        expect(saved.rubricScores.MECHANICS.score).toBe(mechanicsScore);
        const audit = saved.scoringAudit.categories.find(item => item.category === 'MECHANICS');
        expect(audit.finalScore).toBe(mechanicsScore);
        expect(audit.spacingPenaltyCap?.cap ?? null).toBe(cap);
        expect(saved.scoringAudit.version).toBe('canonical-scoring-audit-v2');
      }
    });

  test('replaces a stale prepared rubric with exactly one fresh final request', async () => {
    const record = submission(true);
    const assignment = { title: 'Essay' };
    const prepared = await prepareRubricAssessment({ submission: record.value, assignment, sourceHash: 'hash' });
    const result = await generate({ submission: record.value, assignment,
      preparedRubricAssessment: { ...prepared, sourceHash: 'stale-hash' }, preparedRubricRequired: true });

    expect(result).toMatchObject({ status: 'completed' });
    expect(mockAssess).toHaveBeenCalledTimes(2);
  });

  test('a missing prepared rubric gets exactly one final request', async () => {
    const record = submission(true);
    const result = await generate({ submission: record.value, assignment: { title: 'Essay' },
      preparedRubricAssessment: null, preparedRubricRequired: true });

    expect(result).toMatchObject({ status: 'completed' });
    expect(mockAssess).toHaveBeenCalledTimes(1);
  });

  test.each([401, 402, 403])('does not retry terminal prepared-provider HTTP %s errors', async (status) => {
    const record = submission(true);
    const result = await generate({ submission: record.value, assignment: { title: 'Essay' }, preparedRubricRequired: true,
      preparedRubricAssessment: { error: Object.assign(new Error('Provider refused'), { status, code: `HTTP_${status}` }) } });
    expect(result.status).toBe('failed');
    expect(mockAssess).not.toHaveBeenCalled();
  });

  test('a failed fresh fallback is not attempted a second time', async () => {
    const record = submission(true);
    mockAssess.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'AI_ATTEMPT_TIMEOUT' }));
    const result = await generate({ submission: record.value, assignment: { title: 'Essay' }, preparedRubricRequired: true,
      preparedRubricAssessment: { error: Object.assign(new Error('timeout'), { code: 'AI_ATTEMPT_TIMEOUT' }) } });
    expect(result.status).toBe('failed');
    expect(mockAssess).toHaveBeenCalledTimes(1);
    expect(record.value.correctionStatus).toBe('completed');
  });

  test('semantic correction failure still produces transcript-grounded rubric scores without false zero-correction success', async () => {
    const record = submission(true);
    record.value.correctionStatus = 'partial';
    record.value.semanticStatus = 'failed';
    record.value.semanticMetrics.coverage = { coverageComplete: false, totalChunks: 3,
      successfulChunks: 2, failedChunks: 1, structuralPassStatus: 'completed' };
    record.value.semanticErrorCode = 'AI_ATTEMPT_TIMEOUT';
    mockAssess.mockResolvedValueOnce({ ...await mockAssess(), categories: {
      ...(await mockAssess()).categories,
      GRAMMAR: { score: 12, maxScore: 20, comment: 'Transcript evidence shows recurring grammar weaknesses.',
        issueCount: 0, strengthEvidence: [], improvementEvidence: [{ quotedText: 'Essay text.', explanation: 'Grammar weakness.', suggestion: 'Revise grammar.' }] },
      MECHANICS: { score: 14, maxScore: 20, comment: 'Transcript evidence shows mechanics weaknesses.',
        issueCount: 0, strengthEvidence: [], improvementEvidence: [{ quotedText: 'Essay text.', explanation: 'Mechanics weakness.', suggestion: 'Revise mechanics.' }] }
    } });

    const result = await generate({ submission: record.value, assignment: { title: 'Essay' }, allowDegradedCorrections: true });
    const persisted = mockFindOneAndUpdate.mock.calls[1][1].$set;

    expect(result.status).toBe('completed');
    expect(mockAssess).toHaveBeenCalledWith(expect.objectContaining({ includeLanguageCategories: true }));
    expect(persisted.rubricScores.GRAMMAR).toMatchObject({ score: 15, maxScore: 25 });
    expect(persisted.rubricScores.MECHANICS).toMatchObject({ score: 7, maxScore: 10 });
    expect(persisted.scoringAudit).toMatchObject({ correctionsAvailable: false,
      correctionCoverageComplete: false, correctionCountsAuthoritativeForScoring: false,
      languageScoringMode: 'transcript_semantic_fallback',
      scoringSourceByCategory: { GRAMMAR: 'prepared_rubric', MECHANICS: 'prepared_rubric' } });
    expect(record.value.writingCorrections).toEqual([]);
  });

  test('complete Run 1 counts are authoritative while partial Run 2 counts use prepared rubric fallback', async () => {
    const assignment = { title: 'Essay' };
    const rubricAssessment = {
      sourceHash: 'hash', status: 'completed', provider: 'test', model: 'google/gemini-3.8-flash', metrics: {},
      categories: {
        CONTENT: { score: 16, maxScore: 20, comment: 'Prepared content.', strengthEvidence: [], improvementEvidence: [] },
        ORGANIZATION: { score: 15, maxScore: 20, comment: 'Prepared organization.', strengthEvidence: [], improvementEvidence: [] },
        VOCABULARY: { score: 14, maxScore: 20, comment: 'Prepared vocabulary.', strengthEvidence: [], improvementEvidence: [] },
        GRAMMAR: { score: 9, maxScore: 20, comment: 'Prepared grammar.', strengthEvidence: [], improvementEvidence: [] },
        MECHANICS: { score: 10, maxScore: 20, comment: 'Prepared mechanics.', strengthEvidence: [], improvementEvidence: [] }
      }
    };
    const preparedRubric = {
      semantic: rubricAssessment, sourceHash: 'hash',
      policyHash: require('../src/services/teacherEvaluationPolicy.service').evaluationPolicyHash(null),
      rubricHash: require('../src/services/canonicalEvaluation.service').hashRubric(assignment),
      customRubricStatus: 'absent',
      promptVersion: 'semantic-rubric-assessment-v8-neutral-level-boundary-evidence',
      schemaVersion: 'semantic-rubric-assessment-json-v5'
    };
    const corrections = (grammarCount, mechanicsCount) => [
      ...Array.from({ length: grammarCount }, (_, index) => ({ id: `G-${index}`, source: 'AI', category: 'GRAMMAR',
        symbol: 'T', quotedText: 'Essay', suggestedText: 'Revision', message: 'Grammar correction.',
        correctionKind: 'localized', severity: 'medium', confidence: 0.99, startChar: 0, endChar: 5, page: 1 })),
      ...Array.from({ length: mechanicsCount }, (_, index) => ({ id: `M-${index}`, source: 'AI', category: 'MECHANICS',
        symbol: 'SP', quotedText: 'Essay', suggestedText: 'Revision', message: 'Mechanics correction.',
        correctionKind: 'localized', severity: 'medium', confidence: 0.99, startChar: 0, endChar: 5, page: 1 }))
    ];

    const run1 = submission(true);
    run1.value.ocrPages = [{ text: 'The same canonical transcript for both assessment runs.' }];
    run1.value.writingCorrections = corrections(39, 6);
    await generate({ submission: run1.value, assignment,
      preparedRubricAssessment: preparedRubric, preparedRubricRequired: true });
    const run1Persisted = mockFindOneAndUpdate.mock.calls.at(-1)[1].$set;

    expect(run1Persisted.correctionStats).toMatchObject({ grammar: 39, mechanics: 6 });
    expect(run1Persisted.scoringAudit).toMatchObject({ correctionCoverageComplete: true,
      correctionCountsAuthoritativeForScoring: true,
      scoringSourceByCategory: { GRAMMAR: 'canonical_corrections', MECHANICS: 'canonical_corrections' } });

    const run2 = submission(true);
    run2.value.ocrPages = [{ text: 'The same canonical transcript for both assessment runs.' }];
    run2.value.correctionStatus = 'partial';
    run2.value.semanticStatus = 'partial';
    run2.value.semanticMetrics.coverage = { coverageComplete: false, totalChunks: 3,
      successfulChunks: 2, failedChunks: 1, structuralPassStatus: 'completed' };
    run2.value.writingCorrections = corrections(15, 2);
    await generate({ submission: run2.value, assignment, allowDegradedCorrections: true,
      preparedRubricAssessment: preparedRubric, preparedRubricRequired: true });
    const run2Persisted = mockFindOneAndUpdate.mock.calls.at(-1)[1].$set;

    expect(run2Persisted.correctionStats).toMatchObject({ grammar: 15, mechanics: 2 });
    expect(run2Persisted.rubricScores).toMatchObject({
      CONTENT: { score: 16 }, ORGANIZATION: { score: 15 }, VOCABULARY: { score: 14 },
      GRAMMAR: { score: 11.3, maxScore: 25 }, MECHANICS: { score: 5, maxScore: 10 }
    });
    expect(run2Persisted.scoringAudit).toMatchObject({ correctionCoverageComplete: false,
      correctionCountsAuthoritativeForScoring: false,
      scoringSourceByCategory: { CONTENT: 'prepared_rubric', ORGANIZATION: 'prepared_rubric',
        VOCABULARY: 'prepared_rubric', GRAMMAR: 'prepared_rubric', MECHANICS: 'prepared_rubric' },
      categories: [
        expect.objectContaining({ category: 'GRAMMAR', finalScore: 11.3,
          correctionCountsAuthoritativeForScoring: false }),
        expect.objectContaining({ category: 'MECHANICS', finalScore: 5,
          correctionCountsAuthoritativeForScoring: false })
      ] });
    expect(correctionCoverageState(run2.value)).toMatchObject({ correctionCoverageComplete: false,
      correctionCountsAuthoritativeForScoring: false });
  });

  test('custom-rubric scoring audit reproduces the deterministic selected-level overall score', async () => {
    const record = submission(true);
    const levels = [
      { title: 'Excellent', score: 100, description: 'Excellent work.' },
      { title: 'Good', score: 80, description: 'Good work.' },
      { title: 'Satisfactory', score: 60, description: 'Satisfactory work.' },
      { title: 'Needs Improvement', score: 40, description: 'Needs improvement.' }
    ];
    const assignment = { title: 'Custom rubric', rubrics: { totalPoints: 100, criteria: [
      { name: 'Content', weight: 30, levels },
      { name: 'Organization', weight: 20, levels },
      { name: 'Language', weight: 15, levels },
      { name: 'Analysis', weight: 20, levels },
      { name: 'Mechanics', weight: 15, levels }
    ] } };
    const baseSemantic = await mockAssess();
    mockAssess.mockResolvedValueOnce({
      ...baseSemantic,
      customCriteria: [
        { criterionId: 'criterion-1', percentage: 60, levelTitle: 'Satisfactory', evidence: [] },
        { criterionId: 'criterion-2', percentage: 60, levelTitle: 'Satisfactory', evidence: [] },
        { criterionId: 'criterion-3', percentage: 40, levelTitle: 'Needs Improvement', evidence: [] },
        { criterionId: 'criterion-4', percentage: 60, levelTitle: 'Satisfactory', evidence: [] },
        { criterionId: 'criterion-5', percentage: 80, levelTitle: 'Good', evidence: [] }
      ]
    });

    const result = await generate({ submission: record.value, assignment });
    const persisted = mockFindOneAndUpdate.mock.calls[1][1].$set;

    expect(result.overallScore).toBe(60);
    expect(persisted.customRubricScores.criteria.map((criterion) => criterion.weightedPoints))
      .toEqual([18, 12, 6, 12, 12]);
    expect(persisted.scoringAudit).toMatchObject({
      overallMethod: 'custom_rubric_weighted_total',
      customRubric: { overallScore: 60 }
    });
    expect(persisted.scoringAudit.customRubric.criteria
      .reduce((sum, criterion) => sum + criterion.weightedPoints, 0)).toBe(persisted.overallScore);
  });

  test('a custom-rubric-only reevaluation preserves the canonical built-in skill snapshot', async () => {
    const record = submission(true);
    const assignment = { title: 'Essay', instructions: 'Write a supported response.', rubrics: {
      totalPoints: 100, criteria: [{ name: 'Teacher criterion', weight: 100, levels: [
        { title: 'Strong', score: 100, description: 'Strong response.' },
        { title: 'Developing', score: 60, description: 'Developing response.' }
      ] }]
    } };
    const canonical = require('../src/services/canonicalEvaluation.service');
    const { ASSESSMENT_VERSION, EVALUATION_VERSION } = require('../src/services/rubricLanguageScoring.service');
    const { evaluationPolicyHash } = require('../src/services/teacherEvaluationPolicy.service');
    const priorScores = {
      CONTENT: { score: 13.5, maxScore: 20, comment: 'Prior content.' },
      ORGANIZATION: { score: 15, maxScore: 20, comment: 'Prior organization.' },
      VOCABULARY: { score: 13.5, maxScore: 20, comment: 'Prior vocabulary.' },
      GRAMMAR: { score: 24.5, maxScore: 25, comment: 'Prior grammar.' },
      MECHANICS: { score: 9.5, maxScore: 10, comment: 'Prior mechanics.' },
      PRESENTATION: { score: 5, maxScore: 5, comment: 'Prior presentation.' }
    };
    const priorFeedback = {
      evaluationSourceHash: 'hash', evaluationPolicyHash: evaluationPolicyHash(null),
      evaluationRubricSourceHash: 'previous-rubric',
      analysisInputHash: canonical.analysisInputHash({ sourceHash: 'hash', rubricHash: 'previous-rubric',
        policyHash: evaluationPolicyHash(null), contextHash: canonical.hashBuiltInContext(assignment) }),
      evaluationBuiltInContextHash: canonical.hashBuiltInContext(assignment),
      assessmentVersion: ASSESSMENT_VERSION, evaluationVersion: EVALUATION_VERSION,
      overriddenByTeacher: false, rubricScores: priorScores
    };
    record.value.evaluationStatus = 'completed';
    record.value.evaluationSourceHash = 'hash';
    mockFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(priorFeedback) });
    const changedSemantic = await mockAssess();
    mockAssess.mockResolvedValueOnce({ ...changedSemantic, categories: {
      ...changedSemantic.categories,
      CONTENT: { ...changedSemantic.categories.CONTENT, score: 17 },
      ORGANIZATION: { ...changedSemantic.categories.ORGANIZATION, score: 17 },
      VOCABULARY: { ...changedSemantic.categories.VOCABULARY, score: 15 }
    }, customCriteria: [{ criterionId: 'criterion-1', percentage: 60,
      levelTitle: 'Developing', comment: 'Developing against the teacher criterion.', evidence: [] }] });

    await generate({ submission: record.value, assignment });
    const persisted = mockFindOneAndUpdate.mock.calls.at(-1)[1].$set;
    expect(Object.fromEntries(Object.entries(persisted.rubricScores)
      .map(([key, value]) => [key, value.score]))).toEqual({
      CONTENT: 13.5, ORGANIZATION: 15, VOCABULARY: 13.5,
      GRAMMAR: 24.5, MECHANICS: 9.5, PRESENTATION: 5
    });
    expect(persisted.overallScore).toBe(60);
    expect(persisted.scoringAudit).toMatchObject({ builtInScoresReused: true,
      builtInContextHash: canonical.hashBuiltInContext(assignment) });
  });

  test('a changed source performs a fresh custom-rubric evaluation with new evidence and identity', async () => {
    const record = submission(true);
    record.value.correctionSourceHash = 'source-B';
    record.value.evaluationSourceHash = 'source-A';
    record.value.evaluationStatus = 'completed';
    const assignment = { title: 'Essay', rubrics: { totalPoints: 100, criteria: [{
      id: 'quality-stable', name: 'Quality', weight: 100, levels: [
        { title: 'Excellent', score: 100, description: 'Excellent supported response.' },
        { title: 'Good', score: 80, description: 'Good supported response.' }
      ]
    }] } };
    const previous = {
      evaluationSourceHash: 'source-A', evaluationJobId: 'old-job', analysisInputHash: 'old-analysis-hash',
      evaluationStatus: 'completed', overriddenByTeacher: false,
      customRubricScores: { overallScore: 80, criteria: [{ criterionId: 'quality-stable',
        selectedLevel: 'Good', evidence: [{ evidenceId: 'old-evidence' }] }] }
    };
    mockFindOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(previous) });
    const freshSemantic = { ...await mockAssess(), sourceHash: 'source-B', customCriteria: [{
      criterionId: 'quality-stable', percentage: 100, levelTitle: 'Excellent',
      comment: 'Fresh source evidence crosses the configured boundary.',
      evidence: [{ evidenceId: 'new-evidence', quotedText: 'Essay text.' }]
    }] };
    mockAssess.mockClear();
    mockAssess.mockResolvedValueOnce(freshSemantic);

    const result = await generate({ submission: record.value, assignment });
    const persisted = mockFindOneAndUpdate.mock.calls.at(-1)[1].$set;

    expect(mockAssess).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'completed', sourceHash: 'source-B',
      assessmentRunId: expect.any(String) });
    expect(result.assessmentRunId).not.toBe('old-job');
    expect(persisted).toMatchObject({ evaluationSourceHash: 'source-B',
      customRubricScores: { overallScore: 100, criteria: [expect.objectContaining({
        criterionId: 'quality-stable', selectedLevel: 'Excellent',
        evidence: [{ evidenceId: 'new-evidence', quotedText: 'Essay text.' }]
      })] }, scoringAudit: { builtInScoresReused: false } });
    expect(persisted.analysisInputHash).not.toBe(previous.analysisInputHash);
  });

  test('old evaluation versions are recomputed even when correction hash is unchanged', async () => {
    const record = submission(true);
    record.value.evaluationStatus = 'completed';
    record.value.evaluationSourceHash = 'hash';
    record.value.evaluationRubricSourceHash = require('../src/services/canonicalEvaluation.service').hashRubric({ title: 'Essay' });
    record.value.evaluationVersion = 'canonical-evaluation-1';
    await generate({ submission: record.value, assignment: { title: 'Essay' } });
    expect(mockAssess).toHaveBeenCalled();
    expect(record.updateOne).toHaveBeenCalledWith(expect.objectContaining({ evaluationStatus: { $ne: 'processing' } }), expect.any(Object));
  });

  test('evaluation failure preserves any previously completed score and feedback fields', async () => {
    mockAssess.mockRejectedValueOnce(Object.assign(new Error('bad semantic result'), {
      code: 'HTTP_402', status: 402, attempts: [{ attempt: 1, provider: 'google', model: 'gemini-3.6-flash',
        status: 'provider_refusal', code: 'HTTP_402' }]
    }));
    const record = submission(true);
    const result = await generate({ submission: record.value, assignment: { title: 'Essay' } });
    expect(result).toMatchObject({ status: 'failed', provider: 'google', model: 'gemini-3.6-flash',
      overallScore: null, errorCode: 'HTTP_402' });
    expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(2);
    expect(mockFindOneAndUpdate.mock.calls[1][1].$unset).toBeUndefined();
    expect(record.updateOne).toHaveBeenLastCalledWith(expect.objectContaining({ evaluationJobId: expect.any(String) }),
      expect.objectContaining({ $set: expect.objectContaining({ evaluationStatus: 'failed' }) }));
  });
});
