'use strict';
// scripts/similarityReportDiagnose.js: read-only, prints only metadata of one essay's similarity report (counts, codes, timings, cost).
// Never the essay text, a source title, a URL, a name, an email, a scan id or any id other than the one asked for.
process.env.NODE_ENV = 'test';
const crypto = require('crypto');
const mongoose = require('mongoose');
const { connectInMemoryMongo, disconnectInMemoryMongo } = require('./helpers/testServer');
const { tokenize } = require('../src/services/similarity/normalize');

const script = () => require('../scripts/similarityReportDiagnose.js');
const oid = () => new mongoose.Types.ObjectId();
const SECRET_WORD = 'Sentinelword';
// 107 invented words (no student writing)
const ESSAY = Array.from({ length: 107 }, (_, i) => (i === 3 ? SECRET_WORD : `word${i}`)).join(' ');
const SECRETS = [SECRET_WORD, 'DIAG_SENTINEL_TITLE', 'sentinel.diag.example.test', 'view.diag.example.test', 'rbsentinel', 'Sentinel Guestname',
  'sentinel@diag.invalid', 'SENTINELUSER', 'SENTINELKEY', 'word12'];
const ENV = { SIMILARITY_ENABLED: 'true', SIMILARITY_PROVIDER: 'copyscape', COPYSCAPE_USERNAME: 'SENTINELUSER', COPYSCAPE_API_KEY: 'SENTINELKEY',
  COPYSCAPE_TEST_MODE: 'false' };
const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const at = (s) => new Date(Date.UTC(2026, 10, 29, 10, 0, s));

let db;
const ids = {};
const fakeEssay = text => async () => ({ text, tokens: tokenize(text), origin: 'ocr' });

const baseReport = (submissionId, extra = {}) => ({
  submissionId, assignmentId: oid(), classId: oid(), teacherId: oid(), status: 'completed', revision: 4, external: { state: 'completed' },
  text: { sha256: sha(ESSAY), chars: ESSAY.length, words: 107, origin: 'ocr' }, settings: { excludeQuotes: true, minMatchWords: 8, internalScope: 'all' },
  checks: [{ at: at(0), by: oid(), requestId: 'req-1', textSha256: sha(ESSAY), day: '2026-11-29', permitted: true, permission: 'notice', refunded: false }],
  job: { attempts: 1, charged: false, retried: false, spendUsd: 0.03, spendDay: '2026-11-29', externalRef: 'rbsentinel000' },
  providerAudit: { provider: 'copyscape', externalRef: 'rbsentinel000', units: 107, costUsd: 0.03, resultCount: 0, queryWords: 107, at: at(4) },
  completedAt: at(5), sources: [], ...extra });

const web = (sourceId, extra) => ({ sourceId, kind: 'web', label: 'Internet source', title: 'DIAG_SENTINEL_TITLE', url: 'https://sentinel.diag.example.test/a',
  viewUrl: 'https://view.diag.example.test/c', compared: true, spans: [], excluded: false, ...extra });
const span = (wordStart, wordEnd) => ({ start: wordStart * 7, end: wordEnd * 7, wordStart, wordEnd });

async function seed(name, report, submission = {}) {
  const submissionId = oid();
  await db.collection('submissions').insertOne({ _id: submissionId, submissionMode: 'guest', guest: { displayName: 'Sentinel Guestname',
    normalizedEmail: 'sentinel@diag.invalid' }, transcriptText: ESSAY, similarityNotice: { version: 'essay-similarity-2026-11', acceptedAt: at(0) }, ...submission });
  if (report) await db.collection('similarityreports').insertOne(baseReport(submissionId, report));
  ids[name] = String(submissionId);
}

