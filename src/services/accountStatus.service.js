'use strict';
// Admin account management: suspend and unsuspend, remove (soft) and restore, change a teacher to a student, and the audit log of one
// account. Admin only (adminUsers.routes.js). Nothing here deletes or changes classes, assignments, submissions, grades, scores, plans,
// wallets or credits.
//
// Status. accountStatus is 'active', 'suspended' or 'removed'; an account no admin has acted on has none and is read as 'active', or as
// 'suspended' when isActive is false (accounts deactivated before this field existed; no migration). Suspended and removed accounts have
// isActive false, so every isActive check already in the code refuses them (sign-in, every request, notification stream, guest intake).
// Suspending or removing also sets sessionsRevokedAt (every token issued before it is refused, also after unsuspend or restore), disables
// the account in Firebase and revokes its Firebase refresh tokens, and closes its open notification streams.
//
// Safety. No action on the admin's own account or on another admin; the last active admin can never lose access. Each action is one
// conditional update of the user (from the state it expects), with the admin's request id stored on it: a double click or a retry with
// the same request id is answered as the first one was, and a second click with a new id finds the account already changed. Each change
// writes one AdminAuditLog entry (who, when, target, before and after, reason).
const User = require('../models/user.model');
const AdminAuditLog = require('../models/AdminAuditLog');
const logger = require('../utils/logger');

class AccountActionError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; if (details) this.details = details; }
}

const STATUSES = ['active', 'suspended', 'removed'];
const REASON_MAX = 500;

/** The account's status as an admin sees it (see the header for accounts that have no accountStatus). */
function accountStatusOf(user) {
  if (user && STATUSES.includes(user.accountStatus)) return user.accountStatus;
  return user && user.isActive === false ? 'suspended' : 'active';
}

/** The users in one status, as a query (the same rule as accountStatusOf). */
function statusFilter(status) {
  if (status === 'removed') return { accountStatus: 'removed' };
  if (status === 'suspended') return { $or: [{ accountStatus: 'suspended' }, { accountStatus: null, isActive: false }] };
  if (status === 'active') return { $or: [{ accountStatus: 'active' }, { accountStatus: null, isActive: { $ne: false } }] };
  return {};
}

// What each action does: the status it starts from, the status it leads to, and its audit action.
const ACTIONS = {
  suspend: { from: ['active'], to: 'suspended', audit: 'USER_SUSPENDED', blocks: true },
  unsuspend: { from: ['suspended'], to: 'active', audit: 'USER_UNSUSPENDED', blocks: false },
  remove: { from: ['active', 'suspended'], to: 'removed', audit: 'USER_REMOVED', blocks: true },
  restore: { from: ['removed'], to: 'active', audit: 'USER_RESTORED', blocks: false }
};

/** What an admin list or a response may show of an account: no firebaseUid, payment or internal fields. */
const publicAccount = user => ({ _id: String(user._id), email: user.email, displayName: user.displayName || null, role: user.role || null,
  accountStatus: accountStatusOf(user), isActive: user.isActive !== false, createdAt: user.createdAt || null });

/** Refuses the admin's own account, other admins, and anything that would leave no active admin. */
async function assertTargetAllowed(admin, target) {
  if (String(target._id) === String(admin._id)) throw new AccountActionError(403, 'CANNOT_TARGET_SELF', 'You cannot change your own account here.');
  if (target.role === 'admin') {
    await assertAdminsRemain(target);
    throw new AccountActionError(403, 'CANNOT_TARGET_ADMIN', 'Admin accounts cannot be changed here.');
  }
}

/** Throws when the account is the last active admin (defence in depth: admin accounts are refused before any change). */
async function assertAdminsRemain(target) {
  if (target.role !== 'admin') return;
  const others = await User.countDocuments({ _id: { $ne: target._id }, role: 'admin', isActive: { $ne: false } });
  if (others < 1) throw new AccountActionError(409, 'LAST_ADMIN', 'This is the last admin account. It cannot be changed.');
}

function cleanReason(reason) {
  if (reason == null) return undefined;
  const text = String(reason).replace(/\s+/g, ' ').trim().slice(0, REASON_MAX);
  return text || undefined;
}

