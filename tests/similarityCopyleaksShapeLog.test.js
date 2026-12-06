'use strict';
// The temporary Copyleaks export shape log (SIMILARITY_COPYLEAKS_SHAPE_LOG, off by default): one warn line per export upload and at the
// export's completion, with the SHAPE of what arrived (types, lengths, numbers) and never a text. A sentinel word is put in every text the
// uploads carry (the matched page, the crawled copy, titles, the payload) and must never appear in the log; neither may the essay's words,
// the webhook secret or the API key. Synthetic generated words only; every provider request goes to a fake fetch.
process.env.JWT_SECRET = 'similarity-shape-secret';
process.env.NODE_ENV = 'test';
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const SimilarityReport = require('../src/models/SimilarityReport');
const check = require('../src/services/similarity/check.service');
const internal = require('../src/services/similarity/internal.service');
const copyleaks = require('../src/services/similarity/providers/copyleaks');
const shape = require('../src/services/similarity/providers/copyleaksShape');
const logger = require('../src/utils/logger');
const { NOTICE_VERSION } = require('../src/services/similarity/policy');
const { words, classWithEssay, student, essay } = require('./helpers/similarityFixtures');
const F = require('./helpers/similarityProviderFixtures');

beforeAll(connectInMemoryMongo);
afterAll(disconnectInMemoryMongo);
let warn;
beforeEach(async () => { await clearDatabase(); copyleaks._resetTokenCache(); warn = jest.spyOn(logger, 'warn').mockImplementation(() => {}); });
afterEach(() => warn.mockRestore());

const SENTINEL = 'ZEBRAQUILL';
const SECRET = 'w'.repeat(40);
const KEY = 'k-sentinel-key-123';
const CL_ENV = Object.freeze({ SIMILARITY_ENABLED: 'true', SIMILARITY_PROVIDER: 'copyleaks', COPYLEAKS_EMAIL: 'api@example.test', COPYLEAKS_API_KEY: KEY,
  SIMILARITY_WEBHOOK_BASE_URL: 'https://api.example.test', SIMILARITY_WEBHOOK_SECRET: SECRET, SIMILARITY_COPYLEAKS_USD_PER_CREDIT: '0.05' });
const ON_ENV = Object.freeze({ ...CL_ENV, SIMILARITY_COPYLEAKS_SHAPE_LOG: 'true' });
const EVENT = 'similarity.copyleaks.export_shape';
const clock = new Date('2026-11-27T10:00:00Z');
const clFetch = () => F.fakeFetch([
  { match: url => url.endsWith('/v3/account/login/api'), reply: { body: { access_token: 't', '.expires': new Date(Date.now() + 48 * 3600e3).toISOString() } } },
  { match: url => url.includes('/scans/submit/file/'), reply: { status: 201, body: '' } },
  { match: url => url.includes('/v3/downloads/'), reply: { status: 202, body: {} } },
  { match: url => url.endsWith('/v3.1/scans/delete'), reply: { status: 202, body: {} } }]);
const JSON_HEADERS = { 'x-similarity-webhook-secret': SECRET, 'content-type': 'application/json; charset=utf-8', 'content-length': '512' };
const lines = () => warn.mock.calls.map(c => c[0]).filter(x => x?.event === EVENT);
const full = id => SimilarityReport.findOne({ submissionId: id }).select('+providerAudit +providerPending +job.externalRef').lean();

/** A Copyleaks check of a synthetic essay, submitted and past its completed status event (exporting). */
async function exporting(env) {
  const a = await classWithEssay({ label: 'a' });
  const sa = await student(a.klass, 'sa');
  const mine = await essay({ ...a, studentUser: sa.user, text: words('a', 40),
    extra: { similarityNotice: { version: NOTICE_VERSION, acceptedAt: clock } } });
  const ctx = { env, fetch: clFetch(), now: () => clock };
  await check.requestCheck({ userId: a.teacher.user._id, submissionId: mine._id, requestId: 'req-1' }, ctx);
  await check.runQueued(ctx);
  const scan = (await full(mine._id)).job.externalRef;
  const completed = { ...F.copyleaksCompleted(scan), developerPayload: copyleaks.payloadFor(scan, env) };
  completed.results.internet[0].title = `${SENTINEL} title`;
  expect(await check.onCopyleaksStatus('completed', scan, JSON_HEADERS, completed, ctx)).toBe(200);
  const loaded = await internal.loadEssay(mine._id);
  return { mine, ctx, scan, text: loaded.text, tokens: loaded.tokens };
}
// a result whose matched page text carries the sentinel; positions on the crawled copy (source) and on the page (suspected)
const result = (starts, lengths) => {
  const body = F.copyleaksResult({ starts, lengths });
  body.text.value = `${SENTINEL} page text ${SENTINEL}`;
  return body;
};
// the crawled copy: our text with the sentinel added (so it differs from ours), one excluded range
const crawled = text => {
  const body = F.copyleaksCrawled(`${text} ${SENTINEL}`);
  body.text.exclude = { starts: [3], lengths: [4], reasons: [2] };
  body.html = { value: `<p>${SENTINEL}</p>`, exclude: { starts: [], lengths: [], reasons: [] } };
  return body;
};
const exportDone = { completed: true, developerPayload: SENTINEL, tasks: [
  { endpoint: `https://api.example.test/x/crawled`, httpStatusCode: 500, isHealthy: false },
  { endpoint: `https://api.example.test/x/results/r-web-1`, httpStatusCode: 200, isHealthy: true },
  { endpoint: `https://elsewhere.example.test/${SENTINEL}`, httpStatusCode: 404, isHealthy: false }] };