beforeAll(async () => {
  await connectInMemoryMongo();
  db = mongoose.connection.db;
  await seed('nothing', {});
  await seed('unparsed', { providerAudit: { provider: 'copyscape', units: 107, costUsd: 0.03, resultCount: 3, queryWords: 107, at: at(4) } });
  await seed('located', {
    viewMinMatchWords: 10,
    providerAudit: { provider: 'copyscape', units: 107, costUsd: 0.03, resultCount: 3, queryWords: 107, at: at(4),
      locate: { returned: 3, withText: 2, runsLocated: 2, runsBelowMin: 5, wordsLocated: 18, fuzzyWords: 'many', fragments: -1 } },
    sources: [
      web('s1', { spans: [span(0, 12), span(20, 26)] }),
      web('s2', { compared: false, approxWords: 30, notComparedReason: 'excluded_quotes <b>' }),   // not a known reason: withheld
      web('s3', { spans: [span(40, 50)], excluded: true }),
      { sourceId: 's4', kind: 'internal', label: 'Another submission in Rubrilo', refSubmissionId: oid(), refTeacherId: oid(), compared: true,
        spans: [span(60, 70)], excluded: false }
    ] });
  await seed('notPermitted', { external: { state: 'not_permitted' }, providerAudit: undefined,
    checks: [{ at: at(0), by: oid(), requestId: 'req-2', permitted: false, permission: 'none' }] }, { similarityNotice: undefined });
  await seed('failed', { status: 'failed', errorCode: 'submission_unavailable <b>', external: { state: 'failed', reason: 'timeout' } });
  await seed('changed', {});
  // Copyleaks: a sandbox check that completed with part of its results, 2 credits reserved for 2026-11; spans of runs kept together
  await seed('clPartial', { external: { state: 'completed', reason: 'partial_results' }, viewMinMatchWords: 10,
    job: { attempts: 1, charged: true, retried: false, spendUsd: 0.1, spendDay: '2026-11-29', externalRef: 'rbsentinel000', creditUnits: 2, creditMonth: '2026-11' },
    providerAudit: { provider: 'copyleaks', externalRef: 'rbsentinel000', units: 1, costUsd: 0.05, resultCount: 1, queryWords: 107, at: at(4), testMode: true, partial: true, resultVersion: 2 },
    sources: [web('s1', { spans: [{ ...span(0, 6), groupWords: 13 }, { ...span(7, 14), groupWords: 13 }, span(30, 36)] })] });
  await seed('clReused', { external: { state: 'completed', reason: 'reused_unchanged_text' },
    job: { attempts: 0, charged: false, retried: false, spendUsd: 0, spendDay: '2026-11-29', creditUnits: 7, creditMonth: '2026-11<b>' },
    providerAudit: { provider: 'copyleaks', units: 1, costUsd: 0.05, resultCount: 0, queryWords: 107, at: at(4), testMode: 'yes', partial: false, resultVersion: '2<b>' } });
  // Copyleaks: the crawled text arrived without a word; never arrived; and a report whose passages all fell outside the crawled text
  const clAudit = { provider: 'copyleaks', units: 1, costUsd: 0.05, resultCount: 6, queryWords: 107, at: at(4), testMode: false };
  await seed('clEmpty', { external: { state: 'completed', reason: 'partial_results' }, providerAudit: { ...clAudit, partial: true, crawled: 'empty' } });
  await seed('clVersionJunk', { external: { state: 'completed' }, providerAudit: { ...clAudit, resultVersion: 2.5 } });
  await seed('clVersionHuge', { external: { state: 'completed' }, providerAudit: { ...clAudit, resultVersion: 1e9 } });
  await seed('clMissing', { external: { state: 'completed', reason: 'partial_results' }, providerAudit: { ...clAudit, partial: true, crawled: 'missing' } });
  await seed('clDropped', { external: { state: 'completed' }, providerAudit: { ...clAudit, partial: false, crawled: 'empty <b>',
    locate: { returned: 6, withText: 6, fragments: 15, runsLocated: 0, runsBelowMin: 0, wordsLocated: 0, fuzzyWords: 0, passagesKept: 0, passagesDropped: 15 } } });
  await seed('noReport', null);
});
afterAll(() => disconnectInMemoryMongo());

const run = (name, opts = {}) => script().diagnose(db, ids[name], { env: ENV, loadEssay: fakeEssay(ESSAY), ...opts });

