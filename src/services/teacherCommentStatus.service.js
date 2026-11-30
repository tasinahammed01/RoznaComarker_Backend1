'use strict';
// What the owning teacher's page may truthfully say about "Submit Comment to Student". Pure; teacher only (never in a student or guest response).
//   { state, text, at, draftNumber, currentDraftNumber, revision, onStudentPage }
//   state  submitted  the stored comment with its recorded date (teacherCommentsUpdatedAt: only Submit writes it, so it is the LAST submit)
//          undated    text the student can get without a recorded submit date: an old record, or the older text or old AI text that is served
//                     when the record has no comment field. Not "not submitted": the student can already read it. No date is invented
//          cleared    no text, with the date it was last saved empty (there may never have been a comment before)
//          none       no text and no date
//   text           what the student gets now (teacherComments.service resolveTeacherComments, the rule every reader uses)
//   draftNumber    the draft it was submitted for; null when not recorded (older records)
//   revision       goes up with each change (0 for older records): a save from a page that has not seen the latest one is refused
//   onStudentPage  whether the student's page shows it now: not while marking runs or after it failed. The comment itself is not private then
//                  (the API already returns it), so this never means "not submitted"
const { resolveTeacherComments, hasOwn } = require('./teacherComments.service');

/** The student page's own rule (my-submission-page, aiFeedbackState). */
const HIDDEN_WHILE = new Set(['pending', 'processing', 'failed', 'blocked']);

/** feedback: the stored record read with REVISION_FIELDS (lean), or null; evaluationStatus: from the canonical result state. */
function teacherCommentStatus({ feedback, legacyFeedback, submission, evaluationStatus }) {
  const text = resolveTeacherComments({ submissionFeedback: feedback, legacyFeedback }).trim();
  const recorded = hasOwn(feedback, 'teacherComments') && feedback.teacherCommentsUpdatedAt ? new Date(feedback.teacherCommentsUpdatedAt).toISOString() : null;
  const state = text ? (recorded ? 'submitted' : 'undated') : (recorded ? 'cleared' : 'none');
  return { state, text, at: recorded, draftNumber: recorded ? feedback.teacherCommentsDraftNumber ?? null : null,
    currentDraftNumber: Math.max(1, Number(submission?.draftNumber) || 1), revision: Number(feedback?.teacherCommentsRevision) || 0,
    onStudentPage: Boolean(text) && !HIDDEN_WHILE.has(evaluationStatus) };
}

const REVISION_FIELDS = '+teacherCommentsRevision +teacherCommentsDraftNumber';

module.exports = { teacherCommentStatus, REVISION_FIELDS };
