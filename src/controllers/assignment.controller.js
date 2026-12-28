const mongoose = require('mongoose');
const guestFeature = require('../config/guestSubmission');
const { v4: uuidv4 } = require('uuid');

const Assignment = require('../models/assignment.model');
const Class = require('../models/class.model');
const Membership = require('../models/membership.model');
const Submission = require('../models/Submission');
const FlashcardSubmission = require('../models/FlashcardSubmission');
const FlashcardSet = require('../models/FlashcardSet');
const FlashcardAnswerCheck = require('../models/FlashcardAnswerCheck');
const StudentFlashcardProgress = require('../models/StudentFlashcardProgress');
const WorksheetSubmission = require('../models/WorksheetSubmission');
const Worksheet = require('../models/Worksheet');
const SubmissionFeedback = require('../models/SubmissionFeedback');
const staleAssignmentEvaluation = require('../services/staleAssignmentEvaluation.service');
const { currentEvaluationSettings } = require('../services/evaluationSettingsContext.service');
const { assignmentCapabilities, supportsHideSuggestions } = require('../config/assignmentCapabilities');
const speakingAssignment = require('../services/audio/speakingAssignment');
const aiGradingSettings = require('../services/assignmentAiGrading.service');

const {
  RubricExcelTemplateError,
  parseRubricDesignerFromExcelTemplate
} = require('../services/rubricExcelTemplateParser.service');
const {
  RubricDocxTemplateError,
  parseRubricDesignerFromDocxTemplate
} = require('../services/docxRubricTemplateParser.service');


const { incrementUsage } = require('../middlewares/usage.middleware');
const logger = require('../utils/logger');
const { createNotification } = require('../services/notification.service');
const { assignmentForStudent } = require('../services/studentTeacherIdentity.service');
const { normalizeRubricDesignerPayload } = require('../utils/rubricNormalizer');
const { repairAiRubric } = require('../utils/aiRubricRepair');
const { completeRubric } = require('../services/rubricCompletion.service');
const { currentRosterAssignmentCounts } = require('../services/currentRosterProgress.service');
const { ensureStableCriterionIds } = require('../services/assignmentRubric.service');

function sendSuccess(res, data) {
  return res.json({
    success: true,
    data
  });
}

function sendError(res, statusCode, message) {
  return res.status(statusCode).json({
    success: false,
    message
  });
}

// Speaking settings refusals carry their code (services/audio/speakingAssignment.js).
function sendSpeakingSettingsError(res, error) {
  return res.status(error.statusCode || 400).json({ success: false, message: error.message, code: error.code });
}

// AI grading settings (services/assignmentAiGrading.service.js): refusals carry their code (AI_GRADING_INVALID, AI_GRADING_PRO_REQUIRED, ...).
function sendAiGradingError(res, error) {
  return res.status(error.status).json({ success: false, message: error.message, code: error.code });
}

/** The settings to store when a request sends `value` for this assignment. `current`: what it uses now. Throws status-coded errors. */
async function aiGradingToSave(user, assignmentLike, value, current) {
  if (!aiGradingSettings.appliesTo(assignmentLike)) {
    throw Object.assign(new Error('AI grading settings apply only to writing and speaking assignments'), { status: 400, code: 'AI_GRADING_NOT_APPLICABLE' });
  }
  const next = aiGradingSettings.parse(value);
  await aiGradingSettings.assertMaySave(user, { current, next });
  return aiGradingSettings.toStored(next);
}

/** A teacher's view of an assignment: Writing and Speaking always show the settings they grade with (also before the migration). */
function withAiGrading(assignment, teacherAiConfig) {
  const plain = typeof assignment?.toObject === 'function' ? assignment.toObject() : assignment;
  if (!plain || !aiGradingSettings.appliesTo(plain)) return plain;
  return { ...plain, aiGrading: aiGradingSettings.toStored(aiGradingSettings.settingsFor(plain, teacherAiConfig)) };
}

function safeString(v) {
  return typeof v === 'string' ? v : (v == null ? '' : String(v));
}

function safeCellString(v) {
  if (typeof v === 'string') return v;
  if (v == null) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object') {
    const obj = v;
    const preferred = [obj.description, obj.text, obj.content, obj.value, obj.label];
    for (const x of preferred) {
      const s = typeof x === 'string' ? x : (x == null ? '' : String(x));
      if (s.trim().length) return s;
    }
    try {
      return JSON.stringify(obj).slice(0, 2000);
    } catch {
      return '';
    }
  }
  return '';
}

async function filterAssignmentsWithAvailableResources(assignments) {
  if (!Array.isArray(assignments) || assignments.length === 0) {
    return [];
  }

  const flashcardAssignments = assignments.filter((assignment) => assignment && assignment.resourceType === 'flashcard');
  const worksheetAssignments = assignments.filter((assignment) => assignment && assignment.resourceType === 'worksheet');
  
  if (flashcardAssignments.length === 0 && worksheetAssignments.length === 0) {
    return assignments;
  }

  const staleAssignmentIds = [];
  const filteredAssignments = [];

  // Filter flashcard assignments
  if (flashcardAssignments.length > 0) {
    const flashcardResourceIds = Array.from(new Set(
      flashcardAssignments
        .map((assignment) => safeString(assignment.resourceId).trim())
        .filter((resourceId) => resourceId.length > 0 && mongoose.Types.ObjectId.isValid(resourceId))
    ));

    const existingSetIds = new Set();
    if (flashcardResourceIds.length > 0) {
      const sets = await FlashcardSet.find({ _id: { $in: flashcardResourceIds } }).select('_id').lean();
      for (const set of sets || []) {
        existingSetIds.add(String(set._id));
      }
    }

    for (const assignment of flashcardAssignments) {
      const resourceId = safeString(assignment.resourceId).trim();
      const hasValidResource = resourceId.length > 0
        && mongoose.Types.ObjectId.isValid(resourceId)
        && existingSetIds.has(resourceId);

      if (!hasValidResource) {
        if (assignment._id) {
          staleAssignmentIds.push(assignment._id);
        }
        continue;
      }

      filteredAssignments.push(assignment);
    }
  }

  // Filter worksheet assignments
  if (worksheetAssignments.length > 0) {
    const worksheetResourceIds = Array.from(new Set(
      worksheetAssignments
        .map((assignment) => safeString(assignment.resourceId).trim())
        .filter((resourceId) => resourceId.length > 0 && mongoose.Types.ObjectId.isValid(resourceId))
    ));

    const existingWorksheetIds = new Set();
    if (worksheetResourceIds.length > 0) {
      const worksheets = await Worksheet.find({ _id: { $in: worksheetResourceIds } }).select('_id').lean();
      for (const ws of worksheets || []) {
        existingWorksheetIds.add(String(ws._id));
      }
    }

    for (const assignment of worksheetAssignments) {
      const resourceId = safeString(assignment.resourceId).trim();
      const hasValidResource = resourceId.length > 0
        && mongoose.Types.ObjectId.isValid(resourceId)
        && existingWorksheetIds.has(resourceId);

      if (!hasValidResource) {
        if (assignment._id) {
          staleAssignmentIds.push(assignment._id);
        }
        continue;
      }

      filteredAssignments.push(assignment);
    }
  }

  // Include non-resource assignments (essay type)
  for (const assignment of assignments) {
    if (!assignment || assignment.resourceType !== 'flashcard' && assignment.resourceType !== 'worksheet') {
      filteredAssignments.push(assignment);
    }
  }

  if (staleAssignmentIds.length > 0) {
    await Assignment.updateMany(
      { _id: { $in: staleAssignmentIds }, isActive: true },
      { $set: { isActive: false } }
    );

    logger.warn({
      message: 'Deactivated stale assignments with missing resources',
      assignmentIds: staleAssignmentIds.map((id) => String(id))
    });
  }

  return filteredAssignments;
}

function stripMarkdownCodeFences(text) {
  const s = safeString(text).trim();
  if (!s) return '';

  const match = s.match(/^```[a-zA-Z0-9_-]*\s*([\s\S]*?)\s*```\s*$/);
  if (match) return safeString(match[1]).trim();

  return s;
}

function safeJsonParse(value) {
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function extractFirstJsonObject(text) {
  const s = safeString(text);
  if (!s) return null;

  const direct = safeJsonParse(s);
  if (direct && typeof direct === 'object') return direct;

  for (let start = s.indexOf('{'); start >= 0; start = s.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < s.length; i++) {
      const ch = s[i];

      if (inString) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        continue;
      }

      if (ch === '{') depth++;
      if (ch === '}') depth--;

      if (depth === 0) {
        const candidate = s.slice(start, i + 1);
        const parsed = safeJsonParse(candidate);
        if (parsed && typeof parsed === 'object') return parsed;
        break;
      }
      if (depth < 0) break;
    }
  }

  return null;
}

function sanitizeRubricDesignerCriteria(rubricDesigner) {
  const d = rubricDesigner && typeof rubricDesigner === 'object' ? rubricDesigner : null;
  if (!d) return d;

  const unwanted = new Set([
    'overall_rubric_score',
    'content_relevance',
    'structure_organization',
    'structure_&_organization',
    'grammar_mechanics',
    'grammar_&_mechanics'
  ]);

  const criteria = Array.isArray(d.criteria) ? d.criteria : [];
  const filtered = criteria.filter((c) => {
    const title = safeString(c && c.title).trim().toLowerCase();
    const key = title.replace(/\s+/g, '_');
    return !unwanted.has(key);
  });

  return { ...d, criteria: filtered };
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function toValidDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date;
}

function normalizeOptionalString(value) {
  if (value === null) {
    return undefined;
  }

  if (typeof value === 'undefined') {
    return undefined;
  }

  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length ? trimmed : undefined;
}

