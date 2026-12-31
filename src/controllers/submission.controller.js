const correctionShadowStagingHook = require('../services/correctionShadow/stagingHook');
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const Assignment = require('../models/assignment.model');
const Class = require('../models/class.model');
const Membership = require('../models/membership.model');
const Submission = require('../models/Submission');
const File = require('../models/File');
const OcrUpload = require('../models/OcrUpload');
const SubmissionFeedback = require('../models/SubmissionFeedback');

const uploadService = require('../services/upload.service');
const { runOcrAndPersist } = require('../services/ocrPipeline.service');
const { normalizeOcrWordsFromStored } = require('../services/ocrCorrections.service');
const { buildSubmissionCorrectionStatistics } = require('../services/submissionCorrectionStatistics.service');
const canonicalCorrectionsPipeline = require('../services/canonicalCorrectionsPipeline.service');
const canonicalEvaluation = require('../services/canonicalEvaluation.service');
const correctionCanonical = require('../services/correctionCanonical.service');
const { buildCanonicalResultState } = require('../services/canonicalResultState.service');
const {
  normalizeOcrTranscript,
  getNormalizedSubmissionTranscript,
  buildCanonicalSubmissionTranscript,
  CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
  withNormalizedWordSeparators
} = require('../utils/ocrTranscriptNormalizer');

const { createNotification } = require('../services/notification.service');
const logger = require('../utils/logger');

const { bytesToMB, ensureActivePlan, getLimit, incrementUsage } = require('../middlewares/usage.middleware');
const ownedStorage = require('../services/ownedStorage.service');
const { getPublicApiUrl, buildPublicUploadUrl } = require('../utils/publicApiUrl');
const { showMarksToStudent, redactStudentMarks, suggestionsHidden } = require('../services/assignmentAccessPolicy.service');
const { submissionForStudent: submissionWithoutTeacher, ocrCorrectionsForStudent } = require('../services/studentTeacherIdentity.service');
/**
 * A submission as its student receives it (its assignment populated): no teacher identity, and no correction or suggestion when the
 * assignment hides them ("Hide error suggestions from students"). Scores and every other field unchanged.
 */
function submissionForStudent(value) {
  const assignment = value && typeof value === 'object' ? value.assignment : null;
  const out = submissionWithoutTeacher(value);
  return assignment && typeof assignment === 'object' && suggestionsHidden(assignment) ? require('../services/suggestionWithholding.service').withholdSuggestions(out) : out;
}
const { scopeCanonicalPages, scopeCanonicalCorrections } = require('../services/canonicalCorrectionResponse.service');
const { buildCanonicalCorrectionRenderModels } = require('../services/canonicalCorrectionRender.service');
const { annotationImageGeometry } = require('../services/annotationImageGeometry.service');
const { pendingAnalysisState, resetSubmissionAnalysisState } = require('../services/submissionAnalysisLifecycle.service');
const submissionRemoval = require('../services/submissionRemoval.service');
const { getAdaptiveCompletionForResubmission } = require('../services/adaptivePractice.service');
const CreditService = require('../services/credit.service');
const AssessmentCreditRouter = require('../services/assessmentCreditRouter.service');
const { captureCurrentRevision } = require('../services/submissionRevision.service');
const { scheduleSubmissionAnalysis } = require('../services/assessmentRecovery.service');
const { withTeacherStudentNames } = require('../services/teacherStudentName.service');
const draftComparison = require('../services/draftComparison.service');
const studentCorrectionView = require('../services/studentCorrectionView.service');
const User = require('../models/user.model');
const { normalizeTeacherEvaluationPolicy, evaluationPolicyHash } = require('../services/teacherEvaluationPolicy.service');
const { normalizeAssignmentRubric, hashNormalizedRubric } = require('../services/assignmentRubric.service');

const ADAPTIVE_RESUBMISSION_MESSAGE = 'Complete the required Adaptive Learning activities before submitting another draft.';
const submissionAccess = require('../services/submissionAccessContext.service');

// Essay similarity notice (config/essaySimilarityNotice.js): stored only when the upload page showed this exact version and the feature is on.
const similarityNoticeFields = body => require('../config/essaySimilarityNotice').noticeFields(body, { enabled: require('../services/similarity/policy').similarityEnabled() });

function sendSuccess(res, data) {
  return res.json({
    success: true,
    data
  });
}

function hasValidOcrPages(doc) {
  return Array.isArray(doc && doc.ocrPages) && doc.ocrPages.some((page) =>
    page && ((Array.isArray(page.words) && page.words.length > 0) ||
      (typeof page.text === 'string' && page.text.trim().length > 0))
  );
}

function hasValidLegacyOcrWords(doc) {
  const words = doc && doc.ocrData && typeof doc.ocrData === 'object' ? doc.ocrData.words : null;
  return Array.isArray(words) && words.length > 0;
}

function hasUsableOcrData(doc) {
  return hasValidOcrPages(doc) || hasValidLegacyOcrWords(doc) ||
    ['ocrText', 'combinedOcrText', 'transcriptText'].some((key) =>
      typeof doc?.[key] === 'string' && doc[key].trim().length > 0
    );
}

async function uploadHandwrittenForOcr(req, res) {
  try {
    const studentId = req.user && req.user._id;
    if (!studentId) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized'
      });
    }

    // This endpoint is used for ad-hoc OCR uploads.
    // Keep legacy behavior by using the first uploaded file.
    if (!req.file && Array.isArray(req.files) && req.files.length) {
      req.file = req.files[0];
    }

    const persisted = await persistUploadedFile(req, 'submissions');
    if (persisted.error) {
      return res.status(persisted.error.statusCode).json({
        success: false,
        message: persisted.error.message
      });
    }

    const doc = await OcrUpload.create({
      student: studentId,
      file: persisted.fileDoc._id,
      fileUrl: persisted.url,
      originalName: req.file && req.file.originalname ? String(req.file.originalname) : undefined,
      ocrStatus: 'pending',
      ocrUpdatedAt: new Date()
    });

    await runOcrAndPersist({ fileId: persisted.fileDoc._id, targetDoc: doc });

    return res.json({
      success: true,
      fileUrl: doc.fileUrl,
      submissionId: String(doc._id),
      ocrStatus: doc.ocrStatus,
      ocrText: doc.ocrText || '',
      ocrError: doc.ocrError || ''
    });
  } catch (err) {
    const message =
      process.env.NODE_ENV === 'production'
        ? 'Upload failed'
        : (err && err.message ? String(err.message) : 'Upload failed');

    return res.status(500).json({
      success: false,
      message
    });
  }
}

function sendError(res, statusCode, message, code) {
  return res.status(statusCode).json({
    success: false,
    message,
    ...(code ? { code } : {})
  });
}

function getRequestBaseUrl(req) {
  return getPublicApiUrl(req);
}

function normalizePublicUploadsUrlForDev(req, url) {
  if (!url) return url;

  const raw = String(url);
  const marker = '/uploads/';
  const idx = raw.indexOf(marker);
  if (idx < 0) return raw;

  const pathPart = raw.slice(idx);

  // In dev the backend may be behind a proxy / have an internal host (e.g. 172.x)
  // while clients must use a public BASE_URL. Prefer BASE_URL when available.
  const base = getRequestBaseUrl(req);
  return `${base}${pathPart}`;
}

