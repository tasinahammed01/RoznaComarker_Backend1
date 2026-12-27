'use strict';
// Removes what a free trial leaves behind once its time is over, and nothing else. It runs every hour, also while the trial is switched off
// (data that exists must go), and by hand with scripts/cleanupFreeTrials.js.
// The trial's session is the list of work: its ids are cleared LAST, after everything they lead to is gone. So a server that stops half-way
// leaves the trial on the list, every step may be repeated, and two runs at the same moment do no harm. Text goes first, then files, then the
// submission. Logs and the report hold counts and ids only.
const fs = require('fs');
const path = require('path');
const File = require('../models/File');
const SourceFidelityEvidence = require('../models/SourceFidelityEvidence');
const Submission = require('../models/Submission');
const TrialCounter = require('../models/TrialCounter');
const TrialFullCheck = require('../models/TrialFullCheck');
const TrialRun = require('../models/TrialRun');
const TrialSession = require('../models/TrialSession');
const User = require('../models/user.model');
const { isTrialFile, MAX_PAGES } = require('../middlewares/freeTrialUpload.middleware');
const { bytesToMB } = require('../middlewares/usage.middleware');
const { pageFilename } = require('./pdfSubmissionPages.service');
const { RUN_MAX_MS } = require('./freeTrialRun.service');
const { releaseAbandoned } = require('./freeTrialSlots.service');
const logger = require('../utils/logger');

const HOUR = 3600000, DAY = 24 * HOUR;
const GRACE_MS = HOUR; // a start is cleaned this long after it ended: a file check that was still running has finished by then
const STRAY_MS = DAY; // an upload without a record is left over from a server that stopped
const VISITOR_DAYS = 90; // how long a browser is remembered after its trial was removed ("one free try per browser")
const START_MS = 60000;

// Every collection that can name a submission, and the field. The credit ledger is not here: it is the billing record and holds no text.
const LINKED = [['SubmissionFeedback', 'submissionId'], ['Feedback', 'submission'], ['AssessmentRun', 'submissionId'], ['SimilarityFingerprint', 'submissionId'],
  ['SimilarityReport', 'submissionId'], ['SourceFidelitySnapshot', 'submissionId'], ['SourceHumanReview', 'submissionId'], ['HybridOcrEvidence', 'submissionId'],
  ['CorrectionShadowReview', 'submissionId'], ['Upload', 'submissionId'], ['AnnotationAudit', 'submissionId'], ['AdaptivePracticeAttempt', 'submissionId'],
  ['AdaptivePracticeSession', 'submissionId'], ['SubmissionRevision', 'sourceSubmissionId'], ['SubmissionWritingModel', 'submission'],
  ['RecoveryLinkAudit', 'submissionId'], ['SubmissionEmailChange', 'submissionId'], ['GuestRevisionRequest', 'submissionId'],
  ['notification.model', 'data.submissionId', String], ['SourceFidelityEvidence', 'identity.submissionId', String]];

const uploadFolder = () => path.resolve(__dirname, '../..', (process.env.UPLOAD_BASE_PATH || 'uploads').trim() || 'uploads', 'submissions');
const PAGE_NAME = /^[0-9a-f-]{36}\.jpg$/;

/** Removes one file of the upload folder by its plain name. A name with any folder in it is never used. Returns 1 when the file was there. */
async function removeFile(name, dryRun) {
  if (name !== path.basename(name) || name !== path.win32.basename(name)) return 0;
  const target = path.join(uploadFolder(), name);
  try { await (dryRun ? fs.promises.access(target) : fs.promises.unlink(target)); return 1; }
  catch (error) { if (error?.code === 'ENOENT') return 0; throw error; }
}
const remove = async (Model, filter, dryRun) => (dryRun ? Model.countDocuments(filter) : (await Model.deleteMany(filter)).deletedCount);

/** The uploaded file with its page pictures, on the disk and in the database. The record goes after the file, and gives the storage back once. */
async function removeUpload(file, submission, { dryRun, report }) {
  if (file.type !== 'submissions' || !isTrialFile(file.filename)) {
    report.filesRefused += 1;
    logger.warn({ event: 'free_trial_cleanup_file_refused', fileId: String(file._id) });
    return;
  }
  // The names of the page pictures follow from the file, so a picture whose record was never written is found as well.
  const pages = await File.find({ sourceFileId: file._id }).select('filename').lean();
  const names = new Set(pages.map(page => page.filename).filter(name => PAGE_NAME.test(name)));
  if (submission.fileContentIdentity) for (let page = 1; page <= MAX_PAGES; page += 1) names.add(pageFilename(file._id, submission.fileContentIdentity, page));
  for (const name of [...names, file.filename]) report.files += await removeFile(name, dryRun);
  if (dryRun) return;
  await File.deleteMany({ sourceFileId: file._id });
  const removed = await File.findOneAndDelete({ _id: file._id }).lean();
  if (removed) await User.updateOne({ _id: removed.uploadedBy }, [{ $set: { 'usage.storageMB': { $max: [0,
    { $subtract: [{ $ifNull: ['$usage.storageMB', 0] }, bytesToMB(removed.sizeBytes)] }] } } }], { updatePipeline: true });
}

