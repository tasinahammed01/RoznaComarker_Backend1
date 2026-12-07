#!/usr/bin/env node
'use strict';
/**
 * READ-ONLY diagnostic of one essay's similarity report. Prints metadata only: counts, codes, timings and cost.
 *
 *   node scripts/similarityReportDiagnose.js --submission <submissionId>
 *   node scripts/similarityReportDiagnose.js --copyleaks-balance     (the Copyleaks account's credit balance: the number only)
 *
 * Never printed: the essay text, a matched passage, a source title or URL, a name, an email, the provider username or key, the scan id,
 * or any id other than the submission id given. How:
 *  - the database is asked only for metadata fields (findOne with an inclusion projection; no write of any kind);
 *  - the essay text is loaded (as the check loads it) only to count its words and compare its hash with the one stored at check time;
 *  - `exclusions` works out NOW, as the check does, how many of the essay's words each exclusion covers (inside quotation marks, the
 *    teacher's material, phrasing common to the task) and how many other essays the task has: counts only. It reads the other essays'
 *    fingerprints (hashes only) and the reference files through their hash-only bridge (numbers only, never their text);
 *  - every value is checked again before printing: a code must look like a code, a number must be a bounded number, else null.
 * The percentages are computed exactly as the teacher page computes them (exclusions and the teacher's minimum words applied on read).
 * Errors print the error name only. The connection string is read from MONGO_URI (the environment, or backend/.env), never printed.
 * --copyleaks-balance signs in to Copyleaks (COPYLEAKS_EMAIL, COPYLEAKS_API_KEY) and asks for the balance (limited by Copyleaks to 10 calls per
 * 15 minutes). It prints the number only; an error prints its code only; the database is not used.
 * Exit code: 0 found, 1 not found or error, 2 usage.
 */
const path = require('path');
const crypto = require('crypto');
const { readSettings, providerName, similarityEnabled, testModeOn, blockedTestMode, webhookConfig } = require('../src/services/similarity/policy');
const { computeView, withMinWords } = require('../src/services/similarity/overall');

const ID = /^[a-f0-9]{24}$/iu;
const CODE = /^[a-z][a-z0-9_]{0,63}$/iu;
const SOURCE_ID = /^s\d{1,4}$/u;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/u;
const USAGE = 'Usage: node scripts/similarityReportDiagnose.js --submission <submissionId>   (the id is 24 hexadecimal characters)\n'
  + '       node scripts/similarityReportDiagnose.js --copyleaks-balance\n';
const LOCATE_KEYS = Object.freeze(['returned', 'withText', 'fragments', 'runsLocated', 'runsBelowMin', 'wordsLocated', 'fuzzyWords', 'passagesKept', 'passagesDropped',
  'passagesDirect', 'passagesSearched', 'wordsMarked', 'wordsBlocked', 'blockedQuote', 'blockedBrief', 'blockedCommon']);
const CRAWLED = Object.freeze(['missing', 'empty']);
const NOT_COMPARED = Object.freeze(['excluded_quotes', 'excluded_assignment_material']);

const code = value => (typeof value === 'string' && CODE.test(value) ? value : null);
const count = (value, max = 10000000) => (Number.isInteger(value) && value >= 0 && value <= max ? value : null);
const usd = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100000 ? Math.round(value * 10000) / 10000 : null);
const flag = value => (typeof value === 'boolean' ? value : null);
const time = value => { const t = value instanceof Date ? value.getTime() : NaN; return Number.isFinite(t) ? t : null; };
const between = (from, to) => (from !== null && to !== null && to >= from ? to - from : null);
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

