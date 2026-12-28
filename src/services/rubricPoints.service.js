'use strict';
// Criterion scores on the teacher's own rubric scale, for display only ("4/5", never the weighted "20/25").
// Marking turns level points into percentages of the highest level and then into weighted points. Those stored values, the overall score and
// the grade are never changed here. A criterion result gets two more fields, read from the rubric's own level points:
//   rubricScore      the points of the level that was given (4)
//   rubricMaxScore   the points of the rubric's highest level (5)
// New results store both when they are marked, so a later rubric edit cannot change them. Older results get them on read, and only when each
// criterion's levels are still the ones it was marked with. A result has them for all its criteria or for none: never a mixed display.
const { normalizeAssignmentRubric, hashNormalizedRubric, rubricSource } = require('./assignmentRubric.service');

const finite = value => typeof value === 'number' && Number.isFinite(value);
const CLOSE = 0.005;   // percentages are stored to two decimals
const sameTitle = (a, b) => String(a || '').normalize('NFKC').trim().toLowerCase() === String(b || '').normalize('NFKC').trim().toLowerCase();
const criteriaOf = scores => (Array.isArray(scores?.criteria) ? scores.criteria : []);
const levelOf = criterion => String(criterion?.selectedLevel ?? criterion?.levelTitle ?? '');
const percentageOf = criterion => Number(criterion?.configuredLevelPercentage ?? criterion?.percentage);

/** The rubric with each level's own points: { hash, criteria: [{ id, idSource, title, maxPoints, levels: [{ title, percentage, points }] }] }, or null. */
function rubricScale(assignment) {
  const normalized = normalizeAssignmentRubric(assignment || {});
  if (normalized.status !== 'valid') return null;
  const rows = rubricSource(assignment).value.criteria;
  return { hash: hashNormalizedRubric(normalized), criteria: normalized.rubric.criteria.map((criterion, index) => {
    const levels = criterion.levels.map((level, i) => ({ title: level.title, percentage: level.percentage,
      points: Number(rows[index].levels[i].score ?? rows[index].levels[i].percentage) }));
    return { id: criterion.id, idSource: criterion.idSource, title: criterion.title, levels, maxPoints: Math.max(...levels.map(level => level.points)) };
  }) };
}

const hasPoints = criterion => finite(criterion?.rubricScore) && finite(criterion?.rubricMaxScore)
  && criterion.rubricMaxScore > 0 && criterion.rubricScore >= 0 && criterion.rubricScore <= criterion.rubricMaxScore;
/** True when every criterion of this result can be shown on the teacher's scale. */
const hasRubricPoints = scores => criteriaOf(scores).length > 0 && criteriaOf(scores).every(hasPoints);

/** One criterion result with its points, or null when its level is not (or no longer) this rubric's level. */
function pointsFor(result, criterion) {
  const level = criterion?.levels.find(item => item.title === levelOf(result));
  if (!level || !(Math.abs(level.percentage - percentageOf(result)) < CLOSE)) return null;
  const withPoints = { ...result, rubricScore: level.points, rubricMaxScore: criterion.maxPoints };
  return hasPoints(withPoints) ? withPoints : null;
}

/** For marking: the scores just calculated with this rubric, with the points added. Returns the scores unchanged if any point is missing. */
function withRubricPoints(scores, assignment) {
  const scale = scores && rubricScale(assignment);
  if (!scale) return scores;
  const byId = new Map(scale.criteria.map(criterion => [criterion.id, criterion]));
  const criteria = criteriaOf(scores).map(result => pointsFor(result, byId.get(String(result.criterionId))));
  return criteria.length && criteria.every(Boolean) ? { ...scores, criteria } : scores;
}

/** Same levels (names, order and percentages) as when the result was marked. Weights and descriptions do not matter for the points. */
const sameLevels = (marked, now) => Array.isArray(marked) && marked.length === now.length
  && marked.every((level, i) => String(level?.title || '') === now[i].title && Math.abs(Number(level?.percentage) - now[i].percentage) < CLOSE);

/** The rubric criterion a result belongs to: by its stable id; by name when there is no such id. A position-based id must also have the same name. */
function criterionNow(scale, id, title) {
  const byId = scale.criteria.find(criterion => criterion.id === String(id || ''));
  if (byId && (sameTitle(byId.title, title) || !/^criterion-\d+$/u.test(byId.id))) return byId;
  const named = scale.criteria.filter(criterion => sameTitle(criterion.title, title));
  return named.length === 1 ? named[0] : null;
}

/**
 * What can be done with a stored result: { status, scores }.
 *   'not_custom'       not marked with a teacher rubric: nothing to convert
 *   'saved'            the points were stored when it was marked
 *   'convertible'      `scores` has the points, read from the assignment's rubric
 *   'no_rubric_now'    the assignment has no readable rubric any more
 *   'no_rubric_copy'   the result kept no copy of its rubric, and today's rubric is not the one it was marked with
 *   'levels_changed'   a criterion or its levels changed after marking
 */
function classify(feedback, assignment) {
  const scores = feedback?.customRubricScores;
  if (!criteriaOf(scores).length) return { status: 'not_custom', scores };
  if (hasRubricPoints(scores)) return { status: 'saved', scores };
  const scale = rubricScale(assignment);
  if (!scale) return { status: 'no_rubric_now', scores };
  const marked = Array.isArray(feedback.sourceRubric?.criteria) ? feedback.sourceRubric.criteria : [];
  const unchanged = Boolean(feedback.evaluationRubricSourceHash) && feedback.evaluationRubricSourceHash === scale.hash;
  if (!marked.length && !unchanged) return { status: 'no_rubric_copy', scores };
  const criteria = criteriaOf(scores).map(result => {
    const now = criterionNow(scale, result.criterionId, result.title);
    if (!now) return null;
    if (!unchanged) {
      const copy = marked.find(criterion => String(criterion?.id || '') === String(result.criterionId || '')) || marked.find(criterion => sameTitle(criterion?.title, result.title));
      if (!copy || !sameLevels(copy.levels, now.levels)) return null;
    }
    return pointsFor(result, now);
  });
  return criteria.every(Boolean) ? { status: 'convertible', scores: { ...scores, criteria } } : { status: 'levels_changed', scores };
}

/** For every reader: the feedback with the points on all its criteria, or exactly as stored when it cannot be converted. Never writes. */
function presentRubricPoints(feedback, assignment) {
  const { status, scores } = classify(feedback, assignment);
  return status === 'convertible' ? { ...feedback, customRubricScores: scores } : feedback;
}

module.exports = { rubricScale, hasRubricPoints, withRubricPoints, classify, presentRubricPoints };
