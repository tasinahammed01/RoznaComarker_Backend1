const crypto = require('crypto');
const semantic = require('./semanticWritingCorrections.service');
const semanticCoordinator = require('./semanticCorrectionCoordinator.service');
const canonical = require('./correctionCanonical.service');
const { buildCanonicalSubmissionTranscript, CANONICAL_TRANSCRIPT_LAYOUT_VERSION } = require('../utils/ocrTranscriptNormalizer');
const logger = require('../utils/logger');
const SubmissionFeedback = require('../models/SubmissionFeedback');
const canonicalEvaluation = require('./canonicalEvaluation.service');
const semanticRubricAssessment = require('./semanticRubricAssessment.service');
const { safeErrorCode } = require('./canonicalResultState.service');
const { getCorrectionAIConfig: getSemanticAIConfig, getSemanticAIConfigStatus } = require('./semanticAIClient.service');
const semanticMetrics = require('./semanticMetrics.service');
const { resolveLegend } = require('./correctionLegendResolver.service');
const inputIdentity = require('../utils/assessmentInputIdentity');
const correctionPolicy = require('./aiCorrectionPolicy.service');
const evidenceIdentity = require('./correctionEvidenceIdentity.service');
const teacherPolicy = require('./teacherEvaluationPolicy.service');
const { CORRECTION_MODELS } = require('./aiGateway.service');
const executionPolicy = require('./assessmentExecutionPolicy.service');
const handwritingMechanics = require('./handwritingMechanics/stage.service');
const correctionContract = model => semantic.contractVersions?.(model) || { promptVersion: semantic.SEMANTIC_PROMPT_VERSION, schemaVersion: semantic.SEMANTIC_SCHEMA_VERSION };

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function safePersistenceError(error) {
  const errorName = String(error?.name || 'Error').slice(0, 80);
  const mongoCode = Number.isFinite(Number(error?.code)) ? Number(error.code) : null;
  const validationPaths = Object.keys(error?.errors || {})
    .filter((path) => /^[A-Za-z0-9_.-]{1,160}$/u.test(path)).slice(0, 20);
  let safeMessage;
  if (errorName === 'ValidationError') safeMessage = 'Mongoose validation failed.';
  else if (mongoCode != null) safeMessage = `MongoDB write failed with code ${mongoCode}.`;
  else safeMessage = String(error?.message || 'Provisional score persistence failed')
    .replace(/mongodb(?:\+srv)?:\/\/[^\s]+/giu, '[redacted-mongodb-uri]')
    .replace(/[\r\n\t]+/gu, ' ').slice(0, 240);
  return { errorCode: String(error?.code || 'PROVISIONAL_SCORE_PERSIST_FAILED').slice(0, 120),
    errorName, safeMessage, validationPaths, mongoCode };
}

async function blockEvaluationAfterCorrectionFailure({ submissionId, errorCode, feedbackModel = SubmissionFeedback }) {
  return feedbackModel.updateOne({ submissionId, overriddenByTeacher: { $ne: true },
    evaluationStatus: { $nin: ['completed', 'partial'] } }, { $set: {
    evaluationStatus: 'blocked', overallScore: null, grade: null, rubricScores: null,
    correctionStats: null, evaluationErrorCode: errorCode || 'SEMANTIC_ANALYSIS_FAILED'
  }, $unset: { evaluationSourceHash: 1, evaluationRubricSourceHash: 1, evaluationPolicyHash: 1,
    evaluationVersion: 1, evaluationProvider: 1, evaluationModel: 1 } });
}

function wordsFromSubmission(doc) {
  const all = [];
  for (const page of doc.ocrPages || []) {
    const fileId = String(page.fileId || 'legacy');
    const words = normalizeOcrWordsFromStored(page.words || [], { fileId });
    for (const word of words) all.push({ ...word, page: Number(page.pageNumber || word.page || 1), fileId });
  }
  return all;
}

function orderedPageIdentity(pages = []) {
  return inputIdentity.pageContentIdentity(pages);
}

// doc: the essay. The handwriting mechanics check joins the identity only when it applies to it (flag on and exact-source); otherwise
// nothing is added and the hash is byte-identical to the one before the check existed.
function buildCorrectionSourceHash({ transcript, pages = [], assignment = {},
  transcriptLayoutVersion = CANONICAL_TRANSCRIPT_LAYOUT_VERSION, fileContentIdentity = null, legend = {}, doc = null, env = process.env }) {
  const mechanics = doc ? handwritingMechanics.hashIdentity(doc, env) : null;
  return inputIdentity.correctionInputHash({ transcript, pages, assignment, fileContentIdentity, legend, versions: { version: canonical.VERSION,
    promptVersion: correctionContract().promptVersion, schemaVersion: correctionContract().schemaVersion,
    chunkCoordinatorVersion: semanticCoordinator.VERSION,
    deductionPolicyVersion: canonical.DEDUCTION_POLICY_VERSION,
    correctionPolicyVersion: correctionPolicy.POLICY_VERSION,
    confidenceThresholds: correctionPolicy.confidenceThresholds(),
    categoryReviewPolicyVersion: semantic.CATEGORY_REVIEW_POLICY_VERSION, transcriptLayoutVersion,
    ...(mechanics ? { handwritingMechanics: mechanics } : {}) } });
}

// Exact-source essays are read from a photo or scan of the page. The validator treats letter gaps there as handwriting (HANDWRITING_LETTER_GAP).
/**
 * Waits for the handwriting mechanics check within its bound, then validates its findings through the trusted path of
 * validateCorrections (grounding, letter-gap rule, its own exceptions). Never throws: any problem means no findings from the check.
 */
async function settleHandwritingMechanics(check, { doc, transcript, spans, legend, policy, transcriptComplete, correctionSucceeded, correctionDeadlineAt }) {
  const none = summary => ({ corrections: [], summary: summary || null });
  if (!check) return none();
  try {
    const waitMs = Math.max(0, Math.min(handwritingMechanics.settings().waitAfterCorrectionMs, Number(correctionDeadlineAt) - Date.now() || 0));
    // The stage bounds its own wait; this outer guard only protects marking if that ever fails.
    let guard;
    const result = await Promise.race([check.settle({ correctionSucceeded, waitMs }),
      new Promise(resolve => { guard = setTimeout(() => resolve(null), waitMs + 3000); })]).finally(() => clearTimeout(guard));
    if (!result) { check.stop?.('settle_guard'); logger.warn({ event: 'handwriting_mechanics_check_unsettled', submissionId: String(doc._id) }); return none(); }
    if (!correctionSucceeded || !Array.isArray(result.findings) || !result.findings.length) return none(result.summary);
    let accepted = [];
    try {
      accepted = semantic.validateCorrections(result.findings, { transcript, legend: semantic.compactSemanticLegend(legend), spans, policy,
        transcriptComplete, sourceKind: 'exact_source', trustedDetector: canonical.HANDWRITING_DETECTOR, provider: 'handwriting_mechanics' }).corrections;
    } catch { accepted = []; }
    const summary = result.summary ? { ...result.summary, findingsAccepted: accepted.length } : null;
    return { corrections: accepted, summary };
  } catch (error) {
    logger.warn({ event: 'handwriting_mechanics_check_failed', submissionId: String(doc._id), errorCode: safeErrorCode(error) || 'UNEXPECTED_ERROR' });
    return none();
  }
}

function correctionSourceKind(doc) {
  return require('../utils/sourceFidelity').isExact(doc) ? 'exact_source' : undefined;
}

function plannedSemanticAttempts(config = {}) {
  const modelCount = Array.isArray(config.chain) ? config.chain.length : (config.fallback ? 2 : 1);
  return (1 + Number(config.primaryRetries || 0))
    + Math.max(0, modelCount - 1) * (1 + Number(config.fallbackRetries || 0));
}

