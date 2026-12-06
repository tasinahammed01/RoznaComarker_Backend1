'use strict';
// What the teacher's similarity panel receives (teacher only: students and guests never reach these routes). Percentages are computed here,
// on every read, from the stored sources and exclusions (overall.js). Internal sources are decided now, not when the check ran:
//   - in the viewer's own class (the other essay's class is still the viewer's): label, percentage, matched passages, and a link to open it;
//   - anywhere else: the label and the percentage only (never its text, id, student or teacher);
//   - an essay that no longer exists: "A submission that was removed".
// Every source carries origin: web, repository, removed, same_student, own_class or other_class (never a teacher's identity).
// Provider names appear only in the audit block; external failure reasons are generic.
const crypto = require('crypto');
const Submission = require('../../models/Submission');
const Class = require('../../models/class.model');
const { readSettings } = require('./policy');
const { getProvider, NOT_COMPARED_REASONS } = require('./provider');
const { computeView, withMinWords } = require('./overall');

const REMOVED = 'A submission that was removed';
const MAX_VIEW_MIN_MATCH_WORDS = 50;
const SAME_STUDENT = 'Same student, another assignment';
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

const GENERIC_REASONS = Object.freeze({ daily_spend_reached: 'daily_spend_reached', too_short: 'too_short', submission_unavailable: 'submission_unavailable',
  out_of_credits: 'out_of_credits', service_unavailable: 'service_unavailable', partial_results: 'partial_results',
  too_long_for_internet: 'too_long_for_internet', monthly_credits_reached: 'monthly_credits_reached', reused_unchanged_text: 'reused_unchanged_text',
  timeout: 'service_unavailable', network: 'service_unavailable', rate_limited: 'service_unavailable', bad_response: 'service_unavailable' });
const genericReason = code => (code ? GENERIC_REASONS[code] || (/^http_5\d\d$/u.test(code) ? 'service_unavailable' : 'service_error') : null);

async function internalVisibility(sources, viewerId) {
  const ids = sources.filter(s => s.kind === 'internal' && s.refSubmissionId).map(s => s.refSubmissionId);
  if (!ids.length) return new Map();
  const subs = await Submission.find({ _id: { $in: ids } }).select('class assignment student submissionMode').lean();
  const classes = await Class.find({ _id: { $in: [...new Set(subs.map(s => String(s.class)))] } }).select('teacher').lean();
  const teacherOf = new Map(classes.map(c => [String(c._id), String(c.teacher)]));
  return new Map(subs.map(s => [String(s._id), { own: teacherOf.get(String(s.class)) === String(viewerId), sub: s }]));
}

/**
 * The panel before any check: { state: 'none', eligible, reason, wordCount, checksLeftToday, checksLeftForSubmission, externalAvailable,
 * noticeShown, confirmationNeeded }. confirmationNeeded: an external provider is configured but the essay has no notice, so the internet
 * check runs only if the teacher confirms permission. textOrigin: 'ocr' (a transcription whose reading errors can hide internet matches: the
 * teacher page says so) or 'exact' (a confirmed exact transcript).
 */
function emptyView({ essay, checksLeftToday, settings, used, noticeShown, env }) {
  const provider = getProvider(env);
  const configured = Boolean(provider && provider.isConfigured(env, settings));
  return { state: 'none', eligible: essay.eligible && essay.tokens.length <= settings.maxWords,
    reason: !essay.tokens.length ? 'no_text' : !essay.eligible ? 'transcript_not_confirmed' : essay.tokens.length > settings.maxWords ? 'too_long' : null,
    wordCount: essay.tokens.length, checksLeftToday, checksLeftForSubmission: Math.max(0, settings.checksPerSubmission - used),
    externalAvailable: configured && noticeShown, noticeShown, confirmationNeeded: configured && !noticeShown,
    textOrigin: ['ocr', 'exact'].includes(essay.origin) ? essay.origin : null };
}

/** The minimum matched run the check itself used (older reports: the current setting). */
const checkMinOf = (report, settings) => report?.settings?.minMatchWords ?? settings.minMatchWords;
/** The minimum in use: the teacher's when set, never below the check's (shorter runs were never stored). */
const viewMinOf = (report, settings) => Math.max(checkMinOf(report, settings), Number.isInteger(report?.viewMinMatchWords) ? report.viewMinMatchWords : 0);

/**
 * The live figures of a report on the essay's words, exactly as the teacher sees them: the teacher's exclusions and minimum words applied
 * on read. The teacher view and the student / guest percentage both use it, so they always agree.
 */
