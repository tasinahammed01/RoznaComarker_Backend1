'use strict';
// The student's name as the OWNING TEACHER's submission pages show it (essay and speaking, one rule):
//   registered  the account name, then, for work a teacher uploaded, the name the teacher typed
//   guest       for work a teacher uploaded, the name the teacher typed last (a replacement updates it, the guest record's name stays), then
//               the guest record's name (what a guest typed themselves)
// null when none is stored. An email address is never a name (some accounts have one stored as their name), and no name is made from one.
// Teacher-only: the typed name never goes into a student, guest, portal or PDF response.
const MAX_LENGTH = 200;

function clean(value) {
  if (typeof value !== 'string') return null;
  const name = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return name && !name.includes('@') ? name.slice(0, MAX_LENGTH) : null;
}

/** row: { submissionMode, guest: { displayName }, teacherUpload: { uploadedBy, typedName } }; user: the student's account, when there is one. */
function teacherStudentName(row, user = null) {
  if (!row) return null;
  const typed = row.teacherUpload?.uploadedBy ? row.teacherUpload.typedName : null;
  const candidates = row.submissionMode === 'guest' ? [typed, row.guest?.displayName] : [user?.displayName, typed];
  for (const candidate of candidates) {
    const name = clean(candidate);
    if (name) return name;
  }
  return null;
}

/** The essay page's list as sent to the owning teacher, each submission with its name (`teacherStudentName`, null when none is stored). */
async function withTeacherStudentNames(submissions) {
  const uploads = await require('../models/Submission').find({ _id: { $in: submissions.map(s => s._id) }, 'teacherUpload.uploadedBy': { $exists: true } })
    .select('teacherUpload').lean();
  const uploadOf = new Map(uploads.map(doc => [String(doc._id), doc.teacherUpload]));
  return submissions.map(submission => {
    const plain = typeof submission.toJSON === 'function' ? submission.toJSON() : submission;
    const row = { submissionMode: plain.submissionMode, guest: plain.guest, teacherUpload: uploadOf.get(String(plain._id)) };
    return { ...plain, teacherStudentName: teacherStudentName(row, plain.student) };
  });
}

module.exports = { teacherStudentName, withTeacherStudentNames };
