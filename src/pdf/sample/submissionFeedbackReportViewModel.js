'use strict';

const { buildCanonicalCorrectionRenderModels } = require('../../services/canonicalCorrectionRender.service');
const { redactStudentMarks } = require('../../services/assignmentAccessPolicy.service');

const {
  ASSESSMENT_VERSION: CURRENT_ASSESSMENT_VERSION,
  EVALUATION_VERSION: CURRENT_EVALUATION_VERSION
} = require('../../services/rubricLanguageScoring.service');

const CATEGORIES = ['CONTENT', 'GRAMMAR', 'ORGANIZATION', 'VOCABULARY', 'MECHANICS'];
const COLORS = Object.fromEntries(require('../../services/correctionLegendResolver.service').fallbackLegend().groups.map(group => [group.key, group.color]));
// The shared display order and labels (src/constants/assessmentCategories.js).
const { ASSESSMENT_CATEGORY_ORDER, ASSESSMENT_CATEGORY_LABELS, sortByAssessmentCategory } = require('../../constants/assessmentCategories');
const { hasRubricPoints } = require('../../services/rubricPoints.service');
const AI_FEEDBACK_CATEGORIES = ASSESSMENT_CATEGORY_ORDER.map((key) => [key, ASSESSMENT_CATEGORY_LABELS[key]]);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const feedbackText = (value) => typeof value === 'string' ? value.trim() : '';
const id = (value) => String(value?._id || value || '');
const finite = (value) => Number.isFinite(Number(value));
const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value)));

function evaluationFeedbackItems(evaluation, evaluationCurrent) {
  if (!evaluationCurrent) return [];
  if (evaluation?.scoringAudit?.overallMethod === 'custom_rubric_weighted_total') {
    const criteria = Array.isArray(evaluation?.customRubricScores?.criteria) ? evaluation.customRubricScores.criteria : [];
    const customItems = criteria.filter((criterion) => {
      const selectedLevel = String(criterion?.selectedLevel ?? criterion?.levelTitle ?? '').trim();
      return Boolean(String(criterion?.criterionId || '').trim() && String(criterion?.title || '').trim() && selectedLevel)
        && [criterion?.normalizedWeight ?? criterion?.weight, criterion?.configuredLevelPercentage ?? criterion?.percentage,
          criterion?.weightedPoints].every((value) => Number.isFinite(Number(value)));
    }).map((criterion) => ({
      category: String(criterion.title).trim(),
      feedback: feedbackText(criterion.comment)
    }));
    if (customItems.length) return customItems.filter((item) => item.feedback);
  }
  const rubricScores = evaluation?.rubricScores && typeof evaluation.rubricScores === 'object' ? evaluation.rubricScores : {};
  return AI_FEEDBACK_CATEGORIES.map(([key, category]) => ({ category, feedback: feedbackText(rubricScores?.[key]?.comment) }))
    .filter((item) => item.feedback);
}

/** The teacher's own criteria on their own scale, or null (no teacher rubric, or an older result that cannot be converted). */
function teacherRubricRows(evaluation, evaluationCurrent) {
  const scores = evaluation?.customRubricScores;
  if (!evaluationCurrent || evaluation?.scoringAudit?.overallMethod !== 'custom_rubric_weighted_total' || !hasRubricPoints(scores)) return null;
  const round = (value) => Math.round(value * 100) / 100;
  return scores.criteria.map((criterion) => ({ category: String(criterion.title || '').trim(), score: round(criterion.rubricScore), maxScore: round(criterion.rubricMaxScore),
    percentage: Math.round(criterion.rubricScore / criterion.rubricMaxScore * 100), level: String(criterion.selectedLevel ?? criterion.levelTitle ?? '').trim(),
    issueCount: null, feedback: feedbackText(criterion.comment) }));
}

