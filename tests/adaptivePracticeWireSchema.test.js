'use strict';
// Gemini (Google AI Studio) refuses the full adaptive practice schema with 400 "too many states for serving": every
// length and item-count bound inside the nested arrays multiplies the constraint states. Gemini therefore gets a
// generation-only schema without bounds; the server validator (validateAiResponse) must still reject everything the
// full schema would reject. Synthetic data only; the AI provider is a mocked fetch.
const adaptive = require('../src/services/adaptivePractice.service');
const generationAI = require('../src/services/adaptivePracticeGenerationAI.service');
const wire = require('../src/services/adaptivePracticeWireSchema.service');
const gateway = require('../src/services/aiGateway.service');
const coachPrompt = require('../src/services/speakingCoach/prompt');

const GEMINI = gateway.GEMINI_RUBRIC_MODEL;
const ASTRA = 'openai/gpt-6-astra';
const env = { OPENROUTER_API_KEY: 'test-key', OPENROUTER_BASE_URL: 'https://router.test/v1',
  ASSESSMENT_AI_ATTEMPT_TIMEOUT_MS: '60000', ASSESSMENT_AI_TOTAL_BUDGET_MS: '120000',
  ASSESSMENT_AI_PRIMARY_RETRIES: '0', ASSESSMENT_AI_RETRY_DELAY_MS: '0' };
const SKILLS = [['CONTENT', 'Task Achievement'], ['ORGANIZATION', 'Coherence & Flow'], ['VOCABULARY', 'Lexical Resource'],
  ['GRAMMAR', 'Grammar'], ['MECHANICS', 'Mechanics']];
const BOUND_KEYS = ['minLength', 'maxLength', 'minItems', 'maxItems', 'minimum', 'maximum', 'pattern', 'format'];

const weak = (n) => SKILLS.slice(0, n).map(([id, category]) => ({ id, category, percentage: 40 }));
const evidence = (n = 11) => Array.from({ length: n }, (_, i) => ({ id: `e${i + 1}`, text: `Synthetic sentence number ${i + 1}.` }));
const fullSchema = (n = 5, e = 11) => adaptive.activitySchema(adaptive.buildTargets(weak(n)), evidence(e));
const ok = (content) => ({ ok: true, status: 200, headers: { get: () => null },
  text: async () => JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }) });
const sentSchema = (fetchImpl) => JSON.parse(fetchImpl.mock.calls[0][1].body).response_format.json_schema.schema;

/** Every bound keyword anywhere in a schema, with its path. */
function bounds(schema, path = '$', found = []) {
  if (!schema || typeof schema !== 'object') return found;
  for (const key of BOUND_KEYS) if (schema[key] !== undefined) found.push(`${path}.${key}`);
  for (const [key, value] of Object.entries(schema.properties || {})) bounds(value, `${path}.${key}`, found);
  if (schema.items) bounds(schema.items, `${path}[]`, found);
  return found;
}

// ---- Synthetic outputs ---------------------------------------------------------------------------------------------
const word = (length, letter = 'a') => letter.repeat(length);
/** One valid question of each type; `max` fills every bounded string to its exact limit (the validator must accept it). */
function question(type, { max = false, seed = 'q' } = {}) {
  const t = (limit, short) => (max ? word(limit, seed[0]) : short);
  const base = { questionType: type, task: t(500, 'Choose the best sentence.'), tip: t(400, 'Look at the verb.'),
    checklist: max ? [1, 2, 3, 4, 5].map((i) => word(180, String(i))) : ['Check the verb', 'Check the subject'],
    modelAnswer: t(1000, 'She goes to school.'), explanation: t(1000, 'The subject is singular.'),
    options: [], correctOptionId: '', acceptedAnswers: [], caseSensitive: false };
  if (type === 'mcq') {
    base.options = (max ? [1, 2, 3, 4, 5, 6] : [1, 2]).map((i) => ({ id: max ? word(20, String(i)) : `o${i}`,
      text: max ? word(300, String(i)) : `Option ${i}` }));
    base.correctOptionId = base.options[0].id;
  }
  if (type === 'fill_blank') {
    base.task = max ? `${word(496, seed[0])} ___` : 'She ___ to school.';
    base.acceptedAnswers = max ? Array.from({ length: 10 }, (_, i) => word(200, String.fromCharCode(98 + i))) : ['goes'];
    base.caseSensitive = true;
  }
  return base;
}
function output(n, { max = false } = {}) {
  const targets = adaptive.buildTargets(weak(n));
  const types = ['mcq', 'fill_blank', 'open_response'];
  return { activities: targets.map((target, a) => ({ targetId: target.targetId, skillId: target.skillId,
    category: target.category, title: max ? word(100, 't') : `Practice ${target.category}`,
    description: max ? word(240, 'd') : 'Short synthetic practice.', evidenceId: `e${a + 1}`, difficulty: 'foundational',
    questions: Array.from({ length: target.questionCount }, (_, q) => question(types[(a + q) % 3], { max })) })) };
}
const validate = (value, n) => adaptive.validateAiResponse(JSON.stringify(value), weak(n), evidence());

