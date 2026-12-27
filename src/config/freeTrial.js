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
// v3: the same two, now saying that the whole text is sent to be checked once and the full result is shown. Only a try kept with these words
// is checked in full by itself; one kept earlier needs a press on "Check my whole text" (FULL_CONSENT_VERSION), which is recorded as well.
const FULL_KEEP_VERSION = 'free-trial-keep-2027-01-v3', FULL_CONSENT_VERSION = 'free-trial-full-2027-01-v1';
// v3-preview: the banner for an account that used its full check on another try. It says that only the first part is shown, so these words never
// start a full check.
const KEEP_METHODS = Object.freeze({ account_button: 'free-trial-keep-2027-01-v2', banner: 'free-trial-keep-2027-01-v2',
  account_button_full: FULL_KEEP_VERSION, banner_full: FULL_KEEP_VERSION, banner_preview: 'free-trial-keep-2027-01-v3-preview' });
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
  ['maxWords', 'FREE_TRIAL_MAX_WORDS', 100, 20, 300], // the first part that is marked
  ['fullDailyCap', 'FREE_TRIAL_FULL_DAILY_CAP', 20, 0, 10000], // full checks of kept tries per day, for everyone together
  ['fullPracticeChecks', 'FREE_TRIAL_PRACTICE_CHECKS', 50, 0, 1000] // practice answers the AI checks for one kept try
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

/** The full check of kept tries. On with the free trial; FREE_TRIAL_FULL_ENABLED with any value but "true" turns only this off. */
const fullCheckOn = (env = process.env) => freeTrialOn(env) && ['', 'true'].includes(String(env.FREE_TRIAL_FULL_ENABLED ?? '').trim());

module.exports = { FULL_KEEP_VERSION, FULL_CONSENT_VERSION, fullCheckOn, CONSENT_VERSION, KEEP_CONSENT_VERSION, keepRecord, freeTrialOn, readSettings };
