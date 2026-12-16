#!/usr/bin/env node
'use strict';
/**
 * Paid check of the adaptive practice schema fix against the configured assessment model (through OpenRouter). Hard cost cap $0.50.
 *
 *   node scripts/adaptive-practice-paid-check.js              free: says what it would do; nothing is sent
 *   node scripts/adaptive-practice-paid-check.js --yes-paid   PAID: 9 generations
 *
 * 9 generations: 3 made-up essays (built in, never student work) x 1, 3 and 5 weak skills. Each goes through the production code:
 * the same targets, evidence excerpts, prompt, schema (the generation-only one for Gemini), validator and one activity-count repair.
 * One call per generation (no retry), plus one repair call only when the activity count is wrong. No database is opened and nothing is
 * stored. Before each call the script checks that the call cannot take the total past $0.50 (a call is assumed to cost at most twice the
 * dearest call so far, and at least $0.05); a refused or failed call is counted at that estimate, because it may still be billed; and it
 * stops when a call reports no cost, because the cap cannot be kept without it. It reports the rate of each validation code. It prints only outcome codes and counts: never essay
 * text, generated text, provider messages or keys.
 * OPENROUTER_API_KEY and ASSESSMENT_AI_MODEL (Gemini by default) come from the environment, or backend/.env (never printed).
 */
const path = require('path');

const CAP_USD = 0.5, MIN_RESERVE_USD = 0.05;
const MAX_OUTPUT_TOKENS = 16000;   // the first call is sent before any price is known: an output limit above this could pass the cap alone
const WATCHED_CODES = ['INVALID_FILL_BLANK', 'INVALID_QUESTION_COUNT'];   // seen in production: listed even at 0
const SKILL_COUNTS = [1, 3, 5];
const ASSIGNMENT = { title: 'Opinion essay', instructions: 'Write about 150 words giving your opinion and one reason with an example.' };
// Made-up essays with deliberate errors (grammar, word choice, punctuation, linking). Never real student writing.
const ESSAYS = [
  'Many people thinks that school uniforms is a good idea. In my opinion uniforms helps students to focus on there lessons because nobody '
  + 'worry about clothes. For example my cousin school have uniforms and he say the classes is more calm. But uniforms can be expensive for '
  + 'families who has many childrens. Also some students feel they can not show they personality. Anyway I think uniforms is good because '
  + 'learning are more important then fashion and every students looks same so nobody feel bad.',
  'Technology change the way we learn very much. Students can watch videos and do quizes on there phones in anytime. this is very usefull '
  + 'for people who live far from a school, however it also make some students lazy. They copy answers from internet and dont think by '
  + 'themself. My friend used a app to learn english and his speaking become more better in two month. so i belive technology is helpful '
  + 'if student use it in a good way and teachers check there work careful.',
  'Every city should have more parks. Parks is good for healthy and for the enviroment. People can walking, running and playing football '
  + 'there. Also trees make the air more clean and the city more cooler in summer. In my town the new park open last year and now many '
  + 'familys go there on weekend. Some people say parks cost to much money but i think the benefit is bigger then the cost, because '
  + 'healthy people needs less doctors. In conclusion parks is a good investment for a city.'
];
const SKILLS = [
  { id: 'GRAMMAR', category: 'Grammar', percentage: 40, weakness: 'Subject-verb agreement and plural forms are often wrong.' },
  { id: 'VOCABULARY', category: 'Lexical Resource', percentage: 55, weakness: 'Word choice is repetitive and some words are misused.' },
  { id: 'CONTENT', category: 'Task Achievement', percentage: 60, weakness: 'The opinion is clear but the example is not developed.' },
  { id: 'MECHANICS', category: 'Mechanics', percentage: 45, weakness: 'Spelling, capital letters and sentence punctuation are often wrong.' },
  { id: 'ORGANIZATION', category: 'Coherence & Flow', percentage: 65, weakness: 'Ideas are listed without clear linking words.' }
];

const usd = value => `$${value.toFixed(4)}`;
const safe = value => (/^[A-Z][A-Z0-9_]{1,80}$/.test(String(value || '')) ? String(value) : 'UNKNOWN');

/** fetch, wrapped so that every call is counted and priced, and no call can take the total past the cap. */
function meter(fetchImpl) {
  const state = { calls: 0, spent: 0, dearest: 0, estimated: false, capped: false, costMissing: false };
  state.canCall = () => !state.costMissing && state.spent + Math.max(MIN_RESERVE_USD, 2 * state.dearest) <= CAP_USD;
  const charge = () => { const amount = Math.max(MIN_RESERVE_USD, state.dearest); state.spent += amount; state.estimated = true; };
  state.fetch = async (url, options) => {
    if (!state.canCall()) { state.capped = !state.costMissing; throw Object.assign(new Error('cap'), { code: 'PAID_CHECK_CAP' }); }
    state.calls += 1;
    let response, text;
    try { response = await fetchImpl(url, options); text = await response.text(); } catch (error) { charge(); throw error; }
    let cost;
    try { cost = JSON.parse(text)?.usage?.cost; } catch { cost = undefined; }
    if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) { state.spent += cost; state.dearest = Math.max(state.dearest, cost); }
    else if (response.ok) state.costMissing = true;
    else charge();   // a refused or failed call reports no cost; count it at the estimate
    return { ok: response.ok, status: response.status, headers: response.headers, text: async () => text };
  };
  return state;
}

