'use strict';
// The one storage calculation: what the account page shows, and what stops an upload on every path (teacher, student, guest, speaking,
// reference files, free try). It adds up the real files, so nothing has to be given back when a file is deleted.
//
// Whose storage: everything handed in to a class counts for the class's teacher, whoever uploaded it, with the files of earlier drafts. A
// student's own number holds only files that belong to no teacher's class. Page pictures made from an upload are not counted.
//
// user.usage.storageMB is the counter this replaced. It is still written where it was, so that the earlier release can be put back, but
// nothing reads it to decide anything.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Assignment = require('../models/assignment.model');
const Class = require('../models/class.model');
const Submission = require('../models/Submission');
const SubmissionRevision = require('../models/SubmissionRevision');
const File = require('../models/File');
const Upload = require('../models/Upload');
const User = require('../models/user.model');
const AudioRecording = require('../models/AudioRecording');

/** A request that died without an answer holds its space no longer than this (the longest upload lease is as long). */
const HOLD_MS = 15 * 60 * 1000;
const TEACHER_STORAGE_FULL = Object.freeze({ status: 403, code: 'TEACHER_STORAGE_FULL',
  message: 'Your teacher cannot receive more uploads right now. Please contact your teacher.' });

const id = (value) => String(value?._id || value || '').trim();
const absolutePath = (stored) => (path.isAbsolute(stored) ? path.normalize(stored) : path.resolve(__dirname, '..', '..', stored));
/** The size on the disk, or null when the file is not there. */
async function sizeOnDisk(stored) {
  if (!stored) return null;
  try { return (await fs.promises.stat(absolutePath(stored))).size; } catch { return null; }
}
const bannerPath = (url) => {
  const name = /^\/uploads\/class-banners\/([^/\\]+)$/u.exec(String(url || ''))?.[1];
  return name ? path.join((process.env.UPLOAD_BASE_PATH || 'uploads').trim() || 'uploads', 'class-banners', name) : null;
};

/** Ids of the files behind submissions and their earlier drafts. Speaking submissions keep their audio in the File of their AudioRecording. */
async function filesOf(submissions, revisions) {
  const recordings = submissions.map((submission) => submission.audioRecording).filter(Boolean);
  const audio = recordings.length ? await AudioRecording.find({ _id: { $in: recordings } }).select('audioFileId').lean() : [];
  return new Set([...[...submissions, ...revisions].flatMap((item) => [item.file, ...(item.files || [])]),
    ...audio.map((recording) => recording.audioFileId)].map(id).filter(Boolean));
}

/** { usedBytes, fileCount, unmeasured }. unmeasured: files without a stored size that are not on this machine's disk (counted as 0). */
async function measureStorage(userId) {
  const classes = await Class.find({ teacher: userId }).select('bannerUrl').lean();
  const classIds = classes.map((item) => item._id);
  const inClasses = { class: { $in: classIds } };
  const [submissions, revisions, assignmentIds, own] = await Promise.all([
    // A free try kept in an account (trialOwner) belongs to that account, not to the demo class it was made in.
    classIds.length ? Submission.find({ ...inClasses, trialOwner: { $exists: false } }).select('file files +audioRecording').lean() : [],
    classIds.length ? SubmissionRevision.find(inClasses).select('file files').lean() : [],
    classIds.length ? Assignment.find(inClasses).distinct('_id') : [],
    File.find({ uploadedBy: userId, sourceFileId: { $exists: false } }).select('_id path sizeBytes role').lean()
  ]);
  const classFileIds = await filesOf(submissions, revisions);
  // What this user handed in, as a student, to someone else's class counts for that teacher.
  let elsewhere = new Set();
  if (own.some((file) => file.role === 'student')) {
    const handedIn = { student: userId, class: { $nin: classIds } };
    elsewhere = await filesOf(await Submission.find(handedIn).select('file files +audioRecording').lean(),
      await SubmissionRevision.find(handedIn).select('file files').lean());
  }
  const files = new Map(own.filter((file) => !elsewhere.has(id(file))).map((file) => [id(file), file]));
  const missing = [...classFileIds].filter((fileId) => !files.has(fileId));
  if (missing.length) {
    const rest = await File.find({ _id: { $in: missing }, sourceFileId: { $exists: false } }).select('_id path sizeBytes').lean();
    for (const file of rest) files.set(id(file), file);
  }

  // Files that have no File record: class banners, and the older original/processed uploads.
  const uploads = assignmentIds.length ? await Upload.find({ assignmentId: { $in: assignmentIds } }).select('originalFilePath processedFilePath').lean() : [];
  const list = [...files.values()];
  const counted = new Set(list.map((file) => file.path && absolutePath(file.path)));
  const others = [...new Set([...classes.map((item) => bannerPath(item.bannerUrl)),
    ...uploads.flatMap((item) => [item.originalFilePath, item.processedFilePath])].filter(Boolean).map(absolutePath))].filter((file) => !counted.has(file));

  const sizes = await Promise.all([...list.map((file) => (Number.isFinite(file.sizeBytes) ? Math.max(0, file.sizeBytes) : sizeOnDisk(file.path))),
    ...others.map(sizeOnDisk)]);
  return { usedBytes: sizes.reduce((sum, size) => sum + (size || 0), 0), fileCount: sizes.length, unmeasured: sizes.filter((size) => size === null).length };
}
async function calculateOwnedStorageUsage(userId) {
  const { usedBytes, fileCount } = await measureStorage(userId);
  return { usedBytes, fileCount };
}