function buildCorrectionReviewIdentity({ assignment = {}, policy, model = require('./aiGateway.service').correctionModel() } = {}) {
  if(!CORRECTION_MODELS.includes(model))throw new Error('Unsupported correction review model');
  const context = typeof assignment?.toObject === 'function' ? assignment.toObject() : assignment;
  return inputIdentity.hash({ assessmentModel: model,
    promptVersion: correctionContract(model).promptVersion, schemaVersion: correctionContract(model).schemaVersion,
    policyHash: teacherPolicy.evaluationPolicyHash(policy), assignment: semantic.compactAssignment(context) });
}

/**
 * The title and instructions the corrections were reviewed with, kept apart from the rubric (stored as correctionGenerationConfig.contextHash),
 * so a re-evaluation can tell a rubric change from a title or instructions change. One rule for both the full assignment and the
 * { title, description } context the pipelines pass: the description field first, then the instructions.
 */
function correctionContextHash(assignment = {}) {
  const context = typeof assignment?.toObject === 'function' ? assignment.toObject() : (assignment || {});
  return inputIdentity.hash({ title: context.title || '', text: context.description || context.instructions || '' });
}

/**
 * Why the stored correction review no longer matches (the CORRECTION_REVIEW_OUT_OF_DATE check in canonicalEvaluation.generate) and what a
 * teacher's re-evaluation may do about it:
 *   mode 'current'  it still matches: nothing to decide
 *   mode 'score'    re-score the existing corrections under the current rubric (error marks stay). reason 'rubric': only the rubric (or, for
 *                   results stored before contextHash existed, possibly also the title or instructions: those cannot be told apart, and are
 *                   re-scored by decision); reason 'release': only our model or prompt version changed, which never makes a teacher's
 *                   corrections wrong, so an old essay is never stuck as outdated after a release
 *   mode 'full'     the corrections themselves are out of date: reason 'settings' (the AI grading settings changed, or cannot be compared)
 *                   or 'context' (the title or instructions changed). Needs a full re-analysis; its error marks may change.
 * `policy` is the AI grading policy the run would use now (canonicalEvaluation.resolveAssessmentPolicy).
 */
function correctionReviewChange({ submission = {}, assignment = {}, policy = {} } = {}) {
  const config = submission.correctionGenerationConfig || {};
  const model = submission.semanticModel || config.model;
  const prompt = submission.semanticPromptVersion || config.promptVersion;
  // The same three checks, with the same model defaults, as canonicalEvaluation.generate.
  const gateway = require('./aiGateway.service');
  const unsupportedModel = Boolean(model && !CORRECTION_MODELS.includes(model));
  const promptChanged = Boolean(prompt && prompt !== correctionContract(model || gateway.CORRECTION_MODEL).promptVersion);
  let identityChanged = false;
  if (config.reviewIdentity) {
    try { identityChanged = unsupportedModel || config.reviewIdentity !== buildCorrectionReviewIdentity({ assignment, policy, model: model || gateway.ASSESSMENT_MODEL }); }
    catch { identityChanged = true; }
  }
  if (!unsupportedModel && !promptChanged && !identityChanged) return { mode: 'current', reason: null };
  if (config.reviewIdentity && !config.policyHash) return { mode: 'full', reason: 'settings' };
  if (config.policyHash && config.policyHash !== teacherPolicy.evaluationPolicyHash(policy)) return { mode: 'full', reason: 'settings' };
  if (config.contextHash && config.contextHash !== correctionContextHash(assignment)) return { mode: 'full', reason: 'context' };
  return { mode: 'score', reason: identityChanged ? 'rubric' : 'release' };
}

function hasHolisticCoverageMismatch(categoryScores = {}, statistics = {}) {
  return holisticCoverageMismatchCategories(categoryScores, statistics).length > 0;
}

function holisticCoverageMismatchCategories(categoryScores = {}, statistics = {}) {
  const statisticKey = { CONTENT: 'content', ORGANIZATION: 'organization', VOCABULARY: 'vocabulary' };
  return Object.entries(statisticKey).filter(([category, key]) => {
    const score = Number(categoryScores?.[category]?.score);
    const maximum = Number(categoryScores?.[category]?.maxScore || 20);
    return Number.isFinite(score) && Number.isFinite(maximum) && maximum > 0
      && score <= maximum * 0.85 && Number(statistics?.[key] || 0) === 0;
  }).map(([category]) => category);
}

/**
 * correctionOnly: { jobId } runs the correction stage alone for a claimed correctionStageRetry (Task 20): same request, same grounding and merge,
 * but it never locks or touches the evaluation, the feedback or the credit, and it writes only if the submission is still in the failed state the
 * retry was claimed from. Without it: the full analysis, unchanged, plus one automatic correction-only retry when its correction stage fails.
 */
