'use strict';
// Word rubrics with one row per mark and one column per criterion: imported word for word on the teacher's own scale, refused when a mark is
// not one clear number. The "Criteria" layout is held by docxRubricLevelPoints.test.js. Real .docx bytes, made-up text; no AI.
const { word, levelRows, designerCriteria } = require('./helpers/rubricDocx');
const { parseRubricDesignerFromDocxTemplate } = require('../src/services/docxRubricTemplateParser.service');
const { MESSAGES, isUnclearMark } = require('../src/services/docxRubricLevelRows');
const { validateAssignmentRubricInput } = require('../src/services/assignmentRubric.service');

const parse = async (...tables) => parseRubricDesignerFromDocxTemplate({ buffer: await word(...tables), title: 'Essay' });
const refusal = async (...tables) => parse(...tables).then(() => null, error => error);
const points = designer => designer.levels.map(level => [level.title, level.maxPoints]);
const small = labels => [['Mark', 'Ideas', 'Style'], ...labels.map((label, i) => [label, `Ideas ${i}`, `Style ${i}`])];

test('the client layout: marks 5 to 1 as rows, four criteria as columns, word for word, equal weights', async () => {
  const designer = await parse(levelRows());
  expect(designer).toEqual({ title: 'Essay', totalPoints: 100, levels: [5, 4, 3, 2, 1].map(mark => ({ title: String(mark), maxPoints: mark })),
    criteria: designerCriteria() });
  expect(validateAssignmentRubricInput(designer, true)).toEqual([]);
});

test('paragraphs in one cell stay separate words, in both layouts', async () => {
  const flipped = await parse([['Mark', 'Ideas', 'Style'], ['2', ['First point.', 'Second point.'], 'a'], ['1', 'b', 'c']]);
  expect(flipped.criteria[0].cells[0]).toBe('First point. Second point.');
  const usual = await parse([['Criteria', 'High (2)', 'Low (1)'], ['Ideas', ['First point.', 'Second point.'], 'b']]);
  expect(usual.criteria[0].cells[0]).toBe('First point. Second point.');
});

test.each([
  ['lowest mark first', small(['1', '2', '3']), [['1', 1], ['2', 2], ['3', 3]]],
  ['named marks', small(['Band 3', 'Good (2)', '1 - Weak']), [['Band 3', 3], ['Good (2)', 2], ['1 - Weak', 1]]],
  ['a unit after the mark', small(['3 marks', '2 marks', '1 mark']), [['3 marks', 3], ['2 marks', 2], ['1 mark', 1]]],
  ['zero is a mark', small(['1', '0']), [['1', 1], ['0', 0]]],
  ['an empty corner cell', [['', 'Ideas', 'Style'], ['2', 'a', 'b'], ['1', 'c', 'd']], [['2', 2], ['1', 1]]],
  ['a title row above the table', [['Writing rubric'], ...small(['2', '1'])], [['2', 2], ['1', 1]]]
])('%s', async (_name, rows, expected) => { expect(points(await parse(rows))).toEqual(expected); });

describe('weights', () => {
  const weights = async rows => (await parse(rows)).criteria.map(row => row.weight);
  test('a weight row that adds up to 100 is kept', async () => {
    expect(await weights([...small(['2', '1']), ['Weight', '60%', '40%']])).toEqual([60, 40]);
  });
  test('percentages in the headings are kept', async () => {
    expect(await weights([['Mark', 'Ideas (70%)', 'Style (30%)'], ['2', 'a', 'b'], ['1', 'c', 'd']])).toEqual([70, 30]);
  });
  test('none, or not for every criterion: equal and whole, adding up to 100', async () => {
    expect(await weights([['Mark', 'A', 'B', 'C'], ['2', 'a', 'b', 'c'], ['1', 'd', 'e', 'f']])).toEqual([34, 33, 33]);
    expect(await weights([...small(['2', '1']), ['Weight', '60%', '']])).toEqual([50, 50]);
  });
});