/** Detailed Feedback cards name our built-in categories: with the teacher's criteria shown, their built-in scores are left out. */
function withoutCategoryScores(detailed) {
  const strip = (items) => (Array.isArray(items) ? items.map((item) => { if (!item || typeof item !== 'object') return item; const { score: _score, maxScore: _max, ...rest } = item; return rest; }) : items);
  return { ...detailed, areasForImprovement: strip(detailed.areasForImprovement), strengths: strip(detailed.strengths) };
}

function normalizeBox(box, imageWidth, imageHeight) {
  if (!box) return null;
  const corners = ['x0', 'y0', 'x1', 'y1'].every((key) => finite(box[key]));
  const legacy = ['x', 'y', 'w', 'h'].every((key) => finite(box[key]));
  if (!corners && !legacy) return null;
  let rawX = Number(corners ? box.x0 : box.x); let rawY = Number(corners ? box.y0 : box.y);
  let rawW = Number(corners ? box.x1 - box.x0 : box.w); let rawH = Number(corners ? box.y1 - box.y0 : box.h);
  if (rawW <= 0 || rawH <= 0) return null;
  const unit = String(box?.unit || box?.coordinateSpace || box?.units || '').toLowerCase();
  const pixels = ['pixel', 'pixels', 'px', 'image'].includes(unit)
    || rawX + rawW > 100.5 || rawY + rawH > 100.5;
  if (pixels) {
    if (!finite(imageWidth) || Number(imageWidth) <= 0 || !finite(imageHeight) || Number(imageHeight) <= 0) return null;
    rawX = rawX / Number(imageWidth) * 100; rawY = rawY / Number(imageHeight) * 100;
    rawW = rawW / Number(imageWidth) * 100; rawH = rawH / Number(imageHeight) * 100;
  }
  if (rawX < -0.5 || rawY < -0.5 || rawX + rawW > 100.5 || rawY + rawH > 100.5) return null;
  const x = clamp(rawX, 0, 100); const y = clamp(rawY, 0, 100);
  const x2 = clamp(rawX + rawW, 0, 100); const y2 = clamp(rawY + rawH, 0, 100);
  return x2 > x && y2 > y ? { x, y, w: x2 - x, h: y2 - y } : null;
}

function normalizeBoxes(list, imageWidth, imageHeight) {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).map((box) => normalizeBox(box, imageWidth, imageHeight)).filter((box) => {
    if (!box) return false;
    const key = [box.x, box.y, box.w, box.h].map((n) => n.toFixed(3)).join(':');
    if (seen.has(key)) return false; seen.add(key); return true;
  });
}

function correctionReadingPoint(correction) {
  const boxes = Array.isArray(correction?.bboxList) ? correction.bboxList : [];
  if (!boxes.length) return null;
  const x = Math.min(...boxes.map((box) => Number(box.x)));
  const y = Math.min(...boxes.map((box) => Number(box.y)));
  const right = Math.max(...boxes.map((box) => Number(box.x) + Number(box.w)));
  const bottom = Math.max(...boxes.map((box) => Number(box.y) + Number(box.h)));
  return [x, y, right, bottom].every(finite) && right > x && bottom > y
    ? { x: x + (right - x) / 2, y: y + (bottom - y) / 2, h: bottom - y }
    : null;
}

