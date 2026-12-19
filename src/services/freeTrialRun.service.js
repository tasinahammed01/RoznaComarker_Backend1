'use strict';
// One free try between its slot and its result: who holds the slot, how many image checks are left, how many trials are being marked, and
// what the visitor may be told. Every step that leads to a paid call is one conditional update, so two requests can never both pass.
const crypto = require('crypto');
const SourceFidelityEvidence = require('../models/SourceFidelityEvidence');
const Submission = require('../models/Submission');
const TrialRun = require('../models/TrialRun');
const TrialSession = require('../models/TrialSession');
const slots = require('./freeTrialSlots.service');
const { fail, hash } = require('./guestAccess.service');
const { workerConfig } = require('./assessmentRecovery.service');

const { CHECKS_PER_TRY } = slots;
const RUN_GRACE_MS = 5 * 60 * 1000; // a place whose submission was never saved
const RUN_MAX_MS = 2 * 60 * 60 * 1000; // never hold a place longer than this, whatever happened to the marking
const alive = now => ({ expiresAt: { $gt: now } });

/** The try this browser and token belong to: { state: 'reserved' | 'used', ... }. Throws when there is none or its time is over. */
async function findTry({ visitorId, token, now = new Date() }) {
  const unknown = () => fail(401, 'Please start your free try again.', 'TRIAL_SESSION_INVALID');
  if (!/^[\w-]{43}$/.test(String(token || '')) || !slots.validVisitorId(visitorId)) throw unknown();
  const session = await TrialSession.findById(slots.visitorKey(visitorId)).select('+tokenHash').lean();
  if (!session?.tokenHash || !crypto.timingSafeEqual(Buffer.from(session.tokenHash), Buffer.from(hash(token)))) throw unknown();
  if (!['reserved', 'used'].includes(session.state) || !(session.expiresAt > now)) throw slots.expired();
  return session;
}

/** Uses one of the image checks of this try, and one of the day's and month's. Called before anything that costs money. Returns the checks left. */
async function takeCheck(session, { settings, now = new Date() }) {
  const held = { _id: session._id, tokenHash: session.tokenHash, state: 'reserved', ...alive(now) };
  const taken = await TrialSession.findOneAndUpdate({ ...held, imageChecks: { $not: { $gte: CHECKS_PER_TRY } } }, { $inc: { imageChecks: 1 } }, { new: true }).lean();
  if (!taken) {
    if (await TrialSession.exists(held)) throw fail(429, `You have used all ${CHECKS_PER_TRY} file checks of your free try.`, 'TRIAL_CHECKS_USED');
    throw slots.expired();
  }
  if (!(await slots.takeCheckOfDay({ settings, now }))) {
    await TrialSession.updateOne({ _id: session._id }, { $inc: { imageChecks: -1 } });
    throw slots.full();
  }
  return CHECKS_PER_TRY - taken.imageChecks;
}

/** Remembers a file that passed, so exactly these bytes can be submitted without reading them again. */
const rememberPassed = (session, fileSha) => TrialSession.updateOne({ _id: session._id, tokenHash: session.tokenHash }, { $addToSet: { passedFiles: fileSha } });

const CHARS_PER_WORD = 8; // more than ordinary writing needs (about 6 with the space), so text without spaces cannot get around the limit
const tooLong = () => fail(422, 'This text is too long for a free try, please upload a shorter one.', 'TRIAL_TEXT_TOO_LONG');
/** Whether the text read from all pages is within the limit. It reads the saved readings of the file check, the same ones marking uses. */
async function textFits(bindings, maxWords) {
  const readings = await SourceFidelityEvidence.find({ _id: { $in: bindings.map(binding => binding.key) } }).select('+payload').lean();
  const pages = bindings.map(binding => readings.find(reading => String(reading._id) === binding.key)?.payload?.primary?.activeTranscript);
  if (!pages.length || pages.some(page => typeof page !== 'string')) throw new Error('The reading of a checked page is missing.');
  const text = pages.join('\n');
  return (text.match(/\S+/gu) || []).length <= maxWords && text.length <= maxWords * CHARS_PER_WORD;
}

