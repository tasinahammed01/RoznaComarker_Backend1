const crypto = require('crypto');
const logger = require('../utils/logger');
const SubmissionFeedback = require('../models/SubmissionFeedback');
const Submission = require('../models/Submission');
const Class = require('../models/class.model');
const User = require('../models/user.model');
const { computeCanonicalCorrectionStatistics } = require('./correctionCanonical.service');
const detailedFeedbackService = require('./canonicalDetailedFeedback.service');
const semanticRubricAssessment = require('./semanticRubricAssessment.service');
const { ASSESSMENT_VERSION, EVALUATION_VERSION, normalizedTranscript, countWords,
  scoreGrammar, scoreMechanics, scorePresentation, applySemanticStrictness,
  gradeFromOverallScore, scoringAudit, SCORING_AUDIT_VERSION, RUBRIC_MAX } = require('./rubricLanguageScoring.service');
const { SCORING_POLICY_VERSION, normalizeTeacherEvaluationPolicy, evaluationPolicyHash,
  correctionsAllowedByPolicy } = require('./teacherEvaluationPolicy.service');
const { normalizeAssignmentRubric, hashNormalizedRubric, calculateCustomRubricScore } =
  require('./assignmentRubric.service');
const CreditService = require('./credit.service');
const assessmentCompletion = require('./assessmentCompletion.service');
const { ASSESSMENT_MODEL, assessmentModel, assessmentAuthority, rubricReasoningEffort, GEMINI_RUBRIC_MODEL } = require('./aiGateway.service');

const VERSION = EVALUATION_VERSION;
const analysisInputHash = ({ sourceHash, rubricHash, policyHash, contextHash }) => require('../utils/assessmentInputIdentity').evaluationInputHash({
  sourceHash, rubricHash, policyHash, contextHash, versions: { evaluation: VERSION, scoring: ASSESSMENT_VERSION,
    prompt: semanticRubricAssessment.contractVersions().promptVersion, schema: semanticRubricAssessment.SCHEMA_VERSION,
    detailedFeedback: detailedFeedbackService.VERSION, scoringPolicy: SCORING_POLICY_VERSION,
    assessmentModel: assessmentModel(), assessmentAuthority: assessmentAuthority(assessmentModel()),
    ...(assessmentModel()===GEMINI_RUBRIC_MODEL?{rubricReasoningEffort:rubricReasoningEffort(),
      rubricWireVersion:semanticRubricAssessment.contractVersions().wireVersion}: {}) } });
const stable = (value) => value == null ? null : Array.isArray(value) ? value.map(stable) : typeof value === 'object'
  ? Object.keys(value).sort().reduce((out, key) => { if (!['createdAt', 'updatedAt', '__v', '_id'].includes(key)) out[key] = stable(value[key]); return out; }, {}) : value;
// genreContext adds a key only for a genre whose guidance is in the marking prompt; every other assignment hashes exactly as before.
const { genreContext } = require('./genreGuidance.service');
const hashRubric = (assignment) => crypto.createHash('sha256').update(JSON.stringify(stable({
  rubric: assignment?.rubric || assignment?.rubrics || null,
  title: assignment?.title || '', instructions: assignment?.instructions || assignment?.description || '', ...genreContext(assignment)
}))).digest('hex');
const hashBuiltInContext = (assignment) => crypto.createHash('sha256').update(JSON.stringify(stable({
  title: assignment?.title || '', instructions: assignment?.instructions || assignment?.description || '', ...genreContext(assignment)
}))).digest('hex');
// Reference files (REFERENCE_FILES_ENABLED): the files in use become part of the analysis identity only when there are any, so a result marked
// with other files is not reused, while marking without files keeps exactly today's identity.
const referenceMarking = require('./referenceFiles/markingContext');
const idOf = value => (value && typeof value === 'object' && value._id ? value._id : value) || null;
const resolveSubmissionReferences = (submission, assignment) => referenceMarking.resolveReferenceContext({
  assignmentId: idOf(submission?.assignment) || idOf(assignment?._id), classId: idOf(submission?.class) || idOf(assignment?.class), submissionId: submission?._id });
const analysisContextHash = (builtInContextHash, referenceContext) => (referenceContext
  ? crypto.createHash('sha256').update(`${builtInContextHash}:${referenceContext.version}:${referenceContext.hash}`).digest('hex') : builtInContextHash);

function synchronizedRubricScores(scores, stats) {
  const map = { CONTENT: 'content', ORGANIZATION: 'organization', GRAMMAR: 'grammar', VOCABULARY: 'vocabulary', MECHANICS: 'mechanics' };
  const result = {};
  for (const [key, item] of Object.entries(scores || {})) {
    const count = map[key] ? Number(stats[map[key]] || 0) : 0;
    const maxScore = Number(item.maxScore) || 0;
    const score = Math.max(0, Math.min(maxScore, Number(item.score) || 0));
    result[key] = { ...item, score, maxScore, issueCount: key === 'PRESENTATION' ? 0 : count, comment: String(item.comment || '').trim() };
  }
  return result;
}

// Content and Organization findings inform the student; the rubric judges these two categories from the writing alone, so a finding never moves their score.
function rubricInputCorrections(corrections) {
  return corrections.filter(item => !['CONTENT', 'ORGANIZATION'].includes(item.category));
}

function hasValidRubricScores(scores) {
  const required = ['CONTENT', 'ORGANIZATION', 'GRAMMAR', 'VOCABULARY', 'MECHANICS', 'PRESENTATION'];
  return Boolean(scores && required.every((key) => Number.isFinite(Number(scores[key]?.score))
    && Number.isFinite(Number(scores[key]?.maxScore)) && Number(scores[key].maxScore) > 0));
}

function isEvaluationFresh(record, { sourceHash, rubricHash, policyHash }) {
  return Boolean(record
    && record.evaluationSourceHash === sourceHash
    && record.evaluationRubricSourceHash === rubricHash
    && record.evaluationPolicyHash === policyHash
    && record.evaluationVersion === VERSION
    && record.evaluationStatus === 'completed');
}

function correctionCoverageState(submission = {}) {
  const coverage = submission.semanticMetrics?.coverage || {};
  const semanticStatus = String(submission.semanticStatus || '');
  const coverageComplete = coverage.coverageComplete === true;
  const failedChunks = Number(coverage.failedChunks);
  const structuralPassStatus = String(coverage.structuralPassStatus || '');
  const requiredStructuralPassSucceeded = structuralPassStatus === 'completed'
    || structuralPassStatus === 'not_required';
  const correctionCoverageComplete = semanticStatus === 'completed'
    && coverageComplete
    && Number.isFinite(failedChunks)
    && failedChunks === 0
    && requiredStructuralPassSucceeded;
  const correctionCountsAuthoritativeForScoring = correctionCoverageComplete;
  if (!correctionCoverageComplete && correctionCountsAuthoritativeForScoring !== false) {
    throw new Error('Incomplete correction coverage cannot be authoritative for scoring');
  }
  return Object.freeze({ semanticStatus, coverageComplete, failedChunks, structuralPassStatus,
    requiredStructuralPassSucceeded, correctionCoverageComplete,
    correctionCountsAuthoritativeForScoring });
}

function rubricCoverageDiagnostics(semantic, statistics) {
  const rubricConcernCategories = [];
  const categoryCoverageDisagreements = [];
  for (const category of ['CONTENT', 'ORGANIZATION', 'VOCABULARY']) {
    const item = semantic?.categories?.[category];
    const evidence = item?.improvementEvidence || [];
    if (!item || Number(item.score) >= Number(item.maxScore || 20) || !evidence.length) continue;
    rubricConcernCategories.push(category);
    if (Number(statistics?.[category.toLowerCase()] || 0) !== 0) continue;
    categoryCoverageDisagreements.push({ category,
      code: evidence.some(ev => ev.findingScope === 'localized') ? 'CATEGORY_COVERAGE_DISAGREEMENT'
        : `${category}_HOLISTIC_WITH_ZERO_LOCAL_CORRECTIONS` });
  }
  return { rubricConcernCategories, categoryCoverageDisagreements };
}

