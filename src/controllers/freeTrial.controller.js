'use strict';
const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const mongoose = require('mongoose');
const Assignment = require('../models/assignment.model');
const Class = require('../models/class.model');
const File = require('../models/File');
const Submission = require('../models/Submission');
const User = require('../models/user.model');
const { assignmentType } = require('../config/assignmentCapabilities');
const { freeTrialOn, readSettings } = require('../config/freeTrial');
const { removeUpload, isTrialFile, MAX_MB, MAX_PAGES } = require('../middlewares/freeTrialUpload.middleware');
const { normalizedIp } = require('../middlewares/rateLimit.middleware');
const { ensureActivePlan, getLimit, bytesToMB } = require('../middlewares/usage.middleware');
const recovery = require('../services/assessmentRecovery.service');
const { pendingAnalysisState } = require('../services/submissionAnalysisLifecycle.service');
const { withActiveStatus } = require('../services/classLifecycle.service');
const { normalizeAssignmentRubric } = require('../services/assignmentRubric.service');
const credits = require('../services/assessmentCreditRouter.service');
const humanCheck = require('../services/freeTrialHumanCheck.service');
const { lockedResult, trialProgress } = require('../services/freeTrialResult.service');
const { pageFilename } = require('../services/pdfSubmissionPages.service');
const runs = require('../services/freeTrialRun.service');
const slots = require('../services/freeTrialSlots.service');
const { fail } = require('../services/guestAccess.service');
const { mode: readerMode } = require('../services/hybridSource/contract');
const logger = require('../utils/logger');

const UNAVAILABLE = 'The free trial is not available right now.';
/** The log gets a fixed reason; the visitor gets one plain answer. */
function unavailable(reason) {
  logger.warn({ event: 'free_trial_unavailable', reason });
  return fail(503, UNAVAILABLE, 'TRIAL_UNAVAILABLE');
}

/** The demo assignment with its class and owner, or null. It must be an active essay that does NOT accept ordinary guests, with a complete
 *  rubric (without one, marking would pay for an extra call to write a rubric). Only with the reader that shows the text at the file check:
 *  with any other one a text that is too long would be found out only during marking. */
async function demoContext(assignmentId) {
  if (readerMode() !== 'gpt_vision_exact') return null;
  const assignment = await Assignment.findOne({ _id: assignmentId, isActive: true, allowGuestSubmission: { $ne: true } });
  if (!assignment || assignmentType(assignment) !== 'essay' || normalizeAssignmentRubric(assignment).status !== 'valid') return null;
  const classDoc = await Class.findOne(withActiveStatus({ _id: assignment.class, teacher: assignment.teacher, isActive: true }));
  const owner = classDoc && await User.findOne({ _id: assignment.teacher, role: 'teacher', isActive: { $ne: false } });
  return owner ? { assignment, classDoc, owner } : null;
}

/** Reads only. Any problem answers "not available" instead of an error, so the page can simply hide the trial. */
async function status(_req, res) {
  const enabled = freeTrialOn();
  let available = false;
  if (enabled) {
    const { settings } = readSettings();
    try { available = await slots.capsOpen({ settings }) && Boolean(await demoContext(settings.assignmentId)); }
    catch (error) { logger.warn({ event: 'free_trial_status_failed', errorName: error?.name || 'Error' }); }
  }
  res.json({ success: true, data: { enabled, available } });
}

/** Answers a TRIAL_ error in its own words and anything else with one plain answer; the log gets the error name only. */
function endpoint(name, work) {
  return async (req, res, next) => {
    try { await work(req, res, next); }
    catch (error) {
      await removeUpload(req.file);
      const known = /^TRIAL_/.test(error?.code || '');
      if (!known) logger.error({ event: `free_trial_${name}_failed`, errorName: error?.name || 'Error' });
      if (error?.code === 'TRIAL_BUSY') res.set('Retry-After', '180');
      res.status(known ? error.statusCode : 503).json({ success: false, code: known ? error.code : 'TRIAL_UNAVAILABLE', message: known ? error.message : UNAVAILABLE });
    }
  };
}

