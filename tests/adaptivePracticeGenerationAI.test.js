'use strict';

const service = require('../src/services/adaptivePracticeGenerationAI.service');
const adaptive = require('../src/services/adaptivePractice.service');
const wireSchema = require('../src/services/adaptivePracticeWireSchema.service');
const { buildAdaptiveEvidenceCandidates } = require('../src/utils/adaptivePracticeEvidenceCandidates');

// Adaptive practice uses the assessment configuration: one model (ASSESSMENT_AI_MODEL, Gemini by default), no fallbacks.
const env = {
  ASSESSMENT_AI_ATTEMPT_TIMEOUT_MS: '60000', ASSESSMENT_AI_TOTAL_BUDGET_MS: '120000',
  ASSESSMENT_AI_PRIMARY_RETRIES: '0', ASSESSMENT_AI_RETRY_DELAY_MS: '0',
  ADAPTIVE_PRACTICE_AI_MAX_OUTPUT_TOKENS: '4000',
  OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: 'https://router.test/v1'
};
const GEMINI = 'google/gemini-3.8-flash';

function response(payload, status = 200) {
  return { ok: status < 400, status, headers: { get: () => null }, text: async () => JSON.stringify(payload) };
}

describe('Adaptive Practice generation assessment transport', () => {
  it('uses the assessment model (Gemini by default) through OpenRouter JSON mode', async () => {
    const fetchImpl = jest.fn(async () => response({ choices: [{ finish_reason: 'stop', message: { content: '{"activities":[]}' } }] }));
    const result = await service.generate([], { env, fetchImpl });
    expect(result.content).toBe('{"activities":[]}');
    const [url, options] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://router.test/v1/chat/completions');
    const body = JSON.parse(options.body);
    expect(body.model).toBe(GEMINI);
    expect(body.response_format).toEqual({ type: 'json_object' });
  });

  it('uses a bounded 6000-token default when the feature limit is absent', () => {
    const withoutLimit = { ...env };
    delete withoutLimit.ADAPTIVE_PRACTICE_AI_MAX_OUTPUT_TOKENS;
    expect(service.config(withoutLimit).maxOutputTokens).toBe(6000);
  });

  it.each([
    [{ choices: [] }],
    [{ choices: [{ finish_reason: 'length', message: { content: '{"activities":[' } }] }]
  ])('exhausts the configured chain for unusable output', async (payload) => {
    await expect(service.generate([], { env, fetchImpl: async () => response(payload) }))
      .rejects.toMatchObject({ code: 'AI_CHAIN_EXHAUSTED' });
  });

  it('a 429 goes to no other model: the assessment chain is one model, with no retry when retries are 0', async () => {
    const fetchImpl = jest.fn(async () => response({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }, 429));
    await expect(service.generate([], { env, fetchImpl })).rejects.toMatchObject({ code: 'AI_CHAIN_EXHAUSTED' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).model).toBe(GEMINI);
  });

  it('sends a flat strict adaptive schema accepted by the OpenRouter request builder', async () => {
    const targets = adaptive.buildTargets([
      { id: 'CONTENT', category: 'Task Achievement', percentage: 40 },
      { id: 'GRAMMAR', category: 'Grammar', percentage: 40 },
      { id: 'VOCABULARY', category: 'Lexical Resource', percentage: 40 }
    ]);
    const evidenceCandidates = buildAdaptiveEvidenceCandidates('This is canonical student writing.');
    const schema = adaptive.activitySchema(targets, evidenceCandidates);
    const unsupported = new Set(['oneOf', 'anyOf', 'allOf', 'if', 'then', 'else', '$ref', 'default', 'nullable']);
    const inspect = (value) => {
      if (!value || typeof value !== 'object') return;
      expect(Object.keys(value).filter((key) => unsupported.has(key))).toEqual([]);
      if (value.type === 'object' && value.properties) {
        expect(value.additionalProperties).toBe(false);
        expect(new Set(value.required)).toEqual(new Set(Object.keys(value.properties)));
      }
      Object.values(value).forEach(inspect);
    };
    inspect(schema);

    const fetchImpl = jest.fn(async () => response({ choices: [{ finish_reason: 'stop', message: { content: '{"activities":[]}' } }] }));
    await service.generate([], { env, fetchImpl, responseSchema: schema, validate: JSON.parse });
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.model).toBe(GEMINI);
    // Gemini gets the generation-only projection of the same flat strict schema (see adaptivePracticeWireSchema.test.js).
    expect(body.response_format).toEqual({ type: 'json_schema', json_schema: {
      name: 'adaptive_practice_activities', strict: true, schema: wireSchema.generationSchema(schema)
    } });
    inspect(body.response_format.json_schema.schema);
    const item = schema.properties.activities.items;
    expect(item.properties.evidenceId.enum).toEqual(['e1']);
    expect(item.properties.evidence).toBeUndefined();
    expect(item.required).toEqual(expect.arrayContaining(['evidenceId', 'questions']));
    expect(item.properties.questions).toMatchObject({ minItems: 1, maxItems: 3 });
    const question = item.properties.questions.items;
    expect(question.required).toEqual(expect.arrayContaining(['questionType', 'options', 'correctOptionId', 'acceptedAnswers']));
    expect(question.properties.options.minItems).toBe(0);
    expect(question.properties.acceptedAnswers.minItems).toBe(0);
  });
});