function supersededEvaluationError() {
  const error = new Error('Canonical evaluation job was superseded');
  error.code = 'ANALYSIS_JOB_SUPERSEDED';
  return error;
}

function preparedRubricError(code, message, diagnostics = {}) {
  const error = new Error(message);
  error.code = code;
  error.preparedRubricDiagnostics = diagnostics;
  return error;
}

function preparedRubricDiagnostics(prepared, { sourceHash, policyHash, rubricHash, customRubricStatus }) {
  const semantic = prepared?.semantic;
  const categories = semantic?.categories;
  const requiredScores = ['CONTENT', 'ORGANIZATION', 'VOCABULARY'];
  const categoryScoresPresent = Boolean(categories && requiredScores.every((category) =>
    Number.isFinite(Number(categories[category]?.score))));
  const evidencePresent = Boolean(categories && Object.values(categories).some((category) =>
    (Array.isArray(category?.strengthEvidence) && category.strengthEvidence.length > 0)
    || (Array.isArray(category?.improvementEvidence) && category.improvementEvidence.length > 0)));
  return {
    preparedRubricPresent: Boolean(prepared && typeof prepared === 'object'),
    preparedRubricStatus: prepared?.error ? 'rejected' : prepared ? 'available' : 'missing',
    preparedRubricProvider: semantic?.provider || null,
    preparedRubricModel: semantic?.model || null,
    preparedRubricSourceHash: prepared?.sourceHash || null,
    expectedSourceHash: sourceHash || null,
    preparedRubricPolicyHash: prepared?.policyHash || null,
    expectedPolicyHash: policyHash || null,
    preparedRubricRubricHash: prepared?.rubricHash || null,
    expectedRubricHash: rubricHash || null,
    preparedRubricPromptVersion: prepared?.promptVersion || null,
    expectedPromptVersion: semanticRubricAssessment.contractVersions().promptVersion,
    preparedRubricSchemaVersion: prepared?.schemaVersion || null,
    expectedSchemaVersion: semanticRubricAssessment.SCHEMA_VERSION || null,
    preparedCustomRubricStatus: prepared?.customRubricStatus ?? null,
    expectedCustomRubricStatus: customRubricStatus,
    semanticSourceHash: semantic?.sourceHash || null,
    categoryScoresPresent,
    evidencePresent
  };
}

function validatePreparedRubric(prepared, expected) {
  const diagnostics = preparedRubricDiagnostics(prepared, expected);
  if (!diagnostics.preparedRubricPresent) throw preparedRubricError(
    'PREPARED_RUBRIC_MISSING', 'Prepared rubric evidence is required but missing', diagnostics);
  const hashMismatch = prepared.sourceHash !== expected.sourceHash
    || prepared.policyHash !== expected.policyHash || prepared.rubricHash !== expected.rubricHash
    || prepared.customRubricStatus !== expected.customRubricStatus
    // Reference files changed between the preparation and now: the prepared assessment used other files.
    || ('referenceHash' in expected && (prepared.referenceHash ?? null) !== expected.referenceHash)
    || (prepared.semantic?.sourceHash && prepared.semantic.sourceHash !== expected.sourceHash);
  if (hashMismatch) throw preparedRubricError(
    'PREPARED_RUBRIC_HASH_MISMATCH', 'Prepared rubric evidence does not match the current evaluation inputs', diagnostics);
  const versionMismatch = (prepared.semantic?.model && prepared.semantic.model !== assessmentModel())
    || prepared.promptVersion !== semanticRubricAssessment.contractVersions().promptVersion
    || (semanticRubricAssessment.SCHEMA_VERSION
      && prepared.schemaVersion !== semanticRubricAssessment.SCHEMA_VERSION);
  if (versionMismatch) throw preparedRubricError(
    'PREPARED_RUBRIC_VERSION_MISMATCH', 'Prepared rubric evidence uses an incompatible contract version', diagnostics);
  if (!prepared.semantic || !diagnostics.categoryScoresPresent) throw preparedRubricError(
    'PREPARED_RUBRIC_INVALID', 'Prepared rubric evidence is missing required category scores', diagnostics);
  return prepared;
}

async function resolveAssessmentPolicy(submission) {
  const classDoc = await Class.findById(submission.class).select('teacher').lean();
  const teacher = classDoc?.teacher ? await User.findById(classDoc.teacher).select('aiConfig role').lean() : null;
  // The assignment's own AI grading settings; an essay assignment not yet migrated uses its teacher's profile settings.
  const assignment = submission.assignment
    ? await require('../models/assignment.model').findById(submission.assignment._id || submission.assignment).select('resourceType aiGrading').lean()
    : null;
  const policy = normalizeTeacherEvaluationPolicy(require('./assignmentAiGrading.service').settingsFor(assignment, teacher?.aiConfig));
  return Object.freeze({ policy, policyHash: evaluationPolicyHash(policy),
    teacherId: classDoc?.teacher || null, teacherRole: teacher?.role || null });
}

/** Blocked code of a class whose owner is now a student account (the code such a class already answers new work with). */
const OWNER_PAUSED = 'TEACHER_ACCOUNT_INACTIVE';
/** True when the owner of the class is a student account now: only a teacher's credits can be charged, so nothing is marked (it would be free). */
async function ownerIsStudent(teacherId) {
  if (!teacherId) return false;
  return (await User.findById(teacherId).select('role').lean())?.role === 'student';
}

async function prepareRubricAssessment({ submission, assignment, sourceHash, deadlineAt = null, authoritativeCorrections = false,
  assessmentPolicy = null, referenceContext = undefined }) {
  if (!require('../utils/sourceFidelity').eligible(submission)) throw Object.assign(Error('OCR_SOURCE_REVIEW_REQUIRED'),{code:'OCR_SOURCE_REVIEW_REQUIRED'});
  const rubricStartedAt = Date.now();
  const executionPolicy = require('./assessmentExecutionPolicy.service');
  deadlineAt = executionPolicy.stageDeadline(rubricStartedAt, executionPolicy.budgets().rubricBudgetMs, deadlineAt);
  executionPolicy.assertRemaining(deadlineAt, rubricStartedAt, 'ASSESSMENT_RUBRIC_STAGE_BUDGET_EXHAUSTED');
  const { policy, policyHash } = assessmentPolicy || await resolveAssessmentPolicy(submission);
  const customRubricResult = normalizeAssignmentRubric(assignment || {});
  if (customRubricResult.status === 'invalid') {
    const error = new Error('Assignment rubric is invalid');
    error.code = 'INVALID_ASSIGNMENT_RUBRIC';
    error.diagnostics = customRubricResult.diagnostics;
    throw error;
  }
  const rubricHash = customRubricResult.status === 'valid' ? hashNormalizedRubric(customRubricResult) : hashRubric(assignment);
  const transcript = normalizedTranscript(submission);
  logger.info({ message: 'Assessment pipeline timing', submissionId: String(submission._id), stage: 'rubricStartedAt',
    timestamp: new Date(rubricStartedAt).toISOString(), sourceHash });
  const rubricCorrections = authoritativeCorrections ? rubricInputCorrections(correctionsAllowedByPolicy(submission.writingCorrections || [], policy)) : [];
  // The current reference files (resolved here when the caller did not); a failed lookup is null and marking goes on without them.
  const references = referenceContext === undefined ? await resolveSubmissionReferences(submission, assignment) : referenceContext;
  const semantic = await semanticRubricAssessment.assess({ submissionId: String(submission._id), transcript, sourceHash,
    assignment, corrections: rubricCorrections,
    statistics: authoritativeCorrections ? computeCanonicalCorrectionStatistics(rubricCorrections) : {}, pageManifest: submission.ocrPages || [],
    transcriptComplete: submission.ocrStatus === 'completed' && Boolean(transcript.trim()), policy,
    customRubric: customRubricResult.rubric, includeLanguageCategories: true, deadlineAt,
    ...(references ? { referenceContext: references } : {}) });
  referenceMarking.checkForEchoes(semantic, references, { submissionId: submission._id });
  for (const category of ['CONTENT', 'ORGANIZATION', 'VOCABULARY']) {
    semantic.categories[category] = applySemanticStrictness(semantic.categories[category], policy.strictness);
  }
  if (!policy.checks.coherenceLogic) for (const category of ['CONTENT', 'ORGANIZATION']) semantic.categories[category] = {
    ...semantic.categories[category], score: 20, issueCount: 0,
    comment: 'Content and organization review is disabled by the teacher evaluation policy.', improvementEvidence: []
  };
  const rubricEndedAt = Date.now();
  logger.info({ message: 'Assessment pipeline timing', submissionId: String(submission._id), stage: 'rubricEndedAt',
    timestamp: new Date(rubricEndedAt).toISOString(), sourceHash, durationMs: rubricEndedAt - rubricStartedAt,
    provider: semantic.provider || null, model: semantic.model || null });
  return { semantic, sourceHash, policyHash, rubricHash, authoritativeCorrections, customRubricStatus: customRubricResult.status,
    promptVersion: semanticRubricAssessment.contractVersions(semantic.model).promptVersion, schemaVersion: semanticRubricAssessment.SCHEMA_VERSION,
    rubricStartedAt, rubricEndedAt, referenceContext: references || null, referenceHash: references?.hash || null };
}