function normalizeSubmissionForClient(req, submission) {
  if (!submission) return submission;

  const doc = submission;
  const sourcePayload=require('../utils/sourceFidelity').payload(doc);
  if(sourcePayload)doc.sourceFidelity=sourcePayload;

  const legacyFileId = doc.file;
  const legacyUrl = typeof doc.fileUrl === 'string' ? doc.fileUrl : '';

  const files = Array.isArray(doc.files) ? doc.files.filter(Boolean) : [];
  const fileUrls = Array.isArray(doc.fileUrls) ? doc.fileUrls.filter(Boolean) : [];

  if (!files.length && legacyFileId) {
    doc.files = [legacyFileId];
  }

  if (!fileUrls.length && legacyUrl) {
    doc.fileUrls = [legacyUrl];
  }

  if ((!doc.fileUrl || typeof doc.fileUrl !== 'string' || !doc.fileUrl.trim()) && Array.isArray(doc.fileUrls) && doc.fileUrls.length) {
    doc.fileUrl = String(doc.fileUrls[0] || '');
  }

  const combinedCandidate = getNormalizedSubmissionTranscript(doc);

  if (doc.transcriptText) doc.transcriptText = normalizeOcrTranscript(doc.transcriptText);
  if (doc.ocrText) doc.ocrText = normalizeOcrTranscript(doc.ocrText);
  if (doc.combinedOcrText) doc.combinedOcrText = normalizeOcrTranscript(doc.combinedOcrText);
  if (Array.isArray(doc.ocrPages)) {
    const currentFileIds = new Set((Array.isArray(doc.files) ? doc.files : [])
      .map((file) => String(file?._id || file || '')).filter(Boolean));
    if (currentFileIds.size) {
      doc.ocrPages = doc.ocrPages.filter((page) => !page?.fileId || currentFileIds.has(String(page.fileId?._id || page.fileId)));
      if (Array.isArray(doc.writingCorrections)) doc.writingCorrections = doc.writingCorrections.filter((correction) =>
        !correction?.fileId || currentFileIds.has(String(correction.fileId?._id || correction.fileId)));
    }
    for (const page of doc.ocrPages) {
      if (!page) continue;
      if (typeof page.text === 'string') page.text = normalizeOcrTranscript(page.text);
      if (Array.isArray(page.words)) page.words = withNormalizedWordSeparators(page.words);
    }
  }

  if (!doc.combinedOcrText || !String(doc.combinedOcrText).trim()) {
    doc.combinedOcrText = combinedCandidate;
  }

  const hasPages = Array.isArray(doc.ocrPages) && doc.ocrPages.length;
  const legacyWords = doc.ocrData && typeof doc.ocrData === 'object' ? doc.ocrData.words : null;
  if (!hasPages && Array.isArray(legacyWords) && legacyWords.length) {
    doc.ocrPages = [
      {
        fileId: Array.isArray(doc.files) && doc.files.length ? doc.files[0] : undefined,
        pageNumber: 1,
        text: String(doc.ocrText || ''),
        words: legacyWords
      }
    ];
  }
  if (Array.isArray(doc.ocrPages)) {
    for (const page of doc.ocrPages) {
      if (page && Array.isArray(page.words)) page.words = withNormalizedWordSeparators(page.words);
    }
  }

  // Validate file existence before normalizing URLs
  const basePath = (process.env.UPLOAD_BASE_PATH || 'uploads').trim() || 'uploads';
  const uploadsRoot = path.join(__dirname, '..', '..', basePath);

  const extractFilename = (rawUrl) => {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    const withoutQuery = rawUrl.split('#')[0].split('?')[0];
    const last = withoutQuery.split('/').pop();
    if (!last) return null;
    try {
      return decodeURIComponent(last);
    } catch {
      return last;
    }
  };

  const normalizeFileDocUrlIfExists = (fileDoc) => {
    if (!fileDoc || typeof fileDoc !== 'object') return null;
    const rawUrl = typeof fileDoc.url === 'string' ? fileDoc.url : '';
    const filenameFromUrl = extractFilename(rawUrl);

    const filename = filenameFromUrl
      ? filenameFromUrl
      : (typeof fileDoc.filename === 'string' && fileDoc.filename.trim() ? fileDoc.filename.trim() : null);

    if (!filename) return null;
    const filePath = path.join(uploadsRoot, 'submissions', filename);
    if (!fs.existsSync(filePath)) return null;

    if (rawUrl) {
      fileDoc.url = normalizePublicUploadsUrlForDev(req, rawUrl);
    } else {
      fileDoc.url = toPublicUrl(req, 'submissions', filename);
    }

    return fileDoc;
  };

  if (Array.isArray(doc.fileUrls)) {
    doc.fileUrls = doc.fileUrls
      .filter((u) => {
        const filename = extractFilename(u);
        if (!filename) return false;
        const filePath = path.join(uploadsRoot, 'submissions', filename);
        return fs.existsSync(filePath);
      })
      .map((u) => normalizePublicUploadsUrlForDev(req, u));
  }

  if (Array.isArray(doc.files)) {
    doc.files = doc.files
      .map((f) => {
        if (!f || typeof f !== 'object') return f;
        return normalizeFileDocUrlIfExists(f) || null;
      })
      .filter(Boolean);
  }

  if (doc.file && typeof doc.file === 'object') {
    doc.file = normalizeFileDocUrlIfExists(doc.file) || doc.file;
  }

  if (typeof doc.fileUrl === 'string') {
    const filename = extractFilename(doc.fileUrl);
    if (filename) {
      const filePath = path.join(uploadsRoot, 'submissions', filename);
      if (fs.existsSync(filePath)) {
        doc.fileUrl = normalizePublicUploadsUrlForDev(req, doc.fileUrl);
      } else {
        doc.fileUrl = undefined;
      }
    } else {
      doc.fileUrl = undefined;
    }
  }

  return doc;
}

/** Submissions as students see them: each document itself when no teacher decision changes it, else a plain copy of the visible set. */
async function studentSubmissions(list) {
  return (await studentCorrectionView.loadStudentCorrectionViews(list)).map((view) => view.submission);
}

function toPublicUrl(req, type, filename) {
  return buildPublicUploadUrl(req, type, filename);
}

function toStoredPath(type, filename) {
  const basePath = (process.env.UPLOAD_BASE_PATH || 'uploads').trim() || 'uploads';
  return path.posix.join(basePath, type, filename);
}

async function persistUploadedFile(req, type, providedFile, uploadOrder) {
  const userId = req.uploadOwner?._id || (req.user && req.user._id);
  const role = req.uploadOwner?.role || (req.user && req.user.role);

  if (!userId || !role) {
    return { error: { statusCode: 401, message: 'Unauthorized' } };
  }

  const file = providedFile || req.file;
  if (!file) {
    return { error: { statusCode: 400, message: 'No file provided' } };
  }

  const storedPath = toStoredPath(type, file.filename);
  const url = toPublicUrl(req, type, file.filename);

  const created = await File.create({
    originalName: file.originalname,
    filename: file.filename,
    path: storedPath,
    url,
    uploadedBy: userId,
    role,
    type,
    sizeBytes: Number.isFinite(Number(file.size)) ? Number(file.size) : undefined,
    uploadOrder: Number.isInteger(uploadOrder) ? uploadOrder : undefined
    ,...(file.gptSourcePreflight?{gptSourcePreflight:file.gptSourcePreflight}:{})
  });

  return {
    fileDoc: created,
    url
  };
}

async function persistUploadedFiles(req, type, onPersisted) {
  const list = Array.isArray(req.files) ? req.files : [];
  if (!list.length) {
    // allow legacy single-file
    const single = req.file;
    if (!single) return { error: { statusCode: 400, message: 'No file provided' } };
    const one = await persistUploadedFile(req, type, single, 0);
    if (one.error) return one;
    if (onPersisted) onPersisted(one.fileDoc);
    return { files: [one.fileDoc], urls: [one.url] };
  }

  const fileDocs = [];
  const urls = [];
  for (let uploadOrder = 0; uploadOrder < list.length; uploadOrder += 1) {
    const persisted = await persistUploadedFile(req, type, list[uploadOrder], uploadOrder);
    if (persisted.error) {
      return persisted;
    }
    fileDocs.push(persisted.fileDoc);
    if (onPersisted) onPersisted(persisted.fileDoc);
    urls.push(persisted.url);
  }

  return { files: fileDocs, urls };
}

function computeDeadlineStatus(assignment) {
  const now = new Date();
  const deadline = assignment && assignment.deadline ? new Date(assignment.deadline) : null;

  const isLate = Boolean(deadline && now.getTime() > deadline.getTime());
  const status = isLate ? 'late' : 'submitted';

  return {
    now,
    isLate,
    status
  };
}

async function assertStudentMembership(studentId, classId) {
  const membership = await Membership.findOne({
    student: studentId,
    class: classId,
    status: 'active'
  });

  return Boolean(membership);
}

async function fileContentIdentity(req) {
  const files = Array.isArray(req.files) && req.files.length ? req.files : (req.file ? [req.file] : []);
  const hashes = [];
  for (const file of files) {
    const bytes = await fs.promises.readFile(file.path);
    hashes.push(crypto.createHash('sha256').update(bytes).digest('hex'));
  }
  return hashes.length
    ? crypto.createHash('sha256').update(hashes.join(':')).digest('hex')
    : undefined;
}

function remapDraftFileReferences(value, previousFileIds, currentFileIds) {
  const replacements = new Map(previousFileIds.map((id, index) => [String(id), String(currentFileIds[index] || '')]));
  const visit = (item, key = '') => {
    if (item == null) return item;
    if (Array.isArray(item)) return item.map(value => visit(value, key));
    if (item instanceof Date) return item;
    if (item instanceof mongoose.Types.ObjectId) {
      const replacement = replacements.get(String(item));
      return replacement ? new mongoose.Types.ObjectId(replacement) : item;
    }
    if (typeof item === 'string') {
      if (!['fileId', 'wordId', 'wordIds', 'evidenceWordIds', 'id'].includes(key)) return item;
      let result = item;
      for (const [before, after] of replacements) if (after) {
        if (result === before) result = after;
        else if (result.startsWith(`word_${before}_`)) result = `word_${after}_${result.slice(`word_${before}_`.length)}`;
      }
      return result;
    }
    if (typeof item === 'object') {
      const source = typeof item.toObject === 'function' ? item.toObject({ depopulate: true }) : item;
      return Object.fromEntries(Object.entries(source).map(([nestedKey, nested]) => [nestedKey, visit(nested, nestedKey)]));
    }
    return item;
  };
  return visit(value);
}

async function enforceResubmissionPermission(req, res, next) {
  try {
    const studentId = req.user && req.user._id;
    if (!studentId) return sendError(res, 401, 'Unauthorized');

    const assignment = req.params?.assignmentId
      ? await Assignment.findOne({ _id: req.params.assignmentId, isActive: true }).select('allowResubmission requireAdaptiveBeforeResubmission maxDrafts')
      : await Assignment.findOne({ qrToken: String(req.params?.qrToken || '').trim(), isActive: true }).select('allowResubmission requireAdaptiveBeforeResubmission maxDrafts');
    if (!assignment) return next();

    const existing = await Submission.findOne({ student: studentId, assignment: assignment._id }).select('_id draftNumber').lean();
    if (existing && assignment.allowResubmission !== true) {
      return sendError(res, 403, 'Another draft is not allowed for this assignment', 'RESUBMISSION_NOT_ALLOWED');
    }
    const draftLimit = require('../services/draftLimit.service');
    if (existing && draftLimit.limitReached(assignment, existing)) return sendError(res, 403, draftLimit.MESSAGE, draftLimit.CODE);
    if (existing && assignment.requireAdaptiveBeforeResubmission === true) {
      const completion = await getAdaptiveCompletionForResubmission(existing._id, studentId);
      if (!completion.completed) return sendError(res, 403, ADAPTIVE_RESUBMISSION_MESSAGE, 'ADAPTIVE_PRACTICE_REQUIRED');
    }
    return next();
  } catch {
    return sendError(res, 500, 'Failed to validate submission permission');
  }
}

