'use strict';
// The similarity check job. A teacher asks for a check on their own student's essay; the per-submission and daily caps are reserved
// atomically; the worker runs it: the internal comparison always, the external provider only when the essay may be sent (the student or
// guest saw the notice, or the teacher confirmed permission for an essay they uploaded) and the provider is configured and under the daily
// spend stop. States: queued -> running -> completed | failed, or running -> submitted (an asynchronous provider: webhooks or polling) ->
// completed | expired. The internal result is saved first, so the teacher sees it while an external check waits. A source the teacher
// excluded stays excluded in a new check. Every function takes ctx { env, fetch, now } (tests inject them).
const crypto = require('crypto');
const mongoose = require('mongoose');
const SimilarityReport = require('../../models/SimilarityReport');
const Submission = require('../../models/Submission');
const { similarityEnabled, providerName, testModeOn, blockedTestMode, readSettings, webhookConfig } = require('./policy');
const { getProvider, providerByName, resolveSources, ProviderError, SOURCE_LABELS } = require('./provider');
const internal = require('./internal.service');
const usage = require('./usage');
const exportShape = require('./providers/copyleaksShape');
const logger = require('../../utils/logger');

const ACTIVE = Object.freeze(['queued', 'running', 'submitted']);
const LEASE_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const BATCH = 5;
const SCAN_ID = /^rb[a-f0-9]{24}$/u;
const RESULT_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const STATUS_EVENTS = Object.freeze(['completed', 'error', 'creditschecked', 'indexed']);
const EXPORT_KINDS = Object.freeze(['results', 'crawled', 'completed']);

const now = ctx => (ctx.now ? ctx.now() : new Date());
const envOf = ctx => ctx.env || process.env;
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const backoffMs = attempts => Math.min(30, 2 ** attempts) * 60 * 1000;
const fail = (code, extra = {}) => ({ ok: false, code, ...extra });

// The version of how an internet result is placed on the essay, stored with each completed internet check (providerAudit.resultVersion).
// 2: phrasing common to the task no longer removes internet matches (only quotes and the teacher's material do). A Copyleaks result
// stored before it (no version, or an older one) with a source found but not compared might compare on a new scan, so it is not reused;
// every other stored result (all compared, no internet source, Copyscape) is reused as before.
const EXTERNAL_RESULT_VERSION = 2;
const VERSIONED_PROVIDERS = Object.freeze(['copyleaks']);
const currentVersion = audit => Number.isInteger(audit?.resultVersion) && audit.resultVersion >= EXTERNAL_RESULT_VERSION;
const staleNotCompared = report => VERSIONED_PROVIDERS.includes(report.providerAudit?.provider) && !currentVersion(report.providerAudit)
  && (report.sources || []).some(s => s.kind !== 'internal' && s.compared === false);

async function ownedEssay(userId, submissionId) {
  const essay = await internal.loadEssay(submissionId);
  if (!essay || String(essay.klass.teacher) !== String(userId)) return null;
  return essay;
}

/**
 * May this essay go to an external service? 'notice': the student or guest saw the notice when submitting. 'teacher_confirmed': no notice
 * (an essay submitted before it existed, or one the teacher uploaded) and the teacher ticked that they have permission (recorded with who
 * and when on the check). 'none': internal comparison only.
 */
async function externalPermission(submissionId, confirmPermission) {
  const doc = await Submission.findById(submissionId).select('+similarityNotice').lean();
  if (doc?.similarityNotice?.version) return 'notice';
  return confirmPermission === true ? 'teacher_confirmed' : 'none';
}

async function checksLeftToday(teacherId, ctx) {
  const { settings } = readSettings(envOf(ctx));
  return Math.max(0, settings.dailyChecksPerTeacher - await usage.checksUsed(teacherId, now(ctx)));
}