/** Firebase: disable and revoke the refresh tokens (block), or enable (unblock). The database change does not depend on it. */
async function syncFirebase(user, block) {
  if (!user.firebaseUid) return 'skipped';
  try {
    const auth = require('../config/firebase').auth();
    await auth.updateUser(user.firebaseUid, { disabled: block });
    if (block) await auth.revokeRefreshTokens(user.firebaseUid);
    return 'ok';
  } catch (error) {
    // The account is refused by the server either way (isActive, sessionsRevokedAt); running the action again retries this step.
    logger.error({ event: 'admin.account.firebase_sync_failed', userId: String(user._id), block, code: error?.code || error?.name });
    return 'failed';
  }
}

/** Ends the account's open notification streams in this process (other processes end theirs at their next ping). */
function closeStreams(userId) {
  try { require('./notificationRealtime.service').closeUserStreams(userId); } catch (error) {
    logger.warn({ event: 'admin.account.close_streams_failed', userId: String(userId), error: error?.message });
  }
}

/** The person can no longer reach the plan page, so an auto-renewing plan must not keep charging them. Does not undo the admin's change on a fault. */
async function stopRenewals(userId, reason) {
  try { await require('./renewalState.service').stopRenewalsOf(userId, reason); } catch (error) {
    logger.error({ event: 'admin.account.stop_renewal_failed', userId: String(userId), error: error?.message });
  }
}

async function writeAudit({ admin, user, action, before, after, requestId, reason, changedFields, note }) {
  const key = `${user._id}:${requestId}`;
  await AdminAuditLog.findOneAndUpdate({ action, idempotencyKey: key }, { $setOnInsert: {
    adminUserId: admin._id, action, targetType: 'User', targetId: String(user._id), changedFields, before, after, idempotencyKey: key,
    status: 'COMPLETED', ...(reason ? { reason } : {}), ...(note ? { note } : {}) } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true });
}

/** Suspend, unsuspend, remove or restore one account. */
async function changeStatus({ admin, targetId, action, requestId, reason }) {
  const spec = ACTIONS[action];
  if (!spec) throw new AccountActionError(400, 'UNKNOWN_ACTION', 'Unknown action.');
  const why = cleanReason(reason);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const user = await User.findById(targetId);
    if (!user) throw new AccountActionError(404, 'USER_NOT_FOUND', 'User not found.');
    await assertTargetAllowed(admin, user);
    const current = accountStatusOf(user);
    // The same request again (double click, retry): answer as the first one, finishing what it may not have finished.
    if (user.statusChange?.requestId === requestId && String(user.statusChange?.by) === String(admin._id) && current === spec.to) {
      const firebase = await syncFirebase(user, spec.blocks);
      if (spec.blocks) closeStreams(user._id);
      await writeAudit({ admin, user, action: spec.audit, before: { accountStatus: user.statusChange.from }, after: { accountStatus: spec.to },
        requestId, reason: why, changedFields: ['accountStatus', 'isActive'] });
      return { user: publicAccount(user), changed: false, idempotent: true, firebase };
    }
    // Already in the state asked for (a second click with a new request id, another admin): nothing changes; Firebase is synced again.
    if (current === spec.to) {
      const firebase = await syncFirebase(user, spec.blocks);
      if (spec.blocks) closeStreams(user._id);
      return { user: publicAccount(user), changed: false, idempotent: false, firebase };
    }
    if (!spec.from.includes(current)) {
      throw new AccountActionError(409, 'INVALID_STATUS', `This account is ${current}. It cannot be ${action === 'unsuspend' ? 'unsuspended' : `${action}d`}.`);
    }
    const now = new Date();
    const changed = await User.findOneAndUpdate({ _id: user._id, ...statusFilter(current) }, { $set: {
      accountStatus: spec.to, isActive: !spec.blocks, statusChange: { from: current, to: spec.to, at: now, by: admin._id, requestId },
      ...(spec.blocks ? { sessionsRevokedAt: now } : {}) } }, { returnDocument: 'after' });
    if (!changed) continue; // changed meanwhile (a concurrent click or another admin): read it again and answer from what it is now
    logger.info({ event: 'admin.account.status_changed', userId: String(changed._id), adminUserId: String(admin._id), from: current, to: spec.to });
    if (spec.blocks) { closeStreams(changed._id); await stopRenewals(changed._id, 'Account closed'); }
    const firebase = await syncFirebase(changed, spec.blocks);
    await writeAudit({ admin, user: changed, action: spec.audit, before: { accountStatus: current, isActive: user.isActive !== false },
      after: { accountStatus: spec.to, isActive: !spec.blocks }, requestId, reason: why, changedFields: ['accountStatus', 'isActive'],
      note: firebase === 'ok' ? undefined : `firebase: ${firebase}` });
    return { user: publicAccount(changed), changed: true, idempotent: false, firebase };
  }
  throw new AccountActionError(409, 'STATUS_CHANGED_MEANWHILE', 'This account was changed meanwhile. Search again to see its current status.');
}

