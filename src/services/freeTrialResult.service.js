'use strict';
// What a visitor sees of a finished free trial: the marked part of the text with its corrections, how many words there are, and what is
// locked. Built field by field. Of the evaluation, only its Grammar row is read (grammarCard); the overall score, the other rows and the
// detailed feedback are never read here, so they cannot be in the answer.
const Assignment = require('../models/assignment.model');
const File = require('../models/File');
const Submission = require('../models/Submission');
const SubmissionFeedback = require('../models/SubmissionFeedback');
const { MAX_PAGES } = require('../middlewares/freeTrialUpload.middleware');
const { suggestionsHidden } = require('./assignmentAccessPolicy.service');
const { loadStudentCorrectionView, studentPayload } = require('./studentCorrectionView.service');
const { withholdSuggestions } = require('./suggestionWithholding.service');
const { buildCanonicalSubmissionTranscript } = require('../utils/ocrTranscriptNormalizer');
const { buildCanonicalResultState } = require('./canonicalResultState.service');
const { unfinishedSentence } = require('./freeTrialText.service');

const FIELDS = ['symbol', 'symbolLabel', 'category', 'quotedText', 'suggestedText', 'message', 'startChar', 'endChar'];
/** Codes about a whole sentence or more (the legend's Fragment, Run-on, and the Content and Organization groups). */
const SENTENCE_CODES = new Set(['FRAG', 'RO']), SENTENCE_GROUPS = new Set(['CONTENT', 'ORGANIZATION']);

/**
 * Whether a correction comes from the cut, not from the writer: when the cut leaves the last shown sentence unfinished, a sentence-level
 * correction that reaches into that sentence, or a punctuation mark on its last word (the missing end of the sentence). Word-level marks
 * (spelling, word choice, agreement ...) are kept on every shown word.
 */
function fromTheCut(item, unfinished) {
  if (!unfinished || !(item.endChar > unfinished.start)) return false;
  const code = String(item.symbol || '').trim().toUpperCase(), group = String(item.category || '').trim().toUpperCase();
  return SENTENCE_CODES.has(code) || SENTENCE_GROUPS.has(group) || (code === 'P' && item.endChar > unfinished.lastWord);
}

/**
 * The one part of the AI-assisted Evaluation a guest sees: the Grammar row of this try's finished evaluation, as stored (score, maximum and
 * comment; the evaluation saw only the shown words, as the text is cut before marking), with the comment's issue count restated for the
 * corrections the guest gets (the student pages' rule, rubricForView: the score is never recomputed), and the number of words it is based
 * on. Nothing else of the evaluation is read or sent. Null when the evaluation is not finished, grammar scoring is off, or the row is empty.
 */
async function grammarCard(submissionId, corrections, words) {
  const feedback = await SubmissionFeedback.findOne({ submissionId }).select('evaluationStatus evaluationPolicy.checks rubricScores.GRAMMAR').lean();
  const item = feedback?.evaluationStatus === 'completed' && feedback.evaluationPolicy?.checks?.grammarSpelling !== false ? feedback.rubricScores?.GRAMMAR : null;
  if (!item || !Number.isFinite(item.score) || !(Number(item.maxScore) > 0) || typeof item.comment !== 'string' || !item.comment.trim()) return null;
  const count = corrections.filter(entry => String(entry.category || '').toUpperCase() === 'GRAMMAR').length;
  // Restated for the shown marks as on the student page (studentPayload rebuilds the count sentence); the score stays as stored.
  const { comment } = studentPayload({ rubricScores: { GRAMMAR: item } }, { changed: true, corrections: [], editedById: new Map(), statistics: { grammar: count } }).rubricScores.GRAMMAR;
  return { grammar: { score: item.score, maxScore: item.maxScore, comment }, words };
}