/**
 * May a new check of this essay reuse the internet result its own report already holds (no new scan, no credit)? Only this submission's
 * report (it is looked up by this submission's id: never another submission's, student's, assignment's or teacher's), only when its last
 * internet check completed in full (not partial), by the provider in use now and not on its test mode, and the essay's text is unchanged
 * since (same hash), and it is not a result stored before the current version with a source found but not compared. The run checks the hash again.
 */
function reusableExternal(existing, essay, env) {
  return Boolean(existing && String(existing.submissionId) === String(essay.submission._id) && existing.status === 'completed'
    && existing.external?.state === 'completed' && existing.external?.reason !== 'partial_results'
    && existing.providerAudit?.provider === providerName(env) && existing.providerAudit?.testMode !== true
    && existing.text?.sha256 && existing.text.sha256 === sha256(essay.text) && !staleNotCompared(existing));
}

/**
 * The owning teacher asks for a check. { ok: true, report } or { ok: false, code: not_found | not_eligible (reason) | in_progress |
 * submission_cap | daily_cap }. The same requestId again returns the same check.
 */
async function requestCheck({ userId, submissionId, requestId, confirmPermission }, ctx) {
  const env = envOf(ctx);
  if (!similarityEnabled(env)) return fail('not_found');
  const essay = await ownedEssay(userId, submissionId);
  if (!essay) return fail('not_found');
  const { settings } = readSettings(env);
  if (!essay.tokens.length) return fail('not_eligible', { reason: 'no_text' });
  if (!essay.eligible) return fail('not_eligible', { reason: 'transcript_not_confirmed' });
  if (essay.tokens.length > settings.maxWords) return fail('not_eligible', { reason: 'too_long' });
  const existing = await SimilarityReport.findOne({ submissionId: essay.submission._id }).select('+providerAudit').lean();
  if (existing && existing.lastRequestId === requestId) return { ok: true, report: existing };
  if (existing && ACTIVE.includes(existing.status)) return fail('in_progress', { report: existing });
  if ((existing?.checks?.length || 0) >= settings.checksPerSubmission) return fail('submission_cap');
  const at = now(ctx);
  if (!await usage.reserveCheck(userId, settings.dailyChecksPerTeacher, at)) return fail('daily_cap');
  const permission = await externalPermission(essay.submission._id, confirmPermission);
  const permitted = permission !== 'none';
  const reuseExternal = permitted && reusableExternal(existing, essay, env);
  try {
    const report = await SimilarityReport.findOneAndUpdate(
      { submissionId: essay.submission._id, status: { $nin: ACTIVE }, 'checks.requestId': { $ne: requestId } },
      { $set: { assignmentId: essay.submission.assignment, classId: essay.submission.class, teacherId: essay.klass.teacher, status: 'queued',
        inQueue: true, nextAttemptAt: at, lastRequestId: requestId, external: { state: permitted ? 'pending' : 'not_permitted' }, errorCode: null,
        'job.attempts': 0, 'job.charged': false, 'job.spendUsd': 0, 'job.spendDay': null, 'job.creditUnits': 0, 'job.creditMonth': null, 'job.creditProvider': null,
        'job.submittedAt': null, 'job.deadlineAt': null, 'job.resentAt': null,
        'job.retried': false, 'job.reuseExternal': reuseExternal },
      $unset: { 'job.externalRef': 1, providerPending: 1 }, $inc: { revision: 1 },
      $push: { checks: { at, by: userId, requestId, textSha256: sha256(essay.text), day: usage.dayOf(at), permitted, permission,
        ...(permission === 'teacher_confirmed' ? { permissionConfirmedBy: userId, permissionConfirmedAt: at } : {}) } } },
      { upsert: true, returnDocument: 'after', lean: true });
    // "Show percentage to the student" turns on with a check requested now, unless the teacher already chose (true or false)
    if (typeof report.studentVisible !== 'boolean') {
      await SimilarityReport.updateOne({ _id: report._id, studentVisible: { $nin: [true, false] } }, { $set: { studentVisible: true } });
      report.studentVisible = true;
    }
    return { ok: true, report };
  } catch (error) {
    await usage.releaseCheck(userId, usage.dayOf(at));
    if (error?.code === 11000) {
      const current = await SimilarityReport.findOne({ submissionId: essay.submission._id }).lean();
      if (current?.lastRequestId === requestId) return { ok: true, report: current };
      return fail('in_progress', { report: current });
    }
    throw error;
  }
}

