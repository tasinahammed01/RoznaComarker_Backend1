#!/usr/bin/env node
'use strict';
/**
 * Proves whether Copyscape finds a text, with ONE PAID check through the app's own code. Run by hand, in a terminal, from the backend folder:
 *
 *   node scripts/similarityCopyscapeProof.js --file <text.txt> --max-usd 0.10 [--source-url <page>] [--dry-run]
 *
 * The text must come from a public web page, or be your own. NEVER student work. --dry-run shows the request and sends nothing.
 *
 *  - Same code as the app: the settings (policy.js), the request and the reading of the reply (providers/copyscape.js), the placing on the
 *    text (provider.js), the quotes (normalize.js) and the percentage (overall.js). The request shown is the one the app's code builds: it is
 *    built once and stopped just before sending, then built again and sent. The reply is only looked at on its way to the app's code.
 *  - Not covered (no database, upload or worker): reading the file of an essay, the notice, the daily and per-essay limits, and the rules that
 *    need an assignment, its reference files or other essays. For those run a check in the app, then scripts/similarityReportDiagnose.js.
 *    The settings come from this shell, then backend/.env: the running server can have others. The cost is not in the app's daily total.
 *  - Nothing is sent without the typed phrase, outside an interactive terminal, in example mode, where the app would not check either, or
 *    when Copyscape could charge more than --max-usd. One request, never repeated.
 *  - Every conclusion except "CAN'T TELL" needs a reply that is valid in every part (problemsOf). Only "COPYSCAPE FOUND NOTHING" means that.
 *  - Never printed: the username, the key, the text, a title, a snippet, a matched passage, or an error text. --source-url is never sent: it
 *    is only compared with the results. Result URLs are printed without login, query and fragment.
 * Exit code: 0 a conclusion (or a dry run), 1 can't tell or nothing sent, 2 usage.
 */
const fs = require('fs');
const path = require('path');
const { similarityEnabled, providerName, testModeOn, readSettings } = require('../src/services/similarity/policy');
const { resolveSources } = require('../src/services/similarity/provider');
const copyscape = require('../src/services/similarity/providers/copyscape');
const { tokenize, quoteMask } = require('../src/services/similarity/normalize');
const { computeView } = require('../src/services/similarity/overall');
const { fetchCompat } = require('../src/services/httpClient.service');

const USAGE = 'Usage: node scripts/similarityCopyscapeProof.js --file <text.txt> --max-usd <0.01 to 0.30> [--source-url <https://page>] [--dry-run]\n'
  + 'The text must come from a public web page, or be your own. Never student work.\n';
const MAX_CENTS = 30;
const MAX_BYTES = 200 * 1024;
const WORKED = 'WORKED', NOTHING = 'COPYSCAPE FOUND NOTHING', DROPPED = 'COPYSCAPE FOUND IT, BUT OUR APP DROPPED IT';
const NEVER = 'THE CALL NEVER HAPPENED', UNKNOWN = 'CAN\'T TELL';

const httpUrl = value => { try { const url = new URL(String(value)); return ['http:', 'https:'].includes(url.protocol) ? url : null; } catch { return null; } };
const dollars = cents => `$${(cents / 100).toFixed(2)}`;
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** { file, maxCents, sourceUrl, dryRun } or null. */
function readArgs(argv) {
  const out = { file: null, maxCents: 0, sourceUrl: null, dryRun: false };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (seen.has(name)) return null;
    seen.add(name);
    if (name === '--dry-run') { out.dryRun = true; continue; }
    const value = argv[++i];
    if (typeof value !== 'string' || value.startsWith('--')) return null;
    if (name === '--file') out.file = value;
    else if (name === '--max-usd') out.maxCents = /^\d+(\.\d{1,2})?$/u.test(value) ? Math.round(Number(value) * 100) : 0;
    else if (name === '--source-url') { out.sourceUrl = httpUrl(value); if (!out.sourceUrl) return null; } else return null;
  }
  return out.file && out.maxCents > 0 && out.maxCents <= MAX_CENTS ? out : null;
}