function highlightedSegments(text, pageStart, corrections, numberById) {
  const safeText = String(text || ''); const pageEnd = pageStart + safeText.length;
  const relevant = corrections.flatMap((c) => (c.renderTarget ? c.renderTarget.textRanges
    : [{ start: c.startChar, end: c.endChar }]).map((range) => ({ ...c, startChar: range.start, endChar: range.end })))
    .filter((c) => finite(c.startChar) && finite(c.endChar) && Number(c.startChar) < pageEnd && Number(c.endChar) > pageStart);
  const anchors = corrections.flatMap((c) => (c.renderTarget?.textAnchors || []).map((a) => ({ ...a, correction: c })))
    .filter((a) => a.at >= pageStart && a.at <= pageEnd);
  const boundaries = new Set([0, safeText.length]);
  relevant.forEach((c) => { boundaries.add(clamp(Number(c.startChar) - pageStart, 0, safeText.length)); boundaries.add(clamp(Number(c.endChar) - pageStart, 0, safeText.length)); });
  anchors.forEach((a) => boundaries.add(a.at - pageStart));
  const points = [...boundaries].sort((a, b) => a - b);
  const anchorSegment = (at) => {
    const members = [...new Map(anchors.filter((a) => a.at === at + pageStart).map((a) => [a.correction.reportId, a.correction])).values()];
    return members.length ? [{ text: '', anchor: true, correctionNumbers: members.map((c) => numberById.get(c.reportId)),
      symbols: [...new Set(members.map((c) => c.symbol))], color: members[0].color }] : [];
  };
  return points.slice(0, -1).flatMap((start, index) => {
    const end = points[index + 1];
    const active = relevant.filter((c) => Number(c.startChar) < pageStart + end && Number(c.endChar) > pageStart + start)
      .sort((a, b) => numberById.get(a.reportId) - numberById.get(b.reportId));
    return [...anchorSegment(start), { text: safeText.slice(start, end), correctionNumbers: [...new Set(active.map((c) => numberById.get(c.reportId)))], symbols: [...new Set(active.map((c) => c.symbol))], color: active[0]?.color || null }];
  }).concat(anchorSegment(safeText.length));
}

function flattenLegend(input) {
  const raw = Array.isArray(input) ? input : Array.isArray(input?.groups) ? input.groups.flatMap((group) => (group.symbols || []).map((item) => ({ ...item, category: group.key, color: group.color }))) : [];
  return raw.map((item) => ({ symbol: String(item.symbol || ''), label: String(item.label || item.symbol || ''), description: String(item.description || ''), category: String(item.category || '').toUpperCase(), color: item.color || COLORS[String(item.category || '').toUpperCase()] || '#64748b' }));
}

