'use strict';
// The owning teacher corrects the email address of ONE guest submission (essay or speaking): PATCH /api/submissions/:id/guest-email.
// A registered student's address is their account (login) email and never changes here. Rules:
//   who         the teacher who owns the submission's active class; anyone else gets the same 404 (no existence oracle)
//   input       email (trimmed, lowercased, the guest form's format rules, at most 254), revision (guest.emailRevision, missing = 0),
//               requestId (the same id again is the same change: same answer, no second email), sendLink (default true)
//   refused     work is never moved into an account. Work a teacher uploaded: the address of an active member of the class (CLASS_MEMBER_EMAIL);
//               an account outside the class is accepted, as in an upload. A guest who submitted the work: the address of any Rubrilo account
//               (ACCOUNT_EMAIL). Both: another guest submission of the same
//               assignment already has it (EMAIL_IN_USE); a registered submission (REGISTERED_ACCOUNT); revoked guest access; an email to the
//               current address being sent right now (EMAIL_SENDING: it would reach the old address); a stale revision (REVISION_CONFLICT)
//   no-op       the same address: nothing changes, nothing is sent
//   at once     the checks and the save run under the teacher's upload lock (uploads and corrections of one teacher, one at a time: never two
//               submissions of an assignment with the corrected address; busy: TEACHER_UPLOAD_BUSY), and the save itself requires that no
//               email is being sent. A link is only ever added for the address still stored (guestRecovery.deliverRecoveryLink)
//   effect      one atomic update: the new address, revision + 1, and every link of THIS submission revoked (the submit link, the result
//               link, the recovery links: all were sent to the old address, which may be a stranger's). guest.revokedAt is NOT set, so new
//               links work. A recovery-portal session of the old address stops opening it by itself (the portal matches the address); the
//               old address's other submissions keep their links. The essay's similarity fingerprint is re-indexed (its owner key is a hash
//               of the address). Then, when asked, a fresh link to the new address through teacherRecovery.sendLink (its quotas and audit).
//   audit       SubmissionEmailChange: who, when, which submission, what was revoked, the new link's outcome. Never an address; logs neither.
const mongoose = require('mongoose');
const Submission = require('../models/Submission');
const Class = require('../models/class.model');
const User = require('../models/user.model');
const SubmissionEmailChange = require('../models/SubmissionEmailChange');
const access = require('./guestAccess.service');
const { maskEmail } = require('./teacherRecovery.service');
const logger = require('../utils/logger');

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,64}$/u;
const fail = (statusCode, code, message, extra = {}) => Object.assign(new Error(message), { statusCode, code, ...extra });
const notFound = () => fail(404, 'SUBMISSION_NOT_FOUND', 'Submission not found');

/** The guest form's rules (guestAccess.identity), as a coded 400. */
function normalized(value) {
  if (typeof value !== 'string' || !value.trim()) throw fail(400, 'INVALID_EMAIL', 'Enter a valid email address.');
  try { return access.identity({ name: 'Guest', email: value }).normalizedEmail; }
  catch { throw fail(400, 'INVALID_EMAIL', 'Enter a valid email address.'); }
}

function validInput({ revision, requestId, sendLink }) {
  if (!Number.isSafeInteger(revision) || revision < 0) throw fail(400, 'VALIDATION_ERROR', 'revision is required.');
  if (!REQUEST_ID.test(String(requestId || ''))) throw fail(400, 'VALIDATION_ERROR', 'requestId is required.');
  if (sendLink !== undefined && typeof sendLink !== 'boolean') throw fail(400, 'VALIDATION_ERROR', 'sendLink must be true or false.');
}

const FIELDS = '_id class assignment submissionMode sourceKind +guest.normalizedEmail +guest.emailRevision +guest.emailChangeRequestId +guest.accessHash '
  + '+guest.resultAccessHash +guest.recoveryAccess guest.revokedAt guest.resultEmailLeaseUntil +teacherUpload';

async function owned(teacherId, submissionId) {
  if (!mongoose.isValidObjectId(submissionId) || String(new mongoose.Types.ObjectId(String(submissionId))) !== String(submissionId)) throw notFound();
  const submission = await Submission.findById(submissionId).select(FIELDS).lean();
  if (!submission) throw notFound();
  if (!await Class.exists({ _id: submission.class, teacher: teacherId, isActive: true })) throw notFound();
  return submission;
}

