'use strict';
// A signed-in teacher or student keeps their free try in their account, and later opens or deletes it.
//
// Who may keep a try: only the browser that made it. Keeping needs the same visitor id and token the try's own pages use (findTry), so an id
// alone, or a token from another browser, is refused. A try is kept once, by one account: one conditional update of its session sets
// keptBy, so two requests (or two accounts) at the same moment can never both win. Asking again from the same account answers the same.
//
// What changes: the session remembers the account (keptBy, keptAt, keepConsentVersion, keepMethod), the submission names it (trialOwner, never read
// unless asked for), and the upload's storage moves from the demo teacher to the account. This result stays the one the free try showed
// (lockedResult); the whole text is checked once per account as a second submission (freeTrialFull.service.js), which is removed with it. The 7-day cleanup skips a kept try (freeTrialCleanup.service.js); it is
// removed when its owner deletes it here or deletes their account (selfDeletion.service.js), by the same removal the cleanup uses.
const mongoose = require('mongoose');
const File = require('../models/File');
const Submission = require('../models/Submission');
const TrialSession = require('../models/TrialSession');
const User = require('../models/user.model');
const { keepRecord } = require('../config/freeTrial');
const { bytesToMB } = require('../middlewares/usage.middleware');
const { lockedResult } = require('./freeTrialResult.service');
const { removeTrials } = require('./freeTrialCleanup.service');
const runs = require('./freeTrialRun.service');
const { fail } = require('./guestAccess.service');
const logger = require('../utils/logger');

const ROLES = ['teacher', 'student'];
const notFound = () => fail(404, 'Not found.', 'TRIAL_NOT_FOUND');

/** The storage of the uploaded file moves to the account once: only the request that changes the file's owner moves the numbers. */
async function moveStorage(submission, userId) {
  if (!submission.file) return;
  const before = await File.findOneAndUpdate({ _id: submission.file, type: 'submissions', uploadedBy: { $ne: userId } },
    { $set: { uploadedBy: userId } }, { returnDocument: 'before' }).select('uploadedBy sizeBytes').lean();
  if (!before) return;
  const mb = bytesToMB(before.sizeBytes);
  if (before.uploadedBy) await User.updateOne({ _id: before.uploadedBy }, [{ $set: { 'usage.storageMB': { $max: [0,
    { $subtract: [{ $ifNull: ['$usage.storageMB', 0] }, mb] }] } } }], { updatePipeline: true });
  await User.updateOne({ _id: userId }, { $inc: { 'usage.storageMB': mb } });
}

/** The steps after the session was claimed. Each can run again, so a request that stopped half-way is finished by the next one. */
async function finish(session, userId) {
  await Submission.updateOne({ _id: session.submissionId, freeTrial: true, trialOwner: { $exists: false } }, { $set: { trialOwner: userId } });
  const submission = await Submission.findOne({ _id: session.submissionId, freeTrial: true, trialOwner: userId }).select('+trialOwner file').lean();
  if (!submission) throw Object.assign(new Error('The kept try is owned by another account.'), { name: 'TrialOwnerMismatch' });
  await moveStorage(submission, userId);
  return { id: String(session.submissionId) };
}

/**
 * Keeps this browser's finished try in the account. Answers { id } (the kept try's id). Refused with: 400 TRIAL_KEEP_CONSENT_NEEDED,
 * 401 TRIAL_SESSION_INVALID (no try, or not this browser's token), 409 TRIAL_EXPIRED (its 7 days are over or it was removed),
 * 409 TRIAL_NOT_SENT, 409 TRIAL_NOT_READY, 409 TRIAL_FAILED, 409 TRIAL_ALREADY_KEPT (by another account).
 */
