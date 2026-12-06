'use strict';
// Why matched words are not counted: the exclusions (words inside quotes, the teacher's material, phrasing common to the task) by reason,
// and the locate counters by stage (passages per branch, words marked, words removed by an exclusion and why, then the minimum). The live
// shape: 628 characters, 107 words, 4 standalone " ." tokens, 15 Copyleaks passages on word boundaries, the crawled text identical to ours.
// Invented text only; every provider request goes to a fake fetch.
process.env.JWT_SECRET = 'similarity-blocked-secret';
process.env.NODE_ENV = 'test';
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const SimilarityReport = require('../src/models/SimilarityReport');
const check = require('../src/services/similarity/check.service');
const internal = require('../src/services/similarity/internal.service');
const copyleaks = require('../src/services/similarity/providers/copyleaks');
const { tokenize } = require('../src/services/similarity/normalize');
const { mapForeignSpans } = require('../src/services/similarity/locate');
const { NOTICE_VERSION, readSettings } = require('../src/services/similarity/policy');
const { classWithEssay, student, essay } = require('./helpers/similarityFixtures');
const F = require('./helpers/similarityProviderFixtures');

beforeAll(connectInMemoryMongo);
afterAll(disconnectInMemoryMongo);
beforeEach(async () => { await clearDatabase(); copyleaks._resetTokenCache(); });

const SECRET = 'w'.repeat(40);
const ENV = Object.freeze({ SIMILARITY_ENABLED: 'true', SIMILARITY_PROVIDER: 'copyleaks', COPYLEAKS_EMAIL: 'api@example.test', COPYLEAKS_API_KEY: 'k',
  SIMILARITY_WEBHOOK_BASE_URL: 'https://api.example.test', SIMILARITY_WEBHOOK_SECRET: SECRET, SIMILARITY_COPYLEAKS_USD_PER_CREDIT: '0.05' });
const { settings } = readSettings(ENV);
const headers = { 'x-similarity-webhook-secret': SECRET };
const clock = new Date('2026-12-07T10:00:00Z');
const fakeFetch = () => F.fakeFetch([
  { match: url => url.endsWith('/v3/account/login/api'), reply: { body: { access_token: 't', '.expires': new Date(Date.now() + 48 * 3600e3).toISOString() } } },
  { match: url => url.includes('/scans/submit/file/'), reply: { status: 201, body: '' } },
  { match: url => url.includes('/v3/downloads/'), reply: { status: 202, body: {} } },
  { match: url => url.endsWith('/v3.1/scans/delete'), reply: { status: 202, body: {} } }]);

// invented text of the live shape: 107 words, a standalone " ." after words 20, 45, 70 and 95, 628 characters
const V = 'the quiet harbour town of veltmoor kept a lantern by each gate and the ferry crew counted gulls at dawn while bakers traded rye loaves for salt from northern barges'.split(' ');
const TEXT = (() => {
  const out = [];
  for (let i = 0; i < 107; i++) { out.push(V[(i * 7) % V.length] + (i < 13 ? 'en' : '')); if ([19, 44, 69, 94].includes(i)) out.push('.'); }
  return out.join(' ');
})();
const QUOTED = `“${TEXT.slice(1, -1)}”`;

/** A class, an essay by one student and `others` essays of the same text by other students of the same assignment (indexed). */
async function scene({ instructions, others = 0, text = TEXT } = {}) {
  const a = await classWithEssay({ label: 'a', ...(instructions ? { instructions } : {}) });
  const sa = await student(a.klass, 'sa');
  const mine = await essay({ ...a, studentUser: sa.user, text, extra: { similarityNotice: { version: NOTICE_VERSION, acceptedAt: clock } } });
  for (let i = 0; i < others; i++) {
    const s = await student(a.klass, `o${i}`);
    await internal.indexSubmission((await essay({ ...a, studentUser: s.user, text }))._id);
  }
  return { a, mine };
}