// ---- Teacher to student ----

/** What a teacher account owns that blocks the change (counts only), and what it keeps (plan, credits). */
async function teacherHoldings(user) {
  const Class = require('../models/class.model');
  const Assignment = require('../models/assignment.model');
  const Submission = require('../models/Submission');
  const InstitutionMember = require('../models/InstitutionMember');
  const assignmentIds = await Assignment.find({ teacher: user._id }).distinct('_id');
  const [classes, assignmentsWithWork, institutionRoles] = await Promise.all([
    Class.countDocuments({ teacher: user._id, isActive: { $ne: false } }),
    assignmentIds.length ? Submission.distinct('assignment', { assignment: { $in: assignmentIds } }).then(ids => ids.length) : 0,
    InstitutionMember.countDocuments({ userId: user._id, status: { $in: ['ACTIVE', 'INVITED'] } })
  ]);
  let plan = null, credits = null;
  try {
    const Plan = require('../models/Plan');
    const planDoc = user.plan ? await Plan.findById(user.plan).select('name slug').lean() : null;
    plan = planDoc ? (planDoc.name || planDoc.slug || null) : null;
  } catch { plan = null; }
  try {
    // Read only (getOrCreateWallet would create one): the credits the account has now, as credit.service counts them.
    const wallet = await require('../models/CreditWallet').findOne({ userId: user._id }).lean();
    credits = wallet ? require('./credit.service').available(wallet) : null;
  } catch { credits = null; }
  return { blockers: { classes, assignmentsWithWork, institutionRoles }, keeps: { plan, credits } };
}

function teacherIneligibility(user) {
  if (user.role === 'student') return new AccountActionError(409, 'ALREADY_STUDENT', 'This account is already a student.');
  if (user.role !== 'teacher') return new AccountActionError(409, 'NOT_A_TEACHER', 'Only teacher accounts can be changed to a student.');
  if (accountStatusOf(user) !== 'active') return new AccountActionError(409, 'ACCOUNT_INACTIVE', 'This account is suspended or removed.');
  return null;
}
const blocked = holdings => Object.values(holdings.blockers).some(n => n > 0);

async function previewChangeToStudent(targetId) {
  const user = await User.findById(targetId).select('email displayName role isActive accountStatus createdAt plan').lean();
  if (!user) throw new AccountActionError(404, 'USER_NOT_FOUND', 'User not found.');
  const reason = teacherIneligibility(user);
  const holdings = user.role === 'teacher' ? await teacherHoldings(user) : { blockers: { classes: 0, assignmentsWithWork: 0, institutionRoles: 0 }, keeps: { plan: null, credits: null } };
  const code = reason ? reason.code : (blocked(holdings) ? 'TEACHER_HAS_DATA' : null);
  return { user: publicAccount(user), eligible: !code, reason: code, ...holdings };
}

/** Same user record (login, email, id); old sessions are refused (roleChangedAt). Plan, wallet and credits are kept. */
async function changeTeacherToStudent({ admin, targetId, requestId, reason }) {
  const why = cleanReason(reason);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const user = await User.findById(targetId);
    if (!user) throw new AccountActionError(404, 'USER_NOT_FOUND', 'User not found.');
    await assertTargetAllowed(admin, user);
    if (user.role === 'student' && user.roleChange?.requestId === requestId && String(user.roleChange?.by) === String(admin._id)) {
      return { user: publicAccount(user), changedAt: user.roleChangedAt, idempotent: true, keeps: (await teacherHoldings(user)).keeps };
    }
    const ineligible = teacherIneligibility(user);
    if (ineligible) throw ineligible;
    const holdings = await teacherHoldings(user);
    if (blocked(holdings)) {
      throw new AccountActionError(409, 'TEACHER_HAS_DATA', 'This teacher still owns classes, assignments with student work or an institution role.', holdings.blockers);
    }
    const now = new Date();
    const changed = await User.findOneAndUpdate({ _id: user._id, role: 'teacher', ...statusFilter('active') }, { $set: {
      role: 'student', roleChangedAt: now, roleChange: { from: 'teacher', to: 'student', at: now, by: admin._id, requestId } } }, { returnDocument: 'after' });
    if (!changed) continue;
    logger.info({ event: 'user.role_changed', userId: String(changed._id), adminUserId: String(admin._id), from: 'teacher', to: 'student' });
    closeStreams(changed._id);
    await stopRenewals(changed._id, 'Account changed to a student account');
    await writeAudit({ admin, user: changed, action: 'USER_ROLE_CHANGED', before: { role: 'teacher' }, after: { role: 'student' }, requestId,
      reason: why || 'Admin changed a teacher account to a student account', changedFields: ['role'],
      note: `kept: plan ${holdings.keeps.plan ?? 'none'}, credits ${holdings.keeps.credits ?? 'none'}` });
    return { user: publicAccount(changed), changedAt: now, idempotent: false, keeps: holdings.keeps };
  }
  throw new AccountActionError(409, 'ROLE_CHANGED_MEANWHILE', 'This account was changed meanwhile. Search again to see its current role.');
}

