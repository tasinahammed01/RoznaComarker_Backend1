'use strict';
// The full result of a kept free try: the whole text checked once per account, for its owner only.
//
// It is a second submission next to the kept preview (freeTrial and trialFull, trialOwner the account), which uses the same uploaded file and
// the reading the free try already paid for. So the preview never changes, and everything that keeps a free try apart from ordinary work
// (similarity, emails, guest links, a teacher's removal) also holds here. The demo teacher pays the credit, as for every free try.
//
// Paid once: TrialFullCheck has the account's id as its _id, and every start is one insert or one conditional update made before any paid
// call. A failed check may be started again MAX_STARTS - 1 times; it goes on from the step that failed. Also counted: the day's limit for
// everyone, the shared marking places, and the practice the AI writes and checks.
const fs = require('fs');
const mongoose = require('mongoose');
const File = require('../models/File');
const Submission = require('../models/Submission');
const TrialFullCheck = require('../models/TrialFullCheck');
const TrialSession = require('../models/TrialSession');
const { FULL_CONSENT_VERSION, FULL_KEEP_VERSION, fullCheckOn, readSettings } = require('../config/freeTrial');
const recovery = require('./assessmentRecovery.service');
const { trialProgress } = require('./freeTrialResult.service');
const keep = require('./freeTrialKeep.service');
const runs = require('./freeTrialRun.service');
const slots = require('./freeTrialSlots.service');
const { fail } = require('./guestAccess.service');
const { pendingAnalysisState } = require('./submissionAnalysisLifecycle.service');
const logger = require('../utils/logger');

const MAX_STARTS = 3; // the first start and two more
const MAX_PRACTICE_SETS = 5; // one set is normal; the rest is for sets that failed
const SAVE_MS = 60 * 1000; // a start whose submission is not saved after this long has stopped
const READING_MS = 10 * 60 * 1000; // the worker leaves the submission alone while a lost reading is made again

const off = () => fail(503, 'The full check is not available right now. Please try again later.', 'TRIAL_FULL_OFF');
const dayFull = () => fail(429, "Today's full checks are used up. Please try again tomorrow.", 'TRIAL_FULL_DAY');
const used = () => fail(409, 'Your account has already used its full check on another free try.', 'TRIAL_FULL_USED');
const spent = () => fail(409, 'We could not finish checking your whole text. The first part is still here.', 'TRIAL_FULL_FAILED');

/** none, checking, ready, failed, or used (the account's full check went to another try). */
async function stateOf(userId, sourceId, now = new Date()) {
  const record = await TrialFullCheck.findById(userId).lean();
  if (!record) return { state: 'none', record: null };
  if (String(record.sourceId) !== String(sourceId) || record.deletedAt) return { state: 'used', record };
  const submission = await Submission.findById(record.submissionId).select('assessmentStatus analysisAttempt analysisLeaseOwner analysisLeaseExpiresAt').lean();
  if (!submission) return { state: record.startedAt > new Date(now.getTime() - SAVE_MS) ? 'checking' : 'failed', record };
  return { state: { ready: 'ready', failed: 'failed' }[runs.statusOf(submission, now)] || 'checking', record };
}
/** Kept with the words that say the whole text is checked (config/freeTrial.js): then it starts without another press. */
const agreedAtKeep = session => session?.keepConsentVersion === FULL_KEEP_VERSION;
const sessionOf = (userId, sourceId) => TrialSession.findOne({ submissionId: sourceId, keptBy: userId }).lean();

async function describe(userId, sourceId, now) {
  const { state, record } = await stateOf(userId, sourceId, now);
  const progress = state === 'checking' ? await trialProgress(record.submissionId).catch(() => null) : null;
  return { state, automatic: state === 'none' && agreedAtKeep(await sessionOf(userId, sourceId)), available: fullCheckOn(),
    canRetry: state === 'failed' && record.starts < MAX_STARTS, ...(progress ? { progress } : {}) };
}
/** What the owner is told: { state, automatic, available, canRetry, progress? }. */
async function fullStatus(userId, id, now = new Date()) {
  return describe(userId, (await keep.ownKept(userId, id))._id, now);
}

/** The demo assignment the try was marked with, once it is sure that its owner can pay for one more marking. */
async function payableDemo(assignmentId) {
  const refuse = reason => { logger.warn({ event: 'free_trial_full_unavailable', reason }); return off(); };
  const demo = await require('../controllers/freeTrial.controller').demoContext(assignmentId);
  if (!demo) throw refuse('demo_assignment');
  const credit = await require('./assessmentCreditRouter.service').canRunAssessment({ teacherUserId: demo.owner._id, assignmentId: demo.assignment._id, user: demo.owner });
  if (!credit.allowed) throw refuse('demo_credits');
  return demo;
}
/** The kept file on the disk, or the plain answer that there is nothing left to check. */
async function storedFile(source) {
  const file = await File.findById(source.file).select('path filename').lean();
  const target = file && require('./submissionRemoval.service').safeUploadPath(file.path);
  if (!target || !fs.existsSync(target)) throw fail(409, 'The picture of this free try is no longer available, so it cannot be checked again.', 'TRIAL_FULL_NO_FILE');
  return { path: target, ...(file.filename.endsWith('.pdf') ? { detectedMime: 'application/pdf' } : {}) };
}