/** The external part failed or expired: queue it again (the internal part is recomputed) without using a check. Once per check. */
async function retryCheck({ userId, submissionId, requestId }, ctx) {
  const env = envOf(ctx);
  if (!similarityEnabled(env)) return fail('not_found');
  const essay = await ownedEssay(userId, submissionId);
  if (!essay) return fail('not_found');
  const at = now(ctx);
  const report = await SimilarityReport.findOneAndUpdate(
    { submissionId: essay.submission._id, $or: [{ status: { $in: ['failed', 'expired'] } }, { status: 'completed', 'external.state': { $in: ['failed', 'expired'] } }],
      'job.retried': { $ne: true } },
    { $set: { status: 'queued', inQueue: true, nextAttemptAt: at, lastRequestId: requestId, errorCode: null, 'job.attempts': 0, 'job.charged': false,
      'job.spendUsd': 0, 'job.spendDay': null, 'job.creditUnits': 0, 'job.creditMonth': null, 'job.creditProvider': null, 'job.deadlineAt': null,
      'job.resentAt': null, 'job.retried': true, 'job.reuseExternal': false },
    $unset: { 'job.externalRef': 1, providerPending: 1 }, $inc: { revision: 1 } },
    { returnDocument: 'after', lean: true });
  if (!report) return fail('not_retryable');
  // the external state goes back to pending only when the essay may be sent (as for the check itself)
  const last = report.checks[report.checks.length - 1];
  await SimilarityReport.updateOne({ _id: report._id }, { $set: { external: { state: last?.permitted === false ? 'not_permitted' : 'pending' } } });
  return { ok: true, report: await SimilarityReport.findById(report._id).lean() };
}

// ---- running a check ----------------------------------------------------------------------------------------------------------------

const identityOf = source => (source.kind === 'internal' ? `internal:${source.refSubmissionId}` : `${source.kind}:${source.url || source.title || ''}`);

/** Merges external and internal sources, numbers them s1..sN, and keeps the previous check's exclusions for the same sources. */
function numberSources(previous, external, internalSources) {
  const excluded = new Map((previous || []).filter(s => s.excluded).map(s => [identityOf(s), s]));
  return [...external, ...internalSources].map((source, i) => {
    const kept = excluded.get(identityOf(source));
    return { ...source, label: source.label || SOURCE_LABELS[source.kind], sourceId: `s${i + 1}`, excluded: Boolean(kept),
      ...(kept ? { excludedAt: kept.excludedAt, excludedBy: kept.excludedBy } : {}) };
  });
}

const internalAsSources = list => list.map(s => ({ ...s, label: SOURCE_LABELS.internal, compared: true }));

async function claimNext(ctx) {
  const at = now(ctx);
  return SimilarityReport.findOneAndUpdate(
    { inQueue: true, $or: [{ status: 'queued', nextAttemptAt: { $lte: at } }, { status: 'running', 'job.leaseUntil': { $lt: at } }] },
    { $set: { status: 'running', 'job.leaseUntil': new Date(at.getTime() + LEASE_MS), 'job.attemptKey': crypto.randomUUID() }, $inc: { 'job.attempts': 1 } },
    { sort: { nextAttemptAt: 1 }, returnDocument: 'after', lean: true }).select('+job.attemptKey +job.externalRef');
}

const textOf = essay => ({ sha256: sha256(essay.text), chars: essay.text.length, words: essay.tokens.length, origin: essay.origin });

