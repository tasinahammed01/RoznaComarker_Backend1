'use strict';
// The similarity check job (services/similarity/check.service.js): who may ask, caps reserved atomically, idempotency, the job states for a
// synchronous provider (Copyscape), an asynchronous one completed by webhooks (Copyleaks, hand-written payloads, not verified live) or by
// polling (the async stub), retries, the sweeper (resend once, then expired), leases, and exclusions kept across a new check.
// Every provider request goes to a fake fetch. Synthetic generated words only.
process.env.JWT_SECRET = 'similarity-check-secret';
process.env.NODE_ENV = 'test';
const mongoose = require('mongoose');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const SimilarityReport = require('../src/models/SimilarityReport');
const SimilarityUsage = require('../src/models/SimilarityUsage');
const SimilarityFingerprint = require('../src/models/SimilarityFingerprint');
const Submission = require('../src/models/Submission');
const check = require('../src/services/similarity/check.service');
const internal = require('../src/services/similarity/internal.service');
const copyleaks = require('../src/services/similarity/providers/copyleaks');
const { NOTICE_VERSION } = require('../src/services/similarity/policy');
const { words, classWithEssay, student, essay } = require('./helpers/similarityFixtures');
const F = require('./helpers/similarityProviderFixtures');

beforeAll(connectInMemoryMongo);
afterAll(disconnectInMemoryMongo);
beforeEach(async () => { await clearDatabase(); copyleaks._resetTokenCache(); });

const BASE_ENV = Object.freeze({ SIMILARITY_ENABLED: 'true' });
const SECRET = 'w'.repeat(40);
const CL_ENV = Object.freeze({ ...BASE_ENV, SIMILARITY_PROVIDER: 'copyleaks', COPYLEAKS_EMAIL: 'api@example.test', COPYLEAKS_API_KEY: 'k-123',
  SIMILARITY_WEBHOOK_BASE_URL: 'https://api.example.test', SIMILARITY_WEBHOOK_SECRET: SECRET, SIMILARITY_COPYLEAKS_USD_PER_CREDIT: '0.05' });
const CS_ENV = Object.freeze({ ...BASE_ENV, SIMILARITY_PROVIDER: 'copyscape', COPYSCAPE_USERNAME: 'u', COPYSCAPE_API_KEY: 'k' });
let clock;
const ctxFor = (env, fetch = F.fakeFetch([])) => ({ env, fetch, now: () => clock });
const SHARED = words('s', 20);

async function scene({ notice = true } = {}) {
  clock = new Date('2026-11-27T10:00:00Z');
  const a = await classWithEssay({ label: 'a' });
  const b = await classWithEssay({ label: 'b' });
  const sa = await student(a.klass, 'sa');
  const sb = await student(b.klass, 'sb');
  const mine = await essay({ ...a, studentUser: sa.user, text: `${words('a', 30)} ${SHARED} ${words('a', 30, 30)}`,
    extra: notice ? { similarityNotice: { version: NOTICE_VERSION, acceptedAt: clock } } : {} });
  const theirs = await essay({ ...b, studentUser: sb.user, text: `${words('b', 10)} ${SHARED}` });
  await internal.indexSubmission(theirs._id);
  return { a, b, mine, theirs, teacherId: a.teacher.user._id };
}
const ask = (s, ctx, over = {}) => check.requestCheck({ userId: s.teacherId, submissionId: s.mine._id, requestId: over.requestId || `req-${Math.random()}`, ...over }, ctx);
const full = id => SimilarityReport.findOne({ submissionId: id }).select('+providerAudit +providerPending +job.externalRef +job.attemptKey').lean();

describe('requestCheck', () => {
  test('owner only (404 for another teacher, an unknown id, a speaking submission, or while the feature is off)', async () => {
    const s = await scene();
    const ctx = ctxFor(BASE_ENV);
    expect(await check.requestCheck({ userId: s.b.teacher.user._id, submissionId: s.mine._id, requestId: 'r1' }, ctx)).toMatchObject({ ok: false, code: 'not_found' });
    expect(await check.requestCheck({ userId: s.teacherId, submissionId: new mongoose.Types.ObjectId(), requestId: 'r1' }, ctx)).toMatchObject({ code: 'not_found' });
    expect(await check.requestCheck({ userId: s.teacherId, submissionId: 'nope', requestId: 'r1' }, ctx)).toMatchObject({ code: 'not_found' });
    await Submission.updateOne({ _id: s.mine._id }, { $set: { sourceKind: 'audio' } });
    expect(await ask(s, ctx)).toMatchObject({ code: 'not_found' });
    await Submission.updateOne({ _id: s.mine._id }, { $unset: { sourceKind: 1 } });
    expect(await ask(s, ctxFor({}))).toMatchObject({ code: 'not_found' });
    expect(await SimilarityReport.countDocuments()).toBe(0);
    expect(await SimilarityUsage.countDocuments()).toBe(0);
  });
  test('an essay over the word limit or without text is refused with a reason, and uses no check', async () => {
    const s = await scene();
    expect(await ask(s, ctxFor({ ...BASE_ENV, SIMILARITY_MAX_WORDS: '50' }))).toMatchObject({ ok: false, code: 'not_eligible', reason: 'too_long' });
    await Submission.updateOne({ _id: s.mine._id }, { $set: { 'ocrPages.0.text': '', 'ocrPages.0.words': [] } });
    expect(await ask(s, ctxFor(BASE_ENV))).toMatchObject({ ok: false, code: 'not_eligible', reason: 'no_text' });
    expect(await SimilarityUsage.countDocuments()).toBe(0);
  });
  test('queues one check; the same request id again returns the same check without using another', async () => {
    const s = await scene();
    const ctx = ctxFor(BASE_ENV);
    const first = await ask(s, ctx, { requestId: 'same' });
    expect(first).toMatchObject({ ok: true });
    expect(first.report).toMatchObject({ status: 'queued', inQueue: true });
    expect(await ask(s, ctx, { requestId: 'same' })).toMatchObject({ ok: true });
    const doc = await full(s.mine._id);
    expect(doc.checks).toHaveLength(1);
    expect((await SimilarityUsage.findOne({ scope: `teacher:${s.teacherId}` }).lean()).checks).toBe(1);
  });
  test('a second request while one runs is refused (in progress) and uses nothing', async () => {
    const s = await scene();
    const ctx = ctxFor(BASE_ENV);
    await ask(s, ctx);
    expect(await ask(s, ctx)).toMatchObject({ ok: false, code: 'in_progress' });
    expect((await SimilarityUsage.findOne({ scope: `teacher:${s.teacherId}` }).lean()).checks).toBe(1);
  });
  test('the per-submission cap', async () => {
    const s = await scene();
    const ctx = ctxFor({ ...BASE_ENV, SIMILARITY_CHECKS_PER_SUBMISSION: '2' });
    for (let i = 0; i < 2; i++) { expect((await ask(s, ctx)).ok).toBe(true); await check.runQueued(ctx); }
    expect(await ask(s, ctx)).toMatchObject({ ok: false, code: 'submission_cap' });
  });
  test('the daily cap per teacher holds under concurrent requests, and resets the next UTC day', async () => {
    const s = await scene();
    const subs = [];
    for (let i = 0; i < 5; i++) {
      const st = await student(s.a.klass, `c${i}`);
      subs.push(await essay({ ...s.a, studentUser: st.user, text: words(`c${i}`, 30) }));
    }
    const ctx = ctxFor({ ...BASE_ENV, SIMILARITY_DAILY_CHECKS_PER_TEACHER: '2' });
    const out = await Promise.all(subs.map(sub => check.requestCheck({ userId: s.teacherId, submissionId: sub._id, requestId: `r-${sub._id}` }, ctx)));
    expect(out.filter(o => o.ok)).toHaveLength(2);
    expect(out.filter(o => o.code === 'daily_cap')).toHaveLength(3);
    expect(await SimilarityReport.countDocuments()).toBe(2);
    clock = new Date('2026-11-28T00:00:01Z');
    expect((await check.requestCheck({ userId: s.teacherId, submissionId: subs.find((_, i) => !out[i].ok)._id, requestId: 'next-day' }, ctx)).ok).toBe(true);
  });
  test('checksLeft for the panel', async () => {
    const s = await scene();
    const ctx = ctxFor({ ...BASE_ENV, SIMILARITY_DAILY_CHECKS_PER_TEACHER: '4' });
    expect(await check.checksLeftToday(s.teacherId, ctx)).toBe(4);
    await ask(s, ctx);
    expect(await check.checksLeftToday(s.teacherId, ctx)).toBe(3);
  });
});