async function keepTry({ user, visitorId, token, keepConsent, method, now = new Date() }) {
  if (!user || !ROLES.includes(user.role)) throw fail(403, 'Only teacher and student accounts can keep a free try.', 'TRIAL_KEEP_ROLE');
  if (keepConsent !== true) throw fail(400, 'Please agree to keep your free try in your account.', 'TRIAL_KEEP_CONSENT_NEEDED');
  const session = await runs.findTry({ visitorId, token, now });
  if (session.keptBy) {
    if (String(session.keptBy) !== String(user._id)) throw alreadyKept();
    return finish(session, user._id);
  }
  if (session.state !== 'used' || !session.submissionId) throw fail(409, 'This free try has not been sent yet.', 'TRIAL_NOT_SENT');
  const status = await runs.tryStatus(session, now);
  if (status === 'processing') throw fail(409, 'Your free try is still being marked. Please try again in a minute.', 'TRIAL_NOT_READY');
  if (status !== 'ready') throw fail(409, 'This free try could not be marked, so there is nothing to keep.', 'TRIAL_FAILED');

  const claimed = await TrialSession.findOneAndUpdate({ _id: session._id, tokenHash: session.tokenHash, state: 'used', submissionId: session.submissionId,
    expiresAt: { $gt: now }, cleanedAt: { $exists: false }, keptBy: { $exists: false } },
  { $set: { keptBy: user._id, keptAt: now, ...keepRecord(method) } }, { returnDocument: 'after' }).lean();
  if (!claimed) {
    // Someone else won the same moment, or the try ended meanwhile: say which.
    const latest = await TrialSession.findById(session._id).lean();
    if (latest?.keptBy && String(latest.keptBy) === String(user._id)) return finish(latest, user._id);
    if (latest?.keptBy) throw alreadyKept();
    throw fail(409, 'Your free result is no longer available.', 'TRIAL_EXPIRED');
  }
  logger.info({ event: 'free_trial_kept', submissionId: String(claimed.submissionId), role: user.role });
  return finish(claimed, user._id);
}
const alreadyKept = () => fail(409, 'This free try is already kept in another account.', 'TRIAL_ALREADY_KEPT');

/** A kept try of this account, or 404 (also for an id that is not a kept try, or not this account's). */
async function ownKept(userId, id) {
  if (!mongoose.Types.ObjectId.isValid(String(id || '')) || String(new mongoose.Types.ObjectId(String(id))) !== String(id)) throw notFound();
  const submission = await Submission.findOne({ _id: id, freeTrial: true, trialFull: { $ne: true }, trialOwner: userId }).select('_id submittedAt createdAt').lean();
  if (!submission) throw notFound();
  return submission;
}

/** The account's kept tries, newest first: their ids and when they were sent. Nothing else. */
async function listKept(userId) {
  const kept = await Submission.find({ freeTrial: true, trialFull: { $ne: true }, trialOwner: userId }).select('_id submittedAt createdAt').sort({ _id: -1 }).lean();
  return kept.map(item => ({ id: String(item._id), submittedAt: item.submittedAt || item.createdAt || null }));
}

/** One kept try: the same result the free try showed. */
async function keptResult(userId, id) {
  const submission = await ownKept(userId, id);
  const result = await lockedResult(submission._id);
  if (!result) throw notFound();
  return { id: String(submission._id), submittedAt: submission.submittedAt || submission.createdAt || null, result };
}

/** Deletes a kept try with everything it left, as the cleanup would. */
async function deleteKept(userId, id, now = new Date()) {
  const submission = await ownKept(userId, id);
  const session = await TrialSession.findOne({ submissionId: submission._id, keptBy: userId }).lean();
  if (!session) throw notFound();
  const report = await removeTrials([session], { now, dryRun: false, owner: userId });
  if (report.failed || !report.trials) throw new Error('The kept try could not be deleted.');
  logger.info({ event: 'free_trial_kept_deleted', submissionId: String(submission._id) });
  return { deleted: true };
}

/** Every try kept by this account, removed (account deletion). Returns how many; one that fails is logged by removeTrials. */
async function deleteAllKept(userId, now = new Date()) {
  const sessions = await TrialSession.find({ keptBy: userId, submissionId: { $exists: true } }).lean();
  if (!sessions.length) return 0;
  const report = await removeTrials(sessions, { now, dryRun: false, owner: userId });
  return report.trials;
}

module.exports = { keepTry, listKept, keptResult, deleteKept, deleteAllKept, ownKept };