/** Why the app would not ask Copyscape with these settings, or null. Example mode is refused here in every environment. */
function settingsProblem(env, settings) {
  if (!similarityEnabled(env)) return 'SIMILARITY_IS_OFF';
  if (providerName(env) !== copyscape.name) return 'PROVIDER_IS_NOT_COPYSCAPE';
  if (testModeOn(copyscape.name, env)) return 'EXAMPLE_MODE_IS_ON';
  return copyscape.isConfigured(env, settings) ? null : 'COPYSCAPE_NOT_CONFIGURED';
}

/** { text } or { problem }. Only a .txt file, so that a mistyped path never sends a settings file. */
function readText(file, env) {
  if (path.extname(file).toLowerCase() !== '.txt') return { problem: 'NOT_A_TXT_FILE' };
  let bytes;
  try {
    if (fs.statSync(file).size > MAX_BYTES) return { problem: 'FILE_TOO_LARGE' };
    bytes = fs.readFileSync(file);
  } catch { return { problem: 'FILE_NOT_READABLE' }; }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return { problem: 'NOT_UTF8' }; }
  return text.includes(String(env.COPYSCAPE_API_KEY).trim()) ? { problem: 'FILE_CONTAINS_THE_API_KEY' } : { text };
}

/** The request the app's code makes, stopped before it is sent: the form fields, or null. */
async function previewRequest(input, ctx) {
  let form = null;
  const stop = async (_url, options) => { form = new URLSearchParams(options.body); throw new Error('preview'); };
  await copyscape.submit(input, { ...ctx, fetch: stop }).catch(() => {});
  return form;
}

/** A whole number, or an amount (decimal): { state: valid | missing | invalid, value }. Digits sent as text are read too. */
function numberField(body, key, decimal = false) {
  if (!has(body, key)) return { state: 'missing', value: null };
  const raw = body[key];
  const ok = ['number', 'string'].includes(typeof raw) && (decimal ? /^\d+(\.\d+)?$/u : /^\d+$/u).test(String(raw));
  return ok ? { state: 'valid', value: Number(raw) } : { state: 'invalid', value: null };
}

/** The result field: { state: list | single result | missing | unreadable, rows (objects, as the app reads them), readable, unreadable }. */
function resultField(body) {
  if (!has(body, 'result')) return { state: 'missing', rows: [], readable: 0, unreadable: 0 };
  const raw = body.result;
  if (!raw || typeof raw !== 'object') return { state: 'unreadable', rows: [], readable: 0, unreadable: 1 };
  const items = Array.isArray(raw) ? raw : [raw];
  const rows = items.filter(item => item && typeof item === 'object');
  const readable = rows.filter(item => typeof item.url === 'string' && item.url).length;
  return { state: Array.isArray(raw) ? 'list' : 'single result', rows, readable, unreadable: items.length - readable };
}

/** The reply, looked at on its own (not through the app's code): its fields, described. body: the text of the reply, or null. */
function describe(body) {
  let json;
  try { json = JSON.parse(body); } catch { json = undefined; }
  const object = json && typeof json === 'object' && !Array.isArray(json) ? json : {};
  return { isJson: typeof body === 'string' && json !== undefined, isObject: object === json, hasError: has(object, 'error'),
    querywords: numberField(object, 'querywords'), cost: numberField(object, 'cost', true), count: numberField(object, 'count'), result: resultField(object),
    percent: numberField(object, 'allpercentmatched') };
}