const stateOf = submission => ({ email: submission.guest?.normalizedEmail || null, revision: Number(submission.guest?.emailRevision || 0) });

/** Whether a guest submission of another assignment in this class has the address (a note for the teacher, never a refusal). */
const usedElsewhereInClass = async (submission, email) => Boolean(await Submission.exists({ _id: { $ne: submission._id }, class: submission.class,
  assignment: { $ne: submission.assignment }, submissionMode: 'guest', 'guest.normalizedEmail': email }));

/** The answer for a request id that already changed this address (a repeated click). */
async function replay(teacherId, submission, requestId) {
  const record = await SubmissionEmailChange.findOne({ teacherId, requestId, submissionId: submission._id }).lean();
  const { email, revision } = stateOf(submission);
  return { changed: true, email, emailMasked: maskEmail(email), revision,
    revoked: record ? { submitLink: Boolean(record.revoked?.submitLink), resultLink: Boolean(record.revoked?.resultLink), recoveryLinks: record.revoked?.recoveryLinks || 0 }
      : { submitLink: false, resultLink: false, recoveryLinks: 0 },
    newLink: record?.newLink || 'skipped', ...(record?.newLinkCode ? { newLinkCode: record.newLinkCode } : {}),
    usedElsewhereInClass: await usedElsewhereInClass(submission, email) };
}

/**
 * Whose address it may become. Work a teacher uploaded: the upload's own rule (teacherUpload matchStudent), so it ends up as if it had been
 * uploaded to that address: any address the upload keeps as a guest submission, an account outside the class included (the account is not
 * linked, changed or revealed); an active member of the class is refused, because the upload would have made a registered submission.
 * A guest who submitted the work themselves: no account's address.
 */
async function refuseAccounts(submission, next) {
  if (submission.teacherUpload?.uploadedBy) {
    const match = await require('./teacherUpload.service').matchStudent({ classDoc: { _id: submission.class } }, next);
    if (match.kind === 'member') {
      throw fail(409, 'CLASS_MEMBER_EMAIL', 'This address belongs to a student in this class. This work is saved as a guest submission, so it cannot be changed to their address.');
    }
    return;
  }
  if (await User.exists({ email: next })) {
    throw fail(409, 'ACCOUNT_EMAIL', 'This address belongs to a Rubrilo account, so this guest submission cannot be changed to it.');
  }
}

const isSending = (submission, at) => Boolean((submission.guest?.resultEmailLeaseUntil && new Date(submission.guest.resultEmailLeaseUntil) > at)
  || submission.teacherUpload?.email?.status === 'sending');
const sendingNow = () => fail(409, 'EMAIL_SENDING', 'An email to the current address is being sent right now. Please try again in a minute.');

/** The checks and the save (under the teacher's lock): { answer } when there is nothing more to do, else what was saved. */
async function apply({ teacherId, submissionId, email, revision, requestId, at }) {
  const submission = await owned(teacherId, submissionId);
  if (submission.guest?.emailChangeRequestId === requestId) return { answer: await replay(teacherId, submission, requestId) };
  if (submission.submissionMode !== 'guest') {
    throw fail(409, 'REGISTERED_ACCOUNT', 'This student signs in with a Rubrilo account. Their account email cannot be changed here.');
  }
  if (submission.guest?.revokedAt) throw fail(409, 'GUEST_ACCESS_REVOKED', 'Guest access to this submission was revoked.');
  const next = normalized(email);
  const current = stateOf(submission);
  if (current.revision !== revision) {
    throw fail(409, 'REVISION_CONFLICT', 'This email address was changed meanwhile. It has been reloaded.', { data: current });
  }
  if (next === current.email) return { answer: { changed: false, email: current.email, emailMasked: maskEmail(current.email), revision: current.revision } };
  await refuseAccounts(submission, next);
  if (await Submission.exists({ _id: { $ne: submission._id }, assignment: submission.assignment, submissionMode: 'guest', 'guest.normalizedEmail': next })) {
    throw fail(409, 'EMAIL_IN_USE', 'Another guest submission for this assignment already uses this address.');
  }
  if (isSending(submission, at)) throw sendingNow();

  const revoked = { submitLink: Boolean(submission.guest?.accessHash), resultLink: Boolean(submission.guest?.resultAccessHash),
    recoveryLinks: Array.isArray(submission.guest?.recoveryAccess) ? submission.guest.recoveryAccess.length : 0 };
  const revisionFilter = revision === 0 ? { $or: [{ 'guest.emailRevision': 0 }, { 'guest.emailRevision': { $exists: false } }] } : { 'guest.emailRevision': revision };
  const updated = await Submission.updateOne(
    { _id: submission._id, submissionMode: 'guest', 'guest.normalizedEmail': current.email, 'guest.revokedAt': null, ...revisionFilter,
      // again, in the save itself: a send that started after the check above would email the old address a link added after this save
      'teacherUpload.email.status': { $ne: 'sending' },
      $and: [{ $or: [{ 'guest.resultEmailLeaseUntil': null }, { 'guest.resultEmailLeaseUntil': { $lte: at } }] }] },
    { $set: { 'guest.normalizedEmail': next, 'guest.emailRevision': revision + 1, 'guest.emailChangeRequestId': requestId },
      $unset: { 'guest.accessHash': 1, 'guest.resultAccessHash': 1, 'guest.resultExpiresAt': 1, 'guest.recoveryAccess': 1 } });
  if (!updated.modifiedCount) {
    const fresh = await Submission.findById(submission._id).select(FIELDS).lean();
    if (fresh?.guest?.emailChangeRequestId === requestId) return { answer: await replay(teacherId, fresh, requestId) };
    if (fresh && isSending(fresh, at) && stateOf(fresh).revision === revision) throw sendingNow();
    throw fail(409, 'REVISION_CONFLICT', 'This email address was changed meanwhile. It has been reloaded.', { data: stateOf(fresh || submission) });
  }
  return { submission, next, revoked };
}