test('Copyscape returned nothing: the counts say so and the hint names it', async () => {
  const out = await run('nothing');
  expect(out.found).toBe(true);
  expect(out.report).toMatchObject({ status: 'completed', externalState: 'completed', externalReason: null, errorCode: null, revision: 4 });
  expect(out.permission).toEqual({ lastCheck: 'notice', permitted: true, noticeRecorded: true, teacherConfirmed: false, checks: 1 });
  expect(out.provider).toMatchObject({ used: 'copyscape', queryWords: 107, resultCount: 0, units: 107, costUsd: 0.03, estimatedUsd: 0.03 });
  expect(out.sources).toMatchObject({ webStored: 0, webCompared: 0, webNotCompared: 0, repositoryStored: 0, internalStored: 0 });
  expect(out.essay).toMatchObject({ wordsNow: 107, wordsAtCheck: 107, origin: 'ocr', changedSinceCheck: false });
  expect(out.percent).toMatchObject({ overall: 0, external: 0, matchedWords: 0 });
  expect(out.timing).toEqual({ requestToProviderMs: 4000, requestToCompletedMs: 5000 });
  expect(out.hints).toContain('PROVIDER_RETURNED_NO_RESULTS');
  expect(out.hints).not.toContain('RESULTS_COUNTED_BUT_NOT_STORED');
});

test('Copyscape counted results but none were stored: the parser hint', async () => {
  const out = await run('unparsed');
  expect(out.provider.resultCount).toBe(3);
  expect(out.sources.webStored).toBe(0);
  expect(out.hints).toContain('RESULTS_COUNTED_BUT_NOT_STORED');
  expect(out.hints).not.toContain('PROVIDER_RETURNED_NO_RESULTS');
});

test('located passages, the view minimum and sources that could not be placed are counted per source', async () => {
  const out = await run('located');
  expect(out.settings).toMatchObject({ checkMinMatchWords: 8, viewMinMatchWords: 10, excludeQuotes: true });
  expect(out.sources).toMatchObject({ webStored: 3, webCompared: 2, webNotCompared: 1, webExcludedMatches: 0, notComparedApproxWords: 30, internalStored: 1,
    spansLocated: 4, spansBelowViewMin: 1, excluded: 1 });
  // s1: 12 + 6 words located, the 6-word run is below the view minimum of 10; s3 excluded; s4 internal
  expect(out.perSource).toEqual([
    { sourceId: 's1', kind: 'web', compared: true, excluded: false, spans: 2, spanWords: [12, 6], spansBelowViewMin: 1, ownWords: 12, ownPercent: 11 },
    { sourceId: 's2', kind: 'web', compared: false, excluded: false, spans: 0, spanWords: [], spansBelowViewMin: 0, approxWords: 30, ownWords: 0, ownPercent: null },
    { sourceId: 's3', kind: 'web', compared: true, excluded: true, spans: 1, spanWords: [10], spansBelowViewMin: 0, ownWords: 10, ownPercent: null },
    { sourceId: 's4', kind: 'internal', compared: true, excluded: false, spans: 1, spanWords: [10], spansBelowViewMin: 0, ownWords: 10, ownPercent: 9 }
  ]);
  expect(out.percent).toEqual({ overall: 21, external: 11, matchedWords: 22, totalWords: 107 });
  // counters stored by the check (when present): numbers only, anything else printed as null
  expect(out.locate).toEqual({ returned: 3, withText: 2, fragments: null, runsLocated: 2, runsBelowMin: 5, wordsLocated: 18, fuzzyWords: null,
    passagesKept: null, passagesDropped: null, passagesDirect: null, passagesSearched: null, wordsMarked: null, wordsBlocked: null, blockedQuote: null,
    blockedBrief: null, blockedCommon: null });
  expect(out.hints).toEqual(expect.arrayContaining(['SOURCES_NOT_LOCATED', 'SPANS_BELOW_VIEW_MIN']));
  expect(out.hints).not.toContain('MATCHES_EXCLUDED');
});

test('an older report without locate counters says the split is not stored', async () => {
  expect((await run('nothing')).locate).toBe('not_stored_for_this_report');
});

test('internal only: how sending was decided, and the external state', async () => {
  const out = await run('notPermitted');
  expect(out.permission).toEqual({ lastCheck: 'none', permitted: false, noticeRecorded: false, teacherConfirmed: false, checks: 1 });
  expect(out.report.externalState).toBe('not_permitted');
  expect(out.provider.used).toBeNull();
  expect(out.hints).toContain('EXTERNAL_NOT_RUN');
});

test('codes that are not plain codes are withheld; a failed check keeps its codes', async () => {
  const out = await run('failed');
  expect(out.report).toMatchObject({ status: 'failed', errorCode: null, externalState: 'failed', externalReason: 'timeout' });
});