describe('a mark that is not one clear whole number is refused, never guessed', () => {
  test.each([['4-5'], ['4 – 5'], ['4 to 5'], ['4/5'], ['4 or 5'], ['Band 4-5'], ['Good (4-5)'], ['Level 4 (8 points)'], ['5+'], ['4.5'], ['5 or above']])('%s', async label => {
    const error = await refusal(small([label, '3', '2']));
    expect(error).toEqual(expect.objectContaining({ name: 'RubricDocxTemplateError', statusCode: 422, code: 'RUBRIC_MARK_UNCLEAR', message: MESSAGES.RUBRIC_MARK_UNCLEAR }));
  });
  test('also in the client layout', async () => {
    expect((await refusal(levelRows(['4-5', '3', '2', '1', '0']))).code).toBe('RUBRIC_MARK_UNCLEAR');
  });
  test('isUnclearMark: only labels that are nothing but an unclear mark', () => {
    expect(['4-5', 'Band 4-5', '4/5', '5+'].map(isUnclearMark)).toEqual([true, true, true, true]);
    expect(['5', 'Band 5', 'Excellent (8-10)', 'Level 1 (10 points)', 'Excellent'].map(isUnclearMark)).toEqual([false, false, false, false, false]);
  });
});

test.each([
  ['the same mark twice', small(['5', '5', '4']), 'RUBRIC_MARK_DUPLICATE'],
  ['an empty description', [['Mark', 'Ideas', 'Style'], ['2', 'a', ''], ['1', 'c', 'd']], 'RUBRIC_DESCRIPTION_MISSING'],
  ['a column without a heading', [['Mark', 'Ideas', '', 'Style'], ['2', 'a', 'x', 'b'], ['1', 'c', 'y', 'd']], 'RUBRIC_HEADING_UNCLEAR'],
  ['two columns with the same heading', [['Mark', 'Ideas', 'ideas'], ['2', 'a', 'b'], ['1', 'c', 'd']], 'RUBRIC_HEADING_UNCLEAR']
])('refused with its own message: %s', async (_name, rows, code) => {
  expect(await refusal(rows)).toEqual(expect.objectContaining({ statusCode: 422, code, message: MESSAGES[code] }));
});

test('two tables: the same marks are joined, different marks are refused', async () => {
  const other = marks => [['Mark', 'Grammar', 'Spelling'], ...marks.map(mark => [mark, 'g', 's'])];
  expect((await parse(small(['2', '1']), other(['2', '1']))).criteria.map(row => row.title)).toEqual(['Ideas', 'Style', 'Grammar', 'Spelling']);
  expect((await refusal(small(['2', '1']), other(['9', '8']))).code).toBe('RUBRIC_TABLES_DIFFER');
});

describe('never turned round', () => {
  test('a usual rubric followed by a table of marks keeps its result', async () => {
    const usual = [['Criteria', 'High (2)', 'Low (1)'], ['Ideas', 'a', 'b'], ['Style', 'c', 'd']];
    const alone = await parse(usual);
    expect(await parse(usual, [['Score', 'Grade', 'Meaning'], ['90', 'A', 'Great'], ['80', 'B', 'Good']])).toEqual(alone);
    expect(alone.criteria.map(row => row.title)).toEqual(['Ideas', 'Style']);
  });
  test.each([
    ['numbered criteria', [['Level', 'Excellent', 'Poor'], ['1. Ideas', 'a', 'b'], ['2. Style', 'c', 'd']]],
    ['criteria with a number in the name', [['Grade', 'Excellent', 'Poor'], ['Question 1', 'a', 'b'], ['Question 2', 'c', 'd']]]
  ])('%s: today\'s message stays', async (_name, rows) => {
    const error = await refusal(rows);
    expect(error.message).toContain('does not give points for every level');
    expect(error.code).toBeUndefined();
  });
  test('a "Criteria" corner', async () => {
    expect((await refusal([['Criteria', 'Good', 'Poor'], ['2', 'a', 'b'], ['1', 'c', 'd']])).message).toContain('could not detect any criteria rows');
  });
});

test('messages never repeat text from the file', async () => {
  const error = await refusal([['Mark', 'SecretHeading', 'Style'], ['4-5', 'SecretText', 'b'], ['3', 'c', 'd']]);
  expect(error.message).not.toMatch(/Secret/);
});
