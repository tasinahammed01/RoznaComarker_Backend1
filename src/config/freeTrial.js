'use strict';
// The landing page's free trial. Off unless FREE_TRIAL_ENABLED is exactly "true" AND FREE_TRIAL_ASSIGNMENT_ID names the demo assignment.
// Read on every call, so a test (or a restart with new settings) never sees an old value.

// Which consent sentence the visitor agreed to. The sentence itself is in the frontend (pages/free-trial/free-trial-consent.ts): a new sentence
// needs a new version here.
const CONSENT_VERSION = 'free-trial-2027-01-v3';
// Which keep sentence a signed-in visitor agreed to when keeping their try in their account (frontend: pages/free-trial/free-trial-consent.ts,
// FREE_TRIAL_KEEP). A new sentence needs a new version here. v1: the dialog of the first version (a page still open from before sends no method).
// v2: the banner in the account, or "Create a free account to keep this result" on /try, whose try is kept at the sign-in that follows.
const KEEP_CONSENT_VERSION = 'free-trial-keep-2027-01-v1';
const KEEP_METHODS = Object.freeze({ account_button: 'free-trial-keep-2027-01-v2', banner: 'free-trial-keep-2027-01-v2' });
/** What is recorded for a keep: { keepConsentVersion, keepMethod? }. */
const keepRecord = method => (typeof method === 'string' && Object.hasOwn(KEEP_METHODS, method)
  ? { keepConsentVersion: KEEP_METHODS[method], keepMethod: method } : { keepConsentVersion: KEEP_CONSENT_VERSION });

const OBJECT_ID = /^[a-f\d]{24}$/i;
// [setting, environment name, default, lowest, highest]. A cap of 0 means no tries.
const NUMBERS = Object.freeze([
  ['dailyCap', 'FREE_TRIAL_DAILY_CAP', 10, 0, 10000],
  ['monthlyCap', 'FREE_TRIAL_MONTHLY_CAP', 300, 0, 100000],
  ['perIpDaily', 'FREE_TRIAL_PER_IP_DAILY', 3, 1, 1000],
  ['maxRunning', 'FREE_TRIAL_MAX_RUNNING', 2, 1, 20],
  ['retentionDays', 'FREE_TRIAL_RETENTION_DAYS', 7, 1, 90],
  ['maxInputWords', 'FREE_TRIAL_MAX_INPUT_WORDS', 600, 50, 2000], // a longer text is refused
  ['maxWords', 'FREE_TRIAL_MAX_WORDS', 100, 20, 300] // the first part that is marked
]);

/** { settings, issues }. A value that is not a whole number in range keeps the default; issues holds names only, never a value. */
function readSettings(env = process.env) {
  const settings = { assignmentId: null }, issues = [];
  for (const [key, name, fallback, lowest, highest] of NUMBERS) {
    const raw = String(env[name] ?? '').trim();
    const value = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
    const valid = value >= lowest && value <= highest;
    settings[key] = valid ? value : fallback;
    if (raw && !valid) issues.push(name);
  }
  const assignmentId = String(env.FREE_TRIAL_ASSIGNMENT_ID ?? '').trim();
  if (OBJECT_ID.test(assignmentId)) settings.assignmentId = assignmentId.toLowerCase();
  else if (assignmentId) issues.push('FREE_TRIAL_ASSIGNMENT_ID');
  return { settings, issues };
}

const freeTrialOn = (env = process.env) => env.FREE_TRIAL_ENABLED === 'true' && Boolean(readSettings(env).settings.assignmentId);

module.exports = { CONSENT_VERSION, KEEP_CONSENT_VERSION, keepRecord, freeTrialOn, readSettings };
