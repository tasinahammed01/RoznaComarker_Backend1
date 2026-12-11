'use strict';
// Read-only list of the emails that could not be sent, from what the database records, so an admin can tell each teacher what to send
// again. It sends nothing, changes nothing and resends nothing; safe to run any number of times.
//   npm run --silent report:unsent-emails -- [--since=2026-12-01]        (default: the last 30 days)
// Prints JSON. Every address is masked (j***@example.com); no link, token or password.
//
// What it can list (kind):
//   feedback_ready         a guest's "feedback ready" email that failed and is still unsent. It is still queued: it goes out by itself once
//                          mail works again (willSendAutomatically true); nobody needs to resend it.
//   teacher_recovery_link  a teacher's "Send recovery link" that failed, with no link sent for that submission since (RecoveryLinkAudit).
//   email_change_link      the new link after a teacher changed a guest's address, which failed, with no link sent since (SubmissionEmailChange).
//                          That guest has no working link until the teacher uses Send recovery link.
//   teacher_upload_feedback  "Save and send" feedback for work a teacher uploaded, failed or still retrying after a failed attempt.
// What it cannot list, because only the server log records it (see CANNOT_LIST): the guest's submission confirmation, the teacher's
// "new guest submission" email, a student's own "lost my link" and recovery-portal emails, and class invitations.
const mongoose = require('mongoose');

const MAX_TIME_MS = 120000;
const DAY = 24 * 60 * 60 * 1000;
const CANNOT_LIST = Object.freeze([
  { kind: 'guest_confirmation', reason: 'Not stored. The guest saw their return link on screen and a note that the email failed.' },
  { kind: 'teacher_new_submission', reason: 'Not stored. The teacher still got the in-app notification.' },
  { kind: 'student_recovery_link', reason: 'Not stored on purpose (no record of who asked). The student can ask again; the limits were given back.' },
  { kind: 'recovery_portal_link', reason: 'Not stored on purpose (the unsent link was revoked). The student can ask again.' },
  { kind: 'class_invitation', reason: 'Not stored. The teacher saw the result when sending.' }
]);

/** "jane.doe@gmail.com" -> "j***@gmail.com" (teacherRecovery.maskEmail). */
const mask = value => require('../src/services/teacherRecovery.service').maskEmail(value);
const id = value => (value ? String(value) : null);

/** The unsent emails since `since`, on the connected mongoose instance. */
async function collect({ since = new Date(Date.now() - 30 * DAY) } = {}) {
  const Submission = require('../src/models/Submission');
  const RecoveryLinkAudit = require('../src/models/RecoveryLinkAudit');
  const SubmissionEmailChange = require('../src/models/SubmissionEmailChange');
  const rows = [];

  // A "feedback ready" email gets a next-attempt time only when a send failed; it is cleared by nothing but a successful send.
  const results = await Submission.find({ submissionMode: 'guest', assessmentStatus: 'complete', 'teacherUpload.uploadedBy': { $exists: false },
    'guest.revokedAt': null, 'guest.resultEmailSentAt': null, 'guest.resultEmailNextAttemptAt': { $ne: null },
    assessmentCompletedAt: { $gte: since } })
    .select('_id class assignment sourceKind assessmentCompletedAt +guest.normalizedEmail').lean().maxTimeMS(MAX_TIME_MS);
  for (const doc of results) rows.push({ kind: 'feedback_ready', submissionId: id(doc._id), classId: id(doc.class), assignmentId: id(doc.assignment),
    sourceKind: doc.sourceKind === 'audio' ? 'audio' : 'essay', recipient: mask(doc.guest?.normalizedEmail), since: doc.assessmentCompletedAt,
    lastErrorCode: null, willSendAutomatically: true });

  // A link counts as sent again once any teacher-sent link for the same submission succeeded later.
  const sentAfter = async (submissionId, at) => Boolean(await RecoveryLinkAudit.exists({ submissionId, result: 'sent', createdAt: { $gt: at } }));
  const failedLinks = await RecoveryLinkAudit.find({ result: 'failed', reason: 'delivery_failed', createdAt: { $gte: since } })
    .sort({ createdAt: -1 }).lean().maxTimeMS(MAX_TIME_MS);
  const seen = new Set();
  for (const audit of failedLinks) {
    if (seen.has(String(audit.submissionId))) continue;
    seen.add(String(audit.submissionId));
    if (await sentAfter(audit.submissionId, audit.createdAt)) continue;
    rows.push({ kind: 'teacher_recovery_link', submissionId: id(audit.submissionId), classId: id(audit.classId), assignmentId: null,
      teacherId: id(audit.issuedBy), recipient: audit.emailMasked || null, since: audit.createdAt, lastErrorCode: null, willSendAutomatically: false });
  }

  const changes = await SubmissionEmailChange.find({ newLink: 'failed', at: { $gte: since } }).sort({ at: -1 }).lean().maxTimeMS(MAX_TIME_MS);
  const changed = new Set();
  for (const change of changes) {
    if (changed.has(String(change.submissionId))) continue;
    changed.add(String(change.submissionId));
    if (await sentAfter(change.submissionId, change.at)) continue;
    rows.push({ kind: 'email_change_link', submissionId: id(change.submissionId), classId: id(change.classId), assignmentId: id(change.assignmentId),
      teacherId: id(change.teacherId), recipient: null, since: change.at, lastErrorCode: change.newLinkCode || null, willSendAutomatically: false });
  }

  const uploads = await Submission.find({ $or: [
    { 'teacherUpload.email.status': 'failed', 'teacherUpload.email.failedAt': { $gte: since } },
    { 'teacherUpload.email.status': 'queued', 'teacherUpload.email.attempts': { $gt: 0 }, 'teacherUpload.email.lastErrorCode': { $exists: true } }
  ] }).select('_id class assignment sourceKind submissionMode +guest.normalizedEmail +teacherUpload').lean().maxTimeMS(MAX_TIME_MS);
  for (const doc of uploads) {
    const mail = doc.teacherUpload?.email || {};
    rows.push({ kind: 'teacher_upload_feedback', submissionId: id(doc._id), classId: id(doc.class), assignmentId: id(doc.assignment),
      sourceKind: doc.sourceKind === 'audio' ? 'audio' : 'essay', teacherId: id(doc.teacherUpload?.uploadedBy),
      recipient: mask(doc.guest?.normalizedEmail) || null, since: mail.failedAt || null, lastErrorCode: mail.lastErrorCode || null,
      willSendAutomatically: mail.status === 'queued' });
  }

  await addContext(rows);
  const counts = rows.reduce((all, row) => ({ ...all, [row.kind]: (all[row.kind] || 0) + 1 }), {});
  return { since, total: rows.length, counts, rows, cannotList: CANNOT_LIST };
}