async function generateAndPersist(doc, { assignment = {}, force = false, correctionOnly = null } = {}) {
  const accounting=require('./providerAttemptAccounting.service');
  if(!accounting.active())return accounting.run(()=>generateAndPersist(doc,{assignment,force,correctionOnly}));
  if (!require('../utils/sourceFidelity').eligible(doc)) return {errorCode:'OCR_SOURCE_REVIEW_REQUIRED',semanticSucceeded:false};
  const totalStartedAt = Date.now();
  logger.info({ message: 'Canonical evaluation timing', submissionId: String(doc._id),
    stage: 'correction_start', attemptNumber: null, provider: null, model: null,
    errorCode: null, durationMs: 0 });
  const canonicalTranscript = buildCanonicalSubmissionTranscript(doc);
  if (!canonicalTranscript.isComplete) {
    await doc.constructor.updateOne({ _id: doc._id, ocrJobId: doc.ocrJobId }, { $set: {
      correctionStatus: 'partial', semanticStatus: 'failed', semanticNextRetryAt: null,
      semanticErrorCode: 'OCR_PARTIAL', evaluationStatus: 'blocked',
      evaluationErrorCode: 'OCR_PARTIAL',
      correctionError: 'OCR is incomplete for one or more uploaded files.', correctionUpdatedAt: new Date()
    }});
    return { reused: false, semanticSucceeded: false, correctionsAvailable: false,
      correctionsCompleteness: 'none', errorCode: 'OCR_PARTIAL' };
  }
  const transcript = canonicalTranscript.text;
  const spans = canonicalTranscript.wordSpans.map((span) => ({ ...span }));
  if (!transcript) return;
  const legend = await resolveLegend();
  const assessmentPolicy = await canonicalEvaluation.resolveAssessmentPolicy(doc);
  assignment = deepFreeze(JSON.parse(JSON.stringify({ ...inputIdentity.assessmentContext(assignment),
    // For the marking prompt only: the correction request and its hashes do not read it.
    ...require('./genreGuidance.service').genreContext(assignment),
    ...(assignment.rubric !== undefined ? { rubric: assignment.rubric } : {}),
    ...(assignment.rubrics !== undefined ? { rubrics: assignment.rubrics } : {}) })));
  const hash = buildCorrectionSourceHash({ transcript, pages: canonicalTranscript.pages, assignment,
    fileContentIdentity: doc.fileContentIdentity || null, legend, doc });
  const semanticConfig = getSemanticAIConfig();
  const assignmentHash = inputIdentity.hash(semantic.compactAssignment(assignment));
  const semanticSourceKey = buildSemanticSourceKey(semantic.semanticSourceKey({ correctionSourceHash: hash, config: semanticConfig,
    legendVersion: legend.version, legendContentHash: legend.contentHash, assignmentHash,
    policyHash: assessmentPolicy.policyHash }));
  const retryJobId = correctionOnly?.jobId || null;
  if (retryJobId && doc.correctionSourceHash !== hash) {
    // The essay, the assignment or the legend changed since the failure: a retry is not a re-analysis. Leave it to the full pipeline.
    await doc.constructor.updateOne({ _id: doc._id, 'correctionRetry.jobId': retryJobId }, { $set: { 'correctionRetry.status': 'failed',
      'correctionRetry.finishedAt': new Date(), 'correctionRetry.lastErrorCode': 'CORRECTION_RETRY_SOURCE_CHANGED' } });
    return { reused: false, correctionOnly: true, semanticSucceeded: false, errorCode: 'CORRECTION_RETRY_SOURCE_CHANGED' };
  }
  if (!retryJobId && !force && doc.correctionSourceHash === hash && doc.correctionVersion === canonical.VERSION
    && doc.correctionTranscriptLayoutVersion === CANONICAL_TRANSCRIPT_LAYOUT_VERSION && doc.correctionStatus === 'completed'
    && doc.semanticSourceKey === semanticSourceKey) {
    semanticMetrics.increment('semanticJobsReused');
    return { reused: true, semanticSourceKey };
  }
  // The owner of the class is now a student account: the assessment cannot be charged, so no AI runs. The work waits as "blocked" (a state no
  // worker picks up) until the owner is a teacher again and marks it. Finished results are left as they are.
  if (!retryJobId && assessmentPolicy.teacherRole === 'student') {
    const code = canonicalEvaluation.OWNER_PAUSED;
    await doc.constructor.updateOne({ _id: doc._id, ocrJobId: doc.ocrJobId, evaluationStatus: { $ne: 'completed' } }, { $set: {
      correctionStatus: 'failed', semanticStatus: 'failed', semanticErrorCode: code, semanticNextRetryAt: null, correctionUpdatedAt: new Date(),
      evaluationStatus: 'blocked', evaluationErrorCode: code, evaluationError: null, assessmentStatus: 'failed', assessmentErrorCode: code } });
    logger.info({ event: 'credit.assessment.not_charged', submissionId: String(doc._id), reason: 'owner_is_student' });
    return { reused: false, semanticSucceeded: false, correctionsAvailable: false, correctionsCompleteness: 'none', errorCode: code };
  }
  const jobId = retryJobId || crypto.randomUUID();
  const semanticMaxAttempts = plannedSemanticAttempts(semanticConfig);
  if (!retryJobId) {
  const locked = await doc.constructor.updateOne({ _id: doc._id, ocrJobId: doc.ocrJobId,
    semanticStatus: { $nin: ['processing', 'retry_wait'] } }, { $set: { correctionStatus: 'processing', correctionJobId: jobId, correctionError: null,
    correctionSourceHash: hash, correctionVersion: canonical.VERSION,
    correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
    semanticStatus: 'processing', semanticAttempt: 0, semanticMaxAttempts,
    semanticNextRetryAt: null, semanticErrorCode: null,
    semanticSourceKey, semanticProvider: semanticConfig.provider, semanticModel: semanticConfig.model,
    semanticPromptVersion: correctionContract().promptVersion,
    evaluationStatus: 'processing', evaluationJobId: jobId, evaluationError: null, evaluationErrorCode: null } });
  if (!locked.modifiedCount) {
    semanticMetrics.increment('semanticJobsRejectedAsDuplicate');
    logger.info({ message: 'Semantic job rejected as duplicate', submissionId: String(doc._id), sourceHashMatch: doc.correctionSourceHash === hash });
    return { reused: true, duplicate: true, semanticSourceKey };
  }
  semanticMetrics.increment('semanticJobsStarted');
  await SubmissionFeedback.updateOne({ submissionId: doc._id, overriddenByTeacher: { $ne: true } },
    { $unset: { evaluationSourceHash: 1, evaluationRubricSourceHash: 1, evaluationPolicyHash: 1 } }).catch(() => {});
  }
  const transcriptReadyAt = Date.now();
  const execution = executionPolicy.plan({ startedAt: transcriptReadyAt });
  const assessmentDeadlineAt = execution.assessmentDeadlineAt;
  logger.info({ message: 'Assessment pipeline timing', submissionId: String(doc._id), stage: 'transcriptReadyAt',
    timestamp: new Date(transcriptReadyAt).toISOString(), correctionSourceHash: hash,
    assessmentDeadlineMs: assessmentDeadlineAt, correctionStageBudgetMs: execution.correctionStageBudgetMs,
    rubricReservedBudgetMs: execution.rubricReservedBudgetMs });
  const evaluationSubmission = { ...(doc.toObject?.() || doc), correctionSourceHash: hash,
    correctionVersion: canonical.VERSION, correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
    correctionStatus: 'processing', semanticStatus: 'processing', evaluationStatus: 'processing', evaluationJobId: jobId };
  let rubricRemainingBudgetAtStart = 0;
  const prepareRubric = async () => {
    rubricRemainingBudgetAtStart = Math.max(0, assessmentDeadlineAt - Date.now());
    const rubricDeadlineAt = executionPolicy.stageDeadline(Date.now(), execution.rubricBudgetMs, assessmentDeadlineAt);
    try { executionPolicy.assertRemaining(rubricDeadlineAt, Date.now(), 'ASSESSMENT_RUBRIC_STAGE_BUDGET_EXHAUSTED'); }
    catch (reason) { return { status: 'rejected', reason }; }
    return canonicalEvaluation.prepareRubricAssessment({
    submission: { ...evaluationSubmission, writingCorrections: corrections }, assignment, sourceHash: hash,
    assessmentPolicy, authoritativeCorrections: true, deadlineAt: rubricDeadlineAt }).then(async (rawValue) => {
      // Retain the successful provider result independently from the optional
      // provisional-score write. A persistence failure must never erase valid
      // rubric evidence or turn it into a synthetic provider failure.
      const value = deepFreeze(rawValue);
      if (typeof canonicalEvaluation.persistProvisionalScore === 'function') {
        const provisionalStartedAt = Date.now();
        try {
          await canonicalEvaluation.persistProvisionalScore({ submission: { ...evaluationSubmission, writingCorrections: corrections }, assignment,
            assessmentPolicy, sourceHash: hash, jobId, preparedRubricAssessment: value });
        } catch (error) {
          const diagnostic = safePersistenceError(error);
          let ownsCurrentAnalysis = null;
          try {
            if (typeof doc.constructor?.exists === 'function') ownsCurrentAnalysis = Boolean(await doc.constructor.exists({
              _id: doc._id, correctionSourceHash: hash, correctionJobId: jobId, evaluationJobId: jobId
            }));
          } catch { ownsCurrentAnalysis = null; }
          const event = { message: 'Provisional score persistence failed after rubric preparation',
            stage: 'provisional_score_persist', submissionId: String(doc._id), sourceHash: hash,
            sourceHashMatch: value?.sourceHash === hash, correctionJobId: jobId, evaluationJobId: jobId,
            preparedRubricProvider: value?.semantic?.provider || null,
            preparedRubricModel: value?.semantic?.model || null,
            ...diagnostic, ownsCurrentAnalysis, durationMs: Date.now() - provisionalStartedAt };
          if (diagnostic.errorCode === 'ANALYSIS_JOB_SUPERSEDED') logger.info(event);
          else logger.warn(event);
        }
      }
      return { status: 'fulfilled', value };
    }, (error) => ({ status: 'rejected', reason: error })).catch((error) => ({ status: 'rejected', reason: error }));
  };
  let ai = []; let semanticError = null; let semanticReturnedCount = 0; let semanticRun = null; let failedSemanticAttempt = 0;
  const rejectionReasons = {};
  let semanticValidationMs = 0; let semanticMappingMs = 0;
  const semanticStartedAt = Date.now();
  logger.info({ message: 'Assessment pipeline timing', submissionId: String(doc._id), stage: 'semanticStartedAt',
    timestamp: new Date(semanticStartedAt).toISOString(), correctionSourceHash: hash });
  logger.info({ message: 'Canonical correction stage', submissionId: String(doc._id), stage: 'aiOnlyStarted' });
  // Handwriting spacing and capitals check: runs beside the correction call (inactive unless the flag is on and the essay is
  // exact-source). It can never fail marking, and the wait for it after the correction call is bounded below.
  let mechanicsCheck;
  try {
    mechanicsCheck = handwritingMechanics.start({ doc, transcript, pages: canonicalTranscript.pages,
      transcriptComplete: canonicalTranscript.isComplete === true });
  } catch (error) {
    logger.warn({ event: 'handwriting_mechanics_check_not_started', submissionId: String(doc._id), errorCode: safeErrorCode(error) || 'UNEXPECTED_ERROR' });
    mechanicsCheck = null;
  }
  try {
    semanticRun = await semanticCoordinator.analyze({ transcript, assignment, legend, transcriptHash: hash, spans, sourceKind: correctionSourceKind(doc),
      policy: assessmentPolicy.policy, transcriptComplete: canonicalTranscript.isComplete,
      deadlineAt: execution.correctionDeadlineAt,
      submissionId: String(doc._id), assessmentRunId: doc.assessmentRunId || jobId,
      pageManifest: canonicalTranscript.pages.map((page) => ({ fileId: page.fileId, fileOrder: page.fileOrder,
        pageNumber: page.pageNumber, pageIndex: page.pageIndex, startChar: page.startChar, endChar: page.endChar })),
      onAttempt: async ({ attempt, maxAttempts, provider, model, attemptTimeoutMs, remainingBudgetMs, maxOutputTokens }) => {
        failedSemanticAttempt = attempt;
        await doc.constructor.updateOne({ _id: doc._id, ocrJobId: doc.ocrJobId, correctionJobId: jobId }, { $set: {
          semanticStatus: 'processing', semanticAttempt: attempt, semanticMaxAttempts: maxAttempts, semanticNextRetryAt: null
        }});
        logger.info({ message: 'AI-only correction analysis attempt', feature: 'semantic_corrections',
          submissionId: String(doc._id), provider, model, attempt, maxAttempts,
          maxOutputTokens, attemptTimeoutMs, remainingBudgetMs, jobIdPresent: true, sourceHashMatch: true });
      },
      onRetry: async ({ attempt, maxAttempts, delayMs, code, remainingBudgetMs, nextProvider, nextModel }) => {
        const nextRetryAt = new Date(Date.now() + delayMs);
        await doc.constructor.updateOne({ _id: doc._id, ocrJobId: doc.ocrJobId, correctionJobId: jobId }, { $set: {
          semanticStatus: 'retry_wait', semanticAttempt: attempt, semanticMaxAttempts: maxAttempts, semanticNextRetryAt: nextRetryAt, semanticErrorCode: code
        }});
        logger.info({ message: 'AI-only correction analysis retry scheduled', submissionId: String(doc._id), attempt, maxAttempts, retryDelayMs: delayMs,
          timeoutClassification: code, remainingBudgetMs, nextProvider, nextModel, jobIdPresent: true, sourceHashMatch: true });
      } });
    if (semanticRun.status === 'failed') {
      const error = new Error('All semantic correction chunks failed');
      error.code = semanticRun.diagnostics?.chunking?.errors?.[0]?.code || 'SEMANTIC_ANALYSIS_FAILED';
      error.validationDiagnostics = semanticRun.diagnostics;
      error.attempts = semanticRun.metrics?.attempts || [];
      throw error;
    }
    const raw = semanticRun.corrections || [];
    semanticReturnedCount = semanticRun.diagnostics?.rawCorrectionCount ?? raw.length;
    Object.assign(rejectionReasons, semanticRun.diagnostics?.rejectionReasons || {});
    semanticValidationMs = Number(semanticRun.metrics?.semanticValidationMs || 0);
    const mappingStartedAt = Date.now();
    ai = raw.map((item) => item?.id && item?.source === 'AI' ? item
      : canonical.normalizeCorrection(item, transcript, spans, legend, 'AI')).filter(Boolean);
    semanticMappingMs = Date.now() - mappingStartedAt;
  } catch (err) {
    semanticError = err;
    if (err?.validationDiagnostics) {
      semanticReturnedCount = Number(err.validationDiagnostics.rawCorrectionCount || 0);
      Object.assign(rejectionReasons, err.validationDiagnostics.rejectionReasons || {});
    }
    const errorCode = safeErrorCode(err) || 'SEMANTIC_ANALYSIS_FAILED';
    logger.warn({
      message: 'AI-only correction analysis failure',
      errorCode,
      provider: semanticConfig.provider,
      model: semanticConfig.model,
      attempt: failedSemanticAttempt,
      durationMs: Date.now() - semanticStartedAt,
      httpStatus: Number(err?.httpStatus || err?.status) || null,
      candidateCount: Number.isFinite(Number(err?.candidateCount)) ? Number(err.candidateCount) : null,
      finishReason: typeof err?.finishReason === 'string' ? err.finishReason : null,
      responseTextLength: Number.isFinite(Number(err?.responseTextLength)) ? Number(err.responseTextLength) : null,
      validationStage: typeof err?.validationStage === 'string' ? err.validationStage : null,
      credentialConfigured: getSemanticAIConfigStatus(semanticConfig).credentialConfigured
    });
  }
  const semanticAiMs = Date.now() - semanticStartedAt;
  const providerProducedSomeSemanticOutput = Boolean(semanticRun && (semanticRun.provider || semanticRun.model
    || semanticRun.metrics?.successfulRequestCount > 0));
  const semanticEndedAt = Date.now();
  logger.info({ message: 'Assessment pipeline timing', submissionId: String(doc._id), stage: 'semanticEndedAt',
    timestamp: new Date(semanticEndedAt).toISOString(), correctionSourceHash: hash, durationMs: semanticAiMs,
    providerProducedSomeSemanticOutput,
    correctionCoverageComplete: semanticRun?.coverage?.coverageComplete === true,
    canonicalCorrectionStageSucceeded: !semanticError && semanticRun?.status === 'completed',
    correctionElapsedMs: semanticAiMs, correctionRemainingMs: Math.max(0, execution.correctionDeadlineAt - Date.now()),
    errorCode: safeErrorCode(semanticError) || null });
  const mechanicsResult = await settleHandwritingMechanics(mechanicsCheck, { doc, transcript, spans, legend,
    policy: assessmentPolicy.policy, transcriptComplete: canonicalTranscript.isComplete,
    correctionSucceeded: !semanticError && Boolean(semanticRun), correctionDeadlineAt: execution.correctionDeadlineAt });
  if (!semanticError && mechanicsResult.corrections.length) ai = [...ai, ...mechanicsResult.corrections];
  const mergeStartedAt = Date.now();
  const merged = canonical.mergeCanonicalCorrections({ aiCorrections: ai });
  const bound = evidenceIdentity.bindCorrections(merged.corrections, canonicalTranscript, doc);
  // A free trial is marked on the shown part of its text only. Marks that only the cut made (an unfinished last sentence) are dropped here,
  // before they are stored, counted or scored, so the cut never lowers a score (freeTrialText.withoutCutMarks). Every other submission: unchanged.
  const corrections = doc.freeTrial && !doc.trialFull ? require('./freeTrialText.service').withoutCutMarks(bound, canonicalTranscript.text,
    Math.max(0, Number(doc.trialWords?.total || 0) - Number(doc.trialWords?.shown || 0))) : bound;
  const combinedStatistics = canonical.statistics(corrections);
  const semanticCanonicalFingerprint = canonical.canonicalFingerprint(corrections, hash);
  const canonicalMergeMs = Date.now() - mergeStartedAt;
  const retainedAiIds = new Set(corrections.filter((item) => item.source === 'AI').map((item) => item.id));
  const removedByMerge = ai.filter((item) => !retainedAiIds.has(item.id));
  rejectionReasons.DUPLICATE_OR_CONFLICT = removedByMerge.length;
  const categoryKeys = ['CONTENT', 'ORGANIZATION', 'VOCABULARY', 'GRAMMAR', 'MECHANICS'];
  const zeroCategories = () => Object.fromEntries(categoryKeys.map((key) => [key, 0]));
  const countByCategory = (items) => items.reduce((counts, item) => {
    if (counts[item?.category] !== undefined) counts[item.category] += 1; return counts;
  }, zeroCategories());
  const terminalValidation = semanticRun?.diagnostics || semanticError?.validationDiagnostics || {};
  const returnedByCategory = terminalValidation.returnedByCategory || zeroCategories();
  const acceptedBeforeMergeByCategory = terminalValidation.acceptedByCategory || countByCategory(ai);
  const rejectedByCategory = terminalValidation.rejectedByCategory || zeroCategories();
  const retainedAfterMergeByCategory = countByCategory(corrections.filter((item) => item.source === 'AI'));
  const removedDuringMergeByCategory = countByCategory(removedByMerge);
  const failedStage = safeErrorCode(semanticError);
  const terminalAttempts = semanticRun?.metrics?.attempts || semanticError?.attempts || [];
  const terminalAttempt = terminalAttempts[terminalAttempts.length - 1] || null;
  const gatewayMetrics = semanticRun?.metrics || (semanticError ? {
    ...semanticError.correctionMetrics,
    ...(semanticError.correctionRequestCounts || {}),
    attemptCount: semanticError.attemptCount || terminalAttempts.length,
    timeoutCount: semanticError.timeoutCount
      ?? terminalAttempts.filter((attempt) => attempt.code === 'AI_ATTEMPT_TIMEOUT').length,
    attempts: terminalAttempts,
    semanticProviderMs: semanticError.totalDurationMs || semanticError.durationMs || semanticAiMs,
    finalFailureCode: semanticError.finalFailureCode || terminalAttempt?.code || safeErrorCode(semanticError)
  } : {});
  const rejectionCounts = terminalValidation.rejectionReasons || rejectionReasons;
  const rejectionStageCounts = {
    rejectedBySchema: Number(rejectionCounts.INVALID_SCHEMA || 0) + Number(rejectionCounts.INVALID_SEVERITY || 0),
    rejectedByLegend: Number(rejectionCounts.LEGEND_MISMATCH || 0),
    rejectedByConfidence: Number(rejectionCounts.LOW_CONFIDENCE || 0),
    rejectedByQuoteMatch: Number(rejectionCounts.QUOTE_NOT_FOUND || 0),
    rejectedByOccurrence: Number(rejectionCounts.OCCURRENCE_NOT_FOUND || 0),
    rejectedByGrounding: Number(rejectionCounts.QUOTE_NOT_FOUND || 0) + Number(rejectionCounts.OCCURRENCE_NOT_FOUND || 0),
    rejectedByOcrMapping: Number(rejectionCounts.INVALID_LOCATION || 0),
    removedAsExactDuplicate: Number(merged.diagnostics?.exactDuplicates || 0),
    removedAsOverlapDuplicate: Number(merged.diagnostics?.overlapDuplicates || 0)
  };
  const persistedSemanticMetrics = { ...gatewayMetrics, semanticQueueWaitMs: null, semanticValidationMs, semanticMappingMs,
    assessmentDeadlineMs: assessmentDeadlineAt, correctionStageBudgetMs: execution.correctionStageBudgetMs,
    rubricReservedBudgetMs: execution.rubricReservedBudgetMs,
    correctionElapsedMs: semanticAiMs, correctionRemainingMs: Math.max(0, execution.correctionDeadlineAt - Date.now()),
    providerProducedSomeSemanticOutput,
    correctionCoverageComplete: semanticRun?.coverage?.coverageComplete === true,
    canonicalCorrectionStageSucceeded: !semanticError && semanticRun?.status === 'completed',
    assessmentModel: semanticConfig.model, policyHash: assessmentPolicy.policyHash,
    correctionPromptVersion: correctionContract().promptVersion, correctionSchemaVersion: correctionContract().schemaVersion,
    rubricPromptVersion: semanticRubricAssessment.contractVersions().promptVersion, rubricSchemaVersion: semanticRubricAssessment.SCHEMA_VERSION,
    reviewedCategories: terminalValidation.reviewedCategories || [],
    baseReviewCoverage: terminalValidation.baseReviewCoverage || {},
    coverageRepairCategories: terminalValidation.coverageRepairCategories || [],
    qualityAuditCategories: terminalValidation.qualityAuditCategories || [],
    qualityAuditStatus: terminalValidation.qualityAuditStatus || 'not_required',
    coverageRepairStatus: terminalValidation.coverageRepairStatus || 'not_required',
    categoryAudit: terminalValidation.categoryAudit || null,
    categoryReviewStatus: terminalValidation.categoryReviewStatus || null,
    validationDiagnostics: semanticRun?.diagnostics || semanticError?.validationDiagnostics || null,
    canonicalMergeMs, mergeDiagnostics: merged.diagnostics,
    coverage: semanticRun?.coverage || { complete: false, coverageComplete: false,
      totalChunks: 0, successfulChunks: 0, failedChunks: 0, structuralPassStatus: 'failed',
      sourceHashMatches: false, expectedTextRangesCovered: false, finalMergeCompleted: true,
      categoryCoverageComplete: { CONTENT: false, ORGANIZATION: false, VOCABULARY: false,
        GRAMMAR: false, MECHANICS: false } },
    rawCorrectionCount: semanticReturnedCount, acceptedCorrectionCount: ai.length - rejectionReasons.DUPLICATE_OR_CONFLICT,
    rejectedCorrectionCount: Object.values(rejectionReasons).reduce((sum, count) => sum + count, 0), rejectionReasons,
    returnedByCategory, acceptedByCategory: acceptedBeforeMergeByCategory, rejectedByCategory,
    rejectionReasonsByCategory: terminalValidation.rejectionReasonsByCategory || {},
    symbolReviewCoverage: terminalValidation.symbolReviewCoverage || null,
    allCategoriesReviewed: terminalValidation.allCategoriesReviewed === true,
    totalExpectedSymbols: Number(terminalValidation.totalExpectedSymbols || 0),
    totalReceivedUniqueSymbols: Number(terminalValidation.totalReceivedUniqueSymbols || 0),
    incompleteReviewCategories: Array.isArray(terminalValidation.incompleteReviewCategories)
      ? terminalValidation.incompleteReviewCategories : [],
    retainedAfterMergeByCategory, removedDuringMergeByCategory, persistedByCategory: retainedAfterMergeByCategory,
    canonicalCounts: combinedStatistics,
    categoryRemapCount: Number(terminalValidation.categoryRemapCount || 0),
    duplicateCount: Number(merged.diagnostics?.duplicateCount || 0),
    conflictCount: Number(merged.diagnostics?.conflictCount || 0),
    semanticCanonicalFingerprint,
    ...rejectionStageCounts };
  if (retryJobId && (semanticError || !['completed', 'partial'].includes(semanticRun?.status))) {
    // The retry failed too: the earlier result stays exactly as it was. The page offers the visible retry while it is allowed.
    await doc.constructor.updateOne({ _id: doc._id, 'correctionRetry.jobId': retryJobId }, { $set: { 'correctionRetry.status': 'failed',
      'correctionRetry.finishedAt': new Date(), 'correctionRetry.lastErrorCode': safeErrorCode(semanticError) || 'SEMANTIC_ANALYSIS_FAILED' } });
    logger.warn({ event: 'correction_stage_retry_finished', submissionId: String(doc._id), outcome: 'failed', errorCode: safeErrorCode(semanticError) || null,
      durationMs: Date.now() - totalStartedAt });
    return { reused: false, correctionOnly: true, semanticSucceeded: false, correctionsAvailable: false, errorCode: safeErrorCode(semanticError) || 'SEMANTIC_ANALYSIS_FAILED' };
  }
  const priorSemanticMetrics = retryJobId ? (doc.semanticMetrics?.toObject?.() || doc.semanticMetrics || {}) : {};
  const finalWrite = await doc.constructor.updateOne(retryJobId
    // Only over the failed state the retry was claimed from: anything newer (an upload, a regeneration, a re-OCR) wins.
    ? { _id: doc._id, ocrJobId: doc.ocrJobId, correctionSourceHash: hash, semanticStatus: 'failed', correctionStatus: 'partial',
      'correctionRetry.jobId': retryJobId }
    : { _id: doc._id, ocrJobId: doc.ocrJobId, correctionJobId: jobId }, { $set: {
    ...(retryJobId ? { 'correctionRetry.status': 'completed', 'correctionRetry.finishedAt': new Date() } : {}),
    writingCorrections: corrections, correctionStatistics: combinedStatistics, correctionSourceHash: hash,
    ...(mechanicsResult.summary ? { handwritingMechanicsCheck: mechanicsResult.summary } : {}),
    correctionOcrJobId: doc.ocrJobId || null, correctionOcrEvidenceHash: evidenceIdentity.ocrEvidenceHash(canonicalTranscript, doc),
    correctionGenerationConfig: { provider: semanticRun?.provider || terminalAttempt?.provider || semanticConfig.provider,
      model: semanticRun?.model || terminalAttempt?.model || semanticConfig.model,
      chain: (semanticConfig.chain || []).map(entry => ({ provider: entry.provider, model: entry.model })),
      temperature: require('./aiGateway.service').isStrictCorrectionModel(semanticConfig.model) ? null : 0,
      reasoningEffort: semanticConfig.thinkingLevel, topP: null, seed: null, responseFormat: semanticConfig.responseFormat,
      promptVersion: correctionContract().promptVersion, schemaVersion: correctionContract().schemaVersion,
      coordinatorVersion: semanticCoordinator.VERSION, policyHash: assessmentPolicy.policyHash,
      contextHash: correctionContextHash(assignment),
      reviewIdentity: buildCorrectionReviewIdentity({ assignment, policy: assessmentPolicy.policy,
        model: semanticRun?.model || terminalAttempt?.model || semanticConfig.model }) },
    correctionVersion: canonical.VERSION, correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
    correctionStatus: failedStage || semanticRun?.status === 'partial' ? 'partial' : 'completed',
    correctionError: failedStage || (semanticRun?.status === 'partial' ? 'SEMANTIC_CHUNK_PARTIAL' : null),
    correctionUpdatedAt: new Date(), semanticStatus: semanticError ? 'failed' : semanticRun?.status === 'partial' ? 'partial' : 'completed',
    semanticNextRetryAt: null, semanticErrorCode: safeErrorCode(semanticError) || null,
    semanticProvider: semanticRun?.provider || terminalAttempt?.provider || semanticConfig.provider,
    semanticModel: semanticRun?.model || terminalAttempt?.model || semanticConfig.model,
    semanticPromptVersion: correctionContract().promptVersion,
    correctionLegendSource: legend.source,
    correctionLegendVersion: legend.version, correctionLegendContentHash: legend.contentHash,
    deductionPolicyVersion: canonical.DEDUCTION_POLICY_VERSION,
    // A retry keeps the first run's evaluation timings and rubric diagnostics: only the correction-stage metrics are replaced.
    semanticMetrics: retryJobId ? { ...priorSemanticMetrics, ...persistedSemanticMetrics, correctionRetry: { trigger: doc.correctionRetry?.trigger || null } }
      : persistedSemanticMetrics
  }});
  if (!finalWrite.modifiedCount) {
    semanticMetrics.increment('semanticJobsSuperseded');
    logger.info({ message: 'Canonical correction job superseded before final persistence', submissionId: String(doc._id), stage: 'finalCorrectionsPersisted', persisted: false });
    return;
  }
  const totalCorrectionsMs = Date.now() - totalStartedAt;
  logger.info({ message: 'Assessment pipeline timing', submissionId: String(doc._id), stage: 'correctionsReadyAt',
    timestamp: new Date().toISOString(), durationMs: totalCorrectionsMs,
    provider: semanticRun?.provider || terminalAttempt?.provider || semanticConfig.provider,
    model: semanticRun?.model || terminalAttempt?.model || semanticConfig.model,
    fallbackCount: (gatewayMetrics.attempts || []).filter((attempt) => Number(attempt.fallbackIndex || 0) > 0).length,
    truncationCount: Number(semanticRun?.metrics?.truncationCount || 0),
    chunkCount: Number(semanticRun?.metrics?.chunkCount || semanticRun?.coverage?.totalChunks || 0) });
  logger.info({ message: 'Canonical correction stage', submissionId: String(doc._id),
    stage: semanticError ? 'aiOnlyFailed' : 'aiOnlyCompleted', durationMs: semanticAiMs,
    ocrJobId: doc.ocrJobId || null, correctionSourceHash: hash,
    semanticProvider: semanticRun?.provider || terminalAttempt?.provider || semanticConfig.provider,
    semanticModel: semanticRun?.model || terminalAttempt?.model || semanticConfig.model,
    fallbackIndex: Number.isInteger(terminalAttempt?.fallbackIndex) ? terminalAttempt.fallbackIndex : null,
    attemptCount: gatewayMetrics.attemptCount || 0, timeoutCount: gatewayMetrics.timeoutCount || 0,
    temperature: semanticConfig.temperature, promptVersion: correctionContract().promptVersion,
    schemaVersion: correctionContract().schemaVersion,
    promptInputTokenEstimate: semanticRun?.metrics?.promptInputTokenEstimate || null,
    outputTokenCount: semanticRun?.metrics?.outputTokenCount || null,
    semanticReturnedCount, semanticAcceptedCount: persistedSemanticMetrics.acceptedCorrectionCount,
    semanticRejectedCount: persistedSemanticMetrics.rejectedCorrectionCount, rejectionReasons, errorCode: failedStage });
  logger.info({ message: 'AI-only correction completion summary', submissionId: String(doc._id),
    provider: semanticRun?.provider || terminalAttempt?.provider || semanticConfig.provider,
    model: semanticRun?.model || terminalAttempt?.model || semanticConfig.model,
    attemptCount: gatewayMetrics.attemptCount || 0, rawCorrectionCount: semanticReturnedCount,
    acceptedCorrectionCount: persistedSemanticMetrics.acceptedCorrectionCount,
    rejectedCorrectionCount: persistedSemanticMetrics.rejectedCorrectionCount,
    returnedByCategory, acceptedByCategory: acceptedBeforeMergeByCategory, rejectedByCategory,
    rejectionReasonsByCategory: persistedSemanticMetrics.rejectionReasonsByCategory,
    retainedAfterMergeByCategory, removedDuringMergeByCategory, mergeDiagnostics: merged.diagnostics,
    semanticStatus: semanticError ? 'failed' : semanticRun?.status || 'completed',
    coverageComplete: semanticRun?.coverage?.coverageComplete === true,
    totalChunks: Number(semanticRun?.coverage?.totalChunks || 0),
    successfulChunks: Number(semanticRun?.coverage?.successfulChunks || 0),
    failedChunks: Number(semanticRun?.coverage?.failedChunks || 0),
    structuralPassStatus: semanticRun?.coverage?.structuralPassStatus || 'failed',
    canonicalCounts: combinedStatistics,
    categoryRemapCount: persistedSemanticMetrics.categoryRemapCount,
    duplicateCount: persistedSemanticMetrics.duplicateCount,
    conflictCount: persistedSemanticMetrics.conflictCount,
    semanticCanonicalFingerprint,
    durationMs: semanticAiMs });
  logger.info({ message: 'Canonical correction stage', submissionId: String(doc._id), stage: 'finalCorrectionsPersisted',
    aiOnlyCount: ai.length, totalCount: corrections.length });
  if (retryJobId) {
    // Correction stage only: the score, the detailed feedback and the credit stay as the first run left them.
    logger.info({ event: 'correction_stage_retry_finished', submissionId: String(doc._id), outcome: semanticRun?.status || 'completed',
      correctionCount: corrections.length, durationMs: Date.now() - totalStartedAt });
    return { reused: false, correctionOnly: true, semanticSucceeded: semanticRun?.status === 'completed', correctionsAvailable: true,
      correctionsCompleteness: semanticRun?.status || 'complete' };
  }
  let evaluationMs = 0; let detailedFeedbackMs = 0; let holisticCorrectionCoverageMismatch = false;
  let holisticCorrectionCoverageMismatchCategories = [];
  let rubricConcernCategories = []; let categoryCoverageDisagreements = []; let preparedRubricAttemptCount = 0;
  let rubricSucceeded = false; let detailedFeedbackFresh = false;
  {
    const evaluationStartedAt = Date.now();
    const preparedRubric = await prepareRubric();
    preparedRubricAttemptCount = Number(preparedRubric.value?.semantic?.metrics?.attemptCount
      || preparedRubric.value?.semantic?.metrics?.attempts?.length
      || preparedRubric.reason?.attemptCount || preparedRubric.reason?.attempts?.length || 0);
    logger.info({ message: 'Canonical correction stage', submissionId: String(doc._id), stage: 'evaluationStarted',
      providerProducedSomeSemanticOutput,
      correctionCoverageComplete: semanticRun?.coverage?.coverageComplete === true,
      canonicalCorrectionStageSucceeded: !semanticError && semanticRun?.status === 'completed', correctionsAvailable: !semanticError,
      preparedRubricAvailable: preparedRubric.status === 'fulfilled', preparedRubricStatus: preparedRubric.status,
      preparedRubricProvider: preparedRubric.value?.semantic?.provider || null,
      preparedRubricModel: preparedRubric.value?.semantic?.model || null,
      rubricAttempted: preparedRubricAttemptCount > 0, rubricAttemptCount: preparedRubricAttemptCount,
      rubricRemainingBudgetAtStart });
    const refreshed = await doc.constructor.findById(doc._id);
    const correctionCoverageComplete = !semanticError
      && semanticRun?.status === 'completed'
      && semanticRun?.coverage?.coverageComplete === true
      && Number(semanticRun?.coverage?.failedChunks) === 0
      && ['completed', 'not_required'].includes(semanticRun?.coverage?.structuralPassStatus);
    const evaluationResult = refreshed ? await canonicalEvaluation.generate({ submission: refreshed, assignment,
      prelockedJobId: jobId, allowDegradedCorrections: !correctionCoverageComplete, assessmentPolicy,
      preparedRubricRequired: true, preparedRubricAttempted: true, deadlineAt: assessmentDeadlineAt,
      preparedRubricAssessment: preparedRubric.status === 'fulfilled' ? preparedRubric.value : { error: preparedRubric.reason } }) : null;
    evaluationMs = Date.now() - evaluationStartedAt;
    detailedFeedbackMs = Number(evaluationResult?.timings?.detailedFeedbackMs || 0);
    rubricSucceeded = evaluationResult?.rubricSucceeded === true;
    detailedFeedbackFresh = evaluationResult?.detailedFeedbackFresh === true;
    rubricConcernCategories = evaluationResult?.rubricConcernCategories || [];
    categoryCoverageDisagreements = evaluationResult?.categoryCoverageDisagreements || [];
    holisticCorrectionCoverageMismatchCategories = holisticCoverageMismatchCategories(
      evaluationResult?.categoryScores, combinedStatistics);
    holisticCorrectionCoverageMismatch = holisticCorrectionCoverageMismatchCategories.length > 0;
    const evaluationStage = ['completed', 'partial'].includes(evaluationResult?.status) ? 'evaluationSucceeded'
      : evaluationResult?.status === 'failed' ? 'evaluationFailed'
      : evaluationResult?.status === 'reused' ? 'evaluationReused' : 'evaluationSuperseded';
    logger.info({ message: 'Canonical correction stage', submissionId: String(doc._id), stage: evaluationStage, durationMs: evaluationMs,
      ocrJobId: doc.ocrJobId || null, correctionSourceHash: hash,
      provider: evaluationResult?.provider || null, model: evaluationResult?.model || null,
      attemptCount: Array.isArray(evaluationResult?.attempts) ? evaluationResult.attempts.length : 0,
      fallbackIndex: Array.isArray(evaluationResult?.attempts) && evaluationResult.attempts.length
        ? evaluationResult.attempts[evaluationResult.attempts.length - 1].fallbackIndex : null,
      categoryScores: evaluationResult?.categoryScores
        ? Object.fromEntries(Object.entries(evaluationResult.categoryScores).map(([key, value]) => [key, value.score])) : null,
      overallScore: evaluationResult?.overallScore ?? null,
      promptVersion: semanticRubricAssessment.contractVersions().promptVersion,
      schemaVersion: semanticRubricAssessment.SCHEMA_VERSION,
      errorCode: evaluationResult?.errorCode || null });
  }
  logger.debug({ message: 'Canonical correction analysis completed', submissionId: String(doc._id),
    fileCount: Array.isArray(doc.files) ? doc.files.length : (doc.file ? 1 : 0), ocrPageCount: canonicalTranscript.pages.length,
    pageFileIds: canonicalTranscript.pages.map((page) => page.fileId), pageTextLengths: canonicalTranscript.pages.map((page) => page.text.length),
    combinedTranscriptLength: transcript.length, correctionSourceHash: hash,
    correctionCounts: canonical.statistics(corrections), sourceCounts: { AI: ai.length } });
  logger.info({ message: 'Submission analysis timing', submissionId: String(doc._id), stages: {
    canonicalTranscriptMs: semanticStartedAt - totalStartedAt,
    semanticRequestBuildMs: semanticRun?.metrics?.semanticRequestBuildMs || 0,
    semanticProviderConnectMs: semanticRun?.metrics?.semanticProviderConnectMs ?? null,
    semanticTimeToFirstByteMs: semanticRun?.metrics?.semanticTimeToFirstByteMs ?? null,
    semanticProviderMs: semanticRun?.metrics?.semanticProviderMs || semanticAiMs,
    semanticParseMs: semanticRun?.metrics?.semanticParseMs || 0, semanticValidationMs, semanticMappingMs, canonicalMergeMs,
    semanticAiMs, evaluationMs, detailedFeedbackMs,
    totalCorrectionsMs, totalResultReadyMs: Date.now() - totalStartedAt
  }});
  const totalResultReadyMs = Date.now() - totalStartedAt;
  const sourcePerformance=(doc.ocrPages||[]).map(p=>p.sourceVerificationSummary?.performance).filter(Boolean);
  const sourceTotal=key=>sourcePerformance.reduce((sum,p)=>sum+(Number(p[key])||0),0);
  const attempts=accounting.snapshot();
  const performance={...attempts,sourcePreflightMs:sourceTotal('preflightSourceMs'),preflightSourceMs:sourceTotal('preflightSourceMs'),sourceReuseMs:sourceTotal('sourceReuseMs'),geometryMs:sourceTotal('geometryMs'),
    correctionPromptTokens:gatewayMetrics.requestInputTokenEstimate||null,correctionRequestedOutputTokens:gatewayMetrics.requestedOutputTokenBudget||null,
    correctionPromptInputTokens:gatewayMetrics.requestInputTokenEstimate||null,
    correctionSchemaEstimatedTokens:gatewayMetrics.promptTokenProfile?.responseSchemaTokens||null,
    correctionValidationMs:gatewayMetrics.correctionValidationMs??null,correctionGroundingMs:gatewayMetrics.correctionGroundingMs??null,
    correctionAcceptedCount:semanticRun?.corrections?.length||0,
    correctionRejectedCount:semanticRun?.diagnostics?.rejectedCorrectionCount||0,
    reviewedCategories:semanticRun?.diagnostics?.reviewedCategories||[],categoryCoverageComplete:semanticRun?.diagnostics?.categoryCoverageComplete||{},
    primaryOutcome:gatewayMetrics.correctionPrimaryOutcome||failedStage||'completed',
    recoveryUsed:Number(gatewayMetrics.recoveryRequestCount||0)>0,recoveryStrategy:gatewayMetrics.correctionRecoveryStrategy||'none',
    recoveryProviderMs:Number(gatewayMetrics.correctionRecoveryMs)||0,
    totalCorrectionStageMs:semanticAiMs,
    correctionPrimaryOutcome:gatewayMetrics.correctionPrimaryOutcome||failedStage||'completed',
    correctionRecoveryStrategy:gatewayMetrics.correctionRecoveryStrategy||'none',correctionRecoveryOutcome:gatewayMetrics.correctionRecoveryOutcome||'not_required',
    correctionPrimaryMs:Number(gatewayMetrics.correctionPrimaryMs)||0,correctionRecoveryMs:Number(gatewayMetrics.correctionRecoveryMs)||0,
    coverageRepairMs:Number(gatewayMetrics.coverageRepairMs)||0,qualityAuditMs:Number(gatewayMetrics.qualityAuditMs)||0,
    rubricMs:Math.max(0,evaluationMs-detailedFeedbackMs),rubricProviderAttempts:attempts.rubricAssessmentCalls,
    rubricDesignerAttempts:attempts.rubricDesignerCalls,feedbackBuildMs:detailedFeedbackMs,totalResultReadyMs,
    totalAssessmentMs:totalResultReadyMs+sourceTotal('sourceMs')+sourceTotal('geometryMs'),providerCallCount:attempts.totalProviderAttempts};
  logger.info({ message: 'Canonical evaluation timing', submissionId: String(doc._id),
    stage: 'correction_end', attemptNumber: null,
    provider: semanticRun?.provider || terminalAttempt?.provider || semanticConfig.provider,
    model: semanticRun?.model || terminalAttempt?.model || semanticConfig.model,
    errorCode: failedStage || null, durationMs: totalResultReadyMs });
  await doc.constructor.updateOne({ _id: doc._id, ocrJobId: doc.ocrJobId, correctionJobId: jobId }, { $set: {
    semanticMetrics: { ...persistedSemanticMetrics, evaluationMs, detailedFeedbackMs,
      rubricRemainingBudgetAtStart,
      rubricAttempted: (preparedRubricAttemptCount || 0) > 0, rubricAttemptCount: preparedRubricAttemptCount,
      rubricSucceeded, detailedFeedbackFresh, performance,
      rubricConcernCategories, categoryCoverageDisagreements,
      totalCorrectionsMs, totalResultReadyMs, holisticCorrectionCoverageMismatch,
      holisticCorrectionCoverageMismatchCategories,
      rubricDeductionWithZeroCorrectionsByCategory: holisticCorrectionCoverageMismatchCategories }
  }}).catch(() => {});
  logger.info({ event: accounting.worker()?'assessment_result_ready':'assessment_execution_summary', submissionId: String(doc._id),
    ...performance,assessmentProvider:semanticRun?.provider||semanticConfig.provider,assessmentModel:semanticConfig.model,
    routingMode: gatewayMetrics.mode || null, routingReason: gatewayMetrics.routingReason || null,
    assessmentDeadlineMs: assessmentDeadlineAt, correctionStageBudgetMs: execution.correctionStageBudgetMs,
    rubricReservedBudgetMs: execution.rubricReservedBudgetMs, correctionElapsedMs: semanticAiMs,
    correctionRemainingMs: persistedSemanticMetrics.correctionRemainingMs,
    mainCorrectionRequestCount: Number(gatewayMetrics.mainCorrectionRequestCount || 0),
    structuralRequestCount: Number(gatewayMetrics.structuralRequestCount || 0),
    auditRequestCount: Number(gatewayMetrics.auditRequestCount || 0),
    recoveryRequestCount: Number(gatewayMetrics.recoveryRequestCount || 0),
    providerProducedSomeSemanticOutput, correctionCoverageComplete: persistedSemanticMetrics.correctionCoverageComplete,
    canonicalCorrectionStageSucceeded: persistedSemanticMetrics.canonicalCorrectionStageSucceeded,
    baseReviewCoverage: persistedSemanticMetrics.baseReviewCoverage,
    coverageRepairCategories: persistedSemanticMetrics.coverageRepairCategories,
    qualityAuditCategories: persistedSemanticMetrics.qualityAuditCategories,
    qualityAuditStatus: persistedSemanticMetrics.qualityAuditStatus,
    coverageRepairStatus: persistedSemanticMetrics.coverageRepairStatus,
    categoryCoverageComplete: persistedSemanticMetrics.coverage.categoryCoverageComplete,
    categoryReviewStatus: persistedSemanticMetrics.categoryReviewStatus,
    semanticStatus: semanticError ? 'failed' : semanticRun?.status,
    rubricSucceeded, detailedFeedbackFresh,
    rubricAttempted: preparedRubricAttemptCount > 0, rubricAttemptCount: preparedRubricAttemptCount,
    rubricRemainingBudgetAtStart });
  if (process.env.NODE_ENV !== 'production') logger.info({ event: 'assessment_review_summary',
    assessmentModel: semanticConfig.model, policyHash: assessmentPolicy.policyHash,
    correctionPromptVersion: correctionContract().promptVersion, correctionSchemaVersion: correctionContract().schemaVersion,
    rubricPromptVersion: semanticRubricAssessment.contractVersions().promptVersion, rubricSchemaVersion: semanticRubricAssessment.SCHEMA_VERSION,
    reviewedCategories: persistedSemanticMetrics.reviewedCategories, returnedByCategory,
    acceptedByCategory: retainedAfterMergeByCategory, rejectedByCategory,
    categoryCoverageComplete: persistedSemanticMetrics.coverage.categoryCoverageComplete,
    structuralPassStatus: persistedSemanticMetrics.coverage.structuralPassStatus,
    categoryAudit: persistedSemanticMetrics.categoryAudit, rubricConcernCategories, categoryCoverageDisagreements });
  // One automatic correction-only retry when the correction stage failed for a reason a retry can fix. It runs after this analysis is complete,
  // never during it, and it cannot change the score or charge again (correctionStageRetry.service.js).
  // Not for a free trial's preview: it is marked once and never paid for again.
  if (semanticError && (!doc.freeTrial || doc.trialFull)) await require('./correctionStageRetry.service').scheduleAutomatic(doc.constructor, doc._id, semanticError).catch(() => {});
  return { reused: false, semanticSourceKey, semanticSucceeded: !semanticError && semanticRun?.status === 'completed',
    correctionsAvailable: !semanticError, correctionsCompleteness: semanticError ? 'none' : semanticRun?.status || 'complete',
    semanticMetrics: semanticRun?.metrics || null };
}

function buildSemanticSourceKey(baseSourceKey, env = process.env) {
  return crypto.createHash('sha256').update(JSON.stringify({ baseSourceKey,
    coordinatorVersion: semanticCoordinator.VERSION, chunking: semanticCoordinator.config(env),
    capabilities: executionPolicy.modelCapabilities(require('./aiGateway.service').correctionModel(env), env) })).digest('hex');
}

module.exports = { wordsFromSubmission, orderedPageIdentity, buildCorrectionSourceHash, plannedSemanticAttempts, correctionSourceKind,
  buildCorrectionReviewIdentity, correctionContextHash, correctionReviewChange,
  buildSemanticSourceKey, hasHolisticCoverageMismatch, holisticCoverageMismatchCategories,
  blockEvaluationAfterCorrectionFailure, generateAndPersist, safePersistenceError };
