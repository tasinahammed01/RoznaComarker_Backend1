'use strict';
// The account owner changes their own role between student and teacher (client request).
// Classes, memberships and submissions do not stop it, and nothing is deleted: what belongs to the other role is not shown until the
// person changes back. Refused only from teacher to student, while a paid subscription still renews (its pages are teacher pages, so it
// could not be cancelled) or while the person has an institution role; the message says how to fix it. Student to teacher is always allowed.
// The classes of a teacher who became a student are paused (teacherAcceptsWork in accountStatus.service.js: no new work or members; their
// marking is blocked, not free: canonicalEvaluation.service.js, speakingAssessment.service.js). The admin role change is unchanged.
// Same mechanism as the admin change: one atomic update of the same user record (login, email, firebaseUid and _id unchanged), with
// roleChangedAt so the JWT middleware refuses every session issued before the change (the person signs in again with the new role).
// A new teacher gets the same setup as at sign-up (teacherSetup: free plan, wallet, onboarding bonus once per account).
const User = require('../models/user.model');
const InstitutionMember = require('../models/InstitutionMember');
const { teacherSetup } = require('./accountRoleChange.service');
const { closeStreams, writeAudit, statusFilter } = require('./accountStatus.service');
const { paidSubscriptionOf, activeClassesOf } = require('./selfDeletion.service');
const logger = require('../utils/logger');

const ACTION = 'USER_ROLE_CHANGED_SELF';
const OTHER = { student: 'teacher', teacher: 'student' };
const FIX_SUBSCRIPTION = 'Your paid subscription still renews. Turn off renewal first on the Account & Plan page.';
const FIX_INSTITUTION = 'You have a role in an institution. Ask your institution administrator to remove you first.';

class SelfRoleChangeError extends Error {
  constructor(status, code, message, blockers) { super(message); this.status = status; this.code = code; this.blockers = blockers; }
}

/** What stops this change (only a teacher becoming a student can be stopped). */
async function blockersOf(user) {
  if (user.role !== 'teacher') return { institutionRoles: 0, paidSubscription: false };
  return { institutionRoles: await InstitutionMember.countDocuments({ userId: user._id, status: { $in: ['ACTIVE', 'INVITED'] } }),
    paidSubscription: await paidSubscriptionOf(user) };
}

const isBlocked = b => Boolean(b.institutionRoles || b.paidSubscription);
const blockedMessage = b => [b.paidSubscription && FIX_SUBSCRIPTION, b.institutionRoles && FIX_INSTITUTION].filter(Boolean).join(' ');

/** Whether the signed-in account may change its own role now, to which role, and what stops it. activeClasses: classes that pause when a teacher becomes a student. */
async function check(user) {
  const role = user.role || null;
  const to = OTHER[role] || null;
  const [blockers, activeClasses] = await Promise.all([blockersOf(user), role === 'teacher' ? activeClassesOf(user._id) : 0]);
  return { allowed: Boolean(to) && !isBlocked(blockers), role, to, blockers, activeClasses };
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
  if (isBlocked(blockers)) throw new SelfRoleChangeError(409, 'ROLE_CHANGE_BLOCKED', blockedMessage(blockers), blockers);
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

module.exports = { check, change, blockersOf, SelfRoleChangeError, ACTION };