/** Whether this submission is a free try kept in an account. Read now, and either mark is enough: the submission's owner or the session's. */
const isKept = async submissionId => Boolean(submissionId && (await Submission.exists({ _id: submissionId, trialOwner: { $exists: true } })
  || await TrialSession.exists({ submissionId, keptBy: { $exists: true } })));

async function removeLinked(_id, { dryRun, report }) {
  for (const [name, field, convert] of LINKED)
    report.linkedRecords += await remove(require(`../models/${name}`), { [field]: convert ? convert(_id) : _id }, dryRun);
}
/** The full result of a kept try: everything but the uploaded file, which it shares with the try. */
async function removeFull(submissionId, { dryRun, report }) {
  await removeLinked(submissionId, { dryRun, report });
  if (!dryRun) await require('./submissionFeedbackPdfCache.service').removeCachedPdfs(submissionId);
  report.submissions += await remove(Submission, { _id: submissionId, trialFull: true }, dryRun);
}
/** A full check that was still running when its try was deleted can write for a while: what it left is removed again an hour later. */
async function sweepDeletedFull({ now, dryRun, report }) {
  for (const record of await TrialFullCheck.find({ deletedAt: { $lte: new Date(now.getTime() - HOUR) }, submissionId: { $exists: true } }).lean()) {
    await removeFull(record.submissionId, { dryRun, report });
    if (!dryRun) await TrialFullCheck.updateOne({ _id: record._id }, { $unset: { submissionId: 1 } });
  }
}

async function removeTrial(session, { now, dryRun, report }) {
  const _id = session.submissionId;
  const submission = await Submission.findById(_id).select('freeTrial file files fileContentIdentity').lean();
  if (submission && submission.freeTrial !== true) throw Object.assign(new Error('Not a trial.'), { name: 'NotATrial' });
  const full = session.keptBy ? await TrialFullCheck.findOne({ _id: session.keptBy, sourceId: _id, submissionId: { $exists: true } }).lean() : null;
  if (full) {
    if (!dryRun) await TrialFullCheck.updateOne({ _id: full._id }, { $set: { deletedAt: now }, $unset: { consentVersion: 1, consentAt: 1 } });
    await removeFull(full.submissionId, { dryRun, report });
  }
  await removeLinked(_id, { dryRun, report });
  if (submission) {
    const ids = [...new Set([submission.file, ...(submission.files || [])].filter(Boolean).map(String))];
    for (const file of await File.find({ _id: { $in: ids } }).lean()) await removeUpload(file, submission, { dryRun, report });
    report.submissions += dryRun ? 1 : (await Submission.deleteOne({ _id, freeTrial: true })).deletedCount;
  }
  if (!dryRun) await close(session, now);
  report.trials += 1;
}

/** Keeps only that this browser had its try; the token's hash stays so that its owner is told that the time is over. */
const close = (session, now) => TrialSession.updateOne({ _id: session._id, state: session.state },
  { $set: { cleanedAt: now }, $unset: { expiresAt: 1, submissionId: 1, submittedAt: 1, imageChecks: 1, passedFiles: 1, counted: 1,
    consentAccepted: 1, consentAt: 1, consentVersion: 1, keptBy: 1, keptAt: 1, keepConsentVersion: 1, keepMethod: 1 } });

/** Trial uploads older than a day that no record names. Their names cannot belong to any other upload. */
async function removeStrayFiles({ now, dryRun }) {
  const folder = uploadFolder(), names = await fs.promises.readdir(folder).catch(error => { if (error?.code === 'ENOENT') return []; throw error; });
  const old = [];
  for (const name of names.filter(isTrialFile)) {
    const stat = await fs.promises.lstat(path.join(folder, name)).catch(() => null);
    if (stat?.isFile() && stat.mtimeMs < Math.min(now.getTime(), Date.now()) - STRAY_MS) old.push(name);
  }
  if (!old.length) return 0;
  const known = new Set((await File.find({ filename: { $in: old } }).select('filename').lean()).map(file => file.filename));
  let removed = 0;
  for (const name of old) if (!known.has(name)) removed += await removeFile(name, dryRun);
  return removed;
}

