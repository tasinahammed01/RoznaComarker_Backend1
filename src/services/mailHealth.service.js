'use strict';
// Whether this server can send email, from what actually happened: the startup check and every send since (email.service.js records
// each one). In memory: PM2 runs one instance (ecosystem.config.js), and a restart starts fresh with a new startup check.
// Holds fixed codes, event names, counts and times only: never an address, a message, a provider reply or a setting.
//
//   status     'ok' (the last attempt worked), 'failing' (a setup failure, or FAILING_AFTER sends in a row failed), 'unknown' (nothing yet)
//   setup      a failure no retry can fix until the server's mail settings or the mailbox are fixed (SETUP_CODES, e.g. a wrong password).
//              While one stands, the "feedback ready" queue pauses (guestResultNotification.service.js) and checks the SMTP login at most
//              every PROBE_INTERVAL_MS, without sending; the first attempt that works (that check, or any send) clears it and the queue resumes.
const logger = require('../utils/logger');

const SETUP_CODES = new Set(['SMTP_AUTH_FAILED', 'EMAIL_PROVIDER_NOT_CONFIGURED', 'INVALID_FROM_ADDRESS']);
const FAILING_AFTER = 3;
const PROBE_INTERVAL_MS = 15 * 60 * 1000;
const SAFE = /^[A-Za-z0-9_]{1,64}$/;

let state;
function reset() {
  state = { lastSuccessAt: null, lastFailureAt: null, lastFailureCode: null, consecutiveFailures: 0, failingSince: null,
    failuresByCode: {}, failuresByEmail: {}, setup: null, startupCheck: null, lastProbeAt: null };
}
reset();

const isSetupFailure = code => SETUP_CODES.has(String(code || ''));
const safe = value => (SAFE.test(String(value || '')) ? String(value) : 'OTHER');

/** One attempt: code null when it worked, else the safe failure code. `email` is the log event's base name (e.g. guest_confirmation_email). */
function record(email, code = null, { now = new Date() } = {}) {
  if (!code) {
    if (state.setup || state.consecutiveFailures) logger.info({ event: 'mail_health_recovered', failedAttempts: state.consecutiveFailures });
    const { startupCheck, lastProbeAt } = state;
    reset();
    Object.assign(state, { startupCheck, lastProbeAt, lastSuccessAt: now });
    return;
  }
  const key = safe(code);
  state.lastFailureAt = now;
  state.lastFailureCode = key;
  state.consecutiveFailures += 1;
  state.failingSince = state.failingSince || now;
  state.failuresByCode[key] = (state.failuresByCode[key] || 0) + 1;
  const name = safe(email);
  state.failuresByEmail[name] = (state.failuresByEmail[name] || 0) + 1;
  if (isSetupFailure(key) && !state.setup) {
    state.setup = { code: key, since: now };
    logger.warn({ event: 'mail_setup_failure', code: key });
  }
}

const status = () => (state.setup || state.consecutiveFailures >= FAILING_AFTER ? 'failing' : state.lastSuccessAt ? 'ok' : 'unknown');

/** True while a setup failure stands: automatic sending that only repeats the same failure should wait. */
const setupFailureActive = () => Boolean(state.setup);

/**
 * While a setup failure stands: checks the SMTP login with `verify()` ({ success, code }) when PROBE_INTERVAL_MS passed since the last check.
 * Returns true when sending may go on (no setup failure, or the check worked), false while it still fails or the next check is not due.
 */
async function probeIfDue(verify, { now = new Date() } = {}) {
  if (!state.setup) return true;
  if (state.lastProbeAt && now.getTime() - state.lastProbeAt.getTime() < PROBE_INTERVAL_MS) return false;
  state.lastProbeAt = now;
  let result;
  try { result = await verify(); } catch { result = { success: false, code: 'OTHER_SAFE_PROVIDER_FAILURE' }; }
  record('mail_login_check', result?.success ? null : (result?.error || result?.code || 'OTHER_SAFE_PROVIDER_FAILURE'), { now });
  return !state.setup;
}

/** The startup check (email.service testEmailConfig): kept apart so the banner can say what it found. */
function recordStartupCheck(code = null, { now = new Date() } = {}) {
  state.startupCheck = { ok: !code, code: code ? safe(code) : null, at: now };
  record('mail_startup_check', code, { now });
}

/** What an admin may see: codes, counts and times only. */
function snapshot() {
  const failing = status() === 'failing';
  return { status: status(), failing, setupFailure: state.setup ? { code: state.setup.code, since: state.setup.since } : null,
    resultEmailsPaused: setupFailureActive(), consecutiveFailures: state.consecutiveFailures, failingSince: state.failingSince,
    lastFailureAt: state.lastFailureAt, lastFailureCode: state.lastFailureCode, lastSuccessAt: state.lastSuccessAt,
    failuresByCode: { ...state.failuresByCode }, failuresByEmail: { ...state.failuresByEmail }, startupCheck: state.startupCheck ? { ...state.startupCheck } : null };
}

module.exports = { SETUP_CODES, FAILING_AFTER, PROBE_INTERVAL_MS, isSetupFailure, record, recordStartupCheck, probeIfDue, setupFailureActive,
  status, snapshot, _reset: reset };