async function finish(filter, { sources, external, essay, settings, audit }, ctx) {
  const set = { status: 'completed', external, completedAt: now(ctx), sources, errorCode: null };
  if (essay) set.text = textOf(essay);
  if (settings) set.settings = { excludeQuotes: settings.excludeQuotes, minMatchWords: settings.minMatchWords, internalScope: settings.internalScope };
  if (audit) set.providerAudit = audit;
  return SimilarityReport.updateOne(filter, { $set: set, $unset: { inQueue: 1, nextAttemptAt: 1, providerPending: 1, 'job.leaseUntil': 1 }, $inc: { revision: 1 } });
}

// testMode: the check ran on the provider's test mode (Copyleaks sandbox, Copyscape example text, the stub): its result is not a real check.
const auditOf = (provider, result, ref, ctx, locate, testMode) => ({ provider: provider.name, testMode: Boolean(testMode), resultVersion: EXTERNAL_RESULT_VERSION, externalRef: ref || undefined, units: result?.units, costUsd: result?.costUsd,
  resultCount: result?.resultCount, queryWords: result?.queryWords, at: now(ctx), ...(locate ? { locate } : {}),
  ...(typeof result?.partial === 'boolean' ? { partial: result.partial } : {}), ...(result?.crawled ? { crawled: result.crawled } : {}) });

// A provider failure that says the account cannot scan now: a clear reason for the teacher, and a pause so nothing more is sent meanwhile.
// Out of credits: until the next UTC day. Sign-in refused: 15 minutes. Any other code is kept as it is, without a pause.
const AUTH_PAUSE_MS = 15 * 60 * 1000;
const nextUtcDay = at => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1));
async function classifyFailure(provider, code, at) {
  const kind = provider?.failureKind?.(code);
  const failure = kind === 'out_of_credits' ? { reason: 'out_of_credits', until: nextUtcDay(at) }
    : kind === 'auth' ? { reason: 'service_unavailable', until: new Date(at.getTime() + AUTH_PAUSE_MS) } : { reason: code, until: null };
  if (failure.until) await usage.pauseProvider(provider.name, failure.reason, failure.until);
  return failure.reason;
}

// The spend and the provider credits a check reserved, given back (nothing was charged).
const releaseCreditsOf = job => (job?.creditUnits > 0 && job.creditMonth && job.creditProvider
  ? usage.adjustCredits(job.creditProvider, -job.creditUnits, job.creditMonth) : null);
async function releaseSpendOf(report) {
  if (report.job?.spendUsd > 0 && report.job?.spendDay) await usage.adjustSpend(-report.job.spendUsd, report.job.spendDay);
  await releaseCreditsOf(report.job);
}
/** The credits reserved, settled to the provider's real count (e.g. scannedDocument.credits). */
async function settleCredits(filter, job, units) {
  if (!Number.isFinite(units) || !job?.creditMonth || !job.creditProvider || units === job.creditUnits) return;
  await usage.adjustCredits(job.creditProvider, units - (job.creditUnits || 0), job.creditMonth);
  await SimilarityReport.updateOne(filter, { $set: { 'job.creditUnits': units } });
}

// Internet sources: words inside quotation marks and the teacher's material are excluded; phrasing common to the task is not (it stays excluded
// from the class comparison only).
const externalBlocking = reasons => ({ blocked: reasons.external, reasons: { quote: reasons.quote, brief: reasons.brief } });