/** Everything that keeps the reply from being clearly valid (none: a conclusion can be drawn). */
function problemsOf({ status, failure, reply, words }) {
  if (status === null) return [failure === 'timeout' ? 'TIMEOUT' : 'NETWORK_ERROR'];
  if (status < 200 || status > 299) return [`HTTP_STATUS_${status}`];
  if (!reply.isJson) return ['REPLY_NOT_JSON'];
  if (!reply.isObject) return ['REPLY_NOT_AN_OBJECT'];
  if (reply.hasError) return ['COPYSCAPE_ERROR'];
  const { querywords, cost, count, result } = reply;
  const out = [];
  for (const [name, field] of [['QUERYWORDS', querywords], ['COST', cost], ['COUNT', count]]) if (field.state !== 'valid') out.push(`${name}_${field.state.toUpperCase()}`);
  // Copyscape may count words a little differently; far fewer or far more is not a check of this text
  if (querywords.state === 'valid' && querywords.value * 100 < words * 80) out.push('WORDS_CHECKED_TOO_FEW');
  if (querywords.state === 'valid' && querywords.value * 100 > words * 125) out.push('WORDS_CHECKED_TOO_MANY');
  if (cost.state === 'valid' && cost.value === 0) out.push('NO_COST');
  if (result.unreadable) out.push('RESULTS_UNREADABLE');
  else if (count.state === 'valid' && count.value !== result.readable) out.push('COUNT_AND_RESULTS_DISAGREE');
  if (!out.length && failure) out.push('OUR_APP_COULD_NOT_READ_IT');
  return out;
}

/** What the app does with one result, and why: { outcome, words } (words: ours). */
function outcomeOf(source, row, { text, tokens, blocked, settings }) {
  const placed = over => resolveSources({ sources: [source] }, { text, tokens, blocked, settings, ...over })[0].spans
    .reduce((sum, span) => sum + span.wordEnd - span.wordStart, 0);
  const words = placed({});
  if (words) return { outcome: 'KEPT', words };
  if (!source.compared || !source.fragments[0].trim()) return { outcome: row.urlerror ? 'PAGE_NOT_READ' : 'NO_FULL_COMPARISON', words };
  if (placed({ blocked: null })) return { outcome: 'ONLY_IN_QUOTES', words };
  return { outcome: placed({ settings: { ...settings, minMatchWords: 1 } }) ? 'TOO_SHORT' : 'TEXT_NOT_FOUND_IN_ESSAY', words };
}

/** Host and path only. Anything else, or a URL holding the username or the key (also percent-encoded, more than once): hidden. */
function printableUrl(value, env) {
  const url = httpUrl(value);
  if (!url) return '(hidden)';
  const shown = `${url.protocol}//${url.host}${url.pathname}`;
  let plain = shown;
  for (let i = 0; i < 5; i++) plain = plain.replace(/%([0-9a-f]{2})/giu, (_all, hex) => String.fromCharCode(parseInt(hex, 16)));
  const secrets = [env.COPYSCAPE_USERNAME, env.COPYSCAPE_API_KEY].map(secret => String(secret).trim().toLowerCase());
  return secrets.some(secret => plain.toLowerCase().includes(secret)) ? '(hidden)' : shown.slice(0, 300);
}

const hostOf = url => url.host.replace(/^www\./u, '');
const pageOf = url => `${hostOf(url)}${url.pathname.replace(/\/+$/u, '')}${url.search}`;
function pageLine(sourceUrl, rows) {
  if (!sourceUrl) return 'not given';
  const urls = rows.map(row => httpUrl(row.url));
  const at = urls.findIndex(url => url && pageOf(url) === pageOf(sourceUrl));
  if (at >= 0) return `found (result ${at + 1})`;
  return urls.some(url => url && hostOf(url) === hostOf(sourceUrl)) ? 'another page of this site was found, not this one'
    : 'not found (copies on other sites also prove that the search ran)';
}

