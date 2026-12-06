'use strict';
// Similarity providers behind one interface: Copyscape (synchronous, built in full), Copyleaks (asynchronous: submit, then webhooks; built
// against the documented contract with hand-written fixtures, NOT verified against the live service) and the stub. Every request goes to a
// fake fetch: no network. The normalised result and its mapping onto the canonical text (provider.js) are tested here too.
const crypto = require('crypto');
const { getProvider, resolveSources, ProviderError, SOURCE_LABELS } = require('../src/services/similarity/provider');
const copyscape = require('../src/services/similarity/providers/copyscape');
const copyleaks = require('../src/services/similarity/providers/copyleaks');
const stub = require('../src/services/similarity/providers/stub');
const { readSettings, blockedTestMode } = require('../src/services/similarity/policy');
const { tokenize } = require('../src/services/similarity/normalize');
const { computeView } = require('../src/services/similarity/overall');
const F = require('./helpers/similarityProviderFixtures');

const words = (seed, n) => Array.from({ length: n }, (_, i) => `q${seed}${i}`).join(' ');
const settings = (env = {}) => readSettings(env).settings;
const KEY = 'csk-0123456789abcdef';
const CS_ENV = Object.freeze({ COPYSCAPE_USERNAME: 'tester', COPYSCAPE_API_KEY: KEY });
const SECRET = 'w'.repeat(40);
const CL_ENV = Object.freeze({ COPYLEAKS_EMAIL: 'api@example.test', COPYLEAKS_API_KEY: '00000000-0000-0000-0000-000000000000',
  SIMILARITY_WEBHOOK_BASE_URL: 'https://api.example.test', SIMILARITY_WEBHOOK_SECRET: SECRET, SIMILARITY_COPYLEAKS_USD_PER_CREDIT: '0.05' });

describe('getProvider', () => {
  test('by SIMILARITY_PROVIDER; none (the default) or an unknown name: no external provider', () => {
    expect(getProvider({})).toBeNull();
    expect(getProvider({ SIMILARITY_PROVIDER: 'none' })).toBeNull();
    expect(getProvider({ SIMILARITY_PROVIDER: 'turnitin' })).toBeNull();
    expect(getProvider({ SIMILARITY_PROVIDER: 'copyscape' })).toBe(copyscape);
    expect(getProvider({ SIMILARITY_PROVIDER: 'copyleaks' })).toBe(copyleaks);
    expect(getProvider({ SIMILARITY_PROVIDER: 'stub' })).toBe(stub);
  });
  test('every adapter has the same interface; Copyscape is synchronous, Copyleaks asynchronous', () => {
    for (const p of [copyscape, copyleaks, stub]) {
      expect(typeof p.name).toBe('string');
      expect(['sync', 'async']).toContain(p.modeFor({}));
      for (const fn of ['isConfigured', 'estimate', 'submit']) expect(typeof p[fn]).toBe('function');
    }
    expect(copyscape.modeFor({})).toBe('sync');
    expect(copyleaks.modeFor({})).toBe('async');
    expect(stub.modeFor({})).toBe('sync');
    expect(stub.modeFor({ SIMILARITY_STUB_MODE: 'async' })).toBe('async');
  });
});

// A test mode answers with something that is not a check of the essay (example text, a made-up source, mock results). It works only when
// NODE_ENV says exactly development or test: in production, and when NODE_ENV is missing or anything else, no request is sent.
describe('test modes', () => {
  beforeEach(() => copyleaks._resetTokenCache());
  const text = words('a', 40);
  const MODES = [['copyscape', copyscape, CS_ENV, { COPYSCAPE_TEST_MODE: 'true' }, 'COPYSCAPE_TEST_MODE'],
    ['copyscape (capitals, spaces)', copyscape, CS_ENV, { COPYSCAPE_TEST_MODE: ' TRUE ' }, 'COPYSCAPE_TEST_MODE'],
    ['copyleaks', copyleaks, CL_ENV, { COPYLEAKS_SANDBOX: 'true' }, 'COPYLEAKS_SANDBOX'],
    ['stub', stub, {}, {}, 'SIMILARITY_PROVIDER']];
  const BLOCKED = [['production', { NODE_ENV: 'production' }], ['missing', {}], ['empty', { NODE_ENV: '' }], ['staging', { NODE_ENV: 'staging' }],
    ['Test (not exact)', { NODE_ENV: 'Test' }], ['development with a space', { NODE_ENV: 'development ' }]];
  for (const [label, adapter, base, mode, variable] of MODES) {
    test.each(BLOCKED)(`${label}: NODE_ENV %s: not configured, and submit refuses before any request`, async (_name, node) => {
      const env = { ...base, ...mode, ...node };
      const fetch = F.fakeFetch([]);
      expect(adapter.isConfigured(env, settings(CL_ENV))).toBe(false);
      const error = await adapter.submit({ text, words: 40, scanId: 'rb0123456789abcdef01234567' }, { env, settings: settings(CL_ENV), fetch }).catch(e => e);
      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({ code: 'test_mode_blocked', retryable: false, charged: false });
      expect(fetch.calls).toHaveLength(0);
      expect(blockedTestMode(adapter.name, env)).toBe(variable);
    });
    test.each([['development'], ['test']])(`${label}: allowed with NODE_ENV %s`, (NODE_ENV) => {
      const env = { ...base, ...mode, NODE_ENV };
      expect(blockedTestMode(adapter.name, env)).toBeNull();
      expect(adapter.isConfigured(env, settings(CL_ENV))).toBe(true);
    });
  }
  test('the real services work in production and without NODE_ENV; another provider\'s test mode does not stop them', async () => {
    for (const node of [{ NODE_ENV: 'production' }, {}]) {
      for (const off of [{}, { COPYSCAPE_TEST_MODE: 'false', COPYLEAKS_SANDBOX: 'true' }]) {
        const env = { ...CS_ENV, ...node, ...off };
        expect(blockedTestMode('copyscape', env)).toBeNull();
        expect(copyscape.isConfigured(env, settings())).toBe(true);
        const fetch = F.fakeFetch([{ match: () => true, reply: { body: F.copyscapeSearch('') } }]);
        await copyscape.submit({ text, words: 40 }, { env, settings: settings(), fetch });
        expect(fetch.calls).toHaveLength(1);
        expect(new URLSearchParams(fetch.calls[0].body).has('x')).toBe(false);
      }
      expect(copyleaks.isConfigured({ ...CL_ENV, ...node, COPYSCAPE_TEST_MODE: 'true' }, settings(CL_ENV))).toBe(true);
    }
    expect(blockedTestMode('none', { COPYSCAPE_TEST_MODE: 'true', COPYLEAKS_SANDBOX: 'true' })).toBeNull();
  });
});

