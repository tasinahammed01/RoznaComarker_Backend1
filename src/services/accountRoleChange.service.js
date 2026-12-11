'use strict';
// Admin changes a student account to a teacher account (only that direction).
// Same user record: login, email, firebaseUid and _id do not change. The change is one atomic update of the user (role, roleChangedAt and
// the roleChange record with the request id), so a double click or a retry with the same request id is answered as the first one was.
// Tokens issued before roleChangedAt are refused by the JWT middleware (AUTH_EXPIRED): the person signs in again and gets a teacher token.
// Student data (classes joined, submissions, notifications, practice) is not changed or deleted; grades are not touched.
const User = require('../models/user.model');
const Membership = require('../models/membership.model');
const Submission = require('../models/Submission');
const Notification = require('../models/notification.model');
const AdminAuditLog = require('../models/AdminAuditLog');
const { ensureActivePlan } = require('../middlewares/usage.middleware');
const { getOrCreateWallet } = require('./credit.service');
const logger = require('../utils/logger');

const ACTION = 'USER_ROLE_CHANGED';

class RoleChangeError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** Why this account cannot be changed to a teacher, or null when it can. */
function ineligibility(user) {
  if (user.role === 'admin') return new RoleChangeError(409, 'ADMIN_ACCOUNT', 'Admin accounts cannot be changed.');
  if (user.role === 'teacher') return new RoleChangeError(409, 'ALREADY_TEACHER', 'This account is already a teacher.');
  if (user.role !== 'student') return new RoleChangeError(409, 'NOT_A_STUDENT', 'Only student accounts can be changed to a teacher.');
  if (user.isActive === false) return new RoleChangeError(409, 'ACCOUNT_INACTIVE', 'This account is deactivated.');
  return null;
}

/** What the account has as a student. Nothing here is changed by the role change. */
async function studentData(userId) {
  const [activeClasses, leftClasses, submissions, notifications] = await Promise.all([
    Membership.countDocuments({ student: userId, status: 'active' }),
    Membership.countDocuments({ student: userId, status: 'left' }),
    Submission.countDocuments({ student: userId }),
    Notification.countDocuments({ recipient: userId })
  ]);
  return { activeClasses, leftClasses, submissions, notifications };
}

const publicUser = user => ({ _id: String(user._id), email: user.email, displayName: user.displayName || null, role: user.role || null,
  isActive: user.isActive !== false, createdAt: user.createdAt || null });

async function preview(targetId) {
  const user = await User.findById(targetId).select('email displayName role isActive createdAt').lean();
  if (!user) throw new RoleChangeError(404, 'USER_NOT_FOUND', 'User not found.');
  const reason = ineligibility(user);
  return { user: publicUser(user), eligible: !reason, reason: reason ? reason.code : null, studentData: await studentData(user._id) };
}

/** Free plan, credit wallet and the audit record; every step can run again safely (a retry after a failure completes it). */
async function complete(user, admin, requestId) {
  const key = `${user._id}:${requestId}`;
  await AdminAuditLog.findOneAndUpdate({ action: ACTION, idempotencyKey: key }, { $setOnInsert: {
    adminUserId: admin._id, action: ACTION, targetType: 'User', targetId: String(user._id), changedFields: ['role'],
    before: { role: 'student' }, after: { role: 'teacher' }, idempotencyKey: key, status: 'COMPLETED',
    reason: 'Admin changed a student account to a teacher account' } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  await teacherSetup(user);
}

/** A new teacher's setup, as at sign-up: free plan, credit wallet, onboarding bonus (same event key: granted at most once per account).
 *  Also used by the account owner's own role change (selfRoleChange.service.js). Every step can run again safely. */
async function teacherSetup(user) {
  await ensureActivePlan(user);
  await getOrCreateWallet(user);
  try {
    await require('./bonusReward.service').grantConfiguredBonus({ eventType: 'ONBOARDING_COMPLETION', eventKey: String(user._id), userId: user._id, sourceId: user._id });
  } catch (error) {
    logger.error({ event: 'bonus_reward_failed', userId: String(user._id), eventType: 'ONBOARDING_COMPLETION', error: error?.message });
  }
}

async function changeStudentToTeacher({ admin, targetId, requestId }) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const user = await User.findById(targetId);
    if (!user) throw new RoleChangeError(404, 'USER_NOT_FOUND', 'User not found.');
    // The same request again (double click, retry): answer as the first one, finishing anything it did not finish.
    if (user.role === 'teacher' && user.roleChange?.requestId === requestId && String(user.roleChange?.by) === String(admin._id)) {
      await complete(user, admin, requestId);
      return { user: publicUser(user), changedAt: user.roleChangedAt, idempotent: true };
    }
    const reason = ineligibility(user);
    if (reason) throw reason;
    const now = new Date();
    const changed = await User.findOneAndUpdate({ _id: user._id, role: 'student', isActive: { $ne: false } }, { $set: {
      role: 'teacher', roleChangedAt: now, roleChange: { from: 'student', to: 'teacher', at: now, by: admin._id, requestId } } }, { new: true });
    if (!changed) continue; // changed meanwhile (a concurrent click): read it again and answer from what it is now
    logger.info({ event: 'user.role_changed', userId: String(changed._id), adminUserId: String(admin._id), from: 'student', to: 'teacher' });
    await complete(changed, admin, requestId);
    return { user: publicUser(changed), changedAt: now, idempotent: false };
  }
  throw new RoleChangeError(409, 'ROLE_CHANGED_MEANWHILE', 'This account was changed meanwhile. Search again to see its current role.');
}

async function search({ q = '', page = 1, limit = 25 }) {
  const text = String(q || '').trim().slice(0, 100);
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const filter = text ? { $or: [{ email: { $regex: escaped, $options: 'i' } }, { displayName: { $regex: escaped, $options: 'i' } }] } : {};
  const [users, total] = await Promise.all([
    User.find(filter).select('email displayName role isActive createdAt').sort({ email: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    User.countDocuments(filter)
  ]);
  return { users: users.map(publicUser), pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } };
}

module.exports = { changeStudentToTeacher, preview, search, studentData, teacherSetup, RoleChangeError, ACTION };
