'use strict';
// scripts/similarityCopyscapeProof.js: one paid Copyscape check of a public text, run by hand, through the app's own code. It must send what
// the app sends, never more than one request, nothing without the typed confirmation, and reach a conclusion only from a clearly valid reply.
// It never prints the username, the key, the text, a title or a matched passage. Fake replies and synthetic words only: a real request fails.
const fs = require('fs');
const os = require('os');
const path = require('path');
const copyscape = require('../src/services/similarity/providers/copyscape');
const { resolveSources } = require('../src/services/similarity/provider');
const { readSettings } = require('../src/services/similarity/policy');
const { tokenize, quoteMask } = require('../src/services/similarity/normalize');
const { computeView } = require('../src/services/similarity/overall');
const F = require('./helpers/similarityProviderFixtures');

const script = () => require('../scripts/similarityCopyscapeProof');
const USER = 'proof-user-name', KEY = 'proofkey0123456789';
const ENV = Object.freeze({ SIMILARITY_ENABLED: 'true', SIMILARITY_PROVIDER: 'copyscape', COPYSCAPE_USERNAME: USER, COPYSCAPE_API_KEY: KEY, NODE_ENV: 'production' });
const words = (seed, n, from = 0) => Array.from({ length: n }, (_, i) => `zq${seed}${i + from}`).join(' ');
const TEXT = words('t', 400);
const PHRASE = 'public or my own text, not student work, spend up to $0.07';
const PAGE = 'https://www.example.test/articles/one';
const row = (over = {}) => ({ index: 1, url: PAGE, title: 'Secrettitle', textsnippet: 'zqsnippet', htmlsnippet: 'zqsnippet', minwordsmatched: '90',
  viewurl: 'https://view.example.test/x', urlwords: 500, wordsmatched: 400, percentmatched: 100, textmatched: TEXT, ...over });
const without = (object, ...keys) => Object.fromEntries(Object.entries(object).filter(([key]) => !keys.includes(key)));
const reply = (results, over = {}) => ({ querywords: 400, cost: 0.05, count: results.length, allwordsmatched: 400, allpercentmatched: 100,
  alltextmatched: TEXT, result: results, ...over });

let dir, realFetch;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copyscape-proof-'));
  realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('REAL NETWORK CALL'); };
});
afterAll(() => { globalThis.fetch = realFetch; fs.rmSync(dir, { recursive: true, force: true }); });

let files = 0;
const fileOf = (content, name = `text-${++files}.txt`) => { const p = path.join(dir, name); fs.writeFileSync(p, content); return p; };
const args = (file, ...more) => ['--file', file, '--max-usd', '0.10', ...more];

/** Runs the script. body: the reply (or an Error, or { status, body }). Every run checks that nothing private was printed. */
async function run({ text = TEXT, argv = null, env = ENV, body = reply([row()]), answer = PHRASE, interactive = true, more = [] } = {}) {
  const answered = body instanceof Error || (body && typeof body.status === 'number' && 'body' in body) ? body : { body };
  const fetch = F.fakeFetch([{ match: () => true, reply: answered }]);
  let out = '';
  const asked = [];
  const io = { env, fetch, interactive, stdout: { write: s => { out += s; } }, stderr: { write: s => { out += s; } },
    ask: async question => { asked.push(question); out += question; return typeof answer === 'function' ? answer(fetch) : answer; } };
  const code = await script().main(argv || args(fileOf(text), ...more), io);
  for (const secret of [USER, KEY, 'zqt', 'zqx', 'zqsnippet', 'Secrettitle', 'view.example.test']) {
    expect({ secret, printed: out.toLowerCase().includes(secret.toLowerCase()) }).toEqual({ secret, printed: false });
  }
  const conclusion = (out.match(/^CONCLUSION: (.*)$/mu) || [])[1] || null;
  const reasons = ((out.match(/^Why: (.*)$/mu) || [])[1] || '').split(', ').filter(Boolean);
  return { code, out, conclusion, reasons, calls: fetch.calls, asked, line: name => (out.match(new RegExp(`^${name}: (.*)$`, 'mu')) || [])[1] };
}
const outcomes = r => [...r.out.matchAll(/^ {2}outcome: (\S+)$/gmu)].map(m => m[1]);