/** The user's storage limit in bytes, or null without a usable plan. */
async function storageLimitBytes(user) {
  const { ensureActivePlan, getLimit } = require('../middlewares/usage.middleware');   // it uses this file too
  const limit = getLimit(await ensureActivePlan(user), 'storageMB');
  return limit === null ? null : Math.round(limit * 1024 * 1024);
}

/** Whether `bytes` more would fit now. Holds nothing: for an early, friendly answer only. */
async function hasRoomFor(user, bytes) {
  const limit = await storageLimitBytes(user);
  return limit !== null && (await measureStorage(user._id)).usedBytes + bytes <= limit;
}

/**
 * Holds `bytes` of the user's storage for one upload. Null: they do not fit. Otherwise { release }, to call when the upload is saved (its
 * files are then counted themselves) or has failed. Each request writes its hold before it measures, so two requests at the same moment see
 * each other and never both take the last space; at worst both are refused and a retry succeeds.
 */
async function reserveStorage(user, bytes) {
  const limit = await storageLimitBytes(user);
  if (limit === null) return null;
  const now = new Date(), holdId = crypto.randomUUID();
  const update = (change) => User.updateOne({ _id: user._id }, change, { timestamps: false });
  // A hold that cannot be removed ends by itself, so a failure here never fails the upload.
  const release = () => update({ $pull: { storageHolds: { $or: [{ id: holdId }, { until: { $lte: new Date() } }] } } }).then(() => {}, () => {});
  await update({ $push: { storageHolds: { id: holdId, bytes, until: new Date(now.getTime() + HOLD_MS) } } });
  let fits = false;
  try {
    // Holds first, files second: an upload that finishes in between is then counted twice for a moment, never missed.
    const { storageHolds = [] } = await User.findById(user._id).select('+storageHolds').lean() || {};
    const held = storageHolds.filter((hold) => hold.until > now).reduce((sum, hold) => sum + hold.bytes, 0);
    fits = (await measureStorage(user._id)).usedBytes + held <= limit;
  } finally { if (!fits) await release(); }
  return fits ? { release } : null;
}

function buildStorageContract(usedBytes, planDoc) {
  const normalizedUsed = Math.max(0, Number(usedBytes) || 0);
  const limitMB = Number(planDoc?.features?.storageMB ?? planDoc?.limits?.storageMB);
  const limitBytes = Number.isFinite(limitMB) ? Math.round(limitMB * 1024 * 1024) : null;
  return { usedBytes: normalizedUsed, limitBytes, usedMb: normalizedUsed / (1024 * 1024),
    limitMb: Number.isFinite(limitMB) ? limitMB : null,
    percent: limitBytes && limitBytes > 0 ? Math.min(100, Math.round(normalizedUsed * 10000 / limitBytes) / 100) : null };
}
module.exports = { measureStorage, calculateOwnedStorageUsage, buildStorageContract, hasRoomFor, reserveStorage, TEACHER_STORAGE_FULL };