test('an essay that changed since the check is flagged (yes/no only)', async () => {
  const out = await run('changed', { loadEssay: fakeEssay(`${ESSAY} extra`) });
  expect(out.essay).toMatchObject({ changedSinceCheck: true, wordsNow: 108, wordsAtCheck: 107 });
  const gone = await run('changed', { loadEssay: async () => null });
  expect(gone.essay).toMatchObject({ available: false, changedSinceCheck: null, wordsNow: null });
  expect(gone.percent.totalWords).toBe(107);   // falls back to the stored word count
});

test('the environment part: provider, configured and test mode as yes/no, never the username or key', async () => {
  const out = await run('nothing', { env: { ...ENV, COPYSCAPE_TEST_MODE: 'true', NODE_ENV: 'test' } });
  expect(out.environment).toMatchObject({ provider: 'copyscape', configured: true, testMode: true, similarityEnabled: true, fullComparisons: 10,
    minMatchWords: 8 });
  // changed on purpose: outside development and test a test mode is blocked, so the app would not check with it
  const blocked = await run('nothing', { env: { ...ENV, COPYSCAPE_TEST_MODE: 'true', NODE_ENV: 'production' } });
  expect(blocked.environment).toMatchObject({ provider: 'copyscape', configured: false, testMode: true });
});