describe('the request', () => {
  test('is byte for byte the app\'s request for this text and these settings', async () => {
    const odd = `${words('t', 200)}\n\n“${words('x', 3)}” café’s\r\n\f\n${words('t', 196, 200)}`;
    for (const env of [ENV, { ...ENV, SIMILARITY_FULL_COMPARISONS: '4' }]) {
      const r = await run({ text: odd, env, answer: f => { expect(f.calls).toHaveLength(0); return PHRASE; } });
      const app = F.fakeFetch([{ match: () => true, reply: { body: reply([]) } }]);
      await copyscape.submit({ text: odd, words: tokenize(odd).length }, { env, settings: readSettings(env).settings, fetch: app });
      expect(r.calls).toHaveLength(1);
      expect({ ...r.calls[0] }).toEqual({ ...app.calls[0] });
    }
  });
  test('the safe parameters, the word counts and the costs are printed before the question', async () => {
    const r = await run();
    expect(r.line('Operation')).toBe('csearch (public internet)');
    expect(r.line('Parameters')).toBe('o=csearch e=UTF-8 f=json c=10 l=0.07; ignore sites (i) not sent; example mode (x) not sent');
    expect(r.line('Words sent')).toBe('400 (the whole file, unchanged)');
    expect(r.line('Words in quotation marks')).toBe('0 (these never count as a match)');
    expect(r.line('Estimated cost')).toBe('$0.05 (Copyscape may charge at most $0.07)');
    expect(r.out.indexOf('Estimated cost')).toBeLessThan(r.out.indexOf(PHRASE));
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toContain(PHRASE);
  });
  test('a byte order mark is left out; everything else is sent as it is', async () => {
    const r = await run({ text: `﻿${TEXT}\r\n` });
    expect(new URLSearchParams(r.calls[0].body).get('t')).toBe(`${TEXT}\r\n`);
  });
});