/** The assignment title and the class's teacher (masked address), so the admin knows whom to tell. */
async function addContext(rows) {
  const Submission = require('../src/models/Submission');
  const Assignment = require('../src/models/assignment.model');
  const Class = require('../src/models/class.model');
  const User = require('../src/models/user.model');
  const missing = rows.filter(row => !row.assignmentId || !row.classId).map(row => row.submissionId);
  const subs = new Map((await Submission.find({ _id: { $in: missing } }).select('_id class assignment').lean().maxTimeMS(MAX_TIME_MS))
    .map(doc => [String(doc._id), doc]));
  for (const row of rows) {
    const doc = subs.get(row.submissionId);
    row.assignmentId = row.assignmentId || id(doc?.assignment);
    row.classId = row.classId || id(doc?.class);
  }
  const assignments = new Map((await Assignment.find({ _id: { $in: rows.map(row => row.assignmentId).filter(Boolean) } }).select('_id title').lean()
    .maxTimeMS(MAX_TIME_MS)).map(doc => [String(doc._id), doc]));
  const classes = new Map((await Class.find({ _id: { $in: rows.map(row => row.classId).filter(Boolean) } }).select('_id teacher').lean()
    .maxTimeMS(MAX_TIME_MS)).map(doc => [String(doc._id), doc]));
  const teacherIds = rows.map(row => row.teacherId || id(classes.get(row.classId)?.teacher)).filter(Boolean);
  const teachers = new Map((await User.find({ _id: { $in: teacherIds } }).select('_id email').lean().maxTimeMS(MAX_TIME_MS))
    .map(doc => [String(doc._id), doc]));
  for (const row of rows) {
    row.assignmentTitle = assignments.get(row.assignmentId)?.title || null;
    row.teacherId = row.teacherId || id(classes.get(row.classId)?.teacher);
    row.teacher = mask(teachers.get(row.teacherId)?.email) || null;
  }
}

function parseSince(argv) {
  const arg = argv.find(value => value.startsWith('--since='));
  if (!arg) return undefined;
  const since = new Date(arg.slice('--since='.length));
  if (Number.isNaN(since.getTime())) throw Object.assign(new Error('--since must be a date, for example --since=2026-12-01'), { name: 'UsageError' });
  return since;
}

async function main(argv = process.argv.slice(2)) {
  const since = parseSince(argv);
  require('dotenv').config({ quiet: true });
  if (!process.env.MONGO_URI) { console.error('Unsent email report failed: MONGO_URI is not set'); process.exitCode = 1; return; }
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    console.log(JSON.stringify(await collect(since ? { since } : {}), null, 2));
  } finally { await mongoose.disconnect(); }
}

if (require.main === module) {
  main().catch(error => { console.error(`Unsent email report failed: ${error.name === 'UsageError' ? error.message : error.name}`); process.exitCode = 1; });
}

module.exports = { collect, parseSince, CANNOT_LIST };