async function cleanupUnpersistedRequestFiles(req) {
  const files = Array.isArray(req.files)
    ? req.files
    : Object.values(req.files || {}).flat().filter(Boolean);
  await Promise.all(files.map((file) => file?.path ? fs.promises.unlink(file.path).catch(() => {}) : Promise.resolve()));
}

async function upsertSubmission(args) {
  const {req,res,assignment}=args;
  if(submissionAccess.isGuest(req.guestAccessContext))return upsertSubmissionLocked(args);
  if(!req.user?._id)return sendError(res,401,'Unauthorized');
  if(!await Class.exists({_id:assignment.class,isActive:true})||!await assertStudentMembership(req.user._id,assignment.class)) {await cleanupUnpersistedRequestFiles(req);return sendError(res,403,'Not class member');}
  // A suspended or removed teacher's class takes no new work (accountStatus.service.js); the student's existing work stays readable.
  {const accounts=require('../services/accountStatus.service');if(!await accounts.teacherAcceptsWork(assignment.teacher)){await cleanupUnpersistedRequestFiles(req);return sendError(res,accounts.NOT_ACCEPTING_WORK.status,accounts.NOT_ACCEPTING_WORK.message,accounts.NOT_ACCEPTING_WORK.code);}}
  const Lease=require('../models/SubmissionUploadLease'),id=String(req.user._id)+':'+assignment._id,owner=crypto.randomUUID();
  try{await Lease.updateOne({_id:id},{$setOnInsert:{until:new Date(0)}},{upsert:true});}catch(e){if(e.code!==11000)throw e;}
  const locked=await Lease.findOneAndUpdate({_id:id,until:{$lte:new Date()}},{$set:{owner,until:new Date(Date.now()+900000)}},{returnDocument:'after'});
  if(!locked){await cleanupUnpersistedRequestFiles(req);return sendError(res,409,'An upload is already being saved. Please retry shortly.');}
  try{
    const contentIdentity=await fileContentIdentity(req);
    const existing=await Submission.findOne({student:req.user._id,assignment:assignment._id}).select('+registeredRequestKey');
    const key=req.get?.('Idempotency-Key');
    if(key&&!/^[\w-]{32,128}$/.test(key)){await cleanupUnpersistedRequestFiles(req);return sendError(res,400,'Invalid submission reference');}
    req.registeredRequestKey=key?crypto.createHash('sha256').update(key).digest('hex'):undefined;
    const Request=require('../models/RegisteredSubmissionRequest');
    const receiptId=req.registeredRequestKey?`${id}:${req.registeredRequestKey}`:null;
    if(receiptId){
      const receipt=await Request.findOneAndUpdate({_id:receiptId},{$setOnInsert:{contentHash:contentIdentity}},{upsert:true,returnDocument:'after'});
      if(receipt.contentHash!==contentIdentity){await cleanupUnpersistedRequestFiles(req);return sendError(res,409,'Submission reference was used for different content');}
      if(receipt.status==='complete'&&existing){await cleanupUnpersistedRequestFiles(req);return sendSuccess(res,existing);}
      // The submission marker bridges a crash between its commit and receipt completion.
      if(existing?.registeredRequestKey===req.registeredRequestKey){
        await Request.updateOne({_id:receiptId},{$set:{status:'complete',submissionId:existing._id}});
        await cleanupUnpersistedRequestFiles(req);return sendSuccess(res,existing);
      }
      const json=res.json.bind(res);
      res.json=async body=>{
        res.json=json;
        if(body.success&&body.data?._id)await Request.updateOne({_id:receiptId},{$set:{status:'complete',submissionId:body.data._id}});
        return json(body);
      };
    }
    if(existing?.registeredRequestKey&&existing.registeredRequestKey===req.registeredRequestKey&&existing.fileContentIdentity!==contentIdentity){await cleanupUnpersistedRequestFiles(req);return sendError(res,409,'Submission reference was used for different content');}
    // Exact retries return the already committed source, even after a lost response.
    if(existing?.fileContentIdentity===contentIdentity&&(existing.registeredRequestKey&&existing.registeredRequestKey===req.registeredRequestKey)){await cleanupUnpersistedRequestFiles(req);return sendSuccess(res,existing);}
    if(existing&&['pending','processing'].includes(existing.ocrStatus)){
      await cleanupUnpersistedRequestFiles(req);return sendError(res,409,'Your upload is saved and is still being processed.');
    }
    return await upsertSubmissionLocked(args);
  }finally{await req.storageHold?.release();await Lease.updateOne({_id:id,owner},{$set:{until:new Date(0)},$unset:{owner:1}});}
}
async function upsertSubmissionLocked({ req, res, assignment, qrToken }) {
  const submissionStartedAt = Date.now();
  const guestRevision = submissionAccess.isGuest(req.guestAccessContext);
  const studentId = req.user && req.user._id;
  if (!studentId && !guestRevision) {
    return sendError(res, 401, 'Unauthorized');
  }

  const classDoc = await Class.findOne({
    _id: assignment.class,
    isActive: true
  });

  if (!classDoc) {
    return sendError(res, 404, 'Class not found');
  }

  const isMember = guestRevision || await assertStudentMembership(studentId, classDoc._id);
  if (!isMember) {
    return sendError(res, 403, 'Not class member');
  }

  const existing = guestRevision ? req.guestSubmission : await Submission.findOne({
    student: studentId,
    assignment: assignment._id
  });
  if (guestRevision && (!existing || !submissionAccess.ownsSubmission(existing, req.guestAccessContext)
    || String(existing.assignment) !== String(assignment._id))) return sendError(res, 403, 'No permission');

  if (existing && assignment.allowResubmission !== true) {
    await cleanupUnpersistedRequestFiles(req);
    return sendError(res, 403, 'Another draft is not allowed for this assignment', 'RESUBMISSION_NOT_ALLOWED');
  }
  // Draft limit: the one place every new draft (registered and guest) passes through. The save below is also guarded on the draft number.
  const draftLimit = require('../services/draftLimit.service');
  if (existing && draftLimit.limitReached(assignment, existing)) {
    await cleanupUnpersistedRequestFiles(req);
    return sendError(res, 403, draftLimit.MESSAGE, draftLimit.CODE);
  }
  if (existing && assignment.requireAdaptiveBeforeResubmission === true) {
    const completion = await getAdaptiveCompletionForResubmission(existing._id, guestRevision ? req.guestAccessContext : studentId);
    if (!completion.completed) {
      await cleanupUnpersistedRequestFiles(req);
      return sendError(res, 403, ADAPTIVE_RESUBMISSION_MESSAGE, 'ADAPTIVE_PRACTICE_REQUIRED');
    }
  }

  if (!existing) {
    const planDoc = await ensureActivePlan(req.user);
    const limit = getLimit(planDoc, 'submissions');
    const current = req.user && req.user.usage && typeof req.user.usage.submissions === 'number'
      ? req.user.usage.submissions
      : 0;

    if (typeof limit === 'number' && current + 1 > limit) {
      return sendError(res, 403, 'Limit exceeded: submissions');
    }
  }

  const { now, isLate, status } = computeDeadlineStatus(assignment);

  if (existing) {
    if (isLate && assignment.allowLateResubmission !== true) {
      return sendError(res, 403, 'Deadline passed');
    }
  }

  // Class work is stored in the teacher's storage. A guest's new draft has its space already (guestSubmission.controller).
  if (!guestRevision) {
    const uploaded = Array.isArray(req.files) && req.files.length ? req.files : [req.file].filter(Boolean);
    const owner = await User.findById(classDoc.teacher);
    const hold = owner && await ownedStorage.reserveStorage(owner, uploaded.reduce((sum, file) => sum + (Number(file.size) || 0), 0));
    if (!hold) {
      await cleanupUnpersistedRequestFiles(req);
      const { status: refused, message, code } = ownedStorage.TEACHER_STORAGE_FULL;
      return sendError(res, refused, message, code);
    }
    req.storageHold = hold;   // released by upsertSubmission
    req.uploadSizeMB = uploaded.reduce((sum, file) => sum + bytesToMB(file.size), 0);
  }

  const contentIdentity = await fileContentIdentity(req);
  const persistedMulti = await persistUploadedFiles(req, 'submissions', guestRevision ? file => req.guestPersistedFiles.push(file) : undefined);
  if (persistedMulti.error) {
    return sendError(res, persistedMulti.error.statusCode, persistedMulti.error.message);
  }

  const persistedFiles = Array.isArray(persistedMulti.files) ? persistedMulti.files : [];
  const persistedUrls = Array.isArray(persistedMulti.urls) ? persistedMulti.urls : [];

  const firstFile = persistedFiles.length ? persistedFiles[0] : null;
  const firstUrl = persistedUrls.length ? persistedUrls[0] : '';

  const uploadedMB =
    typeof req.uploadSizeMB === 'number'
      ? req.uploadSizeMB
      : bytesToMB(req.file && req.file.size);

  try {
    if (existing) {
      const previousTranscript = buildCanonicalSubmissionTranscript(existing);
      const previousFeedback = await SubmissionFeedback.findOne({ submissionId: existing._id }).lean();
      const previousFileIds = (Array.isArray(existing.files) && existing.files.length
        ? existing.files : (existing.file ? [existing.file] : [])).map((id) => String(id?._id || id));
      const previousRevision = await captureCurrentRevision(existing);
      if (firstFile) {
        existing.file = firstFile._id;
      }
      if (firstUrl) {
        existing.fileUrl = firstUrl;
      }

      existing.files = persistedFiles.map((f) => f._id);
      existing.fileOrder = persistedFiles.map((f, order) => ({ fileId: f._id, order }));
      existing.fileUrls = persistedUrls;
      existing.status = status;
      existing.submittedAt = now;
      existing.isLate = isLate;
      existing.qrToken = qrToken;
      existing.previousRevision = previousRevision._id;
      const draftNumberRead = existing.draftNumber;
      existing.draftNumber = Math.max(1, Number(existing.draftNumber) || 1) + 1;
      // Draft limit on: the save only goes through if no other request moved the chain to this draft first (two uploads at the same moment
      // cannot both pass the limit check and both become the next draft).
      if (draftLimit.enabled()) existing.$where = { draftNumber: draftNumberRead === undefined ? { $exists: false } : draftNumberRead };
      existing.fileContentIdentity = contentIdentity;
      const teacher = await User.findById(classDoc.teacher).select('aiConfig').lean();
      const normalizedRubric = normalizeAssignmentRubric(assignment || {});
      const currentRubricHash = normalizedRubric.status === 'valid'
        ? hashNormalizedRubric(normalizedRubric) : canonicalEvaluation.hashRubric(assignment);
      // The assignment's AI grading settings (an essay not yet migrated: the teacher's profile), exactly as the grading run reads them.
      const currentPolicy = normalizeTeacherEvaluationPolicy(require('../services/assignmentAiGrading.service').settingsFor(assignment, teacher?.aiConfig));
      const currentPolicyHash = evaluationPolicyHash(currentPolicy);
      const legend = await require('../services/correctionLegendResolver.service').resolveLegend();
      const expectedCorrectionHash = canonicalCorrectionsPipeline.buildCorrectionSourceHash({
        transcript: previousTranscript.text, pages: previousTranscript.pages, assignment,
        fileContentIdentity: contentIdentity, legend, doc: existing });
      const reusableCorrections = Boolean(contentIdentity && previousRevision.fileContentIdentity === contentIdentity
        && previousFileIds.length === persistedFiles.length
        && previousTranscript.isComplete && existing.ocrStatus === 'completed'
        && existing.correctionStatus === 'completed' && existing.semanticStatus === 'completed'
        && existing.correctionSourceHash === expectedCorrectionHash
        && existing.correctionVersion === correctionCanonical.VERSION);
      const reusableCorrectionReview = reusableCorrections
        && existing.correctionGenerationConfig?.reviewIdentity === canonicalCorrectionsPipeline.buildCorrectionReviewIdentity({
          assignment, policy: currentPolicy });
      const expectedAnalysisHash = canonicalEvaluation.analysisInputHash({ sourceHash: expectedCorrectionHash,
        rubricHash: currentRubricHash, policyHash: currentPolicyHash, contextHash: canonicalEvaluation.hashBuiltInContext(assignment) });
      const reusableAssessment = Boolean(reusableCorrectionReview && normalizedRubric.status !== 'invalid'
        && previousFeedback?.analysisInputHash === expectedAnalysisHash
        && previousFeedback?.evaluationSourceHash === expectedCorrectionHash
        && previousFeedback?.evaluationStatus === 'completed' && previousFeedback?.detailedFeedback?.status === 'completed'
        && existing.evaluationStatus === 'completed' && existing.assessmentStatus === 'complete');

      if (reusableCorrections) {
        const currentFileIds = persistedFiles.map((file) => String(file._id));
        existing.ocrPages = remapDraftFileReferences(existing.ocrPages || [], previousFileIds, currentFileIds);
        existing.ocrData = remapDraftFileReferences(existing.ocrData, previousFileIds, currentFileIds);
        existing.writingCorrections = remapDraftFileReferences(existing.writingCorrections || [], previousFileIds, currentFileIds);
        // This branch already proved exact source/context/version reuse. Rebind
        // immutable evidence after its deliberate file-ID remap, never on a GET.
        const reusedCanonical = buildCanonicalSubmissionTranscript(existing);
        const evidenceIdentity = require('../services/correctionEvidenceIdentity.service');
        existing.writingCorrections = evidenceIdentity.bindCorrections(existing.writingCorrections, reusedCanonical, existing);
        existing.correctionOcrJobId = existing.ocrJobId;
        existing.correctionOcrEvidenceHash = evidenceIdentity.ocrEvidenceHash(reusedCanonical, existing);
        if (!reusableCorrectionReview) {
          // Explicit resubmission with changed assessment settings reuses the
          // proven source read, but must review it again under the new policy.
          existing.writingCorrections = [];
          existing.correctionStatistics = undefined;
          existing.correctionStatus = 'pending';
          existing.semanticStatus = 'pending';
          existing.semanticSourceKey = undefined;
          existing.correctionJobId = undefined;
          existing.semanticErrorCode = undefined;
        }
        existing.reusedFromRevisionId = previousRevision._id;
        existing.reusedAssessment = reusableAssessment;
        if (!reusableAssessment) {
          existing.evaluationStatus = 'stale';
          existing.assessmentStatus = 'started';
          existing.assessmentRunId = undefined;
          existing.assessmentCompletedAt = undefined;
          existing.evaluationJobId = undefined;
        }
      } else {
        existing.reusedFromRevisionId = undefined;
        existing.reusedAssessment = false;
        resetSubmissionAnalysisState(existing, {
          ocrJobId: new mongoose.Types.ObjectId().toString(), now: new Date()
        });
        existing.ocrPages = [];
        existing.writingCorrections = [];
      }
      if (reusableCorrections) {
        existing.analysisLeaseOwner = undefined;
        existing.analysisLeaseExpiresAt = undefined;
        existing.analysisAttempt = 0;
        existing.analysisNextRetryAt = undefined;
        existing.analysisErrorCode = undefined;
      }

      if (guestRevision) {
        existing.guestAcceptedRevisionKey = req.guestRevisionKey;
        existing.guest.resultEmailSentAt = undefined;
        existing.guest.resultEmailLeaseUntil = undefined;
        existing.guest.resultEmailNextAttemptAt = undefined;
      }
      if(!guestRevision)existing.registeredRequestKey=req.registeredRequestKey;
      Object.assign(existing, similarityNoticeFields(req.body));
      let saved;
      try { saved = await existing.save(); } catch (error) {
        if (error?.name !== 'DocumentNotFoundError' || !draftLimit.enabled()) throw error;
        await cleanupUnpersistedRequestFiles(req);
        return sendError(res, 409, 'Another draft was submitted at the same time. Reload the page and try again.', 'DRAFT_SUBMITTED_CONCURRENTLY');
      }
      if (guestRevision) req.guestCommitted = true;
      if (reusableCorrections && previousFeedback) {
        const mapped = remapDraftFileReferences(previousFeedback, previousFileIds, persistedFiles.map(file => String(file._id)));
        await SubmissionFeedback.updateOne({ _id: previousFeedback._id }, { $set: {
          detailedFeedback: mapped.detailedFeedback, customRubricScores: mapped.customRubricScores,
          rubricScores: mapped.rubricScores, scoringAudit: mapped.scoringAudit,
          ...(!reusableAssessment && !previousFeedback.overriddenByTeacher ? { evaluationStatus: 'stale' } : {})
        } });
      }
      const priorReview = await SubmissionFeedback.findOneAndUpdate(
        { submissionId: saved._id },
        { $unset: { teacherReviewedAt: 1, teacherReviewedBy: 1 } },
        { returnDocument: 'before' }
      ).select('teacherReviewedAt').lean();

      if (!guestRevision) await incrementUsage(studentId, { storageMB: uploadedMB });

      if (!reusableAssessment) {
        if (correctionShadowStagingHook.enabled()) correctionShadowStagingHook.trackResponse(saved._id, saved.ocrJobId, res);
        scheduleSubmissionAnalysis(saved._id, saved.ocrJobId);
      }

      const populated = await Submission.findById(saved._id)
        .populate('student', '_id email displayName photoURL role')
        .populate({
          path: 'assignment',
          populate: { path: 'teacher', select: '_id email displayName' }
        })
        .populate('class')
        .populate('file')
        .populate('files');

      // Notify teacher (fire-and-forget)
      setImmediate(async () => {
        try {
          const teacherId = populated?.assignment?.teacher?._id;
          const studentDisplay = populated?.student
            ? String(populated.student.displayName || 'Student')
            : populated?.guest?.displayName ? `${populated.guest.displayName} (Guest)` : 'Student';
          const assignmentTitle = populated?.assignment
            ? String(populated.assignment.title || 'Assignment')
            : 'Assignment';

          if (teacherId) {
            await createNotification({
              recipientId: teacherId,
              actorId: studentId,
              type: 'assignment_submitted',
              title: 'Revised draft submitted',
              description: `${studentDisplay} submitted a revised draft for ${assignmentTitle}`,
              idempotencyKey: `submission:${populated._id}:revision:${Number(populated?.draftNumber || 2)}`,
              data: {
                classId: String(populated?.class?._id || ''),
                assignmentId: String(populated?.assignment?._id || ''),
                submissionId: String(populated?._id || ''),
                studentId: String(populated?.student?._id || ''),
                draftNumber: Number(populated?.draftNumber || 2),
                waitingReviewAdded: Boolean(priorReview?.teacherReviewedAt),
                route: {
                  path: '/teacher/my-classes/detail/student-submissions',
                  params: [guestRevision ? 'guest' : String(populated?.student?._id || '')],
                  queryParams: {
                    classId: String(populated?.class?._id || ''),
                    assignmentId: String(populated?.assignment?._id || ''),
                    submissionId: String(populated?._id || '')
                  }
                }
              }
            });
          }
        } catch {
          // ignore
        }
      });

      logger.info({ message: 'Assessment pipeline timing', submissionId: String(saved._id),
        stage: 'submissionAcceptedAt', timestamp: new Date().toISOString(),
        durationMs: Date.now() - submissionStartedAt, draftNumber: Number(saved.draftNumber || 1) });
      return sendSuccess(res, submissionForStudent(populated));
    }

    const created = await Submission.create({
      ...similarityNoticeFields(req.body),
      student: studentId,
      registeredRequestKey: req.registeredRequestKey,
      assignment: assignment._id,
      class: classDoc._id,
      file: firstFile ? firstFile._id : undefined,
      fileUrl: firstUrl || undefined,
      files: persistedFiles.map((f) => f._id),
      fileOrder: persistedFiles.map((f, order) => ({ fileId: f._id, order })),
      fileUrls: persistedUrls,
      status,
      submittedAt: now,
      isLate,
      qrToken,
      fileContentIdentity: contentIdentity,
      ...pendingAnalysisState({ ocrJobId: new mongoose.Types.ObjectId().toString(), now: new Date() })
    });

    await incrementUsage(studentId, { submissions: 1, storageMB: uploadedMB });

    if (correctionShadowStagingHook.enabled()) correctionShadowStagingHook.trackResponse(created._id, created.ocrJobId, res);
    scheduleSubmissionAnalysis(created._id, created.ocrJobId);

    const populated = await Submission.findById(created._id)
      .populate('student', '_id email displayName photoURL role')
      .populate({
        path: 'assignment',
        populate: { path: 'teacher', select: '_id email displayName' }
      })
      .populate('class')
      .populate('file')
      .populate('files');

    logger.info({ message: 'Assessment pipeline timing', submissionId: String(created._id),
      stage: 'submissionAcceptedAt', timestamp: new Date().toISOString(),
      durationMs: Date.now() - submissionStartedAt, draftNumber: Number(created.draftNumber || 1) });

    // Notify teacher (fire-and-forget)
    setImmediate(async () => {
      try {
        const teacherId = populated?.assignment?.teacher?._id;
        const studentDisplay = populated?.student
          ? String(populated.student.displayName || 'Student')
          : 'Student';
        const assignmentTitle = populated?.assignment
          ? String(populated.assignment.title || 'Assignment')
          : 'Assignment';

        if (teacherId) {
          await createNotification({
            recipientId: teacherId,
            actorId: studentId,
            type: 'assignment_submitted',
            title: 'Assignment submitted',
            description: `${studentDisplay} submitted ${assignmentTitle}`,
            idempotencyKey: `submission:${populated._id}:submitted`,
            data: {
              classId: String(populated?.class?._id || ''),
              assignmentId: String(populated?.assignment?._id || ''),
              submissionId: String(populated?._id || ''),
              studentId: String(populated?.student?._id || ''),
              draftNumber: Number(populated?.draftNumber || 1),
              waitingReviewAdded: true,
              route: {
                path: '/teacher/my-classes/detail/student-submissions',
                params: [String(populated?.student?._id || '')],
                queryParams: {
                  classId: String(populated?.class?._id || ''),
                  assignmentId: String(populated?.assignment?._id || ''),
                  submissionId: String(populated?._id || '')
                }
              }
            }
          });
        }
      } catch {
        // ignore
      }
    });

    return sendSuccess(res, submissionForStudent(populated));
  } catch (err) {
    if (err && err.code === 11000) {
      return sendError(res, 409, 'Already submitted');
    }
    logger.error({ event: 'submission_create_failed', assignmentId: String(assignment?._id || ''),
      studentId: String(studentId || ''), errorCode: String(err?.code || err?.name || 'SUBMISSION_CREATE_FAILED'),
      error: String(err?.message || 'Failed to submit assignment') });
    return sendError(res, 500, 'Failed to submit assignment');
  }
}