/** Runs one claimed report. */
async function runClaimed(report, ctx) {
  const env = envOf(ctx);
  const mine = { _id: report._id, status: 'running', 'job.attemptKey': report.job.attemptKey };
  const essay = report.job.attempts > MAX_ATTEMPTS + 2 ? null : await internal.loadEssay(report.submissionId);
  if (!essay || !essay.eligible) {
    const last = report.checks[report.checks.length - 1];
    await SimilarityReport.updateOne(mine, { $set: { status: 'failed', errorCode: 'submission_unavailable', completedAt: now(ctx), 'checks.$[last].refunded': true },
      $unset: { inQueue: 1, nextAttemptAt: 1, 'job.leaseUntil': 1 }, $inc: { revision: 1 } }, { arrayFilters: [{ 'last.requestId': last?.requestId }] });
    if (last?.day && !report.job.charged) await usage.releaseCheck(last.by, last.day);
    await releaseSpendOf(report);
    return;
  }
  const { settings } = readSettings(env);
  await internal.indexSubmission(essay.submission._id);
  const reasons = await internal.blockedReasons(essay, settings);
  const blocked = reasons.mask;
  const internalSources = internalAsSources(await internal.compareInternal(essay, blocked, settings));
  const done = (externalSources, external, audit) => finish(mine, { sources: numberSources(report.sources, externalSources, internalSources), external, essay,
    settings, audit }, ctx);
  if (report.external?.state !== 'pending') return done([], report.external || { state: 'skipped' });
  // the essay is unchanged since its own last full internet check: that result again (the audit stays the one of that scan)
  if (report.job.reuseExternal === true && report.text?.sha256 === sha256(essay.text)) {
    return done((report.sources || []).filter(s => s.kind !== 'internal'), { state: 'completed', reason: 'reused_unchanged_text' });
  }
  const provider = getProvider(env);
  if (!provider || !provider.isConfigured(env, settings)) return done([], { state: 'not_configured' });
  const paused = await usage.providerPause(provider.name, now(ctx));
  if (paused) return done([], { state: 'skipped', reason: paused });
  const at = now(ctx);
  // a provider billed in credits (Copyleaks): the most one check may use, and the stop per UTC month, counted in the database
  const budget = provider.budget?.(settings) || null;
  const { units, usd } = provider.estimate(essay.tokens.length, settings);
  if (budget && units > budget.perCheck) return done([], { state: 'skipped', reason: 'too_long_for_internet' });
  let spendUsd = report.job.spendUsd || 0;
  let spendDay = report.job.spendDay;
  const job = { ...report.job };
  if (!spendDay) {
    if (budget && !await usage.reserveCredits(provider.name, units, budget.monthly, at)) return done([], { state: 'skipped', reason: 'monthly_credits_reached' });
    const credits = budget ? { creditUnits: units, creditMonth: usage.monthOf(at), creditProvider: provider.name } : {};
    if (!await usage.reserveSpend(usd, settings.dailySpendUsd, at)) {
      await releaseCreditsOf(credits);
      return done([], { state: 'skipped', reason: 'daily_spend_reached' });
    }
    spendUsd = usd; spendDay = usage.dayOf(at);
    Object.assign(job, credits);
    await SimilarityReport.updateOne(mine, { $set: { 'job.spendUsd': spendUsd, 'job.spendDay': spendDay,
      ...Object.fromEntries(Object.entries(credits).map(([key, value]) => [`job.${key}`, value])) } });
  }
  const testMode = testModeOn(provider.name, env);
  // One scan id per check, kept across retries: a submit that timed out may have been accepted (and charged), so a retry sends the same
  // id and the provider does not start a second scan. A new check or the teacher's retry starts without one.
  const scanId = report.job.externalRef || `rb${crypto.randomBytes(12).toString('hex')}`;
  if (!report.job.externalRef) await SimilarityReport.updateOne(mine, { $set: { 'job.externalRef': scanId } });
  let out;
  try {
    out = await provider.submit({ text: essay.text, words: essay.tokens.length, scanId }, { env, settings, fetch: ctx.fetch });
  } catch (error) {
    const providerError = error instanceof ProviderError ? error : new ProviderError('provider_error', { retryable: true, charged: true });
    if (providerError.retryable && report.job.attempts < MAX_ATTEMPTS) {
      await SimilarityReport.updateOne(mine, { $set: { status: 'queued', nextAttemptAt: new Date(at.getTime() + backoffMs(report.job.attempts)),
        ...(providerError.charged ? { 'job.charged': true } : {}) }, $unset: { 'job.leaseUntil': 1 } });
      return;
    }
    if (!providerError.charged && !report.job.charged) { await usage.adjustSpend(-spendUsd, spendDay); await releaseCreditsOf(job); }
    logger.warn?.({ event: 'similarity.provider.failed', provider: provider.name, code: providerError.code });
    const reason = await classifyFailure(provider, providerError.code, at);
    // a submit that may have reached the provider (a timeout): delete what it may have created
    if ((providerError.charged || report.job.charged) && provider.remove) await provider.remove(scanId, { env, settings, fetch: ctx.fetch });
    return done([], { state: 'failed', reason }, { provider: provider.name, testMode, errorId: providerError.code, at });
  }
  if (out.state === 'submitted') {
    const deadline = readSettings(env).settings.providerDeadlineMinutes * 60 * 1000;
    await SimilarityReport.updateOne(mine, { $set: { status: 'submitted', external: { state: 'submitted' }, 'job.externalRef': out.externalRef,
      'job.submittedAt': at, 'job.deadlineAt': new Date(at.getTime() + deadline), 'job.charged': true, providerPending: out.pending || {},
      providerAudit: { provider: provider.name, testMode, externalRef: out.externalRef, at }, sources: numberSources(report.sources, [], internalSources),
      text: textOf(essay), settings: { excludeQuotes: settings.excludeQuotes, minMatchWords: settings.minMatchWords, internalScope: settings.internalScope } },
      $unset: { 'job.leaseUntil': 1 }, $inc: { revision: 1 } });
    return;
  }
  const result = out.result;
  if (Number.isFinite(result.costUsd) && result.costUsd !== spendUsd) await usage.adjustSpend(result.costUsd - spendUsd, spendDay);
  const locate = {};
  const externalSources = resolveSources(result, { text: essay.text, tokens: essay.tokens, ...externalBlocking(reasons), settings, stats: locate });
  return done(externalSources, { state: 'completed' }, auditOf(provider, result, null, ctx, locate, testMode));
}

