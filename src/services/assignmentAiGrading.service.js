'use strict';
// AI grading settings of one Writing (essay) or Speaking assignment: strictness and the detailed checks. They used to be one set per teacher
// (User.aiConfig, the profile's "AI Intelligence" tab); each assignment now stores its own (Assignment.aiGrading).
// - Reading (grading, freshness, teacher pages): the assignment's own settings. An essay assignment made before the move that the migration
//   (scripts/migrateAssignmentAiGrading.js) has not reached yet still uses its teacher's profile settings, so grading is unchanged until it runs.
//   A speaking assignment never read the profile: without its own settings it uses the defaults.
// - Fact checking is not available ("Coming soon"): it is always false, whatever is stored or sent.
// - Saving: only teachers on the pro plan (monthly or annual), and admins, may CHANGE the settings. Anyone may save the settings an assignment
//   already has (edit and duplicate of an assignment with custom settings keep working after a downgrade).
// - A change is used by new grading. It never marks an existing result out of date by itself (canonicalResultState ignores the policy hash);
//   the teacher may choose to re-evaluate results graded with older settings (settingsReevaluation.service.js).
const { normalizeTeacherEvaluationPolicy } = require('./teacherEvaluationPolicy.service');

const STRICTNESS = Object.freeze(['friendly', 'balanced', 'strict']);
const DEFAULT_AI_GRADING = Object.freeze({ strictness: 'balanced',
  checks: Object.freeze({ grammarSpelling: true, coherenceLogic: true, factChecking: false }) });
const PRO_REQUIRED_MESSAGE = 'Custom AI grading settings need the Pro plan. Upgrade to change them.';

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

/** True for the assignment types that are graded by AI: Writing (essay, also the old records without a type) and Speaking. */
function appliesTo(assignment) {
  const type = assignment?.resourceType;
  return !type || type === 'essay' || type === 'speaking';
}

/** A frozen, complete settings object; fact checking forced off. */
function normalize(value) {
  const policy = normalizeTeacherEvaluationPolicy(value || {});
  return Object.freeze({ strictness: policy.strictness, checks: Object.freeze({ grammarSpelling: policy.checks.grammarSpelling,
    coherenceLogic: policy.checks.coherenceLogic, factChecking: false }) });
}

function hasOwnSettings(assignment) {
  const stored = assignment?.aiGrading;
  return Boolean(stored && typeof stored === 'object' && STRICTNESS.includes(stored.strictness));
}

/**
 * The settings a new grading run of this assignment uses. `teacherAiConfig`: the owner's profile aiConfig, read only for an essay assignment
 * the migration has not reached yet.
 */
function settingsFor(assignment, teacherAiConfig = null) {
  if (hasOwnSettings(assignment)) return normalize(assignment.aiGrading.toObject?.() || assignment.aiGrading);
  if (assignment?.resourceType === 'speaking') return DEFAULT_AI_GRADING;
  return normalize(teacherAiConfig && typeof teacherAiConfig === 'object' ? teacherAiConfig : {});
}

/** Loads the owner's profile settings only when they are needed (an essay assignment without its own settings). */
async function loadSettingsFor(assignment) {
  if (hasOwnSettings(assignment) || assignment?.resourceType === 'speaking' || !assignment?.teacher) return settingsFor(assignment);
  const User = require('../models/user.model');
  const teacher = await User.findById(assignment.teacher._id || assignment.teacher).select('aiConfig').lean();
  return settingsFor(assignment, teacher?.aiConfig);
}

function isDefault(settings) {
  return equal(settings, DEFAULT_AI_GRADING);
}

function equal(a, b) {
  const x = normalize(a); const y = normalize(b);
  return x.strictness === y.strictness && x.checks.grammarSpelling === y.checks.grammarSpelling
    && x.checks.coherenceLogic === y.checks.coherenceLogic;
}

/**
 * Validates a request body value strictly: { strictness, checks: { grammarSpelling, coherenceLogic, factChecking? } }. Every field is
 * required except factChecking, which may only be false. Throws a 400 error; returns the normalised settings.
 */
function parse(value) {
  const invalid = (message) => httpError(400, 'AI_GRADING_INVALID', message);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('aiGrading must be an object');
  const extra = Object.keys(value).filter(key => !['strictness', 'checks'].includes(key));
  if (extra.length) throw invalid('aiGrading has unknown fields');
  if (!STRICTNESS.includes(value.strictness)) throw invalid('aiGrading.strictness must be friendly, balanced or strict');
  const checks = value.checks;
  if (!checks || typeof checks !== 'object' || Array.isArray(checks)) throw invalid('aiGrading.checks must be an object');
  if (Object.keys(checks).some(key => !['grammarSpelling', 'coherenceLogic', 'factChecking'].includes(key))) throw invalid('aiGrading.checks has unknown fields');
  for (const key of ['grammarSpelling', 'coherenceLogic']) {
    if (typeof checks[key] !== 'boolean') throw invalid(`aiGrading.checks.${key} must be true or false`);
  }
  if (typeof checks.factChecking !== 'undefined' && checks.factChecking !== false) throw invalid('Fact checking is not available yet');
  return normalize(value);
}

/** Pro plan (monthly or annual) or an admin. Uses the same plan resolution as GET /api/subscription/me. */
async function canCustomize(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role !== 'teacher') return false;
  const { ensureActivePlan } = require('../middlewares/usage.middleware');
  const { adminTier } = require('./planBilling.service');
  const plan = await ensureActivePlan(user);
  return adminTier(plan?.slug) === 'pro';
}

/** Throws 403 AI_GRADING_PRO_REQUIRED when `next` differs from `current` and the user may not customise. */
async function assertMaySave(user, { current, next }) {
  if (equal(current, next)) return;
  if (!(await canCustomize(user))) throw httpError(403, 'AI_GRADING_PRO_REQUIRED', PRO_REQUIRED_MESSAGE);
}

/** A plain copy for storing on an assignment. */
function toStored(settings) {
  const s = normalize(settings);
  return { strictness: s.strictness, checks: { ...s.checks } };
}

module.exports = { STRICTNESS, DEFAULT_AI_GRADING, PRO_REQUIRED_MESSAGE, appliesTo, normalize, hasOwnSettings, settingsFor, loadSettingsFor,
  isDefault, equal, parse, canCustomize, assertMaySave, toStored };