/** The demo context, once it is sure that its owner can pay for a marking and store one more file. */
async function payableDemo(settings) {
  const demo = await demoContext(settings.assignmentId);
  if (!demo) throw unavailable('demo_assignment');
  const credit = await credits.canRunAssessment({ teacherUserId: demo.owner._id, assignmentId: demo.assignment._id, user: demo.owner });
  if (!credit.allowed) {
    logger.warn({ event: 'free_trial_unavailable', reason: 'demo_credits' });
    throw slots.full();
  }
  const storageLimit = getLimit(await ensureActivePlan(demo.owner), 'storageMB');
  if (storageLimit === null || Number(demo.owner.usage?.storageMB || 0) + MAX_MB > storageLimit) throw unavailable('demo_storage');
  return demo;
}

const start = endpoint('start', async (req, res) => {
  if (req.body?.consentAccepted !== true) throw fail(400, 'Please tick the box to agree before you start your free try.', 'TRIAL_CONSENT_NEEDED');
  if (!(await humanCheck.verifyHuman(req))) throw fail(403, 'We could not confirm that you are a person. Please try again.', 'TRIAL_CHECK_FAILED');
  const { settings } = readSettings();
  await payableDemo(settings);
  const { token, expiresAt } = await slots.reserve({ visitorId: req.body?.visitorId, ip: normalizedIp(req), settings });
  res.status(201).json({ success: true, data: { token, expiresAt } });
});

/** The only thing a visitor is told about their try. */
const tell = async (req, res, code = 200) => res.status(code).json({ success: true, data: { status: await runs.tryStatus(req.trial), token: req.get('X-Trial-Token') } });

const loadTry = endpoint('session', async (req, _res, next) => {
  req.trial = await runs.findTry({ visitorId: req.get('X-Trial-Visitor'), token: req.get('X-Trial-Token') });
  next();
});
const myTry = endpoint('try', (req, res) => tell(req, res));
/** The status; while it is marked, the real page's stage; and the locked result once it is ready. */
const myResult = endpoint('result', async (req, res) => {
  let status = await runs.tryStatus(req.trial);
  const result = status === 'ready' ? await lockedResult(req.trial.submissionId) : null;
  if (status === 'ready' && !result) status = 'failed';
  // Only a picture of the progress: a fault here never fails the answer that the marking goes on.
  const progress = status === 'processing' ? await trialProgress(req.trial.submissionId).catch(() => null) : null;
  res.json({ success: true, data: { status, ...(progress ? { progress } : {}), ...(result ? { result } : {}) } });
});

