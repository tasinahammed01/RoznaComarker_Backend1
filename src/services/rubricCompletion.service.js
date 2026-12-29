'use strict';

const { runSemanticCompletion, getSemanticAIConfigStatus } = require('./semanticAIClient.service');
const { getRubricAiConfig } = require('./rubricAiConfig.service');
const { repairAiRubric } = require('../utils/aiRubricRepair');
const { normalizeRubricDesignerPayload } = require('../utils/rubricNormalizer');
const logger = require('../utils/logger');
const { RUBRIC_SCHEMA, IMPORTED_RUBRIC_SCHEMA } = require('./structuredOutputSchemas.service');
const { validateAssignmentRubricInput } = require('./assignmentRubric.service');
const wireSchema = require('./adaptivePracticeWireSchema.service');

class RubricCompletionError extends Error {
  constructor(code, statusCode, message, metadata = {}) { super(message); this.code = code; this.statusCode = statusCode; Object.assign(this, metadata); }
}

function validateRubric(value) {
  const rubric = normalizeRubricDesignerPayload(value);
  if (!rubric || typeof rubric.title !== 'string' || !rubric.title.trim()
    || !Array.isArray(rubric.levels) || rubric.levels.length < 3 || rubric.levels.length > 5
    || !Array.isArray(rubric.criteria) || rubric.criteria.length < 3 || rubric.criteria.length > 10) return null;
  if (rubric.totalPoints !== 100) return null;
  if (!rubric.levels.every((level) => level && typeof level.title === 'string' && level.title.trim()
    && Number.isInteger(level.maxPoints) && level.maxPoints >= 0 && level.maxPoints <= 100)) return null;
  const levelTitles = rubric.levels.map((level) => level.title.trim().toLowerCase());
  if (new Set(levelTitles).size !== levelTitles.length || rubric.levels[0].maxPoints !== 100
    || rubric.levels.some((level, index) => index > 0 && level.maxPoints >= rubric.levels[index - 1].maxPoints)) return null;
  if (!rubric.criteria.every((criterion) => criterion && typeof criterion.title === 'string' && criterion.title.trim()
    && Number.isInteger(criterion.weight) && criterion.weight > 0
    && Array.isArray(criterion.cells) && criterion.cells.length === rubric.levels.length
    && criterion.cells.every((cell) => typeof cell === 'string' && cell.trim()))) return null;
  const criterionTitles = rubric.criteria.map((criterion) => criterion.title.trim().toLowerCase());
  if (new Set(criterionTitles).size !== criterionTitles.length
    || rubric.criteria.reduce((sum, criterion) => sum + criterion.weight, 0) !== 100) return null;
  return rubric;
}

/**
 * A rubric read from a teacher's document: the same rules as the rubric editor, so its own marks (5, 4, 3...) are kept. The 100-point scale
 * above is only for rubrics the AI writes itself. Weights are not judged here: the caller sets equal ones when the document has none.
 */
function validateImportedRubric(value) {
  const rubric = normalizeRubricDesignerPayload(value);
  if (!rubric || typeof rubric.title !== 'string' || !rubric.levels.every((level) => Number.isInteger(level?.maxPoints))) return null;
  const weighted = { ...rubric, totalPoints: 100, criteria: rubric.criteria.map((criterion) => ({ ...criterion, weight: 100 / rubric.criteria.length })) };
  return validateAssignmentRubricInput(weighted, true).length ? null : rubric;
}

const IMPORT_REPAIR = 'Your rubric cannot be used. Return the full corrected JSON object only. Every criterion needs a different title and exactly one '
  + 'non-empty cell for each level, and every level needs a different title. Keep the marks and the wording of the document.';
// The AI answered, but the answer cannot be used: not an outage.
const UNUSABLE_ANSWER = ['AI_OUTPUT_VALIDATION_FAILED', 'AI_RESPONSE_TRUNCATED'];

function statusFor(error) {
  if (error?.code === 'AI_PROVIDER_NOT_CONFIGURED') return 501;
  if (error?.code === 'AI_PROVIDER_TIMEOUT') return 504;
  if (error?.code === 'HTTP_429') return 429;
  if (['GOOGLE_RESPONSE_EMPTY', 'GOOGLE_RESPONSE_BLOCKED', 'GOOGLE_OUTPUT_TRUNCATED',
    'AI_PROVIDER_RESPONSE_INVALID', 'RUBRIC_RESPONSE_INVALID'].includes(error?.code)) return 422;
  return 502;
}