async function persistProvisionalScore({ submission, assignment, sourceHash, jobId, preparedRubricAssessment, assessmentPolicy = null }) {
  const prepared = preparedRubricAssessment;
  if (!prepared) throw preparedRubricError('PREPARED_RUBRIC_MISSING',
    'Prepared rubric evidence is required for provisional scoring');
  const snapshot = assessmentPolicy || await resolveAssessmentPolicy(submission);
  const { policy, policyHash } = snapshot;
  const classDoc = { teacher: snapshot.teacherId };
  const customRubricResult = normalizeAssignmentRubric(assignment || {});
  const rubricHash = customRubricResult.status === 'valid' ? hashNormalizedRubric(customRubricResult) : hashRubric(assignment);
  validatePreparedRubric(prepared, { sourceHash, policyHash, rubricHash,
    customRubricStatus: customRubricResult.status });
  const semantic = prepared.semantic;
  const transcript = normalizedTranscript(submission);
  const stats = computeCanonicalCorrectionStatistics(prepared.authoritativeCorrections
    ? correctionsAllowedByPolicy(submission.writingCorrections || [], policy) : []);
  const rubricScores = synchronizedRubricScores({
    CONTENT: semantic.categories.CONTENT,
    ORGANIZATION: semantic.categories.ORGANIZATION,
    VOCABULARY: semantic.categories.VOCABULARY,
    GRAMMAR: { ...semantic.categories.GRAMMAR,
      score: policy.checks.grammarSpelling ? Math.round(Number(semantic.categories.GRAMMAR.score) * 1.25 * 10) / 10 : 25,
      maxScore: 25, comment: policy.checks.grammarSpelling ? semantic.categories.GRAMMAR.comment
        : 'Grammar scoring is disabled by the teacher evaluation policy.' },
    MECHANICS: { ...semantic.categories.MECHANICS,
      score: policy.checks.grammarSpelling ? Math.round(Number(semantic.categories.MECHANICS.score) * 0.5 * 10) / 10 : 10,
      maxScore: 10, comment: policy.checks.grammarSpelling ? semantic.categories.MECHANICS.comment
        : 'Mechanics scoring is disabled by the teacher evaluation policy.' },
    PRESENTATION: scorePresentation(submission)
  }, stats);
  if (!hasValidRubricScores(rubricScores)) throw new Error('Provisional assessment is missing required rubric categories');
  const customRubricScores = customRubricResult.status === 'valid'
    ? require('./rubricPoints.service').withRubricPoints(calculateCustomRubricScore(customRubricResult.rubric, semantic.customCriteria), assignment) : null;
  const overallScore = customRubricScores ? customRubricScores.overallScore
    : Object.values(rubricScores).reduce((sum, item) => sum + item.score, 0);
  const grade = gradeFromOverallScore(overallScore);
  const ownsJob = await Submission.exists({ _id: submission._id, correctionSourceHash: sourceHash,
    correctionJobId: jobId, evaluationJobId: jobId });
  if (!ownsJob) throw supersededEvaluationError();
  const feedback = await SubmissionFeedback.findOneAndUpdate({ submissionId: submission._id,
    overriddenByTeacher: { $ne: true } }, { $set: {
    submissionId: submission._id, classId: submission.class, studentId: submission.student, submissionMode: submission.submissionMode === 'guest' ? 'guest' : 'registered',
    teacherId: classDoc?.teacher, evaluationJobId: jobId,
    assessmentVersion: ASSESSMENT_VERSION, evaluationVersion: VERSION,
    evaluationSourceHash: sourceHash, evaluationRubricSourceHash: rubricHash,
    evaluationPolicyHash: policyHash, evaluationBuiltInContextHash: hashBuiltInContext(assignment),
    evaluationPolicy: { ...policy, scoringPolicyVersion: SCORING_POLICY_VERSION },
    evaluationSource: 'provisional', evaluationStatus: 'partial', evaluationProvider: semantic.provider,
    evaluationModel: semantic.model, evaluationErrorCode: null, correctionStats: stats,
    evaluationAttempts: semantic.metrics?.attempts || [], rubricScores, customRubricScores,
    sourceRubric: customRubricResult.rubric, overallScore, grade,
    ...referenceMarking.resultSet(prepared.referenceContext)
  }, ...referenceMarking.resultUnset(prepared.referenceContext) }, { new: true, runValidators: true, upsert: true });
  if (!feedback) throw supersededEvaluationError();
  const updated = await Submission.updateOne({ _id: submission._id, correctionSourceHash: sourceHash,
    correctionJobId: jobId, evaluationJobId: jobId }, { $set: {
    evaluationStatus: 'partial', evaluationSourceHash: sourceHash, evaluationVersion: VERSION,
    evaluationRubricSourceHash: rubricHash, evaluationPolicyHash: policyHash,
    evaluationProvider: semantic.provider, evaluationModel: semantic.model,
    evaluationUpdatedAt: new Date(), evaluationError: null, evaluationErrorCode: null
  } });
  if (updated.modifiedCount !== 1) throw supersededEvaluationError();
  logger.info({ message: 'Assessment pipeline timing', submissionId: String(submission._id), stage: 'scoreReadyAt',
    timestamp: new Date().toISOString(), sourceHash, provisional: true, transcriptCharacters: transcript.length });
  return { status: 'partial', sourceHash, rubricHash, policyHash, overallScore, grade, rubricScores,
    provider: semantic.provider, model: semantic.model };
}