const emptyReport = () => ({ trials: 0, abandoned: 0, readings: 0, submissions: 0, linkedRecords: 0, files: 0, strayFiles: 0, filesRefused: 0, places: 0, counters: 0, oldVisitors: 0, failed: 0 });
/** The stored readings hold the whole text and have no end date of their own, so they go first, for all of them. */
const removeReadings = async (sessions, { dryRun, report }) => {
  if (sessions.length) report.readings += await remove(SourceFidelityEvidence, { 'identity.ownerId': { $in: sessions.map(session => `trial:${session._id}`) } }, dryRun);
};
/**
 * Removes these sent trials and nothing else. Also used for an early deletion (scripts/deleteFreeTrial.js). One that fails does not stop the others.
 * A try kept in an account never expires: it is left out here, whatever the caller's list says, unless `owner` is the account that kept it
 * (its owner deletes it or their account, freeTrialKeep.service.js). Checked before the readings go and again just before the rest.
 */
async function removeTrials(sessions, { now, dryRun, owner, report = emptyReport() }) {
  const allowed = async session => (owner ? String(session.keptBy) === String(owner) : !(await isKept(session.submissionId)));
  const due = [];
  for (const session of sessions) if (await allowed(session)) due.push(session);
  await removeReadings(due, { dryRun, report });
  for (const session of due) {
    try { if (await allowed(session)) await removeTrial(session, { now, dryRun, report }); }
    catch (error) {
      report.failed += 1;
      logger.error({ event: 'free_trial_cleanup_trial_failed', submissionId: String(session.submissionId), errorName: error?.name || 'Error', errorCode: error?.code });
    }
  }
  return report;
}

/** One cleanup. dryRun only counts: it changes neither the database nor the disk. Returns counts. */
async function run({ now = new Date(), dryRun = false } = {}) {
  const report = emptyReport();
  if (!dryRun) await releaseAbandoned(now); // first, while the counters it lowers are still there
  // A try kept in an account is not over (freeTrialKeep.service.js): its owner deletes it, or it goes with the account.
  const ended = await TrialSession.find({ state: 'used', expiresAt: { $lte: now }, submissionId: { $exists: true }, keptBy: { $exists: false } }).lean();
  const abandoned = await TrialSession.find({ state: { $in: ['reserved', 'abandoned'] }, expiresAt: { $lte: new Date(now.getTime() - GRACE_MS) } }).lean();

  await removeReadings(abandoned, { dryRun, report });
  for (const session of abandoned) { if (!dryRun) await close({ ...session, state: 'abandoned' }, now); report.abandoned += 1; }
  await removeTrials(ended, { now, dryRun, report });

  await sweepDeletedFull({ now, dryRun, report });
  report.strayFiles = await removeStrayFiles({ now, dryRun });
  report.places = await remove(TrialRun, { claimedAt: { $lte: new Date(now.getTime() - RUN_MAX_MS) } }, dryRun);
  report.counters = await remove(TrialCounter, { expiresAt: { $lte: now } }, dryRun);
  report.oldVisitors = await remove(TrialSession, { $or: [{ cleanedAt: { $lte: new Date(now.getTime() - VISITOR_DAYS * DAY) } },
    { state: 'claiming', claimedAt: { $lte: new Date(now.getTime() - HOUR) } }] }, dryRun);
  if (Object.values(report).some(Boolean)) logger.info({ event: 'free_trial_cleanup', dryRun, ...report });
  return report;
}

/** Runs the cleanup a minute after the start and then every hour. The timer never keeps the process alive. */
function startFreeTrialCleanupWorker({ intervalMs = HOUR, job = run } = {}) {
  let current = null;
  const tick = () => {
    if (current) return;
    current = Promise.resolve().then(() => job()).catch(error => logger.error({ event: 'free_trial_cleanup_failed', errorName: error?.name || 'Error' }))
      .finally(() => { current = null; });
  };
  const first = setTimeout(tick, START_MS), timer = setInterval(tick, intervalMs);
  first.unref?.(); timer.unref?.();
  return { intervalMs, stop() { clearTimeout(first); clearInterval(timer); } };
}

module.exports = { run, removeTrials, isKept, startFreeTrialCleanupWorker };