describe('nothing is sent', () => {
  const nothing = (r, code) => { expect(r.calls).toHaveLength(0); expect(r.code).toBe(code); };
  test.each([['another phrase', 'yes'], ['empty', ''], ['another amount', PHRASE.replace('0.07', '0.06')], ['capitals', PHRASE.toUpperCase()]])(
    'without the exact typed confirmation (%s)', async (_name, answer) => {
      const r = await run({ answer });
      nothing(r, 1);
      expect(r.conclusion).toBe('THE CALL NEVER HAPPENED');
      expect(r.reasons).toEqual(['NOT_CONFIRMED']);
    });
  test('outside an interactive terminal: no question either', async () => {
    const r = await run({ interactive: false });
    nothing(r, 1);
    expect(r.asked).toHaveLength(0);
    expect(r.reasons).toEqual(['NOT_INTERACTIVE']);
  });
  test('with --dry-run: the request is shown, nothing is asked, and there is no conclusion', async () => {
    const r = await run({ more: ['--dry-run'], interactive: false });
    nothing(r, 0);
    expect(r.asked).toHaveLength(0);
    expect(r.line('Parameters')).toContain('o=csearch');
    expect(r.conclusion).toBeNull();
    expect(r.out).toContain('DRY RUN: nothing was sent');
  });
  test.each([
    ['the feature is off', { SIMILARITY_ENABLED: 'false' }, 'SIMILARITY_IS_OFF'],
    ['another provider', { SIMILARITY_PROVIDER: 'copyleaks' }, 'PROVIDER_IS_NOT_COPYSCAPE'],
    ['a misspelled provider', { SIMILARITY_PROVIDER: 'copyscap' }, 'PROVIDER_IS_NOT_COPYSCAPE'],
    ['no key', { COPYSCAPE_API_KEY: '' }, 'COPYSCAPE_NOT_CONFIGURED'],
    ['no username', { COPYSCAPE_USERNAME: ' ' }, 'COPYSCAPE_NOT_CONFIGURED'],
    ['example mode in production', { COPYSCAPE_TEST_MODE: 'true' }, 'EXAMPLE_MODE_IS_ON'],
    ['example mode in development too', { COPYSCAPE_TEST_MODE: 'true', NODE_ENV: 'development' }, 'EXAMPLE_MODE_IS_ON'],
    ['more than the daily stop', { SIMILARITY_DAILY_SPEND_USD: '0.04' }, 'ABOVE_THE_DAILY_SPEND_LIMIT'],
    ['more words than the app checks', { SIMILARITY_MAX_WORDS: '399' }, 'TOO_MANY_WORDS']
  ])('when the app would not check either: %s (also with --dry-run)', async (_name, over, reason) => {
    for (const more of [[], ['--dry-run']]) {
      const r = await run({ env: { ...ENV, ...over }, more });
      nothing(r, 1);
      expect(r.asked).toHaveLength(0);
      expect(r.conclusion).toBe('THE CALL NEVER HAPPENED');
      expect(r.reasons).toEqual([reason]);
    }
  });
  test('when Copyscape could charge more than --max-usd; the same amount is fine', async () => {
    const file = fileOf(TEXT);
    const low = await run({ argv: ['--file', file, '--max-usd', '0.06'] });
    nothing(low, 1);
    expect(low.reasons).toEqual(['LIMIT_ABOVE_MAX_USD']);
    expect((await run({ argv: ['--file', file, '--max-usd', '0.07'] })).calls).toHaveLength(1);
  });
  test('for a file that is not plain public text: not .txt, missing, a folder, empty, not UTF-8, too large, or holding the key', async () => {
    fs.mkdirSync(path.join(dir, 'folder.txt'), { recursive: true });
    const cases = [[fileOf(TEXT, '.env'), 'NOT_A_TXT_FILE'], [fileOf(TEXT, 'page.html'), 'NOT_A_TXT_FILE'], [path.join(dir, 'missing.txt'), 'FILE_NOT_READABLE'],
      [path.join(dir, 'folder.txt'), 'FILE_NOT_READABLE'], [fileOf(''), 'NO_WORDS'], [fileOf(' \n ... \n'), 'NO_WORDS'],
      [fileOf(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x61])), 'NOT_UTF8'], [fileOf('a '.repeat(200000)), 'FILE_TOO_LARGE'],
      [fileOf(`${TEXT} KEY=${KEY}`), 'FILE_CONTAINS_THE_API_KEY']];
    for (const [file, reason] of cases) {
      const r = await run({ argv: args(file) });
      nothing(r, 1);
      expect(r.reasons).toEqual([reason]);
    }
  });
  test('for wrong arguments (usage, exit code 2)', async () => {
    const file = fileOf(TEXT);
    for (const argv of [[], ['--file', file], ['--max-usd', '0.10'], ['--file', file, '--max-usd', '0'], ['--file', file, '--max-usd', '0.31'],
      ['--file', file, '--max-usd', 'x'], ['--file', file, '--max-usd', '1e-1'], args(file, '--yes'), args(file, '--yes', '1'), args(file, '--file', file), args(file, '--source-url'),
      args(file, '--source-url', 'example.test'), args(file, '--source-url', 'file:///etc/hosts'), ['--file', '--dry-run', '--max-usd', '0.10']]) {
      const r = await run({ argv });
      nothing(r, 2);
      expect(r.out).toContain('Usage:');
    }
  });
  test('by a test run without a fake: it refuses before anything else', async () => {
    let out = '';
    const write = { write: s => { out += s; } };
    expect(await script().main(args(fileOf(TEXT)), { env: ENV, stdout: write, stderr: write, interactive: true, ask: async () => PHRASE })).toBe(1);
    expect(out).toContain('TEST_RUN');
    expect(out).not.toContain('REAL NETWORK CALL');
  });
});