async function completeRubric({ systemInstruction, userPrompt, assignmentId, submissionId, jobId,
  ocrJobId, sourceHash, caller = 'explicit_rubric_request', purpose = 'rubric_designer', imported = false }, dependencies = {}) {
  const validateResult = imported ? validateImportedRubric : validateRubric;
  const env = dependencies.env || process.env;
  const config = dependencies.config || getRubricAiConfig(env);
  // Gemini refuses the import schema with 400 when it carries its length and item-count limits; validateImportedRubric judges the answer.
  const responseSchema = imported ? wireSchema.forModel(config.chain?.[0]?.model || config.model, IMPORTED_RUBRIC_SCHEMA) : RUBRIC_SCHEMA;
  if (!getSemanticAIConfigStatus(config, env).configured) throw new RubricCompletionError('AI_PROVIDER_NOT_CONFIGURED', 501, 'AI provider not configured');
  const startedAt = Date.now();
  try {
    const parseCandidate = (content) => {
      let parsed = null;
      try { parsed = JSON.parse(String(content || '').trim()); } catch { /* repaired below */ }
      const rubric = repairAiRubric(parsed) || parsed;
      if (!rubric || typeof rubric !== 'object') throw new RubricCompletionError('RUBRIC_RESPONSE_INVALID', 422,
        'Invalid or incomplete JSON rubric returned from AI');
      return rubric;
    };
    const runCompletion = dependencies.runCompletion || runSemanticCompletion;
    let completion = await runCompletion({
      messages: [{ role: 'system', content: systemInstruction }, { role: 'user', content: userPrompt }], config, env,
      fetchImpl: dependencies.fetchImpl || global.fetch, sleepFn: dependencies.sleepFn,
      validate: parseCandidate, feature: 'rubric_completion', responseSchema,
      schemaName: 'rubric_generation', metadata: { assignmentId, submissionId, jobId,
        ocrJobId, sourceHash, caller, purpose }
    });
    let rubric = validateResult(completion.value || parseCandidate(completion.content));
    if (!rubric) {
      const candidate = completion.value || parseCandidate(completion.content);
      const returnedTotal = Array.isArray(candidate.criteria)
        ? candidate.criteria.reduce((sum, item) => sum + (Number(item?.weight) || 0), 0) : 0;
      completion = await runCompletion({
        messages: [{ role: 'system', content: systemInstruction }, { role: 'user', content: userPrompt },
          { role: 'assistant', content: JSON.stringify(candidate) },
          { role: 'user', content: imported ? IMPORT_REPAIR : `Repair the complete rubric. The returned criterion weight total was ${returnedTotal}; weights must total exactly 100. Return the full corrected JSON object only.` }],
        config, env, fetchImpl: dependencies.fetchImpl || global.fetch, sleepFn: dependencies.sleepFn,
        validate: (content) => {
          const repaired = validateResult(parseCandidate(content));
          if (!repaired) throw new RubricCompletionError('RUBRIC_RESPONSE_INVALID', 422,
            'Invalid or incomplete JSON rubric returned from AI');
          return repaired;
        }, feature: 'rubric_completion_repair', responseSchema,
        schemaName: 'rubric_generation', metadata: { assignmentId, submissionId, jobId,
          ocrJobId, sourceHash, caller, purpose }
      });
      rubric = completion.value || validateResult(parseCandidate(completion.content));
    }
    if (!rubric) throw new RubricCompletionError('RUBRIC_RESPONSE_INVALID', 422,
      'Invalid or incomplete JSON rubric returned from AI');
    logger.info({ message: 'Rubric AI completion', provider: completion.provider, model: completion.model,
      attempt: completion.metrics?.attemptCount || 1, durationMs: Date.now() - startedAt, httpStatus: 200,
      finishReason: completion.finishReason || null, candidateCount: completion.candidateCount ?? null,
      responseTextLength: completion.responseTextLength ?? String(completion.content || '').length,
      errorCode: null, assignmentId: assignmentId || null, submissionId: submissionId || null,
      jobId: jobId || null, ocrJobId: ocrJobId || null, sourceHash: sourceHash || null, caller, purpose });
    return rubric;
  } catch (error) {
    const normalized = error instanceof RubricCompletionError ? error
      : imported && UNUSABLE_ANSWER.includes(error?.finalFailureCode) ? new RubricCompletionError('RUBRIC_RESPONSE_INVALID', 422, 'Invalid AI rubric response.')
      : new RubricCompletionError(error?.code || 'RUBRIC_PROVIDER_FAILED', statusFor(error),
        statusFor(error) === 429 ? 'AI quota exceeded. Please try again later.'
          : statusFor(error) === 504 ? 'AI request timed out. Please try again.'
          : statusFor(error) === 422 ? 'Invalid AI rubric response.' : 'AI rubric provider failed.', {
          httpStatus: error?.httpStatus || error?.status || null, finishReason: error?.finishReason || null,
          candidateCount: error?.candidateCount ?? null, responseTextLength: error?.responseTextLength ?? null
        });
    logger.warn({ message: 'Rubric AI completion failed', provider: config.provider, model: config.model,
      attempt: error?.attempt || 0, durationMs: Date.now() - startedAt, httpStatus: normalized.httpStatus || null,
      finishReason: normalized.finishReason || null, candidateCount: normalized.candidateCount ?? null,
      responseTextLength: normalized.responseTextLength ?? null, errorCode: normalized.code,
      assignmentId: assignmentId || null, submissionId: submissionId || null,
      jobId: jobId || null, ocrJobId: ocrJobId || null, sourceHash: sourceHash || null, caller, purpose });
    throw normalized;
  }
}

module.exports = { RubricCompletionError, validateRubric, validateImportedRubric, statusFor, completeRubric };
