'use strict';
// The teacher's class page: who handed in what, and when, for every assignment of one class. Two grouped queries whatever the number of
// assignments; the page used to send one request per assignment every minute. Ids, counts and times only: no names, emails or student text.
// Read-only. An assignment whose flashcard set is gone is included: the page uses only the assignments it lists, and the list
// (assignment.controller getClassAssignments) is what removes those.
const Assignment = require('../models/assignment.model');
const Submission = require('../models/Submission');
const FlashcardSubmission = require('../models/FlashcardSubmission');
const { activeStudentIdsForClass } = require('./currentRosterProgress.service');

/** One row per assignment and student (student null: guests and records without a student). */
const perStudent = (assignmentField, studentField, time) => ({ $group: { _id: { assignment: `$${assignmentField}`, student: `$${studentField}` },
  guests: { $sum: { $cond: [{ $eq: ['$submissionMode', 'guest'] }, 1, 0] } }, lastActivityAt: { $max: time } } });

/**
 * [{ assignmentId, guestSubmissions, students: [{ studentId, lastActivityAt }] }] for the class's active assignments of this teacher, without
 * worksheets (their results have their own pages). Students are the active members of the class. The caller has checked the class's owner.
 */
async function classSubmissionActivity({ classId, teacherId }) {
  const assignments = await Assignment.find({ class: classId, teacher: teacherId, isActive: true, resourceType: { $ne: 'worksheet' } })
    .select('_id resourceType').lean();
  if (!assignments.length) return [];
  const ids = flashcards => assignments.filter(item => (item.resourceType === 'flashcard') === flashcards).map(item => item._id);
  const [members, submissions, flashcards] = await Promise.all([
    activeStudentIdsForClass(classId),
    Submission.aggregate([{ $match: { class: classId, assignment: { $in: ids(false) } } },
      perStudent('assignment', 'student', { $ifNull: ['$submittedAt', { $ifNull: ['$updatedAt', '$createdAt'] }] })]),
    // $type lets the query use the partial index on assignmentId + userId.
    FlashcardSubmission.aggregate([{ $match: { assignmentId: { $in: ids(true), $type: 'objectId' } } }, perStudent('assignmentId', 'userId', '$submittedAt')])
  ]);
  const roster = new Set(members.map(String));
  const byAssignment = new Map(assignments.map(item => [String(item._id), { assignmentId: String(item._id), guestSubmissions: 0, students: [] }]));
  for (const { _id, guests, lastActivityAt } of [...submissions, ...flashcards]) {
    const entry = byAssignment.get(String(_id.assignment));
    entry.guestSubmissions += guests;
    if (roster.has(String(_id.student))) entry.students.push({ studentId: String(_id.student), lastActivityAt: lastActivityAt ?? null });
  }
  return [...byAssignment.values()];
}

module.exports = { classSubmissionActivity };
