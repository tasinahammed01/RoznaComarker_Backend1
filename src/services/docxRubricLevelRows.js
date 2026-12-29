'use strict';
// Word rubrics written the other way round: one ROW per mark (5, 4, 3...) and one COLUMN per criterion.
//   MARK | TASK RESPONSE | GRAMMAR
//   5    | ...           | ...
// Works on the cell matrix of docxRubricTemplateParser.service and returns the same designer format. Descriptions are never reworded, and a
// mark that is not one clear whole number is refused, never guessed. Messages never repeat text from the file.

const MESSAGES = Object.freeze({
  RUBRIC_MARK_UNCLEAR: 'A mark in this Word rubric is a range or has more than one number (for example "4-5"). '
    + 'Give each row one whole number, for example "5", and import it again.',
  RUBRIC_MARK_DUPLICATE: 'Two rows in this Word rubric have the same mark. Give each row a different mark and import it again.',
  RUBRIC_HEADING_UNCLEAR: 'Every criterion column in this Word rubric needs its own heading, and each heading must be different. '
    + 'Correct the first row and import it again.',
  RUBRIC_DESCRIPTION_MISSING: 'This Word rubric has an empty description. Fill in every box in the table and import it again.',
  RUBRIC_TABLES_DIFFER: 'This Word file has more than one marks table, and their marks are different. Keep one rubric in the file and import it again.'
});

const clean = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
const NUMBER = /\d+(?:[.,]\d+)?/gu;
const CORNER = /^(?:marks?|scores?|points?|levels?|bands?|grades?|ratings?)\b/iu;
const WEIGHT_ROW = /^(?:weights?|weighting|percentages?|%)(?:\s*\(?%\)?)?$/iu;
// Only numbers: "5", "4-5", "4/5", "5+", "5 marks". Not list numbering ("1. Content").
const ONLY_NUMBERS = /^[<>≤≥]?\s*\d+(?:[.,]\d+)?\s*\+?(?:\s*(?:-|–|—|\/|to|or|and|&)\s*\d+(?:[.,]\d+)?)*\s*\+?\s*(?:marks?|points?|pts?\.?)?$/iu;
const LIST_NUMBER = /^\d+[.)]\s*\D/u;
// "5 - Good", "Band 5" or "Good (5)", but not "Question 1".
const isMarkLabel = label => /^[<>≤≥]?\s*\d/u.test(label) || CORNER.test(label) || /\([^()]*\d[^()]*\)$/u.test(label);
const OPEN_RANGE = /[<>≤≥+]|\b(?:below|above|under|over|less|more|fewer|higher|lower|up to|at least|at most)\b/iu;

const refuse = code => Object.assign(new Error(MESSAGES[code]), { code });
const numbersIn = text => clean(text).match(NUMBER) || [];

/** The one whole number of a mark label ("5", "Band 5", "Good (4)"), or null when it is a range, open-ended, a decimal or has several numbers. */
function markOf(label) {
  const numbers = numbersIn(label);
  return numbers.length === 1 && /^\d+$/u.test(numbers[0]) && !OPEN_RANGE.test(clean(label)) ? Number(numbers[0]) : null;
}
/** A label that is only a mark but not one clear number, such as "4-5" or "Band 4-5". */
const isUnclearMark = label => ONLY_NUMBERS.test(clean(label).replace(CORNER, '')) && markOf(label) === null;

/** { header, levels, weights } when the table has one row per mark; otherwise null (including every table with a "Criteria" heading cell). */
function readTable(matrix) {
  for (let index = 0; index < Math.min(3, matrix.length); index += 1) {
    const header = matrix[index].map(clean);
    if (header.some(cell => /^criteria$/iu.test(cell))) return null;
    const rows = matrix.slice(index + 1);
    const weights = rows.find(row => WEIGHT_ROW.test(clean(row[0]))) || null;
    const levels = rows.filter(row => row !== weights);
    if (levels.length < 2 || header.length < 3 || numbersIn(header[0]).length) continue;
    const labels = levels.map(row => clean(row[0]));
    // With a corner heading such as "Band", every label needs a number and no column heading may look like a level with points.
    const named = CORNER.test(header[0]) && labels.every(label => numbersIn(label).length && isMarkLabel(label) && !LIST_NUMBER.test(label))
      && header.slice(1).every(cell => !numbersIn(cell.replace(/\d+(?:[.,]\d+)?\s*%/gu, '')).length);
    if (named || labels.every(label => ONLY_NUMBERS.test(label))) return { header, levels, weights };
  }
  return null;
}

/** Whole weights adding up to 100 from the file's own weights, or null when it gives none that are complete. */
function fileWeights(values) {
  const total = values.reduce((sum, value) => sum + value, 0);
  const weights = values.map(value => (value * 100) / total);
  return weights.length && weights.every(weight => Number.isInteger(weight) && weight > 0) ? weights : null;
}

function readCriteria({ header, levels, weights }) {
  const width = Math.max(header.length, ...levels.map(row => row.length));
  const criteria = [];
  for (let column = 1; column < width; column += 1) {
    const title = header[column] || '';
    const cells = levels.map(row => clean(row[column]));
    if (!title && cells.every(cell => !cell)) continue;           // an empty column
    if (!title) throw refuse('RUBRIC_HEADING_UNCLEAR');
    if (cells.some(cell => !cell)) throw refuse('RUBRIC_DESCRIPTION_MISSING');
    const given = weights ? numbersIn(weights[column]) : [...title.matchAll(/(\d+(?:[.,]\d+)?)\s*%/gu)].map(match => match[1]);
    criteria.push({ title, cells, given: given.length === 1 ? Number(given[0].replace(',', '.')) : NaN });
  }
  return criteria;
}

/** The rubric of the tables that have one row per mark, or null when there is none. Throws an error with a code from MESSAGES when it is unclear. */
function rubricFromLevelRows(matrices, title) {
  const tables = matrices.map(readTable).filter(Boolean);
  if (!tables.length) return null;
  const levelsOf = table => table.levels.map(row => {
    const maxPoints = markOf(row[0]);
    if (maxPoints === null) throw refuse('RUBRIC_MARK_UNCLEAR');
    return { title: clean(row[0]), maxPoints };
  });
  const levels = levelsOf(tables[0]);
  if (new Set(levels.map(level => level.maxPoints)).size !== levels.length) throw refuse('RUBRIC_MARK_DUPLICATE');
  if (tables.some(table => JSON.stringify(levelsOf(table)) !== JSON.stringify(levels))) throw refuse('RUBRIC_TABLES_DIFFER');
  const criteria = tables.flatMap(readCriteria);
  if (new Set(criteria.map(row => row.title.toLowerCase())).size !== criteria.length) throw refuse('RUBRIC_HEADING_UNCLEAR');
  const equal = index => Math.floor(100 / criteria.length) + (index < 100 % criteria.length ? 1 : 0);
  const weights = fileWeights(criteria.map(row => row.given)) || criteria.map((_, index) => equal(index));
  return { title: title || 'Rubric', totalPoints: 100, levels,
    criteria: criteria.map((row, index) => ({ title: row.title, cells: row.cells, weight: weights[index] })) };
}

module.exports = { rubricFromLevelRows, isUnclearMark, MESSAGES };