/** One generation, as generateSession runs it (without the database). */
async function generateOne({ essay, skillCount, env, state }) {
  const adaptive = require('../src/services/adaptivePractice.service');
  const generationAI = require('../src/services/adaptivePracticeGenerationAI.service');
  const { buildAdaptiveEvidenceCandidates } = require('../src/utils/adaptivePracticeEvidenceCandidates');
  const { ADAPTIVE_PRACTICE_MAX_TRANSCRIPT_CHARS } = require('../src/constants/adaptivePractice.constants');
  const transcript = essay.slice(0, ADAPTIVE_PRACTICE_MAX_TRANSCRIPT_CHARS);
  const evidence = buildAdaptiveEvidenceCandidates(transcript);
  const weakSkills = SKILLS.slice(0, skillCount);
  const targets = adaptive.buildTargets(weakSkills);
  const messages = adaptive.buildMessages({ transcript, assignment: ASSIGNMENT, weakSkills }, evidence, targets);
  const responseSchema = adaptive.activitySchema(targets, evidence);
  const check = content => adaptive.validateAiResponse(content, weakSkills, evidence);
  let repaired = false;
  // The activity-count repair of generateSession: same messages, same single-model repair call.
  const validate = (content, meta = {}) => {
    try { return check(content); } catch (error) {
      if (error?.code !== 'INVALID_ACTIVITY_COUNT') throw error;   // one attempt per generation, so at most one repair
      repaired = true;
      const repairMessages = [{ role: 'system', content: 'Repair the structurally invalid Adaptive Practice response. Return the complete canonical JSON array with exactly one activity for every authoritative targetId. Do not add targets.' },
        { role: 'user', content: `Authoritative targets: ${JSON.stringify(targets)}\nValidation errors: ${JSON.stringify(error.diagnostics)}\nRetain only safe matching activities from: ${JSON.stringify(error.activities || [])}` }];
      return generationAI.repair(repairMessages, { provider: meta.provider, model: meta.model, env, fetchImpl: state.fetch, validate: check, responseSchema })
        .then(result => result.value || check(result.content)).catch(() => { throw error; });   // as production: a failed repair keeps the count error
    }
  };
  const before = { calls: state.calls, spent: state.spent };
  const outcome = { code: 'PASSED', repaired: false, activities: 0, questions: 0, types: {} };
  try {
    const result = await generationAI.generate(messages, { env, fetchImpl: state.fetch, responseSchema, validate });
    const activities = result.value;
    outcome.activities = activities.length;
    for (const activity of activities) for (const question of activity.questions) {
      outcome.questions += 1; outcome.types[question.questionType] = (outcome.types[question.questionType] || 0) + 1;
    }
  } catch (error) {
    const attempts = Array.isArray(error?.attempts) ? error.attempts : [];
    const last = attempts[attempts.length - 1] || {};
    const code = safe(last.code || error?.code);
    if (code === 'AI_OUTPUT_VALIDATION_FAILED') outcome.code = `INVALID OUTPUT ${safe(last.validationCode)}`;
    else outcome.code = `${code}${Number.isInteger(last.httpStatus) ? ` (http ${last.httpStatus})` : ''}`;
    outcome.failure = code;
    if (state.capped || state.costMissing) { outcome.code = state.costMissing ? 'COST_NOT_REPORTED' : 'STOPPED (cost cap)'; outcome.failure = 'STOPPED'; }
  }
  outcome.repaired = repaired && outcome.failure !== 'STOPPED';   // a repair the cap did not send is not a repair
  outcome.calls = state.calls - before.calls;
  outcome.cost = state.spent - before.spent;
  return outcome;
}

