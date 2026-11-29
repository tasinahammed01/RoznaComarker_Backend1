'use strict';
// "Student preview" of one speaking submission for its owning teacher: exactly what the student's own requests return, built by the same
// functions those routes use, read only (no write, no model or STT call; the coach view only reads a session, it never starts one).
//   audience    'student' | 'guest' (a guest sees the same result on the guest page; the preview shows it in the student layout)
//   status      GET /api/speaking/:assignmentId/my              (speakingSubmission.statusForSubmission)
//   result      GET /api/speaking/submissions/:id/result         (speakingResult.readResult, as the student: marks hidden when the teacher hides them)
//   assignment  the title, task and due date the student page shows
//   coach       GET /api/speaking-coach/submissions/:id           (the student's or guest's own session view), or null while the coach is off
const Assignment = require('../../models/assignment.model');
const submissions = require('./speakingSubmission.service');
const { readResult } = require('./speakingResult.service');
const accessContext = require('../submissionAccessContext.service');
const { speakingCoachEnabled } = require('../speakingCoach/policy');

/** context: speakingSubmission.accessFor(...) for the owning teacher. null when the student would not see the submission either. */
async function studentPreview(context, { env = process.env } = {}) {
  const { submission, recording } = context;
  const guest = submission.submissionMode === 'guest';
  const status = await submissions.statusForSubmission({ submission, recording, env });
  if (!status) return null;
  const result = await readResult({ ...context, role: 'student' });
  const stored = await Assignment.findById(submission.assignment).select('_id title instructions deadline').lean();
  const assignment = { id: String(stored._id), title: String(stored.title || ''), instructions: String(stored.instructions || '').trim() || null,
    deadline: stored.deadline || null };
  let coach = null;
  if (speakingCoachEnabled(env)) {
    const actor = guest ? accessContext.guestContext(submission) : submission.student;
    const out = await require('../speakingCoach/generation.service').getSession(String(submission._id), actor, { env });
    const { withoutInternal } = require('../studentTeacherIdentity.service');
    coach = withoutInternal(await require('../../controllers/speakingCoach.controller').sessionPayload(out, actor));
  }
  return { audience: guest ? 'guest' : 'student', status, result, assignment, coach };
}

module.exports = { studentPreview };