describe('Copyscape adapter', () => {
  test('configured only with a username and a key', () => {
    expect(copyscape.isConfigured({}, settings())).toBe(false);
    expect(copyscape.isConfigured({ COPYSCAPE_USERNAME: 'u' }, settings())).toBe(false);
    expect(copyscape.isConfigured(CS_ENV, settings())).toBe(true);
  });
  test('estimate: 3 cents for the first 200 words, 1 cent per extra 100 words or part of 100', () => {
    const usd = n => copyscape.estimate(n, settings()).usd;
    expect(usd(1)).toBe(0.03);
    expect(usd(200)).toBe(0.03);
    expect(usd(201)).toBe(0.04);
    expect(usd(300)).toBe(0.04);
    expect(usd(301)).toBe(0.05);
    expect(usd(1000)).toBe(0.11);
  });
  test('one POST with the documented fields, a spend limit, JSON format and full comparisons; test mode only when asked', async () => {
    const text = words('a', 240);
    const fetch = F.fakeFetch([{ match: url => url === 'https://www.copyscape.com/api/', reply: { body: F.copyscapeSearch(words('a', 14)) } }]);
    await copyscape.submit({ text, words: 240 }, { env: CS_ENV, settings: settings(), fetch });
    expect(fetch.calls).toHaveLength(1);
    const call = fetch.calls[0];
    expect(call.method).toBe('POST');
    expect(call.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    const form = Object.fromEntries(new URLSearchParams(call.body));
    expect(form).toEqual({ u: 'tester', k: KEY, o: 'csearch', e: 'UTF-8', t: text, f: 'json', c: '10', l: '0.06' });
    const testMode = F.fakeFetch([{ match: () => true, reply: { body: F.copyscapeSearch('') } }]);
    await copyscape.submit({ text, words: 240 }, { env: { ...CS_ENV, COPYSCAPE_TEST_MODE: 'true', NODE_ENV: 'test' },   // changed on purpose: only with NODE_ENV development or test
      settings: settings(), fetch: testMode });
    expect(new URLSearchParams(testMode.calls[0].body).get('x')).toBe('1');
  });
  test('the result: compared results carry their matched text; the others are found but not compared', async () => {
    const fetch = F.fakeFetch([{ match: () => true, reply: { body: F.copyscapeSearch('matched words here') } }]);
    const out = await copyscape.submit({ text: words('a', 240), words: 240 }, { env: CS_ENV, settings: settings(), fetch });
    expect(out.state).toBe('completed');
    expect(out.result).toEqual({ units: 240, costUsd: 0.04, queryWords: 240, resultCount: 2, sources: [
      { kind: 'web', title: 'Example page one', url: 'https://example.test/page-one', viewUrl: 'https://view.example.test/c/abc',
        compared: true, matchedWords: 14, fragments: ['matched words here'], passages: null },
      { kind: 'web', title: 'Example page two', url: 'https://example.test/page-two', viewUrl: 'https://view.example.test/c/def',
        compared: false, matchedWords: 9, fragments: null, passages: null }] });
  });
  test('one result sent as a single object (not an array) is still read; counts given as strings are numbers', async () => {
    const one = { ...F.copyscapeSearch('matched words here'), count: '1', querywords: '107' };
    one.result = one.result[0];
    const fetch = F.fakeFetch([{ match: () => true, reply: { body: one } }]);
    const out = await copyscape.submit({ text: words('a', 107), words: 107 }, { env: CS_ENV, settings: settings(), fetch });
    expect(out.result).toMatchObject({ queryWords: 107, resultCount: 1 });
    expect(out.result.sources).toHaveLength(1);
    expect(out.result.sources[0]).toMatchObject({ compared: true, fragments: ['matched words here'], matchedWords: 14 });
  });
  test('no result field (nothing found) is an empty list; results counted but not readable are logged as counts only', async () => {
    const logger = require('../src/utils/logger');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const none = F.fakeFetch([{ match: () => true, reply: { body: { querywords: 107, cost: 0.03, count: 0 } } }]);
      const empty = await copyscape.submit({ text: words('a', 107), words: 107 }, { env: CS_ENV, settings: settings(), fetch: none });
      expect(empty.result).toMatchObject({ resultCount: 0, sources: [] });
      expect(warn).not.toHaveBeenCalled();
      const odd = F.fakeFetch([{ match: () => true, reply: { body: { querywords: 107, cost: 0.03, count: 3, result: 'unexpected secret text' } } }]);
      const lost = await copyscape.submit({ text: words('a', 107), words: 107 }, { env: CS_ENV, settings: settings(), fetch: odd });
      expect(lost.result).toMatchObject({ resultCount: 3, sources: [] });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toEqual({ event: 'similarity.copyscape.results_unread', count: 3, read: 0 });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret|qa\d/u);
    } finally { warn.mockRestore(); }
  });
  test('an error answer becomes a coded ProviderError; the key and the text never appear in it', async () => {
    const text = words('secretessay', 30);
    for (const [message, code, charged] of [['No credits remaining', 'insufficient_funds', false], ['Username or API key not valid', 'auth', false],
      ['Something else', 'provider_error', false]]) {
      const fetch = F.fakeFetch([{ match: () => true, reply: { body: { error: message } } }]);
      const error = await copyscape.submit({ text, words: 30 }, { env: CS_ENV, settings: settings(), fetch }).catch(e => e);
      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({ code, charged });
      expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(new RegExp(`${KEY}|qsecretessay|tester`));
    }
  });
  test('a timeout may have been charged; a bad answer and an HTTP error are coded', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const timeout = await copyscape.submit({ text: 'x', words: 1 }, { env: CS_ENV, settings: settings(), fetch: F.fakeFetch([{ match: () => true, reply: abort }]) }).catch(e => e);
    expect(timeout).toMatchObject({ code: 'timeout', charged: true, retryable: true });
    const bad = await copyscape.submit({ text: 'x', words: 1 }, { env: CS_ENV, settings: settings(), fetch: F.fakeFetch([{ match: () => true, reply: { body: 'not json' } }]) }).catch(e => e);
    expect(bad).toMatchObject({ code: 'bad_response' });
    const http = await copyscape.submit({ text: 'x', words: 1 }, { env: CS_ENV, settings: settings(), fetch: F.fakeFetch([{ match: () => true, reply: { status: 503, body: {} } }]) }).catch(e => e);
    expect(http).toMatchObject({ code: 'http_503', retryable: true, charged: false });
  });
});