const SUBMISSION_FIELDS = Object.freeze({ _id: 1, submissionMode: 1, sourceKind: 1, 'similarityNotice.version': 1 });
const REPORT_FIELDS = Object.freeze(Object.fromEntries([
  'status', 'revision', 'errorCode', 'completedAt', 'viewMinMatchWords', 'external.state', 'external.reason',
  'checks.at', 'checks.permitted', 'checks.permission', 'checks.permissionConfirmedAt', 'checks.refunded',
  'settings.excludeQuotes', 'settings.minMatchWords', 'text.sha256', 'text.words', 'text.origin',
  'sources.sourceId', 'sources.kind', 'sources.compared', 'sources.approxWords', 'sources.excluded', 'sources.spans.wordStart', 'sources.spans.wordEnd',
  'sources.spans.groupWords', 'sources.notComparedReason', 'job.attempts', 'job.charged', 'job.retried', 'job.spendUsd', 'job.creditUnits', 'job.creditMonth',
  'providerAudit.provider', 'providerAudit.units', 'providerAudit.costUsd', 'providerAudit.resultCount', 'providerAudit.queryWords',
  'providerAudit.errorId', 'providerAudit.at', 'providerAudit.locate', 'providerAudit.testMode', 'providerAudit.partial',
  'providerAudit.crawled', 'providerAudit.resultVersion'
].map(field => [field, 1])));

/** The names (never the values) of the settings the provider still needs: missing, or set but not valid. */
const present = (env, key) => Boolean(String(env[key] || '').trim());
function missingSettings(name, env, settings) {
  if (name === 'copyscape') return ['COPYSCAPE_USERNAME', 'COPYSCAPE_API_KEY'].filter(key => !present(env, key));
  if (name !== 'copyleaks') return [];
  const missing = ['COPYLEAKS_EMAIL', 'COPYLEAKS_API_KEY'].filter(key => !present(env, key));
  if (!webhookConfig({ ...env, SIMILARITY_WEBHOOK_SECRET: 'x'.repeat(32) })) missing.push('SIMILARITY_WEBHOOK_BASE_URL');
  if (String(env.SIMILARITY_WEBHOOK_SECRET || '').length < 32) missing.push('SIMILARITY_WEBHOOK_SECRET');
  if (!settings.copyleaksUsdPerCredit) missing.push('SIMILARITY_COPYLEAKS_USD_PER_CREDIT');
  return missing;
}

function environmentOf(env) {
  const { settings } = readSettings(env);
  const name = providerName(env);
  let configured = false;
  try {
    const adapter = name === 'none' ? null : require('../src/services/similarity/provider').providerByName(name);
    configured = Boolean(adapter && adapter.isConfigured(env, settings));
  } catch { configured = null; }
  return { similarityEnabled: similarityEnabled(env), provider: name, configured, testMode: testModeOn(name, env), testModeBlockedBy: blockedTestMode(name, env),
    missingSettings: missingSettings(name, env, settings), copyleaksMonthlyCredits: settings.copyleaksMonthlyCredits,
    copyleaksMaxCreditsPerCheck: settings.copyleaksMaxCreditsPerCheck, fullComparisons: settings.fullComparisons, minMatchWords: settings.minMatchWords, maxWords: settings.maxWords, providerTimeoutMs: settings.providerTimeoutMs };
}

/** Spans as word runs only (with the group's word count of runs kept together, as the teacher page uses it); anything malformed is skipped. */
const runsOf = source => (Array.isArray(source?.spans) ? source.spans : [])
  .filter(s => count(s?.wordStart) !== null && count(s?.wordEnd) !== null && s.wordEnd > s.wordStart)
  .map(s => ({ wordStart: s.wordStart, wordEnd: s.wordEnd, ...(count(s.groupWords) ? { groupWords: s.groupWords } : {}) }));