/** Runs a Copyleaks check of the scene's essay through the webhooks with the live layout of 15 passages on 6 sources. */
async function checkScene(s, { crawled } = {}) {
  const ctx = { env: ENV, fetch: fakeFetch(), now: () => clock };
  await check.requestCheck({ userId: s.a.teacher.user._id, submissionId: s.mine._id, requestId: 'r1' }, ctx);
  await check.runQueued(ctx);
  const full = () => SimilarityReport.findOne({ submissionId: s.mine._id }).select('+providerAudit +job.externalRef').lean();
  const scan = (await full()).job.externalRef;
  const loaded = await internal.loadEssay(s.mine._id);
  const tk = loaded.tokens;
  const at = (a0, b0) => ({ start: tk[a0].start, length: tk[b0 - 1].end - tk[a0].start });   // words [a0, b0)
  const ids = ['ra', 'rb', 'rc', 'rd', 're', 'rf'];
  const completed = { ...F.copyleaksCompleted(scan), developerPayload: copyleaks.payloadFor(scan, ENV) };
  completed.results = { internet: ids.map((id, i) => ({ id, title: `Invented page ${i}`, matchedWords: 40 - i, url: `https://example.test/${id}` })),
    database: [], batch: [], repositories: [] };
  await check.onCopyleaksStatus('completed', scan, headers, completed, ctx);
  const upload = (id, identical, minor = []) => {
    const body = F.copyleaksResult({ starts: identical.map(p => p.start), lengths: identical.map(p => p.length) });
    body.text.comparison.minorChanges.source.chars = { starts: minor.map(p => p.start), lengths: minor.map(p => p.length) };
    return check.onCopyleaksExport('results', scan, id, headers, body, ctx);
  };
  // source A: 9 + 11 words (one space apart), 5 words, then 25 words (minor changes) one space after; three sources: 11, 5, 9; two: the last 13
  await upload('ra', [at(0, 9), at(9, 20), at(24, 29)], [at(29, 54)]);
  for (const id of ['rb', 'rc', 'rd']) await upload(id, [at(9, 20), at(24, 29), at(0, 9)]);
  for (const id of ['re', 'rf']) await upload(id, [at(94, 107)]);
  await check.onCopyleaksExport('crawled', scan, null, headers, F.copyleaksCrawled(crawled ?? loaded.text), ctx);
  await check.onCopyleaksExport('completed', scan, null, headers, F.copyleaksExportCompleted(true), ctx);
  return full();
}
// words marked by the 15 passages, summed over the 6 sources: 20 + 30, 3 x (20 + 5), 2 x 13
const MARKED = 151;

test('the invented text has the live shape', () => {
  expect([TEXT.length, tokenize(TEXT).length, (TEXT.match(/ \. /gu) || []).length]).toEqual([628, 107, 4]);
});

describe('blockedReasons: one mask per reason; the mask is any of them; blockedMask unchanged', () => {
  test.each([
    ['B: the same text in 4 other essays of the assignment', { others: 4 }, { quote: 0, brief: 0, common: 107, any: 107, otherEssays: 4, commonApplied: true }],
    ['B2: in 3 other essays (4 in all, under the 5-essay threshold)', { others: 3 }, { quote: 0, brief: 0, common: 0, any: 0, otherEssays: 3, commonApplied: false }],
    ['C: the text in the assignment instructions', { instructions: TEXT }, { quote: 0, brief: 107, common: 0, any: 107, otherEssays: 0, commonApplied: false }],
    ['D: the essay inside one pair of quotation marks', { text: QUOTED }, { quote: 107, brief: 0, common: 0, any: 107, otherEssays: 0, commonApplied: false }],
    ['nothing excluded', {}, { quote: 0, brief: 0, common: 0, any: 0, otherEssays: 0, commonApplied: false }]
  ])('%s', async (_, setup, want) => {
    const s = await scene(setup);
    const loaded = await internal.loadEssay(s.mine._id);
    const out = await internal.blockedReasons(loaded, settings);
    const n = mask => mask.filter(Boolean).length;
    expect({ quote: n(out.quote), brief: n(out.brief), common: n(out.common), any: n(out.mask), otherEssays: out.otherEssays, commonApplied: out.commonApplied })
      .toEqual(want);
    expect(out.mask).toHaveLength(107);
    expect(await internal.blockedMask(loaded, settings)).toEqual(out.mask);
  });
  test('quotes are not a reason when the setting is off', async () => {
    const s = await scene({ text: QUOTED });
    const out = await internal.blockedReasons(await internal.loadEssay(s.mine._id), { ...settings, excludeQuotes: false });
    expect(out.quote.filter(Boolean)).toHaveLength(0);
    expect(out.mask.filter(Boolean)).toHaveLength(0);
  });
});