describe('the job: internal only, and a synchronous provider', () => {
  test('provider none: completes with the internal source, marks the external check not configured, indexes this essay', async () => {
    const s = await scene();
    const ctx = ctxFor(BASE_ENV);
    await ask(s, ctx);
    expect(await check.runQueued(ctx)).toBe(1);
    const doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'completed', external: { state: 'not_configured' }, settings: { excludeQuotes: true, minMatchWords: 8, internalScope: 'all' } });
    expect(doc.inQueue).toBeUndefined();
    expect(doc.text).toMatchObject({ words: 80, origin: 'ocr' });
    expect(doc.text.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(doc.sources).toHaveLength(1);
    expect(doc.sources[0]).toMatchObject({ sourceId: 's1', kind: 'internal', label: 'Another submission in Rubrilo', refSubmissionId: s.theirs._id, excluded: false });
    expect(doc.sources[0].spans.map(x => [x.wordStart, x.wordEnd])).toEqual([[30, 50]]);
    expect(await SimilarityFingerprint.countDocuments({ submissionId: s.mine._id })).toBe(1);
    expect(doc.revision).toBeGreaterThan(0);
  });
  test('Copyscape: one request, the located web source plus the internal one; audit kept apart; actual cost booked', async () => {
    const s = await scene();
    const fetch = F.fakeFetch([{ match: url => url === 'https://www.copyscape.com/api/', reply: { body: F.copyscapeSearch(words('a', 12)) } }]);
    const ctx = ctxFor(CS_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    const doc = await full(s.mine._id);
    expect(fetch.calls).toHaveLength(1);
    expect(doc.status).toBe('completed');
    expect(doc.external).toMatchObject({ state: 'completed' });
    expect(doc.sources.map(x => [x.sourceId, x.kind, x.compared])).toEqual([['s1', 'web', true], ['s2', 'web', false], ['s3', 'internal', true]]);
    expect(doc.sources[0].spans.map(x => [x.wordStart, x.wordEnd])).toEqual([[0, 12]]);
    expect(doc.providerAudit).toMatchObject({ provider: 'copyscape', costUsd: 0.04, resultCount: 2, queryWords: 240, testMode: false });
    // the locate counters (numbers only): 2 results read, 1 with matched text (1 fragment), one 12-word run located exactly
    expect(doc.providerAudit.locate).toEqual({ returned: 2, withText: 1, fragments: 1, runsLocated: 1, runsBelowMin: 0, wordsLocated: 12, fuzzyWords: 0,
      passagesKept: 0, passagesDropped: 0, passagesDirect: 0, passagesSearched: 0, wordsMarked: 12, wordsBlocked: 0, blockedQuote: 0, blockedBrief: 0, blockedCommon: 0 });
    expect((await SimilarityUsage.findOne({ scope: 'global' }).lean()).spendUsd).toBeCloseTo(0.04);
    const plain = await SimilarityReport.findOne({ submissionId: s.mine._id }).lean();
    expect(plain.providerAudit).toBeUndefined();
  });
  test('no notice on the essay: the external provider is never called (internal only)', async () => {
    const s = await scene({ notice: false });
    const fetch = F.fakeFetch([]);
    const ctx = ctxFor(CS_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    expect(fetch.calls).toEqual([]);
    expect((await full(s.mine._id)).external).toMatchObject({ state: 'not_permitted' });
  });
  test('a teacher upload without the notice: external only when the teacher confirms permission', async () => {
    const s = await scene({ notice: false });
    await Submission.collection.updateOne({ _id: s.mine._id }, { $set: { teacherUpload: { uploadedBy: s.teacherId, batchId: 'b', uploadedAt: clock } } });
    const fetch = F.fakeFetch([{ match: () => true, reply: { body: F.copyscapeSearch(words('a', 12)) } }]);
    const ctx = ctxFor(CS_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    expect((await full(s.mine._id)).external.state).toBe('not_permitted');
    await ask(s, ctx, { confirmPermission: true });
    await check.runQueued(ctx);
    expect((await full(s.mine._id)).external.state).toBe('completed');
    expect(fetch.calls).toHaveLength(1);
  });
  test('an essay submitted before the notice: external only after the teacher confirms; the check records who confirmed and when', async () => {
    const s = await scene({ notice: false });
    const fetch = F.fakeFetch([{ match: () => true, reply: { body: F.copyscapeSearch(words('a', 12)) } }]);
    const ctx = ctxFor(CS_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    let doc = await full(s.mine._id);
    expect(doc.external.state).toBe('not_permitted');
    expect(doc.checks[0]).toMatchObject({ permitted: false, permission: 'none' });
    expect(doc.checks[0].permissionConfirmedBy).toBeUndefined();
    clock = new Date('2026-11-27T11:30:00Z');
    await ask(s, ctx, { confirmPermission: true });
    await check.runQueued(ctx);
    doc = await full(s.mine._id);
    expect(doc.external.state).toBe('completed');
    expect(fetch.calls).toHaveLength(1);
    expect(doc.checks[1]).toMatchObject({ permitted: true, permission: 'teacher_confirmed' });
    expect(String(doc.checks[1].permissionConfirmedBy)).toBe(String(s.teacherId));
    expect(doc.checks[1].permissionConfirmedAt).toEqual(clock);
  });
  test('an essay with the notice records the notice as the permission, never a teacher confirmation', async () => {
    const s = await scene();
    const ctx = ctxFor(BASE_ENV);
    await ask(s, ctx, { confirmPermission: true });
    const doc = await full(s.mine._id);
    expect(doc.checks[0]).toMatchObject({ permitted: true, permission: 'notice' });
    expect(doc.checks[0].permissionConfirmedBy).toBeUndefined();
    expect(doc.checks[0].permissionConfirmedAt).toBeUndefined();
  });
  test('the daily spend stop: the external check is skipped, nothing is sent', async () => {
    const s = await scene();
    const fetch = F.fakeFetch([]);
    const ctx = ctxFor({ ...CS_ENV, SIMILARITY_DAILY_SPEND_USD: '0.01' }, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    expect(fetch.calls).toEqual([]);
    expect((await full(s.mine._id)).external).toMatchObject({ state: 'skipped', reason: 'daily_spend_reached' });
  });
  test('provider set but not configured: internal result, external not configured, nothing sent', async () => {
    const s = await scene();
    const fetch = F.fakeFetch([]);
    const ctx = ctxFor({ ...BASE_ENV, SIMILARITY_PROVIDER: 'copyscape' }, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    expect(fetch.calls).toEqual([]);
    expect((await full(s.mine._id)).external.state).toBe('not_configured');
  });
  test('a provider error that will not succeed on retry: completed with the internal result, external failed, the spend given back', async () => {
    const s = await scene();
    const ctx = ctxFor(CS_ENV, F.fakeFetch([{ match: () => true, reply: { body: { error: 'Username or API key not valid' } } }]));
    await ask(s, ctx);
    await check.runQueued(ctx);
    const doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'completed', external: { state: 'failed', reason: 'auth' } });
    expect(doc.sources.map(x => x.kind)).toEqual(['internal']);
    expect((await SimilarityUsage.findOne({ scope: 'global' }).lean())?.spendUsd || 0).toBe(0);
  });
  test('a retryable error: queued again with a backoff, up to 3 attempts, then external failed', async () => {
    const s = await scene();
    const fetch = F.fakeFetch([{ match: () => true, reply: { status: 503, body: {} } }]);
    const ctx = ctxFor(CS_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    let doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'queued', inQueue: true, job: { attempts: 1 } });
    expect(doc.nextAttemptAt.getTime()).toBeGreaterThan(clock.getTime());
    expect(await check.runQueued(ctx)).toBe(0);                 // not before its time
    for (let i = 0; i < 2; i++) { clock = new Date(clock.getTime() + 60 * 60e3); await check.runQueued(ctx); }
    doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'completed', external: { state: 'failed', reason: 'http_503' } });
    expect(fetch.calls).toHaveLength(3);
  });
  test('the essay was deleted before the job ran: failed, and the daily check is given back', async () => {
    const s = await scene();
    const ctx = ctxFor(BASE_ENV);
    await ask(s, ctx);
    await Submission.deleteOne({ _id: s.mine._id });
    await check.runQueued(ctx);
    expect(await full(s.mine._id)).toMatchObject({ status: 'failed', errorCode: 'submission_unavailable' });
    expect((await SimilarityUsage.findOne({ scope: `teacher:${s.teacherId}` }).lean()).checks).toBe(0);
  });
  test('a crashed run (lease expired) is taken over; a live lease is not', async () => {
    const s = await scene();
    const ctx = ctxFor(BASE_ENV);
    await ask(s, ctx);
    await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { status: 'running', 'job.leaseUntil': new Date(clock.getTime() + 60e3) } });
    expect(await check.runQueued(ctx)).toBe(0);
    clock = new Date(clock.getTime() + 10 * 60e3);
    expect(await check.runQueued(ctx)).toBe(1);
    expect((await full(s.mine._id)).status).toBe('completed');
  });
  test('a new check keeps the teacher\'s exclusions for the same sources', async () => {
    const s = await scene();
    const fetch = F.fakeFetch([{ match: () => true, reply: { body: F.copyscapeSearch(words('a', 12)) } }]);
    const ctx = ctxFor(CS_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { 'sources.0.excluded': true, 'sources.2.excluded': true } });
    await ask(s, ctx);
    await check.runQueued(ctx);
    const doc = await full(s.mine._id);
    expect(doc.sources.map(x => [x.kind, x.compared, x.excluded])).toEqual([['web', true, true], ['web', false, false], ['internal', true, true]]);
  });
});

