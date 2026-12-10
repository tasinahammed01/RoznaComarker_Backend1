'use strict';
// "Hide error suggestions from students" (assignment.hideSuggestionsFromStudents, assignmentAccessPolicy suggestionsHidden).
// Applied on top of what the one builder (studentCorrectionView.service.js) already made for students and guests: this only removes.
// Kept out of the files the feedback-PDF cache fingerprint reads (assignmentReportPdfFingerprint.test.js), so cached PDFs stay valid.

// The correction id forms (studentCorrectionView.service.js CORRECTION_ID).
const CORRECTION_ID = /^(?:[a-z]+_[0-9a-f]{16}|teacher_[0-9a-f-]{36}|lt_\d+)$/;
// Lists that hold corrections or point to them: emptied whole. Other lists (feedback examples among them) lose their correction items.
const CORRECTION_LISTS = new Set(['corrections', 'writingCorrections', 'relatedCorrectionIds']);
// Only the correction field: holistic feedback's own 'suggestion' (content and organisation evidence) is other feedback and stays.
const SUGGESTION_KEYS = new Set(['suggestedText']);
const isCorrectionItem = item => (typeof item === 'string' && CORRECTION_ID.test(item))
  || (Boolean(item) && typeof item === 'object' && !Array.isArray(item) && (['suggestedText', 'correctionId'].some(k => k in item)
    || (typeof item.evidenceId === 'string' && item.evidenceId.startsWith('correction:'))));

/**
 * What a student or guest gets when the teacher hides error suggestions. Every correction and suggestion is withheld: correction lists are
 * emptied (the corrections, the related correction ids), any other list item that is a correction or quotes one is dropped (the feedback
 * examples quoting corrections), and any suggestedText field is removed. suggestionsHidden: true is added so the page can say so. Nothing is
 * restated: scores, rubric rows, counts and every other feedback text stay exactly as they are (unlike studentPayload, which restates counts
 * for teacher-hidden corrections). Fail closed: a new correction-shaped item anywhere in the payload is dropped, not passed on. Apply it
 * last, after studentPayload and the marks rule.
 */
function withholdSuggestions(payload) {
  if (payload == null || typeof payload !== 'object') return payload;
  const walk = (value, key) => {
    if (Array.isArray(value)) return CORRECTION_LISTS.has(key) ? [] : value.filter(item => !isCorrectionItem(item)).map(item => walk(item, key));
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) if (!SUGGESTION_KEYS.has(k)) out[k] = walk(v, k);
    return out;
  };
  // The payload as JSON, exactly what the response would carry (Mongoose documents and arrays hold references back to their parents).
  return { ...walk(JSON.parse(JSON.stringify(payload)), ''), suggestionsHidden: true };
}

/**
 * The feedback-PDF inputs of a student or guest whose assignment hides suggestions, for the unchanged builder (the cache key carries
 * hideSuggestions). The real student view is applied first (studentPayload restates counts for teacher-hidden corrections, as the web does),
 * then everything is withheld; the submission is a plain copy with no correction and no teacher overlay, so the builder draws none and its
 * own view of the copy changes nothing.
 */
async function hiddenSuggestionPdfInputs({ submission, submissionFeedback, feedback }) {
  const { loadStudentCorrectionView, studentPayload } = require('./studentCorrectionView.service');
  const view = await loadStudentCorrectionView(submission);
  const plain = typeof submission?.toObject === 'function' ? submission.toObject() : { ...(submission || {}) };
  const stored = submissionFeedback?.toObject ? submissionFeedback.toObject() : submissionFeedback;
  return {
    submission: { ...plain, writingCorrections: [], teacherAnnotations: null, ...(view.changed ? { correctionStatistics: view.statistics } : {}) },
    submissionFeedback: stored ? withholdSuggestions(studentPayload(stored, view)) : stored,
    feedback: feedback ? withholdSuggestions(feedback) : feedback
  };
}

module.exports = { withholdSuggestions, hiddenSuggestionPdfInputs };