const MEANING = Object.freeze({
  [WORKED]: 'Copyscape searched the internet for this text, and our app counted what it found.',
  [NOTHING]: 'Copyscape checked these words, charged for it, and returned no result. Our app had nothing to drop.',
  [DROPPED]: 'Copyscape returned results, but none counts towards our percentage. See the outcome of each result.',
  [NEVER]: 'Nothing was sent and nothing was charged.',
  [UNKNOWN]: 'This proves nothing either way. The request was sent once and is not repeated. Copyscape may have charged for it: check your account before you try again.'
});

async function main(argv, io = {}) {
  const env = io.env || process.env, stdout = io.stdout || process.stdout, stderr = io.stderr || process.stderr;
  // Only text made here and checked values are printed; control and direction characters never reach the terminal.
  const say = line => stdout.write(`${String(line).replace(/[\p{Cc}\p{Cf}]/gu, '')}\n`);
  const conclude = (conclusion, reasons = []) => {
    say('');
    say(`CONCLUSION: ${conclusion}`);
    if (reasons.length) say(`Why: ${reasons.join(', ')}`);
    say(MEANING[conclusion]);
    return [WORKED, NOTHING, DROPPED].includes(conclusion) ? 0 : 1;
  };

  const args = readArgs(argv);
  if (!args) { stderr.write(USAGE); return 2; }
  if (!io.fetch && process.env.NODE_ENV === 'test') return conclude(NEVER, ['TEST_RUN']);
  const { settings, issues } = readSettings(env);
  if (issues.length) say(`Settings ignored because they are not valid: ${issues.join(', ')}`);
  const problem = settingsProblem(env, settings);
  if (problem) return conclude(NEVER, [problem]);
  const { text, problem: fileProblem } = readText(args.file, env);
  if (fileProblem) return conclude(NEVER, [fileProblem]);
  const tokens = tokenize(text);
  if (!tokens.length) return conclude(NEVER, ['NO_WORDS']);
  if (tokens.length > settings.maxWords) return conclude(NEVER, ['TOO_MANY_WORDS']);
  const estimate = copyscape.estimate(tokens.length, settings).usd;
  if (estimate > settings.dailySpendUsd) return conclude(NEVER, ['ABOVE_THE_DAILY_SPEND_LIMIT']);

  // ---- the request, before it is sent ----
  const input = { text, words: tokens.length };
  const form = await previewRequest(input, { env, settings });
  if (!form || form.get('t') !== text || form.get('o') !== 'csearch' || form.has('x')) return conclude(NEVER, ['UNEXPECTED_REQUEST']);
  const limitCents = Math.round(Number(form.get('l')) * 100);
  const inQuotes = quoteMask(text, tokens);
  const quoted = inQuotes.filter(Boolean).length;
  say('Operation: csearch (public internet)');
  say(`Parameters: ${['o', 'e', 'f', 'c', 'l'].map(key => `${key}=${form.get(key)}`).join(' ')}; `
    + `ignore sites (i) ${form.has('i') ? 'sent' : 'not sent'}; example mode (x) not sent`);
  say(`Words sent: ${tokens.length} (the whole file, unchanged)`);
  say(`Words in quotation marks: ${quoted} (${settings.excludeQuotes ? 'these never count as a match' : 'they count: SIMILARITY_EXCLUDE_QUOTES is false'})`);
  say(`Estimated cost: $${estimate.toFixed(2)} (Copyscape may charge at most ${dollars(limitCents)})`);
  if (settings.fullComparisons === 0) say('WARNING: c=0 asks for no full comparison, so nothing can count towards the percentage.');
  if (!(limitCents <= args.maxCents)) return conclude(NEVER, ['LIMIT_ABOVE_MAX_USD']);
  if (args.dryRun) { say('DRY RUN: nothing was sent.'); return 0; }
  if (!io.interactive) return conclude(NEVER, ['NOT_INTERACTIVE']);
  const phrase = `public or my own text, not student work, spend up to ${dollars(limitCents)}`;
  const answer = await io.ask(`\nThis sends the text to Copyscape once and costs real money.\nTo confirm, type exactly:\n${phrase}\n> `);
  if (String(answer).trim() !== phrase) return conclude(NEVER, ['NOT_CONFIRMED']);

  // ---- the one request, through the app's code ----
  const fetch = io.fetch || fetchCompat;
  let status = null, body = null, result = null, failure = null;
  const watch = async (url, options) => {
    const response = await fetch(url, options);
    status = response.status;
    return { ok: response.ok, status: response.status, text: async () => { body = await response.text(); return body; } };
  };
  try { ({ result } = await copyscape.submit(input, { env, settings, fetch: watch })); } catch (error) {
    failure = /^[a-z][a-z0-9_]{0,40}$/u.test(String(error?.code)) ? error.code : 'app_error';
  }
  const reply = describe(body);
  const problems = problemsOf({ status, failure, reply, words: tokens.length });

  // ---- what came back ----
  const { querywords, cost, count, result: found, percent } = reply;
  say('');
  say(`HTTP status: ${status ?? 'none'}`);
  if (failure) say(`Error code: ${failure}`);
  say(`Count field: ${count.state}${count.state === 'valid' ? ` (${count.value})` : ''}`);
  say(`Result field: ${found.state}${['list', 'single result'].includes(found.state) ? ` (${found.readable} readable, ${found.unreadable} unreadable)` : ''}`);
  say(`Words checked by Copyscape: ${querywords.value ?? querywords.state} (we sent ${tokens.length})`);
  say(`Cost: ${cost.state === 'valid' ? `$${cost.value.toFixed(2)}` : cost.state}`);
  let kept = 0;
  if (result) {
    const blocked = settings.excludeQuotes ? inQuotes : new Array(tokens.length).fill(false);
    const place = { text, tokens, blocked, settings };
    // the app reads the same objects of the result field, in the same order
    result.sources.forEach((source, i) => {
      const row = found.rows[i];
      const { outcome, words } = outcomeOf(source, row, place);
      const theirs = numberField(row, source.compared ? 'wordsmatched' : 'minwordsmatched');
      if (outcome === 'KEPT') kept++;
      say(`Result ${i + 1}`);
      say(`  url: ${printableUrl(row.url, env)}`);
      say(`  words matched: Copyscape ${theirs.value ?? theirs.state} (${source.compared ? 'exact' : 'about'}), our app ${words}`);
      say(`  outcome: ${outcome}`);
    });
    const sources = resolveSources(result, place).map((source, i) => ({ ...source, sourceId: `s${i + 1}`, excluded: false }));
    say(`Kept by our app: ${kept} of ${sources.length}`);
    say(`Percentage: Copyscape ${percent.value !== null && percent.value <= 100 ? `${percent.value}%` : 'not given'}, our app ${computeView(sources, tokens).overallPercent}%`);
    say(`Your page: ${pageLine(args.sourceUrl, found.rows)}`);
  }
  if (problems.length) return conclude(UNKNOWN, problems);
  if (count.value === 0) return conclude(NOTHING);
  return conclude(kept ? WORKED : DROPPED);
}

/** One question on the terminal; closing it (Ctrl+C or Ctrl+D) is an empty answer. */
function askTerminal(question, input = process.stdin, output = process.stdout) {
  return new Promise(resolve => {
    const terminal = require('readline').createInterface({ input, output });
    terminal.on('close', () => resolve(''));
    terminal.question(question, answer => { resolve(answer); terminal.close(); });
  });
}

if (require.main === module) {
  // the same file the app loads; it does not override variables already set
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  main(process.argv.slice(2), { interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY), ask: askTerminal })
    .then(code => { process.exitCode = code; })
    .catch(error => {
      process.stderr.write(`Stopped (${String(error?.name || 'Error').replace(/[^A-Za-z]/gu, '').slice(0, 40)}). If you had already confirmed, check your Copyscape account before you try again.\n`);
      process.exitCode = 1;
    });
}

module.exports = { main, askTerminal };
