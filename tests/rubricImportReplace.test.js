'use strict';
// "Import file" over an existing rubric: level names for files that have only marks, and nothing of the old rubric is left once the teacher
// saves. The real import and both save routes; only the AI's network answer is made up. Synthetic files, in-memory MongoDB.
jest.setTimeout(60000);
process.env.JWT_SECRET = 'rubric-import-replace-secret';
process.env.NODE_ENV = 'test';
process.env.OPENROUTER_API_KEY = 'mock-only';
process.env.SENSITIVE_RATE_LIMIT_MAX = '1000';
const request = require('supertest');
const XLSX = require('xlsx');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { seedSpeaking } = require('./helpers/speakingFixtures');
const { pdf } = require('./helpers/referenceFileFixtures');
const { word, levelRows, designerCriteria, CRITERIA } = require('./helpers/rubricDocx');
const Assignment = require('../src/models/assignment.model');

const MARKS = [5, 4, 3, 2, 1], NAMES = ['Excellent', 'Very Good', 'Good', 'Fair', 'Poor'];
const excel = (titles = MARKS) => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Criteria', ...titles], ['Score', ...MARKS], ...designerCriteria().map(row => [row.title, ...row.cells])]), 'Rubric');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
};
const FILES = {
  'rubric.docx': titles => word(levelRows(titles?.map((title, i) => `${title} (${MARKS[i]})`))),
  'rubric.xlsx': async titles => excel(titles),
  'rubric.pdf': () => pdf(['MARK TASK RESPONSE ORGANIZATION GRAMMAR VOCABULARY', ...MARKS.map(mark => `${mark} Text for this mark in every column`)])
};
const originalFetch = globalThis.fetch;
let f, pdfTitles;
beforeAll(connectInMemoryMongo);
afterAll(async () => { globalThis.fetch = originalFetch; await disconnectInMemoryMongo(); });
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans(); f = await seedSpeaking(); pdfTitles = MARKS.map(String);
  globalThis.fetch = jest.fn(async (_url, options) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ model: JSON.parse(options.body).model,
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ title: 'Rubric', totalPoints: 100, levels: MARKS.map((maxPoints, i) => ({ title: pdfTitles[i], maxPoints })),
      criteria: designerCriteria().map(row => ({ ...row, weight: 0 })) }) } }] }) }));
});
const as = call => call.set('Authorization', `Bearer ${f.teacher.token}`);
const importFile = async (name, titles) => {
  const res = await as(request(app).post('/api/rubrics/parse-template')).attach('file', await FILES[name](titles), name);
  expect([res.status, res.body.message]).toEqual([200, undefined]);
  return res.body.rubric;
};
const EXPECTED = { totalPoints: 100, levels: MARKS.map((score, i) => ({ name: NAMES[i], score })),
  criteria: designerCriteria().map(({ title, weight, cells }) => ({ title, weight, descriptions: cells })) };

describe.each(Object.keys(FILES))('%s', name => {
  test('only marks: the levels get names; scores, criterion names, descriptions and weights are the file\'s', async () => {
    expect(await importFile(name)).toMatchObject(EXPECTED);
  });

  test('its own level names are kept', async () => {
    const own = ['Superb', 'Strong', 'Sound', 'Basic', 'Weak']; pdfTitles = own;
    const { levels } = await importFile(name, own);
    expect(levels).toEqual(own.map((title, i) => ({ name: name === 'rubric.docx' ? `${title} (${MARKS[i]})` : title, score: MARKS[i] })));
  });

  // The old rubric is bigger in every direction, so anything that is merged instead of replaced would be left behind.
  test.each([
    ['PATCH /assignments/:id (Edit assignment, class page)', rubrics => as(request(app).patch(`/api/assignments/${f.essay._id}`)).send({ rubrics })],
    ['PATCH /assignments/:id/rubrics (Submission page)', rubrics => as(request(app).patch(`/api/assignments/${f.essay._id}/rubrics`)).send({ rubrics })]
  ])('replaces the old rubric completely: %s', async (_route, save) => {
    const old = { totalPoints: 100, criteria: Array.from({ length: 6 }, (_, i) => ({ name: `ZEBRA criterion ${i}`, weight: [35, 25, 15, 10, 10, 5][i],
      levels: Array.from({ length: 7 }, (_l, j) => ({ title: `ZEBRA level ${j}`, score: 70 - j * 10, description: `ZEBRA text ${i}.${j}` })) })) };
    expect((await save(old)).status).toBe(200);
    expect(JSON.stringify(await Assignment.findById(f.essay._id).lean())).toContain('ZEBRA');
    const { levels, criteria } = await importFile(name);
    expect(JSON.stringify(await Assignment.findById(f.essay._id).lean())).toContain('ZEBRA');            // importing saves nothing
    expect((await save({ totalPoints: 100, criteria: criteria.map(row => ({ name: row.title, weight: row.weight,
      levels: levels.map((level, i) => ({ title: level.name, score: level.score, description: row.descriptions[i] })) })) })).status).toBe(200);
    const stored = await Assignment.findById(f.essay._id).lean();
    expect(JSON.stringify(stored)).not.toContain('ZEBRA');
    // Only the internal criterion ids may come from the old rubric: they are never shown, and they keep a renamed criterion the same criterion.
    expect(stored.rubrics.criteria.map(({ name: title, weight, levels: own }) => ({ title, weight, levels: own.map(level => [level.title, level.score, level.description]) })))
      .toEqual(designerCriteria().map(row => ({ title: row.title, weight: 25, levels: MARKS.map((mark, i) => [NAMES[i], mark, row.cells[i]]) })));
    expect(new Set(stored.rubrics.criteria.map(row => row.id)).size).toBe(CRITERIA.length);
  });
});