describe('the conclusion', () => {
  test('WORKED: results kept, with the app\'s own percentage, word counts, status, cost and the page', async () => {
    const results = [row(), row({ index: 2, url: 'https://copy.example.test/b', wordsmatched: 40, textmatched: words('t', 40) })];
    const r = await run({ body: reply(results), more: ['--source-url', 'http://example.test/articles/one/#top'] });
    expect(r.code).toBe(0);
    expect(r.conclusion).toBe('WORKED');
    expect(r.calls).toHaveLength(1);
    expect(r.line('HTTP status')).toBe('200');
    expect(r.line('Count field')).toBe('valid (2)');
    expect(r.line('Result field')).toBe('list (2 readable, 0 unreadable)');
    expect(r.line('Words checked by Copyscape')).toBe('400 (we sent 400)');
    expect(r.line('Cost')).toBe('$0.05');
    expect(r.line('Kept by our app')).toBe('2 of 2');
    expect(r.line('Percentage')).toBe('Copyscape 100%, our app 100%');
    expect(r.line('Your page')).toBe('found (result 1)');
    expect(outcomes(r)).toEqual(['KEPT', 'KEPT']);
    expect(r.out).toContain('  url: https://www.example.test/articles/one\n');
    expect(r.out).toContain('  words matched: Copyscape 40 (exact), our app 40\n');
    // the same numbers as the app computes from this reply
    const settings = readSettings(ENV).settings, tokens = tokenize(TEXT);
    const { result } = await copyscape.submit({ text: TEXT, words: 400 }, { env: ENV, settings, fetch: F.fakeFetch([{ match: () => true, reply: { body: reply([results[1]]) } }]) });
    const view = computeView(resolveSources(result, { text: TEXT, tokens, blocked: quoteMask(TEXT, tokens), settings }).map((s, i) => ({ ...s, sourceId: `s${i + 1}` })), tokens);
    expect((await run({ body: reply([results[1]], { allpercentmatched: 12 }) })).line('Percentage')).toBe(`Copyscape 12%, our app ${view.overallPercent}%`);
  });
  test('a page that was not found, or only another page of its site, is said; it does not change the conclusion', async () => {
    const other = await run({ more: ['--source-url', 'https://example.test/articles/two'] });
    expect([other.conclusion, other.line('Your page')]).toEqual(['WORKED', 'another page of this site was found, not this one']);
    const none = await run({ more: ['--source-url', 'https://elsewhere.test/'] });
    expect([none.conclusion, none.line('Your page')]).toEqual(['WORKED', 'not found (copies on other sites also prove that the search ran)']);
    expect((await run({ more: ['--source-url', `${PAGE}?id=2`] })).line('Your page')).toContain('another page');
    expect((await run()).line('Your page')).toBe('not given');
    expect(none.calls[0].body).not.toContain('elsewhere');
  });
  test('COPYSCAPE FOUND NOTHING: only a valid count of 0 with no results, the expected words and a cost', async () => {
    for (const body of [reply([]), without(reply([]), 'result'), reply([], { count: '0', querywords: '400', cost: '0.05' })]) {
      const r = await run({ body: { ...body, allwordsmatched: 0, allpercentmatched: 0, alltextmatched: '' } });
      expect([r.code, r.conclusion, r.reasons]).toEqual([0, 'COPYSCAPE FOUND NOTHING', []]);
      expect(r.line('Kept by our app')).toBe('0 of 0');
    }
  });
  test('COPYSCAPE FOUND IT, BUT OUR APP DROPPED IT: the reason for each result', async () => {
    const quoted = `${words('t', 200)} "${words('x', 100)}" ${words('t', 100, 200)}`;
    const results = [
      row({ index: 1, url: 'https://a.example.test/', wordsmatched: undefined, textmatched: undefined, percentmatched: undefined, urlerror: `403 ${KEY}`, minwordsmatched: '77' }),
      row({ index: 2, url: 'https://b.example.test/', ...{ wordsmatched: undefined, textmatched: undefined } }),
      row({ index: 3, url: 'https://c.example.test/', textmatched: words('other', 60), wordsmatched: 60 }),
      row({ index: 4, url: 'https://d.example.test/', textmatched: words('t', 6), wordsmatched: 6 }),
      row({ index: 5, url: 'https://e.example.test/', textmatched: words('x', 100), wordsmatched: 100 }),
      row({ index: 6, url: 'https://f.example.test/', textmatched: '  ', wordsmatched: 5 })
    ];
    const r = await run({ text: quoted, body: reply(results, { allpercentmatched: 25 }) });
    expect([r.code, r.conclusion]).toEqual([0, 'COPYSCAPE FOUND IT, BUT OUR APP DROPPED IT']);
    expect(outcomes(r)).toEqual(['PAGE_NOT_READ', 'NO_FULL_COMPARISON', 'TEXT_NOT_FOUND_IN_ESSAY', 'TOO_SHORT', 'ONLY_IN_QUOTES', 'NO_FULL_COMPARISON']);
    expect(r.out).toContain('  words matched: Copyscape 77 (about), our app 0\n');
    expect(r.out).toContain('  words matched: Copyscape 100 (exact), our app 0\n');
    expect(r.line('Kept by our app')).toBe('0 of 6');
    expect(r.line('Percentage')).toBe('Copyscape 25%, our app 0%');
    expect(r.line('Words in quotation marks')).toBe('100 (these never count as a match)');
    // with the quotes setting off, the quoted match counts
    const counted = await run({ text: quoted, body: reply([results[4]]), env: { ...ENV, SIMILARITY_EXCLUDE_QUOTES: 'false' } });
    expect([counted.conclusion, outcomes(counted)]).toEqual(['WORKED', ['KEPT']]);
    expect(counted.line('Words in quotation marks')).toBe('100 (they count: SIMILARITY_EXCLUDE_QUOTES is false)');
    // the app's own minimum
    const longer = await run({ body: reply([row({ textmatched: words('t', 12) })]), env: { ...ENV, SIMILARITY_MIN_MATCH_WORDS: '13' } });
    expect(outcomes(longer)).toEqual(['TOO_SHORT']);
  });

  test.each([
    ['an empty object', {}, ['QUERYWORDS_MISSING', 'COST_MISSING', 'COUNT_MISSING']],
    ['a list', [], ['REPLY_NOT_AN_OBJECT']],
    ['null', { status: 200, body: 'null' }, ['REPLY_NOT_AN_OBJECT']],
    ['a page of HTML', { status: 200, body: `<html>${KEY}</html>` }, ['REPLY_NOT_JSON']],
    ['an error that is not text', reply([], { error: { message: KEY } }), ['COPYSCAPE_ERROR']],
    ['an empty error', reply([], { error: '' }), ['COPYSCAPE_ERROR']],
    ['count missing', without(reply([]), 'count'), ['COUNT_MISSING']],
    ['count missing, with a result', without(reply([row()]), 'count'), ['COUNT_MISSING']],
    ['count not a number', reply([], { count: 'n/a' }), ['COUNT_INVALID']],
    ['count null', reply([], { count: null }), ['COUNT_INVALID']],
    ['count empty', reply([], { count: '' }), ['COUNT_INVALID']],
    ['count true', reply([], { count: true }), ['COUNT_INVALID']],
    ['count in a list', reply([row()], { count: [1] }), ['COUNT_INVALID']],
    ['count negative',reply([], { count: -1 }), ['COUNT_INVALID']],
    ['count not whole', reply([row()], { count: 1.5 }), ['COUNT_INVALID']],
    ['count 0, with a result', reply([row()], { count: 0 }), ['COUNT_AND_RESULTS_DISAGREE']],
    ['count 5, one result', reply([row()], { count: 5 }), ['COUNT_AND_RESULTS_DISAGREE']],
    ['count 1, no result field', without(reply([], { count: 1 }), 'result'), ['COUNT_AND_RESULTS_DISAGREE']],
    ['result null', reply([], { result: null }), ['RESULTS_UNREADABLE']],
    ['result is text', reply([], { result: `zqt1 ${KEY}` }), ['RESULTS_UNREADABLE']],
    ['an unreadable item', reply([row(), 'zqt1'], { count: 1 }), ['RESULTS_UNREADABLE']],
    ['an item without a url', reply([without(row(), 'url')]), ['RESULTS_UNREADABLE']],
    ['no words checked', reply([], { querywords: 0 }), ['WORDS_CHECKED_TOO_FEW']],
    ['79% of the words checked', reply([row()], { querywords: 319 }), ['WORDS_CHECKED_TOO_FEW']],
    ['far more words than we sent', reply([row()], { querywords: 501 }), ['WORDS_CHECKED_TOO_MANY']],
    ['words checked not a number', reply([row()], { querywords: 'many' }), ['QUERYWORDS_INVALID']],
    ['no cost', without(reply([row()]), 'cost'), ['COST_MISSING']],
    ['cost 0 (example mode is free)', reply([row()], { cost: 0 }), ['NO_COST']],
    ['cost not a number', reply([row()], { cost: 'free' }), ['COST_INVALID']],
    ['an HTTP error', { status: 503, body: '' }, ['HTTP_STATUS_503']],
    ['an HTTP error with a valid body', { status: 500, body: reply([row()]) }, ['HTTP_STATUS_500']],
    ['a timeout', Object.assign(new Error(`aborted ${KEY}`), { name: 'AbortError' }), ['TIMEOUT']],
    ['a network error', new Error(`connect ${KEY} zqt1`), ['NETWORK_ERROR']]
  ])('CAN\'T TELL: %s', async (_name, body, reasons) => {
    const r = await run({ body });
    expect([r.code, r.conclusion, r.reasons]).toEqual([1, 'CAN\'T TELL', reasons]);
    expect(r.calls).toHaveLength(1);                                              // never sent again
    expect(r.out).toContain('Copyscape may have charged for it: check your account before you try again.');
  });
  test('exactly 80% and 125% of the words are the expected count', async () => {
    for (const querywords of [320, 500]) expect((await run({ body: reply([row()], { querywords }) })).conclusion).toBe('WORKED');
  });
  test.each([['No credits remaining', 'insufficient_funds'], ['Username or API key not valid', 'auth'], [`Other ${KEY} ${USER} zqt1`, 'auth'],
    ['Something else zqt1', 'provider_error']])(
    'an error reply from Copyscape: a safe code only (%#)', async (error, code) => {
      const r = await run({ body: { error } });
      expect([r.code, r.conclusion, r.reasons]).toEqual([1, 'CAN\'T TELL', ['COPYSCAPE_ERROR']]);
      expect(r.line('Error code')).toBe(code);
    });
  test('the fields are described, never shown', async () => {
    const shape = async body => { const r = await run({ body }); return [r.line('Count field'), r.line('Result field')]; };
    expect(await shape(reply([row()]))).toEqual(['valid (1)', 'list (1 readable, 0 unreadable)']);
    expect(await shape(reply([], { result: row(), count: 1 }))).toEqual(['valid (1)', 'single result (1 readable, 0 unreadable)']);
    expect(await shape(without(reply([]), 'result', 'count'))).toEqual(['missing', 'missing']);
    expect(await shape(reply([], { result: 'zqt1', count: 'zqt1' }))).toEqual(['invalid', 'unreadable']);
    expect((await run({ body: reply([], { result: row(), count: 1 }) })).conclusion).toBe('WORKED');
    expect((await run({ body: { status: 200, body: 'zqt1' } })).line('Count field')).toBe('missing');
  });
});