async function submitByAssignmentId(req, res) {
  try {
    const { assignmentId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(assignmentId)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const assignment = await Assignment.findOne({
      _id: assignmentId,
      isActive: true
    });

    if (!assignment) {
      return sendError(res, 404, 'Assignment not found');
    }

    return upsertSubmission({
      req,
      res,
      assignment,
      qrToken: assignment.qrToken
    });
  } catch (err) {
    logger.error({ event: 'submission_route_failed', assignmentId: String(req.params?.assignmentId || ''),
      errorCode: String(err?.code || err?.name || 'SUBMISSION_ROUTE_FAILED'),
      error: String(err?.message || 'Failed to submit assignment') });
    return sendError(res, 500, 'Failed to submit assignment');
  }
}

async function submitByQrToken(req, res) {
  try {
    const { qrToken } = req.params;

    if (!qrToken || typeof qrToken !== 'string' || !qrToken.trim()) {
      return sendError(res, 400, 'Invalid QR');
    }

    const assignment = await Assignment.findOne({
      qrToken: qrToken.trim(),
      isActive: true
    });

    if (!assignment) {
      return sendError(res, 404, 'Invalid QR');
    }

    return upsertSubmission({
      req,
      res,
      assignment,
      qrToken: assignment.qrToken
    });
  } catch (err) {
    logger.error({ event: 'submission_qr_route_failed', qrTokenPresent: Boolean(req.params?.qrToken),
      errorCode: String(err?.code || err?.name || 'SUBMISSION_QR_ROUTE_FAILED'),
      error: String(err?.message || 'Failed to submit assignment') });
    return sendError(res, 500, 'Failed to submit assignment');
  }
}

async function getSubmissionsByAssignment(req, res) {
  try {
    const { assignmentId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(assignmentId)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const assignment = await Assignment.findOne({
      _id: assignmentId,
      teacher: teacherId,
      isActive: true
    });

    if (!assignment) {
      return sendError(res, 404, 'Assignment not found');
    }

    const classDoc = await Class.findOne({
      _id: assignment.class,
      teacher: teacherId,
      isActive: true
    });

    if (!classDoc) {
      return sendError(res, 404, 'Class not found');
    }

    const submissionQuery = Submission.find({
      assignment: assignment._id,
      class: classDoc._id
    // Newest first; submissions handed in at the same moment in a fixed order (newest id first): the essay and speaking pages step through
    // this list with Previous / Next, so equal times must not come back in a different order on the next request.
    }).sort({ submittedAt: -1, _id: -1 }).select('+guest.normalizedEmail');

    // Teacher class activity needs only identity and timestamps. Keep the
    // existing detailed response as the default for review/report screens.
    if (req.query?.view === 'activity') {
      const activity = await submissionQuery
        .select('_id student guest.displayName submissionMode submittedAt createdAt updatedAt')
        .lean();
      return sendSuccess(res, activity);
    }

    // Submission cards need identity, status, and timestamps only. Detailed
    // assessment/OCR fields remain available through the existing detail view.
    if (req.query?.view === 'cards') {
      const cards = await submissionQuery
        .select('_id student guest.displayName guest.normalizedEmail submissionMode sourceKind class submittedAt createdAt updatedAt evaluationStatus')
        .populate('student', '_id email displayName photoURL role')
        .lean();
      return sendSuccess(res, cards);
    }

    const submissions = await submissionQuery
      .populate('student', '_id email displayName photoURL role')
      .populate({
        path: 'assignment',
        populate: { path: 'teacher', select: '_id email displayName' }
      })
      .populate('class')
      .populate('file')
      .populate('files');

    for (const s of submissions) normalizeSubmissionForClient(req, s);
    const visible = await studentSubmissions(submissions);
    for (const s of visible) {
      // Compute canonical correction statistics for consistency with Student view
      const correctionStatistics = await buildSubmissionCorrectionStatistics(s);
      s.correctionStatistics = correctionStatistics;
    }

    // The owning teacher's page only (this route): the name shown between Previous and Next.
    return sendSuccess(res, await withTeacherStudentNames(visible));
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch submissions');
  }
}

async function getMySubmissionByAssignmentId(req, res) {
  try {
    const studentId = req.user && req.user._id;
    if (!studentId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const { assignmentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(assignmentId)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const submission = await Submission.findOne({
      student: studentId,
      assignment: assignmentId
    })
      .populate({
        path: 'assignment',
        populate: { path: 'teacher', select: '_id email displayName' }
      })
      .populate('class')
      .populate('file')
      .populate('files')
      .populate('student', '_id email displayName photoURL role');

    if (!submission) {
      return sendSuccess(res, null);
    }

    normalizeSubmissionForClient(req, submission);
    const [visible] = await studentSubmissions([submission]);

    // Compute canonical correction statistics for consistency with Teacher view
    const correctionStatistics = await buildSubmissionCorrectionStatistics(visible);
    visible.correctionStatistics = correctionStatistics;

    return sendSuccess(res, submissionForStudent(visible));
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch submission');
  }
}

async function getMySubmissions(req, res) {
  try {
    const studentId = req.user && req.user._id;
    if (!studentId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const submissions = await Submission.find({
      student: studentId
    })
      .sort({ submittedAt: -1 })
      .populate({
        path: 'assignment',
        populate: { path: 'teacher', select: '_id email displayName' }
      })
      .populate('class')
      .populate('file')
      .populate('files');

    for (const s of submissions) normalizeSubmissionForClient(req, s);
    const visible = await studentSubmissions(submissions);
    for (const s of visible) {
      // Compute canonical correction statistics for consistency with Teacher view
      const correctionStatistics = await buildSubmissionCorrectionStatistics(s);
      s.correctionStatistics = correctionStatistics;
    }

    return sendSuccess(res, visible.map(submissionForStudent));
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch submissions');
  }
}

async function removeSubmission(req, res) {
  try {
    const result = await submissionRemoval.removeSubmissionForTeacher(
      req.params.submissionId,
      req.user && req.user._id
    );
    return res.json({ success: true, message: 'Submission removed successfully.', data: result });
  } catch (error) {
    if (error instanceof submissionRemoval.SubmissionRemovalError) {
      return sendError(res, error.statusCode, error.message, error.code);
    }
    logger.error({ message: 'Teacher submission removal failed',
      submissionId: String(req.params?.submissionId || ''),
      teacherId: String(req.user?._id || ''), errorCode: error?.code || 'SUBMISSION_REMOVAL_FAILED',
      errorMessage: String(error?.message || 'Unknown removal failure').slice(0, 500) });
    return sendError(res, 500, 'Failed to remove submission', 'SUBMISSION_REMOVAL_FAILED');
  }
}

async function getOcrCorrections(req, res) {
  let logContext = {};
  try {
    const submissionId = req.params && req.params.submissionId;
    const user = req.user;

    if (!user && !submissionAccess.isGuest(req.guestAccessContext)) {
      return sendError(res, 401, 'Unauthorized');
    }

    if (!mongoose.Types.ObjectId.isValid(submissionId)) {
      return sendError(res, 400, 'Invalid submission id');
    }

    let doc = await Submission.findById(submissionId);
    let kind = 'submission';
    if (!doc) {
      doc = await OcrUpload.findById(submissionId);
      kind = 'ocr_upload';
    }

    if (!doc) return sendError(res, 404, 'Submission not found');

    const requestFileId = req.method === 'GET' ? req.query?.fileId : req.body?.fileId;
    const requestedFileId = typeof requestFileId === 'string' ? requestFileId.trim() : '';
    logContext = {
      submissionId: String(submissionId),
      userId: user ? String(user._id) : undefined,
      role: user?.role || 'guest',
      fileId: requestedFileId || null,
      ocrStatus: doc.ocrStatus || null
    };

    let marksVisible = true;
    // "Hide error suggestions from students" (students and guests only; a teacher always gets every correction).
    let hideSuggestions = false;
    if (submissionAccess.isGuest(req.guestAccessContext)) {
      if (kind !== 'submission' || !submissionAccess.ownsSubmission(doc, req.guestAccessContext)) return sendError(res, 403, 'Forbidden');
      const assignmentPolicy = await Assignment.findById(doc.assignment).select('showMarksToStudent hideSuggestionsFromStudents isActive').lean();
      if (!assignmentPolicy?.isActive && !req.guestAccessContext.keptTry) return sendError(res, 404, 'Assignment unavailable');
      marksVisible = showMarksToStudent(assignmentPolicy);
      hideSuggestions = suggestionsHidden(assignmentPolicy);
    } else if (user.role === 'student') {
      if (String(doc.student) !== String(user._id)) {
        return sendError(res, 403, 'Forbidden');
      }
      if (kind === 'submission') {
        const assignmentPolicy = await Assignment.findById(doc.assignment).select('showMarksToStudent hideSuggestionsFromStudents').lean();
        marksVisible = showMarksToStudent(assignmentPolicy);
        hideSuggestions = suggestionsHidden(assignmentPolicy);
      }
    } else if (user.role === 'teacher') {
      if (kind !== 'submission') {
        return sendError(res, 403, 'Forbidden');
      }
      await uploadService.assertTeacherOwnsClassOrThrow(user._id, doc.class);
    } else {
      return sendError(res, 403, 'Forbidden');
    }

    const fileIds = Array.isArray(doc.files) && doc.files.length ? doc.files : (doc.file ? [doc.file] : []);
    if (requestedFileId && !fileIds.some((id) => String(id && id._id ? id._id : id) === requestedFileId)) {
      return sendError(res, 400, 'Invalid fileId for this submission');
    }

    if (doc.ocrStatus === 'pending' || doc.ocrStatus === 'processing') {
      return res.status(202).json({ success: true, data: {
        processing: true, ocrStatus: doc.ocrStatus || 'pending', corrections: [], ocr: [],
        processingActive: true, automaticPollingAllowed: true, manualRetryAllowed: false, terminal: false,
        processingProgress: require('../services/submissionProgress.service').resultProgress({
          ocrStatus: doc.ocrStatus || 'pending', processingActive: true, terminal: false }),
        ocrError: null, fileId: requestedFileId || null
      }});
    }
    const sourceFidelity=require('../utils/sourceFidelity').payload(doc);
    if(sourceFidelity&&!sourceFidelity.assessmentAllowed)return res.json({success:true,data:{
      sourceFidelity,transcript:sourceFidelity.transcriptExact,corrections:[],ocr:[],
      ...require('../services/canonicalResultState.service').buildCanonicalResultState({submission:doc})}});
    if (doc.ocrStatus === 'failed') {
      return res.status(422).json({ success: false, message: 'OCR processing failed', data: {
        processing: false, ocrStatus: 'failed', ocrError: doc.ocrError || 'OCR could not process this upload.',
        ocrErrorCode: doc.ocrErrorCode || 'OCR_PROVIDER_FAILED',
        fileId: requestedFileId || null
      }});
    }
    if (!hasUsableOcrData(doc)) {
      return res.status(409).json({ success: false, message: 'OCR data is not available', data: {
        processing: false, ocrStatus: doc.ocrStatus || null,
        ocrError: 'OCR completed without usable text. Please retry the upload.', fileId: requestedFileId || null
      }});
    }

    const hasRequestedFile = Boolean(requestedFileId);

    let pages = Array.isArray(doc.ocrPages) ? doc.ocrPages : [];
    let activePages = scopeCanonicalPages(pages, requestedFileId);

    if (hasRequestedFile && !activePages.length) {
      return res.status(409).json({ success: false, message: 'OCR data for the requested file is not available', data: {
        processing: false, ocrStatus: doc.ocrStatus || null,
        ocrError: 'The requested image has no persisted OCR page.', fileId: requestedFileId
      }});
    }

    const canonicalTranscript = buildCanonicalSubmissionTranscript(doc);
    const canonicalPages = hasRequestedFile
      ? canonicalTranscript.pages.filter((page) => page.fileId === requestedFileId)
      : canonicalTranscript.pages;
    const ocr = await Promise.all(canonicalPages.map(async (p) => {
      const fileId = String(p.fileId || 'legacy');
      const preserveSourceTokens = doc.sourceFidelityMode === 'gpt_vision_exact';
      const words = normalizeOcrWordsFromStored(p.words || [], { fileId, preserveSourceTokens });
      const separators = new Map((p.words || []).map((word) => [word.id, word.separatorBefore || '']));
      const stored = pages.find(page => String(page.fileId) === fileId && Number(page.pageNumber || 1) === Number(p.pageNumber || 1));
      const sourceGeometry = await annotationImageGeometry(stored,
        id => File.findById(id).select('path').lean());
      return { pageNumber: Number(p.pageNumber || 1), fileId, width: stored?.width || null, height: stored?.height || null,
        sourceGeometry,
        pageImageUrl: stored?.pageImageUrl || null, derivedImageFileId: stored?.derivedImageFileId || null,
        rasterHash: stored?.rasterHash || null, rasterizationVersion: stored?.rasterizationVersion || null,
        words: words.map((w) => ({ id: w.id, fileId, ...(preserveSourceTokens ? { page: w.page } : {}), text: w.text, bbox: w.bbox, separatorBefore: separators.get(w.id) || '' })), lines: [] };
    }));
    const evaluationDoc = kind === 'submission'
      ? require('../services/teacherEvaluation.service').finalFeedback(await SubmissionFeedback.findOne({ submissionId: doc._id }).select('+teacherEvaluation').lean(), doc) : null;
    // Teachers and students both get the student-visible set here; the teacher's full list is the teacher-annotations snapshot.
    const view = kind === 'submission' ? await studentCorrectionView.loadStudentCorrectionView(doc)
      : studentCorrectionView.buildStudentCorrectionView(doc, { overlay: null });
    const resultState = buildCanonicalResultState({ submission: view.submission, feedback: evaluationDoc });
    const hasCanonicalCorrections = resultState.correctionCurrent && Array.isArray(view.corrections);
    const allCorrections = hasCanonicalCorrections ? studentCorrectionView.visibleCorrectionList(view) : [];
    const corrections = buildCanonicalCorrectionRenderModels(
      scopeCanonicalCorrections(allCorrections, requestedFileId), canonicalTranscript, doc.ocrPages, { submission: doc });
    const currentWordIds = new Set(ocr.flatMap((page) => page.words || []).map((word) => String(word.id)));
    const correctionsWithWordIds = corrections.filter((correction) => correction.wordIds?.length).length;
    const correctionsMappedToCurrentWords = corrections.filter((correction) =>
      correction.wordIds?.some((wordId) => currentWordIds.has(String(wordId)))).length;
    logger.debug({ event: 'correction_word_mapping', submissionId: String(doc._id),
      correctionCount: corrections.length, correctionsWithWordIds, correctionsMappedToCurrentWords,
      unmappedCorrectionCount: corrections.length - correctionsMappedToCurrentWords });
    const statistics = resultState.statistics || (resultState.correctionsAvailable && hasCanonicalCorrections ? require('../services/correctionCanonical.service').statistics(allCorrections) : null);
    const evaluationCurrent = resultState.evaluationCurrent;
    res.set('Cache-Control', 'private, no-store');
    res.set('Pragma', 'no-cache');

    const responseData = {
      processing: false,
      corrections,
      ocr,
      ocrStatus: doc.ocrStatus || null,
      correctionStatus: resultState.correctionStatus,
      correctionStage: resultState.correctionStage,
      statisticsStatus: resultState.statisticsStatus,
      statisticsCompleteness: resultState.statisticsCompleteness,
      categoryAvailability: resultState.categoryAvailability,
      sourceCounts: resultState.sourceCounts,
      correctionErrorCode: resultState.correctionErrorCode,
      retryable: resultState.retryable,
      processingActive: resultState.processingActive,
      automaticPollingAllowed: resultState.automaticPollingAllowed,
      manualRetryAllowed: resultState.manualRetryAllowed,
      // Task 20/22: the same retry state as the feedback payload (the page merges both); present only when true, so normal payloads do not change.
      ...(resultState.correctionRetryActive ? { correctionRetryActive: true } : {}),
      ...(resultState.correctionRetryAllowed ? { correctionRetryAllowed: true } : {}),
      ...(resultState.scoreBeforeCorrections ? { scoreBeforeCorrections: true } : {}),
      terminal: resultState.terminal,
      evaluationBlockedReason: resultState.evaluationBlockedReason,
      detailedFeedbackBlockedReason: resultState.detailedFeedbackBlockedReason,
      semanticStatus: resultState.semanticStatus,
      semanticAttempt: resultState.semanticAttempt,
      semanticMaxAttempts: resultState.semanticMaxAttempts,
      semanticNextRetryAt: resultState.semanticNextRetryAt,
      semanticErrorCode: resultState.semanticErrorCode,
      semanticCoverage: resultState.semanticCoverage,
      coverageComplete: resultState.coverageComplete,
      statistics,
      transcript: canonicalTranscript.text,
      ...(sourceFidelity?{sourceFidelity}:{}),
      transcriptPages: canonicalTranscript.pages.map((page) => ({ fileId: page.fileId, pageNumber: page.pageNumber,
        startChar: page.startChar, endChar: page.endChar, paragraphs: page.paragraphs || [] })),
      transcriptWordSpans: canonicalTranscript.wordSpans.map((span) => ({ wordId: span.wordId, fileId: span.fileId,
        page: span.page, start: span.start, end: span.end, separatorBefore: span.separatorBefore })),
      transcriptSeparators: canonicalTranscript.separators,
      transcriptSource: canonicalTranscript.source,
      transcriptComplete: canonicalTranscript.isComplete,
      transcriptLayoutVersion: canonicalTranscript.version,
      correctionCurrent: resultState.correctionCurrent,
      correctionSourceHash: resultState.correctionCurrent ? (doc.correctionSourceHash || null) : null,
      evaluationStatus: resultState.evaluationStatus,
      assessmentRunId: doc.assessmentRunId || null,
      assessmentStatus: doc.assessmentStatus || null,
      assessmentCompletedAt: doc.assessmentCompletedAt || null,
      assessmentErrorCode: doc.assessmentErrorCode || null,
      evaluationSource: resultState.evaluationSource,
      // Without it the page derives "current" from the status and a teacher-reviewed result loses its label, depending on which
      // response arrives last. The same value the feedback endpoint already returns.
      evaluationFreshness: resultState.evaluationFreshness,
      evaluationVersion: resultState.evaluationVersion,
      assessmentVersion: resultState.assessmentVersion,
      evaluationErrorCode: resultState.evaluationErrorCode,
      detailedFeedbackStatus: resultState.detailedFeedbackStatus,
      detailedFeedbackSourceHash: resultState.detailedFeedbackCurrent ? (evaluationDoc?.detailedFeedbackSourceHash || null) : null,
      detailedFeedbackVersion: resultState.detailedFeedbackCurrent ? (evaluationDoc?.detailedFeedbackVersion || null) : null,
      detailedFeedback: resultState.detailedFeedbackCurrent ? require('../services/canonicalResultState.service').detailedFeedbackForResult(evaluationDoc?.detailedFeedback, resultState) : null,
      overriddenByTeacher: Boolean(evaluationDoc?.overriddenByTeacher),
      evaluationSourceHash: evaluationCurrent ? (evaluationDoc?.evaluationSourceHash || doc.correctionSourceHash || null) : null,
      evaluation: evaluationCurrent ? { categoryScores: evaluationDoc.rubricScores || {}, overallScore: resultState.score, grade: resultState.grade,
        evaluationSource: evaluationDoc.evaluationSource || null, evaluationStatus: resultState.evaluationStatus,
        assessmentVersion: evaluationDoc.assessmentVersion || null, evaluationVersion: evaluationDoc.evaluationVersion || null,
        strengths: evaluationDoc.detailedFeedback?.strengths || [], areasForImprovement: evaluationDoc.detailedFeedback?.areasForImprovement || [],
        actionSteps: evaluationDoc.detailedFeedback?.actionSteps || [], source: evaluationDoc.evaluationSource || null } : null,
      ocrError: doc.ocrError || null,
      ocrErrorCode: doc.ocrErrorCode || null,
      ocrFailures: Array.isArray(doc.ocrFailures) ? doc.ocrFailures.map((failure) => ({
        fileId: failure?.fileId || null, fileOrder: Number(failure?.fileOrder || 0),
        code: failure?.code || 'OCR_PROVIDER_FAILED', message: failure?.message || 'OCR could not process this file.',
        retryable: failure?.retryable === true
      })) : [],
      fileId: hasRequestedFile ? requestedFileId : null,
      marksVisible
    };
    const studentData = studentCorrectionView.studentPayload(responseData, view);
    const marked = marksVisible ? studentData : redactStudentMarks(studentData);
    const shown = hideSuggestions ? require('../services/suggestionWithholding.service').withholdSuggestions(marked) : marked;
    // A teacher's own page reads this endpoint too and is unchanged; a student or guest gets it without the pipeline's internals.
    return sendSuccess(res, require('../services/legacyFeedbackWording.service').withoutLegacyWording(user?.role === 'teacher' ? shown : ocrCorrectionsForStudent(shown)));
  } catch (err) {
    logger.error({ message: 'Failed to fetch OCR corrections', ...logContext, error: err?.message, stack: err?.stack });
    const message =
      process.env.NODE_ENV === 'production'
        ? 'Failed to fetch OCR corrections'
        : (err && err.message ? String(err.message) : 'Failed to fetch OCR corrections');

    return sendError(res, 500, message);
  }
}

async function regenerateCanonicalCorrections(req, res) {
  try {
    const submission = await Submission.findById(req.params.submissionId);
    if (!submission) return sendError(res, 404, 'Submission not found');
    
    // Role-based authorization
    if (req.user.role !== 'teacher') return sendError(res, 403, 'Forbidden');
    await uploadService.assertTeacherOwnsClassOrThrow(req.user._id, submission.class);
    if(!require('../utils/sourceFidelity').eligible(submission))return sendError(res,409,'Source review required before assessment.','OCR_SOURCE_REVIEW_REQUIRED');
    if (await SubmissionFeedback.exists({ submissionId: submission._id, overriddenByTeacher: true })) {
      return sendError(res, 409, 'Teacher-overridden evaluations cannot be regenerated');
    }
    if (mongoose.Types.ObjectId.isValid(req.user._id)) {
      const creditState = await AssessmentCreditRouter.canRunAssessment({ teacherUserId: req.user._id,
        submissionId: submission._id, assignmentId: submission.assignment, user: req.user });
      if (!creditState.allowed) return sendError(res, 403,
        'You have used all your Assessment Credits for this billing cycle.', 'INSUFFICIENT_ASSESSMENT_CREDITS');
    }
    
    if (submission.ocrCoordinateSpaceReviewRequired === true) {
      // Only this explicit, already authorized regeneration request may re-OCR
      // an ambiguous legacy source. Reads/backfills never schedule provider work.
      const jobId = new mongoose.Types.ObjectId().toString();
      const accepted = await Submission.updateOne({ _id: submission._id, ocrJobId: submission.ocrJobId || null,
        ocrCoordinateSpaceReviewRequired: true, ocrStatus: { $nin: ['pending', 'processing'] },
        correctionStatus: { $ne: 'processing' }, assessmentStatus: { $ne: 'processing' } }, { $set: {
          ocrStatus: 'pending', ocrJobId: jobId, correctionStatus: 'pending', semanticStatus: 'pending',
          evaluationStatus: 'stale', assessmentStatus: 'started', analysisAttempt: 0, analysisNextRetryAt: null
        }, $unset: { analysisLeaseOwner: 1, analysisLeaseExpiresAt: 1 } });
      if (!accepted.modifiedCount) return sendError(res, 409, 'Source analysis is already processing.');
      if (correctionShadowStagingHook.enabled()) correctionShadowStagingHook.trackResponse(submission._id, jobId, res);
      scheduleSubmissionAnalysis(submission._id, jobId);
      return res.status(202).json({ success: true, data: { ocrStatus: 'pending', correctionStatus: 'pending',
        sourceReocrRequested: true, processingActive: true, automaticPollingAllowed: true, terminal: false } });
    }
    if (submission.correctionStatus === 'processing') return res.status(409).json({ success: false, message: 'Correction generation is already processing', data: {
      correctionStatus: 'processing', processingActive: true, automaticPollingAllowed: true, manualRetryAllowed: false, terminal: false
    }});
    const assignment = await Assignment.findById(submission.assignment).lean();
    if (!await require('../services/reevaluation.service').startFullReanalysis(submission, assignment)) return res.status(409).json({ success: false, message: 'Correction generation is already processing', data: {
      correctionStatus: 'processing', processingActive: true, automaticPollingAllowed: true, manualRetryAllowed: false, terminal: false
    }});
    return res.status(202).json({ success: true, data: { correctionStatus: 'processing', processingActive: true,
      automaticPollingAllowed: true, manualRetryAllowed: false, terminal: false } });
  } catch (err) { return sendError(res, err?.statusCode || 500, err?.message || 'Failed to regenerate corrections'); }
}

/**
 * Task 20: the visible "Retry analysis" action after the correction stage failed. Teacher (owner), student (owner) and guest (own link). It retries
 * the correction stage only: no credit check and no charge, because the assessment was already completed and charged once, and it never re-scores.
 * Anyone who is not the owner gets 404. Idempotent: a second request while one runs answers 409 CORRECTION_RETRY_IN_PROGRESS.
 */
async function retryCorrectionStage(req, res) {
  try {
    const submissionId = req.params?.submissionId;
    if (!mongoose.Types.ObjectId.isValid(submissionId)) return sendError(res, 404, 'Submission not found');
    const submission = await Submission.findById(submissionId).select('student class submissionMode').lean();
    if (!submission) return sendError(res, 404, 'Submission not found');
    if (submissionAccess.isGuest(req.guestAccessContext)) {
      if (!submissionAccess.ownsSubmission(submission, req.guestAccessContext)) return sendError(res, 404, 'Submission not found');
    } else if (req.user?.role === 'student') {
      if (String(submission.student) !== String(req.user._id)) return sendError(res, 404, 'Submission not found');
    } else if (req.user?.role === 'teacher') {
      try { await uploadService.assertTeacherOwnsClassOrThrow(req.user._id, submission.class); }
      catch { return sendError(res, 404, 'Submission not found'); }
    } else return sendError(res, 404, 'Submission not found');
    const started = await require('../services/correctionStageRetry.service').startManual(Submission, submission._id);
    if (!started.started) return res.status(409).json({ success: false, code: started.code,
      message: started.code === 'CORRECTION_RETRY_IN_PROGRESS' ? 'Corrections are already being retried.'
        : started.code === 'CORRECTION_RETRY_LIMIT_REACHED' ? 'Corrections could not be completed. Please ask your teacher for help.'
          : 'This analysis cannot be retried now.',
      data: { correctionRetryActive: started.code === 'CORRECTION_RETRY_IN_PROGRESS', correctionRetryAllowed: false } });
    return res.status(202).json({ success: true, data: { correctionRetryActive: true, correctionRetryAllowed: false, processingActive: true,
      automaticPollingAllowed: true, manualRetryAllowed: false, terminal: false } });
  } catch (err) { return sendError(res, 500, 'Failed to retry corrections'); }
}

async function retryCanonicalEvaluation(req, res) {
  try {
    const submission = await Submission.findById(req.params.submissionId);
    if (!submission) return sendError(res, 404, 'Submission not found');
    if (req.user.role !== 'teacher') return sendError(res, 403, 'Forbidden');
    await uploadService.assertTeacherOwnsClassOrThrow(req.user._id, submission.class);
    if(!require('../utils/sourceFidelity').eligible(submission))return sendError(res,409,'Source review required before assessment.','OCR_SOURCE_REVIEW_REQUIRED');
    if (await SubmissionFeedback.exists({ submissionId: submission._id, overriddenByTeacher: true })) {
      return sendError(res, 409, 'Teacher-overridden evaluations cannot be re-evaluated');
    }
    if (mongoose.Types.ObjectId.isValid(req.user._id)) {
      const creditState = await AssessmentCreditRouter.canRunAssessment({ teacherUserId: req.user._id,
        submissionId: submission._id, assignmentId: submission.assignment, user: req.user });
      if (!creditState.allowed) return sendError(res, 403,
        'You have used all your Assessment Credits for this billing cycle.', 'INSUFFICIENT_ASSESSMENT_CREDITS');
    }
    if (submission.evaluationStatus === 'processing') return res.status(409).json({
      success: false, message: 'Evaluation is already processing',
      data: { evaluationStatus: 'processing', processingActive: true, automaticPollingAllowed: true }
    });
    const canonicalStatistics = Array.isArray(submission.writingCorrections)
      ? correctionCanonical.computeCanonicalCorrectionStatistics(submission.writingCorrections) : null;
    const persistedStatistics = submission.correctionStatistics?.toObject?.() || submission.correctionStatistics;
    const correctionsCurrent = submission.correctionVersion === correctionCanonical.VERSION
      && submission.correctionTranscriptLayoutVersion === CANONICAL_TRANSCRIPT_LAYOUT_VERSION;
    const statisticKeys = ['content', 'organization', 'grammar', 'vocabulary', 'mechanics', 'total'];
    const statisticsCurrent = canonicalStatistics && persistedStatistics && statisticKeys.every((key) =>
      Number.isFinite(Number(persistedStatistics[key]))
      && Number(persistedStatistics[key]) === Number(canonicalStatistics[key]));
    if (submission.correctionStatus !== 'completed' || submission.semanticStatus !== 'completed'
      || !submission.correctionSourceHash || !Array.isArray(submission.writingCorrections)
      || !correctionsCurrent || !statisticsCurrent) {
      return sendError(res, 409, 'Canonical corrections are not ready for evaluation-only retry');
    }
    // Re-score the existing corrections, unless they were reviewed under other AI grading settings, title or instructions: then the page asks
    // the teacher to confirm a full re-analysis (regenerate), whose error marks may change.
    const reevaluation = require('../services/reevaluation.service');
    const assignment = await Assignment.findById(submission.assignment).lean();
    const context = reevaluation.correctionAssignment(assignment);
    const plan = reevaluation.plan({ submission, assignment: context, policy: (await canonicalEvaluation.resolveAssessmentPolicy(submission)).policy });
    if (plan.mode === 'full') return res.status(409).json({ success: false, code: 'FULL_REANALYSIS_REQUIRED', data: { reason: plan.reason },
      message: plan.reason === 'context'
        ? 'The title or instructions changed after this essay was marked, so its corrections must be made again. A full re-analysis uses 1 Assessment Credit, and its error marks may change.'
        : 'The AI grading settings changed after this essay was marked, so its corrections must be made again. A full re-analysis uses 1 Assessment Credit, and its error marks may change.' });
    const previousStatus = submission.evaluationStatus;
    const jobId = crypto.randomUUID();
    const accepted = await Submission.updateOne({ _id: submission._id, correctionSourceHash: submission.correctionSourceHash,
      correctionStatus: 'completed', semanticStatus: 'completed', correctionVersion: correctionCanonical.VERSION,
      correctionTranscriptLayoutVersion: CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
      evaluationStatus: { $ne: 'processing' } }, { $set: {
      evaluationStatus: 'processing', evaluationJobId: jobId, evaluationError: null, evaluationErrorCode: null
    } });
    if (!accepted.modifiedCount) return res.status(409).json({ success: false, message: 'Evaluation is already processing' });
    submission.evaluationStatus = 'processing';
    submission.evaluationJobId = jobId;
    setImmediate(() => canonicalEvaluation.generate({ submission, prelockedJobId: jobId, assignment: context, allowRescoreOnOutdatedReview: true })
      .then(async (result) => {
        logger.info({ message: 'Authorized evaluation-only retry finished',
          submissionId: String(submission._id), status: result?.status || 'superseded',
          provider: result?.provider || null, model: result?.model || null, errorCode: result?.errorCode || null });
        await reevaluation.settle({ submissionId: submission._id, jobId, previousStatus, result, source: 'essay_page' });
      })
      .catch(async (error) => {
        logger.error({ message: 'Authorized evaluation-only retry crashed',
          submissionId: String(submission._id), errorCode: error?.code || 'EVALUATION_RETRY_FAILED' });
        await reevaluation.settle({ submissionId: submission._id, jobId, previousStatus, error, source: 'essay_page' });
      }));
    return res.status(202).json({ success: true, data: {
      evaluationStatus: 'processing', processingActive: true, automaticPollingAllowed: true,
      manualRetryAllowed: false, terminal: false, mode: 'score'
    } });
  } catch (err) {
    return sendError(res, err?.statusCode || 500, err?.message || 'Failed to retry evaluation');
  }
}

async function getDraftComparison(req, res) {
  try {
    const againstDraft = draftComparison.parseAgainstDraft(req.query?.againstDraft);
    return sendSuccess(res, await draftComparison.comparisonForSubmission(req.params.submissionId, req.user, { againstDraft }));
  } catch (error) {
    // The draft selector's codes (INVALID_DRAFT_NUMBER, DRAFT_NOT_FOUND) only; other errors answer as before (no code).
    const code = ['INVALID_DRAFT_NUMBER', 'DRAFT_NOT_FOUND'].includes(error?.code) ? error.code : undefined;
    return sendError(res, error?.statusCode || 500, error?.message || 'Failed to compare drafts', code);
  }
}

module.exports = {
  upsertSubmission,
  persistUploadedFiles,
  fileContentIdentity,
  enforceResubmissionPermission,
  submitByAssignmentId,
  submitByQrToken,
  getSubmissionsByAssignment,
  getMySubmissions,
  getMySubmissionByAssignmentId,
  removeSubmission,
  getOcrCorrections,
  regenerateCanonicalCorrections,
  retryCorrectionStage,
  retryCanonicalEvaluation,
  getDraftComparison,
  uploadHandwrittenForOcr,
  normalizePublicUploadsUrlForDev,
  hasValidOcrPages,
  hasValidLegacyOcrWords,
  hasUsableOcrData
};