function noText(logged, text) {
  const out = JSON.stringify(logged);
  expect(out).not.toMatch(new RegExp(SENTINEL, 'i'));
  for (const word of text.split(' ')) expect(out).not.toContain(word);
  expect(out).not.toContain(SECRET);
  expect(out).not.toContain(KEY);
  expect(out).not.toContain('page text');
}

describe('shapeOf', () => {
  test('every string becomes { type, length }, at any depth; numbers, booleans and null by type; arrays by length and first item', () => {
    expect(shape.shapeOf(SENTINEL)).toEqual({ type: 'string', length: 10 });
    expect(shape.shapeOf({ a: { b: [SENTINEL, 1] }, n: 3, ok: true, z: null })).toEqual({ type: 'object', keys: {
      a: { type: 'object', keys: { b: { type: 'array', length: 2, types: ['string', 'number'], first: { type: 'string', length: 10 } } } },
      n: { type: 'number' }, ok: { type: 'boolean' }, z: { type: 'null' } } });
    expect(shape.shapeOf(undefined)).toEqual({ type: 'undefined' });
    expect(shape.shapeOf([])).toEqual({ type: 'array', length: 0, types: [] });
  });
  test('a key that is not a plain identifier is not logged as it is', () => {
    const out = shape.shapeOf({ [`${SENTINEL} two words`]: 1, ok: 2 });
    expect(Object.keys(out.keys)).toEqual(['#0', 'ok']);
    expect(JSON.stringify(out)).not.toContain(SENTINEL);
  });
});