describe('Copyleaks adapter (documented contract; not verified against the live service)', () => {
  beforeEach(() => copyleaks._resetTokenCache());
  const SCAN = 'rb0123456789abcdef01234567';
  const login = { match: url => url === 'https://id.copyleaks.com/v3/account/login/api',
    reply: { body: { access_token: 'tok-1', '.issued': new Date().toISOString(), '.expires': new Date(Date.now() + 48 * 3600e3).toISOString() } } };
  const submitRoute = { match: url => url.startsWith('https://api.copyleaks.com/v3/scans/submit/file/'), reply: { status: 201, body: '' } };

  test('configured only with an email, a key, a public webhook (https + secret) and a price per credit', () => {
    expect(copyleaks.isConfigured(CL_ENV, settings(CL_ENV))).toBe(true);
    for (const missing of ['COPYLEAKS_EMAIL', 'COPYLEAKS_API_KEY', 'SIMILARITY_WEBHOOK_BASE_URL', 'SIMILARITY_WEBHOOK_SECRET', 'SIMILARITY_COPYLEAKS_USD_PER_CREDIT']) {
      const env = { ...CL_ENV, [missing]: '' };
      expect(copyleaks.isConfigured(env, settings(env))).toBe(false);
    }
  });
  test('budget: the per-check maximum and the monthly stop in credits (Copyscape has none)', () => {
    expect(copyleaks.budget(settings(CL_ENV))).toEqual({ perCheck: 4, monthly: 90 });
    expect(copyleaks.budget(settings({ SIMILARITY_COPYLEAKS_MONTHLY_CREDITS: '12', SIMILARITY_COPYLEAKS_MAX_CREDITS_PER_CHECK: '2' }))).toEqual({ perCheck: 2, monthly: 12 });
    expect(copyscape.budget).toBeUndefined();
  });
  test('estimate: 1 credit per 250 words or part, times the configured price', () => {
    const s = settings(CL_ENV);
    expect(copyleaks.estimate(1, s)).toEqual({ units: 1, usd: 0.05 });
    expect(copyleaks.estimate(250, s)).toEqual({ units: 1, usd: 0.05 });
    expect(copyleaks.estimate(251, s)).toEqual({ units: 2, usd: 0.1 });
  });
  test('submit: logs in once (token cached), PUTs the text as base64 with webhooks, secret header, signed payload, short retention, no hub indexing', async () => {
    const fetch = F.fakeFetch([login, submitRoute]);
    const text = words('b', 60);
    const out = await copyleaks.submit({ text, words: 60, scanId: SCAN }, { env: CL_ENV, settings: settings(CL_ENV), fetch });
    expect(out).toEqual({ state: 'submitted', externalRef: SCAN, pending: { stage: 'scanning' } });
    await copyleaks.submit({ text, words: 60, scanId: `${SCAN.slice(0, -1)}9` }, { env: CL_ENV, settings: settings(CL_ENV), fetch });
    expect(fetch.calls.filter(c => c.url.includes('/login/')).length).toBe(1);
    const put = fetch.calls[1];
    expect(put.method).toBe('PUT');
    expect(put.url).toBe(`https://api.copyleaks.com/v3/scans/submit/file/${SCAN}`);
    expect(put.headers.Authorization).toBe('Bearer tok-1');
    const body = JSON.parse(put.body);
    expect(Buffer.from(body.base64, 'base64').toString('utf8')).toBe(text);
    expect(body.filename).toBe('essay.txt');
    expect(body.properties).toEqual({ action: 0, sandbox: false, expiration: 24, scanMethodAlgorithm: 0,
      developerPayload: crypto.createHmac('sha256', SECRET).update(`copyleaks:${SCAN}`).digest('hex'),
      webhooks: { status: `https://api.example.test/api/similarity/webhooks/copyleaks/{STATUS}/${SCAN}`,
        statusHeaders: [['X-Similarity-Webhook-Secret', SECRET]] },
      scanning: { internet: true, copyleaksDb: { includeMySubmissions: false, includeOthersSubmissions: false } },
      indexing: { copyleaksDb: false }, exclude: { quotes: true }, filters: { minCopiedWords: 8 } });
  });
  test('privacy: the essay is never added to, or compared with, the Shared Data Hub or a Private Cloud Hub (explicit, not by default)', async () => {
    const fetch = F.fakeFetch([login, submitRoute]);
    await copyleaks.submit({ text: words('b', 20), words: 20, scanId: SCAN }, { env: CL_ENV, settings: settings(CL_ENV), fetch });
    const { properties } = JSON.parse(fetch.calls[1].body);
    expect(properties.action).toBe(0);                                    // 2 would be "index only"
    expect(properties.indexing).toEqual({ copyleaksDb: false });          // never indexed into the Shared Data Hub, no repository
    expect(properties.scanning.copyleaksDb).toEqual({ includeMySubmissions: false, includeOthersSubmissions: false });
    expect(properties.scanning.repositories).toBeUndefined();
    expect(properties.sandbox).toBe(false);
  });
  test('sandbox when COPYLEAKS_SANDBOX=true; a token close to expiry is renewed', async () => {
    const expiring = { ...login, reply: { body: { access_token: 'tok-old', '.expires': new Date(Date.now() + 60e3).toISOString() } } };
    const fetch = F.fakeFetch([expiring, submitRoute]);
    await copyleaks.submit({ text: words('b', 20), words: 20, scanId: SCAN }, { env: { ...CL_ENV, COPYLEAKS_SANDBOX: 'true', NODE_ENV: 'test' },   // changed on purpose, as above
      settings: settings(CL_ENV), fetch });
    await copyleaks.submit({ text: words('b', 20), words: 20, scanId: SCAN }, { env: CL_ENV, settings: settings(CL_ENV), fetch });
    expect(fetch.calls.filter(c => c.url.includes('/login/')).length).toBe(2);
    expect(JSON.parse(fetch.calls[1].body).properties.sandbox).toBe(true);
  });
  test('a text under 6 words is not sent; login and submit errors are coded and never carry the key', async () => {
    await expect(copyleaks.submit({ text: 'too short', words: 2, scanId: SCAN }, { env: CL_ENV, settings: settings(CL_ENV), fetch: F.fakeFetch([]) }))
      .rejects.toMatchObject({ code: 'too_short', charged: false, retryable: false });
    const badLogin = F.fakeFetch([{ ...login, reply: { status: 401, body: { error: { id: 'invalid_credentials', code: 2 } } } }]);
    const e1 = await copyleaks.submit({ text: words('b', 20), words: 20, scanId: SCAN }, { env: CL_ENV, settings: settings(CL_ENV), fetch: badLogin }).catch(e => e);
    expect(e1).toMatchObject({ code: 'auth', charged: false, retryable: false });
    const limited = F.fakeFetch([{ ...login, reply: { status: 429, body: {} } }]);
    const e2 = await copyleaks.submit({ text: words('b', 20), words: 20, scanId: SCAN }, { env: CL_ENV, settings: settings(CL_ENV), fetch: limited }).catch(e => e);
    expect(e2).toMatchObject({ code: 'rate_limited', retryable: true });
    const noCredits = F.fakeFetch([login, { ...submitRoute, reply: { status: 400, body: { error: { id: 'insufficient_credits', code: 13 } } } }]);
    const e3 = await copyleaks.submit({ text: words('b', 20), words: 20, scanId: SCAN }, { env: CL_ENV, settings: settings(CL_ENV), fetch: noCredits }).catch(e => e);
    expect(e3).toMatchObject({ code: 'insufficient_credits', charged: false });
    expect(JSON.stringify([e1, e2, e3]) + e1.message + e3.message).not.toMatch(/00000000-0000|api@example/);
  });
  test('409 on submit (this scan id was already submitted, e.g. a retry after a timeout): treated as submitted, no new scan', async () => {
    const again = F.fakeFetch([login, { ...submitRoute, reply: { status: 409, body: { error: { id: 'conflict' } } } }]);
    const out = await copyleaks.submit({ text: words('b', 20), words: 20, scanId: SCAN }, { env: CL_ENV, settings: settings(CL_ENV), fetch: again });
    expect(out).toEqual({ state: 'submitted', externalRef: SCAN, pending: { stage: 'scanning' } });
    expect(again.calls.filter(c => c.url.includes('/scans/submit/file/'))).toHaveLength(1);
  });
  test('error 46 (the explicit "do not index" refused) keeps its own code: not retried, not charged', async () => {
    const refused = F.fakeFetch([login, { ...submitRoute, reply: { status: 400, body: { error: { type: 'invalid_request_error', id: 'no_repos_or_db_to_index', code: 46 } } } }]);
    const error = await copyleaks.submit({ text: words('b', 20), words: 20, scanId: SCAN }, { env: CL_ENV, settings: settings(CL_ENV), fetch: refused }).catch(e => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ code: 'no_repos_or_db_to_index', retryable: false, charged: false });
  });
  test('webhook verification: the secret header (constant time) and the signed payload for status events', () => {
    const payload = copyleaks.payloadFor(SCAN, CL_ENV);
    expect(copyleaks.verifyWebhook({ 'x-similarity-webhook-secret': SECRET }, { developerPayload: payload }, SCAN, CL_ENV, { status: true })).toBe(true);
    expect(copyleaks.verifyWebhook({ 'x-similarity-webhook-secret': SECRET }, { developerPayload: payload }, 'other-scan', CL_ENV, { status: true })).toBe(false);
    expect(copyleaks.verifyWebhook({ 'x-similarity-webhook-secret': 'x'.repeat(40) }, { developerPayload: payload }, SCAN, CL_ENV, { status: true })).toBe(false);
    expect(copyleaks.verifyWebhook({}, { developerPayload: payload }, SCAN, CL_ENV, { status: true })).toBe(false);
    expect(copyleaks.verifyWebhook({ 'x-similarity-webhook-secret': SECRET }, {}, SCAN, CL_ENV, { status: false })).toBe(true);
    expect(copyleaks.verifyWebhook({ 'x-similarity-webhook-secret': SECRET }, {}, SCAN, {}, { status: false })).toBe(false);
  });
  test('completed: asks for one export of the results (most matched first) and the crawled version, every upload carrying the secret', async () => {
    const fetch = F.fakeFetch([login, { match: url => url.includes('/v3/downloads/'), reply: { status: 202, body: {} } }]);
    const next = await copyleaks.onStatus('completed', F.copyleaksCompleted(SCAN), { stage: 'scanning' }, SCAN, { env: CL_ENV, settings: settings(CL_ENV), fetch });
    expect(next.state).toBe('waiting');
    expect(next.pending.stage).toBe('exporting');
    expect(next.pending.summary).toEqual({ totalWords: 60, credits: 1, results: [
      { id: 'r-web-1', kind: 'web', title: 'Example web page', url: 'https://example.test/web-1', matchedWords: 12 },
      { id: 'r-repo-1', kind: 'repository', title: 'Journal article', url: null, matchedWords: 10 },
      { id: 'r-db-1', kind: 'repository', title: 'Shared hub document', url: null, matchedWords: 8 }] });
    const exportCall = fetch.calls.find(c => c.url.includes('/v3/downloads/'));
    expect(exportCall.method).toBe('POST');
    expect(exportCall.url).toBe(`https://api.copyleaks.com/v3/downloads/${SCAN}/export/${next.pending.exportId}`);
    expect(next.pending.exportId).toMatch(/^[a-z0-9]{3,36}$/);
    const body = JSON.parse(exportCall.body);
    const base = `https://api.example.test/api/similarity/webhooks/copyleaks/export/${SCAN}`;
    const header = [['X-Similarity-Webhook-Secret', SECRET]];
    expect(body).toEqual({ completionWebhook: `${base}/completed`, completionWebhookHeaders: header, maxRetries: 3,
      crawledVersion: { endpoint: `${base}/crawled`, verb: 'POST', headers: header },
      results: ['r-web-1', 'r-repo-1', 'r-db-1'].map(id => ({ id, endpoint: `${base}/results/${id}`, verb: 'POST', headers: header })) });
  });
  test('a duplicate completed event (delivery is at least once) is ignored once the export was asked for', async () => {
    const fetch = F.fakeFetch([login, { match: url => url.includes('/v3/downloads/'), reply: { status: 202, body: {} } }]);
    const ctx = { env: CL_ENV, settings: settings(CL_ENV), fetch };
    const first = await copyleaks.onStatus('completed', F.copyleaksCompleted(SCAN), { stage: 'scanning' }, SCAN, ctx);
    expect(await copyleaks.onStatus('completed', F.copyleaksCompleted(SCAN), first.pending, SCAN, ctx)).toEqual({ state: 'ignored' });
    expect(fetch.calls.filter(c => c.url.includes('/v3/downloads/'))).toHaveLength(1);
  });
  const deleteRoute = { match: url => url === 'https://api.copyleaks.com/v3.1/scans/delete', reply: { status: 202, body: {} } };
  const deletesOf = fetch => fetch.calls.filter(c => c.url.endsWith('/v3.1/scans/delete')).map(c => JSON.parse(c.body));
  test('completed with no results: done at once, no export, and the scan is deleted', async () => {
    const empty = F.copyleaksCompleted(SCAN);
    empty.results.internet = []; empty.results.database = []; empty.results.repositories = [];
    const fetch = F.fakeFetch([login, deleteRoute]);
    const next = await copyleaks.onStatus('completed', empty, { stage: 'scanning' }, SCAN, { env: CL_ENV, settings: settings(CL_ENV), fetch });
    expect(next).toEqual({ state: 'completed', result: { units: 1, costUsd: 0.05, queryWords: 60, resultCount: 0, sources: [], foreignText: null, partial: false } });
    expect(fetch.calls.filter(c => c.url.includes('/downloads/'))).toEqual([]);
    expect(deletesOf(fetch)).toEqual([{ scans: [{ id: SCAN }], purge: true }]);
  });
  test('an error event fails the job without a charge and deletes the scan; other events are ignored', async () => {
    const fetch = F.fakeFetch([login, deleteRoute]);
    const ctx = { env: CL_ENV, settings: settings(CL_ENV), fetch };
    expect(await copyleaks.onStatus('error', F.copyleaksError(), { stage: 'scanning' }, SCAN, ctx)).toEqual({ state: 'failed', errorId: 'insufficient_credits', charged: false });
    expect(deletesOf(fetch)).toEqual([{ scans: [{ id: SCAN }], purge: true }]);
    expect(await copyleaks.onStatus('creditschecked', {}, { stage: 'scanning' }, SCAN, ctx)).toEqual({ state: 'ignored' });
    expect(await copyleaks.onStatus('indexed', {}, { stage: 'scanning' }, SCAN, ctx)).toEqual({ state: 'ignored' });
  });
  test('the uploads keep only match positions (never the matched page text); export completed builds the normalised result and deletes the scan', async () => {
    const fetch = F.fakeFetch([login, { match: url => url.includes('/v3/downloads/'), reply: { status: 202, body: {} } },
      { match: url => url === 'https://api.copyleaks.com/v3.1/scans/delete', reply: { status: 202, body: {} } }]);
    const ctx = { env: CL_ENV, settings: settings(CL_ENV), fetch };
    let pending = (await copyleaks.onStatus('completed', F.copyleaksCompleted(SCAN), { stage: 'scanning' }, SCAN, ctx)).pending;
    pending = copyleaks.onExportUpload('results', 'r-web-1', F.copyleaksResult({ starts: [0, 40], lengths: [20, 15] }), pending);
    pending = copyleaks.onExportUpload('results', 'r-unknown', F.copyleaksResult({ starts: [0], lengths: [5] }), pending);
    pending = copyleaks.onExportUpload('crawled', null, F.copyleaksCrawled('the crawled text'), pending);
    expect(JSON.stringify(pending)).not.toMatch(/never store/);
    expect(pending.results).toEqual({ 'r-web-1': [{ start: 0, length: 20 }, { start: 40, length: 15 }] });
    const done = await copyleaks.onExportCompleted(F.copyleaksExportCompleted(true), pending, SCAN, ctx);
    expect(done).toEqual({ state: 'completed', result: { units: 1, costUsd: 0.05, queryWords: 60, resultCount: 3, foreignText: 'the crawled text', partial: true, sources: [
      { kind: 'web', title: 'Example web page', url: 'https://example.test/web-1', viewUrl: null, compared: true, matchedWords: 12, fragments: null,
        passages: [{ start: 0, length: 20 }, { start: 40, length: 15 }] },
      { kind: 'repository', title: 'Journal article', url: null, viewUrl: null, compared: false, matchedWords: 10, fragments: null, passages: null },
      { kind: 'repository', title: 'Shared hub document', url: null, viewUrl: null, compared: false, matchedWords: 8, fragments: null, passages: null }] } });
    const del = fetch.calls.find(c => c.url.endsWith('/v3.1/scans/delete'));
    expect(del.method).toBe('PATCH');
    expect(JSON.parse(del.body)).toEqual({ scans: [{ id: SCAN }], purge: true });
  });
  describe('a partial export: the report completes with what arrived; the rest is found but not compared; the scan is deleted', () => {
    const summary = { totalWords: 60, credits: 1, results: [
      { id: 'r-web-1', kind: 'web', title: 'Page one', url: 'https://example.test/one', matchedWords: 12 },
      { id: 'r-web-2', kind: 'web', title: 'Page two', url: 'https://example.test/two', matchedWords: 9 }] };
    const pending = { stage: 'exporting', exportId: 'x1', summary, results: { 'r-web-1': [{ start: 0, length: 20 }] }, crawledText: 'the crawled text' };
    const compared = done => done.result.sources.map(src => [src.url, src.compared, src.passages]);
    const run = async (body, pend) => {
      const fetch = F.fakeFetch([login, deleteRoute]);
      const done = await copyleaks.onExportCompleted(body, pend, SCAN, { env: CL_ENV, settings: settings(CL_ENV), fetch });
      expect(deletesOf(fetch)).toEqual([{ scans: [{ id: SCAN }], purge: true }]);
      return done;
    };
    test('one upload failed: the uploaded result is compared, the other is not; partial', async () => {
      const body = { completed: true, tasks: [{ endpoint: 'a', httpStatusCode: 200, isHealthy: true }, { endpoint: 'b', httpStatusCode: 500, isHealthy: false }] };
      const done = await run(body, { ...pending, results: { ...pending.results, 'r-web-2': [] } });
      expect(done.state).toBe('completed');
      expect(done.result.partial).toBe(true);
      expect(compared(done)).toEqual([['https://example.test/one', true, [{ start: 0, length: 20 }]], ['https://example.test/two', false, null]]);
      expect(done.result.sources[1].matchedWords).toBe(9);
    });
    test('the export not completed on the Copyleaks side: the same', async () => {
      const done = await run({ completed: false, tasks: [] }, { ...pending, results: { ...pending.results, 'r-web-2': [] } });
      expect(done).toMatchObject({ state: 'completed', result: { partial: true } });
      expect(compared(done)[0][1]).toBe(true);
    });
    test('healthy, but a result never arrived: partial', async () => {
      const done = await run(F.copyleaksExportCompleted(true), pending);
      expect(done.result.partial).toBe(true);
      expect(compared(done).map(c => c[1])).toEqual([true, false]);
    });
    test('without the crawled text no position can be placed: every source is found but not compared; partial', async () => {
      const done = await run(F.copyleaksExportCompleted(true), { ...pending, results: { ...pending.results, 'r-web-2': [] }, crawledText: undefined });
      expect(done.result).toMatchObject({ partial: true, foreignText: null });
      expect(compared(done)).toEqual([['https://example.test/one', false, null], ['https://example.test/two', false, null]]);
    });
    test('everything arrived: not partial', async () => {
      const done = await run(F.copyleaksExportCompleted(true), { ...pending, results: { ...pending.results, 'r-web-2': [] } });
      expect(done.result.partial).toBe(false);
      expect(done.result.crawled).toBeUndefined();
    });
    test('the crawled version never uploaded: said as missing', async () => {
      const done = await run(F.copyleaksExportCompleted(true), { ...pending, results: { ...pending.results, 'r-web-2': [] }, crawledText: undefined });
      expect(done.result).toMatchObject({ partial: true, foreignText: null, crawled: 'missing' });
    });
    // the documented crawled version carries its text in text.value; an upload without it (or with no word in it) places nothing
    test.each([
      ['without text.value', { metadata: { words: 0, excluded: 0 }, text: { exclude: { starts: [], lengths: [], reasons: [] }, pages: { startPosition: [0] } } }],
      ['with an empty text.value', F.copyleaksCrawled('')],
      ['with white space only', F.copyleaksCrawled(' \t\n ')],
      ['with text.value not a string', F.copyleaksCrawled(42)]
    ])('a crawled version uploaded %s counts as missing: partial, every source found but not compared, said as empty', async (_, body) => {
      const uploaded = copyleaks.onExportUpload('crawled', null, body, { ...pending, results: { ...pending.results, 'r-web-2': [] }, crawledText: undefined });
      const done = await run(F.copyleaksExportCompleted(true), uploaded);
      expect(done.result).toMatchObject({ partial: true, foreignText: null, crawled: 'empty' });
      expect(compared(done)).toEqual([['https://example.test/one', false, null], ['https://example.test/two', false, null]]);
    });
    test('the delete failing never changes the outcome', async () => {
      const fetch = F.fakeFetch([login, { ...deleteRoute, reply: { status: 500, body: {} } }]);
      const done = await copyleaks.onExportCompleted(F.copyleaksExportCompleted(true), pending, SCAN, { env: CL_ENV, settings: settings(CL_ENV), fetch });
      expect(done.state).toBe('completed');
    });
  });
  test('remove deletes the scan (purge) and never throws', async () => {
    const fetch = F.fakeFetch([login, { ...deleteRoute, reply: { status: 404, body: {} } }]);
    await expect(copyleaks.remove(SCAN, { env: CL_ENV, settings: settings(CL_ENV), fetch })).resolves.toBeUndefined();
    expect(deletesOf(fetch)).toEqual([{ scans: [{ id: SCAN }], purge: true }]);
  });
  test('a delete that fails is logged as a warning with the scan id only (no text, key, email or token); a delete that works logs nothing', async () => {
    const logger = require('../src/utils/logger');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const ok = F.fakeFetch([login, { ...deleteRoute, reply: { status: 202, body: {} } }]);
      await copyleaks.remove(SCAN, { env: CL_ENV, settings: settings(CL_ENV), fetch: ok });
      expect(deletesOf(ok)).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
      const failures = [
        F.fakeFetch([login, { ...deleteRoute, reply: { status: 404, body: { error: 'scan text here' } } }]),
        F.fakeFetch([login, { ...deleteRoute, reply: { status: 500, body: {} } }]),
        F.fakeFetch([login, { ...deleteRoute, reply: new Error('socket hang up') }])];
      for (const fetch of failures) {
        warn.mockClear();
        await expect(copyleaks.remove(SCAN, { env: CL_ENV, settings: settings(CL_ENV), fetch })).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]).toEqual([{ event: 'similarity.copyleaks.delete_failed', scanId: SCAN }]);
      }
      // the sign-in itself refused: no delete was sent, still logged
      warn.mockClear();
      copyleaks._resetTokenCache();
      const refused = F.fakeFetch([{ match: url => url.endsWith('/v3/account/login/api'), reply: { status: 401, body: {} } }]);
      await expect(copyleaks.remove(SCAN, { env: CL_ENV, settings: settings(CL_ENV), fetch: refused })).resolves.toBeUndefined();
      expect(warn.mock.calls).toEqual([[{ event: 'similarity.copyleaks.delete_failed', scanId: SCAN }]]);
      const logged = JSON.stringify(warn.mock.calls);
      for (const secret of [CL_ENV.COPYLEAKS_API_KEY, CL_ENV.COPYLEAKS_EMAIL, CL_ENV.SIMILARITY_WEBHOOK_SECRET, 'scan text here', 'socket hang up']) expect(logged).not.toContain(secret);
    } finally {
      warn.mockRestore();
      copyleaks._resetTokenCache();
    }
  });
  test('resend asks Copyleaks to send the status webhook again', async () => {
    const fetch = F.fakeFetch([login, { match: url => url.endsWith('/webhooks/resend'), reply: { status: 202, body: {} } }]);
    await copyleaks.resend(SCAN, { env: CL_ENV, settings: settings(CL_ENV), fetch });
    const call = fetch.calls.find(c => c.url.endsWith('/webhooks/resend'));
    expect(call).toMatchObject({ method: 'POST', url: `https://api.copyleaks.com/v3/scans/${SCAN}/webhooks/resend` });
  });
});