function normalizeRubric(value) {
  if (value === null) {
    return undefined;
  }

  if (typeof value === 'undefined') {
    return undefined;
  }

  if (typeof value === 'string') {
    const parsed = safeJsonParse(value);
    if (!parsed || require('../services/assignmentRubric.service').validateAssignmentRubricInput(parsed, Array.isArray(parsed.levels)).length) return null;
    return value;
  }

  try {
    if (require('../services/assignmentRubric.service').validateAssignmentRubricInput(value, Array.isArray(value?.levels)).length) return null;
    return JSON.stringify(value);
  } catch (err) {
    return null;
  }
}

function normalizeRubrics(value, { existingRubric = null } = {}) {
  if (value != null && require('../services/assignmentRubric.service').validateAssignmentRubricInput(value).length) return null;
  if (value === null) {
    return undefined;
  }

  if (typeof value === 'undefined') {
    return undefined;
  }

  const obj = value && typeof value === 'object' ? value : null;
  if (!obj) {
    return null;
  }

  const rawCriteria = Array.isArray(obj.criteria) ? obj.criteria : null;
  if (!rawCriteria) {
    return null;
  }

  const criteria = rawCriteria
    .map((c) => {
      const row = c && typeof c === 'object' ? c : {};
      const id = typeof row.id === 'string' ? row.id.trim() : '';
      const name = typeof row.name === 'string' ? row.name.trim() : '';
      const rawLevels = Array.isArray(row.levels) ? row.levels : [];
      const levels = rawLevels
        .map((l) => {
          const lvl = l && typeof l === 'object' ? l : {};
          const score = Number(lvl.score);
          return {
            title: typeof lvl.title === 'string' ? lvl.title.trim() : '',
            score: Number.isFinite(score) ? score : 1,
            description: typeof lvl.description === 'string' ? lvl.description.trim() : ''
          };
        })
        .slice(0, 10);

      return { ...(id ? { id } : {}), name, levels };
    })
    .filter((c) => c && typeof c.name === 'string')
    .slice(0, 100);

  const totalPoints = Number(obj.totalPoints);
  for (let i = 0; i < criteria.length; i += 1) {
    const weight = Number(rawCriteria[i] && rawCriteria[i].weight);
    if (Number.isFinite(weight)) criteria[i].weight = weight;
  }
  return ensureStableCriterionIds({ ...(Number.isFinite(totalPoints) ? { totalPoints } : {}), criteria }, { existingRubric });
}

function rubricsToRubricDesigner({ rubrics, assignmentTitle }) {
  const obj = rubrics && typeof rubrics === 'object' ? rubrics : null;
  const criteriaRaw = Array.isArray(obj && obj.criteria) ? obj.criteria : [];
  if (!criteriaRaw.length) return null;

  const first = criteriaRaw[0] && typeof criteriaRaw[0] === 'object' ? criteriaRaw[0] : null;
  const levelsRaw = Array.isArray(first && first.levels) ? first.levels : [];
  if (!levelsRaw.length) return null;

  const levels = levelsRaw.map((l) => ({
    title: safeString(l && l.title).trim(),
    maxPoints: Number(l && l.score) || 0
  }));

  const criteria = criteriaRaw.map((c) => {
    const rowLevels = Array.isArray(c && c.levels) ? c.levels : [];
    return {
      ...(c?.id ? { id: String(c.id) } : {}),
      title: safeString(c && c.name).trim(),
      ...(Number.isFinite(Number(c && c.weight)) ? { weight: Number(c.weight) } : {}),
      cells: levels.map((_, i) => safeString(rowLevels[i] && rowLevels[i].description).trim())
    };
  });

  const at = safeString(assignmentTitle).trim();
  return {
    title: at ? `Rubric: ${at}` : 'Rubric',
    ...(Number.isFinite(Number(obj.totalPoints)) ? { totalPoints: Number(obj.totalPoints) } : {}),
    levels,
    criteria
  };
}

async function propagateAssignmentRubricToSubmissionFeedback({ assignmentId, rubricDesigner, updateRubricDesigner = true }) {
  if (!mongoose.Types.ObjectId.isValid(assignmentId)) return;
  const d = rubricDesigner && typeof rubricDesigner === 'object' ? rubricDesigner : null;

  const assignment = await Assignment.findById(assignmentId).lean();
  if (!assignment) return;
  const settings = await currentEvaluationSettings(assignment);
  const submissions = await Submission.find({ assignment: assignmentId })
    .select('_id evaluationStatus evaluationRubricSourceHash');
  const ids = (submissions || []).map((s) => s && s._id).filter(Boolean);
  if (!ids.length) return;
  const feedback = await SubmissionFeedback.find({ submissionId: { $in: ids } })
    .select('submissionId overriddenByTeacher evaluationSourceHash evaluationRubricSourceHash').lean();
  const feedbackById = new Map((feedback || []).map((item) => [String(item.submissionId), item]));
  const invalidatedIds = submissions.filter((submission) => {
    const savedFeedback = feedbackById.get(String(submission._id));
    if (savedFeedback?.overriddenByTeacher) return false;
    if (!['completed', 'partial', 'stale'].includes(String(submission.evaluationStatus))) return false;
    const storedHash = submission.evaluationRubricSourceHash
      || savedFeedback?.evaluationRubricSourceHash || null;
    const hasPriorEvaluation = Boolean(storedHash || savedFeedback?.evaluationSourceHash);
    if (!hasPriorEvaluation) return false;
    return settings.hasValidCustomRubric
      ? storedHash !== settings.rubricHash
      : Boolean(storedHash && storedHash !== settings.rubricHash);
  }).map((submission) => submission._id);

  if (updateRubricDesigner) {
    const designerUpdate = d ? { $set: { rubricDesigner: d } } : { $unset: { rubricDesigner: 1 } };
    await SubmissionFeedback.updateMany({
      submissionId: { $in: ids }, overriddenByTeacher: { $ne: true }
    }, designerUpdate);
  }
  if (!invalidatedIds.length) return;
  await SubmissionFeedback.updateMany({
    submissionId: { $in: invalidatedIds }, overriddenByTeacher: { $ne: true }
  }, [{ $set: {
    previousEvaluation: { $cond: [{ $eq: ['$evaluationStatus', 'stale'] }, '$previousEvaluation', {
      overallScore: '$overallScore', grade: '$grade', rubricScores: '$rubricScores',
      customRubricScores: '$customRubricScores', detailedFeedback: '$detailedFeedback',
      evaluationSourceHash: '$evaluationSourceHash', evaluationRubricSourceHash: '$evaluationRubricSourceHash'
    }] },
    evaluationStatus: 'stale', evaluationStaleReason: 'rubric'
  } }], { updatePipeline: true });
  await Submission.updateMany({ _id: { $in: invalidatedIds } }, {
    $set: { evaluationStatus: 'stale' }
  });
}

function cloneAssignmentRubrics(value) {
  if (!value) return undefined;
  const raw = typeof value.toObject === 'function' ? value.toObject() : value;
  const criteria = Array.isArray(raw.criteria) ? raw.criteria.map((criterion) => ({
    ...(criterion?.id ? { id: String(criterion.id) } : {}),
    name: criterion && criterion.name,
    ...(Number.isFinite(Number(criterion && criterion.weight)) ? { weight: Number(criterion.weight) } : {}),
    levels: Array.isArray(criterion && criterion.levels) ? criterion.levels.map((level) => ({
      title: level && level.title,
      score: level && level.score,
      description: level && level.description
    })) : []
  })) : [];
  return {
    ...(Number.isFinite(Number(raw.totalPoints)) ? { totalPoints: Number(raw.totalPoints) } : {}),
    criteria
  };
}