describe('the job: an asynchronous provider', () => {
  const SCAN_RE = /^rb[a-f0-9]{24}$/;
  const clFetch = () => F.fakeFetch([
    { match: url => url.endsWith('/v3/account/login/api'), reply: { body: { access_token: 't', '.expires': new Date(Date.now() + 48 * 3600e3).toISOString() } } },
    { match: url => url.includes('/scans/submit/file/'), reply: { status: 201, body: '' } },
    { match: url => url.includes('/v3/downloads/'), reply: { status: 202, body: {} } },
    { match: url => url.endsWith('/webhooks/resend'), reply: { status: 202, body: {} } },
    { match: url => url.endsWith('/v3.1/scans/delete'), reply: { status: 202, body: {} } }]);
  const headers = { 'x-similarity-webhook-secret': SECRET };

  test('Copyleaks: submitted with the internal result first, then completed by webhooks; duplicates and forgeries change nothing', async () => {
    const s = await scene();
    const fetch = clFetch();
    const ctx = ctxFor(CL_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    let doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'submitted', inQueue: true, external: { state: 'submitted' } });
    expect(doc.job.externalRef).toMatch(SCAN_RE);
    expect(doc.job.deadlineAt.getTime()).toBe(clock.getTime() + 60 * 60e3);
    expect(doc.sources.map(x => x.kind)).toEqual(['internal']);
    expect(doc.providerAudit).toMatchObject({ provider: 'copyleaks', testMode: false });   // a real scan, said explicitly
    const scan = doc.job.externalRef;
    const text = (await internal.loadEssay(s.mine._id)).text;
    const completed = { ...F.copyleaksCompleted(scan), developerPayload: copyleaks.payloadFor(scan, CL_ENV) };
    expect(await check.onCopyleaksStatus('completed', scan, { 'x-similarity-webhook-secret': 'x'.repeat(40) }, completed, ctx)).toBe(404);
    expect(await check.onCopyleaksStatus('completed', scan, headers, { ...completed, developerPayload: 'forged' }, ctx)).toBe(404);
    expect(await check.onCopyleaksStatus('completed', scan, headers, completed, ctx)).toBe(200);
    expect(await check.onCopyleaksStatus('completed', scan, headers, completed, ctx)).toBe(200);   // duplicate: ignored
    expect(fetch.calls.filter(c => c.url.includes('/v3/downloads/'))).toHaveLength(1);
    const start = text.indexOf('qa0');
    expect(await check.onCopyleaksExport('results', scan, 'r-web-1', headers, F.copyleaksResult({ starts: [start], lengths: [text.indexOf('qa11') + 4 - start] }), ctx)).toBe(200);
    expect(await check.onCopyleaksExport('crawled', scan, null, headers, F.copyleaksCrawled(text), ctx)).toBe(200);
    expect(await check.onCopyleaksExport('completed', scan, null, {}, F.copyleaksExportCompleted(true), ctx)).toBe(404);
    expect(await check.onCopyleaksExport('completed', scan, null, headers, F.copyleaksExportCompleted(true), ctx)).toBe(200);
    doc = await full(s.mine._id);
    // two of the three results never uploaded: completed with what arrived, said in the reason and the audit
    expect(doc).toMatchObject({ status: 'completed', external: { state: 'completed', reason: 'partial_results' } });
    expect(doc.providerAudit.partial).toBe(true);
    expect(doc.inQueue).toBeUndefined();
    expect(doc.providerPending).toBeUndefined();
    expect(doc.sources.map(x => [x.kind, x.compared])).toEqual([['web', true], ['repository', false], ['repository', false], ['internal', true]]);
    expect(doc.sources[0].spans.map(x => [x.wordStart, x.wordEnd])).toEqual([[0, 12]]);
    expect(doc.providerAudit).toMatchObject({ provider: 'copyleaks', externalRef: scan, units: 1, costUsd: 0.05, testMode: false });
    expect(doc.providerAudit.locate).toMatchObject({ returned: 3, withText: 1, runsLocated: 1, wordsLocated: 12, passagesKept: 1, passagesDropped: 0 });
    // late events after completion are acknowledged and ignored
    expect(await check.onCopyleaksExport('crawled', scan, null, headers, F.copyleaksCrawled('x'), ctx)).toBe(200);
    expect((await full(s.mine._id)).status).toBe('completed');
  });
  test('every result uploaded: completed without a reason, not partial; the scan is deleted', async () => {
    const s = await scene();
    const fetch = clFetch();
    const ctx = ctxFor(CL_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    const scan = (await full(s.mine._id)).job.externalRef;
    const text = (await internal.loadEssay(s.mine._id)).text;
    await check.onCopyleaksStatus('completed', scan, headers, { ...F.copyleaksCompleted(scan), developerPayload: copyleaks.payloadFor(scan, CL_ENV) }, ctx);
    const start = text.indexOf('qa0');
    await check.onCopyleaksExport('results', scan, 'r-web-1', headers, F.copyleaksResult({ starts: [start], lengths: [text.indexOf('qa11') + 4 - start] }), ctx);
    for (const id of ['r-repo-1', 'r-db-1']) await check.onCopyleaksExport('results', scan, id, headers, F.copyleaksResult({ starts: [], lengths: [] }), ctx);
    await check.onCopyleaksExport('crawled', scan, null, headers, F.copyleaksCrawled(text), ctx);
    await check.onCopyleaksExport('completed', scan, null, headers, F.copyleaksExportCompleted(true), ctx);
    const doc = await full(s.mine._id);
    expect(doc.external).toEqual({ state: 'completed' });
    expect(doc.providerAudit.partial).toBe(false);
    expect(doc.providerAudit.crawled).toBeUndefined();
    expect(fetch.calls.filter(c => c.url.endsWith('/v3.1/scans/delete')).map(c => JSON.parse(c.body))).toEqual([{ scans: [{ id: scan }], purge: true }]);
  });
  test('submits that timed out until the attempts ran out: failed, and the scan (which may exist) is deleted', async () => {
    const s = await scene();
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const fetch = F.fakeFetch([
      { match: url => url.endsWith('/v3/account/login/api'), reply: { body: { access_token: 't', '.expires': new Date(Date.now() + 48 * 3600e3).toISOString() } } },
      { match: url => url.includes('/scans/submit/file/'), reply: abort },
      { match: url => url.endsWith('/v3.1/scans/delete'), reply: { status: 202, body: {} } }]);
    const ctx = ctxFor(CL_ENV, fetch);
    await ask(s, ctx);
    for (let i = 0; i < 3; i++) { await check.runQueued(ctx); clock = new Date(clock.getTime() + 60 * 60e3); }
    const doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'completed', external: { state: 'failed', reason: 'timeout' } });
    expect(fetch.calls.filter(c => c.url.includes('/scans/submit/file/'))).toHaveLength(3);
    expect(fetch.calls.filter(c => c.url.endsWith('/v3.1/scans/delete')).map(c => JSON.parse(c.body))).toEqual([{ scans: [{ id: doc.job.externalRef }], purge: true }]);
  });
  test('a submit refused outright (nothing was created there): no delete is asked for', async () => {
    const s = await scene();
    const fetch = F.fakeFetch([
      { match: url => url.endsWith('/v3/account/login/api'), reply: { body: { access_token: 't', '.expires': new Date(Date.now() + 48 * 3600e3).toISOString() } } },
      { match: url => url.includes('/scans/submit/file/'), reply: { status: 400, body: { error: { id: 'missing_parameter', code: 1 } } } }]);
    const ctx = ctxFor(CL_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    expect((await full(s.mine._id)).external).toMatchObject({ state: 'failed', reason: 'missing_parameter' });
    expect(fetch.calls.filter(c => c.url.endsWith('/v3.1/scans/delete'))).toHaveLength(0);
  });
  test('the teacher sees partial_results as it is', () => {
    expect(require('../src/services/similarity/views').genericReason('partial_results')).toBe('partial_results');
  });
  const WELL = 'rb0123456789abcdef01234567';
  const signed = { developerPayload: copyleaks.payloadFor(WELL, CL_ENV) };
  test('webhooks are 404 while the feature is off, the provider is another, the webhook is not configured, or the event/scan/result is malformed', async () => {
    const ctx = env => ctxFor(env);
    expect(await check.onCopyleaksStatus('completed', WELL, headers, signed, ctx(CL_ENV))).toBe(200);   // the control: everything right
    expect(await check.onCopyleaksStatus('completed', WELL, headers, signed, ctx({ ...CL_ENV, SIMILARITY_ENABLED: 'false' }))).toBe(404);
    expect(await check.onCopyleaksStatus('completed', WELL, headers, signed, ctx({ ...CL_ENV, SIMILARITY_PROVIDER: 'copyscape' }))).toBe(404);
    expect(await check.onCopyleaksStatus('completed', WELL, headers, signed, ctx({ ...CL_ENV, SIMILARITY_WEBHOOK_SECRET: '' }))).toBe(404);
    expect(await check.onCopyleaksStatus('completed', '../x', headers, signed, ctx(CL_ENV))).toBe(404);
    expect(await check.onCopyleaksStatus('bogus', WELL, headers, signed, ctx(CL_ENV))).toBe(404);
    expect(await check.onCopyleaksExport('crawled', WELL, null, headers, {}, ctx(CL_ENV))).toBe(200);    // the control
    expect(await check.onCopyleaksExport('crawled', WELL, null, headers, {}, ctx({ ...CL_ENV, SIMILARITY_ENABLED: 'false' }))).toBe(404);
    expect(await check.onCopyleaksExport('other', WELL, null, headers, {}, ctx(CL_ENV))).toBe(404);
    expect(await check.onCopyleaksExport('results', WELL, '../../x', headers, {}, ctx(CL_ENV))).toBe(404);
    expect(await check.onCopyleaksExport('crawled', WELL, null, {}, {}, ctx(CL_ENV))).toBe(404);
  });
  test('an unknown but well-formed, signed scan is acknowledged (200) so the provider stops retrying, and nothing changes', async () => {
    expect(await check.onCopyleaksStatus('completed', WELL, headers, signed, ctxFor(CL_ENV))).toBe(200);
    expect(await SimilarityReport.countDocuments()).toBe(0);
  });
  test('an error event: completed with the internal result, external failed, the spend given back', async () => {
    const s = await scene();
    const ctx = ctxFor(CL_ENV, clFetch());
    await ask(s, ctx);
    await check.runQueued(ctx);
    const scan = (await full(s.mine._id)).job.externalRef;
    expect((await SimilarityUsage.findOne({ scope: 'global' }).lean()).spendUsd).toBeCloseTo(0.05);
    expect(await check.onCopyleaksStatus('error', scan, headers, { ...F.copyleaksError(), developerPayload: copyleaks.payloadFor(scan, CL_ENV) }, ctx)).toBe(200);
    const doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'completed', external: { state: 'failed', reason: 'out_of_credits' } });
    expect(doc.providerAudit).toMatchObject({ errorId: 'insufficient_credits' });
    expect((await SimilarityUsage.findOne({ scope: 'global' }).lean()).spendUsd).toBe(0);
  });
  test('a submit that timed out is retried with the SAME scan id (no second paid scan); 409 then means it was already accepted', async () => {
    const s = await scene();
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const submits = [];
    const fetch = F.fakeFetch([
      { match: url => url.endsWith('/v3/account/login/api'), reply: { body: { access_token: 't', '.expires': new Date(Date.now() + 48 * 3600e3).toISOString() } } },
      { match: url => url.includes('/scans/submit/file/'), reply: url => { submits.push(url); return submits.length === 1 ? abort : { status: 409, body: {} }; } },
      { match: url => url.includes('/v3/downloads/'), reply: { status: 202, body: {} } }]);
    const ctx = ctxFor(CL_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    let doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'queued', job: { attempts: 1, charged: true } });   // may have been charged: retried later
    clock = new Date(clock.getTime() + 60 * 60e3);
    await check.runQueued(ctx);
    doc = await full(s.mine._id);
    expect(submits).toHaveLength(2);
    expect(submits[1]).toBe(submits[0]);
    const scan = submits[0].split('/').pop();
    expect(scan).toMatch(SCAN_RE);
    expect(doc).toMatchObject({ status: 'submitted', external: { state: 'submitted' }, job: { externalRef: scan } });
    // the scan's webhooks then complete the check as usual
    const completed = { ...F.copyleaksCompleted(scan), developerPayload: copyleaks.payloadFor(scan, CL_ENV) };
    expect(await check.onCopyleaksStatus('completed', scan, headers, completed, ctx)).toBe(200);
    expect(fetch.calls.filter(c => c.url.includes(`/v3/downloads/${scan}/`))).toHaveLength(1);
  });
  test('a new check (not a retry of the same attempt) gets a new scan id', async () => {
    const s = await scene();
    const fetch = clFetch();
    const ctx = ctxFor(CL_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    const first = (await full(s.mine._id)).job.externalRef;
    const scanFirst = { ...F.copyleaksError('internal_server_error', 16), developerPayload: copyleaks.payloadFor(first, CL_ENV) };   // an error that pauses nothing
    await check.onCopyleaksStatus('error', first, headers, scanFirst, ctx);
    expect((await check.retryCheck({ userId: s.teacherId, submissionId: s.mine._id, requestId: 'again' }, ctx)).ok).toBe(true);
    await check.runQueued(ctx);
    const second = (await full(s.mine._id)).job.externalRef;
    expect(second).toMatch(SCAN_RE);
    expect(second).not.toBe(first);
  });
  describe('out of credits and sign-in failures: a clear reason, and no more sends for a while', () => {
    const LOGIN = { match: url => url.endsWith('/v3/account/login/api'), reply: { body: { access_token: 't', '.expires': new Date(Date.now() + 48 * 3600e3).toISOString() } } };
    const submitsOf = fetch => fetch.calls.filter(c => c.url.includes('/scans/submit/file/')).length;
    const loginsOf = fetch => fetch.calls.filter(c => c.url.endsWith('/v3/account/login/api')).length;
    async function secondEssay(s, label) {
      const st = await student(s.a.klass, label);
      return essay({ ...s.a, studentUser: st.user, text: words(label, 40), extra: { similarityNotice: { version: NOTICE_VERSION, acceptedAt: clock } } });
    }
    const askFor = (s, sub, ctx) => check.requestCheck({ userId: s.teacherId, submissionId: sub._id, requestId: `r-${sub._id}-${clock.getTime()}` }, ctx);
    test.each([['insufficient_credits', 13], ['no_credits', 17], ['institution_subscription_expired', 40], ['msg_team_error', 42]])(
      'submit refused with %s: failed "out_of_credits"; further checks that UTC day skip the internet check without sending; next day sends again', async (id, code) => {
        const s = await scene();
        const fetch = F.fakeFetch([LOGIN, { match: url => url.includes('/scans/submit/file/'), reply: { status: 402, body: { error: { type: 'payment_error', id, code } } } }]);
        const ctx = ctxFor(CL_ENV, fetch);
        await ask(s, ctx);
        await check.runQueued(ctx);
        const doc = await full(s.mine._id);
        expect(doc).toMatchObject({ status: 'completed', external: { state: 'failed', reason: 'out_of_credits' } });
        expect(doc.providerAudit).toMatchObject({ errorId: id });
        expect(submitsOf(fetch)).toBe(1);
        const other = await secondEssay(s, 'oc');
        clock = new Date('2026-11-27T23:59:00Z');
        await askFor(s, other, ctx);
        await check.runQueued(ctx);
        expect((await full(other._id)).external).toMatchObject({ state: 'skipped', reason: 'out_of_credits' });
        expect(submitsOf(fetch)).toBe(1);
        clock = new Date('2026-11-28T00:00:30Z');
        await askFor(s, other, ctx);
        await check.runQueued(ctx);
        expect(submitsOf(fetch)).toBe(2);
      });
    test('an error webhook saying out of credits: the same reason and the same pause', async () => {
      const s = await scene();
      const fetch = clFetch();
      const ctx = ctxFor(CL_ENV, fetch);
      await ask(s, ctx);
      await check.runQueued(ctx);
      const scan = (await full(s.mine._id)).job.externalRef;
      await check.onCopyleaksStatus('error', scan, headers, { ...F.copyleaksError('no_credits', 17), developerPayload: copyleaks.payloadFor(scan, CL_ENV) }, ctx);
      expect((await full(s.mine._id)).external).toMatchObject({ state: 'failed', reason: 'out_of_credits' });
      const other = await secondEssay(s, 'ow');
      await askFor(s, other, ctx);
      await check.runQueued(ctx);
      expect((await full(other._id)).external).toMatchObject({ state: 'skipped', reason: 'out_of_credits' });
      expect(submitsOf(fetch)).toBe(1);
    });
    test('sign-in refused (wrong key or email): failed "service_unavailable"; no new sign-in for 15 minutes (the account is not locked by retries)', async () => {
      const s = await scene();
      const fetch = F.fakeFetch([{ ...LOGIN, reply: { status: 401, body: { error: { id: 'invalid_credentials', code: 2 } } } }]);
      const ctx = ctxFor(CL_ENV, fetch);
      await ask(s, ctx);
      await check.runQueued(ctx);
      const doc = await full(s.mine._id);
      expect(doc).toMatchObject({ status: 'completed', external: { state: 'failed', reason: 'service_unavailable' } });
      expect(doc.providerAudit).toMatchObject({ errorId: 'auth' });
      expect(loginsOf(fetch)).toBe(1);
      const other = await secondEssay(s, 'au');
      clock = new Date(clock.getTime() + 14 * 60e3);
      await askFor(s, other, ctx);
      await check.runQueued(ctx);
      expect((await full(other._id)).external).toMatchObject({ state: 'skipped', reason: 'service_unavailable' });
      expect(loginsOf(fetch)).toBe(1);
      clock = new Date(clock.getTime() + 2 * 60e3);
      await askFor(s, other, ctx);
      await check.runQueued(ctx);
      expect(loginsOf(fetch)).toBe(2);
    });
    test('an error webhook with a sign-in error: "service_unavailable" and the 15-minute pause', async () => {
      const s = await scene();
      const fetch = clFetch();
      const ctx = ctxFor(CL_ENV, fetch);
      await ask(s, ctx);
      await check.runQueued(ctx);
      const scan = (await full(s.mine._id)).job.externalRef;
      const body = { status: 1, error: { type: 'authentication_error', id: 'user_disabled', code: 4 }, developerPayload: copyleaks.payloadFor(scan, CL_ENV) };
      await check.onCopyleaksStatus('error', scan, headers, body, ctx);
      expect((await full(s.mine._id)).external).toMatchObject({ state: 'failed', reason: 'service_unavailable' });
      const other = await secondEssay(s, 'aw');
      await askFor(s, other, ctx);
      await check.runQueued(ctx);
      expect((await full(other._id)).external).toMatchObject({ state: 'skipped', reason: 'service_unavailable' });
    });
    test('other refusals (error 46, a bad request) keep their own code and pause nothing', async () => {
      const s = await scene();
      const fetch = F.fakeFetch([LOGIN, { match: url => url.includes('/scans/submit/file/'), reply: { status: 400, body: { error: { id: 'no_repos_or_db_to_index', code: 46 } } } }]);
      const ctx = ctxFor(CL_ENV, fetch);
      await ask(s, ctx);
      await check.runQueued(ctx);
      expect((await full(s.mine._id)).external).toMatchObject({ state: 'failed', reason: 'no_repos_or_db_to_index' });
      const other = await secondEssay(s, 'nb');
      await askFor(s, other, ctx);
      await check.runQueued(ctx);
      expect(submitsOf(fetch)).toBe(2);
    });
    test('a shorter pause never shortens a longer one (out of credits until midnight stays after a 15-minute sign-in pause)', async () => {
      const usage = require('../src/services/similarity/usage');
      const at = new Date('2026-11-27T10:00:00Z');
      await usage.pauseProvider('copyleaks', 'out_of_credits', new Date('2026-11-28T00:00:00Z'));
      await usage.pauseProvider('copyleaks', 'service_unavailable', new Date(at.getTime() + 15 * 60e3));
      expect(await usage.providerPause('copyleaks', new Date(at.getTime() + 60 * 60e3))).toBe('out_of_credits');
      await usage.pauseProvider('copyleaks', 'service_unavailable', new Date('2026-11-28T00:15:00Z'));   // a later end replaces it
      expect(await usage.providerPause('copyleaks', new Date('2026-11-28T00:10:00Z'))).toBe('service_unavailable');
      expect(await usage.providerPause('copyscape', at)).toBeNull();                                      // per provider
      expect(await SimilarityUsage.countDocuments({ scope: 'pause:copyleaks' })).toBe(1);
    });
    test('the teacher sees out_of_credits and service_unavailable as they are; other provider codes stay generic', () => {
      const { genericReason } = require('../src/services/similarity/views');
      expect(genericReason('out_of_credits')).toBe('out_of_credits');
      expect(genericReason('service_unavailable')).toBe('service_unavailable');
      expect(genericReason('no_repos_or_db_to_index')).toBe('service_error');
    });
    test('Copyscape is unchanged: its sign-in error keeps reason "auth" and pauses nothing', async () => {
      const s = await scene();
      const fetch = F.fakeFetch([{ match: () => true, reply: { body: { error: 'Username or API key not valid' } } }]);
      const ctx = ctxFor(CS_ENV, fetch);
      await ask(s, ctx);
      await check.runQueued(ctx);
      expect((await full(s.mine._id)).external).toMatchObject({ state: 'failed', reason: 'auth' });
      const other = await secondEssay(s, 'cs');
      await askFor(s, other, ctx);
      await check.runQueued(ctx);
      expect(fetch.calls).toHaveLength(2);
    });
  });
  describe('Copyleaks credits: a per-check maximum and a monthly stop, counted in the database', () => {
    const LOGIN = { match: url => url.endsWith('/v3/account/login/api'), reply: { body: { access_token: 't', '.expires': new Date(Date.now() + 48 * 3600e3).toISOString() } } };
    const submitsOf = fetch => fetch.calls.filter(c => c.url.includes('/scans/submit/file/')).length;
    const counter = async (month = '2026-11') => (await SimilarityUsage.findOne({ scope: 'credits:copyleaks', day: month }).lean())?.credits ?? null;
    async function anotherEssay(s, label, n = 40) {
      const st = await student(s.a.klass, label);
      return essay({ ...s.a, studentUser: st.user, text: words(label, n), extra: { similarityNotice: { version: NOTICE_VERSION, acceptedAt: clock } } });
    }
    const askFor = (s, sub, ctx) => check.requestCheck({ userId: s.teacherId, submissionId: sub._id, requestId: `r-${sub._id}-${clock.getTime()}` }, ctx);
    test('an essay above the per-check maximum: the internet check is skipped (too_long_for_internet); nothing sent, reserved or spent', async () => {
      const s = await scene();
      const fetch = clFetch();
      const ctx = ctxFor({ ...CL_ENV, SIMILARITY_COPYLEAKS_MAX_CREDITS_PER_CHECK: '1' }, fetch);
      const long = await anotherEssay(s, 'lg', 260);                       // 260 words = 2 credits
      await askFor(s, long, ctx);
      await check.runQueued(ctx);
      expect((await full(long._id)).external).toEqual({ state: 'skipped', reason: 'too_long_for_internet' });
      expect(fetch.calls).toHaveLength(0);
      expect(await counter()).toBeNull();
      expect(await SimilarityUsage.countDocuments({ scope: 'global' })).toBe(0);
      await ask(s, ctx);                                                    // 80 words = 1 credit: sent
      await check.runQueued(ctx);
      expect(submitsOf(fetch)).toBe(1);
    });
    test('the monthly stop: reserved per check in the database; at the stop the internet check is skipped; the next UTC month starts again', async () => {
      const s = await scene();
      const fetch = clFetch();
      const ctx = ctxFor({ ...CL_ENV, SIMILARITY_COPYLEAKS_MONTHLY_CREDITS: '2' }, fetch);
      const subs = [s.mine, await anotherEssay(s, 'm1'), await anotherEssay(s, 'm2')];
      for (const sub of subs) { await askFor(s, sub, ctx); await check.runQueued(ctx); }
      expect(submitsOf(fetch)).toBe(2);
      expect((await full(subs[2]._id)).external).toEqual({ state: 'skipped', reason: 'monthly_credits_reached' });
      expect(await counter()).toBe(2);
      // the counter is a document in similarityusages (not memory): it survives a restart
      const raw = await mongoose.connection.db.collection('similarityusages').findOne({ scope: 'credits:copyleaks', day: '2026-11' });
      expect(raw.credits).toBe(2);
      clock = new Date('2026-12-01T00:00:10Z');
      await askFor(s, subs[2], ctx);
      await check.runQueued(ctx);
      expect(submitsOf(fetch)).toBe(3);
      expect(await counter('2026-12')).toBe(1);
      expect(await counter('2026-11')).toBe(2);
    });
    test('settled against the real scannedDocument.credits when the scan completes', async () => {
      const s = await scene();
      const ctx = ctxFor(CL_ENV, clFetch());
      await ask(s, ctx);
      await check.runQueued(ctx);
      expect(await counter()).toBe(1);
      const scan = (await full(s.mine._id)).job.externalRef;
      const completed = { ...F.copyleaksCompleted(scan), developerPayload: copyleaks.payloadFor(scan, CL_ENV) };
      completed.scannedDocument = { ...completed.scannedDocument, credits: 3 };
      completed.results = { ...completed.results, internet: [], database: [], repositories: [] };
      await check.onCopyleaksStatus('completed', scan, headers, completed, ctx);
      expect(await counter()).toBe(3);
      expect((await full(s.mine._id)).job).toMatchObject({ creditUnits: 3, creditMonth: '2026-11' });
    });
    test('settled down too (fewer credits than estimated, e.g. 0 in the sandbox)', async () => {
      const s = await scene();
      const env = { ...CL_ENV, COPYLEAKS_SANDBOX: 'true', NODE_ENV: 'test' };   // changed on purpose: the sandbox needs NODE_ENV test
      const ctx = ctxFor(env, clFetch());
      await ask(s, ctx);
      await check.runQueued(ctx);
      const scan = (await full(s.mine._id)).job.externalRef;
      const completed = { ...F.copyleaksCompleted(scan), developerPayload: copyleaks.payloadFor(scan, CL_ENV) };
      completed.scannedDocument = { ...completed.scannedDocument, credits: 0 };
      completed.results = { ...completed.results, internet: [], database: [], repositories: [] };
      await check.onCopyleaksStatus('completed', scan, headers, completed, ctx);
      expect(await counter()).toBe(0);
    });
    test('given back when nothing was charged (an error event; a submit refused outright); kept when it may have been charged', async () => {
      const s = await scene();
      const ctx = ctxFor(CL_ENV, clFetch());
      await ask(s, ctx);
      await check.runQueued(ctx);
      const scan = (await full(s.mine._id)).job.externalRef;
      await check.onCopyleaksStatus('error', scan, headers, { ...F.copyleaksError('internal_server_error', 16), developerPayload: copyleaks.payloadFor(scan, CL_ENV) }, ctx);
      expect(await counter()).toBe(0);
      const refused = F.fakeFetch([LOGIN, { match: url => url.includes('/scans/submit/file/'), reply: { status: 400, body: { error: { id: 'missing_parameter', code: 1 } } } }]);
      const other = await anotherEssay(s, 'rf');
      await askFor(s, other, ctxFor(CL_ENV, refused));
      await check.runQueued(ctxFor(CL_ENV, refused));
      expect(await counter()).toBe(0);
      const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
      const timeouts = F.fakeFetch([LOGIN, { match: url => url.includes('/scans/submit/file/'), reply: abort },
        { match: url => url.endsWith('/v3.1/scans/delete'), reply: { status: 202, body: {} } }]);
      const third = await anotherEssay(s, 'to');
      await askFor(s, third, ctxFor(CL_ENV, timeouts));
      for (let i = 0; i < 3; i++) { await check.runQueued(ctxFor(CL_ENV, timeouts)); clock = new Date(clock.getTime() + 60 * 60e3); }
      expect((await full(third._id)).external).toMatchObject({ state: 'failed', reason: 'timeout' });
      expect(await counter()).toBe(1);                                      // may have been charged: kept
    });
    test('reserved once per check, not again on its automatic retries', async () => {
      const s = await scene();
      const fetch = F.fakeFetch([LOGIN, { match: url => url.includes('/scans/submit/file/'), reply: (url, o, n) => (fetch.calls.filter(c => c.url.includes('/submit/')).length === 1
        ? { status: 503, body: {} } : { status: 201, body: '' }) }]);
      const ctx = ctxFor(CL_ENV, fetch);
      await ask(s, ctx);
      await check.runQueued(ctx);
      clock = new Date(clock.getTime() + 60 * 60e3);
      await check.runQueued(ctx);
      expect((await full(s.mine._id)).status).toBe('submitted');
      expect(await counter()).toBe(1);
    });
    test('the daily spend stop after the credits were reserved: the credits are given back', async () => {
      const s = await scene();
      const fetch = clFetch();
      const ctx = ctxFor({ ...CL_ENV, SIMILARITY_DAILY_SPEND_USD: '0.01' }, fetch);
      await ask(s, ctx);
      await check.runQueued(ctx);
      expect((await full(s.mine._id)).external).toEqual({ state: 'skipped', reason: 'daily_spend_reached' });
      expect(fetch.calls).toHaveLength(0);
      expect(await counter() ?? 0).toBe(0);
    });
    test('concurrent reservations never pass the stop', async () => {
      const usage = require('../src/services/similarity/usage');
      const at = new Date('2026-11-27T10:00:00Z');
      const out = await Promise.all(Array.from({ length: 6 }, () => usage.reserveCredits('copyleaks', 1, 3, at)));
      expect(out.filter(Boolean)).toHaveLength(3);
      expect(await counter()).toBe(3);
      expect(await usage.reserveCredits('copyleaks', 5, 3, at)).toBe(false);   // more than the whole stop
    });
    test('Copyscape has no credit counter', async () => {
      const s = await scene();
      const ctx = ctxFor(CS_ENV, F.fakeFetch([{ match: () => true, reply: { body: F.copyscapeSearch(words('a', 12)) } }]));
      await ask(s, ctx);
      await check.runQueued(ctx);
      expect(await SimilarityUsage.countDocuments({ scope: /^credits:/ })).toBe(0);
    });
    test('the teacher sees too_long_for_internet and monthly_credits_reached as they are', () => {
      const { genericReason } = require('../src/services/similarity/views');
      expect(genericReason('too_long_for_internet')).toBe('too_long_for_internet');
      expect(genericReason('monthly_credits_reached')).toBe('monthly_credits_reached');
    });
  });
  test.each([
    ['without text.value', text => { const body = F.copyleaksCrawled(text); delete body.text.value; return body; }],
    ['with an empty text.value', () => F.copyleaksCrawled('')]
  ])('every result uploaded but the crawled version %s: partial_results, the audit says the crawled text was empty, no source compared', async (_, crawledOf) => {
    const s = await scene();
    const ctx = ctxFor(CL_ENV, clFetch());
    await ask(s, ctx);
    await check.runQueued(ctx);
    const scan = (await full(s.mine._id)).job.externalRef;
    const text = (await internal.loadEssay(s.mine._id)).text;
    await check.onCopyleaksStatus('completed', scan, headers, { ...F.copyleaksCompleted(scan), developerPayload: copyleaks.payloadFor(scan, CL_ENV) }, ctx);
    const start = text.indexOf('qa0');
    await check.onCopyleaksExport('results', scan, 'r-web-1', headers, F.copyleaksResult({ starts: [start], lengths: [text.indexOf('qa11') + 4 - start] }), ctx);
    for (const id of ['r-repo-1', 'r-db-1']) await check.onCopyleaksExport('results', scan, id, headers, F.copyleaksResult({ starts: [], lengths: [] }), ctx);
    expect(await check.onCopyleaksExport('crawled', scan, null, headers, crawledOf(text), ctx)).toBe(200);
    await check.onCopyleaksExport('completed', scan, null, headers, F.copyleaksExportCompleted(true), ctx);
    const doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'completed', external: { state: 'completed', reason: 'partial_results' } });
    expect(doc.providerAudit).toMatchObject({ partial: true, crawled: 'empty' });
    expect(doc.sources.filter(x => x.kind !== 'internal').map(x => [x.compared, x.spans.length, x.approxWords])).toEqual([[false, 0, 12], [false, 0, 10], [false, 0, 8]]);
    expect(doc.providerPending).toBeUndefined();
  });
  test('Copyleaks marks 6 words, skips 1, marks 7: both runs stored (with their group), 13 words counted, and a teacher minimum of 10 keeps them', async () => {
    const s = await scene();
    const ctx = ctxFor(CL_ENV, clFetch());
    await ask(s, ctx);
    await check.runQueued(ctx);
    const scan = (await full(s.mine._id)).job.externalRef;
    const loaded = await internal.loadEssay(s.mine._id);
    const tk = loaded.tokens;
    await check.onCopyleaksStatus('completed', scan, headers, { ...F.copyleaksCompleted(scan), developerPayload: copyleaks.payloadFor(scan, CL_ENV) }, ctx);
    await check.onCopyleaksExport('results', scan, 'r-web-1', headers,
      F.copyleaksResult({ starts: [tk[0].start, tk[7].start], lengths: [tk[5].end - tk[0].start, tk[13].end - tk[7].start] }), ctx);
    for (const id of ['r-repo-1', 'r-db-1']) await check.onCopyleaksExport('results', scan, id, headers, F.copyleaksResult({ starts: [], lengths: [] }), ctx);
    await check.onCopyleaksExport('crawled', scan, null, headers, F.copyleaksCrawled(loaded.text), ctx);
    await check.onCopyleaksExport('completed', scan, null, headers, F.copyleaksExportCompleted(true), ctx);
    const doc = await full(s.mine._id);
    const web = doc.sources.find(x => x.url === 'https://example.test/web-1');
    expect(web.spans.map(sp => [sp.wordStart, sp.wordEnd, sp.groupWords])).toEqual([[0, 6, 13], [7, 14, 13]]);
    const views = require('../src/services/similarity/views');
    const { settings } = require('../src/services/similarity/policy').readSettings(CL_ENV);
    const ownOf = report => views.liveFigures(report, loaded, settings).computed.sources.find(r => r.sourceId === web.sourceId).ownWords;
    expect(ownOf(doc)).toBe(13);
    expect(ownOf({ ...doc, viewMinMatchWords: 10 })).toBe(13);
    expect(ownOf({ ...doc, viewMinMatchWords: 14 })).toBe(0);
  });
  describe('an unchanged essay checked again: its own stored internet result is reused, never another submission\'s', () => {
    const submitsOf = fetch => fetch.calls.filter(c => c.url.includes('/scans/submit/file/')).length;
    const askFor = (s, sub, ctx, userId = s.teacherId) => check.requestCheck({ userId, submissionId: sub._id, requestId: `r-${sub._id}-${Math.random()}` }, ctx);
    const changeText = (id, text) => Submission.updateOne({ _id: id }, { $set: { 'ocrPages.0.text': text, 'ocrPages.0.words': text.split(' ').map((w, i) => ({ id: `w${i}`, text: w, page: 1 })) } });
    const webOf = doc => doc.sources.filter(x => x.kind !== 'internal');
    /** Runs a queued Copyleaks check of sub to completion through its webhooks: one web source on its first 12 words. */
    async function completeScan(sub, ctx, { partial = false, skipRun = false } = {}) {
      if (!skipRun) await check.runQueued(ctx);
      const scan = (await full(sub._id)).job.externalRef;
      const text = (await internal.loadEssay(sub._id)).text;
      const first = text.split(' ').slice(0, 12).join(' ');
      await check.onCopyleaksStatus('completed', scan, headers, { ...F.copyleaksCompleted(scan), developerPayload: copyleaks.payloadFor(scan, CL_ENV) }, ctx);
      await check.onCopyleaksExport('results', scan, 'r-web-1', headers, F.copyleaksResult({ starts: [0], lengths: [first.length] }), ctx);
      if (!partial) for (const id of ['r-repo-1', 'r-db-1']) await check.onCopyleaksExport('results', scan, id, headers, F.copyleaksResult({ starts: [], lengths: [] }), ctx);
      await check.onCopyleaksExport('crawled', scan, null, headers, F.copyleaksCrawled(text), ctx);
      await check.onCopyleaksExport('completed', scan, null, headers, F.copyleaksExportCompleted(true), ctx);
      return full(sub._id);
    }
    test('same submission, same text: no new scan, no credit, the stored internet sources (and exclusions) kept; reason reused_unchanged_text', async () => {
      const s = await scene();
      const fetch = clFetch();
      const ctx = ctxFor(CL_ENV, fetch);
      await ask(s, ctx);
      const first = await completeScan(s.mine, ctx);
      expect(first.external).toEqual({ state: 'completed' });
      expect(webOf(first).map(x => [x.url, x.spans.map(sp => [sp.wordStart, sp.wordEnd])])).toEqual([['https://example.test/web-1', [[0, 12]]], [undefined, []], [undefined, []]]);
      await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { 'sources.0.excluded': true } });
      const credits = (await SimilarityUsage.findOne({ scope: 'credits:copyleaks' }).lean()).credits;
      await ask(s, ctx);
      await check.runQueued(ctx);
      const again = await full(s.mine._id);
      expect(submitsOf(fetch)).toBe(1);
      expect(again).toMatchObject({ status: 'completed', external: { state: 'completed', reason: 'reused_unchanged_text' } });
      expect(webOf(again).map(x => [x.url, x.excluded, x.spans.map(sp => [sp.wordStart, sp.wordEnd])])).toEqual(webOf(first).map((x, i) => [x.url, i === 0, x.spans.map(sp => [sp.wordStart, sp.wordEnd])]));
      expect(again.providerAudit).toMatchObject({ provider: 'copyleaks', externalRef: first.providerAudit.externalRef });
      expect((await SimilarityUsage.findOne({ scope: 'credits:copyleaks' }).lean()).credits).toBe(credits);
      expect(again.checks).toHaveLength(2);
    });
    test('two different submissions with identical text (another student, the same assignment): never shared; the second gets its own scan', async () => {
      const s = await scene();
      const fetch = clFetch();
      const ctx = ctxFor(CL_ENV, fetch);
      const text = (await internal.loadEssay(s.mine._id)).text;
      await ask(s, ctx);
      await completeScan(s.mine, ctx);
      const st = await student(s.a.klass, 'twin');
      const twin = await essay({ ...s.a, studentUser: st.user, text, extra: { similarityNotice: { version: NOTICE_VERSION, acceptedAt: clock } } });
      expect((await internal.loadEssay(twin._id)).text).toBe(text);
      await askFor(s, twin, ctx);
      await check.runQueued(ctx);
      const doc = await full(twin._id);
      expect(submitsOf(fetch)).toBe(2);
      expect(doc).toMatchObject({ status: 'submitted', external: { state: 'submitted' } });
      expect(webOf(doc)).toEqual([]);
      expect(doc.job.reuseExternal).not.toBe(true);
      expect(doc.job.externalRef).not.toBe((await full(s.mine._id)).job.externalRef);
    });
    test('identical text in another teacher\'s class: never shared either', async () => {
      const s = await scene();
      const fetch = clFetch();
      const ctx = ctxFor(CL_ENV, fetch);
      const text = (await internal.loadEssay(s.mine._id)).text;
      await ask(s, ctx);
      await completeScan(s.mine, ctx);
      const st = await student(s.b.klass, 'twin2');
      const twin = await essay({ ...s.b, studentUser: st.user, text, extra: { similarityNotice: { version: NOTICE_VERSION, acceptedAt: clock } } });
      await askFor(s, twin, ctx, s.b.teacher.user._id);
      await check.runQueued(ctx);
      const doc = await full(twin._id);
      expect(submitsOf(fetch)).toBe(2);
      expect(doc.external.state).toBe('submitted');
      expect(webOf(doc)).toEqual([]);
    });
    test('the text changed since the last internet check: a new scan', async () => {
      const s = await scene();
      const fetch = clFetch();
      const ctx = ctxFor(CL_ENV, fetch);
      await ask(s, ctx);
      await completeScan(s.mine, ctx);
      await changeText(s.mine._id, words('changed', 70));
      await ask(s, ctx);
      expect((await full(s.mine._id)).job.reuseExternal).toBe(false);
      await check.runQueued(ctx);
      expect(submitsOf(fetch)).toBe(2);
      expect((await full(s.mine._id)).external.state).toBe('submitted');
    });
    test('the last internet check was partial, failed, or by another provider: a new scan', async () => {
      const s = await scene();
      const fetch = clFetch();
      const ctx = ctxFor(CL_ENV, fetch);
      await ask(s, ctx);
      expect((await completeScan(s.mine, ctx, { partial: true })).external.reason).toBe('partial_results');
      await ask(s, ctx);
      await check.runQueued(ctx);
      expect(submitsOf(fetch)).toBe(2);
      const scan = (await full(s.mine._id)).job.externalRef;
      await check.onCopyleaksStatus('error', scan, headers, { ...F.copyleaksError('internal_server_error', 16), developerPayload: copyleaks.payloadFor(scan, CL_ENV) }, ctx);
      expect((await full(s.mine._id)).external.state).toBe('failed');
      await ask(s, ctx);
      await check.runQueued(ctx);
      expect(submitsOf(fetch)).toBe(3);
    });
    test('a result from another provider (e.g. Copyscape before the switch) is never reused', async () => {
      const s = await scene();
      const cs = ctxFor(CS_ENV, F.fakeFetch([{ match: () => true, reply: { body: F.copyscapeSearch(words('a', 12)) } }]));
      await ask(s, cs);
      await check.runQueued(cs);
      expect((await full(s.mine._id)).external).toEqual({ state: 'completed' });
      const fetch = clFetch();
      const ctx = ctxFor(CL_ENV, fetch);
      await ask(s, ctx);
      await check.runQueued(ctx);
      expect(submitsOf(fetch)).toBe(1);
      expect((await full(s.mine._id)).external.state).toBe('submitted');
    });
    test('a result from the provider test mode (sandbox mock data) is never reused', async () => {
      const s = await scene();
      const sandbox = { ...CL_ENV, COPYLEAKS_SANDBOX: 'true', NODE_ENV: 'test' };   // changed on purpose: the sandbox needs NODE_ENV test
      const ctx = ctxFor(sandbox, clFetch());
      await ask(s, ctx);
      expect((await completeScan(s.mine, ctx)).providerAudit.testMode).toBe(true);
      const fetch = clFetch();
      await ask(s, ctxFor(sandbox, fetch));
      await check.runQueued(ctxFor(sandbox, fetch));
      expect(submitsOf(fetch)).toBe(1);
    });
    test('the essay changed between the request and the run: no reuse', async () => {
      const s = await scene();
      const fetch = clFetch();
      const ctx = ctxFor(CL_ENV, fetch);
      await ask(s, ctx);
      await completeScan(s.mine, ctx);
      await ask(s, ctx);
      await changeText(s.mine._id, words('late', 70));
      await check.runQueued(ctx);
      expect(submitsOf(fetch)).toBe(2);
    });
    describe('a result stored before the current internet-result version', () => {
      const report = id => ({ submissionId: id });
      const makeStale = (id, version) => SimilarityReport.updateOne(report(id), version === undefined
        ? { $unset: { 'providerAudit.resultVersion': 1 } } : { $set: { 'providerAudit.resultVersion': version } });
      const credits = async () => (await SimilarityUsage.findOne({ scope: 'credits:copyleaks' }).lean()).credits;
      const notComparedWeb = { sourceId: 'w9', kind: 'web', label: 'Web', compared: false, spans: [] };
      test('every completed internet check stores the current version (2), on the asynchronous and the synchronous path', async () => {
        const s = await scene();
        const ctx = ctxFor(CL_ENV, clFetch());
        await ask(s, ctx);
        expect((await completeScan(s.mine, ctx)).providerAudit.resultVersion).toBe(2);
        expect(check.EXTERNAL_RESULT_VERSION).toBe(2);
        const t = await scene();
        const cs = ctxFor(CS_ENV, F.fakeFetch([{ match: () => true, reply: { body: F.copyscapeSearch(words('a', 12)) } }]));
        await ask(t, cs);
        await check.runQueued(cs);
        expect((await full(t.mine._id)).providerAudit.resultVersion).toBe(2);
      });
      test('current version, with sources found but not compared: reused as today (no scan, no credit, reused_unchanged_text)', async () => {
        const s = await scene();
        const fetch = clFetch();
        const ctx = ctxFor(CL_ENV, fetch);
        await ask(s, ctx);
        const first = await completeScan(s.mine, ctx);
        expect(webOf(first).filter(x => x.compared === false)).toHaveLength(2);
        const before = await credits();
        await ask(s, ctx);
        expect((await full(s.mine._id)).job.reuseExternal).toBe(true);
        await check.runQueued(ctx);
        expect(submitsOf(fetch)).toBe(1);
        expect((await full(s.mine._id)).external).toEqual({ state: 'completed', reason: 'reused_unchanged_text' });
        expect(await credits()).toBe(before);
      });
      test.each([['missing', undefined], ['older', 1]])('version %s, with a source found but not compared: a fresh scan (a credit is reserved)', async (_name, version) => {
        const s = await scene();
        const fetch = clFetch();
        const ctx = ctxFor(CL_ENV, fetch);
        await ask(s, ctx);
        await completeScan(s.mine, ctx);
        await makeStale(s.mine._id, version);
        const before = await credits();
        await ask(s, ctx);
        expect((await full(s.mine._id)).job.reuseExternal).toBe(false);
        await check.runQueued(ctx);
        expect(submitsOf(fetch)).toBe(2);
        const doc = await full(s.mine._id);
        expect(doc).toMatchObject({ status: 'submitted', external: { state: 'submitted' } });
        expect(await credits()).toBe(before + 1);
        expect((await completeScan(s.mine, ctx, { skipRun: true })).providerAudit.resultVersion).toBe(2);
        await ask(s, ctx);
        await check.runQueued(ctx);
        expect(submitsOf(fetch)).toBe(2);                                         // the fresh result is current: reused from now on
        expect((await full(s.mine._id)).external).toEqual({ state: 'completed', reason: 'reused_unchanged_text' });
      });
      test('a source found but not compared counts even when the teacher excluded it', async () => {
        const s = await scene();
        const ctx = ctxFor(CL_ENV, clFetch());
        await ask(s, ctx);
        await completeScan(s.mine, ctx);
        await SimilarityReport.updateOne(report(s.mine._id), { $pull: { sources: { compared: false } } });
        await SimilarityReport.updateOne(report(s.mine._id), { $push: { sources: { ...notComparedWeb, kind: 'repository', excluded: true } } });
        await makeStale(s.mine._id);
        await ask(s, ctx);
        expect((await full(s.mine._id)).job.reuseExternal).toBe(false);
      });
      test.each([['every source compared', { $pull: { sources: { compared: false } } }], ['no internet source', { $pull: { sources: { kind: { $ne: 'internal' } } } }]])(
        'version missing, %s: reused as today', async (_name, change) => {
          const s = await scene();
          const fetch = clFetch();
          const ctx = ctxFor(CL_ENV, fetch);
          await ask(s, ctx);
          await completeScan(s.mine, ctx);
          await SimilarityReport.updateOne(report(s.mine._id), change);
          await makeStale(s.mine._id);
          const before = await credits();
          await ask(s, ctx);
          expect((await full(s.mine._id)).job.reuseExternal).toBe(true);
          await check.runQueued(ctx);
          expect(submitsOf(fetch)).toBe(1);
          expect((await full(s.mine._id)).external).toEqual({ state: 'completed', reason: 'reused_unchanged_text' });
          expect(await credits()).toBe(before);
        });
      test('a Copyscape result with a source found but not compared and no version: reused as today', async () => {
        const s = await scene();
        const fetch = F.fakeFetch([{ match: () => true, reply: { body: F.copyscapeSearch(words('a', 12)) } }]);
        const cs = ctxFor(CS_ENV, fetch);
        await ask(s, cs);
        await check.runQueued(cs);
        await SimilarityReport.updateOne(report(s.mine._id), { $push: { sources: notComparedWeb } });
        await makeStale(s.mine._id);
        await ask(s, cs);
        expect((await full(s.mine._id)).job.reuseExternal).toBe(true);
        await check.runQueued(cs);
        expect(fetch.calls).toHaveLength(1);
        expect((await full(s.mine._id)).external).toEqual({ state: 'completed', reason: 'reused_unchanged_text' });
      });
      test('another submission with identical text never receives a stored result, stale or not', async () => {
        const s = await scene();
        const fetch = clFetch();
        const ctx = ctxFor(CL_ENV, fetch);
        const text = (await internal.loadEssay(s.mine._id)).text;
        await ask(s, ctx);
        await completeScan(s.mine, ctx);
        await SimilarityReport.updateOne(report(s.mine._id), { $pull: { sources: { compared: false } } });
        await makeStale(s.mine._id);
        const st = await student(s.a.klass, 'twin3');
        const twin = await essay({ ...s.a, studentUser: st.user, text, extra: { similarityNotice: { version: NOTICE_VERSION, acceptedAt: clock } } });
        await askFor(s, twin, ctx);
        await check.runQueued(ctx);
        const doc = await full(twin._id);
        expect(submitsOf(fetch)).toBe(2);
        expect(doc.job.reuseExternal).not.toBe(true);
        expect(webOf(doc)).toEqual([]);
      });
      test('the fresh scan still respects the monthly credit stop, the daily spend stop and the per-check maximum', async () => {
        const s = await scene();
        const fetch = clFetch();
        await ask(s, ctxFor(CL_ENV, fetch));
        await completeScan(s.mine, ctxFor(CL_ENV, fetch));
        for (const [over, reason] of [[{ SIMILARITY_COPYLEAKS_MONTHLY_CREDITS: '1' }, 'monthly_credits_reached'], [{ SIMILARITY_DAILY_SPEND_USD: '0.01' }, 'daily_spend_reached']]) {
          await makeStale(s.mine._id);
          const ctx = ctxFor({ ...CL_ENV, ...over }, fetch);
          await ask(s, ctx);
          expect((await full(s.mine._id)).job.reuseExternal).toBe(false);
          await check.runQueued(ctx);
          const doc = await full(s.mine._id);
          expect(doc.external).toEqual({ state: 'skipped', reason });
          await SimilarityReport.updateOne(report(s.mine._id), { $set: { sources: doc.sources.concat([notComparedWeb]), external: { state: 'completed' } } });
        }
        expect(submitsOf(fetch)).toBe(1);
        const st = await student(s.a.klass, 'long');
        const long = await essay({ ...s.a, studentUser: st.user, text: words('lg', 260), extra: { similarityNotice: { version: NOTICE_VERSION, acceptedAt: clock } } });
        await askFor(s, long, ctxFor(CL_ENV, fetch));
        await completeScan(long, ctxFor(CL_ENV, fetch));
        expect(submitsOf(fetch)).toBe(2);
        await makeStale(long._id);
        const capped = ctxFor({ ...CL_ENV, SIMILARITY_COPYLEAKS_MAX_CREDITS_PER_CHECK: '1' }, fetch);
        await askFor(s, long, capped);
        expect((await full(long._id)).job.reuseExternal).toBe(false);
        await check.runQueued(capped);
        expect((await full(long._id)).external).toEqual({ state: 'skipped', reason: 'too_long_for_internet' });
        expect(submitsOf(fetch)).toBe(2);
      });
    });
    test('the teacher sees reused_unchanged_text as it is', () => {
      expect(require('../src/services/similarity/views').genericReason('reused_unchanged_text')).toBe('reused_unchanged_text');
    });
  });
  test('the audit says when a check ran on the provider test mode (Copyleaks sandbox, allowed only in development or test)', async () => {
    const s = await scene();
    const fetch = clFetch();
    const ctx = ctxFor({ ...CL_ENV, COPYLEAKS_SANDBOX: 'true', NODE_ENV: 'test' }, fetch);   // changed on purpose: the sandbox needs NODE_ENV test
    await ask(s, ctx);
    await check.runQueued(ctx);
    const doc = await full(s.mine._id);
    expect(doc.status).toBe('submitted');
    expect(JSON.parse(fetch.calls.find(c => c.url.includes('/scans/submit/file/')).body).properties.sandbox).toBe(true);
    expect(doc.providerAudit).toMatchObject({ provider: 'copyleaks', testMode: true });
    // completed (mock results, none found): the finished audit still says test mode
    const scan = doc.job.externalRef;
    const empty = { ...F.copyleaksCompleted(scan), developerPayload: copyleaks.payloadFor(scan, CL_ENV) };
    empty.results = { ...empty.results, internet: [], database: [], repositories: [] };
    expect(await check.onCopyleaksStatus('completed', scan, headers, empty, ctx)).toBe(200);
    const done = await full(s.mine._id);
    expect(done).toMatchObject({ status: 'completed', external: { state: 'completed' } });
    expect(done.providerAudit).toMatchObject({ provider: 'copyleaks', testMode: true });
  });
  test('error 46 on submit (the explicit "do not index" refused): external failed with that reason, sent once, the spend given back', async () => {
    const s = await scene();
    const fetch = F.fakeFetch([
      { match: url => url.endsWith('/v3/account/login/api'), reply: { body: { access_token: 't', '.expires': new Date(Date.now() + 48 * 3600e3).toISOString() } } },
      { match: url => url.includes('/scans/submit/file/'), reply: { status: 400, body: { error: { type: 'invalid_request_error', id: 'no_repos_or_db_to_index', code: 46 } } } }]);
    const ctx = ctxFor(CL_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    const doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'completed', external: { state: 'failed', reason: 'no_repos_or_db_to_index' } });
    expect(doc.providerAudit).toMatchObject({ provider: 'copyleaks', errorId: 'no_repos_or_db_to_index', testMode: false });
    expect(fetch.calls.filter(c => c.url.includes('/scans/submit/file/'))).toHaveLength(1);
    expect((await SimilarityUsage.findOne({ scope: 'global' }).lean()).spendUsd).toBe(0);
  });
  test('the sweeper: past the deadline it asks for the webhook again once, then marks the check expired (internal result kept)', async () => {
    const s = await scene();
    const fetch = clFetch();
    const ctx = ctxFor(CL_ENV, fetch);
    await ask(s, ctx);
    await check.runQueued(ctx);
    await check.sweep(ctx);
    expect(fetch.calls.filter(c => c.url.endsWith('/webhooks/resend'))).toHaveLength(0);
    clock = new Date(clock.getTime() + 61 * 60e3);
    await check.sweep(ctx);
    expect(fetch.calls.filter(c => c.url.endsWith('/webhooks/resend'))).toHaveLength(1);
    expect((await full(s.mine._id)).status).toBe('submitted');
    expect(fetch.calls.filter(c => c.url.endsWith('/v3.1/scans/delete'))).toHaveLength(0);
    clock = new Date(clock.getTime() + 61 * 60e3);
    await check.sweep(ctx);
    const doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'expired', external: { state: 'expired' } });
    expect(doc.inQueue).toBeUndefined();
    expect(doc.sources.map(x => x.kind)).toEqual(['internal']);
    // expired: the scan is deleted at Copyleaks too
    expect(fetch.calls.filter(c => c.url.endsWith('/v3.1/scans/delete')).map(c => JSON.parse(c.body))).toEqual([{ scans: [{ id: doc.job.externalRef }], purge: true }]);
  });
  test('an asynchronous provider without webhooks is completed by polling (the async stub)', async () => {
    const s = await scene();
    const ctx = ctxFor({ ...BASE_ENV, SIMILARITY_PROVIDER: 'stub', SIMILARITY_STUB_MODE: 'async', NODE_ENV: 'test' });   // changed on purpose: a test mode needs NODE_ENV development or test
    await ask(s, ctx);
    await check.runQueued(ctx);
    expect((await full(s.mine._id)).status).toBe('submitted');
    await check.sweep(ctx);
    const doc = await full(s.mine._id);
    expect(doc.status).toBe('completed');
    expect(doc.sources.map(x => x.kind)).toEqual(['web', 'internal']);
  });
});

