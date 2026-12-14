'use strict';
// scripts/adaptive-practice-paid-check.js with the provider replaced by a mocked fetch: nothing leaves this machine. The script must
// refuse without --yes-paid, run the production code (targets, prompt, Gemini schema, validator, count repair), stop at the $0.50 cap,
// and print codes and counts only: never essay text, generated text, provider messages or keys.
const check = require('../scripts/adaptive-practice-paid-check');

const KEY = 'sk-or-v1-adaptive-paid-check-test-key-never-printed';
const GEMINI = 'google/gemini-3.8-flash';
const SECRET = 'Zebracorn marmalade lanterns';   // only ever in generated text and provider messages
const env = { OPENROUTER_API_KEY: KEY, OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1', NODE_ENV: 'test' };
let out, err;
const io = (fetchImpl, extra = {}) => ({ stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } },
  env: { ...env, ...extra }, loadEnv: () => {}, fetchImpl });

const bodyOf = call => JSON.parse(call[1].body);
/** Targets of a generation request ("Targets: [...]") or a repair request ("Authoritative targets: [...]"). */
const targetsOf = body => JSON.parse(body.messages[1].content.match(/[Tt]argets: (\[.*?\])\n/s)[1]);
function question(type, secret = false) {
  return { questionType: type, task: type === 'fill_blank' ? 'She ___ to school.' : 'Choose the best sentence.',
    tip: 'Look at the verb.', checklist: ['Check the verb', 'Check the subject'], modelAnswer: secret ? SECRET : 'She goes to school.',
    explanation: 'The subject is singular.', options: type === 'mcq' ? [{ id: 'A', text: 'goes' }, { id: 'B', text: 'go' }] : [],
    correctOptionId: type === 'mcq' ? 'A' : '', acceptedAnswers: type === 'fill_blank' ? ['goes'] : [], caseSensitive: false };
}
function answer(targets, { tooLong = false, drop = 0 } = {}) {
  const types = ['mcq', 'fill_blank', 'open_response'];
  return JSON.stringify({ activities: targets.slice(drop).map((t, a) => ({ targetId: t.targetId, skillId: t.skillId, category: t.category,
    title: `Practice ${t.category}`, description: 'Short practice.', evidenceId: 'e1', difficulty: 'foundational',
    questions: Array.from({ length: t.questionCount }, (_, q) => ({ ...question(types[(a + q) % 3], true),
      ...(tooLong && q === 0 ? { modelAnswer: 'x'.repeat(1001) } : {}) })) })) });
}
const reply = (content, cost = 0.003) => ({ ok: true, status: 200, headers: { get: () => null },
  text: async () => JSON.stringify({ model: GEMINI, choices: [{ finish_reason: 'stop', message: { content } }],
    usage: cost === null ? { prompt_tokens: 10 } : { prompt_tokens: 10, completion_tokens: 10, cost } }) });
const provider = (options = {}) => jest.fn(async (url, request) => reply(answer(targetsOf(JSON.parse(request.body)), options), options.cost));

beforeEach(() => { out = ''; err = ''; });

test('without --yes-paid nothing is sent: it says how many generations and the most calls it could make', async () => {
  const fetchImpl = provider();
  expect(await check.main([], io(fetchImpl))).toBe(2);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(err).toContain('9 generations (3 made-up essays x 1, 3 and 5 weak skills): at most 18 calls');
  expect(err).toContain('$0.50');
  expect(err).toContain('Nothing was sent');
  expect(await check.main(['--yes-paid', '--other'], io(fetchImpl))).toBe(2);
  expect(fetchImpl).not.toHaveBeenCalled();
});

test('refuses to run without a key, before any call', async () => {
  const fetchImpl = provider();
  expect(await check.main(['--yes-paid'], io(fetchImpl, { OPENROUTER_API_KEY: '' }))).toBe(2);
  expect(err).toContain('not configured');
  expect(fetchImpl).not.toHaveBeenCalled();
});

