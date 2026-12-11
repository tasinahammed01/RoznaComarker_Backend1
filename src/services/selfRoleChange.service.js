'use strict';
// The account owner changes their own role between student and teacher (client request).
// Allowed only for an account with nothing tied to its role: no classes owned (any status), no classes joined (also left ones),
// no submissions, no institution role and no renewing paid subscription. Otherwise refused with counts: an administrator can still
// change the account (accountRoleChange.service.js / accountStatus.service.js, unchanged).
// Same mechanism as the admin change: one atomic update of the same user record (login, email, firebaseUid and _id unchanged), with
// roleChangedAt so the JWT middleware refuses every session issued before the change (the person signs in again with the new role).
// A new teacher gets the same setup as at sign-up (teacherSetup: free plan, wallet, onboarding bonus once per account).
const User = require('../models/user.model');
const Class = require('../models/class.model');
const Membership = require('../models/membership.model');
const Submission = require('../models/Submission');
const FlashcardSubmission = require('../models/FlashcardSubmission');
const WorksheetSubmission = require('../models/WorksheetSubmission');
const InstitutionMember = require('../models/InstitutionMember');
const { teacherSetup } = require('./accountRoleChange.service');
const { closeStreams, writeAudit, statusFilter } = require('./accountStatus.service');
const { renewingSubscription } = require('./selfDeletion.service');
const logger = require('../utils/logger');

const ACTION = 'USER_ROLE_CHANGED_SELF';
const OTHER = { student: 'teacher', teacher: 'student' };
const BLOCKED_MESSAGE = 'Your account already has classes, submissions, an institution role or a paid subscription, so you cannot change your role yourself. Please contact an administrator.';

class SelfRoleChangeError extends Error {
  constructor(status, code, message, blockers) { super(message); this.status = status; this.code = code; this.blockers = blockers; }
}

/** Everything that ties the account to its current role (counts only). */
async function blockersOf(user) {
  const id = user._id;
  const [ownedClasses, joinedClasses, essays, flashcards, worksheets, institutionRoles] = await Promise.all([
    Class.countDocuments({ teacher: id }),                                    // archived and deactivated classes count too
    Membership.countDocuments({ student: id }),                               // left classes count too
    Submission.countDocuments({ student: id }),
    FlashcardSubmission.countDocuments({ userId: id, assignmentId: { $ne: null } }),  // self-practice is not class work
    WorksheetSubmission.countDocuments({ studentId: id }),
    InstitutionMember.countDocuments({ userId: id, status: { $in: ['ACTIVE', 'INVITED'] } })
  ]);
  return { ownedClasses, joinedClasses, submissions: essays + flashcards + worksheets, institutionRoles, paidSubscription: renewingSubscription(user) };
}

const isBlocked = b => Boolean(b.ownedClasses || b.joinedClasses || b.submissions || b.institutionRoles || b.paidSubscription);

/** Whether the signed-in account may change its own role now, to which role, and what stops it. */
async function check(user) {
  const role = user.role || null;
  const to = OTHER[role] || null;
  const blockers = await blockersOf(user);
  return { allowed: Boolean(to) && !isBlocked(blockers), role, to, blockers };
}

async function complete(user, from, to, requestId) {
  await writeAudit({ admin: user, user, action: ACTION, before: { role: from }, after: { role: to }, requestId,
    reason: 'The account owner changed their own role', changedFields: ['role'] });
  if (to === 'teacher') await teacherSetup(user);
  closeStreams(user._id);
}

/** Change the signed-in account (and only it) to `to`. */
async function change({ userId, to, requestId }) {
  const user = await User.findById(userId);
  if (!user) throw new SelfRoleChangeError(401, 'AUTH_INVALID', 'Please sign in again.');
  if (user.role === 'admin') throw new SelfRoleChangeError(403, 'ADMIN_ACCOUNT', 'Admin accounts cannot change their role here.');
  const from = OTHER[to];
  // The same request again (double click, lost answer): answer as the first one, finishing anything it did not finish.
  if (user.role === to && user.roleChange?.requestId === requestId && String(user.roleChange?.by) === String(user._id)) {
    await complete(user, from, to, requestId);
    return { role: to, signInAgain: true, idempotent: true };
  }
  if (user.role === to) {
    throw new SelfRoleChangeError(409, to === 'teacher' ? 'ALREADY_TEACHER' : 'ALREADY_STUDENT', `Your account is already a ${to} account.`);
  }
  if (user.role !== from) throw new SelfRoleChangeError(409, 'NO_ROLE', 'Choose your role first.');
  const blockers = await blockersOf(user);
  if (isBlocked(blockers)) throw new SelfRoleChangeError(409, 'ROLE_CHANGE_BLOCKED', BLOCKED_MESSAGE, blockers);
  const now = new Date();
  const changed = await User.findOneAndUpdate({ _id: user._id, role: from, ...statusFilter('active') }, { $set: {
    role: to, roleChangedAt: now, roleChange: { from, to, at: now, by: user._id, requestId } } }, { returnDocument: 'after' });
  if (!changed) {
    // Changed meanwhile: the same request id answered by a concurrent request is still a success for this one.
    const fresh = await User.findById(user._id).lean();
    if (fresh?.role === to && fresh.roleChange?.requestId === requestId && String(fresh.roleChange?.by) === String(user._id)) {
      return { role: to, signInAgain: true, idempotent: true };
    }
    throw new SelfRoleChangeError(409, 'ROLE_CHANGED_MEANWHILE', 'Your account was changed meanwhile. Please sign in again.');
  }
  logger.info({ event: 'user.role_changed_self', userId: String(changed._id), from, to });
  await complete(changed, from, to, requestId);
  return { role: to, signInAgain: true };
}

module.exports = { check, change, blockersOf, SelfRoleChangeError, ACTION, BLOCKED_MESSAGE };
