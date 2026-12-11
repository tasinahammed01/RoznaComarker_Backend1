'use strict';
// Bug 1c: scripts/reportUnsentEmails.js lists the emails that could not be sent, from what the database records. Read only, masked addresses.
process.env.NODE_ENV = 'test';
const mongoose = require('mongoose');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const Submission = require('../src/models/Submission');
const RecoveryLinkAudit = require('../src/models/RecoveryLinkAudit');
const SubmissionEmailChange = require('../src/models/SubmissionEmailChange');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const { collect, parseSince, CANNOT_LIST } = require('../scripts/reportUnsentEmails');

jest.setTimeout(120000);
const oid = () => new mongoose.Types.ObjectId();
const hoursAgo = h => new Date(Date.now() - h * 3600000);
let teacher, cls, assignment;

beforeAll(connectInMemoryMongo);
afterAll(disconnectInMemoryMongo);
beforeEach(async () => {
  await clearDatabase();
  teacher = await User.create({ firebaseUid: 'f-1', email: 'teacher.person@school.example', role: 'teacher' });
  cls = await Class.create({ name: 'A', teacher: teacher._id, joinCode: 'UNSENT-1' });
  assignment = await Assignment.create({ title: 'Holiday essay', class: cls._id, teacher: teacher._id, instructions: 'Write.', qrToken: 'qr-unsent' });
});

const guestDoc = (fields = {}) => ({ _id: oid(), class: cls._id, assignment: assignment._id, submissionMode: 'guest', status: 'submitted',
  guest: { displayName: 'Jane', normalizedEmail: 'jane.student@example.com', revokedAt: null, ...(fields.guest || {}) },
  ...Object.fromEntries(Object.entries(fields).filter(([k]) => k !== 'guest')) });

async function seed() {
  const docs = {
    resultFailed: guestDoc({ assessmentStatus: 'complete', assessmentCompletedAt: hoursAgo(2), guest: { resultEmailSentAt: null, resultEmailNextAttemptAt: new Date() } }),
    resultSent: guestDoc({ assessmentStatus: 'complete', assessmentCompletedAt: hoursAgo(2), guest: { resultEmailSentAt: new Date(), resultEmailNextAttemptAt: hoursAgo(1) } }),
    resultNeverTried: guestDoc({ assessmentStatus: 'complete', assessmentCompletedAt: hoursAgo(2), guest: { resultEmailSentAt: null } }),
    resultOld: guestDoc({ assessmentStatus: 'complete', assessmentCompletedAt: hoursAgo(24 * 40), guest: { resultEmailSentAt: null, resultEmailNextAttemptAt: new Date() } }),
    linkFailed: guestDoc(), linkResent: guestDoc(), changeFailed: guestDoc(),
    uploadFailed: guestDoc({ teacherUpload: { uploadedBy: teacher._id, email: { status: 'failed', failedAt: hoursAgo(3), attempts: 5, lastErrorCode: 'SMTP_AUTH_FAILED' } } }),
    uploadSent: guestDoc({ teacherUpload: { uploadedBy: teacher._id, email: { status: 'sent', sentAt: hoursAgo(3), attempts: 1 } } })
  };
  await Submission.collection.insertMany(Object.values(docs));
  await RecoveryLinkAudit.create([
    { source: 'teacher', issuedBy: teacher._id, submissionId: docs.linkFailed._id, classId: cls._id, emailMasked: 'j***@example.com', result: 'failed', reason: 'delivery_failed' },
    { source: 'teacher', issuedBy: teacher._id, submissionId: docs.linkResent._id, classId: cls._id, emailMasked: 'j***@example.com', result: 'failed', reason: 'delivery_failed' }
  ]);
  await new Promise(resolve => setTimeout(resolve, 20));
  await RecoveryLinkAudit.create({ source: 'teacher', issuedBy: teacher._id, submissionId: docs.linkResent._id, classId: cls._id, emailMasked: 'j***@example.com', result: 'sent' });
  await SubmissionEmailChange.create({ submissionId: docs.changeFailed._id, assignmentId: assignment._id, classId: cls._id, teacherId: teacher._id,
    requestId: 'r-1', at: hoursAgo(1), sourceKind: 'essay', newLink: 'failed', newLinkCode: 'EMAIL_SERVICE_UNAVAILABLE' });
  return docs;
}

async function snapshotDb() {
  const out = {};
  for (const name of ['submissions', 'recoverylinkaudits', 'submissionemailchanges', 'users', 'classes', 'assignments']) {
    out[name] = JSON.stringify(await mongoose.connection.db.collection(name).find({}).sort({ _id: 1 }).toArray());
  }
  return out;
}

test('lists each unsent email once, with masked addresses, and changes nothing', async () => {
  const docs = await seed();
  const before = await snapshotDb();
  const report = await collect();
  expect(await snapshotDb()).toEqual(before);

  const byKind = Object.fromEntries(report.rows.map(row => [`${row.kind}:${row.submissionId}`, row]));
  expect(Object.keys(byKind).sort()).toEqual([
    `email_change_link:${docs.changeFailed._id}`, `feedback_ready:${docs.resultFailed._id}`,
    `teacher_recovery_link:${docs.linkFailed._id}`, `teacher_upload_feedback:${docs.uploadFailed._id}`].sort());
  expect(report.counts).toEqual({ feedback_ready: 1, teacher_recovery_link: 1, email_change_link: 1, teacher_upload_feedback: 1 });
  expect(byKind[`feedback_ready:${docs.resultFailed._id}`]).toMatchObject({ recipient: 'j***@example.com', willSendAutomatically: true,
    assignmentTitle: 'Holiday essay', teacher: 't***@school.example', teacherId: String(teacher._id) });
  expect(byKind[`email_change_link:${docs.changeFailed._id}`]).toMatchObject({ lastErrorCode: 'EMAIL_SERVICE_UNAVAILABLE', willSendAutomatically: false,
    assignmentTitle: 'Holiday essay' });
  expect(byKind[`teacher_upload_feedback:${docs.uploadFailed._id}`]).toMatchObject({ lastErrorCode: 'SMTP_AUTH_FAILED', recipient: 'j***@example.com' });
  expect(byKind[`teacher_recovery_link:${docs.linkFailed._id}`]).toMatchObject({ recipient: 'j***@example.com', assignmentTitle: 'Holiday essay' });

  const text = JSON.stringify(report);
  for (const address of ['jane.student@example.com', 'teacher.person@school.example']) expect(text).not.toContain(address);
  expect(report.cannotList.map(item => item.kind)).toEqual(CANNOT_LIST.map(item => item.kind));
});

test('--since narrows the window; a bad date is a usage error', async () => {
  const docs = await seed();
  const all = await collect({ since: hoursAgo(24 * 60) });
  expect(all.rows.some(row => row.submissionId === String(docs.resultOld._id))).toBe(true);
  const recent = await collect({ since: hoursAgo(0.5) });
  // Only the recovery-link failure was recorded in the last half hour (the others are 1 to 3 hours old).
  expect(recent.rows.map(row => `${row.kind}:${row.submissionId}`)).toEqual([`teacher_recovery_link:${docs.linkFailed._id}`]);
});

test('parseSince', () => {
  expect(parseSince([])).toBeUndefined();
  expect(parseSince(['--since=2026-12-01']).toISOString()).toBe('2026-12-01T00:00:00.000Z');
  expect(() => parseSince(['--since=yesterday'])).toThrow('--since must be a date');
});
