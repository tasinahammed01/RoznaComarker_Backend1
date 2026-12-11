'use strict';
// "Hide error suggestions from students" (assignment.hideSuggestionsFromStudents, assignmentAccessPolicy suggestionsHidden).
// Applied on top of what the one builder (studentCorrectionView.service.js) already made for students and guests: this only removes.
// Kept out of the files the feedback-PDF cache fingerprint reads (assignmentReportPdfFingerprint.test.js). When what it removes changes,
// raise HIDDEN_SUGGESTIONS_PDF_VERSION (submissionFeedbackPdfCache.service.js) so PDFs cached with the setting on are made again.

// The correction id forms (studentCorrectionView.service.js CORRECTION_ID).
const CORRECTION_ID = /^(?:[a-z]+_[0-9a-f]{16}|teacher_[0-9a-f-]{36}|lt_\d+)$/;

// ---- withholdSuggestions: what students and guests get (the marked errors stay, the replacement text goes) ----

// Replacement text, wherever it is: a correction's suggestedText, the suggestion of holistic (content and organisation) evidence and of
// rubric evidence, and a draft-comparison issue's suggestion and previousSuggestion.
const REPLACEMENT_KEYS = new Set(['suggestedText', 'suggestion', 'previousSuggestion']);
// A punctuation correction's target names the missing mark itself (visualTarget.anchors, renderTarget.anchors and textAnchors). Nothing
// draws it; the anchor (word, side, operation) stays so the mark is drawn at the same place.
const ANCHOR_LISTS = new Set(['anchors', 'textAnchors']);
/** The action step of a holistic area repeats its suggestion; it is replaced by this fixed sentence. */
const NEUTRAL_ACTION = 'Revise this part using the feedback above.';

// The two fixed message templates that write the fix into "What to improve" (only when the fix in the text is the correction's
// suggestedText). Free-text messages (AI explanations, teacher messages) are left as they are and may still contain the corrected word.
//   1. The handwriting spacing (SPC) and capital-letter (CAP) detector (handwritingMechanics/engine.js buildFinding): five wordings.
const DETECTOR_TEMPLATES = [
  [/^You wrote "(.+)"\. Write "(.+)"\.$/su, w => `You wrote "${w}". Check the spacing.`],
  [/^You wrote "(.+)"\. Write "(.+)" \(no space before the [a-z ]+\)\.$/su, w => `You wrote "${w}". Check the spacing.`],
  [/^You wrote "(.+)" in the middle of a sentence\. Use a small letter: "(.+)"\.$/su, w => `You wrote "${w}" in the middle of a sentence. Check the capital letters.`],
  [/^You wrote "(.+)" at the start of a sentence\. Use a capital letter: "(.+)"\.$/su, w => `You wrote "${w}" at the start of a sentence. Check the capital letters.`],
  [/^You wrote "(.+)"\. Use a capital letter: "(.+)"\.$/su, w => `You wrote "${w}". Check the capital letters.`]
];
//   2. Results made without AI explanations (compactCorrectionWire.service.js, before 2026-10-28): `${label}: ${suggestedText}`, cut at 240.
const LABEL_FIX = /^([^:\n]{1,80}): ([\s\S]+)$/u;
const LABEL_FIX_MAX = 240;

/** The message without the fix when it is one of the fixed templates above; otherwise the message unchanged. */
function neutralMessage(message, suggestedText) {
  const fix = typeof suggestedText === 'string' ? suggestedText.trim() : '';
  if (typeof message !== 'string' || !fix) return message;
  for (const [pattern, neutral] of DETECTOR_TEMPLATES) {
    const match = message.match(pattern);
    if (match && match[2] === fix) return neutral(match[1]);
  }
  const label = message.match(LABEL_FIX);
  if (label && (label[2] === fix || (message.length === LABEL_FIX_MAX && fix.startsWith(label[2])))) return `${label[1]}: Check the marked passage.`;
  return message;
}

/** A holistic area's explanation ends each evidence with ` Suggested: <suggestion>` (canonicalDetailedFeedback holisticExplanation). */
function withoutSuggestedSentences(explanation, evidence) {
  let text = explanation;
  for (const item of Array.isArray(evidence) ? evidence : []) {
    if (item && typeof item.suggestion === 'string' && item.suggestion) text = text.split(` Suggested: ${item.suggestion}`).join('');
  }
  return text;
}

// A scoring-audit group (rubricLanguageScoring.service.js scoringAudit) is keyed `${category}|${symbol}|${suggestedText, lower case}`.
// Its key becomes `${category}|${symbol}|${its number in the list}`: still distinct, without the fix (no page reads it).
const auditGroupKey = (item, index) => (item && typeof item === 'object' && typeof item.key === 'string' && item.key.split('|').length >= 3
  ? { ...item, key: `${item.key.split('|').slice(0, 2).join('|')}|${index + 1}` } : item);