/** Walks the full schema next to a valid output and yields one output per constraint that breaks only that constraint. */
function* violations(schema, value, path = []) {
  const at = (mutate, label) => ({ label: `${['$', ...path].join('.')} ${label}`, mutate });
  if (schema.type === 'string') {
    if (schema.maxLength !== undefined) yield at((v) => word(schema.maxLength + 1, 'z'), `maxLength ${schema.maxLength}`);
    if (schema.minLength) yield at(() => '', 'minLength');
    if (schema.enum) yield at(() => 'not-an-allowed-value', 'enum');
    yield at(() => 42, 'type string');
  }
  if (schema.type === 'boolean') yield at(() => 'yes', 'type boolean');
  if (schema.type === 'array') {
    if (schema.maxItems !== undefined) {
      yield at((v) => [...v, ...Array.from({ length: schema.maxItems + 1 - v.length }, (_, i) => vary(v[0], i))],
        `maxItems ${schema.maxItems}`);
    }
    if (schema.minItems) yield at((v) => v.slice(0, schema.minItems - 1), `minItems ${schema.minItems}`);
    yield at(() => 'not-an-array', 'type array');
    if (value.length) for (const inner of violations(schema.items, value[0], [...path, 0])) yield inner;
  }
  if (schema.type === 'object') {
    yield at((v) => ({ ...v, unexpectedField: 'x' }), 'additionalProperties');
    for (const key of schema.required) yield at((v) => { const copy = { ...v }; delete copy[key]; return copy; }, `required ${key}`);
    for (const [key, child] of Object.entries(schema.properties)) {
      for (const inner of violations(child, value[key], [...path, key])) yield inner;
    }
  }
}
/** A distinct copy of an array item, so extra items are not refused only as duplicates. */
function vary(item, i) {
  if (typeof item === 'string') return `${item.slice(0, 10)} variant ${i}`;
  if (item && typeof item === 'object' && 'targetId' in item) return { ...item };
  if (item && typeof item === 'object' && 'id' in item) return { id: `x${i}`, text: `Extra option ${i}` };
  return item;
}
function apply(value, path, mutate) {
  if (!path.length) return mutate(value);
  const copy = Array.isArray(value) ? [...value] : { ...value };
  copy[path[0]] = apply(value[path[0]], path.slice(1), mutate);
  return copy;
}

// ---- Tests ---------------------------------------------------------------------------------------------------------
describe('generation-only schema for Gemini', () => {
  test.each([1, 3, 5])('has no length, item-count or number bounds with %i weak skills and 11 evidence excerpts', (n) => {
    const full = fullSchema(n);
    expect(bounds(full)).toHaveLength(30);                  // 30 bound keywords in the template, repeated per array item
    expect(bounds(wire.generationSchema(full))).toEqual([]);
  });

  test('keeps the structure, required fields, closed objects and the short enums; the bounds move into descriptions', () => {
    const full = fullSchema(3);
    const projected = wire.generationSchema(full);
    const strip = (s) => (s && typeof s === 'object' && !Array.isArray(s)
      ? Object.fromEntries(Object.entries(s).filter(([k]) => !BOUND_KEYS.includes(k) && k !== 'description').map(([k, v]) => [k, strip(v)]))
      : s);
    expect(strip(projected)).toEqual(strip(full));
    const activity = projected.properties.activities.items;
    expect(activity.properties.targetId.enum).toEqual(full.properties.activities.items.properties.targetId.enum);
    expect(activity.properties.evidenceId.enum).toHaveLength(11);
    expect(projected.properties.activities.description).toBe('Exactly 3 items.');
    const q = activity.properties.questions.items.properties;
    expect(q.modelAnswer.description).toBe('Not empty; at most 1000 characters.');
    expect(q.explanation.description).toBe('At most 1000 characters.');
    expect(q.checklist.description).toBe('Between 2 and 5 items.');
    expect(q.options.description).toBe('At most 6 items.');
    expect(full).toEqual(fullSchema(3));                     // the full schema is not changed in place
  });

  test('chooses the generation schema only for Gemini; any other model gets the full schema', () => {
    const full = fullSchema(2);
    expect(wire.forModel(GEMINI, full)).toEqual(wire.generationSchema(full));
    expect(wire.forModel(ASTRA, full)).toBe(full);
    expect(wire.forModel(GEMINI, undefined)).toBeUndefined();
  });

  test('size guard: the Gemini adaptive schema and the Speaking Coach schemas carry no bounds', () => {
    expect(bounds(wire.generationSchema(fullSchema(5)))).toEqual([]);
    expect(bounds(coachPrompt.generationSchema(['t1', 't2', 't3']))).toEqual([]);
    if (typeof coachPrompt.checkSchema === 'function') expect(bounds(coachPrompt.checkSchema(['Level 1', 'Level 2']))).toEqual([]);
  });
});

