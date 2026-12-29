'use strict';
// AI rubric conversions, 10 per 15 minutes per teacher: one counter for "Use as rubric" (referenceFile.routes) and PDF import in the rubric
// editor (rubric.routes), so together they allow no more AI calls than before.
const { createUserRateLimiter } = require('./rateLimit.middleware');

const configured = Number(process.env.REFERENCE_RUBRIC_RATE_LIMIT_MAX);
module.exports = createUserRateLimiter({ windowMs: 15 * 60 * 1000, limit: Number.isInteger(configured) && configured > 0 ? configured : 10,
  event: 'REFERENCE_RUBRIC_RATE_LIMITED', reason: 'reference_rubric_draft', responseCode: 'REFERENCE_RUBRIC_RATE_LIMITED',
  responseMessage: 'Too many rubric conversions. Please wait a few minutes and try again.' });