/** Exit code: 0 done, 1 error, 2 usage or refused. */
async function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout, stderr = io.stderr || process.stderr;
  const confirmed = argv.includes('--yes-paid');
  if (argv.some(arg => arg !== '--yes-paid')) { stderr.write('Usage: node scripts/adaptive-practice-paid-check.js [--yes-paid]\n'); return 2; }
  const runs = ESSAYS.flatMap((essay, index) => SKILL_COUNTS.map(skillCount => ({ essay, number: index + 1, skillCount })));
  if (!confirmed) {
    stderr.write(`${runs.length} generations (${ESSAYS.length} made-up essays x 1, 3 and 5 weak skills): at most ${runs.length * 2} calls `
      + '(one each, plus one repair only when the activity count is wrong). Hard cap $0.50. Nothing was sent. Re-run with --yes-paid to confirm.\n');
    return 2;
  }
  if (io.loadEnv) io.loadEnv(); else require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });   // does not override variables already set
  const env = { ...(io.env || process.env), ASSESSMENT_AI_PRIMARY_RETRIES: '0' };   // one call per generation
  const generationAI = require('../src/services/adaptivePracticeGenerationAI.service');
  const current = generationAI.config(env);
  if (!current.configured) { stderr.write('The assessment model is not configured (OPENROUTER_API_KEY, ASSESSMENT_AI_MODEL). Nothing was sent.\n'); return 2; }
  if (current.maxOutputTokens > MAX_OUTPUT_TOKENS) {
    stderr.write(`ADAPTIVE_PRACTICE_AI_MAX_OUTPUT_TOKENS is above ${MAX_OUTPUT_TOKENS}: one call could pass the $0.50 cap. Nothing was sent.\n`); return 2;
  }
  const wire = require('../src/services/adaptivePracticeWireSchema.service');
  const projected = wire.forModel(current.model, { type: 'string', maxLength: 1 }).maxLength === undefined;
  stdout.write(`Model: ${current.model} | schema sent: ${projected ? 'generation-only (no length or item-count limits)' : 'full'}\n\n`);
  const logger = require('../src/utils/logger'), quiet = { ...logger };
  for (const level of ['info', 'warn', 'error', 'debug', 'metric']) logger[level] = () => {};   // the app's own log lines stay out of this report
  const state = meter(io.fetchImpl || global.fetch);
  const results = [];
  try {
    for (const run of runs) {
      const label = `essay #${run.number}, ${run.skillCount} weak skill${run.skillCount === 1 ? '' : 's'}`;
      if (!state.canCall()) {
        state.capped = !state.costMissing;
        results.push({ ...run, code: state.costMissing ? 'COST_NOT_REPORTED' : 'NOT RUN (cost cap)', notRun: true });
        stdout.write(`${label}: ${results[results.length - 1].code}\n`);
        continue;
      }
      const outcome = await generateOne({ essay: run.essay, skillCount: run.skillCount, env, state });
      results.push({ ...run, ...outcome });
      const detail = outcome.code === 'PASSED'
        ? ` | activities ${outcome.activities} | questions ${outcome.questions} | types ${Object.entries(outcome.types).sort().map(([type, count]) => `${type} ${count}`).join(', ')}`
        : '';
      stdout.write(`${label}: ${outcome.code}${outcome.repaired ? ' (after a count repair)' : ''}${detail} | calls ${outcome.calls} | cost ${usd(outcome.cost)}\n`);
    }
  } finally {
    Object.assign(logger, quiet);
  }
  const ran = results.filter(r => !r.notRun);
  const invalid = ran.filter(r => r.failure === 'AI_OUTPUT_VALIDATION_FAILED');
  const tally = invalid.reduce((map, r) => map.set(r.code.replace('INVALID OUTPUT ', ''), (map.get(r.code.replace('INVALID OUTPUT ', '')) || 0) + 1), new Map());
  stdout.write('\n');
  stdout.write(`Generations passed: ${ran.filter(r => r.code === 'PASSED').length} of ${runs.length}\n`);
  stdout.write(`Refused by the provider (AI_PROVIDER_INVALID_REQUEST): ${ran.filter(r => r.failure === 'AI_PROVIDER_INVALID_REQUEST').length}\n`);
  stdout.write(`Invalid outputs refused by the server: ${invalid.length}${tally.size ? ` (${[...tally].map(([code, count]) => `${code} ${count}`).join(', ')})` : ''}\n`);
  stdout.write(`Validation codes (generations that ended with each code, of ${ran.length} that ran):\n`);
  for (const code of [...new Set([...WATCHED_CODES, ...tally.keys()])]) {
    const count = tally.get(code) || 0;
    stdout.write(`  ${code}: ${count} of ${ran.length} (${Math.round(count / ran.length * 100)}%)\n`);
  }
  stdout.write(`Other failures: ${ran.filter(r => r.failure && !['AI_PROVIDER_INVALID_REQUEST', 'AI_OUTPUT_VALIDATION_FAILED', 'STOPPED'].includes(r.failure)).length}\n`);
  stdout.write(`Count repairs: ${ran.filter(r => r.repaired).length}\n`);
  stdout.write(`Calls: ${state.calls} | cost ${usd(state.spent)} of the $0.50 cap${state.estimated ? ' (includes estimated refused or failed calls)' : ''} | stopped at the cap: ${state.capped ? 'yes' : 'no'}`
    + `${state.costMissing ? ' | stopped: COST_NOT_REPORTED (a call reported no cost)' : ''}\n`);
  return 0;
}

if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; }, () => { process.stderr.write('The check failed.\n'); process.exitCode = 1; });
module.exports = { main, CAP_USD, ESSAYS, __test: { safe } };