/**
 * Lets the marking use the reading of the free try's own file check. Its proof names the account that holds the file, which keeping changed.
 * `run` reads the file once more: only when that reading can no longer be used (the reader or the demo assignment changed since).
 */
async function useReading({ session, source, demo, stored, userId }, run) {
  const reader = require('./gptVisionExact/preflight');
  const proof = await reader.checkPages(await reader.pagesFor(stored), { assignment: demo.assignment, ownerId: `trial:${session._id}`, uploaderId: String(userId) },
    { run, env: { ...process.env, OCR_GPT_VISION_SECOND_READER: 'off' } });
  await File.updateOne({ _id: source.file, uploadedBy: userId }, { $set: { gptSourcePreflight: proof } });
}

/** Saves the submission, or sets a failed one back to the step that failed. One marking attempt, as for every free try. */
async function prepare({ record, source, demo, userId, now, later }) {
  const analysisAttempt = Math.max(0, recovery.workerConfig().maxAttempts - 1);
  const analysisNextRetryAt = later ? new Date(now.getTime() + READING_MS) : undefined;
  const saved = await Submission.findById(record.submissionId).select('ocrStatus ocrJobId').lean();
  if (!saved) {
    const ocrJobId = new mongoose.Types.ObjectId().toString();
    await Submission.create({ _id: record.submissionId, submissionMode: 'guest', freeTrial: true, trialFull: true, trialOwner: userId,
      guest: { displayName: 'Free trial' }, assignment: demo.assignment._id, class: demo.classDoc._id, fileContentIdentity: source.fileContentIdentity,
      files: [source.file], file: source.file, fileOrder: [{ fileId: source.file, order: 0 }], fileUrls: source.fileUrls, fileUrl: source.fileUrl,
      submittedAt: source.submittedAt, status: 'submitted', isLate: false, ...pendingAnalysisState({ ocrJobId, now }), analysisAttempt, analysisNextRetryAt });
    return ocrJobId;
  }
  const restart = saved.ocrStatus !== 'completed';
  const ocrJobId = restart ? new mongoose.Types.ObjectId().toString() : saved.ocrJobId;
  const next = { ...(restart ? pendingAnalysisState({ ocrJobId, now }) : { assessmentStatus: 'started', assessmentErrorCode: undefined, analysisErrorCode: undefined }),
    analysisAttempt, analysisNextRetryAt };
  const $set = {}, $unset = {};
  for (const [key, value] of Object.entries(next)) if (value === undefined) $unset[key] = 1; else $set[key] = value;
  await Submission.updateOne({ _id: record.submissionId, trialFull: true, assessmentStatus: { $ne: 'complete' },
    $or: [{ analysisLeaseExpiresAt: null }, { analysisLeaseExpiresAt: { $lte: now } }] }, { $set, $unset });
  return ocrJobId;
}

/** Holds a marking place and one of the day's checks while `claim` records the start. Both are given back when nothing was started. */
async function counted({ submissionId, settings, now }, claim) {
  await runs.takePlace({ submissionId, max: settings.maxRunning, now });
  let day = false, won = null;
  try {
    day = await slots.takeFullOfDay({ cap: settings.fullDailyCap, now });
    if (!day) throw dayFull();
    won = await claim();
    return won;
  } finally {
    if (!won) {
      if (day) await slots.returnFullOfDay(now);
      await runs.leavePlace(submissionId);
    }
  }
}

/**
 * Starts the full check of a kept try, or answers how the running or finished one stands. `agree` is the press on "Check my whole text" or
 * "Try again"; without it only a try kept with the new words may start.
 */