function normalizeMimeForRubricUpload(file) {
  const name = safeString(file && file.originalname).toLowerCase();
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
  const mimetype = safeString(file && file.mimetype).toLowerCase();

  if (ext === '.json') return 'application/json';
  if (ext === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (ext === '.xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (ext === '.pdf') return 'application/pdf';
  return mimetype;
}

function isAllowedRubricUploadMime(mime) {
  const m = safeString(mime).toLowerCase();
  return [
    'application/json',
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ].includes(m);
}

async function uploadRubricFileForAssignment(req, res) {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const assignment = await Assignment.findOne({
      _id: id,
      teacher: teacherId,
      isActive: true
    });
    if (!assignment) {
      return sendError(res, 404, 'Assignment not found');
    }

    const file = req && req.file;
    if (!file || !file.buffer) {
      return sendError(res, 400, 'file is required');
    }

    const normalizedMime = normalizeMimeForRubricUpload(file);
    if (!isAllowedRubricUploadMime(normalizedMime)) {
      return sendError(res, 400, 'Invalid file type. Only PDF, DOCX, XLSX, and JSON are allowed.');
    }

    let rubricDesigner;
    const rubricTitle = `Rubric: ${safeString(assignment && assignment.title).trim() || 'Assignment'}`;

    if (normalizedMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      try {
        rubricDesigner = await parseRubricDesignerFromDocxTemplate({ buffer: file.buffer, title: rubricTitle });
      } catch (err) {
        if (err instanceof RubricDocxTemplateError) {
          return sendError(res, err.statusCode || 422, err.message || 'Invalid rubric DOCX template');
        }
        return sendError(res, 422, 'Invalid rubric DOCX template');
      }
    } else if (normalizedMime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
      try {
        rubricDesigner = parseRubricDesignerFromExcelTemplate({ buffer: file.buffer, title: rubricTitle });
      } catch (err) {
        if (err instanceof RubricExcelTemplateError) {
          return sendError(res, err.statusCode || 422, err.message || 'Invalid rubric Excel template');
        }
        return sendError(res, 422, 'Invalid rubric Excel template');
      }
    } else if (normalizedMime === 'application/json') {
      const raw = Buffer.isBuffer(file.buffer) ? file.buffer.toString('utf8') : '';
      const parsed = safeJsonParse(raw);
      const obj = parsed && typeof parsed === 'object' ? parsed : null;
      const levels = Array.isArray(obj && obj.levels) ? obj.levels : null;
      const criteria = Array.isArray(obj && obj.criteria) ? obj.criteria : null;
      if (!levels || !criteria) {
        return sendError(res, 422, 'Invalid rubric JSON file');
      }
      rubricDesigner = { ...obj, title: safeString(obj.title).trim() || rubricTitle };
    } else {
      return sendError(res, 501, 'PDF rubric import is not supported yet. Please upload DOCX, XLSX, or JSON.');
    }

    const converted = rubricDesignerToRubrics(rubricDesigner);
    if (!converted) {
      return sendError(res, 422, 'Invalid rubric format extracted from file');
    }

    const normalizedRubrics = normalizeRubrics(converted, { existingRubric: assignment.rubrics });
    if (normalizedRubrics === null) {
      return sendError(res, 422, 'Invalid rubric format extracted from file');
    }

    assignment.rubrics = normalizedRubrics;
    const saved = await assignment.save();

    try {
      const designer = rubricsToRubricDesigner({ rubrics: saved.rubrics, assignmentTitle: saved.title });
      await propagateAssignmentRubricToSubmissionFeedback({ assignmentId: saved._id, rubricDesigner: designer });
    } catch (error) {
      logger.error({ event: 'assignment.rubric.propagation_failed', assignmentId: String(saved._id), error: error?.message });
      return sendError(res, 503, 'Rubric saved, but evaluation invalidation failed. Please save the rubric again.');
    }

    await Class.updateOne(
      { _id: assignment.class, teacher: teacherId, isActive: true },
      { $set: { updatedAt: new Date() } }
    );

    const populated = await Assignment.findById(saved._id)
      .populate('class')
      .populate('teacher', '_id email displayName photoURL role');

    return sendSuccess(res, populated);
  } catch (err) {
    return sendError(res, 500, 'Failed to attach rubric file');
  }
}

function rubricDesignerToRubrics(value) {
  if (require('../services/assignmentRubric.service').validateAssignmentRubricInput(value, true).length) return null;
  const d = value && typeof value === 'object' ? value : null;
  if (!d) return null;

  const rawLevels = Array.isArray(d.levels)
    ? d.levels
    : (d.levels && typeof d.levels === 'object' ? Object.values(d.levels) : null);

  const rawCriteria = Array.isArray(d.criteria)
    ? d.criteria
    : (d.criteria && typeof d.criteria === 'object' ? Object.values(d.criteria) : null);

  if (!Array.isArray(rawCriteria)) return null;

  let levelsSource = rawLevels;
  if (!Array.isArray(levelsSource)) {
    const firstRow = rawCriteria[0] && typeof rawCriteria[0] === 'object' ? rawCriteria[0] : null;
    const rawCells = firstRow && (Array.isArray(firstRow.cells)
      ? firstRow.cells
      : (firstRow.cells && typeof firstRow.cells === 'object' ? Object.values(firstRow.cells) : null));

    const count = Array.isArray(rawCells) && rawCells.length
      ? Math.min(6, Math.max(1, rawCells.length))
      : 4;

    levelsSource = Array.from({ length: count }).map(() => ({ title: '', maxPoints: 0 }));
  }

  const levels = (levelsSource || [])
    .map((l) => {
      const lvl = l && typeof l === 'object' ? l : {};
      const score = Number(lvl.maxPoints);
      return {
        title: safeString(lvl.title).trim(),
        score: Number.isFinite(score) ? score : 1
      };
    })
    .slice(0, 10);

  const criteria = rawCriteria
    .map((c) => {
      const row = c && typeof c === 'object' ? c : {};
      const name = safeString(row.title).trim();
      const rawCells = Array.isArray(row.cells)
        ? row.cells
        : (row.cells && typeof row.cells === 'object' ? Object.values(row.cells) : []);
      const cells = Array.isArray(rawCells) ? rawCells.map((x) => safeString(x)) : [];

      // Ensure cell count matches level count (pad with empty strings or truncate).
      const normalizedCells = cells.slice(0, levels.length);
      while (normalizedCells.length < levels.length) normalizedCells.push('');
      const mappedLevels = levels.map((lvl, i) => ({
        title: lvl.title,
        score: lvl.score,
        description: safeString(normalizedCells[i]).trim()
      }));
      return { ...(row.id ? { id: String(row.id) } : {}), name,
        ...(Number.isFinite(Number(row.weight)) ? { weight: Number(row.weight) } : {}), levels: mappedLevels };
    })
    .filter((c) => c && typeof c.name === 'string')
    .slice(0, 100);

  return { ...(Number.isFinite(Number(d.totalPoints)) ? { totalPoints: Number(d.totalPoints) } : {}), criteria };
}

async function createAssignment(req, res) {
  try {
    const {
      title, writingType, instructions, rubric, rubrics, deadline,
      classId, allowLateResubmission, allowGuestSubmission, showMarksToStudent, hideSuggestionsFromStudents, allowResubmission, requireAdaptiveBeforeResubmission,
      /** PART 1 — resource fields for flashcard / worksheet assignments */
      resourceType, resourceId
    } = req.body || {};

    if (!isNonEmptyString(title)) {
      return sendError(res, 400, 'title is required');
    }

    const resolvedResourceType = resourceType || 'essay';
    if (!speakingAssignment.creatableTypes().includes(resolvedResourceType)) {
      return sendError(res, 400, 'resourceType must be essay, flashcard, or worksheet');
    }

    const resolvedWritingType = writingType || (resolvedResourceType !== 'essay' ? resolvedResourceType : null);
    if (!isNonEmptyString(resolvedWritingType)) {
      return sendError(res, 400, 'writingType is required for essay assignments');
    }

    if (!['essay', 'speaking'].includes(resolvedResourceType) && !isNonEmptyString(resourceId)) {
      return sendError(res, 400, 'resourceId is required for flashcard/worksheet assignments');
    }

    if (!mongoose.Types.ObjectId.isValid(classId)) {
      return sendError(res, 400, 'Invalid class id');
    }

    const parsedDeadline = toValidDate(deadline);
    if (!parsedDeadline) {
      return sendError(res, 400, 'deadline is required');
    }

    if (parsedDeadline.getTime() <= Date.now()) {
      return sendError(res, 400, 'deadline must be in the future');
    }

    if (typeof allowLateResubmission !== 'undefined' && typeof allowLateResubmission !== 'boolean') {
      return sendError(res, 400, 'allowLateResubmission must be a boolean');
    }
    if (typeof allowGuestSubmission !== 'undefined' && typeof allowGuestSubmission !== 'boolean') {
      return sendError(res, 400, 'allowGuestSubmission must be a boolean');
    }
    if (allowGuestSubmission === true && !guestFeature.guestSubmissionEnabled()) return sendError(res, 403, guestFeature.message);
    if (typeof showMarksToStudent !== 'undefined' && typeof showMarksToStudent !== 'boolean') {
      return sendError(res, 400, 'showMarksToStudent must be a boolean');
    }
    if (typeof hideSuggestionsFromStudents !== 'undefined' && typeof hideSuggestionsFromStudents !== 'boolean') {
      return sendError(res, 400, 'hideSuggestionsFromStudents must be a boolean');
    }
    if (typeof allowResubmission !== 'undefined' && typeof allowResubmission !== 'boolean') {
      return sendError(res, 400, 'allowResubmission must be a boolean');
    }
    let createMaxDrafts;
    try { createMaxDrafts = require('../services/draftLimit.service').parseFromBody(req.body); } catch (error) { return sendError(res, 400, error.message, error.code); }
    if (typeof requireAdaptiveBeforeResubmission !== 'undefined' && typeof requireAdaptiveBeforeResubmission !== 'boolean') {
      return sendError(res, 400, 'requireAdaptiveBeforeResubmission must be a boolean');
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const classDoc = await Class.findOne({
      _id: classId,
      teacher: teacherId,
      isActive: true,
      $or: [{ status: 'active' }, { status: { $exists: false } }]
    });

    if (!classDoc) {
      return sendError(res, 404, 'Class not found');
    }

    const normalizedInstructions = normalizeOptionalString(instructions);
    if (normalizedInstructions === null) {
      return sendError(res, 400, 'instructions must be a string');
    }

    // Speaking: its own settings; the essay rubric fields are neither checked nor stored, nor are resubmission and late resubmission.
    const speaking = resolvedResourceType === 'speaking';
    const normalizedRubric = speaking ? undefined : normalizeRubric(rubric);
    if (normalizedRubric === null) {
      return sendError(res, 400, 'rubric must be valid text or JSON');
    }

    const normalizedRubrics = speaking ? undefined : normalizeRubrics(rubrics);
    if (normalizedRubrics === null) {
      return sendError(res, 400, 'rubrics must be valid JSON');
    }

    // AI grading settings: every new Writing or Speaking assignment stores its own (the defaults when none are sent).
    let aiGradingStored;
    const gradedByAi = aiGradingSettings.appliesTo({ resourceType: resolvedResourceType });
    if (typeof req.body?.aiGrading !== 'undefined' && req.body.aiGrading !== null) {
      try { aiGradingStored = await aiGradingToSave(req.user, { resourceType: resolvedResourceType }, req.body.aiGrading, aiGradingSettings.DEFAULT_AI_GRADING); }
      catch (error) { if (error.status) return sendAiGradingError(res, error); throw error; }
    } else if (gradedByAi) {
      aiGradingStored = aiGradingSettings.toStored(aiGradingSettings.DEFAULT_AI_GRADING);
    }

    let speakingSettings;
    if (speaking) {
      try { speakingSettings = await speakingAssignment.parseSpeakingSettings(req.body?.speaking, { teacherId }); }
      catch (error) { if (error.code) return sendSpeakingSettingsError(res, error); throw error; }
      // No rubric chosen: the teacher's own editable copy of the default speaking rubric (created once).
      if (!speakingSettings.rubricRef) speakingSettings.rubricRef = await require('../services/audio/speakingRubric').ensureDefaultSpeakingRubric(teacherId);
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const qrToken = uuidv4();

      try {
        const created = await Assignment.create({
          title: title.trim(),
          writingType: resolvedWritingType.trim(),
          resourceType: resolvedResourceType,
          resourceId: speaking ? null : resourceId || null,
          instructions: normalizedInstructions,
          rubric: speaking ? undefined : normalizedRubric,
          rubrics: speaking ? undefined : normalizedRubrics,
          ...(speaking ? { speaking: speakingSettings } : {}),
          ...(aiGradingStored ? { aiGrading: aiGradingStored } : {}),
          deadline: parsedDeadline,
          class: classDoc._id,
          teacher: teacherId,
          qrToken,
          // Guests: essays, and speaking (stage 10: guest recordings, routes/speakingGuest.routes.js).
          allowGuestSubmission: ['essay', 'speaking'].includes(resolvedResourceType) && allowGuestSubmission === true,
          allowLateResubmission: !speaking && typeof allowLateResubmission === 'boolean' ? allowLateResubmission : undefined,
          showMarksToStudent: typeof showMarksToStudent === 'boolean' ? showMarksToStudent : undefined,
          hideSuggestionsFromStudents: ['essay', 'speaking'].includes(resolvedResourceType) && hideSuggestionsFromStudents === true ? true : undefined,
          allowResubmission: resolvedResourceType === 'essay' && allowResubmission === true,
          requireAdaptiveBeforeResubmission: resolvedResourceType === 'essay' && allowResubmission === true && requireAdaptiveBeforeResubmission === true,
          ...(typeof createMaxDrafts === 'number' && resolvedResourceType === 'essay' && allowResubmission === true ? { maxDrafts: createMaxDrafts } : {})
        });

        await incrementUsage(teacherId, { assignments: 1 });

        await require('../services/professionalMilestone.service')
          .evaluateProfessionalMilestonesSafely(teacherId, ['ASSIGNMENTS_CREATED']);

        const populated = await Assignment.findById(created._id)
          .populate('class')
          .populate('teacher', '_id email displayName photoURL role');

        classDoc.updatedAt = new Date();
        await classDoc.save();

        // Notify active students in this class (fire-and-forget)
        setImmediate(async () => {
          try {
            const memberships = await Membership.find({
              class: classDoc._id,
              status: 'active'
            }).select('student');

            const studentIds = (memberships || [])
              .map((m) => m && m.student)
              .filter(Boolean);

            const teacherDisplay =
              (req.user && (req.user.displayName || req.user.email))
                ? String(req.user.displayName || req.user.email)
                : 'Teacher';

            const className = classDoc && classDoc.name ? String(classDoc.name) : 'Class';
            const typeLabel = created.resourceType === 'flashcard' ? 'flashcard set'
              : created.resourceType === 'worksheet' ? 'worksheet' : 'assignment';

            await Promise.all(
              studentIds.map((studentId) =>
                createNotification({
                  recipientId: studentId,
                  actorId: teacherId,
                  type: 'assignment_uploaded',
                  title: `New ${typeLabel} assigned`,
                  description: `${teacherDisplay} assigned a new ${typeLabel} in ${className}: ${created.title}`,
                  data: {
                    classId: String(classDoc._id),
                    assignmentId: String(created._id),
                    resourceType: created.resourceType,
                    resourceId: created.resourceId || null,
                    route: {
                      path: '/student/my-classes/detail',
                      params: [String(classDoc._id)]
                    }
                  }
                })
              )
            );
          } catch (err) {
            logger.warn('Failed to create student notifications for assignment');
          }
        });

        return sendSuccess(res, populated);
      } catch (err) {
        if (err && err.code === 11000 && err.keyPattern && err.keyPattern.qrToken) {
          continue;
        }
        throw err;
      }
    }

    return sendError(res, 500, 'Failed to generate unique qr token');
  } catch (err) {
    logger.error('Failed to create assignment');
    logger.error(err);
    return sendError(res, 500, 'Failed to create assignment');
  }
}

async function updateAssignment(req, res) {
  try {
    const { id } = req.params;
    const { title, writingType, instructions, rubric, rubrics, deadline, allowLateResubmission,
      allowGuestSubmission, showMarksToStudent, hideSuggestionsFromStudents, allowResubmission, requireAdaptiveBeforeResubmission } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const assignment = await Assignment.findOne({
      _id: id,
      teacher: teacherId,
      isActive: true
    });

    if (!assignment) {
      return sendError(res, 404, 'Assignment not found');
    }
    const capabilities = assignmentCapabilities(assignment);
    // Speaking: its own settings (validated before anything changes); the essay rubric and late-resubmission fields are ignored.
    const isSpeakingAssignment = speakingAssignment.isSpeaking(assignment);
    if (isSpeakingAssignment && typeof req.body?.speaking !== 'undefined') {
      try {
        assignment.speaking = await speakingAssignment.parseSpeakingSettings(req.body.speaking, { teacherId, current: assignment.speaking });
      } catch (error) { if (error.code) return sendSpeakingSettingsError(res, error); throw error; }
    }
    // AI grading settings: saving the settings it already uses is always allowed; only an actual change needs the Pro plan. The change applies
    // to new grading only (existing results and scores are not touched).
    if (typeof req.body?.aiGrading !== 'undefined') {
      try {
        assignment.aiGrading = await aiGradingToSave(req.user, assignment, req.body.aiGrading,
          aiGradingSettings.settingsFor(assignment, req.user?.aiConfig));
      } catch (error) { if (error.status) return sendAiGradingError(res, error); throw error; }
    }

    if (typeof title !== 'undefined') {
      if (!isNonEmptyString(title)) {
        return sendError(res, 400, 'title must be a non-empty string');
      }
      assignment.title = title.trim();
    }

    if (typeof writingType !== 'undefined') {
      if (!isNonEmptyString(writingType)) {
        return sendError(res, 400, 'writingType must be a non-empty string');
      }
      assignment.writingType = writingType.trim();
    }

    if (typeof instructions !== 'undefined') {
      const normalizedInstructions = normalizeOptionalString(instructions);
      if (normalizedInstructions === null) {
        return sendError(res, 400, 'instructions must be a string');
      }
      assignment.instructions = normalizedInstructions;
    }

    if (typeof rubric !== 'undefined' && !isSpeakingAssignment) {
      const normalizedRubric = normalizeRubric(rubric);
      if (normalizedRubric === null) {
        return sendError(res, 400, 'rubric must be valid text or JSON');
      }
      assignment.rubric = normalizedRubric;
    }

    if (typeof rubrics !== 'undefined' && !isSpeakingAssignment) {
      const normalizedRubrics = normalizeRubrics(rubrics, { existingRubric: assignment.rubrics });
      if (normalizedRubrics === null) {
        return sendError(res, 400, 'rubrics must be valid JSON');
      }
      assignment.rubrics = normalizedRubrics;
    }

    if (typeof deadline !== 'undefined') {
      const parsedDeadline = toValidDate(deadline);
      if (!parsedDeadline) {
        return sendError(res, 400, 'deadline must be a valid date');
      }

      if (parsedDeadline.getTime() <= Date.now()) {
        return sendError(res, 400, 'deadline must be in the future');
      }

      assignment.deadline = parsedDeadline;
    }

    if (typeof allowLateResubmission !== 'undefined' && !isSpeakingAssignment) {
      if (typeof allowLateResubmission !== 'boolean') {
        return sendError(res, 400, 'allowLateResubmission must be a boolean');
      }
      assignment.allowLateResubmission = allowLateResubmission;
    }

    if (typeof allowGuestSubmission !== 'undefined') {
      if (typeof allowGuestSubmission !== 'boolean') return sendError(res, 400, 'allowGuestSubmission must be a boolean');
      if (allowGuestSubmission === true && assignment.allowGuestSubmission !== true && !guestFeature.guestSubmissionEnabled()) return sendError(res, 403, guestFeature.message);
      assignment.allowGuestSubmission = (!assignment.resourceType || ['essay', 'speaking'].includes(assignment.resourceType)) && allowGuestSubmission === true;
    }
    if (typeof showMarksToStudent !== 'undefined') {
      if (typeof showMarksToStudent !== 'boolean') {
        return sendError(res, 400, 'showMarksToStudent must be a boolean');
      }
      assignment.showMarksToStudent = showMarksToStudent;
    }
    if (typeof hideSuggestionsFromStudents !== 'undefined') {
      if (typeof hideSuggestionsFromStudents !== 'boolean') return sendError(res, 400, 'hideSuggestionsFromStudents must be a boolean');
      // Off = removed (absent means off).
      assignment.hideSuggestionsFromStudents = supportsHideSuggestions(assignment) && hideSuggestionsFromStudents === true ? true : undefined;
    }

    if (capabilities.allowResubmission && typeof allowResubmission !== 'undefined') {
      if (typeof allowResubmission !== 'boolean') {
        return sendError(res, 400, 'allowResubmission must be a boolean');
      }
      assignment.allowResubmission = allowResubmission;
    }

    if (capabilities.requireAdaptiveBeforeResubmission && typeof requireAdaptiveBeforeResubmission !== 'undefined') {
      if (typeof requireAdaptiveBeforeResubmission !== 'boolean') {
        return sendError(res, 400, 'requireAdaptiveBeforeResubmission must be a boolean');
      }
      assignment.requireAdaptiveBeforeResubmission = requireAdaptiveBeforeResubmission;
    }
    if (!capabilities.allowResubmission) assignment.allowResubmission = false;
    if (!capabilities.requireAdaptiveBeforeResubmission || assignment.allowResubmission !== true) assignment.requireAdaptiveBeforeResubmission = false;
    // Draft limit (flag on only): set or cleared by the owning teacher here; dropped when another draft is not allowed.
    if (require('../services/draftLimit.service').enabled()) {
      let maxDrafts;
      try { maxDrafts = require('../services/draftLimit.service').parseFromBody(req.body); } catch (error) { return sendError(res, 400, error.message, error.code); }
      if (maxDrafts !== undefined) assignment.maxDrafts = maxDrafts === null ? undefined : maxDrafts;
      if (assignment.allowResubmission !== true) assignment.maxDrafts = undefined;
    }

    const saved = await assignment.save();

    try {
      if (!isSpeakingAssignment && (typeof rubrics !== 'undefined' || typeof rubric !== 'undefined')) {
        const updateRubricDesigner = typeof rubrics !== 'undefined';
        const designer = updateRubricDesigner
          ? rubricsToRubricDesigner({ rubrics: saved.rubrics, assignmentTitle: saved.title })
          : null;
        await propagateAssignmentRubricToSubmissionFeedback({
          assignmentId: saved._id, rubricDesigner: designer, updateRubricDesigner
        });
      }
    } catch (error) {
      logger.error({ event: 'assignment.rubric.propagation_failed', assignmentId: String(saved._id), error: error?.message });
      return sendError(res, 503, 'Rubric saved, but evaluation invalidation failed. Please save the rubric again.');
    }

    await Class.updateOne(
      { _id: assignment.class, teacher: teacherId, isActive: true },
      { $set: { updatedAt: new Date() } }
    );

    const populated = await Assignment.findById(saved._id)
      .populate('class')
      .populate('teacher', '_id email displayName photoURL role');

    return sendSuccess(res, withAiGrading(populated, req.user?.aiConfig));
  } catch (err) {
    return sendError(res, 500, 'Failed to update assignment');
  }
}

async function updateAssignmentRubrics(req, res) {
  try {
    const { id } = req.params;
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const assignment = await Assignment.findOne({
      _id: id,
      teacher: teacherId,
      isActive: true
    });

    if (!assignment) {
      return sendError(res, 404, 'Assignment not found');
    }

    // Helper: coerce any rubric-ish payload into an object (supports JSON string inputs).
    const coerceObjectPayload = (value) => {
      if (value == null) return value;
      if (typeof value === 'string') {
        const parsed = safeJsonParse(value);
        return parsed && typeof parsed === 'object' ? parsed : null;
      }
      return typeof value === 'object' ? value : null;
    };

    let normalizedRubrics;

    if (typeof body.rubricDesigner !== 'undefined') {
      // rubricDesigner payload (AI or manual).
      if (body.rubricDesigner === null) {
        normalizedRubrics = undefined;
      } else {
        const rawDesigner = coerceObjectPayload(body.rubricDesigner);
        if (!rawDesigner) {
          return sendError(res, 400, 'rubricDesigner must be valid JSON');
        }
        const validationErrors = require('../services/assignmentRubric.service').validateAssignmentRubricInput(rawDesigner, true);
        if (validationErrors.length) return sendError(res, 400, validationErrors.join(' '));

        // Repair and normalize rubric designer shape.
        const repaired = repairAiRubric(rawDesigner);
        const normalizedDesigner = normalizeRubricDesignerPayload(repaired || rawDesigner);

        // Enforce criteria/levels/cells array invariants and cells alignment.
        const safeLevels = Array.isArray(normalizedDesigner.levels) ? normalizedDesigner.levels : [];
        const safeCriteria = Array.isArray(normalizedDesigner.criteria) ? normalizedDesigner.criteria : [];

        const cleanedDesigner = {
          title: safeString(normalizedDesigner.title).trim(),
          totalPoints: Number(normalizedDesigner.totalPoints),
          levels: safeLevels.map((l) => {
            const lvl = l && typeof l === 'object' ? l : {};
            const maxPoints = Number(lvl.maxPoints);
            return {
              title: safeString(lvl.title).trim(),
              maxPoints: Number.isFinite(maxPoints) ? maxPoints : 1
            };
          }),
          criteria: safeCriteria.map((c) => {
            const row = c && typeof c === 'object' ? c : {};
            const rawCells = Array.isArray(row.cells)
              ? row.cells
              : (row.cells && typeof row.cells === 'object' ? Object.values(row.cells) : []);
            const cells = Array.isArray(rawCells) ? rawCells.map((x) => safeString(x)) : [];
            const normalizedCells = cells.slice(0, safeLevels.length);
            while (normalizedCells.length < safeLevels.length) normalizedCells.push('');
            return {
              ...(row.id ? { id: String(row.id) } : {}),
              title: safeString(row.title || row.name).trim() || 'Criteria',
              weight: Number(row.weight),
              cells: normalizedCells
            };
          })
        };

        const converted = rubricDesignerToRubrics(cleanedDesigner);
        if (!converted) {
          return sendError(res, 400, 'rubricDesigner must be valid JSON');
        }

        normalizedRubrics = normalizeRubrics(converted, { existingRubric: assignment.rubrics });
      }
    } else {
      // Legacy rubrics payload.
      const rawRubrics = coerceObjectPayload(body.rubrics);
      normalizedRubrics = normalizeRubrics(rawRubrics, { existingRubric: assignment.rubrics });
    }

    if (normalizedRubrics === null) {
      return sendError(res, 400, 'rubrics must be valid JSON');
    }

    // Log final rubrics payload going into MongoDB for production debugging.
    logger.debug(`Normalized Rubrics: ${JSON.stringify(normalizedRubrics, null, 2)}`);

    assignment.rubrics = normalizedRubrics;

    let saved;
    try {
      saved = await assignment.save();
    } catch (err) {
      logger.error(`Failed to save assignment rubrics: ${err && err.message ? err.message : err}`);
      return sendError(res, 500, 'Failed to update rubrics');
    }

    try {
      const designer = rubricsToRubricDesigner({ rubrics: saved.rubrics, assignmentTitle: saved.title });
      await propagateAssignmentRubricToSubmissionFeedback({ assignmentId: saved._id, rubricDesigner: designer });
    } catch (error) {
      logger.error({ event: 'assignment.rubric.propagation_failed', assignmentId: String(saved._id), error: error?.message });
      return sendError(res, 503, 'Rubric saved, but evaluation invalidation failed. Please save the rubric again.');
    }

    await Class.updateOne(
      { _id: assignment.class, teacher: teacherId, isActive: true },
      { $set: { updatedAt: new Date() } }
    );

    const populated = await Assignment.findById(saved._id)
      .populate('class')
      .populate('teacher', '_id email displayName photoURL role');

    return sendSuccess(res, populated);
  } catch (err) {
    return sendError(res, 500, 'Failed to update rubrics');
  }
}

async function deleteAssignment(req, res) {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const assignment = await Assignment.findOne({
      _id: id,
      teacher: teacherId,
      isActive: true
    });

    if (!assignment) {
      return sendError(res, 404, 'Assignment not found');
    }

    assignment.isActive = false;
    const saved = await assignment.save();

    const resourceType = safeString(assignment.resourceType).trim();
    const resourceId = safeString(assignment.resourceId).trim();
    const classId = assignment.class ? String(assignment.class) : '';

    if (
      resourceType === 'flashcard'
      && resourceId.length > 0
      && mongoose.Types.ObjectId.isValid(resourceId)
      && classId.length > 0
      && mongoose.Types.ObjectId.isValid(classId)
    ) {
      const hasOtherActiveAssignments = await Assignment.exists({
        _id: { $ne: assignment._id },
        resourceType: 'flashcard',
        resourceId,
        class: classId,
        isActive: true
      });

      if (!hasOtherActiveAssignments) {
        await FlashcardSet.updateOne(
          { _id: resourceId },
          { $pull: { assignedClasses: assignment.class } }
        );
      }
    }

    // Cascade delete submissions tied to this assignment
    try {
      if (resourceType === 'flashcard') {
        await FlashcardSubmission.deleteMany({ assignmentId: assignment._id });
      } else if (resourceType === 'worksheet') {
        await WorksheetSubmission.deleteMany({ assignmentId: assignment._id });
      } else {
        // Free tries (the demo assignment) have their own life: one kept in an account never expires, any other goes with the 7-day cleanup,
        // which also removes its files.
        await Submission.deleteMany({ assignment: assignment._id, freeTrial: { $ne: true } });
      }
    } catch (cascadeErr) {
      logger.warn('deleteAssignment: cascade submissions delete failed', cascadeErr);
    }

    await Class.updateOne(
      { _id: assignment.class, teacher: teacherId, isActive: true },
      { $set: { updatedAt: new Date() } }
    );

    setImmediate(async () => {
      try {
        const memberships = await Membership.find({ class: assignment.class, status: 'active' }).select('student').lean();
        const classDoc = await Class.findById(assignment.class).select('name').lean();
        const studentIds = (memberships || []).map((m) => m && m.student).filter(Boolean);
        const teacherDisplay = String(req.user.displayName || req.user.email || 'Teacher');
        const className = classDoc && classDoc.name ? String(classDoc.name) : 'Class';
        const typeLabel = resourceType === 'flashcard' ? 'flashcard set'
          : resourceType === 'worksheet' ? 'worksheet' : 'assignment';

        await Promise.all(studentIds.map((studentId) =>
          createNotification({
            recipientId: studentId,
            actorId: teacherId,
            type: 'assignment_removed',
            title: `${assignment.title} removed`,
            description: `${teacherDisplay} removed a ${typeLabel} from ${className}: ${assignment.title}`,
            data: {
              classId: String(assignment.class),
              assignmentId: String(assignment._id),
              resourceType: resourceType || null,
              resourceId: resourceId || null,
              route: { path: '/student/my-classes/detail', params: [String(assignment.class)] }
            }
          })
        ));
      } catch (err) {
        logger.warn('deleteAssignment: notification error', err);
      }
    });

    return sendSuccess(res, saved);
  } catch (err) {
    logger.error('deleteAssignment failed', err);
    return sendError(res, 500, 'Failed to delete assignment');
  }
}

async function getClassAssignments(req, res) {
  try {
    const { classId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(classId)) {
      return sendError(res, 400, 'Invalid class id');
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const classDoc = await Class.findOne({
      _id: classId,
      teacher: teacherId,
      isActive: true
    });

    if (!classDoc) {
      return sendError(res, 404, 'Class not found');
    }

    const assignments = await Assignment.find({
      class: classId,
      teacher: teacherId,
      isActive: true
    })
      .sort({ createdAt: -1 })
      .populate('class')
      .populate('teacher', '_id email displayName photoURL role');

    const filteredAssignments = await filterAssignmentsWithAvailableResources(assignments);

    // Backward-compatible lazy fill for historical assignments. Existing tokens
    // are never changed, and the schema's unique index remains the final guard.
    await Promise.all(filteredAssignments.map(async (assignment) => {
      if (assignment.qrToken) return;

      for (let attempt = 0; attempt < 5; attempt += 1) {
        assignment.qrToken = uuidv4();
        try {
          await assignment.save();
          return;
        } catch (err) {
          assignment.qrToken = undefined;
          if (err && err.code === 11000 && err.keyPattern && err.keyPattern.qrToken) {
            continue;
          }
          throw err;
        }
      }

      throw new Error('Failed to generate unique qr token');
    }));

    // Current-roster progress is authoritative here. Historical submission
    // endpoints remain unchanged for report and review workflows.
    const { activeStudentIds, countsByAssignment } = await currentRosterAssignmentCounts(filteredAssignments, [
      { type: 'essay', model: Submission, assignmentField: 'assignment', studentField: 'student' },
      // Speaking work is a Submission too (sourceKind 'audio').
      { type: 'speaking', model: Submission, assignmentField: 'assignment', studentField: 'student' },
      { type: 'flashcard', model: FlashcardSubmission, assignmentField: 'assignmentId', studentField: 'userId' },
      { type: 'worksheet', model: WorksheetSubmission, assignmentField: 'assignmentId', studentField: 'studentId' }
    ]);
    const assignmentsWithCounts = filteredAssignments.map(assignment => ({
      ...withAiGrading(assignment, req.user?.aiConfig),
      submitted: countsByAssignment.get(String(assignment._id)) || 0,
      total: activeStudentIds.length
    }));

    return sendSuccess(res, assignmentsWithCounts);
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch assignments');
  }
}

async function getAssignmentByIdForTeacher(req, res) {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const assignment = await Assignment.findOne({
      _id: id,
      teacher: teacherId,
      isActive: true
    })
      .populate('class')
      .populate('teacher', '_id email displayName photoURL role');

    if (!assignment) {
      return sendError(res, 404, 'Assignment not found');
    }

    const [filteredAssignment] = await filterAssignmentsWithAvailableResources([assignment]);
    if (!filteredAssignment) {
      return sendError(res, 404, 'Assignment not found');
    }

    return sendSuccess(res, withAiGrading(filteredAssignment, req.user?.aiConfig));
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch assignment');
  }
}

function isCompleteRubricDesigner(designer) {
  const d = designer && typeof designer === 'object' ? designer : null;
  if (!d) return false;
  const levels = Array.isArray(d.levels) ? d.levels : [];
  const criteria = Array.isArray(d.criteria) ? d.criteria : [];
  if (levels.length < 3 || levels.length > 6) return false;
  if (criteria.length < 3) return false;
  for (const row of criteria) {
    const cells = row && typeof row === 'object' && Array.isArray(row.cells) ? row.cells : [];
    if (cells.length !== levels.length) return false;
  }
  return true;
}

function buildRubricRetryPrompt(userPrompt) {
  return `${userPrompt}\n\nIMPORTANT: Your previous response was incomplete/truncated. Return the FULL JSON object only. No markdown, no comments, no trailing text.`;
}

function isLikelyTruncatedJson(text) {
  const s = typeof text === 'string' ? text.trim() : '';
  if (!s) return false;
  if (!s.startsWith('{')) return false;

  // If braces/brackets aren't balanced, the model likely got cut off.
  let braces = 0;
  let brackets = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) {
        esc = false;
        continue;
      }
      if (ch === '\\') {
        esc = true;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') braces += 1;
    else if (ch === '}') braces -= 1;
    else if (ch === '[') brackets += 1;
    else if (ch === ']') brackets -= 1;
  }

  return braces !== 0 || brackets !== 0 || !s.endsWith('}');
}

