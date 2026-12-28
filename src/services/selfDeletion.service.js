'use strict';
// The account owner deletes their own account (GET/POST /api/users/me/deletion). A soft delete with the same "removed" status an admin sets
// (accountStatus.service.js): isActive false, so every existing check refuses the account; sessionsRevokedAt refuses every token issued
// before it; the account is disabled in Firebase and its refresh tokens revoked; its notification streams are closed; one audit entry
// (USER_SELF_REMOVED, the owner as the actor). An admin can restore it (Accounts page). Free tries the account kept are deleted for good (the
// Privacy Policy promises it; freeTrialKeep.service.js), also if the account is restored later. Nothing else is deleted or changed: submissions,
// grades, classes, assignments, the wallet and audit logs are kept. The same email cannot start a new account while the removed one exists
// (firebaseAuth.middleware.js). A permanent anonymize step after a retention period is not built.
//
// Refused while: the account is an admin (admins use the Accounts page); the account still owns active classes, whatever its role
// now (archive them first, as a teacher); or a paid subscription still renews (Stripe: active, trialing, past_due, unpaid, incomplete or paused without cancel at period end; PayPal:
// ACTIVE or SUSPENDED). Switching renewal off is enough: the rest of the paid period is not used. Confirmed by typing DELETE (checked here).
//
// Never half deleted: the change is one conditional update of the user (from active to removed). Firebase and the audit entry follow; if
// Firebase cannot be reached the server still refuses the account and the audit entry notes it.
const User = require('../models/user.model');
const Class = require('../models/class.model');
const accounts = require('./accountStatus.service');
const { liveRenewal } = require('./renewalState.service');
const keptTries = require('./freeTrialKeep.service');
const logger = require('../utils/logger');

const CONFIRM_WORD = 'DELETE';
const STRIPE_RENEWING = ['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused'];
const PAYPAL_RENEWING = ['ACTIVE', 'SUSPENDED'];

class SelfDeletionError extends Error {
  constructor(status, code, message, blockers) { super(message); this.status = status; this.code = code; if (blockers) this.blockers = blockers; }
}

/** A paid subscription that will renew (switched-off renewal does not count). */
function renewingSubscription(user) {
  const stripe = STRIPE_RENEWING.includes(user.stripeSubscriptionStatus) && user.stripeCancelAtPeriodEnd !== true;
  return stripe || PAYPAL_RENEWING.includes(user.paypalSubscriptionStatus);
}

/** The same for either kind of subscription: the older ones on the user record and auto-renewal. */
const paidSubscriptionOf = async user => renewingSubscription(user) || Boolean(await liveRenewal(user._id));

/** Classes the account owns that are neither archived nor deactivated. */
const activeClassesOf = userId => Class.countDocuments({ teacher: userId, status: { $ne: 'archived' }, isActive: { $ne: false } });

/** Whether the account may be deleted now, and what stops it (counts only). */
async function check(user) {
  const activeClasses = await activeClassesOf(user._id);
  const paidSubscription = await paidSubscriptionOf(user);
  return { allowed: user.role !== 'admin' && !activeClasses && !paidSubscription, role: user.role || 'student',
    blockers: { activeClasses, paidSubscription }, confirmWord: CONFIRM_WORD };
}

function blockedMessage({ activeClasses, paidSubscription }, role) {
  const steps = [];
  if (activeClasses) steps.push(`${role === 'student' ? 'change your role back to teacher and ' : ''}archive your ${activeClasses} active class${activeClasses === 1 ? '' : 'es'}`);
  if (paidSubscription) steps.push('cancel your subscription');
  const text = `${steps.join(' and ')} before deleting your account.`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Removes the signed-in account (soft). */
async function removeSelf({ userId, requestId, confirm }) {
  if (String(confirm ?? '').trim() !== CONFIRM_WORD) {
    throw new SelfDeletionError(400, 'CONFIRMATION_REQUIRED', `Type ${CONFIRM_WORD} to confirm that you want to delete your account.`);
  }
  const user = await User.findById(userId);
  if (!user) throw new SelfDeletionError(404, 'USER_NOT_FOUND', 'Account not found.');
  if (user.role === 'admin') throw new SelfDeletionError(403, 'ADMIN_CANNOT_SELF_DELETE', 'Admin accounts cannot be deleted here.');
  if (accounts.accountStatusOf(user) !== 'active') throw new SelfDeletionError(409, 'ACCOUNT_NOT_ACTIVE', 'This account is not active.');
  const state = await check(user);
  if (!state.allowed) throw new SelfDeletionError(409, 'ACCOUNT_DELETE_BLOCKED', blockedMessage(state.blockers, state.role), state.blockers);

  const now = new Date();
  const removed = await User.findOneAndUpdate({ _id: user._id, ...accounts.statusFilter('active') }, { $set: {
    accountStatus: 'removed', isActive: false, statusChange: { from: 'active', to: 'removed', at: now, by: user._id, requestId },
    sessionsRevokedAt: now } }, { returnDocument: 'after' });
  if (!removed) throw new SelfDeletionError(409, 'ACCOUNT_CHANGED_MEANWHILE', 'This account was changed meanwhile. Please sign in again.');
  logger.info({ event: 'account.self_removed', userId: String(removed._id), role: removed.role || null });
  accounts.closeStreams(removed._id);
  // After the account is removed, so a refused deletion never loses them. A fault here is logged and does not undo the deletion.
  await keptTries.deleteAllKept(removed._id).catch(error => logger.error({ event: 'account.self_removed_kept_trials_failed', userId: String(removed._id),
    errorName: error?.name || 'Error' }));
  const firebase = await accounts.syncFirebase(removed, true);
  await accounts.writeAudit({ admin: removed, user: removed, action: 'USER_SELF_REMOVED', before: { accountStatus: 'active', isActive: true },
    after: { accountStatus: 'removed', isActive: false }, requestId, reason: 'Deleted by the account owner', changedFields: ['accountStatus', 'isActive'],
    note: firebase === 'ok' ? undefined : `firebase: ${firebase}` });
  return { removed: true };
}

module.exports = { check, removeSelf, renewingSubscription, paidSubscriptionOf, activeClassesOf, SelfDeletionError, CONFIRM_WORD };