test('a good run: 9 generations pass through the production validator, one call each, Gemini gets the generation-only schema', async () => {
  const fetchImpl = provider();
  expect(await check.main(['--yes-paid'], io(fetchImpl))).toBe(0);
  expect(fetchImpl).toHaveBeenCalledTimes(9);
  const bodies = fetchImpl.mock.calls.map(bodyOf);
  expect(bodies.every(b => b.model === GEMINI && b.response_format.json_schema.name === 'adaptive_practice_activities')).toBe(true);
  expect(bodies.every(b => !/"(maxLength|minLength|maxItems|minItems)"/.test(JSON.stringify(b.response_format)))).toBe(true);
  expect(bodies.map(b => targetsOf(b).length)).toEqual([1, 3, 5, 1, 3, 5, 1, 3, 5]);
  expect(out).toContain('Model: google/gemini-3.8-flash | schema sent: generation-only (no length or item-count limits)');
  expect(out).toMatch(/essay #1, 1 weak skill: PASSED \| activities 1 \| questions 3 \| types fill_blank 1, mcq 1, open_response 1 \| calls 1 \| cost \$0\.0030/);
  expect(out).toMatch(/essay #3, 5 weak skills: PASSED \| activities 5 \| questions 14 \|/);
  expect(out).toContain('Generations passed: 9 of 9');
  expect(out).toContain('Refused by the provider (AI_PROVIDER_INVALID_REQUEST): 0');
  expect(out).toContain('Invalid outputs refused by the server: 0\n');
  expect(out).toContain('Other failures: 0');
  expect(out).toContain('Count repairs: 0');
  expect(out).toContain('Calls: 9 | cost $0.0270 of the $0.50 cap | stopped at the cap: no');
});

test('never prints essay text, generated text, provider messages or the key', async () => {
  const words = check.ESSAYS.join(' ').replace(/[.,]/g, '').split(' ').filter(w => w.length >= 7);
  expect(words.length).toBeGreaterThan(10);
  await check.main(['--yes-paid'], io(provider()));
  const refusal = jest.fn(async () => ({ ok: false, status: 400, headers: { get: () => null },
    text: async () => JSON.stringify({ error: { code: 400, message: `The specified schema produces too many states. ${SECRET}` } }) }));
  await check.main(['--yes-paid'], io(refusal));
  const printed = (out + err).toLowerCase();
  for (const word of [...words, ...SECRET.split(' ')]) expect(printed).not.toContain(word.toLowerCase());
  for (const secret of [KEY.toLowerCase(), 'sk-or', 'too many states']) expect(printed).not.toContain(secret);
});

test('a provider refusal (400) is counted, at the estimated cost, and the run goes on', async () => {
  const refusal = jest.fn(async () => ({ ok: false, status: 400, headers: { get: () => null },
    text: async () => JSON.stringify({ error: { code: 400, message: 'too many states' } }) }));
  expect(await check.main(['--yes-paid'], io(refusal))).toBe(0);
  expect(out).toMatch(/essay #1, 1 weak skill: AI_PROVIDER_INVALID_REQUEST \(http 400\) \| calls 1 \| cost \$0\.0500/);
  expect(out).toContain(`Refused by the provider (AI_PROVIDER_INVALID_REQUEST): ${refusal.mock.calls.length}\n`);
  expect(refusal.mock.calls.length).toBeGreaterThan(1);
  expect(out).toContain('(includes estimated refused or failed calls)');
  // 0.05 per refused call: the tenth call could pass $0.50, so at most 9 are made, and the summary adds up
  expect(refusal.mock.calls.length).toBeLessThanOrEqual(9);
  expect(out).toContain(`Calls: ${refusal.mock.calls.length} | cost $${(0.05 * refusal.mock.calls.length).toFixed(4)} of the $0.50 cap`);
});

test('an invalid output is refused by the server and counted with its code (the bad sign)', async () => {
  expect(await check.main(['--yes-paid'], io(provider({ tooLong: true })))).toBe(0);
  expect(out).toMatch(/essay #1, 1 weak skill: INVALID OUTPUT INVALID_QUESTION_FIELD_LENGTH \| calls 1/);
  expect(out).toContain('Generations passed: 0 of 9');
  expect(out).toContain('Invalid outputs refused by the server: 9 (INVALID_QUESTION_FIELD_LENGTH 9)');
});

test('the rate of each validation code across the 9 generations, with the two seen on the server always listed', async () => {
  // essay #1: fill-blank without an answer, one question too few, good; essay #2: fill-blank; the rest good
  let call = 0;
  const fetchImpl = jest.fn(async (url, request) => {
    const parsed = JSON.parse(answer(targetsOf(JSON.parse(request.body)))); call += 1;
    const questions = parsed.activities[0].questions;
    if (call === 1 || call === 4) questions.find(q => q.questionType === 'fill_blank').acceptedAnswers = [];
    if (call === 2) questions.pop();
    return reply(JSON.stringify(parsed));
  });
  expect(await check.main(['--yes-paid'], io(fetchImpl))).toBe(0);
  expect(fetchImpl).toHaveBeenCalledTimes(9);
  expect(out).toContain('Generations passed: 6 of 9');
  expect(out).toContain('Validation codes (generations that ended with each code, of 9 that ran):\n'
    + '  INVALID_FILL_BLANK: 2 of 9 (22%)\n  INVALID_QUESTION_COUNT: 1 of 9 (11%)\n');
});

test('no validation failure: the two codes are reported at 0%', async () => {
  await check.main(['--yes-paid'], io(provider()));
  expect(out).toContain('  INVALID_FILL_BLANK: 0 of 9 (0%)\n  INVALID_QUESTION_COUNT: 0 of 9 (0%)\n');
});

test('the rates use the generations that ran, not the ones the cap held back', async () => {
  await check.main(['--yes-paid'], io(provider({ tooLong: true, cost: 0.1 })));
  expect(out).toContain('of 4 that ran):');
  expect(out).toContain('  INVALID_QUESTION_FIELD_LENGTH: 4 of 4 (100%)\n');
});

test('a failed count repair is counted as INVALID_ACTIVITY_COUNT, the code production stores', async () => {
  await check.main(['--yes-paid'], io(provider({ drop: 1 })));
  expect(out).toContain('  INVALID_ACTIVITY_COUNT: 9 of 9 (100%)\n');
  expect(out).not.toContain('AI_CHAIN_EXHAUSTED');
});

test('refuses an output limit so large that one call could pass the cap', async () => {
  const fetchImpl = provider();
  expect(await check.main(['--yes-paid'], io(fetchImpl, { ADAPTIVE_PRACTICE_AI_MAX_OUTPUT_TOKENS: '16001' }))).toBe(2);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(err).toContain('ADAPTIVE_PRACTICE_AI_MAX_OUTPUT_TOKENS');
  expect(err).toContain('Nothing was sent');
  expect(await check.main(['--yes-paid'], io(fetchImpl, { ADAPTIVE_PRACTICE_AI_MAX_OUTPUT_TOKENS: '16000' }))).toBe(0);
});

test('a wrong activity count is repaired once, as in production, with the generation-only schema', async () => {
  let first = true;
  const fetchImpl = jest.fn(async (url, request) => {
    const body = JSON.parse(request.body);
    const missing = first && targetsOf(body).length === 3; if (missing) first = false;
    return reply(answer(targetsOf(body), { drop: missing ? 1 : 0 }));
  });
  expect(await check.main(['--yes-paid'], io(fetchImpl))).toBe(0);
  expect(out).toMatch(/essay #1, 3 weak skills: PASSED \(after a count repair\) \| activities 3 .*\| calls 2 \|/);
  const repair = fetchImpl.mock.calls.map(bodyOf).find(b => b.response_format.json_schema.name === 'adaptive_practice_activities_repair');
  expect(JSON.stringify(repair.response_format)).not.toMatch(/maxLength|maxItems/);
  expect(out).toContain('Count repairs: 1');
  expect(out).toContain('Calls: 10 |');
});

test('it stops before a call that could pass the cap, and says so', async () => {
  const fetchImpl = provider({ cost: 0.2 });
  expect(await check.main(['--yes-paid'], io(fetchImpl))).toBe(0);
  expect(fetchImpl).toHaveBeenCalledTimes(1);          // 0.2 spent; a second call at 2 x 0.2 could pass $0.50
  expect(out).toContain('essay #1, 3 weak skills: NOT RUN (cost cap)');
  expect(out).toContain('stopped at the cap: yes');
});

test('a call that reports no cost stops the run: the cap cannot be kept without it', async () => {
  const fetchImpl = provider({ cost: null });
  await check.main(['--yes-paid'], io(fetchImpl));
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(out).toContain('COST_NOT_REPORTED');
});

test('the astra model is reported as getting the full schema', async () => {
  const fetchImpl = provider();
  await check.main(['--yes-paid'], io(fetchImpl, { ASSESSMENT_AI_MODEL: 'openai/gpt-6-astra' }));
  expect(out).toContain('Model: openai/gpt-6-astra | schema sent: full');
  expect(JSON.stringify(bodyOf(fetchImpl.mock.calls[0]).response_format)).toContain('maxLength');
});

test('a repair that could pass the cap is not sent: the run says it stopped at the cap', async () => {
  // 0.15 a call: essay #1 with 1 skill passes (0.15); with 3 skills the generation fits (0.15 + 0.30), returns one activity
  // too few (0.30 spent), and the repair could pass $0.50 (0.30 + 0.30), so it is not sent.
  const fetchImpl = jest.fn(async (url, request) => {
    const targets = targetsOf(JSON.parse(request.body));
    return reply(answer(targets, { drop: targets.length === 3 ? 1 : 0 }), 0.15);
  });
  expect(await check.main(['--yes-paid'], io(fetchImpl))).toBe(0);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(out).toMatch(/essay #1, 3 weak skills: STOPPED \(cost cap\) \| calls 1 \| cost \$0\.1500/);
  expect(out).toContain('Other failures: 0\n');
  expect(out).toContain('Count repairs: 0\n');
  expect(out).toContain('stopped at the cap: yes');
});

test('one call per generation even when the environment allows a retry', async () => {
  const unavailable = jest.fn(async () => ({ ok: false, status: 503, headers: { get: () => null },
    text: async () => JSON.stringify({ error: { code: 503, message: 'busy' } }) }));
  await check.main(['--yes-paid'], io(unavailable, { ASSESSMENT_AI_PRIMARY_RETRIES: '1', ASSESSMENT_AI_RETRY_DELAY_MS: '0' }));
  expect(out).toMatch(/essay #1, 1 weak skill: AI_PROVIDER_UNAVAILABLE \(http 503\) \| calls 1 \|/);
  expect(out).toContain('Other failures: 9\n');
});

test('only safe upper-case codes are printed; anything else becomes UNKNOWN', () => {
  expect(check.__test.safe('AI_PROVIDER_INVALID_REQUEST')).toBe('AI_PROVIDER_INVALID_REQUEST');
  for (const value of ['The specified schema has too many states', 'sk-or-v1-abc', '', null, 'AI code with spaces']) {
    expect(check.__test.safe(value)).toBe('UNKNOWN');
  }
});
