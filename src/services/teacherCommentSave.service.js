'use strict';
// Saves the comment for the student ("Submit Comment to Student"; an empty text clears it). Only the teacherComments* fields are written.
//   requestId  the same id again is the same save (a retry after a lost answer, a double click): one change, whatever is stored now is answered
//   revision   teacherCommentsRevision as the page last saw it (missing = 0). The write itself requires it, so a page that is behind is refused
//              (409) and never overwrites a newer comment. Without one (the page as it was before this change) the latest revision is used
//   unchanged  the stored text with a recorded date: nothing is written, its date and draft stay. Text without a date (an old record, old AI
//              text) is written, so its first submit is recorded
// Text, date, draft number, revision and request are one write. Requests keep a hash, never the text; nothing here logs the text.
const crypto = require('crypto');
const SubmissionFeedback = require('../models/SubmissionFeedback');
const { hasOwn } = require('./teacherComments.service');

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const REQUESTS_KEPT = 20;
const ATTEMPTS = 5;
const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const comparable = text => String(text ?? '').replace(/\r\n?/g, '\n').trim();
const conflict = () => fail(409, 'TEACHER_COMMENTS_REVISION_CONFLICT', 'This comment was changed meanwhile. The latest version has been loaded.');

/** Both or neither (neither: the older page). Throws a 400 otherwise. */
function readVersion({ revision, requestId }) {
  if (revision === undefined && requestId === undefined) return { revision: null, requestId: null };
  if (!Number.isSafeInteger(revision) || revision < 0 || typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) {
    throw fail(400, 'TEACHER_COMMENTS_INVALID_REQUEST', 'revision and requestId are both required and must be valid');
  }
  return { revision, requestId };
}

/** Saves `text` (already trimmed and length-checked). Resolves when it is stored (or was already); throws { statusCode, code } otherwise. */
async function saveTeacherComments({ submission, teacherId, text, revision = null, requestId = null, now = () => new Date() }) {
  const requestHash = crypto.createHash('sha256').update(JSON.stringify([String(submission._id), String(teacherId), text])).digest('hex');
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const current = await SubmissionFeedback.findOne({ submissionId: submission._id })
      .select('teacherComments teacherCommentsUpdatedAt +teacherCommentsRevision +teacherCommentsRequests').lean();
    const prior = requestId && current?.teacherCommentsRequests?.find(item => item.requestId === requestId);
    if (prior) {
      if (prior.requestHash !== requestHash) throw fail(409, 'TEACHER_COMMENTS_REQUEST_REUSED', 'This request was already used for another comment.');
      return;
    }
    const stored = Number(current?.teacherCommentsRevision) || 0;
    if (revision !== null && revision !== stored) throw conflict();
    if (hasOwn(current, 'teacherComments') && current.teacherCommentsUpdatedAt && comparable(current.teacherComments) === comparable(text)) return;

    const update = {
      $set: { teacherComments: text, teacherCommentsUpdatedAt: now(), teacherCommentsUpdatedBy: teacherId,
        teacherCommentsDraftNumber: Math.max(1, Number(submission.draftNumber) || 1), teacherCommentsRevision: stored + 1 },
      ...(requestId ? { $push: { teacherCommentsRequests: { $each: [{ requestId, requestHash }], $slice: -REQUESTS_KEPT } } } : {})
    };
    if (current) {
      const sameRevision = stored ? { teacherCommentsRevision: stored } : { $or: [{ teacherCommentsRevision: 0 }, { teacherCommentsRevision: { $exists: false } }] };
      const saved = await SubmissionFeedback.updateOne({ _id: current._id, ...sameRevision }, update, { runValidators: true });
      if (saved.modifiedCount === 1) return;
    } else {
      // No record yet. Marking may create it at the same moment: then this updates that record. Another first comment: the insert collides.
      try {
        await SubmissionFeedback.findOneAndUpdate({ submissionId: submission._id, teacherCommentsRevision: { $exists: false } },
          { ...update, $setOnInsert: { classId: submission.class, studentId: submission.student,
            submissionMode: submission.submissionMode === 'guest' ? 'guest' : 'registered', teacherId } },
          { upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true });
        return;
      } catch (error) { if (error?.code !== 11000) throw error; }
    }
    // Something was saved in between: read again (a conflict for a page with a revision, unless it was this same request).
  }
  throw conflict();
}

module.exports = { readVersion, saveTeacherComments };
