'use strict';
// Imported rubrics whose levels are only marks get level names, highest score first. Own names, scores, order and all other text stay as they are.
const { withLevelNames } = require('../src/services/rubricLevelNames');

const rubric = (levels, key = 'title', points = 'maxPoints') => ({ title: 'Rubric', totalPoints: 100, levels: levels.map(([title, score]) => ({ [key]: title, [points]: score })),
  criteria: [{ title: '5', weight: 60, cells: levels.map(([title]) => `Text ${title}`) }, { title: 'Grammar', weight: 40, cells: levels.map(([title]) => `More ${title}`) }] });
const names = levels => withLevelNames(rubric(levels)).levels.map(level => level.title);
const marks = (...scores) => scores.map(score => [String(score), score]);

test.each([
  [marks(2, 1), ['Good', 'Poor']],
  [marks(3, 2, 1), ['Excellent', 'Good', 'Poor']],
  [marks(4, 3, 2, 1), ['Excellent', 'Good', 'Fair', 'Poor']],
  [marks(5, 4, 3, 2, 1), ['Excellent', 'Very Good', 'Good', 'Fair', 'Poor']],
  [marks(5, 4, 3, 2, 1, 0), ['Excellent', 'Very Good', 'Good', 'Fair', 'Poor', 'Very Poor']],
  [marks(1, 2, 3, 4, 5), ['Poor', 'Fair', 'Good', 'Very Good', 'Excellent']],
  [marks(10, 0, 5), ['Excellent', 'Poor', 'Good']],
  [[['5 marks', 5], ['3 points', 3], ['1 pt', 1]], ['Excellent', 'Good', 'Poor']],
  [[['1', 100], ['2', 60], ['3', 20]], ['Excellent', 'Good', 'Poor']]             // the score decides, not the number in the title
])('%j', (levels, expected) => expect(names(levels)).toEqual(expected));

test.each([
  ['own names', [['Strong', 5], ['Weak', 1]]],
  ['one own name among marks', [['Outstanding', 5], ['4', 4], ['3', 3]]],
  ['a name with its mark', [['5 - Good', 5], ['Band 4', 4], ['Good (3)', 3]]],
  ['a range', [['4-5', 5], ['2-3', 3], ['1', 1]]],
  ['two levels with the same score', [['5', 5], ['4', 4], ['3', 4]]],
  ['seven levels', marks(7, 6, 5, 4, 3, 2, 1)],
  ['ten levels', marks(10, 9, 8, 7, 6, 5, 4, 3, 2, 1)],
  ['one level', marks(5)],
  ['an empty title', [['', 5], ['4', 4]]]
])('unchanged: %s', (_name, levels) => expect(withLevelNames(rubric(levels))).toEqual(rubric(levels)));

test.each([['title', 'maxPoints'], ['name', 'score']])('only the level names change (%s, %s), and the given rubric is not modified', (key, points) => {
  const given = rubric(marks(5, 4, 3, 2, 1), key, points), copy = structuredClone(given);
  const result = withLevelNames(given);
  expect(result).toEqual({ ...copy, levels: copy.levels.map((level, i) => ({ ...level, [key]: ['Excellent', 'Very Good', 'Good', 'Fair', 'Poor'][i] })) });
  expect(given).toEqual(copy);
});

test.each([[null], [{}], [{ levels: 'x' }], [{ levels: [null, null] }]])('anything else is returned as it is: %j', value => expect(withLevelNames(value)).toEqual(value));