describe('the export shape log', () => {
  test('off by default: no shape line, and no arrival count is stored', async () => {
    const { mine, ctx, scan, text } = await exporting(CL_ENV);
    expect(await check.onCopyleaksExport('results', scan, 'r-web-1', JSON_HEADERS, result([0], [5]), ctx)).toBe(200);
    expect(await check.onCopyleaksExport('crawled', scan, null, JSON_HEADERS, crawled(text), ctx)).toBe(200);
    expect((await full(mine._id)).providerPending.arrivals).toBeUndefined();
    expect(await check.onCopyleaksExport('completed', scan, null, JSON_HEADERS, exportDone, ctx)).toBe(200);
    expect(lines()).toEqual([]);
    expect(shape.shapeLogOn({ SIMILARITY_COPYLEAKS_SHAPE_LOG: 'false' })).toBe(false);
    expect(shape.shapeLogOn({ SIMILARITY_COPYLEAKS_SHAPE_LOG: ' TRUE ' })).toBe(true);
  });

  test('on: one line per upload and one at completion, shapes and numbers only (the sentinel, the essay, the secret and the key never appear)', async () => {
    const { mine, ctx, scan, text, tokens } = await exporting(ON_ENV);
    const start = tokens[0].start;
    const length = tokens[11].end - start;
    const tail = tokens[38].start;   // qa38 qa39 and the sentinel the crawled copy adds: 1 three-word sequence, not in our essay
    const r = result([start, text.length + 50, tail], [length, 9, text.length + SENTINEL.length + 1 - tail]);
    expect(await check.onCopyleaksExport('results', scan, 'r-web-1', JSON_HEADERS, r, ctx)).toBe(200);
    expect(await check.onCopyleaksExport('results', scan, 'r-web-1', JSON_HEADERS, r, ctx)).toBe(200);    // the same upload again
    expect(await check.onCopyleaksExport('results', scan, 'r-repo-1', JSON_HEADERS, result([], []), ctx)).toBe(200);
    expect(await check.onCopyleaksExport('crawled', scan, null, JSON_HEADERS, crawled(text), ctx)).toBe(200);
    expect(await check.onCopyleaksExport('completed', scan, null, JSON_HEADERS, exportDone, ctx)).toBe(200);
    const logged = lines();
    noText(warn.mock.calls, text);
    expect(logged.map(l => [l.stage, l.kind, l.arrival])).toEqual([
      ['upload', 'results', 1], ['upload', 'results', 2], ['upload', 'results', 1], ['upload', 'crawled', 1], ['completed', 'completed', null]]);

    const first = logged[0];
    expect(first).toMatchObject({ scanId: scan, resultId: 'r-web-1', known: true, exportStage: 'exporting', expectedResult: true,
      contentType: 'application/json', contentLength: 512, body: { type: 'object', keyCount: 2 }, crawledPresent: false, crawledArrivals: 0 });
    expect(first.shape.keys.text.keys.value).toEqual({ type: 'string', length: r.text.value.length });
    expect(first.shape.keys.text.keys.comparison.keys.identical.keys.source.keys.chars.keys.starts).toMatchObject({ type: 'array', length: 3 });
    expect(first.positions.identical.source.chars).toEqual({ starts: { length: 3, values: [start, text.length + 50, tail] },
      lengths: { length: 3, values: [length, 9, text.length + SENTINEL.length + 1 - tail] } });
    expect(first.positions.identical.suspected.chars).toEqual({ starts: { length: 1, values: [0] }, lengths: { length: 1, values: [5] } });
    expect(first.positions.identical.source.words).toEqual({ starts: { length: 1, values: [0] }, lengths: { length: 1, values: [1] } });
    expect(first.positions.minorChanges.source.chars).toEqual({ starts: { length: 0, values: [] }, lengths: { length: 0, values: [] } });

    const crawledLine = logged[3];
    expect(crawledLine).toMatchObject({ kind: 'crawled', crawledPresent: false, crawledArrivals: 0,
      crawled: { textValue: { type: 'string', length: text.length + SENTINEL.length + 1 }, pagesStartPosition: { length: 1, values: [0] },
        exclude: { starts: { length: 1, values: [3] }, lengths: { length: 1, values: [4] }, reasons: { length: 1, values: [2] } },
        metadata: { words: 60, excluded: 0 } } });
    expect(crawledLine.shape.keys.html.keys.value).toEqual({ type: 'string', length: SENTINEL.length + 7 });
    expect(logged[2]).toMatchObject({ resultId: 'r-repo-1', crawledPresent: false });

    const done = logged[4];
    expect(done).toMatchObject({ scanId: scan, known: true, completedFlag: true,
      tasks: [{ endpoint: 'crawled', httpStatusCode: 500, isHealthy: false }, { endpoint: 'results', httpStatusCode: 200, isHealthy: true },
        { endpoint: 'other', httpStatusCode: 404, isHealthy: false }],
      essay: { chars: text.length, words: 40 }, crawled: { present: true, chars: text.length + SENTINEL.length + 1, words: 41 },
      sameText: false, sameIgnoringWhitespace: false, expectedResults: 3, resultsArrived: 2,
      arrivals: { crawled: 1, results: { 'r-web-1': 2, 'r-repo-1': 1, 'r-db-1': 0 } } });
    expect(done.results).toEqual([
      { id: 'r-web-1', passageCount: 3, passages: [{ start, length, inRange: true, tokens: 12, anchors: 10, anchorsInEssay: 10 },
        { start: text.length + 50, length: 9, inRange: false, tokens: null, anchors: null, anchorsInEssay: null },
        { start: tail, length: text.length + SENTINEL.length + 1 - tail, inRange: true, tokens: 3, anchors: 1, anchorsInEssay: 0 }] },
      { id: 'r-repo-1', passageCount: 0, passages: [] },
      { id: 'r-db-1', passageCount: null, passages: [] }]);
    expect((await full(mine._id)).status).toBe('completed');
  });

  test('a later result upload sees the crawled copy present; the same text as ours compares equal', async () => {
    const { ctx, scan, text } = await exporting(ON_ENV);
    await check.onCopyleaksExport('crawled', scan, null, JSON_HEADERS, F.copyleaksCrawled(text), ctx);
    await check.onCopyleaksExport('results', scan, 'r-web-1', JSON_HEADERS, result([0], [3]), ctx);
    await check.onCopyleaksExport('results', scan, 'r-other-1', JSON_HEADERS, result([0], [3]), ctx);   // a result Copyleaks never listed
    await check.onCopyleaksExport('completed', scan, null, JSON_HEADERS, F.copyleaksExportCompleted(true), ctx);
    const logged = lines();
    expect(logged[1]).toMatchObject({ kind: 'results', crawledPresent: true, crawledArrivals: 1, expectedResult: true });
    expect(logged[2]).toMatchObject({ resultId: 'r-other-1', expectedResult: false, arrival: 1 });
    expect(logged[3]).toMatchObject({ sameText: true, sameIgnoringWhitespace: true, crawled: { present: true, chars: text.length } });
    noText(warn.mock.calls, text);
  });

  test('a crawled copy that differs from ours only in white space: not the same text, the same ignoring white space', async () => {
    const { ctx, scan, text } = await exporting(ON_ENV);
    await check.onCopyleaksExport('crawled', scan, null, JSON_HEADERS, F.copyleaksCrawled(text.replace(' ', '\t \t')), ctx);
    await check.onCopyleaksExport('completed', scan, null, JSON_HEADERS, F.copyleaksExportCompleted(true), ctx);
    expect(lines()[1]).toMatchObject({ sameText: false, sameIgnoringWhitespace: true, crawled: { present: true, chars: text.length + 2, words: 40 } });
  });

  test('a body that was not parsed (another content type) and a crawled copy without text.value: said as they are', async () => {
    const { ctx, scan, text } = await exporting(ON_ENV);
    const plain = { 'x-similarity-webhook-secret': SECRET, 'content-type': 'text/plain' };
    await check.onCopyleaksExport('crawled', scan, null, plain, {}, ctx);
    await check.onCopyleaksExport('completed', scan, null, JSON_HEADERS, F.copyleaksExportCompleted(true), ctx);
    const logged = lines();
    expect(logged[0]).toMatchObject({ kind: 'crawled', contentType: 'text/plain', body: { type: 'object', keyCount: 0 }, arrival: 1,
      crawled: { textValue: { type: 'undefined' } } });
    expect(logged[0].contentLength).toBeNull();
    expect(logged[1]).toMatchObject({ crawled: { present: true, chars: 0, words: 0 }, sameText: false });
    noText(warn.mock.calls, text);
  });

  test('a content type that is not a plain media type is logged by its shape only', async () => {
    const { ctx, scan } = await exporting(ON_ENV);
    await check.onCopyleaksExport('crawled', scan, null, { ...JSON_HEADERS, 'content-type': `${SENTINEL} words` }, {}, ctx);
    expect(lines()[0].contentType).toEqual({ type: 'string', length: SENTINEL.length + 6 });
  });

  test('an upload refused (wrong secret, malformed result id): one "rejected" line, kind only, nothing of the body', async () => {
    const { ctx, scan } = await exporting(ON_ENV);
    expect(await check.onCopyleaksExport('crawled', scan, null, { 'x-similarity-webhook-secret': 'x'.repeat(40) }, crawled('x'), ctx)).toBe(404);
    expect(await check.onCopyleaksExport('results', scan, 'bad id!', JSON_HEADERS, result([0], [1]), ctx)).toBe(404);
    expect(lines()).toEqual([{ event: EVENT, stage: 'rejected', kind: 'crawled' }, { event: EVENT, stage: 'rejected', kind: 'results' }]);
  });

  test('an upload after the check finished (or for an unknown scan): known false, no arrival', async () => {
    const { mine, ctx, scan, text } = await exporting(ON_ENV);
    await check.onCopyleaksExport('completed', scan, null, JSON_HEADERS, F.copyleaksExportCompleted(true), ctx);
    await check.onCopyleaksExport('crawled', scan, null, JSON_HEADERS, crawled(text), ctx);
    const last = lines().pop();
    expect(last).toMatchObject({ stage: 'upload', kind: 'crawled', known: false, arrival: null, exportStage: null });
    expect((await full(mine._id)).providerPending).toBeUndefined();
    noText(warn.mock.calls, text);
  });

  test('the log failing never changes the webhook: the upload is still stored', async () => {
    const { mine, ctx, scan, text } = await exporting(ON_ENV);
    const spy = jest.spyOn(SimilarityReport, 'findOneAndUpdate').mockImplementation(() => { throw new Error(SENTINEL); });
    try {
      expect(await check.onCopyleaksExport('crawled', scan, null, JSON_HEADERS, F.copyleaksCrawled(text), ctx)).toBe(200);
    } finally { spy.mockRestore(); }
    expect((await full(mine._id)).providerPending.crawledText).toBe(text);
    expect(lines()).toEqual([{ event: EVENT, stage: 'log_failed', kind: 'crawled' }]);
  });
});