describe('what is sent to the provider', () => {
  test('generate sends Gemini the generation schema, under the same schema name', async () => {
    const fetchImpl = jest.fn(async () => ok('{"activities":[]}'));
    const full = fullSchema(5);
    await generationAI.generate([], { env, fetchImpl, responseSchema: full, validate: (c) => c });
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.model).toBe(GEMINI);
    expect(body.response_format.json_schema).toMatchObject({ name: 'adaptive_practice_activities', strict: true });
    expect(sentSchema(fetchImpl)).toEqual(wire.generationSchema(full));
    expect(bounds(sentSchema(fetchImpl))).toEqual([]);
  });

  test('repair sends Gemini the generation schema too', async () => {
    const fetchImpl = jest.fn(async () => ok('{"activities":[]}'));
    const full = fullSchema(3);
    await generationAI.repair([], { provider: 'openrouter', model: GEMINI, env, fetchImpl, responseSchema: full, validate: (c) => c });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).response_format.json_schema.name).toBe('adaptive_practice_activities_repair');
    expect(sentSchema(fetchImpl)).toEqual(wire.generationSchema(full));
  });

  test('repair follows the model of the attempt it repairs, not the configured model', async () => {
    const full = fullSchema(3);
    const geminiRepair = jest.fn(async () => ok('{"activities":[]}'));
    await generationAI.repair([], { provider: 'openrouter', model: GEMINI, env: { ...env, ASSESSMENT_AI_MODEL: ASTRA },
      fetchImpl: geminiRepair, responseSchema: full, validate: (c) => c });
    expect(sentSchema(geminiRepair)).toEqual(wire.generationSchema(full));
    const astraRepair = jest.fn(async () => ok('{"activities":[]}'));
    await generationAI.repair([], { provider: 'openrouter', model: ASTRA, env, fetchImpl: astraRepair, responseSchema: full, validate: (c) => c });
    expect(sentSchema(astraRepair)).toEqual(full);
  });

  test('the astra assessment model still gets the full schema, unchanged', async () => {
    const fetchImpl = jest.fn(async () => ok('{"activities":[]}'));
    const full = fullSchema(5);
    await generationAI.generate([], { env: { ...env, ASSESSMENT_AI_MODEL: ASTRA }, fetchImpl, responseSchema: full, validate: (c) => c });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).model).toBe(ASTRA);
    expect(sentSchema(fetchImpl)).toEqual(full);
    const repairFetch = jest.fn(async () => ok('{"activities":[]}'));
    await generationAI.repair([], { provider: 'openrouter', model: ASTRA, env: { ...env, ASSESSMENT_AI_MODEL: ASTRA },
      fetchImpl: repairFetch, responseSchema: full, validate: (c) => c });
    expect(sentSchema(repairFetch)).toEqual(full);
  });
});

describe('server validation covers every bound the Gemini schema drops (generated outputs)', () => {
  test.each([1, 3, 5])('valid outputs pass with %i weak skills, including every string at its exact limit', (n) => {
    expect(validate(output(n), n)).toHaveLength(n);
    expect(validate(output(n, { max: true }), n)).toHaveLength(n);
  });

  // The full schema lists explanation as required, but the validator has always treated a missing explanation as none.
  // Gemini still receives `required` (it is kept in the generation schema), so this is existing behaviour, not a gap.
  // An extra field on an MCQ option is not refused: the validator rebuilds every option as { id, text }, so the field is
  // dropped and never stored (checked below). Existing behaviour; the generation schema still closes the option object.
  const KNOWN = { '$.activities.0.questions.0 required explanation': 'accepted as no explanation',
    '$.activities.0.questions.0.options.0 additionalProperties': 'extra option field dropped' };
  for (const type of ['mcq', 'fill_blank', 'open_response']) {
    test(`every constraint of the full schema is enforced by the server for a ${type} question`, () => {
      const n = 3;
      const base = output(n);
      base.activities[0].questions = base.activities[0].questions.map((q, i) => question(i === 0 ? type : q.questionType));
      expect(validate(base, n)).toHaveLength(n);
      const schema = fullSchema(n);
      const checked = [], accepted = [];
      for (const { label, mutate } of violations(schema, base)) {
        const path = label.split(' ')[0].split('.').slice(1).map((p) => (/^\d+$/.test(p) ? Number(p) : p));
        const broken = apply(base, path, mutate);
        let error = null, result = null;
        try { result = validate(broken, n); } catch (e) { error = e; }
        checked.push(label);
        if (!error) {
          accepted.push(label);
          if (KNOWN[label] === 'extra option field dropped') {
            expect(result[0].questions[0].options.every((o) => Object.keys(o).sort().join() === 'id,text')).toBe(true);
          }
        }
      }
      expect(accepted.sort()).toEqual(Object.keys(KNOWN).filter((label) => type === 'mcq' || !label.includes('options.0')).sort());
      expect(checked.length).toBeGreaterThan(60);
    });
  }
});