function liveFigures(report, essay, settings) {
  // the matched runs shorter than the teacher's minimum drop out of the percentages, the highlights and the passages alike
  const checkMin = checkMinOf(report, settings);
  const viewMin = viewMinOf(report, settings);
  const stored = viewMin > checkMin ? withMinWords(report.sources || [], viewMin) : (report.sources || []);
  return { checkMin, viewMin, stored, computed: computeView(stored, essay.tokens) };
}

/** The full report for its owning teacher. */
async function teacherView({ report, essay, viewerId, checksLeftToday, noticeShown, env = process.env }) {
  const { settings } = readSettings(env);
  const used = report?.checks?.length || 0;
  if (!report) return emptyView({ essay, checksLeftToday, settings, used, noticeShown, env });
  const base = emptyView({ essay, checksLeftToday, settings, used, noticeShown, env });
  const visibility = await internalVisibility(report.sources || [], viewerId);
  const { checkMin, viewMin, stored, computed } = liveFigures(report, essay, settings);
  const sources = computed.sources.map(row => {
    const source = stored.find(s => s.sourceId === row.sourceId);
    // percent and words: the source's OWN match (sources may overlap; the overall above is the union, each word once). Every counted source
    // has a number; sameAs: the number of the source whose highlight shows its words when it has none of its own; alsoIn: sources sharing words.
    // origin: what kind of source this is, for the type line under its name. Internal: removed, same_student, own_class (one of the viewer's
    // classes) or other_class (another teacher's class: never who). Decided here, on read, like the rest of what an internal source shows.
    const out = { sourceId: row.sourceId, number: row.rank, kind: source.kind, origin: source.kind === 'internal' ? 'removed' : source.kind, label: source.label,
      percent: row.ownPercent, words: row.rank ? row.ownWords : 0, excluded: row.excluded, compared: row.compared };
    if (row.rank) { out.sameAs = row.sameAs; out.alsoIn = row.alsoIn; }
    if (!row.compared && Number.isFinite(source.approxWords)) out.approxWords = source.approxWords;
    if (!row.compared && NOT_COMPARED_REASONS.includes(source.notComparedReason)) out.notComparedReason = source.notComparedReason;
    const spans = (source.spans || []).map(sp => ({ start: sp.start, end: sp.end }));
    if (source.kind !== 'internal') {
      if (source.title) out.title = source.title;
      if (source.url) out.url = source.url;
      if (source.viewUrl) out.viewUrl = source.viewUrl;
      if (spans.length) out.spans = spans;
      return out;
    }
    const seen = visibility.get(String(source.refSubmissionId));
    if (!seen) { out.label = REMOVED; return out; }
    out.origin = source.sameStudent ? 'same_student' : seen.own ? 'own_class' : 'other_class';
    if (source.sameStudent) out.label = SAME_STUDENT;
    if (seen.own) {
      if (spans.length) out.spans = spans;
      if (seen.sub.submissionMode !== 'guest' && seen.sub.student) {
        out.open = { studentId: String(seen.sub.student), classId: String(seen.sub.class), assignmentId: String(seen.sub.assignment), submissionId: String(seen.sub._id) };
      }
    }
    return out;
  });
  // ranked sources by number, then the rest in source order
  sources.sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity));   // stable: the rest keep their order
  const audit = report.providerAudit || {};
  return { ...base, state: report.status, revision: report.revision, checkedAt: report.completedAt || null,
    outdated: Boolean(report.text?.sha256) && report.text.sha256 !== sha256(essay.text),
    text: essay.text, totalWords: computed.totalWords, matchedWords: computed.matchedWords, overallPercent: computed.overallPercent,
    external: { state: report.external?.state || 'skipped', reason: genericReason(report.external?.reason) },
    settings: { excludeQuotes: report.settings?.excludeQuotes ?? settings.excludeQuotes, minMatchWords: checkMin, viewMinMatchWords: viewMin },
    sources, highlights: computed.highlights, studentVisible: report.studentVisible === true,
    audit: { provider: audit.provider || null, units: audit.units ?? null, costUsd: audit.costUsd ?? null, resultCount: audit.resultCount ?? null },
    ...(report.status === 'failed' ? { failed: { reason: genericReason(report.errorCode) } } : {}) };
}

module.exports = { teacherView, emptyView, liveFigures, genericReason, checkMinOf, REMOVED, SAME_STUDENT, MAX_VIEW_MIN_MATCH_WORDS };
