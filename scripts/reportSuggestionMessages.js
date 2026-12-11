'use strict';
// Read-only totals: how many "What to improve" messages of stored corrections write their own fix (the suggested correction) into the
// text. When a teacher hides error suggestions (assignment.hideSuggestionsFromStudents), students still see these messages:
// suggestionWithholding.service.js rewrites only the two fixed templates (the handwriting spacing and capital-letter detector, and the older
// "Label: fix" format); free-text messages (AI explanations, teacher-written messages) are shown as stored.
// Prints whole numbers only: no names, emails, titles, ids or text. No writes; safe to run any number of times.
//   npm run --silent report:suggestion-messages
//
// For every correction with a suggestion (essays and speaking, current drafts, as stored; the teacher's own edited and added corrections
// separately), exactly one of:
//   detectorTemplate       the detector's fixed wording: rewritten for students when hidden
//   labelFixFormat         "Label: fix" (results made without AI explanations): rewritten for students when hidden
//   freeTextContainsFix    any other message that contains the suggestion as whole words (case and spacing ignored): shown as is
//   freeTextWithoutFix     any other message: nothing to hide
//   noMessage              an empty message
// Counts are of POSSIBLE cases: a short suggestion ("a", "the") can be inside a message by chance. The same totals are also given for
// the assignments that hide suggestions today.
const mongoose = require('mongoose');
const { neutralMessage } = require('../src/services/suggestionWithholding.service');

const MAX_TIME_MS = 120000;
const BATCH = 200;

const emptyTally = () => ({ withSuggestion: 0, detectorTemplate: 0, labelFixFormat: 0, freeTextContainsFix: 0, freeTextWithoutFix: 0, noMessage: 0 });
const squash = value => String(value || '').normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
// The fix as whole words ("a" is not found in "article").
const containsFix = (text, fix) => new RegExp(`(?<![\\p{L}\\p{N}])${squash(fix).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(squash(text));

/** The group of one correction-like value ({ message, suggestedText }), or null when it has no suggestion. */
function classify({ message, suggestedText } = {}) {
  const fix = typeof suggestedText === 'string' ? suggestedText.trim() : '';
  if (!fix) return null;
  const text = typeof message === 'string' ? message : '';
  if (!text.trim()) return 'noMessage';
  const neutral = neutralMessage(text, fix);
  if (neutral !== text) return neutral.startsWith('You wrote "') ? 'detectorTemplate' : 'labelFixFormat';
  return containsFix(text, fix) ? 'freeTextContainsFix' : 'freeTextWithoutFix';
}

/** Where a stored correction comes from. Teacher edits and additions live in the overlay (teacherAnnotations), counted apart. */
const origin = correction => (String(correction?.id || '').startsWith('lt_') ? 'languageTool' : 'ai');

const add = (tally, group) => { if (!group) return; tally.withSuggestion += 1; tally[group] += 1; };

/** Documents in batches, with only the named fields. */
async function* documents(Model, filter, fields) {
  for await (const doc of Model.find(filter).select(fields).lean().maxTimeMS(MAX_TIME_MS).cursor({ batchSize: BATCH })) yield doc;
}

/** The totals, on the connected mongoose instance. */
async function reportSuggestionMessages() {
  const Submission = require('../src/models/Submission');
  const Assignment = require('../src/models/assignment.model');
  const hiding = new Set((await Assignment.find({ hideSuggestionsFromStudents: true }).select('_id').lean().maxTimeMS(MAX_TIME_MS)).map(a => String(a._id)));
  const scope = () => ({ ai: emptyTally(), languageTool: emptyTally(), teacher: emptyTally() });
  const report = { assignmentsHidingSuggestions: hiding.size, submissions: { essay: 0, speaking: 0 },
    all: { essay: scope(), speaking: scope() }, hidingSuggestions: { essay: scope(), speaking: scope() } };
  const fields = 'sourceKind assignment writingCorrections.id writingCorrections.message writingCorrections.suggestedText '
    + 'teacherAnnotations.entries.status teacherAnnotations.entries.value.message teacherAnnotations.entries.value.suggestedText';
  for await (const doc of documents(Submission, {}, fields)) {
    const kind = doc.sourceKind === 'audio' ? 'speaking' : 'essay';
    report.submissions[kind] += 1;
    const targets = [report.all[kind], ...(hiding.has(String(doc.assignment)) ? [report.hidingSuggestions[kind]] : [])];
    for (const correction of Array.isArray(doc.writingCorrections) ? doc.writingCorrections : []) {
      const group = classify(correction || {});
      for (const target of targets) add(target[origin(correction)], group);
    }
    const entries = Array.isArray(doc.teacherAnnotations?.entries) ? doc.teacherAnnotations.entries : [];
    for (const entry of entries) {
      if (!entry || entry.status === 'hidden' || entry.status === 'archived' || entry.status === 'rejected' || !entry.value) continue;
      const group = classify(entry.value);
      for (const target of targets) add(target.teacher, group);
    }
  }
  return report;
}

async function main() {
  require('dotenv').config({ quiet: true });
  if (!process.env.MONGO_URI) { console.error('Suggestion message report failed: MONGO_URI is not set'); process.exitCode = 1; return; }
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    console.log(JSON.stringify(await reportSuggestionMessages(), null, 2));
  } finally { await mongoose.disconnect(); }
}
// The error type only: a message can hold the database address or stored text.
if (require.main === module) main().catch(error => { console.error(`Suggestion message report failed: ${error.name}`); process.exitCode = 1; });

module.exports = { main, reportSuggestionMessages, classify };