function buildReportViewModel(input = {}) {
  const submission = input.submission || {}; const evaluation = input.evaluation || {}; const feedback = input.feedback || {};
  const legend = flattenLegend(input.legend); const legendBySymbol = new Map(legend.map((item) => [item.symbol, item]));
  const rawCorrections = Array.isArray(submission.writingCorrections) ? submission.writingCorrections : [];
  const fileIds = (submission.files || []).map(id).filter(Boolean); const fileOrder = new Map(fileIds.map((fileId, index) => [fileId, index]));
  const pageSource = Array.isArray(submission.transcriptPages) ? submission.transcriptPages : [];
  const canonical = input.canonicalTranscript || { pages: pageSource, wordSpans: [] };
  const renderCorrections = buildCanonicalCorrectionRenderModels(rawCorrections, canonical, submission.ocrPages, { submission });
  const corrections = renderCorrections.map((item, index) => {
    const category = String(item?.category || '').toUpperCase(); const symbol = String(item?.symbol || ''); const legendItem = legendBySymbol.get(symbol);
    const fileId = id(item?.fileId); const page = Number(item?.page || item?.pageNumber || 1);
    const sourcePage = pageSource.find((candidate) => id(candidate?.fileId) === fileId
      && Number(candidate?.pageNumber || candidate?.page || 1) === page);
    const imageWidth = Number(sourcePage?.imageWidth || sourcePage?.width || 0);
    const imageHeight = Number(sourcePage?.imageHeight || sourcePage?.height || 0);    return { ...item, reportId: String(item?.id || item?._id || `correction-${index}`), fileId, page, category: CATEGORIES.includes(category) ? category : 'MECHANICS', symbol, symbolLabel: item?.symbolLabel || legendItem?.label || symbol, color: legendItem?.color || item?.color || COLORS[CATEGORIES.includes(category) ? category : 'MECHANICS'], quotedText: String(item?.quotedText || item?.originalText || item?.word || ''), message: String(item?.message || ''), suggestedText: String(item?.suggestedText || ''), startChar: Number(item?.startChar), endChar: Number(item?.endChar), bboxList: normalizeBoxes(item?.bboxList, imageWidth, imageHeight) };
  }).sort((a, b) => {
    const pageOrder = (fileOrder.get(a.fileId) ?? 99999) - (fileOrder.get(b.fileId) ?? 99999) || a.page - b.page;
    if (pageOrder) return pageOrder;
    const ap = correctionReadingPoint(a); const bp = correctionReadingPoint(b);
    if (ap && bp) {
      const sameLineTolerance = Math.max(0.7, ap.h * 0.45, bp.h * 0.45);
      return (Math.abs(ap.y - bp.y) <= sameLineTolerance ? ap.x - bp.x : ap.y - bp.y)
        || String(a.reportId).localeCompare(String(b.reportId));
    }
    if (ap) return -1;
    if (bp) return 1;
    return (finite(a.startChar) ? a.startChar : 1e12) - (finite(b.startChar) ? b.startChar : 1e12)
      || String(a.reportId).localeCompare(String(b.reportId));
  });
  const numberById = new Map(corrections.map((c, index) => [c.reportId, index + 1]));
  const statistics = Object.fromEntries(CATEGORIES.map((category) => [category.toLowerCase(), corrections.filter((c) => c.category === category).length])); statistics.total = corrections.length;
  // The codes that make up each count, most frequent first.
  const statisticsBySymbol = Object.fromEntries(CATEGORIES.map((category) => {
    const tally = new Map(); for (const c of corrections) if (c.category === category && c.symbol) tally.set(c.symbol, (tally.get(c.symbol) || 0) + 1);
    return [category.toLowerCase(), [...tally].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([symbol, count]) => ({ symbol, count }))];
  }));
  const teacherOverride = Boolean(feedback.overriddenByTeacher || evaluation.overriddenByTeacher);
  const evaluationCurrent = teacherOverride || (Boolean(submission.correctionSourceHash) && ['completed', 'partial'].includes(String(evaluation.status || 'completed')) && evaluation.evaluationSourceHash === submission.correctionSourceHash
    && evaluation.assessmentVersion === CURRENT_ASSESSMENT_VERSION && evaluation.evaluationVersion === CURRENT_EVALUATION_VERSION);
  const detailedCurrent = teacherOverride || (Boolean(submission.correctionSourceHash) && feedback.detailedFeedbackSourceHash === submission.correctionSourceHash);
  const pages = [...pageSource].sort((a, b) => (fileOrder.get(id(a.fileId)) ?? 99999) - (fileOrder.get(id(b.fileId)) ?? 99999) || Number(a.pageNumber || 1) - Number(b.pageNumber || 1));
  const submittedPages = pages.map((page, index) => {
    const fileId = id(page.fileId); const pageNumber = Number(page.pageNumber || 1); const pageText = String(page.text || ''); const startChar = Number(page.startChar || 0);
    const pageCorrections = corrections.filter((c) => (c.fileId === fileId && c.page === pageNumber)
      || (pages.length === 1 && !c.fileId && c.page === pageNumber));
    const assetKey = `${fileId}:${pageNumber}`;
    const imageWidth = Number(page.imageWidth || page.width || 0); const imageHeight = Number(page.imageHeight || page.height || 0);
    return { fileId, fileIndex: fileOrder.get(fileId) ?? index, fileName: String(page.fileName || ''), fileType: String(page.fileType || ''), pageNumber, displayPageNumber: index + 1, imageDataUrl: submission.imageDataByPageKey?.[assetKey] || submission.imageDataByFileId?.[fileId] || null, imageWidth, imageHeight, annotationWords: (Array.isArray(page.words) ? page.words : []).map((word) => ({ ...word, bbox: normalizeBox(word?.bbox, imageWidth, imageHeight) })), annotationSourceGeometry: page.annotationSourceGeometry || null, annotationObstacles: normalizeBoxes((Array.isArray(page.words) ? page.words : []).map((word) => word?.bbox), imageWidth, imageHeight), transcriptStartChar: startChar, transcriptEndChar: Number(page.endChar ?? startChar + pageText.length), transcriptText: pageText, transcriptSource: page.source || null, transcriptParagraphs: Array.isArray(page.paragraphs) ? page.paragraphs : [], corrections: pageCorrections.map((c) => ({ ...c, displayNumber: numberById.get(c.reportId) })), transcript: { text: pageText, startChar, endChar: Number(page.endChar ?? startChar + pageText.length), highlightedSegments: highlightedSegments(pageText, startChar, pageCorrections, numberById) } };
  });
  const rubric = evaluationCurrent ? evaluation.rubricScores || {} : {};
  const categoryScores = sortByAssessmentCategory(Object.entries(rubric), ([category]) => category).map(([category, item]) => { const maxScore = Math.max(0, Number(item?.maxScore || 0)); const score = clamp(Number(item?.score || 0), 0, maxScore); return { category, score, maxScore, percentage: maxScore ? Math.round(score / maxScore * 100) : 0, issueCount: CATEGORIES.includes(category) ? statistics[category.toLowerCase()] : null, feedback: String(item?.comment || '') }; });
  const teacherRows = teacherRubricRows(evaluation, evaluationCurrent);
  const rubricTotal = categoryScores.reduce((sum, item) => sum + item.score, 0); const maximumScore = categoryScores.reduce((sum, item) => sum + item.maxScore, 0) || 100;
  const persistedOverall = finite(evaluation.overallScore) ? Number(evaluation.overallScore) : null;
  const completeLegend = legend; const activeLegendItems = completeLegend.filter((item) => corrections.some((c) => c.symbol === item.symbol)).map((item) => ({ ...item, count: corrections.filter((c) => c.symbol === item.symbol).length }));
  return { report: { generatedAt: input.generatedAt || new Date().toISOString(), reportVersion: 'submission-feedback-2.0' }, submission: { ...(input.identity || {}), submissionId: id(submission._id) || 'submission', wordCount: String(submission.canonicalText || '').trim().split(/\s+/).filter(Boolean).length, uploadedPageCount: submittedPages.length }, result: { overallScore: evaluationCurrent && categoryScores.length && persistedOverall !== null ? persistedOverall : null, maximumScore, grade: evaluationCurrent ? evaluation.grade || null : null, evaluationStatus: evaluationCurrent ? evaluation.status || 'completed' : 'stale', correctionStatus: submission.correctionStatus, correctionSourceHash: submission.correctionSourceHash || null, evaluationSourceHash: evaluationCurrent ? evaluation.evaluationSourceHash || submission.correctionSourceHash : null, teacherAdjusted: teacherOverride }, statistics, statisticsBySymbol, categoryScores: teacherRows || categoryScores, submittedPages, detailedFeedback: detailedCurrent ? (teacherRows && feedback.detailedFeedback ? withoutCategoryScores(feedback.detailedFeedback) : feedback.detailedFeedback) || { areasForImprovement: [], strengths: [], actionSteps: [] } : { status: 'stale', areasForImprovement: [], strengths: [], actionSteps: [] }, teacherComments: feedbackText(feedback.teacherComments || input.teacherComments || ''), aiEvaluationFeedback: evaluationFeedbackItems(evaluation, evaluationCurrent), activeLegendItems, completeLegend, diagnostics: { persistedStatisticsMismatch: CATEGORIES.some((category) => Number(submission.correctionStatistics?.[category.toLowerCase()] || 0) !== statistics[category.toLowerCase()]), persistedScoreMismatch: persistedOverall !== null && Math.abs(persistedOverall - rubricTotal) > 0.001, rejectedCorrections: rawCorrections.length - corrections.length }, esc };
}

function buildSubmissionFeedbackReportViewModel(input = {}) {
  const vm = buildReportViewModel(input);
  if (input.marksVisible !== false) return { ...vm, marksVisible: true };
  const redacted = redactStudentMarks(vm);
  redacted.categoryScores = [];
  delete redacted.result.maximumScore;
  delete redacted.diagnostics.persistedScoreMismatch;
  return redacted;
}

module.exports = { CATEGORIES, COLORS, esc, normalizeBoxes, highlightedSegments, buildSubmissionFeedbackReportViewModel };