async function generateRubricDesignerFromPrompt(req, res) {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const assignment = await Assignment.findOne({
      _id: id,
      teacher: teacherId,
      isActive: true
    });
    if (!assignment) {
      return sendError(res, 404, 'Assignment not found');
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const prompt = safeString(body.prompt).trim();
    if (!prompt) {
      return sendError(res, 400, 'prompt is required');
    }

    const systemInstruction = `
You are a rubric generator.

Return ONLY valid JSON.

DO NOT include:
- explanations
- markdown
- code blocks
- comments

The JSON MUST match this structure EXACTLY:

{
 "title": "string",
 "totalPoints": 100,
 "levels": [
   { "title": "string", "maxPoints": number }
 ],
 "criteria": [
   { "title": "string", "weight": number, "cells": ["string"] }
 ]
}

Rules:
- levels must be an ARRAY
- criteria must be an ARRAY
- cells must be an ARRAY
- cells length MUST equal levels length
- levels must be 3-5 items
- criteria must be 3-10 rows
- maxPoints is the performance percentage (not a criterion weight)
- performance percentages must start at 100 and be strictly descending
- every criterion needs a positive integer weight and all weights must total exactly 100
- criterion and level titles must be unique
- cells must be non-empty
`;

    const assignmentTitle = safeString(assignment.title).trim();
    const assignmentWritingType = safeString(assignment.writingType).trim();
    const assignmentInstructions = safeString(assignment.instructions).trim();
    const rubricTitle = `Rubric: ${assignmentTitle || 'Assignment'}`;

    const userPrompt = `${prompt}\n\nGenerate a rubric designer for grading student submissions for this assignment.\n\nAssignment Title: ${assignmentTitle || 'N/A'}\nAssignment Writing Type: ${assignmentWritingType || 'N/A'}\nAssignment Instructions: ${assignmentInstructions || 'N/A'}${require('../services/genreGuidance.service').rubricPromptText(assignmentWritingType)}\n\nOutput must match this exact JSON structure:\n{"title":"string","totalPoints":100,"levels":[{"title":"string","maxPoints":number}],"criteria":[{"title":"string","weight":number,"cells":["string"]}]}.\nRules: 3-5 levels with unique titles and strictly descending performance percentages in maxPoints, starting at 100. Performance percentages are not criterion weights. Keep criteria 3-10 rows with unique titles and positive integer weights totaling exactly 100. Each criteria row must have exactly the same number of non-empty cells as levels. Make criteria relevant to the writing type. Use clear descriptions in cells for each performance level. Use title: ${rubricTitle}.`;

    let rubricDesigner;
    try {
      rubricDesigner = await completeRubric({ systemInstruction, userPrompt, assignmentId: id });
    } catch (error) {
      return sendError(res, error.statusCode || 502, error.message || 'AI rubric provider failed.');
    }

    rubricDesigner = sanitizeRubricDesignerCriteria(rubricDesigner);

    rubricDesigner = normalizeRubricDesignerPayload(rubricDesigner);

    return res.json({
      success: true,
      data: rubricDesigner
    });
  } catch (err) {
    return sendError(res, 500, 'Failed to generate rubric from prompt');
  }
}