describe('the locate counters by stage', () => {
  test('a word blocked for two reasons counts once as blocked and once under each reason; blocked words that were not marked never count', () => {
    const text = 'aa bb cc dd ee ff gg hh ii jj kk ll';
    const tokens = tokenize(text);
    const pick = ids => tokens.map((_, i) => ids.includes(i));
    const quote = pick([0, 1, 2, 10]);
    const brief = pick([1, 2, 3, 11]);
    const common = pick([]);
    const blocked = tokens.map((_, i) => quote[i] || brief[i] || common[i]);
    const stats = {};
    const end = tokens[7].end;   // the passage covers words 0-7; words 10 and 11 are blocked but not marked
    mapForeignSpans(text, [{ start: 0, length: end }], text, tokens, { minWords: 3, blocked, reasons: { quote, brief, common }, stats });
    expect(stats).toMatchObject({ passagesDirect: 1, passagesSearched: 0, wordsMarked: 8, wordsBlocked: 4, blockedQuote: 3, blockedBrief: 3, blockedCommon: 0,
      runsLocated: 1, runsBelowMin: 0, wordsLocated: 4 });
  });

  test('A: nothing excluded: 15 passages on the direct branch, 151 words marked, none blocked, 7 runs (3 below the minimum)', async () => {
    const doc = await checkScene(await scene());
    expect(doc.providerAudit.locate).toEqual({ returned: 6, withText: 6, fragments: 15, passagesKept: 15, passagesDropped: 0, passagesDirect: 15, passagesSearched: 0,
      wordsMarked: MARKED, wordsBlocked: 0, blockedQuote: 0, blockedBrief: 0, blockedCommon: 0, runsLocated: 7, runsBelowMin: 3, wordsLocated: 136, fuzzyWords: 0 });
  });

  test.each([
    ['B: common to the task (4 other essays)', { others: 4 }, { blockedQuote: 0, blockedBrief: 0, blockedCommon: MARKED }],
    ['C: the teacher\'s material (instructions)', { instructions: TEXT }, { blockedQuote: 0, blockedBrief: MARKED, blockedCommon: 0 }],
    ['D: inside quotation marks', { text: QUOTED }, { blockedQuote: MARKED, blockedBrief: 0, blockedCommon: 0 }]
  ])('%s: every marked word blocked, the reason counted; no run at all (the live signature)', async (_, setup, reasons) => {
    const doc = await checkScene(await scene(setup));
    expect(doc.providerAudit.locate).toEqual({ returned: 6, withText: 6, fragments: 15, passagesKept: 15, passagesDropped: 0, passagesDirect: 15, passagesSearched: 0,
      wordsMarked: MARKED, wordsBlocked: MARKED, ...reasons, runsLocated: 0, runsBelowMin: 0, wordsLocated: 0, fuzzyWords: 0 });
  });

  test('a crawled text that differs from ours: the passages take the search branch', async () => {
    const s = await scene();
    const doc = await checkScene(s, { crawled: `${TEXT} and one more invented line` });
    expect(doc.providerAudit.locate).toMatchObject({ passagesKept: 15, passagesDirect: 0, passagesSearched: 15, wordsBlocked: 0 });
    expect(doc.providerAudit.locate.wordsMarked).toBeGreaterThan(0);
    expect(doc.providerAudit.locate.runsLocated).toBeGreaterThan(0);
  });

  test('the search branch counts the exclusions by reason too', async () => {
    const s = await scene({ instructions: TEXT });
    const { locate } = (await checkScene(s, { crawled: `${TEXT} and one more invented line` })).providerAudit;
    expect(locate).toMatchObject({ passagesSearched: 15, blockedQuote: 0, blockedCommon: 0, runsLocated: 0, runsBelowMin: 0 });
    expect(locate.wordsMarked).toBeGreaterThan(0);
    expect(locate.wordsBlocked).toBe(locate.wordsMarked);
    expect(locate.blockedBrief).toBe(locate.wordsMarked);
  });

  test('a synchronous provider (Copyscape matched text) counts the exclusions by reason as well', async () => {
    const s = await scene({ instructions: TEXT });
    const CS_ENV = { SIMILARITY_ENABLED: 'true', SIMILARITY_PROVIDER: 'copyscape', COPYSCAPE_USERNAME: 'u', COPYSCAPE_API_KEY: 'k' };
    const ctx = { env: CS_ENV, fetch: F.fakeFetch([{ match: url => url === 'https://www.copyscape.com/api/', reply: { body: F.copyscapeSearch(TEXT) } }]), now: () => clock };
    await check.requestCheck({ userId: s.a.teacher.user._id, submissionId: s.mine._id, requestId: 'r1' }, ctx);
    await check.runQueued(ctx);
    const { locate } = (await SimilarityReport.findOne({ submissionId: s.mine._id }).select('+providerAudit').lean()).providerAudit;
    expect(locate).toMatchObject({ withText: 1, wordsMarked: 107, wordsBlocked: 107, blockedBrief: 107, blockedQuote: 0, blockedCommon: 0, runsLocated: 0 });
  });

  test('the branch counts only the passages kept by the bounds check', () => {
    const text = 'aa bb cc dd ee ff gg hh ii jj';
    const stats = {};
    mapForeignSpans(text, [{ start: 0, length: text.length }, { start: 0, length: text.length + 1 }], text, tokenize(text), { minWords: 3, stats });
    expect(stats).toMatchObject({ passagesKept: 1, passagesDropped: 1, passagesDirect: 1, passagesSearched: 0, wordsMarked: 10 });
  });
});

