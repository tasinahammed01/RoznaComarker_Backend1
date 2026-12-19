'use strict';
// What a visitor sees of a finished free trial: the marked part of the text with its corrections, how many words there are, and what is
// locked. Built field by field. The score and the feedback are not read here at all, so they cannot be in the answer.
const Assignment = require('../models/assignment.model');
const Submission = require('../models/Submission');
const { suggestionsHidden } = require('./assignmentAccessPolicy.service');
const { loadStudentCorrectionView } = require('./studentCorrectionView.service');
const { withholdSuggestions } = require('./suggestionWithholding.service');

const FIELDS = ['symbol', 'symbolLabel', 'category', 'quotedText', 'suggestedText', 'message', 'startChar', 'endChar'];

/** The locked result, or null when this is not a finished trial. */
async function lockedResult(submissionId) {
  const submission = await Submission.findOne({ _id: submissionId, freeTrial: true, assessmentStatus: 'complete' }).lean();
  if (!submission?.trialWords || typeof submission.sourceTranscriptExact !== 'string') return null;
  const assignment = await Assignment.findById(submission.assignment).select('hideSuggestionsFromStudents').lean();
  const exact = submission.sourceTranscriptExact, { total, shown } = submission.trialWords, locked = Math.max(0, total - shown);
  const view = await loadStudentCorrectionView(submission);
  const corrections = view.corrections.filter(item => item.quotedText && exact.slice(item.startChar, item.endChar) === item.quotedText)
    .map(item => Object.fromEntries(FIELDS.filter(key => item[key] !== undefined).map(key => [key, item[key]])))
    .sort((a, b) => a.startChar - b.startChar);
  return {
    text: exact.replace(/\f/gu, '\n'), // same length, so every position stays right
    corrections: suggestionsHidden(assignment) ? withholdSuggestions({ corrections }).corrections : corrections,
    correctionsAvailable: submission.semanticStatus !== 'failed',
    words: { total, shown, locked, label: locked ? `+${locked} more word${locked === 1 ? '' : 's'} locked` : null },
    locked: { score: true, feedback: true, words: locked > 0 }
  };
}

module.exports = { lockedResult };
