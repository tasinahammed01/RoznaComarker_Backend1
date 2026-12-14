const mongoose = require('mongoose');

const User = require('../models/user.model');
const Class = require('../models/class.model');
const Membership = require('../models/membership.model');
const logger = require('../utils/logger');

const { ensureActivePlan } = require('../middlewares/usage.middleware');
const { signJwt } = require('../utils/jwt');

function sendSuccess(res, data) {
  return res.json({
    success: true,
    data
  });
}

function sendError(res, statusCode, message) {
  return res.status(statusCode).json({
    success: false,
    message
  });
}

function toUserLookupDto(user) {
  return {
    _id: user._id,
    email: user.email,
    displayName: user.displayName,
    institution: user.institution,
    bio: user.bio,
    photoURL: user.photoURL,
    role: user.role
  };
}

async function mayLookupUser(requester, target) {
  if (!requester || !target) return false;
  if (requester.role === 'admin' || String(requester._id) === String(target._id)) return true;
  // A class member may have changed their own role to teacher meanwhile: the active membership decides, never for an admin account.
  if (requester.role !== 'teacher' || target.role === 'admin') return false;

  const classIds = await Class.find({ teacher: requester._id, isActive: true }).distinct('_id');
  if (!classIds.length) return false;
  return Boolean(await Membership.exists({
    student: target._id,
    class: { $in: classIds },
    status: 'active'
  }));
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function clampNumber(value, { min, max, fallback }) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeClassroomDefaultsPayload(payload) {
  const obj = payload && typeof payload === 'object' ? payload : {};
  const gradingScaleRaw = typeof obj.gradingScale === 'string' ? obj.gradingScale.trim().toLowerCase() : null;
  const gradingScaleAllowed = ['score_0_100', 'grade_a_f', 'pass_fail'];
  const gradingScale = gradingScaleAllowed.includes(String(gradingScaleRaw)) ? String(gradingScaleRaw) : undefined;

  const latePenalty = typeof obj.lateSubmissionPenaltyPercent !== 'undefined'
    ? clampNumber(obj.lateSubmissionPenaltyPercent, { min: 0, max: 100, fallback: undefined })
    : undefined;

  const autoPublishGrades = typeof obj.autoPublishGrades === 'boolean' ? obj.autoPublishGrades : undefined;

  if (!gradingScale && typeof latePenalty === 'undefined' && typeof autoPublishGrades === 'undefined') return null;

  return {
    ...(gradingScale ? { gradingScale } : {}),
    ...(typeof latePenalty === 'number' ? { lateSubmissionPenaltyPercent: latePenalty } : {}),
    ...(typeof autoPublishGrades === 'boolean' ? { autoPublishGrades } : {})
  };
}

async function createOrGetUser(req, res) {
  if (process.env.NODE_ENV !== 'development') {
    return res.status(404).json({ message: 'Not found' });
  }
  try {
    const { firebaseUid, email, displayName, photoURL } = req.body || {};

    if (!isNonEmptyString(firebaseUid)) {
      return sendError(res, 400, 'firebaseUid is required');
    }

    if (!isNonEmptyString(email)) {
      return sendError(res, 400, 'email is required');
    }

    const normalizedFirebaseUid = firebaseUid.trim();
    const normalizedEmail = email.trim().toLowerCase();

    const existingUser = await User.findOne({ firebaseUid: normalizedFirebaseUid });
    if (existingUser) {
      try {
        await ensureActivePlan(existingUser);
      } catch (err) {
        return sendError(res, 500, 'Failed to initialize subscription');
      }
      return sendSuccess(res, existingUser);
    }

    const createdUser = await User.create({
      firebaseUid: normalizedFirebaseUid,
      email: normalizedEmail,
      displayName: isNonEmptyString(displayName) ? displayName.trim() : undefined,
      photoURL: isNonEmptyString(photoURL) ? photoURL.trim() : undefined
      // role defaults to student (schema)
    });

    try {
      await ensureActivePlan(createdUser);
    } catch (err) {
      return sendError(res, 500, 'Failed to initialize subscription');
    }

    return sendSuccess(res, createdUser);
  } catch (err) {
    if (err && err.code === 11000) {
      // Another request likely created the user concurrently
      const keyValue = err.keyValue || {};
      const firebaseUid = keyValue.firebaseUid;

      if (firebaseUid) {
        const user = await User.findOne({ firebaseUid });
        if (user) {
          return sendSuccess(res, user);
        }
      }

      return sendError(res, 409, 'User already exists');
    }

    return sendError(res, 500, 'Failed to create or get user');
  }
}

async function getMe(req, res) {
  try {
    const user = req && req.user;
    if (!user) {
      return sendError(res, 401, 'Unauthorized');
    }

    return sendSuccess(res, {
      id: user._id,
      email: user.email,
      displayName: user.displayName,
      institution: user.institution,
      bio: user.bio,
      aiConfig: user.aiConfig,
      classroomDefaults: user.classroomDefaults,
      photoURL: user.photoURL,
      role: user.role
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch user');
  }
}

async function updateMe(req, res) {
  let failureStage = 'request_processing';
  try {
    const user = req && req.user;
    if (!user) {
      return sendError(res, 401, 'Unauthorized');
    }

    const { displayName, institution, bio, classroomDefaults } = req.body || {};

    if (typeof displayName === 'string') {
      user.displayName = displayName.trim();
    }

    if (typeof institution === 'string') {
      user.institution = institution.trim();
    }

    if (typeof bio === 'string') {
      user.bio = bio.trim();
    }

    // AI grading settings (aiConfig) are per assignment now (services/assignmentAiGrading.service.js): a sent aiConfig is ignored, and the
    // stored profile values are kept untouched (read only for essay assignments not migrated yet).

    const nextDefaults = normalizeClassroomDefaultsPayload(classroomDefaults);
    if (nextDefaults) {
      user.classroomDefaults = {
        ...(user.classroomDefaults && typeof user.classroomDefaults === 'object' ? user.classroomDefaults.toObject?.() || user.classroomDefaults : {}),
        ...nextDefaults
      };
    }

    failureStage = 'user_validation_and_save';
    // Older records can contain unrelated fields that no longer satisfy the current schema.
    // Validate every field changed by this request without blocking on untouched legacy data.
    const saved = await user.save({ validateModifiedOnly: true });

    failureStage = 'response_serialization';
    return sendSuccess(res, {
      id: saved._id,
      email: saved.email,
      displayName: saved.displayName,
      institution: saved.institution,
      bio: saved.bio,
      aiConfig: saved.aiConfig,
      classroomDefaults: saved.classroomDefaults,
      photoURL: saved.photoURL,
      role: saved.role
    });
  } catch (err) {
    if (!err?.updateMePropagationLogged) {
      logger.error({
        event: 'users.updateMe.failed',
        stage: failureStage,
        userId: req?.user?._id ? String(req.user._id) : null,
        role: req?.user?.role || null,
        bodyKeys: Object.keys(req?.body || {}),
        error: err instanceof Error ? {
          name: err.name,
          message: err.message,
          code: err.code,
          errors: err.errors,
          stack: err.stack
        } : err
      });
    }
    return sendError(
      res,
      500,
      process.env.NODE_ENV === 'production'
        ? 'Failed to update profile'
        : (err?.message || 'Failed to update profile')
    );
  }
}

async function uploadMyAvatar(req, res) {
  try {
    const user = req && req.user;
    if (!user) {
      return sendError(res, 401, 'Unauthorized');
    }

    const file = req && req.file;
    if (!file || !file.filename) {
      return sendError(res, 400, 'No file provided');
    }

    const urlPath = `/uploads/avatars/${encodeURIComponent(file.filename)}`;
    user.photoURL = urlPath;
    const saved = await user.save();

    return res.json({
      success: true,
      data: {
        photoURL: saved.photoURL
      }
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to upload avatar');
  }
}

async function setMyRole(req, res) {
  try {
    const role = req && req.body && req.body.role;

    if (!isNonEmptyString(role)) {
      return sendError(res, 400, 'role is required');
    }

    const normalizedRole = role.trim();
    if (!['teacher', 'student'].includes(normalizedRole)) return sendError(res, 400, 'Invalid role');

    const user = req && req.user;

    if (!user) {
      return sendError(res, 401, 'Unauthorized');
    }

    if (user.role === 'teacher' || user.role === 'student' || user.role === 'admin') {
      return res.status(409).json({
        success: false,
        code: 'ROLE_ALREADY_FINALIZED',
        message: 'Your account role has already been selected'
      });
    }

    const persisted = await User.findOneAndUpdate(
      { _id: user._id, role: null, isActive: true },
      { $set: { role: normalizedRole } },
      { returnDocument: 'after', runValidators: true }
    );
    if (!persisted) return res.status(409).json({ success: false, code: 'ROLE_ALREADY_FINALIZED',
      message: 'Your account role has already been selected' });

    if (normalizedRole === 'teacher') {
      try {
        await require('../services/bonusReward.service').grantConfiguredBonus({ eventType: 'ONBOARDING_COMPLETION',
          eventKey: String(user._id), userId: user._id, sourceId: user._id });
      } catch (rewardError) {
        require('../utils/logger').error({ event: 'bonus_reward_failed', userId: String(user._id),
          eventType: 'ONBOARDING_COMPLETION', error: rewardError?.message });
      }
    }

    const token = signJwt(persisted);

    return res.json({
      success: true,
      token,
      user: {
        id: user._id,
        email: user.email,
        role: persisted.role
      }
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to update role');
  }
}

async function getUserById(req, res) {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, 400, 'Invalid user id');
    }

    const user = await User.findById(id).select('email displayName institution bio photoURL role');
    if (!user) {
      return sendError(res, 404, 'User not found');
    }

    if (!(await mayLookupUser(req.user, user))) return sendError(res, 403, 'Forbidden');
    return sendSuccess(res, toUserLookupDto(user));
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch user');
  }
}

async function getUserByFirebaseUid(req, res) {
  try {
    const { firebaseUid } = req.params;

    if (!isNonEmptyString(firebaseUid)) {
      return sendError(res, 400, 'firebaseUid is required');
    }

    const user = await User.findOne({ firebaseUid: firebaseUid.trim() })
      .select('email displayName institution bio photoURL role');
    if (!user) {
      return sendError(res, 404, 'User not found');
    }

    if (!(await mayLookupUser(req.user, user))) return sendError(res, 403, 'Forbidden');
    return sendSuccess(res, toUserLookupDto(user));
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch user');
  }
}

// The older admin route: the same rules as suspending from the Accounts page (accountStatus.service.js): not the admin's own account or
// another admin, sessions ended, Firebase disabled, one audit entry. The response is the public account only (no firebaseUid, payment or
// internal fields). Calling it again for a suspended account changes nothing.
async function deactivateUser(req, res) {
  const accounts = require('../services/accountStatus.service');
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, 400, 'Invalid user id');
    }

    const result = await accounts.changeStatus({ admin: req.user, targetId: id, action: 'suspend',
      requestId: `legacy-deactivate:${require('crypto').randomUUID()}`, reason: 'Deactivated through PATCH /api/users/:id/deactivate' });
    return sendSuccess(res, result.user);
  } catch (err) {
    if (err instanceof accounts.AccountActionError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
    return sendError(res, 500, 'Failed to deactivate user');
  }
}

async function claimMyReferral(req, res) {
  try {
    if (!req.user) return sendError(res, 401, 'Unauthorized');
    const { claimReferral } = require('../services/referral.service');
    const result = await claimReferral(req.user, req.body?.code);
    return sendSuccess(res, result);
  } catch (err) {
    return sendError(res, 500, 'Failed to apply referral');
  }
}

/** Bug 2: whether the signed-in account may delete itself now, and what stops it (selfDeletion.service.js). */
async function getMyDeletionCheck(req, res) {
  try {
    return res.json({ success: true, data: await require('../services/selfDeletion.service').check(req.user) });
  } catch (err) {
    return sendError(res, 500, 'Could not check your account. Please try again.');
  }
}

/** Bug 2: the account owner deletes their own account (soft; restorable by an admin). Confirmed by typing DELETE. */
async function deleteMyAccount(req, res) {
  const selfDeletion = require('../services/selfDeletion.service');
  try {
    const data = await selfDeletion.removeSelf({ userId: req.user._id, requestId: req.body.requestId, confirm: req.body.confirm });
    return res.json({ success: true, data });
  } catch (err) {
    if (err instanceof selfDeletion.SelfDeletionError) {
      return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.blockers ? { blockers: err.blockers } : {}) });
    }
    require('../utils/logger').error({ event: 'account.self_remove_failed', userId: String(req.user?._id), error: err?.message });
    return res.status(500).json({ success: false, code: 'ACCOUNT_DELETE_FAILED', message: 'Your account could not be deleted. Nothing was changed. Please try again.' });
  }
}