describe('the terminal question', () => {
  const { PassThrough } = require('stream');
  const ask = act => {
    const input = new PassThrough(), output = new PassThrough();
    const answer = script().askTerminal('Question> ', input, output);
    act(input);
    return answer.then(value => ({ value, shown: String(output.read()) }));
  };
  test('gives back the typed line only', async () => {
    expect(await ask(input => input.write(`${PHRASE}\nmore\n`))).toEqual({ value: PHRASE, shown: 'Question> ' });
  });
  test('closed without an answer (Ctrl+D, a lost connection): empty, so nothing is sent', async () => {
    expect((await ask(input => input.end())).value).toBe('');
  });
});

describe('what is printed', () => {
  test('a result URL has no login, query or fragment; one that is not http(s), or holds the username or the key, is hidden', async () => {
    const encoded = [...KEY].map(c => `%${c.charCodeAt(0).toString(16)}`).join('');
    const urls = [`https://${USER}:${KEY}@site.example.test:8443/p/q?k=${KEY}&t=zqt1#zqt2`, `https://site.example.test/${KEY}/x`, `https://site.example.test/${encoded}`,
      `https://site.example.test/${encoded.replace(/%/gu, '%25')}`, `https://site.example.test/${USER.toUpperCase()}`, `javascript:alert("${KEY}")`, 'not a url', `https://site.example.test/${'a'.repeat(900)}`];
    const r = await run({ body: reply(urls.map((url, i) => row({ index: i + 1, url }))) });
    const printed = [...r.out.matchAll(/^ {2}url: (.*)$/gmu)].map(m => m[1]);
    expect(printed.slice(0, 7)).toEqual(['https://site.example.test:8443/p/q', ...Array(6).fill('(hidden)')]);
    expect(printed[7].length).toBeLessThanOrEqual(300);
    expect(r.calls).toHaveLength(1);
  });
  test('control characters in a reply cannot change the terminal', async () => {
    const r = await run({ body: reply([row({ url: 'https://site.example.test/\u001b[31m‮red', title: '\u001b[2J' })], { allpercentmatched: '\u001b[31m' }) });
    // eslint-disable-next-line no-control-regex
    expect(r.out).not.toMatch(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F‪-‮]/u);
    expect(r.line('Percentage')).toBe('Copyscape not given, our app 100%');
  });
  test('an ignored setting is named without its value', async () => {
    const r = await run({ env: { ...ENV, SIMILARITY_MIN_MATCH_WORDS: 'zqx-secret' } });
    expect(r.line('Settings ignored because they are not valid')).toBe('SIMILARITY_MIN_MATCH_WORDS');
    expect((await run()).line('Settings ignored because they are not valid')).toBeUndefined();
  });
  test('no full comparisons (c=0): a warning before the question', async () => {
    const r = await run({ env: { ...ENV, SIMILARITY_FULL_COMPARISONS: '0' }, body: reply([without(row(), 'textmatched', 'wordsmatched')]) });
    expect(r.out.indexOf('WARNING: c=0')).toBeGreaterThan(-1);
    expect(r.out.indexOf('WARNING: c=0')).toBeLessThan(r.out.indexOf(PHRASE));
    expect([r.conclusion, outcomes(r)]).toEqual(['COPYSCAPE FOUND IT, BUT OUR APP DROPPED IT', ['NO_FULL_COMPARISON']]);
    expect((await run()).out).not.toContain('WARNING');
  });
  test('the script never connects to the database and has no way around the question', () => {
    const source = fs.readFileSync(path.join(__dirname, '../scripts/similarityCopyscapeProof.js'), 'utf8');
    expect(source).not.toMatch(/mongoose|models\/|MONGO_URI|--yes|console\.(log|error)|\.body\b[^;]*write/u);
  });
});