/** Claims and runs up to BATCH queued (or abandoned) checks. Returns how many ran. */
async function runQueued(ctx = {}) {
  if (!similarityEnabled(envOf(ctx))) return 0;
  let count = 0;
  for (let i = 0; i < BATCH; i++) {
    const report = await claimNext(ctx);
    if (!report) break;
    count++;
    try { await runClaimed(report, ctx); } catch (error) {
      logger.error?.({ event: 'similarity.check.crashed', reason: error?.name || 'Error' });
      await SimilarityReport.updateOne({ _id: report._id, status: 'running' }, { $set: { status: 'queued',
        nextAttemptAt: new Date(now(ctx).getTime() + backoffMs(report.job.attempts)) }, $unset: { 'job.leaseUntil': 1 } });
    }
  }
  return count;
}

// ---- asynchronous completion (webhooks or polling) ------------------------------------------------------------------------------------

const submittedFilter = ref => ({ 'job.externalRef': ref, status: 'submitted' });
const loadSubmitted = ref => SimilarityReport.findOne(submittedFilter(ref)).select('+providerPending +providerAudit +job.externalRef').lean();

/** Applies a provider outcome to a submitted report: waiting (save pending), completed, failed, or ignored. */
async function applyOutcome(report, outcome, ctx) {
  const env = envOf(ctx);
  const filter = submittedFilter(report.job.externalRef);
  const internalSources = (report.sources || []).filter(s => s.kind === 'internal');
  const audit = report.providerAudit || {};
  if (outcome.state === 'waiting') { await SimilarityReport.updateOne(filter, { $set: { providerPending: outcome.pending } }); return; }
  if (outcome.state === 'failed') {
    if (outcome.charged === false) await releaseSpendOf(report);
    const reason = await classifyFailure(providerByName(audit.provider), String(outcome.errorId || 'provider_error').slice(0, 64), now(ctx));
    await finish(filter, { sources: internalSources, external: { state: 'failed', reason },
      audit: { ...audit, errorId: outcome.errorId, at: now(ctx) } }, ctx);
    return;
  }
  if (outcome.state !== 'completed') return;
  const essay = await internal.loadEssay(report.submissionId);
  if (!essay) { await finish(filter, { sources: internalSources, external: { state: 'failed', reason: 'submission_unavailable' } }, ctx); return; }
  const { settings } = readSettings(env);
  const reasons = await internal.blockedReasons(essay, settings);
  const result = outcome.result;
  if (Number.isFinite(result.costUsd) && report.job.spendDay && result.costUsd !== report.job.spendUsd) {
    await usage.adjustSpend(result.costUsd - (report.job.spendUsd || 0), report.job.spendDay);
  }
  await settleCredits(filter, report.job, result.units);
  const locate = {};
  const externalSources = resolveSources(result, { text: essay.text, tokens: essay.tokens, ...externalBlocking(reasons), settings, stats: locate });
  const provider = providerByName(audit.provider) || { name: audit.provider };
  await finish(filter, { sources: numberSources(report.sources, externalSources, internalSources),
    external: { state: 'completed', ...(result.partial ? { reason: 'partial_results' } : {}) },
    audit: auditOf(provider, result, report.job.externalRef, ctx, locate, audit.testMode) }, ctx);
}

