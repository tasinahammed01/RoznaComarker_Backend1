'use strict';
// Names for the levels of an imported rubric that has only marks ("5", "4 points"), from the highest score to the lowest.
// Runs after the import has read and checked the marks. Nothing else in the rubric changes.
const NAMES = Object.freeze({
  2: ['Good', 'Poor'],
  3: ['Excellent', 'Good', 'Poor'],
  4: ['Excellent', 'Good', 'Fair', 'Poor'],
  5: ['Excellent', 'Very Good', 'Good', 'Fair', 'Poor'],
  6: ['Excellent', 'Very Good', 'Good', 'Fair', 'Poor', 'Very Poor']
});
const ONLY_A_MARK = /^\d+(?:[.,]\d+)?\s*(?:marks?|points?|pts?\.?)?$/iu;

/**
 * A copy of the rubric with level names, or the same rubric when any level has its own name, two levels have the same score, or there are
 * more levels than names. Levels are { name, score } or { title, maxPoints }.
 */
function withLevelNames(rubric) {
  const levels = Array.isArray(rubric?.levels) ? rubric.levels : [];
  const names = NAMES[levels.length];
  const scores = levels.map(level => level?.score ?? level?.maxPoints);
  if (!names || !scores.every(Number.isFinite) || new Set(scores).size !== scores.length
    || !levels.every(level => ONLY_A_MARK.test(String(level.name ?? level.title ?? '').trim()))) return rubric;
  const ranked = [...scores].sort((a, b) => b - a);
  return { ...rubric, levels: levels.map((level, i) => ({ ...level, ['name' in level ? 'name' : 'title']: names[ranked.indexOf(scores[i])] })) };
}

module.exports = { withLevelNames };
