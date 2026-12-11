const mongoose = require('mongoose');

const User = require('../models/user.model');
const { verifyJwt } = require('../utils/jwt');
const { BLOCKED_MESSAGE } = require('../constants/accountStatus');

const logger = require('../utils/logger');

function getBearerToken(req) {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;

  const [type, token] = header.split(' ');
  if (type !== 'Bearer' || !token) return null;

  return token.trim();
}

/**
 * True when the token was issued before an admin changed the account's role (it still carries the old role) or ended its sessions
 * (suspended or removed it: the token stays refused after the account is unsuspended or restored). Same second = accepted.
 */
function issuedBeforeRoleChange(payload, user) {
  const times = [user && user.roleChangedAt, user && user.sessionsRevokedAt].map(t => (t ? new Date(t).getTime() : NaN)).filter(Number.isFinite);
  if (!times.length) return false;
  const changedAt = Math.max(...times);
  const issuedAt = Number(payload && payload.iat);
  return !Number.isFinite(issuedAt) || issuedAt < Math.floor(changedAt / 1000);
}

function authError(res, status, code, message) {
  return res.status(status).json({ success: false, code, message });
}

async function verifyJwtToken(req, res, next) {
  try {
    const token = getBearerToken(req);

    if (!token) {
      return authError(res, 401, 'AUTH_REQUIRED', 'Authentication is required');
    }

    const payload = verifyJwt(token);
    const userId = payload && payload.id;

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return authError(res, 401, 'AUTH_INVALID', 'Authentication is invalid');
    }

    const user = await User.findById(userId);

    if (!user) {
      return authError(res, 401, 'AUTH_INVALID', 'Authentication is invalid');
    }

    if (user.isActive === false) {
      return authError(res, 403, 'ACCOUNT_INACTIVE', BLOCKED_MESSAGE);
    }

    if (issuedBeforeRoleChange(payload, user)) {
      return authError(res, 401, 'AUTH_EXPIRED', 'Your account was changed. Please sign in again.');
    }

    req.user = user;
    req.jwt = payload;

    return next();
  } catch (err) {
    const expired = err && err.name === 'TokenExpiredError';
    if (!expired && !['JsonWebTokenError','NotBeforeError'].includes(err?.name)) {
      logger.error({event:'auth.lookup.failed',errorName:err?.name});
      return authError(res,503,'AUTH_UNAVAILABLE','Authentication is temporarily unavailable');
    }
    return authError(
      res,
      401,
      expired ? 'AUTH_EXPIRED' : 'AUTH_INVALID',
      expired ? 'Authentication has expired' : 'Authentication is invalid'
    );
  }
}

module.exports = { getBearerToken, verifyJwtToken, issuedBeforeRoleChange };