describe('Copyleaks', () => {
  const CL = { SIMILARITY_ENABLED: 'true', SIMILARITY_PROVIDER: 'copyleaks', COPYLEAKS_EMAIL: 'sentinel@diag.invalid', COPYLEAKS_API_KEY: 'SENTINELKEY',
    SIMILARITY_WEBHOOK_BASE_URL: 'https://sentinel.diag.example.test', SIMILARITY_WEBHOOK_SECRET: 'S'.repeat(40), SIMILARITY_COPYLEAKS_USD_PER_CREDIT: '0.05' };
  const ALL = ['COPYLEAKS_EMAIL', 'COPYLEAKS_API_KEY', 'SIMILARITY_WEBHOOK_BASE_URL', 'SIMILARITY_WEBHOOK_SECRET', 'SIMILARITY_COPYLEAKS_USD_PER_CREDIT'];

  test('the environment: the names of the settings that are missing or invalid (never their values), the sandbox, and the two credit limits', async () => {
    const ok = (await run('nothing', { env: CL })).environment;
    expect(ok).toMatchObject({ provider: 'copyleaks', configured: true, testMode: false, testModeBlockedBy: null, missingSettings: [],
      copyleaksMonthlyCredits: 90, copyleaksMaxCreditsPerCheck: 4 });
    expect((await run('nothing', { env: { SIMILARITY_ENABLED: 'true', SIMILARITY_PROVIDER: 'copyleaks' } })).environment)
      .toMatchObject({ configured: false, missingSettings: ALL });
    const invalid = (await run('nothing', { env: { ...CL, SIMILARITY_WEBHOOK_SECRET: 'short', SIMILARITY_WEBHOOK_BASE_URL: 'http://sentinel.diag.example.test',
      SIMILARITY_COPYLEAKS_USD_PER_CREDIT: 'free', SIMILARITY_COPYLEAKS_MONTHLY_CREDITS: '50', SIMILARITY_COPYLEAKS_MAX_CREDITS_PER_CHECK: '2' } })).environment;
    expect(invalid).toMatchObject({ configured: false, missingSettings: ['SIMILARITY_WEBHOOK_BASE_URL', 'SIMILARITY_WEBHOOK_SECRET', 'SIMILARITY_COPYLEAKS_USD_PER_CREDIT'],
      copyleaksMonthlyCredits: 50, copyleaksMaxCreditsPerCheck: 2 });
    expect((await run('nothing', { env: { ...CL, COPYLEAKS_SANDBOX: 'true', NODE_ENV: 'test' } })).environment)
      .toMatchObject({ configured: true, testMode: true, testModeBlockedBy: null });
    // changed on purpose: the sandbox outside development and test is blocked; diagnose names the variable that blocks it
    expect((await run('nothing', { env: { ...CL, COPYLEAKS_SANDBOX: 'true', NODE_ENV: 'production' } })).environment)
      .toMatchObject({ configured: false, testMode: true, testModeBlockedBy: 'COPYLEAKS_SANDBOX' });
    expect((await run('nothing', { env: { ...ENV, SIMILARITY_PROVIDER: 'copyscape', COPYSCAPE_API_KEY: '' } })).environment.missingSettings).toEqual(['COPYSCAPE_API_KEY']);
    expect((await run('nothing', { env: { SIMILARITY_ENABLED: 'true' } })).environment).toMatchObject({ provider: 'none', missingSettings: [], testMode: false });
    for (const env of [CL, { ...CL, SIMILARITY_WEBHOOK_SECRET: 'short' }]) {
      const text = JSON.stringify(await run('nothing', { env }));
      for (const value of ['sentinel@diag.invalid', 'SENTINELKEY', 'sentinel.diag.example.test', 'SSSSSSSS', 'short']) expect(text).not.toContain(value);
    }
  });

  test('the report: test mode, partial results, the credits of the check and their month; hints for each', async () => {
    const out = await run('clPartial', { env: CL });
    expect(out.provider).toMatchObject({ used: 'copyleaks', testMode: true, partial: true, credits: 2, creditMonth: '2026-11' });
    expect(out.report).toMatchObject({ externalState: 'completed', externalReason: 'partial_results' });
    expect(out.hints).toEqual(expect.arrayContaining(['EXTERNAL_PARTIAL', 'TEST_MODE_RESULT']));
    expect(out.hints).not.toContain('RESULT_REUSED');
    const reused = await run('clReused', { env: CL });
    expect(reused.provider).toMatchObject({ testMode: null, partial: false, credits: 7, creditMonth: null });   // not a boolean / not a month: withheld
    expect(reused.hints).toContain('RESULT_REUSED');
    expect(reused.hints).not.toEqual(expect.arrayContaining(['EXTERNAL_PARTIAL']));
    expect(reused.hints).not.toContain('TEST_MODE_RESULT');
    expect((await run('nothing')).provider).toMatchObject({ testMode: null, partial: null, credits: null, creditMonth: null });
  });

  test('the stored internet-result version: a whole number only; missing or anything else is null', async () => {
    expect((await run('clPartial', { env: CL })).provider.resultVersion).toBe(2);
    for (const name of ['clReused', 'clVersionJunk', 'clVersionHuge', 'clEmpty', 'nothing']) expect((await run(name, { env: CL })).provider.resultVersion).toBeNull();
    expect(JSON.stringify(await run('clReused', { env: CL }))).not.toContain('<b>');
  });

  test('the crawled text: empty -> CRAWLED_TEXT_EMPTY; missing said as missing; anything else withheld; passages kept and dropped by the bounds check', async () => {
    const empty = await run('clEmpty', { env: CL });
    expect(empty.provider).toMatchObject({ crawled: 'empty', partial: true });
    expect(empty.hints).toEqual(expect.arrayContaining(['CRAWLED_TEXT_EMPTY', 'EXTERNAL_PARTIAL']));
    const missing = await run('clMissing', { env: CL });
    expect(missing.provider).toMatchObject({ crawled: 'missing', partial: true });
    expect(missing.hints).toContain('EXTERNAL_PARTIAL');
    expect(missing.hints).not.toContain('CRAWLED_TEXT_EMPTY');
    const dropped = await run('clDropped', { env: CL });
    expect(dropped.provider.crawled).toBeNull();
    expect(dropped.hints).not.toContain('CRAWLED_TEXT_EMPTY');
    expect(dropped.locate).toEqual({ returned: 6, withText: 6, fragments: 15, runsLocated: 0, runsBelowMin: 0, wordsLocated: 0, fuzzyWords: 0,
      passagesKept: 0, passagesDropped: 15, passagesDirect: null, passagesSearched: null, wordsMarked: null, wordsBlocked: null, blockedQuote: null,
      blockedBrief: null, blockedCommon: null });
    expect((await run('clPartial', { env: CL })).provider.crawled).toBeNull();
    expect((await run('nothing')).provider.crawled).toBeNull();
  });

  test('runs kept together across a short gap count as the teacher page counts them: the group against the minimum, the gap word never', async () => {
    const out = await run('clPartial', { env: CL });
    // 6 + 7 words of one group (13 >= the view minimum of 10) stay; the lone 6-word run is below it
    expect(out.perSource[0]).toMatchObject({ spans: 3, spanWords: [6, 7, 6], spansBelowViewMin: 1, ownWords: 13, ownPercent: 12 });
    expect(out.percent).toMatchObject({ overall: 12, external: 12, matchedWords: 13 });
  });
});