async function generate({ submission, assignment, prelockedJobId = null, allowDegradedCorrections = false,
  preparedRubricAssessment = null, preparedRubricRequired = false, assessmentPolicy = null,
  preparedRubricAttempted = false, deadlineAt = null, allowRescoreOnOutdatedReview = false }) {
  if (!require('../utils/sourceFidelity').eligible(submission)) return {status:'blocked',errorCode:'OCR_SOURCE_REVIEW_REQUIRED'};
  const totalStartedAt = Date.now();
  const sourceHash = submission.correctionSourceHash;
  const correctionsAvailable = submission.semanticStatus !== 'failed' && submission.correctionStatus === 'completed';
  const coverageState = correctionCoverageState(submission);
  const correctionCountsAuthoritativeForScoring = coverageState.correctionCountsAuthoritativeForScoring;
  if (!sourceHash || (!correctionCountsAuthoritativeForScoring && !allowDegradedCorrections)) return { status: 'superseded' };
  const snapshot = assessmentPolicy || await resolveAssessmentPolicy(submission);
  const classDoc = { teacher: snapshot.teacherId };
  // Read again when the caller resolved the policy earlier: the owner may have changed their role while the corrections were being made.
  const ownerPaused = assessmentPolicy ? await ownerIsStudent(snapshot.teacherId) : snapshot.teacherRole === 'student';
  const accountingEnabled = snapshot.teacherRole === 'teacher' && !ownerPaused;
  const { policy, policyHash } = snapshot;
  const customRubricResult = normalizeAssignmentRubric(assignment || {});
  const rubricHash = customRubricResult.status === 'valid' ? hashNormalizedRubric(customRubricResult) : hashRubric(assignment);
  const builtInContextHash = hashBuiltInContext(assignment);
  // Retries and re-marking always use the files as they are now (and record their hash on the result).
  const referenceContext = await resolveSubmissionReferences(submission, assignment);
  const contextHash = analysisContextHash(builtInContextHash, referenceContext);
  const expectedAnalysisHash = analysisInputHash({ sourceHash, rubricHash, policyHash, contextHash });
  if (customRubricResult.status === 'invalid') {
    console.warn('[canonical-evaluation] invalid assignment rubric', {
      submissionId: String(submission._id), diagnostics: customRubricResult.diagnostics
    });
    await submission.constructor.updateOne({ _id: submission._id }, { $set: {
      evaluationStatus: 'failed', evaluationErrorCode: 'INVALID_ASSIGNMENT_RUBRIC',
      evaluationDiagnostics: { rubricValidation: customRubricResult.diagnostics }
    }, $unset: { evaluationSourceHash: 1, evaluationPolicyHash: 1 } });
    return { status: 'failed', sourceHash, rubricHash, policyHash, overallScore: null,
      errorCode: 'INVALID_ASSIGNMENT_RUBRIC', diagnostics: customRubricResult.diagnostics };
  }
  const stats = computeCanonicalCorrectionStatistics(submission.writingCorrections || []);
  const persistedFeedback = await SubmissionFeedback.findOne({ submissionId: submission._id }).lean();
  if (persistedFeedback?.overriddenByTeacher) return {
    status: 'reused', sourceHash, provider: persistedFeedback.evaluationProvider || null,
    model: persistedFeedback.evaluationModel || null, overallScore: Number(persistedFeedback.overallScore), errorCode: null
  };
  const correctionConfig = submission.correctionGenerationConfig;
  const correctionPrompt = submission.semanticPromptVersion || correctionConfig?.promptVersion;
  const correctionModel = submission.semanticModel || correctionConfig?.model;
  const correctionService = require('./semanticWritingCorrections.service');
  const correctionContract = correctionService.contractVersions?.(correctionModel || require('./aiGateway.service').CORRECTION_MODEL)
    || { promptVersion: correctionService.SEMANTIC_PROMPT_VERSION, schemaVersion: correctionService.SEMANTIC_SCHEMA_VERSION };
  const correctionReviewStale = (correctionPrompt && correctionPrompt !== correctionContract.promptVersion)
    || (correctionModel && !require('./aiGateway.service').CORRECTION_MODELS.includes(correctionModel))
    || (correctionConfig?.reviewIdentity && correctionConfig.reviewIdentity !== require('./canonicalCorrectionsPipeline.service')
      .buildCorrectionReviewIdentity({ assignment, policy, model: correctionModel || ASSESSMENT_MODEL }));
  // A teacher's re-evaluation (allowRescoreOnOutdatedReview) may re-score corrections reviewed under another rubric or an older release;
  // corrections reviewed under other AI grading settings, title or instructions still need a full re-analysis (correctionReviewChange).
  const reviewChange = correctionReviewStale && allowRescoreOnOutdatedReview
    ? require('./canonicalCorrectionsPipeline.service').correctionReviewChange({ submission, assignment, policy }) : null;
  if (correctionReviewStale && reviewChange?.mode !== 'score') {
    if (allowRescoreOnOutdatedReview) logger.warn({ event: 'reevaluation_refused', submissionId: String(submission._id),
      errorCode: 'CORRECTION_REVIEW_OUT_OF_DATE', reason: reviewChange?.reason || null });
    await submission.constructor.updateOne({ _id: submission._id, correctionSourceHash: sourceHash,
      ...(submission.evaluationJobId ? { evaluationJobId: submission.evaluationJobId } : { evaluationStatus: { $ne: 'processing' } }) },
    { $set: { evaluationStatus: 'stale', evaluationErrorCode: 'CORRECTION_REVIEW_OUT_OF_DATE' } });
    return { status: 'blocked', sourceHash, policyHash, errorCode: 'CORRECTION_REVIEW_OUT_OF_DATE', reviewChange: reviewChange?.reason || null };
  }
  const recoverableDetailed = persistedFeedback?.evaluationStatus === 'completed'
    && persistedFeedback?.analysisInputHash === expectedAnalysisHash
    && persistedFeedback?.evaluationSourceHash === sourceHash
    && persistedFeedback?.evaluationRubricSourceHash === rubricHash
    && persistedFeedback?.evaluationPolicyHash === policyHash
    && persistedFeedback?.assessmentVersion === ASSESSMENT_VERSION
    && persistedFeedback?.evaluationVersion === VERSION
    && persistedFeedback?.detailedFeedbackSourceHash === sourceHash
    && persistedFeedback?.detailedFeedbackVersion === detailedFeedbackService.VERSION
    && hasValidRubricScores(persistedFeedback?.rubricScores)
    && detailedFeedbackService.validateDetailedFeedback(persistedFeedback.detailedFeedback, {
      corrections: submission.writingCorrections || [], statistics: stats,
      categoryScores: persistedFeedback.rubricScores, sourceHash, transcript: normalizedTranscript(submission)
    });
  if (!ownerPaused && submission.evaluationStatus === 'processing' && submission.evaluationJobId && recoverableDetailed
    && persistedFeedback?.evaluationJobId === submission.evaluationJobId && !persistedFeedback?.overriddenByTeacher) {
    const recovered = await submission.constructor.updateOne({ _id: submission._id, correctionSourceHash: sourceHash,
      evaluationStatus: 'processing', evaluationJobId: submission.evaluationJobId }, { $set: {
      evaluationStatus: persistedFeedback.evaluationStatus === 'partial' ? 'partial' : 'completed', evaluationSourceHash: sourceHash, evaluationVersion: VERSION,
      evaluationRubricSourceHash: rubricHash, evaluationPolicyHash: policyHash,
      evaluationUpdatedAt: new Date(), evaluationError: null
    }});
    if (recovered.modifiedCount !== 1) return { status: 'superseded', sourceHash };
    if (accountingEnabled) await assessmentCompletion.complete({ runId: submission.assessmentRunId || submission.evaluationJobId,
      teacherId: classDoc.teacher, submissionId: submission._id, sourceHash });
    return { status: 'reused', sourceHash, rubricHash, stats, provider: persistedFeedback.evaluationProvider || null,
      model: persistedFeedback.evaluationModel || null, overallScore: Number(persistedFeedback.overallScore), recovered: true,
      timings: { detailedFeedbackMs: 0 } };
  }
  // A result saved by a run that stopped before its charge is not released for free either; every other current result stays readable.
  const unchargedWhilePaused = ownerPaused && ['started', 'processing'].includes(submission.assessmentStatus);
  const existingCurrent = isEvaluationFresh(submission, { sourceHash, rubricHash, policyHash });
  if (existingCurrent && !unchargedWhilePaused) {
    const existingFeedback = await SubmissionFeedback.findOne({ submissionId: submission._id }).lean();
    const validDetailed = existingFeedback?.evaluationStatus === 'completed'
      && existingFeedback?.analysisInputHash === expectedAnalysisHash
      && existingFeedback?.evaluationSourceHash === sourceHash
      && existingFeedback?.assessmentVersion === ASSESSMENT_VERSION
      && existingFeedback?.evaluationVersion === VERSION
      && existingFeedback?.evaluationRubricSourceHash === rubricHash
      && existingFeedback?.evaluationPolicyHash === policyHash
      && existingFeedback?.detailedFeedbackVersion === detailedFeedbackService.VERSION
      && detailedFeedbackService.validateDetailedFeedback(existingFeedback.detailedFeedback, {
        corrections: submission.writingCorrections || [], statistics: stats,
        categoryScores: existingFeedback.rubricScores || {}, sourceHash, transcript: normalizedTranscript(submission)
      });
    if (existingFeedback?.overriddenByTeacher || validDetailed) {
      const runId = submission.assessmentRunId || submission.evaluationJobId;
      if (accountingEnabled && runId) await assessmentCompletion.complete({ runId,
        teacherId: classDoc.teacher, submissionId: submission._id, sourceHash });
      return { status: 'reused', sourceHash, provider: existingFeedback.evaluationProvider || null,
        model: existingFeedback.evaluationModel || null, overallScore: Number(existingFeedback.overallScore), errorCode: null };
    }
  }
  if (ownerPaused) {
    await submission.constructor.updateOne({ _id: submission._id, correctionSourceHash: sourceHash }, { $set: {
      evaluationStatus: 'blocked', evaluationErrorCode: OWNER_PAUSED, evaluationError: null } });
    logger.info({ event: 'credit.assessment.not_charged', userId: String(classDoc?.teacher),
      submissionId: String(submission._id), assessmentId: sourceHash, reason: 'owner_is_student' });
    return { status: 'blocked', sourceHash, errorCode: OWNER_PAUSED };
  }
  const creditState = accountingEnabled
    ? submission.submissionMode === 'guest'
      ? await require('./assessmentCreditRouter.service').canRunAssessment({ teacherUserId: classDoc?.teacher,
        submissionId: submission._id, assignmentId: submission.assignment })
      : await CreditService.canRunAssessment(classDoc?.teacher)
    : { allowed: true, availableCredits: null };
  if (!creditState.allowed) {
    await submission.constructor.updateOne({ _id: submission._id, correctionSourceHash: sourceHash }, { $set: {
      evaluationStatus: 'blocked', evaluationErrorCode: 'INSUFFICIENT_ASSESSMENT_CREDITS',
      evaluationError: 'You have used all your Assessment Credits for this billing cycle.'
    }});
    logger.info({ event: 'credit.assessment.not_charged', userId: String(classDoc?.teacher),
      submissionId: String(submission._id), assessmentId: sourceHash, reason: 'insufficient_credits' });
    return { status: 'blocked', sourceHash, errorCode: 'INSUFFICIENT_ASSESSMENT_CREDITS' };
  }
  const jobId = prelockedJobId || crypto.randomUUID();
  if (!prelockedJobId) {
    const locked = await submission.constructor.updateOne({ _id: submission._id, correctionSourceHash: sourceHash, evaluationStatus: { $ne: 'processing' } },
      { $set: { evaluationStatus: 'processing', evaluationJobId: jobId, evaluationError: null, evaluationErrorCode: null } });
    if (!locked.modifiedCount) return { status: 'superseded', sourceHash };
  } else {
    const ownsLock = await submission.constructor.exists({ _id: submission._id, correctionSourceHash: sourceHash,
      evaluationStatus: { $in: ['processing', 'partial'] }, evaluationJobId: jobId });
    if (!ownsLock) return { status: 'superseded', sourceHash };
  }
  if (accountingEnabled) await assessmentCompletion.start({ runId: jobId, submission,
    teacherId: classDoc.teacher, sourceHash });
  let feedbackPersisted = false;
  try {
    await SubmissionFeedback.findOneAndUpdate({ submissionId: submission._id }, { $set: {
      submissionId: submission._id, classId: submission.class, studentId: submission.student, submissionMode: submission.submissionMode === 'guest' ? 'guest' : 'registered',
      teacherId: classDoc?.teacher, evaluationJobId: jobId
    }}, { upsert: true, runValidators: true });
    if (JSON.stringify(stats) !== JSON.stringify(submission.correctionStatistics?.toObject?.() || submission.correctionStatistics || {}))
      await submission.constructor.updateOne({ _id: submission._id, correctionSourceHash: sourceHash }, { $set: { correctionStatistics: stats } });
    const transcript = normalizedTranscript(submission);
    const wordCount = countWords(transcript);
    const corrections = correctionsAllowedByPolicy(submission.writingCorrections || [], policy);
    const reusableBuiltInScores = Boolean(persistedFeedback && !persistedFeedback.overriddenByTeacher
      && persistedFeedback.analysisInputHash === analysisInputHash({ sourceHash,
        rubricHash: persistedFeedback.evaluationRubricSourceHash, policyHash, contextHash })
      && submission.evaluationSourceHash === sourceHash
      && ['completed', 'partial'].includes(submission.evaluationStatus)
      && persistedFeedback.evaluationSource !== 'provisional'
      && persistedFeedback.evaluationSourceHash === sourceHash
      && persistedFeedback.evaluationPolicyHash === policyHash
      && persistedFeedback.evaluationBuiltInContextHash === builtInContextHash
      && persistedFeedback.assessmentVersion === ASSESSMENT_VERSION
      && persistedFeedback.evaluationVersion === VERSION
      && hasValidRubricScores(persistedFeedback.rubricScores));
    const semanticEvaluationStartedAt = Date.now();
    logger.info({ message: 'Canonical evaluation timing', submissionId: String(submission._id),
      stage: 'semantic_evaluation_start', attemptNumber: null, provider: null, model: null,
      errorCode: null, durationMs: 0 });
    console.info('[canonical-evaluation] semantic rubric assessment started', { submissionId: String(submission._id),
      sourceHashMatch: true, correctionCounts: stats });
    const expectedPrepared = { sourceHash, policyHash, rubricHash, customRubricStatus: customRubricResult.status,
      ...(referenceContext ? { referenceHash: referenceContext.hash } : {}) };
    const handoffDiagnostics = preparedRubricDiagnostics(preparedRubricAssessment, expectedPrepared);
    if (process.env.NODE_ENV !== 'production') logger.info({ message: 'Prepared rubric handoff diagnostics',
      submissionId: String(submission._id), ...handoffDiagnostics });
    let prepared;
    if (preparedRubricAssessment || preparedRubricRequired) {
      try {
        if (preparedRubricAssessment?.error) throw preparedRubricAssessment.error;
        prepared = validatePreparedRubric(preparedRubricAssessment, expectedPrepared);
      } catch (error) {
        // The new orchestrated path already prepared its one corrections-aware
        // rubric assessment. Failure stays unavailable; do not add a second call.
        if (preparedRubricAttempted || error?.rubricDiagnostics?.rubricRepairAttempted) throw error;
        const code = String(error?.code || '');
        const status = Number(error?.httpStatus || error?.status || error?.statusCode || error?.attempts?.at(-1)?.httpStatus || 0);
        const terminal = [401, 402, 403].includes(status)
          || /AUTH|PERMISSION|CONFIG|PAYMENT|HTTP_40[123]|INVALID_ASSIGNMENT_RUBRIC/.test(code);
        // A validation-rejected preparation is not an authoritative final
        // assessment. Use the existing single corrections-aware fallback;
        // never re-enter this branch if that final assessment also fails.
        const validationRejectedChain = code === 'AI_CHAIN_EXHAUSTED' && Array.isArray(error?.attempts)
          && error.attempts.length > 0
          && error.attempts.every(attempt => attempt.code === 'AI_OUTPUT_VALIDATION_FAILED');
        const recoverable = !terminal && (validationRejectedChain
          || /PREPARED_RUBRIC|TIMEOUT|TRANSIENT|TRUNCAT|SCHEMA|VALIDATION|OUTPUT|PROVIDER|RATE_LIMIT|NETWORK|ECONN|SEMANTIC_RUBRIC_EVIDENCE|SEMANTIC_RUBRIC_CORRECTION_INVALID/.test(code)
          || [408, 429].includes(status) || status >= 500);
        if (!recoverable) throw error;
        logger.warn({ event: 'evaluation.prepared_rubric_fallback', submissionId: String(submission._id), errorCode: code, attempt: 1 });
        prepared = await prepareRubricAssessment({ submission, assignment, sourceHash, authoritativeCorrections: true, assessmentPolicy: snapshot, deadlineAt, referenceContext });
        validatePreparedRubric(prepared, expectedPrepared);
      }
    } else {
      prepared = await prepareRubricAssessment({ submission, assignment, sourceHash, authoritativeCorrections: true, assessmentPolicy: snapshot, deadlineAt, referenceContext });
      validatePreparedRubric(prepared, expectedPrepared);
    }
    const semantic = prepared.semantic;
    const coverageDiagnostics = rubricCoverageDiagnostics(semantic, stats);
    const evaluationDiagnostics = { ...(semantic.diagnostics || {}), ...coverageDiagnostics,
      assessmentModel: semantic.model, correctionFingerprint: require('./correctionCanonical.service').canonicalFingerprint(
        submission.writingCorrections || [], sourceHash), policyHash,
      correctionPromptVersion: correctionContract.promptVersion,
      correctionSchemaVersion: correctionContract.schemaVersion,
      rubricPromptVersion: semanticRubricAssessment.contractVersions(semantic.model).promptVersion, rubricSchemaVersion: semanticRubricAssessment.SCHEMA_VERSION };
    console.info('[canonical-evaluation] semantic rubric assessment completed', { submissionId: String(submission._id),
      provider: semantic.provider, model: semantic.model, sourceHashMatch: semantic.sourceHash === sourceHash,
      categoryScores: Object.fromEntries(Object.entries(semantic.categories).map(([key, value]) => [key, value.score])),
      duration: semantic.metrics?.semanticRubricAssessmentMs });
    logger.info({ message: 'Canonical evaluation timing', submissionId: String(submission._id),
      stage: 'semantic_evaluation_end', attemptNumber: null, provider: semantic.provider || null,
      model: semantic.model || null, errorCode: null,
      durationMs: Date.now() - semanticEvaluationStartedAt });
    const generatedRubricScores = synchronizedRubricScores({
      CONTENT: semantic.categories.CONTENT,
      ORGANIZATION: semantic.categories.ORGANIZATION,
      VOCABULARY: semantic.categories.VOCABULARY,
      GRAMMAR: correctionCountsAuthoritativeForScoring ? scoreGrammar({ corrections, wordCount, strictness: policy.strictness,
        enabled: policy.checks.grammarSpelling }) : {
        ...semantic.categories.GRAMMAR,
        score: policy.checks.grammarSpelling ? Math.round(Number(semantic.categories.GRAMMAR.score) * 1.25 * 10) / 10 : 25,
        maxScore: 25,
        comment: policy.checks.grammarSpelling ? semantic.categories.GRAMMAR.comment
          : 'Grammar scoring is disabled by the teacher evaluation policy.'
      },
      MECHANICS: correctionCountsAuthoritativeForScoring ? scoreMechanics({ corrections, wordCount, strictness: policy.strictness,
        enabled: policy.checks.grammarSpelling, exactSource: require('../utils/sourceFidelity').isExact(submission) }) : {
        ...semantic.categories.MECHANICS,
        score: policy.checks.grammarSpelling ? Math.round(Number(semantic.categories.MECHANICS.score) * 0.5 * 10) / 10 : 10,
        maxScore: 10,
        comment: policy.checks.grammarSpelling ? semantic.categories.MECHANICS.comment
          : 'Mechanics scoring is disabled by the teacher evaluation policy.'
      },
      PRESENTATION: scorePresentation(submission)
    }, stats);
    const rubricScores = reusableBuiltInScores
      ? synchronizedRubricScores(persistedFeedback.rubricScores, stats)
      : generatedRubricScores;
    if (!hasValidRubricScores(rubricScores)) throw new Error('Canonical assessment is missing required rubric categories');
    
    // Perform final custom-rubric semantic assessment using authoritative corrections
    let finalSemanticCustomCriteria = semantic.customCriteria;
    let customRubricEvidenceAuthority = prepared.authoritativeCorrections ? 'canonical_corrections_and_transcript' : 'prepared_rubric';
    if (customRubricResult.status === 'valid' && correctionCountsAuthoritativeForScoring && !prepared.authoritativeCorrections) {
      const finalCustomRubricAssessment = await semanticRubricAssessment.assess({
        submissionId: String(submission._id),
        transcript,
        sourceHash,
        assignment,
        corrections,
        statistics: stats,
        pageManifest: submission.ocrPages || [],
        transcriptComplete: submission.ocrStatus === 'completed' && Boolean(transcript.trim()),
        policy,
        customRubric: customRubricResult.rubric,
        includeLanguageCategories: false,
        ...(referenceContext ? { referenceContext } : {})
      });
      referenceMarking.checkForEchoes(finalCustomRubricAssessment, referenceContext, { submissionId: submission._id });
      finalSemanticCustomCriteria = finalCustomRubricAssessment.customCriteria;
      customRubricEvidenceAuthority = 'canonical_corrections_and_transcript';
      logger.info({ message: 'Final custom rubric assessment with authoritative corrections',
        submissionId: String(submission._id), sourceHash, customRubricEvidenceAuthority });
    }
    
    const customRubricScores = customRubricResult.status === 'valid'
      ? require('./rubricPoints.service').withRubricPoints(calculateCustomRubricScore(customRubricResult.rubric, finalSemanticCustomCriteria), assignment) : null;
    const overallScore = customRubricScores
      ? customRubricScores.overallScore
      : Object.values(rubricScores).reduce((sum, item) => sum + item.score, 0);
    const grade = gradeFromOverallScore(overallScore);
    const scoringSourceByCategory = Object.freeze({
      CONTENT: reusableBuiltInScores ? 'reused_canonical_evaluation' : 'prepared_rubric',
      ORGANIZATION: reusableBuiltInScores ? 'reused_canonical_evaluation' : 'prepared_rubric',
      VOCABULARY: reusableBuiltInScores ? 'reused_canonical_evaluation' : 'prepared_rubric',
      GRAMMAR: reusableBuiltInScores ? 'reused_canonical_evaluation'
        : correctionCountsAuthoritativeForScoring ? 'canonical_corrections' : 'prepared_rubric',
      MECHANICS: reusableBuiltInScores ? 'reused_canonical_evaluation'
        : correctionCountsAuthoritativeForScoring ? 'canonical_corrections' : 'prepared_rubric',
      PRESENTATION: reusableBuiltInScores ? 'reused_canonical_evaluation' : 'deterministic_presentation'
    });
    const scoringAuditRecord = {
      version: SCORING_AUDIT_VERSION,
      policy: { ...policy, scoringPolicyVersion: SCORING_POLICY_VERSION },
      policyHash,
      rubricHash,
      builtInContextHash,
      builtInScoresReused: reusableBuiltInScores,
      overallMethod: customRubricScores ? 'custom_rubric_weighted_total' : 'fixed_six_category_sum',
      correctionsAvailable,
      semanticStatus: coverageState.semanticStatus,
      coverageComplete: coverageState.coverageComplete,
      correctionCoverageComplete: coverageState.correctionCoverageComplete,
      correctionCountsAuthoritativeForScoring,
      scoringSourceByCategory,
      languageScoringMode: correctionCountsAuthoritativeForScoring
        ? 'canonical_corrections' : 'transcript_semantic_fallback',
      ...(customRubricScores ? {
        customRubric: {
          overallScore: customRubricScores.overallScore,
          criteria: customRubricScores.criteria.map((criterion) => ({
            criterionId: criterion.criterionId,
            normalizedWeight: criterion.normalizedWeight,
            selectedLevel: criterion.selectedLevel,
            configuredLevelPercentage: criterion.configuredLevelPercentage,
            weightedPoints: criterion.weightedPoints
          })),
          evidenceAuthority: customRubricEvidenceAuthority
        }
      } : {}),
      categories: correctionCountsAuthoritativeForScoring ? [
        scoringAudit({ corrections, category: 'GRAMMAR', maxScore: RUBRIC_MAX.GRAMMAR,
          wordCount, strictness: policy.strictness }),
        scoringAudit({ corrections, category: 'MECHANICS', maxScore: RUBRIC_MAX.MECHANICS,
          wordCount, strictness: policy.strictness, exactSource: require('../utils/sourceFidelity').isExact(submission) })
      ] : [
        { category: 'GRAMMAR', finalScore: rubricScores.GRAMMAR.score,
          scoringSource: 'prepared_rubric', correctionCountsAuthoritativeForScoring: false },
        { category: 'MECHANICS', finalScore: rubricScores.MECHANICS.score,
          scoringSource: 'prepared_rubric', correctionCountsAuthoritativeForScoring: false }
      ]
    };
    logger.info({ message: 'Canonical evaluation scoring authority', submissionId: String(submission._id),
      sourceHash, semanticStatus: coverageState.semanticStatus,
      coverageComplete: coverageState.coverageComplete,
      correctionCoverageComplete: coverageState.correctionCoverageComplete,
      correctionCountsAuthoritativeForScoring, scoringSourceByCategory });
    const detailedFeedbackStartedAt = Date.now();
    const detailedFeedback = detailedFeedbackService.buildDeterministicDetailedFeedback({ corrections,
      statistics: stats, categoryScores: rubricScores, sourceHash, semanticAssessment: semantic, transcript });
    const detailedFeedbackFresh = Boolean(detailedFeedbackService.validateDetailedFeedback(detailedFeedback, {
      corrections, statistics: stats, categoryScores: rubricScores, sourceHash, transcript }));
    if (!detailedFeedbackFresh) throw Object.assign(new Error('Canonical detailed feedback failed source validation.'),
      { code: 'DETAILED_FEEDBACK_INVALID' });
    const detailedFeedbackMs = Date.now() - detailedFeedbackStartedAt;
    logger.info({ message: 'Assessment pipeline timing', submissionId: String(submission._id), stage: 'feedbackReadyAt',
      timestamp: new Date().toISOString(), sourceHash, durationMs: detailedFeedbackMs });
    const persistenceStartedAt = Date.now();
    const existing = await SubmissionFeedback.findOne({ submissionId: submission._id }).lean();
    const jobStillCurrent = await submission.constructor.exists({ _id: submission._id, correctionSourceHash: sourceHash, evaluationJobId: jobId });
    if (!jobStillCurrent) return { status: 'superseded', sourceHash };
    let savedFeedback = existing;
    if (!existing?.overriddenByTeacher) savedFeedback = await SubmissionFeedback.findOneAndUpdate({ submissionId: submission._id,
      evaluationJobId: jobId, overriddenByTeacher: { $ne: true } }, { $set: {
      submissionId: submission._id, classId: submission.class, studentId: submission.student, submissionMode: submission.submissionMode === 'guest' ? 'guest' : 'registered', teacherId: classDoc?.teacher,
      assessmentVersion: ASSESSMENT_VERSION, evaluationVersion: VERSION, evaluationSourceHash: sourceHash,
      analysisInputHash: analysisInputHash({ sourceHash, rubricHash, policyHash, contextHash }),
      evaluationRubricSourceHash: rubricHash, evaluationPolicyHash: policyHash,
      evaluationBuiltInContextHash: builtInContextHash,
      // The reference files this result was marked with (version, hash, count; removed when none). Hidden from every student surface.
      ...referenceMarking.resultSet(referenceContext),
      evaluationPolicy: { ...policy, scoringPolicyVersion: SCORING_POLICY_VERSION },
      evaluationSource: 'ai', evaluationStatus: semantic.status,
      evaluationProvider: semantic.provider, evaluationModel: semantic.model, evaluationErrorCode: null, correctionStats: stats,
      evaluationAttempts: semantic.metrics?.attempts || [],
      evaluationDiagnostics,
      rubricScores, customRubricScores, sourceRubric: customRubricResult.rubric, overallScore, grade,
      scoringAudit: scoringAuditRecord,
      detailedFeedback, detailedFeedbackSourceHash: sourceHash, detailedFeedbackVersion: detailedFeedbackService.VERSION
    }, ...referenceMarking.resultUnset(referenceContext) }, { new: true, runValidators: true });
    if (!savedFeedback) throw supersededEvaluationError();
    feedbackPersisted = true;
    const completed = await submission.constructor.updateOne({ _id: submission._id, correctionSourceHash: sourceHash,
      evaluationStatus: { $in: ['processing', 'partial'] }, evaluationJobId: jobId }, { $set: {
      evaluationStatus: semantic.status === 'partial' ? 'partial' : 'completed', evaluationSourceHash: sourceHash, evaluationVersion: VERSION,
      evaluationRubricSourceHash: rubricHash, evaluationPolicyHash: policyHash,
      evaluationProvider: semantic.provider, evaluationModel: semantic.model,
      evaluationAttempts: semantic.metrics?.attempts || [],
      evaluationDiagnostics,
      evaluationUpdatedAt: new Date(), evaluationError: null, evaluationErrorCode: null
    }});
    if (completed.modifiedCount !== 1) throw supersededEvaluationError();
    const persistenceMs = Date.now() - persistenceStartedAt;
    const scoreReadyAt = Date.now();
    logger.info({ message: 'Assessment pipeline timing', submissionId: String(submission._id), stage: 'scoreReadyAt',
      timestamp: new Date(scoreReadyAt).toISOString(), sourceHash });
    const totalCanonicalEvaluationMs = Date.now() - totalStartedAt;
    logger.info({ message: 'Canonical evaluation timing', submissionId: String(submission._id),
      stage: 'persistence', attemptNumber: null, provider: semantic.provider || null,
      model: semantic.model || null, errorCode: null, durationMs: persistenceMs });
    logger.info({ message: 'Canonical evaluation timing', submissionId: String(submission._id),
      stage: 'total', attemptNumber: null, provider: semantic.provider || null,
      model: semantic.model || null, errorCode: null, durationMs: totalCanonicalEvaluationMs });
    console.info('[canonical-evaluation] canonical evaluation persisted', { submissionId: String(submission._id),
      sourceHashMatch: true, correctionCounts: stats, categoryScores: Object.fromEntries(Object.entries(rubricScores).map(([key, value]) => [key, value.score])),
      customRubricPresent: Boolean(customRubricScores), builtInScoresReused: reusableBuiltInScores, overallScore });
    console.info('[canonical-evaluation] detailed feedback persisted', { submissionId: String(submission._id),
      sourceHashMatch: true, duration: detailedFeedbackMs });
    const completion = semantic.status === 'completed' && accountingEnabled
      ? await assessmentCompletion.complete({ runId: jobId, teacherId: classDoc.teacher,
        submissionId: submission._id, sourceHash })
      : { availableCredits: creditState.availableCredits };
    if (semantic.status !== 'completed' && accountingEnabled) logger.info({ event: 'credit.assessment.not_charged',
      userId: String(classDoc.teacher), submissionId: String(submission._id), assessmentId: sourceHash, reason: 'partial_assessment' });
    return { status: semantic.status === 'partial' ? 'partial' : 'completed', sourceHash, rubricHash, policyHash, stats,
      provider: semantic.provider, model: semantic.model, overallScore, errorCode: null,
      assessmentRunId: jobId, assessmentStatus: semantic.status === 'completed' ? 'complete' : 'failed',
      availableCredits: completion.credit?.availableCredits ?? completion.availableCredits,
      categoryScores: rubricScores, detailedFeedbackFresh, rubricSucceeded: semantic.status === 'completed',
      ...coverageDiagnostics, attempts: semantic.metrics?.attempts || [], timings: {
        detailedFeedbackMs, validationMs: semantic.metrics?.validationMs || 0,
        persistenceMs, totalCanonicalEvaluationMs
      } };
  } catch (error) {
    logger.info({ message: 'Canonical evaluation timing', submissionId: String(submission._id),
      stage: 'total', attemptNumber: null, provider: error?.provider || null,
      model: error?.model || null, errorCode: error?.validationCode || error?.code || 'CANONICAL_EVALUATION_FAILED',
      durationMs: Date.now() - totalStartedAt });
    if (error?.code === 'ANALYSIS_JOB_SUPERSEDED') return { status: 'superseded', sourceHash };
    if (error?.code === 'ASSESSMENT_COMPLETION_FAILED') {
      // The owner became a student during this run, so it could not be charged: the result is not left as a free mark.
      if (await ownerIsStudent(classDoc.teacher)) {
        await submission.constructor.updateOne({ _id: submission._id, correctionSourceHash: sourceHash, evaluationJobId: jobId }, { $set: {
          evaluationStatus: 'blocked', evaluationErrorCode: OWNER_PAUSED } });
        return { status: 'blocked', sourceHash, errorCode: OWNER_PAUSED };
      }
      return { status: 'failed', sourceHash,
        errorCode: error.componentCode || error.code, assessmentRunId: jobId, assessmentStatus: 'failed' };
    }
    // A valid feedback write followed by an interrupted status update is
    // intentionally left recoverable by the idempotent path above.
    if (feedbackPersisted) {
      const persisted = await SubmissionFeedback.findOne({ submissionId: submission._id }).lean();
      const recoveredStatus = persisted?.evaluationStatus === 'partial' ? 'partial' : 'completed';
      const recovered = await submission.constructor.updateOne({ _id: submission._id,
        correctionSourceHash: sourceHash, evaluationStatus: { $in: ['processing', 'partial'] }, evaluationJobId: jobId }, { $set: {
        evaluationStatus: recoveredStatus, evaluationSourceHash: sourceHash, evaluationVersion: VERSION,
        evaluationRubricSourceHash: rubricHash, evaluationPolicyHash: policyHash,
        evaluationProvider: persisted?.evaluationProvider || null,
        evaluationModel: persisted?.evaluationModel || null,
        evaluationAttempts: persisted?.evaluationAttempts || [],
        evaluationDiagnostics: persisted?.evaluationDiagnostics || { commentNormalizations: [] },
        evaluationUpdatedAt: new Date(), evaluationError: null, evaluationErrorCode: null
      }});
      console.info('[canonical-evaluation] finalization recovery attempted', {
        submissionId: String(submission._id), stage: 'submission_status_finalization',
        provider: persisted?.evaluationProvider || null, model: persisted?.evaluationModel || null,
        errorCode: error?.code || 'SUBMISSION_STATUS_UPDATE_INTERRUPTED',
        persistenceStatus: recovered.modifiedCount === 1 ? 'recovered' : 'superseded'
      });
      return recovered.modifiedCount === 1
        ? { status: recoveredStatus, sourceHash, provider: persisted?.evaluationProvider || null,
          model: persisted?.evaluationModel || null, overallScore: Number(persisted?.overallScore), recovered: true }
        : { status: 'superseded', sourceHash };
    }
    const attempts = Array.isArray(error?.attempts) ? error.attempts : [];
    const lastAttempt = attempts[attempts.length - 1] || {};
    const errorCode = error?.rubricDiagnostics?.rubricErrorCode || error?.validationCode || error?.code || 'SEMANTIC_RUBRIC_FAILED';
    const preparedHandoffFailure = String(errorCode).startsWith('PREPARED_RUBRIC_');
    console.warn(preparedHandoffFailure
      ? '[canonical-evaluation] prepared rubric handoff failed'
      : '[canonical-evaluation] semantic rubric assessment failed', {
      submissionId: String(submission._id), provider: error?.provider || lastAttempt.provider || null,
      model: error?.model || lastAttempt.model || null,
      attempt: lastAttempt.attemptNumber || null, fallbackIndex: Number.isInteger(lastAttempt.fallbackIndex)
        ? lastAttempt.fallbackIndex : null,
      httpStatus: Number(lastAttempt.httpStatus || error?.httpStatus || error?.status) || null,
      finishReason: lastAttempt.finishReason || error?.finishReason || null,
      candidateCount: Number.isFinite(lastAttempt.candidateCount) ? lastAttempt.candidateCount
        : Number.isFinite(error?.candidateCount) ? error.candidateCount : null,
      hasContent: typeof error?.hasContent === 'boolean' ? error.hasContent : null,
      hasText: typeof error?.hasText === 'boolean' ? error.hasText : null,
      contentType: error?.contentType || null, responseTextLength: Number.isFinite(error?.responseTextLength)
        ? error.responseTextLength : null,
      markdownFenceDetected: error?.markdownFenceDetected === true,
      validationCode: lastAttempt.validationCode || error?.validationCode || null,
      validationStage: lastAttempt.validationStage || error?.validationStage || null,
      jsonPath: lastAttempt.jsonPath || error?.jsonPath || null,
      validationIssues: Array.isArray(error?.validationIssues) ? error.validationIssues : [],
      requestId: error?.requestId || null, durationMs: Number(error?.durationMs) || null,
      tokenUsage: error?.usage ? {
        promptTokens: Number(error.usage.prompt_tokens) || null,
        completionTokens: Number(error.usage.completion_tokens) || null,
        totalTokens: Number(error.usage.total_tokens) || null
      } : null,
      errorCode, attemptCount: attempts.length
    });
    await SubmissionFeedback.findOneAndUpdate({ submissionId: submission._id, evaluationJobId: jobId, overriddenByTeacher: { $ne: true } },
      { $set: { assessmentVersion: ASSESSMENT_VERSION, evaluationVersion: VERSION,
        evaluationSource: 'provisional', evaluationStatus: 'failed', evaluationErrorCode: errorCode,
        evaluationProvider: lastAttempt.provider || submission.evaluationProvider || null,
        evaluationModel: lastAttempt.model || submission.evaluationModel || null,
        evaluationAttempts: attempts, evaluationDiagnostics: { ...(error.rubricDiagnostics || {}), terminalValidation: {
          provider: lastAttempt.provider || null, model: lastAttempt.model || null,
          attemptNumber: lastAttempt.attemptNumber || null,
          fallbackIndex: Number.isInteger(lastAttempt.fallbackIndex) ? lastAttempt.fallbackIndex : null,
          validationCode: lastAttempt.validationCode || null, validationStage: lastAttempt.validationStage || null,
          jsonPath: lastAttempt.jsonPath || null, httpStatus: lastAttempt.httpStatus || null,
          durationMs: lastAttempt.durationMs || null, finishReason: lastAttempt.finishReason || null
        } }, correctionStats: stats } }, { runValidators: true });
    await submission.constructor.updateOne({ _id: submission._id, correctionSourceHash: sourceHash, evaluationJobId: jobId },
      { $set: { evaluationStatus: 'failed', evaluationError: preparedHandoffFailure
        ? `Canonical prepared rubric handoff failed (${errorCode})`
        : `Canonical semantic rubric evaluation failed (${errorCode})`,
        evaluationErrorCode: errorCode, evaluationProvider: lastAttempt.provider || null, evaluationModel: lastAttempt.model || null,
        evaluationAttempts: attempts, evaluationDiagnostics: { ...(error.rubricDiagnostics || {}), terminalValidation: {
          provider: lastAttempt.provider || null, model: lastAttempt.model || null,
          attemptNumber: lastAttempt.attemptNumber || null,
          fallbackIndex: Number.isInteger(lastAttempt.fallbackIndex) ? lastAttempt.fallbackIndex : null,
          validationCode: lastAttempt.validationCode || null, validationStage: lastAttempt.validationStage || null,
          jsonPath: lastAttempt.jsonPath || null, httpStatus: lastAttempt.httpStatus || null,
          durationMs: lastAttempt.durationMs || null, finishReason: lastAttempt.finishReason || null
        } }, evaluationUpdatedAt: new Date() } });
    return { status: 'failed', sourceHash, provider: lastAttempt.provider || null, model: lastAttempt.model || null,
      overallScore: null, errorCode, attempts };
  }
}

module.exports = { VERSION, analysisInputHash, stable, hashRubric, hashBuiltInContext, synchronizedRubricScores, rubricInputCorrections, hasValidRubricScores,
  resolveAssessmentPolicy,
  correctionCoverageState,
  rubricCoverageDiagnostics,
  isEvaluationFresh, preparedRubricDiagnostics, validatePreparedRubric,
  OWNER_PAUSED, prepareRubricAssessment, persistProvisionalScore, generate };
