const { buildCanonicalResultState, buildPreviousEvaluation, safeErrorCode } = require('../src/services/canonicalResultState.service');
const { CANONICAL_TRANSCRIPT_LAYOUT_VERSION } = require('../src/utils/ocrTranscriptNormalizer');
const { ASSESSMENT_VERSION, EVALUATION_VERSION } = require('../src/services/rubricLanguageScoring.service');

const currentEvaluation = (overrides = {}) => ({
  evaluationSourceHash: 'hash',
  detailedFeedbackSourceHash: 'hash',
  overallScore: 52,
  grade: 'C',
  assessmentVersion: ASSESSMENT_VERSION,
  evaluationVersion: EVALUATION_VERSION,
  detailedFeedback: {
    status: 'completed',
    sourceHash: 'hash',
    version: 'canonical-detailed-feedback-1',
    areasForImprovement: [],
    strengths: [],
    actionSteps: []
  },
  ...overrides
});

const completedSubmission = (overrides = {}) => ({
  ocrStatus: 'completed',
  correctionStatus: 'completed',
  semanticStatus: 'completed',
  correctionSourceHash: 'hash',
  correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
  evaluationStatus: 'completed',
  evaluationVersion: EVALUATION_VERSION,
  writingCorrections: [],
  ...overrides
});