const copyleaksReady = env => similarityEnabled(env) && providerName(env) === 'copyleaks' && Boolean(webhookConfig(env)) && !blockedTestMode('copyleaks', env);
const lowerHeaders = headers => Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [String(k).toLowerCase(), Array.isArray(v) ? v[0] : v]));

/** The Copyleaks status webhook. Returns the HTTP status: 404 when off, malformed or not authentic; 200 otherwise (also when unknown). */
async function onCopyleaksStatus(status, scanId, headers, body, ctx) {
  const env = envOf(ctx);
  if (!copyleaksReady(env) || !STATUS_EVENTS.includes(status) || !SCAN_ID.test(String(scanId))) return 404;
  const copyleaks = providerByName('copyleaks');
  if (!copyleaks.verifyWebhook(lowerHeaders(headers), body, scanId, env, { status: true })) return 404;
  const report = await loadSubmitted(scanId);
  if (!report) return 200;
  const { settings } = readSettings(env);
  await applyOutcome(report, await copyleaks.onStatus(status, body, report.providerPending, scanId, { env, settings, fetch: ctx.fetch }), ctx);
  return 200;
}

// TEMPORARY (SIMILARITY_COPYLEAKS_SHAPE_LOG=true): one warn line per export upload with its shape and numbers only (providers/copyleaksShape.js).
// Counts each upload's arrivals in providerPending.arrivals (deleted with providerPending at the end). Never throws: the webhook goes on.
async function logExportShape(kind, scanId, resultId, headers, body, report) {
  try {
    let arrival = null;
    if (kind !== 'completed' && report?.providerPending?.stage === 'exporting') {
      const path = kind === 'crawled' ? 'providerPending.arrivals.crawled' : `providerPending.arrivals.results.${resultId}`;
      const after = await SimilarityReport.findOneAndUpdate({ ...submittedFilter(scanId), 'providerPending.stage': 'exporting' }, { $inc: { [path]: 1 } },
        { returnDocument: 'after', lean: true }).select('+providerPending');
      const arrivals = after?.providerPending?.arrivals;
      arrival = Number(kind === 'crawled' ? arrivals?.crawled : arrivals?.results?.[resultId]) || null;
    }
    const line = kind === 'completed'
      ? exportShape.completedLine({ scanId, body, report, essay: report ? await internal.loadEssay(report.submissionId) : null })
      : exportShape.uploadLine({ kind, scanId, resultId, headers, body, report, arrival });
    logger.warn?.(line);
  } catch {
    logger.warn?.({ event: exportShape.EVENT, stage: 'log_failed', kind });
  }
}