describe('--copyleaks-balance: the account\'s credit balance (the number only)', () => {
  const F = require('./helpers/similarityProviderFixtures');
  const CL = { COPYLEAKS_EMAIL: 'sentinel@diag.invalid', COPYLEAKS_API_KEY: 'SENTINELKEY' };
  const login = { match: url => url === 'https://id.copyleaks.com/v3/account/login/api', reply: { body: { access_token: 'SENTINELTOKEN', '.expires': '2099-01-01T00:00:00Z' } } };
  const credits = reply => ({ match: url => url === 'https://api.copyleaks.com/v3/scans/credits', reply });
  const cli = async (argv, { env = CL, fetch } = {}) => {
    require('../src/services/similarity/providers/copyleaks')._resetTokenCache();
    const out = [], err = [];
    const connect = jest.fn();
    const code = await script().main(argv, { stdout: { write: s => out.push(s) }, stderr: { write: s => err.push(s) }, connect, env, fetch });
    return { code, out: out.join(''), err: err.join(''), connect };
  };
  test('prints the balance and nothing else; signs in, one GET, no database', async () => {
    const fetch = F.fakeFetch([login, credits({ body: { Amount: 87 } })]);
    const r = await cli(['--copyleaks-balance'], { fetch });
    expect(r).toMatchObject({ code: 0, out: '87\n', err: '' });
    expect(r.connect).not.toHaveBeenCalled();
    expect(fetch.calls.map(c => [c.method, c.url])).toEqual([['POST', 'https://id.copyleaks.com/v3/account/login/api'], ['GET', 'https://api.copyleaks.com/v3/scans/credits']]);
    expect(fetch.calls[1].headers.Authorization).toBe('Bearer SENTINELTOKEN');
  });
  test('errors print a code only (never the email, key or token) and exit 1', async () => {
    const cases = [
      [[{ match: login.match, reply: { status: 401, body: { error: 'invalid SENTINELKEY' } } }], 'auth'],
      [[login, credits({ status: 429, body: {} })], 'rate_limited'],
      [[login, credits({ body: { Amount: 'many' } })], 'bad_response'],
      [[login, credits({ body: 'not json' })], 'bad_response']];
    for (const [routes, codeName] of cases) {
      const r = await cli(['--copyleaks-balance'], { fetch: F.fakeFetch(routes) });
      expect({ codeName, code: r.code, out: r.out }).toEqual({ codeName, code: 1, out: '' });
      expect(r.err).toContain(`(${codeName})`);
      expect(r.err).not.toMatch(/SENTINEL|sentinel/u);
    }
  });
  test('not configured: the missing setting names, no request; extra arguments: usage', async () => {
    const fetch = F.fakeFetch([]);
    const r = await cli(['--copyleaks-balance'], { env: { COPYLEAKS_EMAIL: 'sentinel@diag.invalid' }, fetch });
    expect(r).toMatchObject({ code: 1, out: '' });
    expect(r.err).toContain('COPYLEAKS_API_KEY');
    expect(r.err).not.toContain('sentinel');
    expect(fetch.calls).toEqual([]);
    expect((await cli(['--copyleaks-balance', '--submission', ids.nothing], { fetch })).code).toBe(2);
    expect((await cli(['--copyleaks-balance', 'x'], { fetch })).code).toBe(2);
  });
});

test('no report, unknown submission', async () => {
  expect(await run('noReport')).toMatchObject({ found: true, report: null, hints: ['NO_REPORT'] });
  expect(await script().diagnose(db, '0123456789abcdef01234567', { env: ENV, loadEssay: fakeEssay(ESSAY) })).toEqual({
    submissionId: '0123456789abcdef01234567', found: false });
});

test('nothing secret reaches the output: no text, title, URL, name, email, credential, scan id or any other id', async () => {
  for (const name of Object.keys(ids)) {
    const text = JSON.stringify(await run(name));
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    const hexIds = (text.match(/[a-f0-9]{24}/gu) || []).filter(id => id !== ids[name]);
    expect(hexIds).toEqual([]);
  }
});