/**
 * ready, failed or processing. A trial is marked once: it is created with one attempt left, so when that attempt holds no live lease
 * any more and the result is not complete, it has failed for good.
 */
function statusOf(submission, now = new Date()) {
  if (!submission) return 'failed';
  if (submission.assessmentStatus === 'complete') return 'ready';
  const attempted = Number(submission.analysisAttempt || 0) >= workerConfig().maxAttempts;
  const running = submission.analysisLeaseOwner && submission.analysisLeaseExpiresAt > now;
  return attempted && !running ? 'failed' : 'processing';
}
const STATUS_FIELDS = 'assessmentStatus analysisAttempt analysisLeaseOwner analysisLeaseExpiresAt';
const loadStatus = async (submissionId, now) => {
  const submission = await Submission.findById(submissionId).select(STATUS_FIELDS).lean();
  return { saved: Boolean(submission), status: statusOf(submission, now) };
};

/** What the visitor may be told about their try. */
async function tryStatus(session, now = new Date()) {
  if (session.state === 'reserved') return 'reserved';
  const { saved, status } = await loadStatus(session.submissionId, now);
  return !saved && session.submittedAt > new Date(now.getTime() - RUN_GRACE_MS) ? 'processing' : status;
}

async function isFree(run, now) {
  if (!run) return true;
  const age = now.getTime() - run.claimedAt.getTime();
  if (age > RUN_MAX_MS) return true;
  const { saved, status } = await loadStatus(run.submissionId, now);
  return saved ? status !== 'processing' : age > RUN_GRACE_MS;
}
const runIds = max => Array.from({ length: max }, (_, index) => `run:${index}`);
const busy = () => fail(503, 'Other free tries are being marked right now. Please try again in a few minutes.', 'TRIAL_BUSY');

/** Whether one more trial could be marked now. Reads only (asked before the upload). */
async function hasFreePlace(max, now = new Date()) {
  for (const id of runIds(max)) if (await isFree(await TrialRun.findById(id).lean(), now)) return true;
  return false;
}

/** Takes one of the `max` marking places for this submission, or throws TRIAL_BUSY. One document per place, so never more than `max`. */
async function takePlace({ submissionId, max, now = new Date() }) {
  const mine = { submissionId, claimedAt: now };
  for (const id of runIds(max)) {
    const run = await TrialRun.findById(id).lean();
    if (!run) {
      try { await TrialRun.create({ _id: id, ...mine }); return; }
      catch (error) { if (error?.code !== 11000) throw error; continue; }
    }
    if (await isFree(run, now) && await TrialRun.findOneAndUpdate({ _id: id, submissionId: run.submissionId }, { $set: mine })) return;
  }
  throw busy();
}
const leavePlace = submissionId => TrialRun.deleteOne({ submissionId });

/** Turns the held slot into a used one for this submission. From here the slot is never given back. */
async function useSlot(session, { submissionId, retentionDays, now = new Date() }) {
  const used = await TrialSession.updateOne({ _id: session._id, tokenHash: session.tokenHash, state: 'reserved', ...alive(now) },
    { $set: { state: 'used', submissionId, submittedAt: now, expiresAt: new Date(now.getTime() + retentionDays * 86400000) } });
  if (!used.matchedCount) throw slots.expired();
}
/** Only when the submission was certainly not saved: the visitor has the slot again, with at least the time that was left. */
const returnSlot = (session, submissionId) => TrialSession.updateOne({ _id: session._id, state: 'used', submissionId },
  { $set: { state: 'reserved', expiresAt: session.expiresAt }, $unset: { submissionId: 1, submittedAt: 1 } });

module.exports = { findTry, takeCheck, rememberPassed, textFits, tooLong, tryStatus, hasFreePlace, takePlace, leavePlace, useSlot, returnSlot, busy };
