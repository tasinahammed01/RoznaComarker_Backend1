'use strict';
// Converts a reference file's text into the app's rubric designer format with the EXISTING AI rubric parser (rubricAIParser.service), then
// validates it with the same rule the rubric editor uses (validateAssignmentRubricInput, designer mode). Free: no credits (owner decision).
// The result is a draft for the teacher to review and edit; nothing is saved here. When conversion fails, the file stays normal reference
// material and the teacher is told why.
const { validateAssignmentRubricInput } = require('../assignmentRubric.service');
const { isUnclearMark, MESSAGES } = require('../docxRubricLevelRows');

class RubricConversionError extends Error {
  constructor(code, message, issues = []) { super(message); this.name = 'RubricConversionError'; this.code = code; this.issues = issues; }
}
const FAILED = 'This file could not be turned into a rubric. It is still used as background material for marking.';
const UNAVAILABLE = 'Rubric conversion is unavailable right now. Please try again in a few minutes.';
const clean = (value, max) => String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, max);

/** Whole-number weights adding up to exactly 100: the parsed weights when they already do, otherwise an equal split. */
function weightsFor(criteria) {
  const given = criteria.map(row => Number(row.weight));
  if (given.every(weight => Number.isFinite(weight) && weight > 0) && Math.abs(given.reduce((a, b) => a + b, 0) - 100) < 1e-8)
    return { weights: given, equalized: false };
  const base = Math.floor(100 / criteria.length), extra = 100 - base * criteria.length;
  return { weights: criteria.map((_, index) => base + (index < extra ? 1 : 0)), equalized: true };
}

/** Parser output ({ title, levels: [{ name, score }], criteria: [{ title, weight, descriptions }] }) to designer format, plus review notes. */
function toDesigner(parsed, fallbackTitle) {
  const levels = (Array.isArray(parsed?.levels) ? parsed.levels : []).map(level => ({ title: clean(level?.name ?? level?.title, 80),
    maxPoints: Number(level?.score ?? level?.maxPoints) }));
  const rows = (Array.isArray(parsed?.criteria) ? parsed.criteria : []).filter(row => clean(row?.title ?? row?.name, 120));
  if (!levels.length || !rows.length) return { designer: null, notes: [] };
  const { weights, equalized } = weightsFor(rows);
  const designer = {
    title: clean(parsed?.title, 120) || fallbackTitle,
    totalPoints: 100,
    levels,
    criteria: rows.map((row, index) => {
      const cells = Array.isArray(row?.descriptions) ? row.descriptions : Array.isArray(row?.cells) ? row.cells : [];
      return { title: clean(row?.title ?? row?.name, 120), weight: weights[index], cells: levels.map((_, i) => clean(cells[i], 4000)) };
    })
  };
  return { designer, notes: equalized ? ['WEIGHTS_SET_EQUALLY'] : [] };
}

/** { rubricDesigner, notes } or throws RubricConversionError (code REFERENCE_RUBRIC_CONVERSION_FAILED or REFERENCE_RUBRIC_AI_UNAVAILABLE). */
async function convertTextToRubric(text, { fallbackTitle = 'Rubric', parse = require('../rubricAIParser.service').parseRubricTextToJson } = {}) {
  let parsed;
  try { parsed = await parse({ text }); } catch (error) {
    const status = Number(error?.statusCode);
    if (status === 422 || status === 400) throw new RubricConversionError('REFERENCE_RUBRIC_CONVERSION_FAILED', FAILED, ['NO_RUBRIC_STRUCTURE']);
    throw new RubricConversionError('REFERENCE_RUBRIC_AI_UNAVAILABLE', UNAVAILABLE);
  }
  const { designer, notes } = toDesigner(parsed, fallbackTitle);
  if (!designer) throw new RubricConversionError('REFERENCE_RUBRIC_CONVERSION_FAILED', FAILED, ['NO_RUBRIC_STRUCTURE']);
  // A level that is only a range ("4-5") has no single mark: the AI's number for it would be a guess.
  if (designer.levels.some(level => isUnclearMark(level.title)))
    throw new RubricConversionError('REFERENCE_RUBRIC_CONVERSION_FAILED', MESSAGES.RUBRIC_MARK_UNCLEAR, ['RUBRIC_MARK_UNCLEAR']);
  const issues = validateAssignmentRubricInput(designer, true);
  if (issues.length) throw new RubricConversionError('REFERENCE_RUBRIC_CONVERSION_FAILED', FAILED, issues);
  return { rubricDesigner: designer, notes };
}

const equalWeights = criteria => Math.max(...criteria.map(row => row.weight)) - Math.min(...criteria.map(row => row.weight)) <= 1;
/**
 * The rubric table of a Word file, read as it is written (no AI), or null when the AI should read the text instead. `read` runs the table
 * parser on the stored file (in the extraction worker). A marks table that is unclear is refused with its own message, never sent to the AI.
 */
async function convertTableToRubric(read, { text = '' } = {}) {
  let answer;
  try { answer = await read(); } catch { return null; }
  if (answer?.refused) throw new RubricConversionError('REFERENCE_RUBRIC_CONVERSION_FAILED', MESSAGES[answer.refused] || FAILED, [answer.refused]);
  const designer = answer?.rubricDesigner;
  if (!designer || validateAssignmentRubricInput(designer, true).length) return null;
  // The table parser has no weights for the "Criteria" layout. When the file mentions some, the AI reads them.
  if (!answer.levelRows && /weight|%/iu.test(text)) return null;
  return { rubricDesigner: designer, notes: equalWeights(designer.criteria) ? ['WEIGHTS_SET_EQUALLY'] : [] };
}

module.exports = { convertTableToRubric, convertTextToRubric, toDesigner, weightsFor, RubricConversionError };