test('the database is only read: every collection is byte-identical afterwards', async () => {
  const snapshot = async () => {
    const out = {};
    for (const { name } of await db.listCollections().toArray()) out[name] = sha(JSON.stringify(await db.collection(name).find({}).sort({ _id: 1 }).toArray()));
    return out;
  };
  const before = await snapshot();
  for (const name of Object.keys(ids)) await run(name);
  expect(await snapshot()).toEqual(before);
});

test('the queries ask only for metadata fields (no text, title, url, name, email, scan id); the exclusions only through blockedOf', async () => {
  const seen = [];
  const spy = { collection: name => ({ findOne: async (filter, options) => { seen.push({ name, projection: options?.projection });
    return name === 'submissions' ? { _id: new mongoose.Types.ObjectId(ids.located) } : { _id: oid(), settings: { excludeQuotes: true } }; } }) };
  const asked = [];
  // blockedOf (internal.blockedReasons by default) reads fingerprints by allHashes only: tests/similarityBlockedReasons.test.js
  const blockedOf = async (essay, settings) => { asked.push(settings.excludeQuotes); return { mask: [true], quote: [], brief: [true], common: [], otherEssays: 2, commonApplied: false }; };
  const out = await script().diagnose(spy, ids.located, { env: ENV, loadEssay: fakeEssay(ESSAY), blockedOf });
  expect(asked).toEqual([true]);
  expect(out.exclusions).toEqual({ essayWords: 107, quoteWords: 0, briefWords: 1, commonWords: 0, anyWords: 1, otherEssaysInAssignment: 2, commonApplies: false });
  expect(seen.map(s => s.name).sort()).toEqual(['similarityreports', 'submissions']);
  for (const { projection } of seen) {
    expect(projection).toBeTruthy();
    const keys = JSON.stringify(Object.keys(projection));
    for (const forbidden of ['title', 'url', 'viewUrl', 'externalRef', 'guest', 'email', 'transcript', 'ocr', 'refSubmissionId', 'refTeacherId', '"text"',
      'teacherId', 'classId', 'assignmentId', 'checks.by', 'requestId', 'permissionConfirmedBy', 'excludedBy', 'student', 'attemptKey']) {
      expect(keys).not.toContain(forbidden);
    }
    expect(Object.values(projection).every(v => v === 1)).toBe(true);   // inclusion only
  }
});

describe('command line', () => {
  const io = (connect) => { const out = [], err = []; return { out, err, io: { stdout: { write: s => out.push(s) }, stderr: { write: s => err.push(s) }, connect,
    env: ENV, loadEssay: fakeEssay(ESSAY) } }; };

  test('usage errors exit 2 before touching the database', async () => {
    const connect = jest.fn();
    for (const argv of [[], ['--submission'], ['--submission', 'not-an-id'], [ids.nothing], ['--submission', ids.nothing, '--extra'], ['--sub', ids.nothing]]) {
      const t = io(connect);
      expect(await script().main(argv, t.io)).toBe(2);
      expect(t.err.join('')).toMatch(/--submission/);
    }
    expect(connect).not.toHaveBeenCalled();
  });

  test('prints JSON, closes the connection; unknown submission exits 1', async () => {
    const close = jest.fn();
    const t = io(async () => ({ db, close }));
    expect(await script().main(['--submission', ids.located], t.io)).toBe(0);
    expect(JSON.parse(t.out.join('')).sources.webStored).toBe(3);
    expect(close).toHaveBeenCalled();
    expect(await script().main(['--submission', '0123456789abcdef01234567'], io(async () => ({ db, close })).io)).toBe(1);
  });

  test('an error prints its name only, never the connection string', async () => {
    const t = io(async () => { throw Object.assign(new Error('mongodb://user:PASSWORD123@host/db'), { name: 'MongoServerSelectionError' }); });
    expect(await script().main(['--submission', ids.nothing], t.io)).toBe(1);
    expect(t.err.join('')).not.toMatch(/PASSWORD123|mongodb:/u);
    expect(t.err.join('')).toMatch(/MongoServerSelectionError/u);
  });
});