function hintsOf({ externalState, externalReason, audit, stored, summary, essay }) {
  const hints = [];
  if (['not_permitted', 'not_configured', 'skipped'].includes(externalState)) hints.push('EXTERNAL_NOT_RUN');
  if (['failed', 'expired'].includes(externalState)) hints.push('EXTERNAL_FAILED');
  if (['pending', 'submitted'].includes(externalState)) hints.push('EXTERNAL_PENDING');
  if (externalReason === 'partial_results') hints.push('EXTERNAL_PARTIAL');
  if (audit?.crawled === 'empty') hints.push('CRAWLED_TEXT_EMPTY');
  if (externalReason === 'reused_unchanged_text') hints.push('RESULT_REUSED');
  if (audit?.testMode === true) hints.push('TEST_MODE_RESULT');
  if (externalState === 'completed' && audit) {
    const externalStored = summary.webStored + summary.repositoryStored;
    if (audit.resultCount === 0) hints.push('PROVIDER_RETURNED_NO_RESULTS');
    if (audit.resultCount > 0 && externalStored === 0) hints.push('RESULTS_COUNTED_BUT_NOT_STORED');
    if (audit.queryWords !== null && stored.words && audit.queryWords < stored.words * 0.8) hints.push('QUERY_WORDS_LOW');
    if (audit.costUsd === 0) hints.push('COST_ZERO_TEST_MODE_OR_FREE');
  }
  if (summary.webNotCompared > 0) hints.push('SOURCES_NOT_LOCATED');
  if (summary.webExcludedMatches > 0) hints.push('MATCHES_EXCLUDED');
  if (summary.spansBelowViewMin > 0) hints.push('SPANS_BELOW_VIEW_MIN');
  if (essay.changedSinceCheck === true) hints.push('ESSAY_CHANGED_SINCE_CHECK');
  if (essay.origin === 'ocr') hints.push('TRANSCRIBED_TEXT');
  return hints;
}

/** The words each exclusion covers now (counts only), or 'not_available'. The quote setting is the one the check ran with. */
async function exclusionsOf(live, blockedOf, env, report) {
  if (!live || !blockedOf) return 'not_available';
  try {
    const { settings } = readSettings(env);
    const quotes = flag(report.settings?.excludeQuotes);
    const reasons = await blockedOf(live, { ...settings, ...(quotes === null ? {} : { excludeQuotes: quotes }) });
    const words = mask => (Array.isArray(mask) ? count(mask.filter(Boolean).length) : null);
    return { essayWords: count(live.tokens.length), quoteWords: words(reasons?.quote), briefWords: words(reasons?.brief), commonWords: words(reasons?.common),
      anyWords: words(reasons?.mask), otherEssaysInAssignment: count(reasons?.otherEssays), commonApplies: flag(reasons?.commonApplied) };
  } catch { return 'not_available'; }
}

/**
 * db: a connected MongoDB database (read only). opts: { env, loadEssay(submissionId) -> { text, tokens } | null,
 * blockedOf(essay, settings) -> blockedReasons (exclusions; absent: 'not_available') }. Returns the printable diagnostic object.
 */