describe('canonical result state contract', () => {
  describe('a provisional score while the same assessment run is still finishing', () => {
    const provisionalFeedback = () => currentEvaluation({ evaluationSource: 'provisional', evaluationStatus: 'partial', overallScore: 65.8, grade: 'D',
      detailedFeedbackSourceHash: null, detailedFeedback: {} });
    const running = (overrides = {}) => completedSubmission({ evaluationStatus: 'partial', evaluationJobId: 'job-1', assessmentStatus: 'processing', ...overrides });
    test('keeps polling, shows the provisional score, and waits for detailed feedback: never terminal, never out of date', () => {
      const state = buildCanonicalResultState({ submission: running(), feedback: provisionalFeedback() });
      expect(state).toMatchObject({ terminal: false, processingActive: true, automaticPollingAllowed: true, detailedFeedbackStatus: 'processing',
        evaluationFreshness: 'processing', evaluationStaleReason: null, score: 65.8, evaluationSource: 'provisional' });
      expect(state.manualRetryAllowed).toBe(false);
    });
    test('the same while the run is only started', () => {
      expect(buildCanonicalResultState({ submission: running({ assessmentStatus: 'started' }), feedback: provisionalFeedback() }).terminal).toBe(false);
    });
    test('the run is over: the provisional result is final and terminal, as before', () => {
      for (const assessmentStatus of ['complete', 'failed']) {
        const state = buildCanonicalResultState({ submission: running({ assessmentStatus }), feedback: provisionalFeedback() });
        expect(state.terminal).toBe(true);
        expect(state.processingActive).toBe(false);
      }
    });
    test('no run id, or an AI partial result: unchanged, terminal', () => {
      expect(buildCanonicalResultState({ submission: running({ evaluationJobId: null }), feedback: provisionalFeedback() }).terminal).toBe(true);
      expect(buildCanonicalResultState({ submission: running(), feedback: { ...provisionalFeedback(), evaluationSource: 'ai' } }).terminal).toBe(true);
    });
    test('a teacher override is never treated as running', () => {
      expect(buildCanonicalResultState({ submission: running(), feedback: { ...provisionalFeedback(), overriddenByTeacher: true } }).processingActive).toBe(false);
    });
  });

  test('an explicit incomplete review overrides a misleading completed flag',()=>{
    const state=buildCanonicalResultState({submission:completedSubmission({semanticMetrics:{coverage:{coverageComplete:false}},correctionStatistics:{grammar:0,total:0}})});
    expect(state.semanticStatus).toBe('failed');expect(state.correctionsAvailable).toBe(false);
    expect(state.statistics).toBeNull();expect(state.categoryAvailability.grammar).toBe('failed');
  });
  test('degraded corrections do not block a current completed score', () => {
    const submission = completedSubmission({ correctionStatus: 'partial', semanticStatus: 'failed',
      semanticErrorCode: 'AI_ATTEMPT_TIMEOUT' });
    const feedback = currentEvaluation({ overallScore: 72, grade: 'B' });
    const state = buildCanonicalResultState({ submission, feedback });
    expect(state).toMatchObject({ semanticStatus: 'failed', semanticSucceeded: false, correctionsAvailable: false,
      correctionStatus: 'partial', evaluationStatus: 'completed', score: 72, processingActive: false,
      terminal: true, evaluationBlockedReason: null });
    expect(state.statistics).toBeNull();
    expect(state.categoryAvailability.grammar).toBe('failed');
    const input={areasForImprovement:[{category:'GRAMMAR',evidenceKind:'holistic',issueCount:0,examples:[],dominantSymbols:[]}]};
    const exposed=require('../src/services/canonicalResultState.service').detailedFeedbackForResult(input,state);
    expect(exposed.areasForImprovement[0].issueCount).toBeNull();expect(input.areasForImprovement[0].issueCount).toBe(0);
  });
  test('preserves configured-chain exhaustion instead of labeling it missing configuration', () => {
    expect(safeErrorCode({ code: 'AI_CHAIN_EXHAUSTED', attempts: [{ code: 'AI_ATTEMPT_TIMEOUT' }] }))
      .toBe('AI_CHAIN_EXHAUSTED');
  });

  test('AI-only corrections are canonical when completed', () => {
    const state = buildCanonicalResultState({ submission: { correctionStatus: 'completed', semanticStatus: 'completed',
      correctionSourceHash: 'hash', correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
      writingCorrections: [
      { source: 'AI', category: 'GRAMMAR' }, { source: 'AI', category: 'MECHANICS' }
    ], correctionStatistics: { content: 0, grammar: 1, organization: 0, vocabulary: 0, mechanics: 1, total: 2 } } });
    expect(state.statisticsCompleteness).toBe('canonical');
    expect(state.categoryAvailability).toEqual({ grammar: 'available', mechanics: 'available', content: 'available', organization: 'available', vocabulary: 'available' });
    expect(state.sourceCounts).toEqual({ languageTool: 0, semanticAi: 2 });
  });

  test('AI-only failure results in failed state', () => {
    const state = buildCanonicalResultState({ submission: { correctionStatus: 'failed', correctionError: 'AI_PROVIDER_NOT_CONFIGURED',
      semanticStatus: 'failed', writingCorrections: [] } });
    expect(state.statisticsStatus).toBe('failed');
    expect(state.categoryAvailability.content).toBe('failed');
    expect(state.categoryAvailability.grammar).toBe('failed');
    expect(state.retryable).toBe(false);
    expect(state).toMatchObject({ correctionStage: 'ai_only_failed', processingActive: false,
      automaticPollingAllowed: false, manualRetryAllowed: false, terminal: true,
      evaluationStatus: 'blocked', detailedFeedbackStatus: 'blocked',
      evaluationBlockedReason: 'corrections_incomplete', detailedFeedbackBlockedReason: 'evaluation_unavailable' });
    expect(state.score).toBeNull();
    expect(state.grade).toBeNull();
  });

  test('active semantic processing is the only reason to continue automatic observation', () => {
    const state = buildCanonicalResultState({ submission: { ocrStatus: 'completed', correctionStatus: 'processing', correctionJobId: 'job',
      semanticStatus: 'retry_wait', semanticAttempt: 1, semanticMaxAttempts: 3, writingCorrections: [] } });
    expect(state).toMatchObject({ processingActive: true, automaticPollingAllowed: true, terminal: false,
      semanticStatus: 'retry_wait', semanticAttempt: 1, semanticMaxAttempts: 3 });
  });

  test('corrections completed plus evaluation pending remains a non-terminal polling state', () => {
    const state = buildCanonicalResultState({ submission: completedSubmission({ evaluationStatus: 'pending' }) });
    expect(state).toMatchObject({ evaluationStatus: 'pending', detailedFeedbackStatus: 'processing',
      processingActive: true, automaticPollingAllowed: true, terminal: false });
  });

  test('active evaluation never exposes matching persisted score or detailed feedback', () => {
    const state = buildCanonicalResultState({ submission: { correctionStatus: 'completed', correctionSourceHash: 'hash',
      correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION, evaluationStatus: 'processing', evaluationJobId: 'job' },
    feedback: { evaluationSourceHash: 'hash', detailedFeedbackSourceHash: 'hash', overallScore: 88, grade: 'B',
      detailedFeedback: { status: 'completed', sourceHash: 'hash', version: 'canonical-detailed-feedback-1',
        areasForImprovement: [], strengths: [], actionSteps: [] } } });
    expect(state).toMatchObject({ score: null, grade: null, evaluationStatus: 'processing',
      evaluationCurrent: false, detailedFeedbackStatus: 'processing', detailedFeedbackCurrent: false,
      processingActive: true, automaticPollingAllowed: true, terminal: false });
  });

  test('completed matching lifecycle exposes score and valid structured detailed feedback together', () => {
    const detailedFeedback = { status: 'completed', sourceHash: 'hash', version: 'canonical-detailed-feedback-1',
      areasForImprovement: [{ id: 'area', category: 'GRAMMAR', title: 'Grammar', issueCount: 1, score: 20,
        maxScore: 25, explanation: 'One issue.', dominantSymbols: [], examples: [] }],
      strengths: [], actionSteps: [] };
    const state = buildCanonicalResultState({ submission: completedSubmission(),
    feedback: currentEvaluation({ overallScore: 88, grade: 'B', detailedFeedback }) });
    expect(state).toMatchObject({ score: 88, evaluationStatus: 'completed', evaluationCurrent: true,
      detailedFeedbackStatus: 'completed', detailedFeedbackCurrent: true });
  });

  test('returns the unchanged numeric score and grade without presentation-review status fields', () => {
    const state = buildCanonicalResultState({ submission: completedSubmission(),
      feedback: currentEvaluation({ overallScore: 51, grade: 'F', overriddenByTeacher: false }) });
    expect(state).toMatchObject({ score: 51, grade: 'F' });
    expect(state).not.toHaveProperty('scoreStatus');
    expect(state).not.toHaveProperty('scoreStatusReason');
    expect(state).not.toHaveProperty('presentationReviewStatus');
    expect(state).not.toHaveProperty('scoreSummary');
  });

  test('completed canonical analysis permits genuine zero semantic counts', () => {
    const state = buildCanonicalResultState({ submission: { correctionStatus: 'completed', writingCorrections: [],
      correctionStatistics: { content: 0, grammar: 0, organization: 0, vocabulary: 0, mechanics: 0, total: 0 } } });
    expect(state.statisticsCompleteness).toBe('canonical');
    expect(state.categoryAvailability.content).toBe('available');
    expect(state.statistics.content).toBe(0);
  });

  test('partial structural coverage never exposes content or organization zero as authoritative', () => {
    const state = buildCanonicalResultState({ submission: {
      correctionStatus: 'partial', semanticStatus: 'partial', correctionSourceHash: 'hash',
      correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
      correctionStatistics: { content: 0, organization: 0, vocabulary: 2, grammar: 3, mechanics: 1, total: 6 },
      semanticMetrics: { coverage: { coverageComplete: false, totalChunks: 3, successfulChunks: 3,
        failedChunks: 0, structuralPassStatus: 'failed', categoryCoverageComplete: {
          CONTENT: false, ORGANIZATION: false, VOCABULARY: true, GRAMMAR: true, MECHANICS: true
        } } }
    } });
    expect(state).toMatchObject({ statisticsCompleteness: 'partial', coverageComplete: false,
      categoryAvailability: { content: 'failed', organization: 'failed', vocabulary: 'available',
        grammar: 'available', mechanics: 'available' } });
  });

  test('AI-only corrections provide all categories when completed', () => {
    const state = buildCanonicalResultState({ submission: { correctionStatus: 'completed', semanticStatus: 'completed',
      correctionSourceHash: 'hash', correctionVersion: 'v',
      correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
      writingCorrections: [{ source: 'AI', category: 'CONTENT' }],
      correctionStatistics: { content: 1, grammar: 0, organization: 0, vocabulary: 0, mechanics: 0, total: 1 } } });
    expect(state.statisticsCompleteness).toBe('canonical');
    expect(state.categoryAvailability).toMatchObject({ grammar: 'available', mechanics: 'available', content: 'available' });
    expect(state.statistics.grammar).toBe(0);
    expect(state.score).toBeNull();
  });

  test('AI-only corrections are canonical when both AI and LanguageTool sources exist (legacy compatibility)', () => {
    const state = buildCanonicalResultState({ submission: { correctionStatus: 'completed', semanticStatus: 'completed',
      correctionSourceHash: 'hash', correctionVersion: 'v',
      correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
      writingCorrections: [{ source: 'AI', category: 'GRAMMAR' }, { source: 'AI', category: 'CONTENT' }],
      correctionStatistics: { content: 1, grammar: 1, organization: 0, vocabulary: 0, mechanics: 0, total: 2 } } });
    expect(state.statisticsCompleteness).toBe('canonical');
    expect(state.statisticsStatus).toBe('complete');
    expect(state.categoryAvailability).toEqual({ grammar: 'available', mechanics: 'available',
      content: 'available', organization: 'available', vocabulary: 'available' });
    expect(state.score).toBeNull();
  });

  test('missing and stale evaluation are null while a legitimate completed zero remains zero', () => {
    const base = { correctionStatus: 'completed', correctionSourceHash: 'new',
      correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION, writingCorrections: [] };
    expect(buildCanonicalResultState({ submission: base }).score).toBeNull();
    expect(buildCanonicalResultState({ submission: { ...base, evaluationStatus: 'completed' }, feedback: {
      evaluationSourceHash: 'old', overallScore: 99, grade: 'A' } }).score).toBeNull();
    const current = buildCanonicalResultState({ submission: { ...base, semanticStatus: 'completed',
      evaluationStatus: 'completed', evaluationVersion: EVALUATION_VERSION }, feedback: {
      evaluationSourceHash: 'new', assessmentVersion: ASSESSMENT_VERSION,
      evaluationVersion: EVALUATION_VERSION, overallScore: 0, grade: 'F' } });
    expect(current.score).toBe(0);
    expect(current.grade).toBe('F');
  });

  test('stale detailed feedback is suppressed and errors are classified safely', () => {
    const state = buildCanonicalResultState({ submission: { correctionStatus: 'completed', semanticStatus: 'completed',
      correctionSourceHash: 'new', correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
      evaluationStatus: 'completed', evaluationVersion: EVALUATION_VERSION },
      feedback: { evaluationSourceHash: 'new', detailedFeedbackSourceHash: 'old', detailedFeedback: { strengths: ['legacy'] } } });
    expect(state.detailedFeedbackCurrent).toBe(false);
    expect(state.detailedFeedbackStatus).toBe('stale');
    expect(safeErrorCode('request timed out with private provider details')).toBe('AI_PROVIDER_TIMEOUT');
    for (const code of ['SEMANTIC_RESPONSE_INVALID', 'SEMANTIC_SOURCE_MISMATCH', 'SEMANTIC_SCHEMA_INVALID',
      'SEMANTIC_EVIDENCE_UNGROUNDED', 'GOOGLE_RESPONSE_EMPTY', 'GOOGLE_RESPONSE_BLOCKED', 'GOOGLE_OUTPUT_TRUNCATED', 'HTTP_429'])
      expect(safeErrorCode({ code })).toBe(code);
  });

  test('current hashes with malformed generic feedback fail explicitly and permit authorized repair', () => {
    const state = buildCanonicalResultState({ submission: { correctionStatus: 'completed', semanticStatus: 'completed',
      correctionSourceHash: 'new', correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
      evaluationStatus: 'completed', evaluationVersion: EVALUATION_VERSION },
      feedback: { evaluationSourceHash: 'new', detailedFeedbackSourceHash: 'new',
        assessmentVersion: ASSESSMENT_VERSION, evaluationVersion: EVALUATION_VERSION, detailedFeedback: {
        status: 'completed', sourceHash: 'new', strengths: ['generic'], areasForImprovement: ['generic'], actionSteps: ['generic']
      } } });
    expect(state).toMatchObject({ evaluationCurrent: true, detailedFeedbackCurrent: false,
      detailedFeedbackStatus: 'failed', manualRetryAllowed: true, processingActive: false, terminal: true });
  });

  test('a valid teacher override retains priority over canonical source hashes', () => {
    const state = buildCanonicalResultState({ submission: { correctionStatus: 'completed', semanticStatus: 'completed',
      correctionSourceHash: 'new', correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
      evaluationStatus: 'completed', evaluationVersion: EVALUATION_VERSION },
      feedback: { overriddenByTeacher: true, evaluationSourceHash: 'old', detailedFeedbackSourceHash: 'old',
        detailedFeedback: { strengths: ['Teacher-authored strength'], areasForImprovement: [], actionSteps: [] }, overallScore: 90, grade: 'A' } });
    expect(state).toMatchObject({ evaluationCurrent: true, detailedFeedbackCurrent: true,
      evaluationStatus: 'completed', detailedFeedbackStatus: 'completed', score: 90, grade: 'A' });
  });

  test('old-layout corrections and evaluations are stale and suppressed', () => {
    const state = buildCanonicalResultState({ submission: { correctionStatus: 'completed', correctionSourceHash: 'old-layout',
      writingCorrections: [{ source: 'LANGUAGETOOL' }], correctionStatistics: { grammar: 1 }, evaluationStatus: 'completed' },
    feedback: { evaluationSourceHash: 'old-layout', overallScore: 100, grade: 'A' } });
    expect(state).toMatchObject({ correctionStatus: 'stale', correctionCurrent: false, evaluationStatus: 'blocked',
      detailedFeedbackStatus: 'blocked', processingActive: false, automaticPollingAllowed: false, manualRetryAllowed: true });
    expect(state.statistics).toBeNull();
    expect(state.categoryAvailability.grammar).toBe('failed');
    expect(state.score).toBeNull();
    expect(state.sourceCounts).toEqual({ languageTool: 0, semanticAi: 0 });
  });

  test.each([
    ['OCR', { ocrStatus: 'processing', correctionStatus: 'pending' }],
    ['semantic', { ocrStatus: 'completed', correctionStatus: 'processing', semanticStatus: 'processing' }],
    ['semantic retry', { ocrStatus: 'completed', correctionStatus: 'processing', semanticStatus: 'retry_wait' }]
  ])('%s processing keeps automatic polling active', (_stage, submission) => {
    expect(buildCanonicalResultState({ submission })).toMatchObject({
      processingActive: true, automaticPollingAllowed: true, terminal: false
    });
  });

  test('evaluation processing with no source hash is transitional, not terminal stale', () => {
    const state = buildCanonicalResultState({ submission: completedSubmission({
      evaluationStatus: 'processing', evaluationJobId: 'evaluation-job'
    }), feedback: { overallScore: 10 } });
    expect(state).toMatchObject({
      evaluationStatus: 'processing', detailedFeedbackStatus: 'processing',
      processingActive: true, automaticPollingAllowed: true, terminal: false,
      evaluationCurrent: false, score: null
    });
  });

  test('completed current evaluation is terminal and exposes persisted score 52', () => {
    const state = buildCanonicalResultState({
      submission: completedSubmission({ evaluationStatus: 'completed' }),
      feedback: currentEvaluation()
    });
    expect(state).toMatchObject({
      evaluationStatus: 'completed', detailedFeedbackStatus: 'completed',
      processingActive: false, automaticPollingAllowed: false, terminal: true,
      evaluationCurrent: true, detailedFeedbackCurrent: true, score: 52, grade: 'C'
    });
  });

  test('a source mismatch becomes terminal stale only after evaluation processing ends', () => {
    const state = buildCanonicalResultState({
      submission: completedSubmission({ evaluationStatus: 'completed' }),
      feedback: currentEvaluation({ evaluationSourceHash: 'old' })
    });
    expect(state).toMatchObject({
      evaluationStatus: 'stale', processingActive: false,
      automaticPollingAllowed: false, terminal: true, manualRetryAllowed: true, score: null
    });
  });

  test.each([
    ['rubric', { evaluationRubricSourceHash: 'new-rubric' }, { evaluationRubricSourceHash: 'old-rubric' }],
    ['policy', { evaluationPolicyHash: 'new-policy' }, { evaluationPolicyHash: 'old-policy' }]
  ])('a persisted %s hash mismatch suppresses an otherwise current score', (_kind, submissionHash, feedbackHash) => {
    const state = buildCanonicalResultState({
      submission: completedSubmission({ evaluationStatus: 'completed', ...submissionHash }),
      feedback: currentEvaluation(feedbackHash)
    });
    expect(state).toMatchObject({ evaluationCurrent: false, evaluationStatus: 'stale', score: null });
  });

  test.each([
    ['before rubric creation', null, 'current-rubric', 'rubric'],
    ['after rubric creation', 'current-rubric', 'current-rubric', null],
    ['after rubric edit', 'old-rubric', 'current-rubric', 'rubric']
  ])('%s has explicit rubric freshness', (_case, storedRubric, currentRubric, staleReason) => {
    const submission = completedSubmission({
      evaluationRubricSourceHash: storedRubric || undefined,
      evaluationPolicyHash: 'current-policy'
    });
    const feedback = currentEvaluation({
      evaluationRubricSourceHash: storedRubric || undefined,
      evaluationPolicyHash: 'current-policy'
    });
    const state = buildCanonicalResultState({
      submission,
      feedback,
      currentSettings: {
        rubricHash: currentRubric,
        policyHash: 'current-policy',
        hasValidCustomRubric: true
      }
    });
    expect(state.evaluationStaleReason).toBe(staleReason);
    expect(state.evaluationStatus).toBe(staleReason ? 'stale' : 'completed');
    expect(state.evaluationCurrent).toBe(!staleReason);
    expect(state.evaluationFreshness).toBe(staleReason ? 'stale_rubric' : 'current');
    expect(state.requiresCanonicalReevaluation).toBe(Boolean(staleReason));
  });

  test('a result graded under other AI grading settings stays current and keeps its score (settings apply to new grading only)', () => {
    const base = {
      submission: completedSubmission({ evaluationPolicyHash: 'old-policy' }),
      feedback: currentEvaluation({ evaluationPolicyHash: 'old-policy' })
    };
    const noRubricCurrent = buildCanonicalResultState({
      ...base,
      currentSettings: { rubricHash: 'default-rubric', policyHash: 'old-policy', hasValidCustomRubric: false }
    });
    expect(noRubricCurrent).toMatchObject({
      evaluationStatus: 'completed', rubricFresh: true, policyFresh: true, evaluationStaleReason: null
    });
    const otherSettings = buildCanonicalResultState({
      ...base,
      currentSettings: { rubricHash: 'default-rubric', policyHash: 'new-policy', hasValidCustomRubric: false }
    });
    expect(otherSettings).toMatchObject({
      evaluationStatus: 'completed', evaluationCurrent: true, rubricFresh: true, policyFresh: true, evaluationStaleReason: null,
      reevaluationReason: null, score: noRubricCurrent.score
    });
    expect(otherSettings.score).not.toBeNull();
    // A rubric change still makes a custom-rubric result out of date (unchanged behaviour).
    const rubricChanged = buildCanonicalResultState({
      ...base, feedback: currentEvaluation({ evaluationPolicyHash: 'old-policy', evaluationRubricSourceHash: 'old-rubric' }),
      submission: completedSubmission({ evaluationPolicyHash: 'old-policy', evaluationRubricSourceHash: 'old-rubric' }),
      currentSettings: { rubricHash: 'new-rubric', policyHash: 'new-policy', hasValidCustomRubric: true }
    });
    expect(rubricChanged).toMatchObject({ evaluationStatus: 'stale', evaluationStaleReason: 'rubric' });
  });

  test('processing and teacher-overridden results never expose normal stale settings state', () => {
    const settings = { rubricHash: 'new-rubric', policyHash: 'new-policy', hasValidCustomRubric: true };
    const processing = buildCanonicalResultState({
      submission: completedSubmission({ evaluationStatus: 'processing', evaluationJobId: 'job' }),
      feedback: currentEvaluation(),
      currentSettings: settings
    });
    expect(processing).toMatchObject({ evaluationStatus: 'processing', evaluationStaleReason: null });
    const overridden = buildCanonicalResultState({
      submission: completedSubmission(),
      feedback: currentEvaluation({ overriddenByTeacher: true }),
      currentSettings: settings
    });
    expect(overridden).toMatchObject({ evaluationStatus: 'completed', evaluationStaleReason: null });
  });

  test('exposes a completed non-current result only as previous evaluation data', () => {
    const feedback = currentEvaluation({
      rubricScores: { CONTENT: { score: 18, maxScore: 20 } },
      customRubricScores: { overallScore: 60, criteria: [] },
      scoringAudit: { overallMethod: 'custom_rubric_weighted_total' }
    });
    const state = buildCanonicalResultState({
      submission: completedSubmission({ evaluationStatus: 'stale' }),
      feedback
    });

    expect(state).toMatchObject({ evaluationStatus: 'stale', evaluationCurrent: false, score: null });
    expect(buildPreviousEvaluation(feedback, state)).toMatchObject({
      overallScore: 52,
      grade: 'C',
      customRubricScores: { overallScore: 60 },
      scoringAudit: { overallMethod: 'custom_rubric_weighted_total' }
    });
  });

  test('never emits a previous evaluation for current or never-completed feedback', () => {
    expect(buildPreviousEvaluation(currentEvaluation(), { evaluationCurrent: true })).toBeNull();
    expect(buildPreviousEvaluation({ overallScore: 0 }, { evaluationCurrent: false })).toBeNull();
  });

  test('retryable evaluation failure is terminal and allows manual retry', () => {
    const state = buildCanonicalResultState({
      submission: completedSubmission({ evaluationStatus: 'failed', evaluationError: { code: 'AI_PROVIDER_TIMEOUT' } })
    });
    expect(state).toMatchObject({
      evaluationStatus: 'failed', processingActive: false,
      automaticPollingAllowed: false, terminal: true, manualRetryAllowed: true
    });
  });
});
