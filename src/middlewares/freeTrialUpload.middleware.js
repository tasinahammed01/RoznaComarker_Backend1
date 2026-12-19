'use strict';
// The one file of a free try: 10 MB, PDF/JPG/PNG/WEBP, at most 2 pages. Everything here is free of charge and runs before any paid call.
const crypto = require('crypto');
const fs = require('fs/promises');
const multer = require('multer');
const { upload, setUploadType, validateUploadedFileSignature } = require('./upload.middleware');

const MAX_MB = 10;
const MAX_PAGES = 2;
const ANSWERS = {
  LIMIT_FILE_SIZE: [413, 'TRIAL_FILE_TOO_LARGE', 'The file is too large. The limit is 10 MB.'],
  LIMIT_UNEXPECTED_FILE: [400, 'TRIAL_ONE_FILE', 'Choose one file.'],
  LIMIT_FILE_COUNT: [400, 'TRIAL_ONE_FILE', 'Choose one file.']
};
const INVALID = [400, 'TRIAL_FILE_INVALID', 'We could not open this file. Choose a PDF, JPG, PNG or WEBP file.'];
const answer = (res, [status, code, message]) => res.status(status).json({ success: false, code, message });
const removeUpload = file => (file?.path ? fs.unlink(file.path).catch(() => {}) : undefined);

// The same folder as every other upload, but a name that says "free trial": the third group of a random (version 4) UUID always starts with 4,
// so no other upload can have such a name. The cleanup removes only files that are named like this.
const TRIAL_FILE = /^f4ee7a1a-0000-0000-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|jpg|png|webp)$/;
const EXTENSIONS = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const isTrialFile = name => TRIAL_FILE.test(String(name));
const storage = multer.diskStorage({ destination: upload.storage.getDestination, filename: (_req, file, done) => {
  const random = crypto.randomBytes(8).toString('hex');
  done(null, `f4ee7a1a-0000-0000-${random.slice(0, 4)}-${random.slice(4)}.${EXTENSIONS[file.mimetype]}`);
} });
// The same file types as every other upload, with smaller limits.
const receive = multer({ storage, fileFilter: upload.fileFilter,
  limits: { fileSize: MAX_MB * 1024 * 1024, files: 1, fields: 5, parts: 7 } }).single('file');

async function pageCount(bytes) {
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
  const loading = pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, disableFontFace: true, verbosity: 0 });
  try { return (await loading.promise).numPages; } finally { await loading.destroy().catch(() => {}); }
}

async function limitPages(req, res, next) {
  const refuse = async reply => { await removeUpload(req.file); return answer(res, reply); };
  if (!req.file) return answer(res, ANSWERS.LIMIT_FILE_COUNT);
  if (req.file.detectedMime !== 'application/pdf') return next();
  let pages;
  try { pages = await pageCount(await fs.readFile(req.file.path)); } catch { return refuse(INVALID); }
  if (pages > MAX_PAGES) return refuse([400, 'TRIAL_TOO_MANY_PAGES', `Your free try covers up to ${MAX_PAGES} pages.`]);
  return pages < 1 ? refuse(INVALID) : next();
}

const trialUpload = [
  setUploadType('submissions'),
  (req, res, next) => receive(req, res, error => (error ? answer(res, ANSWERS[error.code] || INVALID) : next())),
  validateUploadedFileSignature,
  limitPages
];

module.exports = { trialUpload, removeUpload, isTrialFile, MAX_MB, MAX_PAGES };