async function diagnose(db, submissionId, { env = process.env, loadEssay, blockedOf } = {}) {
  const { Types } = require('mongoose');
  const _id = new Types.ObjectId(submissionId);
  const submission = await db.collection('submissions').findOne({ _id }, { projection: { ...SUBMISSION_FIELDS } });
  if (!submission) return { submissionId, found: false };
  const environment = environmentOf(env);
  const report = await db.collection('similarityreports').findOne({ submissionId: _id }, { projection: { ...REPORT_FIELDS } });
  const noticeRecorded = Boolean(submission.similarityNotice && typeof submission.similarityNotice.version === 'string' && submission.similarityNotice.version);
  const head = { submissionId, found: true, submission: { mode: code(submission.submissionMode), audio: submission.sourceKind === 'audio', noticeRecorded }, environment };
  if (!report) return { ...head, report: null, hints: ['NO_REPORT'] };

  const checks = Array.isArray(report.checks) ? report.checks : [];
  const last = checks[checks.length - 1] || {};
  const rawAudit = report.providerAudit && typeof report.providerAudit === 'object' ? report.providerAudit : null;
  const audit = rawAudit ? { used: code(rawAudit.provider), queryWords: count(rawAudit.queryWords), resultCount: count(rawAudit.resultCount),
    units: count(rawAudit.units), costUsd: usd(rawAudit.costUsd), errorId: code(rawAudit.errorId), testMode: flag(rawAudit.testMode), partial: flag(rawAudit.partial),
    crawled: CRAWLED.includes(rawAudit.crawled) ? rawAudit.crawled : null, resultVersion: count(rawAudit.resultVersion, 1000) } : null;
  const job = report.job || {};
  const stored = { sha256: typeof report.text?.sha256 === 'string' ? report.text.sha256 : null, words: count(report.text?.words), origin: code(report.text?.origin) };

  let loaded = null;
  try { loaded = loadEssay ? await loadEssay(submissionId) : null; } catch { loaded = null; }
  const live = loaded && typeof loaded.text === 'string' && Array.isArray(loaded.tokens) ? loaded : null;
  const essay = { available: Boolean(live), wordsNow: live ? live.tokens.length : null, wordsAtCheck: stored.words, origin: stored.origin,
    changedSinceCheck: live && stored.sha256 ? sha256(live.text) !== stored.sha256 : null };

  const checkMin = count(report.settings?.minMatchWords, 1000) ?? environment.minMatchWords;
  const viewMin = Math.max(checkMin, count(report.viewMinMatchWords, 1000) ?? 0);
  const sources = (Array.isArray(report.sources) ? report.sources : []).map(s => ({ sourceId: SOURCE_ID.test(String(s?.sourceId)) ? s.sourceId : null,
    kind: ['web', 'repository', 'internal'].includes(s?.kind) ? s.kind : null, compared: s?.compared !== false, excluded: s?.excluded === true,
    approxWords: count(s?.approxWords), spans: runsOf(s), notComparedReason: NOT_COMPARED.includes(s?.notComparedReason) ? s.notComparedReason : null }))
    .filter(s => s.sourceId && s.kind);
  const tokens = live ? live.tokens : Array.from({ length: stored.words || 0 }, () => ({ start: 0, end: 0 }));
  const viewed = viewMin > checkMin ? withMinWords(sources, viewMin) : sources;
  const computed = computeView(viewed, tokens);
  const external = computeView(viewed.filter(s => s.kind !== 'internal'), tokens);
  const rowOf = new Map(computed.sources.map(row => [row.sourceId, row]));

  const perSource = sources.map(s => {
    const row = rowOf.get(s.sourceId);
    const out = { sourceId: s.sourceId, kind: s.kind, compared: s.compared, excluded: s.excluded, spans: s.spans.length,
      spanWords: s.spans.map(r => r.wordEnd - r.wordStart), spansBelowViewMin: s.spans.filter(r => (r.groupWords ?? r.wordEnd - r.wordStart) < viewMin).length,
      ownWords: row ? row.ownWords : 0, ownPercent: row ? row.ownPercent : null };
    if (!s.compared && s.approxWords !== null) out.approxWords = s.approxWords;
    if (!s.compared && s.notComparedReason) out.notComparedReason = s.notComparedReason;
    return out;
  });
  const summary = {
    webStored: sources.filter(s => s.kind === 'web').length,
    webCompared: sources.filter(s => s.kind === 'web' && s.compared).length,
    webNotCompared: sources.filter(s => s.kind === 'web' && !s.compared).length,
    webExcludedMatches: sources.filter(s => s.kind === 'web' && !s.compared && s.notComparedReason).length,
    notComparedApproxWords: sources.filter(s => !s.compared).reduce((sum, s) => sum + (s.approxWords || 0), 0),
    repositoryStored: sources.filter(s => s.kind === 'repository').length,
    internalStored: sources.filter(s => s.kind === 'internal').length,
    spansLocated: perSource.reduce((sum, s) => sum + s.spans, 0),
    spansBelowViewMin: perSource.reduce((sum, s) => sum + s.spansBelowViewMin, 0),
    excluded: sources.filter(s => s.excluded).length
  };
  const rawLocate = rawAudit?.locate && typeof rawAudit.locate === 'object' ? rawAudit.locate : null;
  const locate = rawLocate ? Object.fromEntries(LOCATE_KEYS.map(key => [key, count(rawLocate[key])])) : 'not_stored_for_this_report';
  const requestedAt = time(last.at);
  const externalState = code(report.external?.state);

  return { ...head,
    report: { status: code(report.status), externalState, externalReason: code(report.external?.reason), errorCode: code(report.errorCode),
      revision: count(report.revision), attempts: count(job.attempts, 1000), charged: flag(job.charged), retried: flag(job.retried) },
    permission: { lastCheck: code(last.permission), permitted: flag(last.permitted), noticeRecorded,
      teacherConfirmed: last.permission === 'teacher_confirmed' && Boolean(last.permissionConfirmedAt), checks: checks.length },
    provider: { used: audit ? audit.used : null, queryWords: audit ? audit.queryWords : null, resultCount: audit ? audit.resultCount : null,
      units: audit ? audit.units : null, costUsd: audit ? audit.costUsd : null, estimatedUsd: usd(job.spendUsd), errorId: audit ? audit.errorId : null,
      testMode: audit ? audit.testMode : null, partial: audit ? audit.partial : null, crawled: audit ? audit.crawled : null, resultVersion: audit ? audit.resultVersion : null, credits: count(job.creditUnits, 1000),
      creditMonth: typeof job.creditMonth === 'string' && MONTH.test(job.creditMonth) ? job.creditMonth : null },
    settings: { checkMinMatchWords: checkMin, viewMinMatchWords: viewMin, excludeQuotes: flag(report.settings?.excludeQuotes) },
    essay,
    sources: summary,
    perSource,
    percent: { overall: computed.overallPercent, external: external.overallPercent, matchedWords: computed.matchedWords, totalWords: computed.totalWords },
    locate,
    exclusions: await exclusionsOf(live, blockedOf, env, report),
    timing: { requestToProviderMs: between(requestedAt, time(rawAudit?.at)), requestToCompletedMs: between(requestedAt, time(report.completedAt)) },
    hints: hintsOf({ externalState, externalReason: code(report.external?.reason), audit, stored, summary, essay }) };
}

