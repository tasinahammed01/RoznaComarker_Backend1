'use strict';
// A rubric read from a document by the AI: the document's own marks are accepted (5 to 1, not 100 to 20), and an answer that cannot be used is
// reported as that, not as an outage. The real parser, completion service and AI gateway run; only the network answer is made up.
process.env.NODE_ENV = 'test';
process.env.OPENROUTER_API_KEY = 'mock-only';
const { parseRubricTextToJson } = require('../src/services/rubricAIParser.service');
const { convertTextToRubric, convertTableToRubric } = require('../src/services/referenceFiles/rubricConvert');
const { validateRubric, validateImportedRubric, completeRubric } = require('../src/services/rubricCompletion.service');
const { MESSAGES } = require('../src/services/docxRubricLevelRows');
const logger = require('../src/utils/logger');

const CRITERIA = ['TASK RESPONSE', 'ORGANIZATION', 'GRAMMAR', 'VOCABULARY'];
const rubric = (marks = [5, 4, 3, 2, 1], { weight = 0, titles = marks.map(String) } = {}) => ({ title: 'Marking criteria', totalPoints: 100,
  levels: marks.map((maxPoints, i) => ({ title: titles[i], maxPoints })),
  criteria: CRITERIA.map(title => ({ title, weight, cells: marks.map(mark => `${title} at ${mark}`) })) });
const FAILED = 'This file could not be turned into a rubric. It is still used as background material for marking.';

const originalFetch = global.fetch;
let bodies;
const answer = (...replies) => {
  global.fetch = jest.fn(async (_url, options) => {
    const body = JSON.parse(options.body); bodies.push(body);
    const reply = replies[Math.min(bodies.length, replies.length) - 1];
    if (reply instanceof Error) throw reply;
    if (reply.status) return { ok: false, status: reply.status, headers: { get: () => null }, text: async () => '{}' };
    const { finish = 'stop', value } = reply.value ? reply : { value: reply };
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ model: body.model,
      choices: [{ finish_reason: finish, message: { content: typeof value === 'string' ? value : JSON.stringify(value) } }] }) };
  });
};
beforeEach(() => { bodies = []; for (const level of ['info', 'warn', 'error']) jest.spyOn(logger, level).mockImplementation(() => {}); });
afterEach(() => { global.fetch = originalFetch; jest.restoreAllMocks(); });
const convert = () => convertTextToRubric('MARK\n\nTASK RESPONSE\n\n5\n\nText');
const failure = () => convert().then(() => null, error => error);

test('marks 5 to 1 are accepted as they are, in one call, with equal weights the teacher is told about', async () => {
  answer(rubric());
  const { rubricDesigner, notes } = await convert();
  expect(rubricDesigner.levels).toEqual([5, 4, 3, 2, 1].map(mark => ({ title: String(mark), maxPoints: mark })));
  expect(rubricDesigner.criteria.map(row => [row.title, row.weight])).toEqual(CRITERIA.map(title => [title, 25]));
  expect(rubricDesigner.totalPoints).toBe(100);
  expect(notes).toEqual(['WEIGHTS_SET_EQUALLY']);
  expect(bodies).toHaveLength(1);
});

test('two criteria, two levels, lowest first: accepted; the document weights are kept', async () => {
  const value = rubric([1, 2]); value.criteria = value.criteria.slice(0, 2).map((row, i) => ({ ...row, weight: [70, 30][i] }));
  answer(value);
  const { rubricDesigner, notes } = await convert();
  expect(rubricDesigner.criteria.map(row => row.weight)).toEqual([70, 30]);
  expect(notes).toEqual([]);
});

test('the prompt asks for the document\'s own marks and wording; the repair request does not talk about weights', async () => {
  const bad = rubric(); bad.criteria[0].cells.pop();
  answer(bad, rubric());
  await convert();
  expect(bodies[0].messages[0].content).toMatch(/word for word[\s\S]*Never convert it to a percentage/);
  expect(bodies).toHaveLength(2);
  expect(bodies[1].messages.at(-1).content).not.toMatch(/weight/i);
});

test.each([
  ['cells that do not match the levels', () => { const value = rubric(); value.criteria[0].cells.pop(); return value; }],
  ['not JSON', () => 'Sorry, no rubric here.'],
  ['an answer cut off', () => ({ value: '{"title":"Mark', finish: 'length' })]
])('the AI answered but it cannot be used (%s): "could not be turned into a rubric", never "unavailable"', async (_name, value) => {
  answer(value());
  expect(await failure()).toEqual(expect.objectContaining({ code: 'REFERENCE_RUBRIC_CONVERSION_FAILED', message: FAILED }));
});

test.each([['a server error', { status: 503 }], ['no credits', { status: 402 }], ['too many requests', { status: 429 }], ['no connection', Object.assign(new Error('x'), { code: 'ECONNRESET' })]])(
  'a real outage (%s) is still "unavailable"', async (_name, reply) => {
    answer(reply);
    expect((await failure()).code).toBe('REFERENCE_RUBRIC_AI_UNAVAILABLE');
  });

test('a mark that is a range is refused, whatever number the AI chose for it', async () => {
  answer(rubric([5, 3], { titles: ['4-5', '3'] }));
  expect(await failure()).toEqual(expect.objectContaining({ code: 'REFERENCE_RUBRIC_CONVERSION_FAILED', message: MESSAGES.RUBRIC_MARK_UNCLEAR }));
});

test('generated rubrics keep the strict 100-point rule and their error', async () => {
  expect(validateRubric(rubric([5, 4, 3, 2, 1], { weight: 25 }))).toBeNull();
  expect(validateRubric(rubric([100, 80, 60], { weight: 25 }))).not.toBeNull();
  expect(validateImportedRubric(rubric())).not.toBeNull();
  answer(rubric([5, 4, 3, 2, 1], { weight: 25 }));
  await expect(completeRubric({ systemInstruction: 's', userPrompt: 'p' })).rejects.toMatchObject({ code: 'AI_CHAIN_EXHAUSTED', statusCode: 502 });
  answer(rubric());
  await expect(parseRubricTextToJson({ text: 'x' })).resolves.toMatchObject({ levels: [5, 4, 3, 2, 1].map(score => ({ score })) });
});

describe('convertTableToRubric', () => {
  const table = { rubricDesigner: rubric([5, 4], { weight: 25 }), levelRows: false };
  test('a readable table is used; one the AI should read gives null', async () => {
    expect((await convertTableToRubric(async () => table, { text: 'Criteria' })).notes).toEqual(['WEIGHTS_SET_EQUALLY']);
    expect(await convertTableToRubric(async () => table, { text: 'Ideas (40%)' })).toBeNull();
    expect(await convertTableToRubric(async () => ({}))).toBeNull();
    expect(await convertTableToRubric(async () => { throw new Error('busy'); })).toBeNull();
    expect(await convertTableToRubric(async () => ({ rubricDesigner: { ...table.rubricDesigner, criteria: [] } }))).toBeNull();
  });
});