/** A stored box (percent corners of the picture) as the photo view draws it (percent corner and size), or null. */
function boxOf(bbox) {
  const [x0, y0, x1, y1] = ['x0', 'y0', 'x1', 'y1'].map(key => Number(bbox?.[key]));
  return [x0, y0, x1, y1].every(Number.isFinite) && x0 >= 0 && y0 >= 0 && x1 > x0 && y1 > y0 && x1 <= 100 && y1 <= 100
    ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/** How many pages the uploaded file has: a photo one, a PDF as many as its page pictures (never more than a free try takes). */
async function pageCount(fileId) {
  const file = await File.findById(fileId).select('filename').lean();
  if (!/\.pdf$/iu.test(file?.filename || '')) return 1;
  const picture = await File.findOne({ sourceFileId: fileId }).select('sourcePageCount').lean();
  return Math.min(MAX_PAGES, Math.max(1, Number(picture?.sourcePageCount) || 1));
}

/**
 * The visitor's own photo, page by page, for marks on the shown words: each page's size, and the shown words with their positions, named
 * w1, w2 ... in reading order. Only words that are exactly the shown text at their place are used (the exact transcript checks it), so a
 * word after the cut can never be here. A page after the cut is only listed, as locked. Nothing names a file, a picture or the reading.
 */
async function photoOf(submission, exact) {
  const canonical = buildCanonicalSubmissionTranscript(submission);
  const spans = canonical?.text === exact ? canonical.wordSpans : [];
  const words = spans.map((span, index) => ({ id: `w${index + 1}`, page: Number(span.page) || 1, text: exact.slice(span.start, span.end),
    bbox: boxOf(span.bbox), separatorBefore: String(span.separatorBefore ?? '').replace(/\f/gu, '\n') }));
  const stored = new Map((submission.ocrPages || []).map(page => [Number(page.pageNumber) || 1, page]));
  const pages = [];
  for (let number = 1; number <= await pageCount(submission.file); number += 1) {
    const page = stored.get(number);
    pages.push(page ? { page: number, width: Number(page.ocrImageWidth || page.width) || null, height: Number(page.ocrImageHeight || page.height) || null,
      locked: false } : { page: number, locked: true });
  }
  return { photo: { status: words.some(word => word.bbox) ? 'ready' : 'unavailable', pages, words }, spans };
}

/** The locked result, or null when this is not a finished trial. */
async function lockedResult(submissionId) {
  const submission = await Submission.findOne({ _id: submissionId, freeTrial: true, assessmentStatus: 'complete' }).lean();
  if (!submission?.trialWords || typeof submission.sourceTranscriptExact !== 'string') return null;
  const assignment = await Assignment.findById(submission.assignment).select('hideSuggestionsFromStudents').lean();
  const exact = submission.sourceTranscriptExact, { total, shown } = submission.trialWords, locked = Math.max(0, total - shown);
  const view = await loadStudentCorrectionView(submission);
  const { photo, spans } = await photoOf(submission, exact);
  // A correction names the shown words it covers, by their names in the photo.
  const wordIdsOf = item => spans.map((span, index) => (span.start < item.endChar && span.end > item.startChar ? `w${index + 1}` : null)).filter(Boolean);
  const unfinished = unfinishedSentence(exact, locked);
  const corrections = view.corrections.filter(item => item.quotedText && exact.slice(item.startChar, item.endChar) === item.quotedText && !fromTheCut(item, unfinished))
    .map(item => ({ ...Object.fromEntries(FIELDS.filter(key => item[key] !== undefined).map(key => [key, item[key]])), wordIds: wordIdsOf(item) }))
    .sort((a, b) => a.startChar - b.startChar);
  return {
    text: exact.replace(/\f/gu, '\n'), // same length, so every position stays right
    corrections: suggestionsHidden(assignment) ? withholdSuggestions({ corrections }).corrections : corrections,
    correctionsAvailable: submission.semanticStatus !== 'failed',
    words: { total, shown, locked, label: locked ? `+${locked} more word${locked === 1 ? '' : 's'} locked` : null },
    locked: { score: true, feedback: true, words: locked > 0 },
    evaluation: await grammarCard(submission._id, corrections, shown),
    photo
  };
}

/**
 * While a try is marked: the stage the real result page would show for this submission (submissionProgress.resultProgress, from the
 * same state), as only its stage, percent and sentence. Null when the real page would not say "processing" (a failed or finished
 * stage while the try may still be retried): then the visitor is told only that it is processing.
 */
async function trialProgress(submissionId) {
  const submission = await Submission.findById(submissionId).lean();
  if (!submission) return null;
  const feedback = await SubmissionFeedback.findOne({ submissionId: submission._id }).lean();
  const progress = buildCanonicalResultState({ submission, feedback }).processingProgress;
  if (progress?.status !== 'processing') return null;
  return { stage: progress.stage, percent: progress.percent, message: progress.message };
}

module.exports = { lockedResult, trialProgress };