async function defaultConnect() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });   // does not override variables already set
  const uri = process.env.MONGO_URI;
  if (!uri) throw Object.assign(new Error('MONGO_URI is not set'), { name: 'ConfigurationError' });
  const mongoose = require('mongoose');
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  return { db: mongoose.connection.db, close: () => mongoose.disconnect() };
}

const defaultLoadEssay = submissionId => require('../src/services/similarity/internal.service').loadEssay(submissionId);
const defaultBlockedOf = (essay, settings) => require('../src/services/similarity/internal.service').blockedReasons(essay, settings);

/** --copyleaks-balance: the number only, or the error's code only. No database. */
async function balance({ stdout, stderr, env, fetch }) {
  const copyleaks = require('../src/services/similarity/providers/copyleaks');
  const missing = ['COPYLEAKS_EMAIL', 'COPYLEAKS_API_KEY'].filter(key => !present(env, key));
  if (missing.length) { stderr.write(`Copyleaks is not configured (missing: ${missing.join(', ')}).\n`); return 1; }
  try {
    const amount = await copyleaks.creditBalance({ env, settings: readSettings(env).settings, ...(fetch ? { fetch } : {}) });
    stdout.write(`${amount}\n`);
    return 0;
  } catch (error) {
    stderr.write(`Could not read the Copyleaks balance (${code(error?.code) || 'error'}).\n`);
    return 1;
  }
}

async function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout, stderr = io.stderr || process.stderr, connect = io.connect || defaultConnect;
  if (Array.isArray(argv) && argv[0] === '--copyleaks-balance') {
    if (argv.length !== 1) { stderr.write(USAGE); return 2; }
    if (!io.env) require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });   // does not override variables already set
    return balance({ stdout, stderr, env: io.env || process.env, fetch: io.fetch });
  }
  if (!Array.isArray(argv) || argv.length !== 2 || argv[0] !== '--submission' || !ID.test(argv[1])) { stderr.write(USAGE); return 2; }
  let connection;
  try {
    connection = await connect();
    const result = await diagnose(connection.db, argv[1].toLowerCase(), { env: io.env || process.env, loadEssay: io.loadEssay || defaultLoadEssay,
      blockedOf: io.blockedOf || defaultBlockedOf });
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.found ? 0 : 1;
  } catch (error) {
    stderr.write(`Could not read the report (${String(error?.name || 'Error').replace(/[^A-Za-z0-9_]/gu, '').slice(0, 60) || 'Error'}).\n`);
    return 1;
  } finally {
    try { await connection?.close?.(); } catch { /* nothing to report */ }
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(exitCode => { process.exit(exitCode); }).catch(() => { process.exit(1); });
}

module.exports = { diagnose, main, REPORT_FIELDS, SUBMISSION_FIELDS };