describe('test modes outside development and test', () => {
  const PROD = { NODE_ENV: 'production' };
  test('a check never runs on a test mode: not configured, nothing sent, nothing spent, the Rubrilo comparison stays', async () => {
    for (const [label, env] of [['copyscape', { ...CS_ENV, COPYSCAPE_TEST_MODE: 'true' }], ['copyleaks', { ...CL_ENV, COPYLEAKS_SANDBOX: 'true' }],
      ['stub', { ...BASE_ENV, SIMILARITY_PROVIDER: 'stub' }]]) {
      for (const node of [PROD, {}]) {
        await clearDatabase();
        const s = await scene();
        const fetch = F.fakeFetch([]);
        const ctx = ctxFor({ ...env, ...node }, fetch);
        expect(await ask(s, ctx)).toMatchObject({ ok: true });
        await check.runQueued(ctx);
        const doc = await full(s.mine._id);
        expect({ label, node, status: doc.status, external: doc.external.state }).toEqual({ label, node, status: 'completed', external: 'not_configured' });
        expect(doc.sources.map(x => x.kind)).toEqual(['internal']);
        expect(doc.providerAudit).toBeUndefined();
        expect(fetch.calls).toHaveLength(0);
        expect(await SimilarityUsage.countDocuments({ scope: 'global' })).toBe(0);
      }
    }
  });
  test('a stub check left waiting by a development run is never completed: no made-up source, and it expires at its deadline', async () => {
    const s = await scene();
    const dev = { ...BASE_ENV, SIMILARITY_PROVIDER: 'stub', SIMILARITY_STUB_MODE: 'async', NODE_ENV: 'development' };
    await ask(s, ctxFor(dev));
    await check.runQueued(ctxFor(dev));
    // also when another provider is chosen by then: the waiting check belongs to the stub
    for (const env of [{ ...dev, ...PROD }, { ...CS_ENV, ...PROD }]) {
      await check.sweep(ctxFor(env));
      expect(await full(s.mine._id)).toMatchObject({ status: 'submitted' });
    }
    clock = new Date(clock.getTime() + 61 * 60e3);
    await check.sweep(ctxFor({ ...dev, ...PROD }));
    const doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'expired', external: { state: 'expired' } });
    expect(doc.sources.map(x => x.kind)).toEqual(['internal']);
  });
  test('Copyleaks sandbox: the webhooks answer 404 and nothing is sent again; the real service is as before', async () => {
    const scan = 'rb0123456789abcdef01234567';
    const headers = { [copyleaks.SECRET_HEADER]: SECRET };
    const signed = { developerPayload: copyleaks.payloadFor(scan, CL_ENV) };
    const sandbox = { ...CL_ENV, COPYLEAKS_SANDBOX: 'true' };
    for (const [env, status] of [[{ ...sandbox, ...PROD }, 404], [sandbox, 404], [{ ...sandbox, NODE_ENV: 'development' }, 200], [{ ...CL_ENV, ...PROD }, 200]]) {
      expect(await check.onCopyleaksStatus('completed', scan, headers, signed, ctxFor(env))).toBe(status);
      expect(await check.onCopyleaksExport('crawled', scan, null, headers, {}, ctxFor(env))).toBe(status);
    }
    const s = await scene();
    await SimilarityReport.create({ submissionId: s.mine._id, assignmentId: s.mine.assignment, classId: s.mine.class, teacherId: s.teacherId, status: 'submitted',
      inQueue: true, external: { state: 'submitted' }, job: { externalRef: scan, deadlineAt: new Date(clock.getTime() - 1000) },
      providerAudit: { provider: 'copyleaks', externalRef: scan } });
    const fetch = F.fakeFetch([]);
    await check.sweep(ctxFor({ ...sandbox, ...PROD }, fetch));
    expect(fetch.calls).toHaveLength(0);
    expect((await full(s.mine._id)).status).toBe('expired');
  });
  test('the worker says at start which setting is blocked, by its name only; it still starts; nothing is said otherwise', async () => {
    const worker = require('../src/services/similarity/worker');
    const logger = require('../src/utils/logger');
    const error = jest.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      const start = async env => { const w = worker.startSimilarityWorkerIfEnabled(env, { intervalMs: 60000, ctx: { now: () => new Date() } }); await w.idle(); w.stop(); };
      const said = () => error.mock.calls.map(c => c[0]).filter(c => c?.event === 'similarity_test_mode_blocked');
      await start({ ...CS_ENV, ...PROD });
      await start({ ...CS_ENV, COPYSCAPE_TEST_MODE: 'true', NODE_ENV: 'test' });
      expect(worker.startSimilarityWorkerIfEnabled({ ...CS_ENV, ...PROD, SIMILARITY_ENABLED: 'false', COPYSCAPE_TEST_MODE: 'true' })).toBeNull();
      expect(said()).toEqual([]);
      await start({ ...CS_ENV, ...PROD, COPYSCAPE_TEST_MODE: 'true' });
      await start({ ...CL_ENV, COPYLEAKS_SANDBOX: 'true' });
      await start({ ...BASE_ENV, ...PROD, SIMILARITY_PROVIDER: 'stub' });
      expect(said()).toEqual(['COPYSCAPE_TEST_MODE', 'COPYLEAKS_SANDBOX', 'SIMILARITY_PROVIDER'].map(setting => ({ event: 'similarity_test_mode_blocked', setting })));
    } finally { error.mockRestore(); }
  });
});