// ---- New work for a suspended or removed teacher, or one who changed their own role to student ----

/** Sent when a class, assignment or set belongs to a suspended or removed teacher, or to one who is now a student: no new work or member; existing work stays readable. */
const NOT_ACCEPTING_WORK = Object.freeze({ status: 403, code: 'TEACHER_ACCOUNT_INACTIVE', message: 'This class is not accepting new work right now. Contact your teacher.' });

/** True when the owner's account is active and is not a student account now (the guest intake checks the same). */
async function teacherAcceptsWork(teacherId) {
  if (!teacherId) return false;
  return Boolean(await User.exists({ _id: teacherId, isActive: { $ne: false }, role: { $ne: 'student' } }));
}

// ---- Audit log of one account ----

const AUDIT_ACTIONS = ['USER_SUSPENDED', 'USER_UNSUSPENDED', 'USER_REMOVED', 'USER_RESTORED', 'USER_ROLE_CHANGED', 'USER_ROLE_CHANGED_SELF', 'USER_DEACTIVATED'];

async function auditLog(targetId, { limit = 50 } = {}) {
  const user = await User.findById(targetId).select('_id').lean();
  if (!user) throw new AccountActionError(404, 'USER_NOT_FOUND', 'User not found.');
  const entries = await AdminAuditLog.find({ targetType: 'User', targetId: String(targetId), action: { $in: AUDIT_ACTIONS } })
    .sort({ createdAt: -1, _id: -1 }).limit(limit).lean();
  const adminIds = [...new Set(entries.map(e => String(e.adminUserId)))];
  const admins = new Map((await User.find({ _id: { $in: adminIds } }).select('email displayName').lean()).map(a => [String(a._id), a]));
  return { entries: entries.map(e => {
    const by = admins.get(String(e.adminUserId));
    return { _id: String(e._id), action: e.action, at: e.createdAt, by: by ? { _id: String(by._id), email: by.email, displayName: by.displayName || null } : null,
      before: e.before || null, after: e.after || null, reason: e.reason || null };
  }) };
}

/** Admin list: search by email or name, filter by role and status. Removed accounts are listed only when asked for. */
async function search({ q = '', page = 1, limit = 25, role, status }) {
  const text = String(q || '').trim().slice(0, 100);
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = [];
  if (text) parts.push({ $or: [{ email: { $regex: escaped, $options: 'i' } }, { displayName: { $regex: escaped, $options: 'i' } }] });
  if (['teacher', 'student', 'admin'].includes(role)) parts.push({ role });
  if (STATUSES.includes(status)) parts.push(statusFilter(status));
  else parts.push({ accountStatus: { $ne: 'removed' } });
  const filter = parts.length === 1 ? parts[0] : { $and: parts };
  const [users, total] = await Promise.all([
    User.find(filter).select('email displayName role isActive accountStatus createdAt').sort({ email: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    User.countDocuments(filter)
  ]);
  return { users: users.map(publicAccount), pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } };
}

module.exports = { changeStatus, previewChangeToStudent, changeTeacherToStudent, auditLog, search, accountStatusOf, statusFilter, publicAccount,
  assertTargetAllowed, assertAdminsRemain, AccountActionError, ACTIONS, REASON_MAX, teacherAcceptsWork, NOT_ACCEPTING_WORK,
  // also used by the account owner's own deletion (selfDeletion.service.js)
  syncFirebase, closeStreams, writeAudit };