describe('stub provider (tests and local QA)', () => {
  test('synchronous by default: one web source matching the essay\'s first 12 words, no cost', async () => {
    const text = words('c', 40);
    const out = await stub.submit({ text, words: 40, scanId: 'x' }, { env: { NODE_ENV: 'test' }, settings: settings() });   // changed on purpose: a test mode needs NODE_ENV
    expect(out.state).toBe('completed');
    expect(out.result.sources).toEqual([{ kind: 'web', title: 'Example source (stub)', url: 'https://example.test/stub-source', viewUrl: null,
      compared: true, matchedWords: 12, fragments: [text.split(' ').slice(0, 12).join(' ')], passages: null }]);
    expect(out.result.costUsd).toBe(0);
  });
  test('asynchronous on request: submitted, then completed by polling', async () => {
    const env = { SIMILARITY_STUB_MODE: 'async', NODE_ENV: 'test' };   // changed on purpose, as above
    const out = await stub.submit({ text: words('c', 40), words: 40, scanId: 'stub-1' }, { env, settings: settings() });
    expect(out).toMatchObject({ state: 'submitted', externalRef: 'stub-1' });
    const polled = await stub.poll('stub-1', out.pending, { env, settings: settings() });
    expect(polled.state).toBe('completed');
    expect(polled.result.sources).toHaveLength(1);
  });
});