/** Whether the signed-in account may change its own role now (student <-> teacher), and what stops it (selfRoleChange.service.js). */
async function getMyRoleChangeCheck(req, res) {
  try {
    return res.json({ success: true, data: await require('../services/selfRoleChange.service').check(req.user) });
  } catch (err) {
    return sendError(res, 500, 'Could not check your account. Please try again.');
  }
}

/** The account owner changes their own role. Only the signed-in account: any target id in the request is ignored. */
async function changeMyRole(req, res) {
  const selfRoleChange = require('../services/selfRoleChange.service');
  try {
    const data = await selfRoleChange.change({ userId: req.user._id, to: req.body.to, requestId: req.body.requestId });
    return res.json({ success: true, data });
  } catch (err) {
    if (err instanceof selfRoleChange.SelfRoleChangeError) {
      return res.status(err.status).json({ success: false, code: err.code, message: err.message, ...(err.blockers ? { blockers: err.blockers } : {}) });
    }
    require('../utils/logger').error({ event: 'account.self_role_change_failed', userId: String(req.user?._id), error: err?.message });
    return res.status(500).json({ success: false, code: 'ROLE_CHANGE_FAILED', message: 'Your role could not be changed. Please try again.' });
  }
}

module.exports = {
  getMyRoleChangeCheck,
  changeMyRole,
  getMyDeletionCheck,
  deleteMyAccount,
  createOrGetUser,
  setMyRole,
  getMe,
  updateMe,
  uploadMyAvatar,
  getUserById,
  getUserByFirebaseUid,
  claimMyReferral,
  deactivateUser
};
