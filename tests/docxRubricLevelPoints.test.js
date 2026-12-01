'use strict';
// A Word rubric must state the points of every level. They used to be numbered from left to right when they were missing, so a rubric that
// lists its best level first was stored upside down (Excellent 1, Poor 3). Real .docx files with made-up text; no AI.
process.env.JWT_SECRET = 'docx-level-points-test-secret';
process.env.NODE_ENV = 'test';
jest.setTimeout(60000);
jest.mock('../src/services/rubricCompletion.service', () => ({ completeRubric: jest.fn() }));

const crypto = require('crypto');
const request = require('supertest');
const app = require('../src/app');
const { zipOf, CONTENT_TYPES } = require('./helpers/referenceFileFixtures');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { signTestJwt } = require('./helpers/auth');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const { completeRubric } = require('../src/services/rubricCompletion.service');
const { parseRubricDesignerFromDocxTemplate } = require('../src/services/docxRubricTemplateParser.service');

const MESSAGE = 'This Word rubric does not give points for every level. Add points to each level in the Word file, '
  + 'for example "Excellent (4 points)", and import it again. Or type the rubric in the rubric editor.';

const RELS = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
const cell = text => `<w:tc><w:p>${text ? `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>` : ''}</w:p></w:tc>`;
const table = rows => `<w:tbl>${rows.map(row => `<w:tr>${row.map(cell).join('')}</w:tr>`).join('')}</w:tbl><w:p/>`;
/** A real .docx with one table per argument. */
const word = (...tables) => zipOf({ '[Content_Types].xml': CONTENT_TYPES.docx, '_rels/.rels': RELS,
  'word/document.xml': '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + `<w:body>${tables.map(table).join('')}</w:body></w:document>` });
const body = width => ['Content', 'Structure', 'Grammar'].map(name => [name, ...Array.from({ length: width }, (_, i) => `${name} text ${i + 1}`)]);
const levelsOf = designer => designer.levels.map(level => [level.title, level.maxPoints]);
const parse = async (...tables) => parseRubricDesignerFromDocxTemplate({ buffer: await word(...tables), title: 'Essay' });
const refusal = async (...tables) => parse(...tables).then(() => null, error => error);

describe('level points missing: refused, never guessed', () => {
  test.each([
    ['best level first', [['Criteria', 'Excellent', 'Good', 'Poor'], ...body(3)]],
    ['lowest level first', [['Criteria', 'Poor', 'Good', 'Excellent'], ...body(3)]],
    ['one title without points', [['Criteria', 'Excellent (4)', 'Good', 'Poor (1)'], ...body(3)]],
    ['one empty cell in the Score row', [['Criteria', 'Excellent', 'Good', 'Poor'], ['Score', '3', '', '1'], ...body(3)]],
    ['a Score row that stops before the last level', [['Criteria', 'Excellent', 'Good', 'Poor'], ['Score', '3', '2'], ...body(3)]],
    ['an extra column without points', [['Criteria', 'Excellent (4)', 'Good (2)', 'Comments'], ...body(3)]]
  ])('%s', async (_name, rows) => {
    const error = await refusal(rows);
    expect(error).toEqual(expect.objectContaining({ name: 'RubricDocxTemplateError', statusCode: 422, message: MESSAGE }));
  });

  test('the message never repeats text from the file', async () => {
    const error = await refusal([['Criteria', 'SecretTopLevel', 'SecretLowLevel'], ...body(2)]);
    expect(error.message).toBe(MESSAGE);
  });
});

describe('level points present: imported exactly as before', () => {
  test.each([
    ['points in the titles, best first', [['Criteria', 'Excellent (4 points)', 'Good (3 points)', 'Poor (1 point)'], ...body(3)],
      [['Excellent (4 points)', 4], ['Good (3 points)', 3], ['Poor (1 point)', 1]]],
    ['points in the titles, lowest first', [['Criteria', 'Poor 1', 'Good 3', 'Excellent 4'], ...body(3)], [['Poor 1', 1], ['Good 3', 3], ['Excellent 4', 4]]],
    ['ranges use the last number', [['Criteria', 'Excellent (8-10)', 'Good (5-7)', 'Poor (0-4)'], ...body(3)],
      [['Excellent (8-10)', 10], ['Good (5-7)', 7], ['Poor (0-4)', 4]]],
    ['zero points are points', [['Criteria', 'Done (2)', 'Not done (0)'], ...body(2)], [['Done (2)', 2], ['Not done (0)', 0]]],
    ['decimals are rounded', [['Criteria', 'High 2.6', 'Low 1.2'], ...body(2)], [['High 2.6', 3], ['Low 1.2', 1]]],
    ['a Score row', [['Criteria', 'Excellent', 'Good', 'Poor'], ['Score', '30', '20', '0'], ...body(3)], [['Excellent', 30], ['Good', 20], ['Poor', 0]]],
    ['a Points row', [['Criteria', 'Excellent', 'Good'], ['Points', '5 points', '2 points'], ...body(2)], [['Excellent', 5], ['Good', 2]]],
    ['a score row without a label', [['Criteria', 'Excellent', 'Good'], ['', '5', '2'], ...body(2)], [['Excellent', 5], ['Good', 2]]],
    ['the Score row wins over numbers in the titles', [['Criteria', 'Level 1', 'Level 2'], ['Score', '10', '20'], ...body(2)], [['Level 1', 10], ['Level 2', 20]]],
    ['an empty Score cell uses the number in its title', [['Criteria', 'Excellent (4)', 'Good (3)', 'Poor (1)'], ['Score', '4', '', '1'], ...body(3)],
      [['Excellent (4)', 4], ['Good (3)', 3], ['Poor (1)', 1]]]
  ])('%s', async (_name, rows, expected) => {
    const designer = await parse(rows);
    expect(levelsOf(designer)).toEqual(expected);
    const width = expected.length;
    expect(designer).toEqual({ title: 'Essay', totalPoints: 100, levels: expected.map(([title, maxPoints]) => ({ title, maxPoints })),
      criteria: body(width).map(([title, ...cells], index) => ({ title, cells, weight: index === 0 ? 34 : 33 })) });
  });

  test('a second table without points continues the first table, as before', async () => {
    const designer = await parse([['Criteria', 'High (2)', 'Low (1)'], ['Content', 'a', 'b']], [['Criteria', 'High', 'Low'], ['Grammar', 'c', 'd']]);
    expect(levelsOf(designer)).toEqual([['High (2)', 2], ['Low (1)', 1]]);
    expect(designer.criteria.map(row => row.title)).toEqual(['Content', 'Grammar']);
  });
});

describe('the earlier refusals keep their messages', () => {
  test('no level columns', async () => {
    expect((await refusal([['Content', 'text']])).message).toContain('could not detect level columns');
  });
  test('no criteria rows, even when the points are missing too', async () => {
    expect((await refusal([['Criteria', 'Excellent', 'Good']])).message).toContain('could not detect any criteria rows');
  });
});

describe('over HTTP', () => {
  let token, assignment;
  const EXISTING = { totalPoints: 100, criteria: [{ id: 'c1', name: 'Ideas', weight: 100,
    levels: [{ title: 'High', score: 2, description: 'Strong' }, { title: 'Low', score: 1, description: 'Weak' }] }] };
  beforeAll(connectInMemoryMongo);
  afterAll(disconnectInMemoryMongo);
  beforeEach(async () => {
    await clearDatabase(); jest.clearAllMocks(); await seedTestPlans();
    const teacher = await User.create({ firebaseUid: crypto.randomUUID(), email: 'teacher@example.com', role: 'teacher' });
    token = signTestJwt({ id: teacher._id, role: 'teacher', firebaseUid: teacher.firebaseUid });
    const klass = await Class.create({ name: '9B', teacher: teacher._id, joinCode: `J${crypto.randomUUID().slice(0, 8)}` });
    assignment = await Assignment.create({ title: 'River essay', class: klass._id, teacher: teacher._id, resourceType: 'essay', rubrics: EXISTING });
  });
  const post = (url, buffer) => request(app).post(url).set({ Authorization: `Bearer ${token}` }).attach('file', buffer, 'rubric.docx');
  const storedLevels = async () => (await Assignment.findById(assignment._id).lean()).rubrics.criteria[0].levels.map(level => [level.title, level.score]);
  const UNSCORED = [['Criteria', 'Excellent', 'Good', 'Poor'], ...body(3)];
  const SCORED = [['Criteria', 'Excellent (4)', 'Good (3)', 'Poor (1)'], ...body(3)];

  test('the import used by the class and essay pages answers 422 with the message, without an AI call', async () => {
    const res = await post('/api/rubrics/parse-template', await word(UNSCORED));
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ success: false, message: MESSAGE });
    expect(completeRubric).not.toHaveBeenCalled();
  });

  test('the Edit assignment import answers 422 with the message and keeps the current rubric', async () => {
    const res = await post(`/api/assignments/${assignment._id}/rubric-file`, await word(UNSCORED));
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ success: false, message: MESSAGE });
    expect(await storedLevels()).toEqual([['High', 2], ['Low', 1]]);
  });

  test('a Word rubric with points still imports through both', async () => {
    const parsed = await post('/api/rubrics/parse-template', await word(SCORED));
    expect(parsed.status).toBe(200);
    expect(parsed.body.rubric.levels).toEqual([{ name: 'Excellent (4)', score: 4 }, { name: 'Good (3)', score: 3 }, { name: 'Poor (1)', score: 1 }]);
    const saved = await post(`/api/assignments/${assignment._id}/rubric-file`, await word(SCORED));
    expect(saved.status).toBe(200);
    expect(await storedLevels()).toEqual([['Excellent (4)', 4], ['Good (3)', 3], ['Poor (1)', 1]]);
  });
});