async function startFull({ user, id, agree, now = new Date() }) {
  const sourceId = (await keep.ownKept(user._id, id))._id;
  const { state, record } = await stateOf(user._id, sourceId, now);
  if (state === 'checking' || state === 'ready') return describe(user._id, sourceId, now);
  if (state === 'used') throw used();
  if (state === 'failed' && record.starts >= MAX_STARTS) throw spent();
  const session = await sessionOf(user._id, sourceId);
  if (!session) throw fail(404, 'Not found.', 'TRIAL_NOT_FOUND');
  if (agree !== true && (state === 'failed' || !agreedAtKeep(session))) throw fail(400, 'Please press the button to have your whole text checked.', 'TRIAL_FULL_CONSENT_NEEDED');
  if (!fullCheckOn()) throw off();

  const source = await Submission.findById(sourceId).select('assignment file fileUrls fileUrl fileContentIdentity submittedAt').lean();
  const demo = await payableDemo(source.assignment), stored = await storedFile(source);
  const { settings } = readSettings(), submissionId = record?.submissionId || new mongoose.Types.ObjectId();
  const agreed = agree === true ? { consentVersion: FULL_CONSENT_VERSION, consentAt: now } : { consentVersion: session.keepConsentVersion, consentAt: session.keptAt };
  let started;
  try {
    started = await counted({ submissionId, settings, now }, async () => {
      if (record) return TrialFullCheck.findOneAndUpdate({ _id: user._id, sourceId, submissionId, starts: record.starts, deletedAt: { $exists: false } },
        { $inc: { starts: 1 }, $set: { startedAt: now } }, { returnDocument: 'after' }).lean();
      try { return (await TrialFullCheck.create({ _id: user._id, sourceId, submissionId, starts: 1, startedAt: now, ...agreed })).toObject(); }
      catch (error) { if (error?.code === 11000) return null; throw error; }
    });
  } catch (error) {
    // Another press won while this one was refused a place: that check is running.
    const latest = await stateOf(user._id, sourceId, now);
    if (latest.state === 'checking' || latest.state === 'ready') return describe(user._id, sourceId, now);
    throw error;
  }
  if (!started) {
    if ((await stateOf(user._id, sourceId, now)).state === 'used') throw used();
    return describe(user._id, sourceId, now);
  }

  const work = { session, source, demo, stored, userId: user._id };
  const readAgain = await useReading(work, false).then(() => false, () => true);
  const ocrJobId = await prepare({ record: started, source, demo, userId: user._id, now, later: readAgain });
  logger.info({ event: 'free_trial_full_started', submissionId: String(submissionId), start: started.starts, readAgain });
  const mark = () => recovery.scheduleSubmissionAnalysis(submissionId, ocrJobId);
  if (!readAgain) mark();
  // When it cannot be read either, the marking finds no reading and ends as failed, which the owner may start again.
  else void useReading(work, true).catch(error => logger.warn({ event: 'free_trial_full_reading_failed', submissionId: String(submissionId), errorCode: error?.code || null })).then(mark);
  return describe(user._id, sourceId, now);
}

/**
 * After a try was kept with the new words: starts its full check. A refusal (busy, the day's limit) is not an error: the page asks again.
 * Answers whether the account used its full check on another try: then this one stays a preview, and the visitor is told so.
 */
async function startAfterKeep(user, id) {
  try { await startFull({ user, id }); }
  catch (error) {
    if (error?.code === 'TRIAL_FULL_USED') return true;
    if (!/^TRIAL_/.test(error?.code || '')) logger.warn({ event: 'free_trial_full_start_failed', errorName: error?.name || 'Error' });
  }
  return false;
}

/** Whether the account's one full check went to a try already, so that one kept from now on stays a preview. */
const accountUsed = async userId => Boolean(await TrialFullCheck.exists({ _id: userId }));

/** The finished full result of this kept try as a mongoose document, or 404. */
async function ownFull(userId, id) {
  const source = await keep.ownKept(userId, id);
  const record = await TrialFullCheck.findOne({ _id: userId, sourceId: source._id, deletedAt: { $exists: false } }).lean();
  const submission = record && await Submission.findOne({ _id: record.submissionId, freeTrial: true, trialFull: true, trialOwner: userId, assessmentStatus: 'complete' });
  if (!submission) throw fail(404, 'Not found.', 'TRIAL_NOT_FOUND');
  return submission;
}

const limited = (field, max, message) => async (userId, submissionId) => {
  if (!fullCheckOn()) throw fail(503, 'Practice is not available right now. Please try again later.', 'TRIAL_FULL_OFF');
  const taken = await TrialFullCheck.updateOne({ _id: userId, submissionId, [field]: { $lt: max() } }, { $inc: { [field]: 1 } });
  if (!taken.modifiedCount) throw fail(429, message, 'TRIAL_PRACTICE_LIMIT');
};
/** Asked just before the AI is asked to write practice, or to check one answer. */
const takePracticeSet = limited('practiceSets', () => MAX_PRACTICE_SETS, 'Practice could not be created for this free try.');
const takePracticeCheck = limited('practiceChecks', () => readSettings().settings.fullPracticeChecks,
  'You have used all the checked practice answers of your free try. Your results so far are saved.');

module.exports = { MAX_STARTS, MAX_PRACTICE_SETS, fullStatus, startFull, startAfterKeep, accountUsed, ownFull, takePracticeSet, takePracticeCheck };