describe('diagnose: the exclusions of an existing report, worked out now (counts only)', () => {
  const script = () => require('../scripts/similarityReportDiagnose.js');
  const mongoose = require('mongoose');
  async function diagnoseOf(s) {
    const out = [];
    const code = await script().main(['--submission', String(s.mine._id)], { env: ENV, stdout: { write: x => out.push(x) }, stderr: { write: () => {} },
      connect: async () => ({ db: mongoose.connection.db, close: async () => {} }) });
    expect(code).toBe(0);
    return { text: out.join(''), result: JSON.parse(out.join('')) };
  }
  test.each([
    ['B', { others: 4 }, { quoteWords: 0, briefWords: 0, commonWords: 107, anyWords: 107, otherEssaysInAssignment: 4, commonApplies: true }],
    ['C', { instructions: TEXT }, { quoteWords: 0, briefWords: 107, commonWords: 0, anyWords: 107, otherEssaysInAssignment: 0, commonApplies: false }],
    ['D', { text: QUOTED }, { quoteWords: 107, briefWords: 0, commonWords: 0, anyWords: 107, otherEssaysInAssignment: 0, commonApplies: false }]
  ])('%s: the words each exclusion covers now, the other essays of the assignment, and the stored stage counters; never a word', async (_, setup, want) => {
    const s = await scene(setup);
    await checkScene(s);
    const { text, result } = await diagnoseOf(s);
    expect(result.exclusions).toEqual({ ...want, essayWords: 107 });
    expect(result.locate).toMatchObject({ wordsMarked: MARKED, wordsBlocked: MARKED, runsLocated: 0 });
    for (const word of ['veltmoor', 'harbour', 'lantern', 'barges']) expect(text).not.toContain(word);
  });
  test('the report\'s own quote setting is used (a check run with quotes not excluded)', async () => {
    const s = await scene({ text: QUOTED });
    await checkScene(s);
    await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { 'settings.excludeQuotes': false } });
    expect((await diagnoseOf(s)).result.exclusions).toMatchObject({ quoteWords: 0, anyWords: 0 });
  });
  test('called without the loaders (or when the essay cannot be loaded): said, not guessed', async () => {
    const s = await scene();
    await checkScene(s);
    const out = await script().diagnose(mongoose.connection.db, String(s.mine._id), { env: ENV });
    expect(out.exclusions).toBe('not_available');
    const blockedOf = jest.fn(async () => ({ mask: [], quote: [], brief: [], common: [], otherEssays: 0, commonApplied: false }));
    const unloaded = await script().diagnose(mongoose.connection.db, String(s.mine._id), { env: ENV, loadEssay: async () => null, blockedOf });
    expect(unloaded.exclusions).toBe('not_available');
    expect(blockedOf).not.toHaveBeenCalled();
  });
  test('the exclusions read only hashes: the other essays\' fingerprints with allHashes only, no text', async () => {
    const SimilarityFingerprint = require('../src/models/SimilarityFingerprint');
    const s = await scene({ others: 4 });
    await checkScene(s);
    const seen = [];
    const original = SimilarityFingerprint.find;
    const spy = jest.spyOn(SimilarityFingerprint, 'find').mockImplementation(function (...args) {
      const query = original.apply(this, args);
      const select = query.select.bind(query);
      query.select = fields => { seen.push(fields); return select(fields); };
      return query;
    });
    try { await diagnoseOf(s); } finally { spy.mockRestore(); }
    expect(seen).toEqual(['allHashes']);
  });
});