async function changeGuestEmail({ teacherId, submissionId, email, revision, requestId, sendLink = true, now = () => new Date() }) {
  validInput({ revision, requestId, sendLink });
  await owned(teacherId, submissionId);   // nobody else waits for, or takes, a lock
  const at = now();
  const { answer, submission, next, revoked } = await require('./teacherUpload.service')
    .withTeacherLease(teacherId, () => apply({ teacherId, submissionId, email, revision, requestId, at }));
  if (answer) return answer;
  logger.info({ event: 'guest_email_changed', submissionId: String(submission._id) });

  if (submission.sourceKind !== 'audio') {
    try { await require('./similarity/internal.service').onAssessmentComplete(submission._id); }
    catch { logger.warn({ event: 'guest_email_similarity_reindex_failed', submissionId: String(submission._id) }); }
  }

  let newLink = 'skipped';
  let newLinkCode;
  if (sendLink) {
    try { await require('./teacherRecovery.service').sendLink(teacherId, submission._id, { now: at }); newLink = 'sent'; }
    catch (error) {
      newLinkCode = /^[A-Z_]{1,64}$/u.test(String(error?.code || '')) ? error.code : 'RECOVERY_UNAVAILABLE';
      newLink = error?.statusCode === 429 ? 'throttled' : error?.statusCode === 409 ? 'refused' : 'failed';
    }
  }
  try {
    await SubmissionEmailChange.create({ submissionId: submission._id, assignmentId: submission.assignment, classId: submission.class, teacherId,
      requestId, at, sourceKind: submission.sourceKind === 'audio' ? 'audio' : 'essay', revoked, newLink, ...(newLinkCode ? { newLinkCode } : {}) });
  } catch { logger.warn({ event: 'guest_email_audit_failed', submissionId: String(submission._id) }); }

  return { changed: true, email: next, emailMasked: maskEmail(next), revision: revision + 1, revoked, newLink, ...(newLinkCode ? { newLinkCode } : {}),
    usedElsewhereInClass: await usedElsewhereInClass(submission, next) };
}

/**
 * What the edit control shows: { editable, reason: null | 'registered' | 'revoked', email and emailMasked (a guest's address only), revision }. A registered
 * student's account email is never returned here (the page already shows it, read only).
 */
async function status({ teacherId, submissionId }) {
  const submission = await owned(teacherId, submissionId);
  if (submission.submissionMode !== 'guest') return { editable: false, reason: 'registered', email: null, emailMasked: null, revision: 0 };
  const { email, revision } = stateOf(submission);
  return { editable: !submission.guest?.revokedAt, reason: submission.guest?.revokedAt ? 'revoked' : null, email, emailMasked: maskEmail(email), revision };
}

module.exports = { changeGuestEmail, status };