/** The Copyleaks export uploads (results/:resultId, crawled) and the export-completed webhook. Same answers as onCopyleaksStatus. */
async function onCopyleaksExport(kind, scanId, resultId, headers, body, ctx) {
  const env = envOf(ctx);
  if (!copyleaksReady(env) || !EXPORT_KINDS.includes(kind) || !SCAN_ID.test(String(scanId))) return 404;
  const shapeLog = exportShape.shapeLogOn(env);
  const rejected = () => { if (shapeLog) logger.warn?.({ event: exportShape.EVENT, stage: 'rejected', kind }); return 404; };
  if (kind === 'results' && !RESULT_ID.test(String(resultId))) return rejected();
  const copyleaks = providerByName('copyleaks');
  if (!copyleaks.verifyWebhook(lowerHeaders(headers), body, scanId, env, { status: false })) return rejected();
  const report = await loadSubmitted(scanId);
  if (shapeLog) await logExportShape(kind, scanId, resultId, lowerHeaders(headers), body, report);
  if (!report) return 200;
  const { settings } = readSettings(env);
  if (kind === 'completed') {
    await applyOutcome(report, await copyleaks.onExportCompleted(body, report.providerPending, scanId, { env, settings, fetch: ctx.fetch }), ctx);
    return 200;
  }
  const next = copyleaks.onExportUpload(kind, resultId, body, report.providerPending);
  const filter = { ...submittedFilter(scanId), 'providerPending.stage': 'exporting' };
  // one path per upload ($set of that key only): uploads arrive concurrently
  if (kind === 'crawled' && typeof next?.crawledText === 'string') await SimilarityReport.updateOne(filter, { $set: { 'providerPending.crawledText': next.crawledText } });
  if (kind === 'results' && next?.results?.[resultId]) await SimilarityReport.updateOne(filter, { $set: { [`providerPending.results.${resultId}`]: next.results[resultId] } });
  return 200;
}

/** Submitted checks: poll a provider that polls; past the deadline ask for the webhook once, then mark the check expired. */
async function sweep(ctx = {}) {
  const env = envOf(ctx);
  if (!similarityEnabled(env)) return 0;
  const at = now(ctx);
  const { settings } = readSettings(env);
  const reports = await SimilarityReport.find({ inQueue: true, status: 'submitted' }).select('+providerPending +providerAudit +job.externalRef').limit(20).lean();
  for (const report of reports) {
    // a check whose provider is on a blocked test mode is neither polled nor asked for again: it expires at its deadline
    const name = report.providerAudit?.provider;
    const provider = blockedTestMode(name, env) ? null : providerByName(name);
    const pctx = { env, settings, fetch: ctx.fetch };
    try {
      if (provider?.poll) {
        const outcome = await provider.poll(report.job.externalRef, report.providerPending, pctx);
        if (outcome.state !== 'waiting') { await applyOutcome(report, outcome, ctx); continue; }
      }
      if (!report.job.deadlineAt || report.job.deadlineAt > at) continue;
      if (provider?.resend && !report.job.resentAt) {
        await provider.resend(report.job.externalRef, pctx);
        await SimilarityReport.updateOne(submittedFilter(report.job.externalRef), { $set: { 'job.resentAt': at,
          'job.deadlineAt': new Date(at.getTime() + settings.providerDeadlineMinutes * 60 * 1000) } });
        continue;
      }
      if (provider?.remove) await provider.remove(report.job.externalRef, pctx);
      await SimilarityReport.updateOne(submittedFilter(report.job.externalRef), { $set: { status: 'expired', external: { state: 'expired' }, completedAt: at },
        $unset: { inQueue: 1, nextAttemptAt: 1, providerPending: 1 }, $inc: { revision: 1 } });
    } catch (error) {
      logger.warn?.({ event: 'similarity.sweep.failed', reason: error instanceof ProviderError ? error.code : error?.name || 'Error' });
    }
  }
  return reports.length;
}

module.exports = { requestCheck, retryCheck, checksLeftToday, runQueued, sweep, onCopyleaksStatus, onCopyleaksExport, ACTIVE, MAX_ATTEMPTS, EXTERNAL_RESULT_VERSION,
  _private: { numberSources, identityOf, claimNext } };