describe('retryCheck', () => {
  test('after the external check failed or expired: queued again without using a check; refused otherwise', async () => {
    const s = await scene();
    const ctx = ctxFor(CS_ENV, F.fakeFetch([{ match: () => true, reply: { body: { error: 'Username or API key not valid' } } }]));
    expect(await check.retryCheck({ userId: s.teacherId, submissionId: s.mine._id, requestId: 'x' }, ctx)).toMatchObject({ code: 'not_retryable' });
    await ask(s, ctx);
    await check.runQueued(ctx);
    expect(await check.retryCheck({ userId: s.b.teacher.user._id, submissionId: s.mine._id, requestId: 'x' }, ctx)).toMatchObject({ code: 'not_found' });
    const out = await check.retryCheck({ userId: s.teacherId, submissionId: s.mine._id, requestId: 'retry-1' }, ctx);
    expect(out.ok).toBe(true);
    const doc = await full(s.mine._id);
    expect(doc).toMatchObject({ status: 'queued', external: { state: 'pending' } });
    expect(doc.checks).toHaveLength(1);
    expect((await SimilarityUsage.findOne({ scope: `teacher:${s.teacherId}` }).lean()).checks).toBe(1);
    expect(await check.retryCheck({ userId: s.teacherId, submissionId: s.mine._id, requestId: 'retry-2' }, ctx)).toMatchObject({ code: 'not_retryable' });
    await check.runQueued(ctx);                                  // the retry fails again: no second retry for this check
    expect((await full(s.mine._id)).external.state).toBe('failed');
    expect(await check.retryCheck({ userId: s.teacherId, submissionId: s.mine._id, requestId: 'retry-3' }, ctx)).toMatchObject({ code: 'not_retryable' });
  });
  test('nothing to retry when the external check completed', async () => {
    const s = await scene();
    const ctx = ctxFor(CS_ENV, F.fakeFetch([{ match: () => true, reply: { body: F.copyscapeSearch(words('a', 12)) } }]));
    await ask(s, ctx);
    await check.runQueued(ctx);
    expect(await check.retryCheck({ userId: s.teacherId, submissionId: s.mine._id, requestId: 'r' }, ctx)).toMatchObject({ code: 'not_retryable' });
  });
});