async function getMyAssignments(req, res) {
  try {
    const studentId = req.user && req.user._id;
    if (!studentId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const memberships = await Membership.find({
      student: studentId,
      status: 'active'
    }).populate({
      path: 'class',
      match: { isActive: true },
      populate: {
        path: 'teacher',
        select: '_id email displayName photoURL role'
      }
    });

    const classIds = memberships.filter((m) => m.class).map((m) => m.class._id);

    if (classIds.length === 0) {
      return sendSuccess(res, []);
    }

    const assignments = await Assignment.find({
      class: { $in: classIds },
      isActive: true
    })
      .sort({ deadline: 1 })
      .populate({
        path: 'class',
        populate: { path: 'teacher', select: '_id email displayName photoURL role' }
      })
      .populate('teacher', '_id email displayName photoURL role');

    const filteredAssignments = await filterAssignmentsWithAvailableResources(assignments);

    return sendSuccess(res, filteredAssignments.map(item => require('../services/draftLimit.service').forStudent(assignmentForStudent(item))));
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch assignments');
  }
}

async function getAssignmentById(req, res) {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const studentId = req.user && req.user._id;
    if (!studentId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const assignment = await Assignment.findOne({
      _id: id,
      isActive: true
    })
      .populate({
        path: 'class',
        populate: { path: 'teacher', select: '_id email displayName photoURL role' }
      })
      .populate('teacher', '_id email displayName photoURL role');

    if (!assignment || !assignment.class || assignment.class.isActive === false) {
      return sendError(res, 404, 'Assignment not found');
    }

    const [filteredAssignment] = await filterAssignmentsWithAvailableResources([assignment]);
    if (!filteredAssignment || !filteredAssignment.class || filteredAssignment.class.isActive === false) {
      return sendError(res, 404, 'Assignment not found');
    }

    const membership = await Membership.findOne({
      student: studentId,
      class: filteredAssignment.class._id,
      status: 'active'
    });

    if (!membership) {
      return sendError(res, 403, 'Forbidden');
    }

    return sendSuccess(res, require('../services/draftLimit.service').forStudent(assignmentForStudent(filteredAssignment)));
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch assignment');
  }
}

/**
 * POST /api/assignments/:id/submit — student submits a flashcard assignment result.
 * @param {string} req.params.id — assignmentId
 * @param {number} req.body.score — percentage 0-100
 * @param {number} req.body.timeTaken — seconds
 * @param {Array}  req.body.results — array of { cardId, status }
 * @returns {object} FlashcardSubmission document
 */
async function submitFlashcardAssignment(req, res) {
  try {
    const { id: assignmentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(assignmentId)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const studentId = req.user && req.user._id;
    if (!studentId) return sendError(res, 401, 'Unauthorized');

    const assignment = await Assignment.findOne({ _id: assignmentId, isActive: true });
    if (!assignment || assignment.resourceType !== 'flashcard') {
      return sendError(res, 404, 'Flashcard assignment not found');
    }

    const [filteredAssignment] = await filterAssignmentsWithAvailableResources([assignment]);
    if (!filteredAssignment || filteredAssignment.resourceType !== 'flashcard') {
      return sendError(res, 404, 'Flashcard assignment not found');
    }

    const activeClass = await Class.findOne({
      _id: filteredAssignment.class,
      isActive: true,
      $or: [{ status: 'active' }, { status: { $exists: false } }]
    }).select('_id').lean();
    if (!activeClass) return sendError(res, 409, 'This class is archived and is read-only.');

    const membership = await Membership.findOne({ student: studentId, class: filteredAssignment.class, status: 'active' });
    if (!membership) return sendError(res, 403, 'Not enrolled in this class');

    const existing = await FlashcardSubmission.findOne({ assignmentId, userId: studentId });
    if (existing) return sendSuccess(res, existing);
    const { score, timeTaken, results, completedAt, template, totalCards, cardResults } = req.body || {};
    const canonicalFlashcardSet = await FlashcardSet.findById(filteredAssignment.resourceId).select('template cards').lean();
    const resolvedTemplate = ['term-def', 'qa', 'concept'].includes(canonicalFlashcardSet?.template)
      ? canonicalFlashcardSet.template : 'term-def';
    let authoritativeCardResults = Array.isArray(cardResults) ? cardResults : [];
    let authoritativeResults = Array.isArray(results) ? results : [];
    let authoritativeScore = typeof score === 'number' ? score : 0;
    const completedProgress = await StudentFlashcardProgress.findOne({ assignmentId, studentId,
      flashcardSetId: filteredAssignment.resourceId, status: 'completed' }).lean();
    if (resolvedTemplate === 'qa') {
      const checks = await FlashcardAnswerCheck.find({ assignmentId, userId: studentId,
        flashcardSetId: filteredAssignment.resourceId }).sort({ checkedAt: 1 }).lean();
      authoritativeCardResults = checks.map((check) => ({ cardId: check.cardId,
        known: check.isCorrect, studentAnswer: check.studentAnswer, isCorrect: check.isCorrect,
        correctAnswer: check.correctAnswer, gradingMethod: check.gradingMethod,
        confidence: check.confidence, explanation: check.explanation, checkedAt: check.checkedAt }));
      authoritativeResults = checks.map((check) => ({ cardId: check.cardId,
        status: check.isCorrect ? 'know' : 'learning' }));
      const denominator = authoritativeCardResults.length;
      authoritativeScore = denominator ? Math.round((checks.filter((check) => check.isCorrect).length / denominator) * 100) : 0;
    } else if (completedProgress) {
      authoritativeResults = (completedProgress.cardProgress || []).filter((item) => item.selfRating)
        .map((item) => ({ cardId: item.cardId, status: item.selfRating === 'knew' ? 'know' : 'learning' }));
      authoritativeCardResults = authoritativeResults.map((item) => ({
        cardId: item.cardId, known: item.status === 'know'
      }));
      const denominator = Number(completedProgress.totalCards) || authoritativeResults.length;
      authoritativeScore = denominator
        ? Math.round((authoritativeResults.filter((item) => item.status === 'know').length / denominator) * 100) : 0;
    }

    let sub;
    try {
      sub = await FlashcardSubmission.create({
        flashcardSetId: filteredAssignment.resourceId,
        userId: studentId,
        assignmentId,
        score:       authoritativeScore,
        timeTaken:   typeof timeTaken === 'number' ? timeTaken : 0,
        results:     authoritativeResults,
        template:    resolvedTemplate,
        totalCards:  Number(completedProgress?.totalCards) || (typeof totalCards === 'number' ? totalCards : undefined),
        cardResults: authoritativeCardResults,
        submittedAt: completedAt ? new Date(completedAt) : new Date()
      });
    } catch (createError) {
      if (createError?.code !== 11000) throw createError;
      sub = await FlashcardSubmission.findOne({ assignmentId, userId: studentId });
      if (!sub) throw createError;
    }

    setImmediate(async () => {
      try {
        const teacherId = filteredAssignment && filteredAssignment.teacher ? String(filteredAssignment.teacher) : '';
        if (!teacherId || !mongoose.Types.ObjectId.isValid(teacherId)) {
          return;
        }

        const studentDisplay = String(req.user?.displayName || 'Student');
        const assignmentTitle = String(filteredAssignment.title || 'Flashcard assignment');
        const isRevision = false;

        await createNotification({
          recipientId: teacherId,
          actorId: studentId,
          type: 'assignment_submitted',
          title: isRevision ? 'Revised assignment submitted' : 'Assignment submitted',
          description: isRevision
            ? `${studentDisplay} submitted a revised attempt for ${assignmentTitle}`
            : `${studentDisplay} submitted ${assignmentTitle}`,
          idempotencyKey: isRevision
            ? `flashcard-submission:${sub._id}:revision:${sub.attempts}`
            : `flashcard-submission:${sub._id}:submitted`,
          data: {
            classId: String(filteredAssignment.class || ''),
            assignmentId: String(filteredAssignment._id || assignmentId),
            submissionId: String(sub._id || ''),
            studentId: String(studentId || ''),
            resourceType: 'flashcard',
            flashcardSetId: String(filteredAssignment.resourceId || ''),
            route: {
              path: '/flashcards',
              params: [String(filteredAssignment.resourceId || ''), 'report'],
              queryParams: {
                assignmentId: String(filteredAssignment._id || assignmentId)
              }
            }
          }
        });
      } catch (notifyErr) {
        logger.warn('submitFlashcardAssignment notification error', notifyErr);
      }
    });

    return sendSuccess(res, sub);
  } catch (err) {
    logger.error({ event: 'flashcard_assignment_submit_failed',
      assignmentId: String(req.params?.id || ''), studentId: String(req.user?._id || ''),
      resourceId: String(req.body?.flashcardSetId || ''), errorName: err?.name,
      errorCode: err?.code, errorMessage: err?.message,
      duplicateKey: err?.keyPattern || err?.keyValue || undefined,
      validationPaths: err?.errors ? Object.keys(err.errors) : undefined,
      ...(process.env.NODE_ENV !== 'production' && err?.stack ? { stack: err.stack } : {}) });
    return sendError(res, 500, 'Failed to submit assignment');
  }
}

/**
 * GET /api/assignments/:id/my-submission — student checks if they already submitted.
 * @param {string} req.params.id — assignmentId
 * @returns {object} FlashcardSubmission document or 404
 */
async function getMyFlashcardSubmission(req, res) {
  try {
    const { id: assignmentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(assignmentId)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const studentId = req.user && req.user._id;
    if (!studentId) return sendError(res, 401, 'Unauthorized');

    const sub = await FlashcardSubmission.findOne({ assignmentId, userId: studentId }).lean();
    if (!sub) return sendSuccess(res, null);

    const set = await FlashcardSet.findById(sub.flashcardSetId).select('cards template').lean();
    const cards = set
      ? (set.cards || []).map(c => ({ _id: String(c._id), front: c.front, back: c.back, template: c.template }))
      : [];

    return sendSuccess(res, { ...sub, cards, template: sub.template || set?.template || 'term-def' });
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch submission');
  }
}

/**
 * GET /api/assignments/:id/submissions — teacher views all submissions for a flashcard assignment.
 * @param {string} req.params.id — assignmentId
 * @returns {Array} array of submissions populated with user info
 */
async function getFlashcardAssignmentSubmissions(req, res) {
  try {
    const { id: assignmentId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(assignmentId)) {
      return sendError(res, 400, 'Invalid assignment id');
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) return sendError(res, 401, 'Unauthorized');

    const assignment = await Assignment.findOne({ _id: assignmentId, teacher: teacherId, isActive: true });
    if (!assignment) return sendError(res, 404, 'Assignment not found');

    const submissionQuery = FlashcardSubmission.find({ assignmentId }).sort({ submittedAt: -1 });
    const subs = req.query?.view === 'activity'
      ? await submissionQuery.select('_id userId submittedAt createdAt updatedAt').lean()
      : await submissionQuery.populate('userId', '_id email displayName photoURL');

    return sendSuccess(res, subs);
  } catch (err) {
    return sendError(res, 500, 'Failed to fetch submissions');
  }
}

async function generateDraftRubricDesignerFromPrompt(req, res) {
  try {
    const teacherId = req.user && req.user._id;
    if (!teacherId) return sendError(res, 401, 'Unauthorized');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const prompt = safeString(body.prompt).trim();
    if (!prompt) return sendError(res, 400, 'prompt is required');
    const title = safeString(body.title).trim() || 'Assignment';
    const writingType = safeString(body.writingType).trim() || 'Writing';
    const instructions = safeString(body.instructions).trim();
    const systemInstruction = `You are a rubric generator. Return only valid JSON matching
{"title":"string","totalPoints":100,"levels":[{"title":"string","maxPoints":number}],"criteria":[{"title":"string","weight":number,"cells":["string"]}]}.
Use 3-5 uniquely named levels with descending integer percentages starting at 100. Use 3-10 uniquely named criteria with positive integer weights totaling 100. Every cell must be non-empty and each criteria row must have one cell per level.`;
    const userPrompt = `${prompt}\n\nCreate a rubric for this unsaved assignment draft.\nTitle: ${title}\nWriting type: ${writingType}\nInstructions: ${instructions || 'N/A'}${require('../services/genreGuidance.service').rubricPromptText(writingType)}\nUse rubric title: Rubric: ${title}.`;
    const rubricDesigner = await completeRubric({ systemInstruction, userPrompt,
      caller: 'assignment_draft_rubric_request', purpose: 'rubric_designer' });
    return sendSuccess(res, sanitizeRubricDesignerCriteria(normalizeRubricDesignerPayload(rubricDesigner)));
  } catch (error) {
    return sendError(res, error.statusCode || 500, error.message || 'Failed to generate rubric from prompt');
  }
}

async function duplicateAssignment(req, res) {
  try {
    const { id } = req.params;
    const { targetClassId, title, deadline } = req.body || {};
    const teacherId = req.user && req.user._id;

    if (!teacherId) return sendError(res, 401, 'Unauthorized');
    if (!mongoose.Types.ObjectId.isValid(id)) return sendError(res, 400, 'Invalid assignment id');
    if (!mongoose.Types.ObjectId.isValid(targetClassId)) return sendError(res, 400, 'Invalid target class id');
    if (!isNonEmptyString(title)) return sendError(res, 400, 'title is required');

    const parsedDeadline = toValidDate(deadline);
    if (!parsedDeadline) return sendError(res, 400, 'deadline is required');
    if (parsedDeadline.getTime() <= Date.now()) return sendError(res, 400, 'deadline must be in the future');

    const source = await Assignment.findOne({ _id: id, teacher: teacherId, isActive: true });
    if (!source) return sendError(res, 404, 'Assignment not found');

    const [sourceClass, targetClass] = await Promise.all([
      Class.findOne({ _id: source.class, teacher: teacherId, isActive: true }),
      Class.findOne({
        _id: targetClassId,
        teacher: teacherId,
        isActive: true,
        $or: [{ status: 'active' }, { status: { $exists: false } }]
      })
    ]);
    if (!sourceClass) return sendError(res, 404, 'Source class not found');
    if (!targetClass) return sendError(res, 404, 'Target class not found');

    if (source.resourceType === 'flashcard') {
      const resource = mongoose.Types.ObjectId.isValid(source.resourceId)
        ? await FlashcardSet.findById(source.resourceId).select('_id') : null;
      if (!resource) return sendError(res, 409, 'The source flashcard set is no longer available');
    }
    if (source.resourceType === 'worksheet') {
      const resource = mongoose.Types.ObjectId.isValid(source.resourceId)
        ? await Worksheet.findById(source.resourceId).select('_id') : null;
      if (!resource) return sendError(res, 409, 'The source worksheet is no longer available');
    }

    const duplicateData = {
      title: title.trim(),
      writingType: source.writingType,
      resourceType: source.resourceType || 'essay',
      resourceId: source.resourceId || null,
      instructions: source.instructions,
      rubric: source.rubric,
      rubrics: cloneAssignmentRubrics(source.rubrics),
      deadline: parsedDeadline,
      class: targetClass._id,
      teacher: teacherId,
      allowLateResubmission: source.allowLateResubmission === true,
      showMarksToStudent: source.showMarksToStudent !== false,
      hideSuggestionsFromStudents: ['essay', 'speaking'].includes(source.resourceType || 'essay') && source.hideSuggestionsFromStudents === true ? true : undefined,
      allowResubmission: source.resourceType === 'essay' && source.allowResubmission === true,
      requireAdaptiveBeforeResubmission: source.resourceType === 'essay'
        && source.allowResubmission === true && source.requireAdaptiveBeforeResubmission === true,
      ...(source.resourceType === 'essay' && source.allowResubmission === true && Number.isInteger(source.maxDrafts) ? { maxDrafts: source.maxDrafts } : {}),
      ...(source.resourceType === 'speaking' && source.speaking ? { speaking: { maxRecordingSeconds: source.speaking.maxRecordingSeconds ?? null,
        rubricRef: source.speaking.rubricRef ?? null } } : {}),
      // The original's AI grading settings, as it grades now (an essay not yet migrated: the teacher's profile). Copying is not a change,
      // so it needs no plan.
      ...(aiGradingSettings.appliesTo(source) ? { aiGrading: aiGradingSettings.toStored(aiGradingSettings.settingsFor(source, req.user?.aiConfig)) } : {}),
      isActive: true
    };

    let created = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        created = await Assignment.create({ ...duplicateData, qrToken: uuidv4() });
        break;
      } catch (err) {
        if (err && err.code === 11000 && err.keyPattern && err.keyPattern.qrToken) continue;
        throw err;
      }
    }
    if (!created) return sendError(res, 500, 'Failed to generate unique qr token');

    if (created.resourceType === 'flashcard' && created.resourceId) {
      await FlashcardSet.updateOne({ _id: created.resourceId }, { $addToSet: { assignedClasses: targetClass._id } });
    }
    await incrementUsage(teacherId, { assignments: 1 });
    targetClass.updatedAt = new Date();
    await targetClass.save();

    const populated = await Assignment.findById(created._id)
      .populate('class')
      .populate('teacher', '_id email displayName photoURL role');

    setImmediate(async () => {
      try {
        const memberships = await Membership.find({ class: targetClass._id, status: 'active' }).select('student');
        const studentIds = (memberships || []).map((membership) => membership && membership.student).filter(Boolean);
        const teacherDisplay = String(req.user.displayName || req.user.email || 'Teacher');
        const typeLabel = created.resourceType === 'flashcard' ? 'flashcard set'
          : created.resourceType === 'worksheet' ? 'worksheet' : 'assignment';
        await Promise.all(studentIds.map((studentId) => createNotification({
          recipientId: studentId,
          actorId: teacherId,
          type: 'assignment_uploaded',
          title: `New ${typeLabel} assigned`,
          description: `${teacherDisplay} assigned a new ${typeLabel} in ${targetClass.name || 'Class'}: ${created.title}`,
          data: {
            classId: String(targetClass._id), assignmentId: String(created._id),
            resourceType: created.resourceType, resourceId: created.resourceId || null,
            route: { path: '/student/my-classes/detail', params: [String(targetClass._id)] }
          }
        })));
      } catch {
        logger.warn('Failed to create student notifications for duplicated assignment');
      }
    });

    return sendSuccess(res, populated);
  } catch (err) {
    logger.error('Failed to duplicate assignment', err);
    return sendError(res, 500, 'Failed to duplicate assignment');
  }
}

async function getAssignmentByQrToken(req, res) {
  try {
    const qrToken = typeof req.params.qrToken === 'string' ? req.params.qrToken.trim() : '';
    if (!qrToken) {
      return sendError(res, 400, 'Invalid QR');
    }

    const studentId = req.user && req.user._id;
    if (!studentId) {
      return sendError(res, 401, 'Unauthorized');
    }

    const assignment = await Assignment.findOne({ qrToken, isActive: true })
      .populate({
        path: 'class',
        populate: { path: 'teacher', select: '_id email displayName photoURL role' }
      })
      .populate('teacher', '_id email displayName photoURL role');

    if (!assignment || !assignment.class || assignment.class.isActive === false) {
      return sendError(res, 404, 'Assignment not found');
    }

    const [filteredAssignment] = await filterAssignmentsWithAvailableResources([assignment]);
    if (!filteredAssignment) {
      return sendError(res, 404, 'Assignment not found');
    }

    const membership = await Membership.findOne({
      student: studentId,
      class: filteredAssignment.class._id,
      status: 'active'
    });

    if (!membership) {
      return sendError(res, 403, 'Forbidden');
    }

    return sendSuccess(res, require('../services/draftLimit.service').forStudent(assignmentForStudent(filteredAssignment)));
  } catch (err) {
    return sendError(res, 500, 'Failed to resolve assignment QR');
  }
}

async function getStaleEvaluationSummary(req, res) {
  try {
    const assignment = await Assignment.findOne({
      _id: req.params.id,
      teacher: req.user?._id,
      isActive: true,
      resourceType: 'essay'
    }).lean();
    if (!assignment) return sendError(res, 404, 'Assignment not found');
    return sendSuccess(res, await staleAssignmentEvaluation.summarize(assignment));
  } catch (err) {
    return sendError(res, 500, err?.message || 'Failed to inspect stale evaluations');
  }
}

async function retryStaleEvaluations(req, res) {
  try {
    const assignment = await Assignment.findOne({
      _id: req.params.id,
      teacher: req.user?._id,
      isActive: true,
      resourceType: 'essay'
    }).lean();
    if (!assignment) return sendError(res, 404, 'Assignment not found');
    return res.status(202).json({
      success: true,
      // confirmFull: the teacher confirmed the full re-analyses (error marks may change) shown before starting
      data: await staleAssignmentEvaluation.start(assignment, { user: req.user, confirmFull: req.body?.confirmFull === true })
    });
  } catch (err) {
    return sendError(res, 500, err?.message || 'Failed to start stale evaluations');
  }
}

/** GET /api/assignments/draft-limit/config: whether the assignment form offers "Maximum drafts", and its bounds. */
/** Whether this teacher may change AI grading settings (Pro plan or admin). The page locks the section otherwise. */
async function getAiGradingAccess(req, res) {
  try { return sendSuccess(res, { canCustomize: await aiGradingSettings.canCustomize(req.user) }); }
  catch (err) { return sendError(res, 500, 'Failed to read AI grading access'); }
}
function getDraftLimitConfig(_req, res) { return sendSuccess(res, require('../services/draftLimit.service').config()); }

module.exports = {
  getDraftLimitConfig,
  getAiGradingAccess,
  createAssignment,
  duplicateAssignment,
  updateAssignment,
  updateAssignmentRubrics,
  deleteAssignment,
  getClassAssignments,
  getMyAssignments,
  getAssignmentById,
  getAssignmentByQrToken,
  getAssignmentByIdForTeacher,
  generateRubricDesignerFromPrompt,
  generateDraftRubricDesignerFromPrompt,
  uploadRubricFileForAssignment,
  submitFlashcardAssignment,
  getMyFlashcardSubmission,
  getFlashcardAssignmentSubmissions,
  getStaleEvaluationSummary,
  retryStaleEvaluations
};