/** The picture types a photo is sent as, each known by its first bytes: never anything else (no SVG, no HTML, no PDF). */
const PICTURES = [
  ['image/jpeg', bytes => bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff],
  ['image/png', bytes => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['image/webp', bytes => bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP']
];
const PAGE_PICTURE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/;
const noPhoto = () => fail(404, 'Not found.', 'TRIAL_NOT_FOUND');
/** The upload folder, as the upload and the cleanup find it. */
const uploadFolder = () => path.resolve(__dirname, '../..', (process.env.UPLOAD_BASE_PATH || 'uploads').trim() || 'uploads', 'submissions');

/**
 * The visitor's own photo, once the result is ready: the uploaded picture, or for a PDF the picture of one page (made by the marking).
 * The file is found from the try's submission only, never from the request, and must be a free try's; what is sent must be a JPEG, PNG or
 * WEBP by its bytes. Never cached, never sniffed, never logged. The cleanup removes the same files, so after it there is nothing to send.
 */
const pageNumber = page => (/^[1-9]$/.test(page) && Number(page) <= MAX_PAGES ? Number(page) : 0);
const myPhoto = endpoint('photo', async (req, res) => {
  const number = pageNumber(req.params.page);
  if (!number || await runs.tryStatus(req.trial) !== 'ready') throw noPhoto();
  await sendPhoto(res, req.trial.submissionId, number);
});

/** Sends one page of a finished free try's photo (the checks above), or throws TRIAL_NOT_FOUND. Also used for a kept try (freeTrialKeep). */
async function sendPhoto(res, submissionId, number) {
  if (!number) throw noPhoto();
  const submission = await Submission.findOne({ _id: submissionId, freeTrial: true, assessmentStatus: 'complete' })
    .select('file fileContentIdentity').lean();
  const file = submission?.file ? await File.findById(submission.file).select('filename type').lean() : null;
  if (!file || file.type !== 'submissions' || !isTrialFile(file.filename)) throw noPhoto();
  const pdf = file.filename.endsWith('.pdf');
  if (!pdf && number !== 1) throw noPhoto();
  const name = pdf ? pageFilename(file._id, submission.fileContentIdentity, number) : file.filename;
  if (pdf && !PAGE_PICTURE.test(name)) throw noPhoto();
  const folder = uploadFolder(), target = path.join(folder, name);
  if (path.dirname(target) !== folder) throw noPhoto();
  const bytes = await fs.readFile(target).catch(() => null);
  const type = bytes && PICTURES.find(([, matches]) => matches(bytes))?.[0];
  if (!type || (pdf && type !== 'image/jpeg')) throw noPhoto();
  res.status(200).set({ 'Content-Type': type, 'Content-Length': String(bytes.length), 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'inline', 'Content-Security-Policy': "default-src 'none'; sandbox" }).end(bytes);
}

// Both doors are asked again here, before a byte of the file is read.
const beforeCheck = endpoint('check', async (req, _res, next) => {
  if (req.trial.state === 'used') throw fail(409, 'You have already used your free try.', 'TRIAL_ALREADY_USED');
  const { settings } = readSettings();
  if (!(await slots.checksOpen({ settings }))) throw slots.full();
  req.demo = await payableDemo(settings);
  next();
});
const beforeSubmit = endpoint('submit', async (req, res, next) => {
  if (req.trial.state === 'used') return tell(req, res, 202); // sent already: the same answer, nothing new
  const { settings } = readSettings();
  req.demo = await payableDemo(settings);
  if (!(await runs.hasFreePlace(settings.maxRunning))) throw runs.busy();
  return next();
});

const fileSha = async file => crypto.createHash('sha256').update(await fs.readFile(file.path)).digest('hex');
const sourceOf = (trial, demo) => ({ assignment: demo.assignment, ownerId: `trial:${trial._id}`, uploaderId: String(demo.owner._id) });

/** One paid check of the file. The shared image check answers in detail; the visitor gets a status, a sentence and the checks left. */
const imageCheck = endpoint('check', async (req, res) => {
  const sha = await fileSha(req.file);
  const reply = (status, checksLeft, message) => res.status(200).json({ success: true, data: { status, checksLeft, message } });
  if (req.trial.passedFiles?.includes(sha)) {
    await removeUpload(req.file);
    return reply('ready', slots.CHECKS_PER_TRY - req.trial.imageChecks, 'Your file is ready to send.');
  }
  const checksLeft = await runs.takeCheck(req.trial, { settings: readSettings().settings });
  req.freeTrialSource = sourceOf(req.trial, req.demo);
  req.body = {};
  const json = res.json.bind(res);
  res.json = async body => {
    res.json = json;
    const result = body?.data || {};
    if (result.ready === true) {
      if (!(await runs.textFits(req.freeTrialSource.bindings, readSettings().settings.maxInputWords))) {
        const { statusCode, code, message } = runs.tooLong();
        return res.status(statusCode).json({ success: false, code, message, data: { checksLeft } });
      }
      await runs.rememberPassed(req.trial, sha);
      return reply('ready', checksLeft, 'Your file is ready to send.');
    }
    const problem = result.checks?.find(check => check.required && check.status !== 'pass');
    const unavailable = problem?.status !== 'fail';
    return reply(unavailable ? 'try_again' : 'needs_attention', checksLeft, problem?.message || 'We could not check this file. Please try again.');
  };
  return require('../middlewares/imagePreflight.middleware').preflightImage(req, res);
});

/** Takes a marking place and the slot, saves the essay and starts one marking. Nothing here makes a paid call. */
const submit = endpoint('submit', async (req, res) => {
  const { settings } = readSettings(), { trial, file, demo: { assignment, classDoc, owner } } = req;
  const sha = await fileSha(file);
  if (!trial.passedFiles?.includes(sha)) throw fail(422, 'Please check this file first.', 'TRIAL_CHECK_NEEDED');
  // run: false only finds the reading the check has already paid for.
  const source = require('../services/gptVisionExact/preflight');
  file.gptSourcePreflight = await source.checkPages(await source.pagesFor(file), sourceOf(trial, req.demo), { run: false });
  if (!(await runs.textFits(file.gptSourcePreflight.bindings, settings.maxInputWords))) throw runs.tooLong();
  const submissionId = new mongoose.Types.ObjectId(), ocrJobId = new mongoose.Types.ObjectId().toString(), now = new Date(), megabytes = bytesToMB(file.size);
  let stored = null, storage = false, used = false;
  await runs.takePlace({ submissionId, max: settings.maxRunning, now });
  try {
    await runs.useSlot(trial, { submissionId, retentionDays: settings.retentionDays, now });
    used = true;
    const limit = getLimit(await ensureActivePlan(owner), 'storageMB');
    storage = limit !== null && Boolean((await User.updateOne({ _id: owner._id,
      $expr: { $lte: [{ $add: [{ $ifNull: ['$usage.storageMB', 0] }, megabytes] }, limit] } }, { $inc: { 'usage.storageMB': megabytes } })).modifiedCount);
    if (!storage) throw unavailable('demo_storage');
    req.uploadOwner = { _id: owner._id, role: 'teacher' };
    const saved = await require('./submission.controller').persistUploadedFiles(req, 'submissions', doc => { stored = doc; });
    if (saved.error) throw unavailable('file_not_saved');
    const [fileDoc] = saved.files, [fileUrl] = saved.urls;
    await Submission.create({ _id: submissionId, submissionMode: 'guest', freeTrial: true, guest: { displayName: 'Free trial' },
      assignment: assignment._id, class: classDoc._id, fileContentIdentity: sha, files: [fileDoc._id], file: fileDoc._id,
      fileOrder: [{ fileId: fileDoc._id, order: 0 }], fileUrls: [fileUrl], fileUrl, submittedAt: now, status: 'submitted', isLate: false,
      ...pendingAnalysisState({ ocrJobId, now }),
      // One attempt only: a marking that fails is never paid for a second time.
      analysisAttempt: Math.max(0, recovery.workerConfig().maxAttempts - 1) });
  } catch (error) {
    // A lost database answer does not prove that nothing was saved.
    if (await Submission.exists({ _id: submissionId }).catch(() => true)) { req.file = null; throw error; }
    if (storage) await User.updateOne({ _id: owner._id }, { $inc: { 'usage.storageMB': -megabytes } });
    if (stored) await File.deleteOne({ _id: stored._id });
    if (used) await runs.returnSlot(trial, submissionId);
    await runs.leavePlace(submissionId);
    throw error;
  }
  req.file = null; // saved: no later problem may remove it
  recovery.scheduleSubmissionAnalysis(submissionId, ocrJobId);
  res.status(202).json({ success: true, data: { status: 'processing', token: req.get('X-Trial-Token') } });
});

module.exports = { status, start, loadTry, myTry, myResult, myPhoto, beforeCheck, imageCheck, beforeSubmit, submit, endpoint, sendPhoto, pageNumber, demoContext };