function withoutReplacementText(value, key) {
  if (Array.isArray(value)) return (key === 'groups' ? value.map(auditGroupKey) : value).map(item => withoutReplacementText(item, key));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (REPLACEMENT_KEYS.has(k) || (k === 'punctuation' && ANCHOR_LISTS.has(key))) continue;
    out[k] = withoutReplacementText(v, k);
  }
  if (typeof value.message === 'string' && 'suggestedText' in value) out.message = neutralMessage(value.message, value.suggestedText);
  if (value.evidenceKind === 'holistic') {
    if (typeof value.explanation === 'string') out.explanation = withoutSuggestedSentences(value.explanation, value.holisticEvidence);
    if (typeof value.action === 'string') out.action = NEUTRAL_ACTION;
  }
  return out;
}

/**
 * What a student or guest gets when the teacher hides error suggestions: everything they get with the setting off (every correction
 * with its position, code, category, original text and "What to improve" message; counts, scores and all other feedback), minus the
 * replacement text: suggestedText; holistic and rubric-evidence suggestions and the "Suggested: ..." sentence of a holistic area (its
 * action step becomes NEUTRAL_ACTION); draft-comparison suggestions; the punctuation mark of a target anchor; the fix inside a scoring-audit
 * group key. A "What to improve" message in one of the two fixed templates that write the fix gets a neutral wording. suggestionsHidden: true is added so the page can say so.
 * Apply it last, after studentPayload and the marks rule.
 */
function withholdSuggestions(payload) {
  if (payload == null || typeof payload !== 'object') return payload;
  // The payload as JSON, exactly what the response would carry (Mongoose documents and arrays hold references back to their parents).
  return { ...withoutReplacementText(JSON.parse(JSON.stringify(payload)), ''), suggestionsHidden: true };
}

/** A list of corrections without their replacement text (the feedback PDF's corrections). */
const correctionsWithoutSuggestions = list => withoutReplacementText(JSON.parse(JSON.stringify(Array.isArray(list) ? list : [])), 'corrections');

// ---- withholdCorrections: what the practice generator reads (no correction at all, so no practice item can give an answer away) ----

// Lists that hold corrections or point to them: emptied whole. Other lists (feedback examples among them) lose their correction items.
const CORRECTION_LISTS = new Set(['corrections', 'writingCorrections', 'relatedCorrectionIds']);
const isCorrectionItem = item => (typeof item === 'string' && CORRECTION_ID.test(item))
  || (Boolean(item) && typeof item === 'object' && !Array.isArray(item) && (['suggestedText', 'correctionId'].some(k => k in item)
    || (typeof item.evidenceId === 'string' && item.evidenceId.startsWith('correction:'))));

/**
 * The practice generator's input when the teacher hides error suggestions: correction lists emptied, any other list item that is a
 * correction or quotes one dropped (the feedback examples), then every replacement text removed as for students (withholdSuggestions).
 * Fail closed: a new correction-shaped item anywhere in the payload is dropped, not passed on.
 */
function withholdCorrections(payload) {
  if (payload == null || typeof payload !== 'object') return payload;
  const walk = (value, key) => {
    if (Array.isArray(value)) return CORRECTION_LISTS.has(key) ? [] : value.filter(item => !isCorrectionItem(item)).map(item => walk(item, key));
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = walk(v, k);
    return out;
  };
  return withholdSuggestions(walk(JSON.parse(JSON.stringify(payload)), ''));
}

/**
 * The feedback-PDF inputs of a student or guest whose assignment hides suggestions, for the unchanged builder (the cache key carries
 * hideSuggestions). The real student view is applied first (the visible corrections, teacher edits included; studentPayload restates
 * counts for teacher-hidden corrections, as the web does); the submission is a plain copy holding those corrections without their
 * replacement text and no teacher overlay, so the builder draws every marked error and its own view of the copy changes nothing.
 */
async function hiddenSuggestionPdfInputs({ submission, submissionFeedback, feedback }) {
  const { loadStudentCorrectionView, studentPayload } = require('./studentCorrectionView.service');
  const view = await loadStudentCorrectionView(submission);
  const plain = typeof submission?.toObject === 'function' ? submission.toObject() : { ...(submission || {}) };
  const stored = submissionFeedback?.toObject ? submissionFeedback.toObject() : submissionFeedback;
  return {
    submission: { ...plain, writingCorrections: correctionsWithoutSuggestions(view.corrections), teacherAnnotations: null,
      ...(view.changed ? { correctionStatistics: view.statistics } : {}) },
    submissionFeedback: stored ? withholdSuggestions(studentPayload(stored, view)) : stored,
    feedback: feedback ? withholdSuggestions(feedback) : feedback
  };
}

module.exports = { withholdSuggestions, withholdCorrections, hiddenSuggestionPdfInputs, neutralMessage, NEUTRAL_ACTION };