describe('resolveSources: the normalised result onto the canonical text', () => {
  const text = `${words('d', 10)} ${words('m', 20)} ${words('e', 10)}`;
  const tokens = tokenize(text);
  const blocked = new Array(tokens.length).fill(false);
  const s = settings();
  test('positions on the same text are used; matched text is located; not compared stays without spans; labels are generic', () => {
    const start = tokens[10].start;
    const out = resolveSources({ foreignText: text, sources: [
      { kind: 'web', title: 'P', url: 'https://example.test/p', viewUrl: null, compared: true, matchedWords: 20, fragments: null,
        passages: [{ start, length: tokens[29].end - start }] },
      { kind: 'repository', title: 'J', url: null, viewUrl: null, compared: true, matchedWords: 12, fragments: [words('m', 12)], passages: null },
      { kind: 'web', title: 'N', url: 'https://example.test/n', viewUrl: 'https://view.example.test/n', compared: false, matchedWords: 9, fragments: null, passages: null }] },
    { text, tokens, blocked, settings: s });
    expect(out.map(x => [x.kind, x.label, x.compared, x.spans.map(sp => [sp.wordStart, sp.wordEnd])])).toEqual([
      ['web', SOURCE_LABELS.web, true, [[10, 30]]], ['repository', SOURCE_LABELS.repository, true, [[10, 22]]], ['web', SOURCE_LABELS.web, false, []]]);
    expect(out[2]).toMatchObject({ approxWords: 9, viewUrl: 'https://view.example.test/n', url: 'https://example.test/n', title: 'N' });
    expect(SOURCE_LABELS).toEqual({ web: 'Internet source', repository: 'Published or institutional source', internal: 'Another submission in Rubrilo' });
  });
  test('a compared source whose text cannot be found in the essay is kept as not compared', () => {
    const out = resolveSources({ foreignText: null, sources: [{ kind: 'web', title: 'P', url: 'https://example.test/p', viewUrl: null, compared: true,
      matchedWords: 9, fragments: ['nothing like the essay at all here today'], passages: null }] }, { text, tokens, blocked, settings: s });
    expect(out[0]).toMatchObject({ compared: false, approxWords: 9, spans: [] });
  });
  describe('Copyleaks positions: short runs split by up to 2 unmarked words are kept together against the minimum (8); the gap words never count', () => {
    const gtext = words('g', 40);
    const gt = tokenize(gtext);
    const none = new Array(gt.length).fill(false);
    const pos = (a, b) => ({ start: gt[a].start, length: gt[b - 1].end - gt[a].start });   // words a..b-1
    const cl = (passages, foreignText = gtext) => ({ foreignText, sources: [{ kind: 'web', title: 'P', url: 'https://example.test/p', viewUrl: null,
      compared: true, matchedWords: 13, fragments: null, passages }] });
    const runsOf = out => out[0].spans.map(sp => [sp.wordStart, sp.wordEnd, sp.groupWords]);
    test('6 marked words, 1 unmarked, 7 marked: both runs kept as two spans (13 marked words); the gap word is not highlighted or counted', () => {
      const out = resolveSources(cl([pos(2, 8), pos(9, 16)]), { text: gtext, tokens: gt, blocked: none, settings: s });
      expect(out[0].compared).toBe(true);
      expect(runsOf(out)).toEqual([[2, 8, 13], [9, 16, 13]]);
      expect(out[0].spans[0]).toMatchObject({ start: gt[2].start, end: gt[7].end });
      expect(out[0].spans[1]).toMatchObject({ start: gt[9].start, end: gt[15].end });
      const v = computeView([{ sourceId: 's1', ...out[0], excluded: false }], gt);
      expect(v).toMatchObject({ matchedWords: 13, overallPercent: Math.round(1300 / 40) });
      expect(v.highlights.some(h => h.start <= gt[8].start && h.end >= gt[8].end)).toBe(false);
    });
    test('a gap of exactly 2 words still joins; a gap of 3 does not', () => {
      expect(runsOf(resolveSources(cl([pos(2, 8), pos(10, 17)]), { text: gtext, tokens: gt, blocked: none, settings: s }))).toEqual([[2, 8, 13], [10, 17, 13]]);
      const far = resolveSources(cl([pos(2, 8), pos(11, 18)]), { text: gtext, tokens: gt, blocked: none, settings: s });
      expect(far[0]).toMatchObject({ compared: false, spans: [] });
    });
    test('the group must still reach the minimum with its marked words only (3 + gap + 4 = 7 < 8): dropped', () => {
      const out = resolveSources(cl([pos(2, 5), pos(6, 10)]), { text: gtext, tokens: gt, blocked: none, settings: s });
      expect(out[0]).toMatchObject({ compared: false, spans: [] });
    });
    test('a quoted (blocked) word in the gap is never bridged', () => {
      const blocked = none.map((_, i) => i === 8);
      const out = resolveSources(cl([pos(2, 8), pos(9, 16)]), { text: gtext, tokens: gt, blocked, settings: s });
      expect(out[0]).toMatchObject({ compared: false, spans: [] });
    });
    test('a run that reaches the minimum alone has no group mark; a short neighbour across a 1-word gap joins it', () => {
      const out = resolveSources(cl([pos(2, 12), pos(20, 30)]), { text: gtext, tokens: gt, blocked: none, settings: s });
      expect(runsOf(out)).toEqual([[2, 12, undefined], [20, 30, undefined]]);
      expect(runsOf(resolveSources(cl([pos(2, 12), pos(13, 15)]), { text: gtext, tokens: gt, blocked: none, settings: s }))).toEqual([[2, 12, 12], [13, 15, 12]]);
    });
    test('Copyleaks positions on a different copy of the text (located by words), and Copyscape matched text: never bridged', () => {
      const foreign = gtext.replace(/ /g, '  ');
      const fpos = (a, b) => { const st = foreign.indexOf(`qg${a} `); const en = foreign.indexOf(`qg${b - 1}`) + `qg${b - 1}`.length; return { start: st, length: en - st }; };
      const moved = resolveSources(cl([fpos(2, 8), fpos(9, 16)], foreign), { text: gtext, tokens: gt, blocked: none, settings: s });
      expect(moved[0]).toMatchObject({ compared: false, spans: [] });
      const cs = resolveSources({ sources: [{ kind: 'web', title: 'P', url: 'https://example.test/p', viewUrl: null, compared: true, matchedWords: 13,
        fragments: [gt.slice(2, 8).map(x => x.w).join(' '), gt.slice(9, 16).map(x => x.w).join(' ')], passages: null }] },
      { text: gtext, tokens: gt, blocked: none, settings: s });
      expect(cs[0]).toMatchObject({ compared: false, spans: [] });
    });
  });
  test('a url that is not http(s) is dropped', () => {
    const out = resolveSources({ sources: [{ kind: 'web', title: 'P', url: 'javascript:alert(1)', viewUrl: 'ftp://x', compared: false, matchedWords: 1 }] },
      { text, tokens, blocked, settings: s });
    expect(out[0].url).toBeUndefined();
    expect(out[0].viewUrl).toBeUndefined();
  });
});