describe('the worker', () => {
  const worker = require('../src/services/similarity/worker');
  test('its start log names the provider and says whether it is a test mode (metadata only)', async () => {
    const logger = require('../src/utils/logger');
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      for (const env of [CL_ENV, { ...CL_ENV, COPYLEAKS_SANDBOX: 'true', NODE_ENV: 'test' }, BASE_ENV]) {
        const w = worker.startSimilarityWorkerIfEnabled(env, { intervalMs: 60000, ctx: { now: () => new Date() } });
        await w.idle(); w.stop();
      }
      const said = info.mock.calls.map(c => c[0]).filter(c => c?.event === 'similarity_worker_started');
      expect(said).toEqual([{ event: 'similarity_worker_started', intervalMs: 60000, provider: 'copyleaks', testMode: false },
        { event: 'similarity_worker_started', intervalMs: 60000, provider: 'copyleaks', testMode: true },
        { event: 'similarity_worker_started', intervalMs: 60000, provider: 'none', testMode: false }]);
      expect(JSON.stringify(info.mock.calls)).not.toMatch(/k-123|api@example|w{40}/u);
    } finally { info.mockRestore(); }
  });
  test('does not start while the feature is off; when on, its first tick runs the queued check', async () => {
    expect(worker.startSimilarityWorkerIfEnabled({})).toBeNull();
    const s = await scene();
    const ctx = ctxFor(BASE_ENV);
    await ask(s, ctx);
    const w = worker.startSimilarityWorkerIfEnabled(BASE_ENV, { intervalMs: 60000, ctx: { now: () => clock } });
    try {
      await w.idle();
      expect((await full(s.mine._id)).status).toBe('completed');
    } finally { w.stop(); }
  });
  test('server.js starts it and stops it with the other background workers', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '../src/server.js'), 'utf8');
    expect(source).toMatch(/similarityWorker = require\('\.\/services\/similarity\/worker'\)\.startSimilarityWorkerIfEnabled\(\)/);
    expect(source).toMatch(/similarityWorker\?\.stop\(\)/);
  });
});
