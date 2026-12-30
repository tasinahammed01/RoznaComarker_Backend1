'use strict';
// "Import file" in the rubric editor with a PDF: POST /api/rubrics/parse-template. The real extraction worker, rubric conversion and AI gateway
// run; only the provider's network answer is made up. Synthetic files, in-memory MongoDB.
const crypto = require('crypto');
jest.setTimeout(60000);
process.env.JWT_SECRET = 'rubric-import-pdf-test-secret';
process.env.NODE_ENV = 'test';
process.env.OPENROUTER_API_KEY = 'mock-only';
process.env.REFERENCE_FILES_ENABLED = 'true';
process.env.SENSITIVE_RATE_LIMIT_MAX = '1000';
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { signTestJwt } = require('./helpers/auth');
const User = require('../src/models/user.model');
const { pdf } = require('./helpers/referenceFileFixtures');
const { word, levelRows, CRITERIA } = require('./helpers/rubricDocx');

const MARKS = [5, 4, 3, 2, 1];
const LINES = ['MARK TASK RESPONSE ORGANIZATION GRAMMAR VOCABULARY', ...MARKS.map(mark => `${mark} Text for this mark in every column`)];
const answer = (titles = MARKS.map(String), weight = 0) => ({ title: 'Marking criteria', totalPoints: 100, levels: MARKS.map((maxPoints, i) => ({ title: titles[i], maxPoints })),
  criteria: CRITERIA.map(title => ({ title, weight, cells: MARKS.map(mark => `${title} at ${mark}`) })) });
const originalFetch = global.fetch;
let calls;
/** The provider answers with `reply` (an object: the rubric, a number: an HTTP error). */
const provider = reply => {
  global.fetch = jest.fn(async (_url, options) => {
    const body = JSON.parse(options.body); calls.push(body);
    if (typeof reply === 'number') return { ok: false, status: reply, headers: { get: () => null }, text: async () => '{}' };
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ model: body.model,
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] }) };
  });
};
const signIn = async role => {
  const user = await User.create({ firebaseUid: crypto.randomUUID(), email: `${crypto.randomUUID()}@example.com`, role });
  return signTestJwt({ id: user._id, role, firebaseUid: user.firebaseUid });
};
const send = (token, buffer, name = 'rubric.pdf') => {
  const req = request(app).post('/api/rubrics/parse-template');
  if (token) req.set('Authorization', `Bearer ${token}`);
  return req.attach('file', buffer, name);
};
let teacher;
beforeAll(connectInMemoryMongo);
afterAll(async () => { global.fetch = originalFetch; await disconnectInMemoryMongo(); });
beforeEach(async () => { await clearDatabase(); calls = []; provider(answer()); teacher = await signIn('teacher'); });

const counts = async () => Object.fromEntries(await Promise.all((await mongoose.connection.db.listCollections().toArray())
  .map(async ({ name }) => [name, await mongoose.connection.db.collection(name).countDocuments()])));

test('a PDF gives the teacher\'s marks and criterion names in one AI call, and saves nothing', async () => {
  const before = await counts();
  const res = await send(teacher, await pdf(LINES), 'Rubric.PDF');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ success: true, rubric: { title: 'Marking criteria', totalPoints: 100, levels: MARKS.map((score, i) => ({ name: ['Excellent', 'Very Good', 'Good', 'Fair', 'Poor'][i], score })),
    criteria: CRITERIA.map(title => ({ title, weight: 25, descriptions: MARKS.map(mark => `${title} at ${mark}`) })) } });
  expect(calls).toHaveLength(1);
  expect(calls[0].messages[1].content).toContain('TASK RESPONSE ORGANIZATION');
  expect(await counts()).toEqual(before);
});

test('weights in the document are kept', async () => {
  const value = answer(); [40, 30, 20, 10].forEach((weight, i) => { value.criteria[i].weight = weight; }); provider(value);
  expect((await send(teacher, await pdf(LINES))).body.rubric.criteria.map(row => row.weight)).toEqual([40, 30, 20, 10]);
});

describe('refused PDFs: a clear reason, and no AI call', () => {
  test.each([
    ['a scan without text', () => pdf([]), 422, /looks like a scan/],
    ['a locked file', () => pdf(LINES, { userPassword: 'secret' }), 422, /password protected/],
    ['a damaged file', async () => Buffer.from('%PDF-1.4\nnot really'), 422, /could not be read/],
    ['another file named .pdf', async () => Buffer.from('plain text, not a PDF at all'), 422, /not a real PDF/],
    ['an empty file', async () => Buffer.alloc(0), 422, /empty/]
  ])('%s', async (_name, file, status, message) => {
    const res = await send(teacher, await file());
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ success: false, message: expect.stringMatching(message) });
    expect(res.body.message).not.toMatch(/background material|Word rubric|PowerPoint/);
    expect(calls).toHaveLength(0);
  });

  test.each(['rubric.pdf', 'rubric.docx', 'rubric.xlsx'])('over 10 MB: %s', async name => {
    const res = await send(teacher, Buffer.alloc(10 * 1024 * 1024 + 1, 32), name);
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ success: false, message: 'Each file must be 10 MB or smaller.' });
  });
});

describe('AI answers that cannot be used', () => {
  test('provider down: unavailable, try again', async () => {
    provider(500);
    const res = await send(teacher, await pdf(LINES));
    expect(res.status).toBe(503);
    expect(res.body.message).toBe('Rubric import is unavailable right now. Please try again in a few minutes.');
  });
  test('no rubric in the PDF', async () => {
    provider({ ...answer(), criteria: [] });
    const res = await send(teacher, await pdf(LINES));
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/couldn't find a rubric in this PDF/);
  });
  test('a mark that is a range is refused, not guessed', async () => {
    provider(answer(['4-5', '3', '2', '1', '0']));
    const res = await send(teacher, await pdf(LINES));
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/range or has more than one number/);
    expect(res.body.message).not.toMatch(/Word/);
  });
});

test('teachers only', async () => {
  const file = await pdf(LINES);
  expect((await send(null, file)).status).toBe(401);
  expect((await send(await signIn('student'), file)).status).toBe(403);
  expect(calls).toHaveLength(0);
});

test('other types are refused', async () => {
  const res = await send(teacher, Buffer.from('x'), 'rubric.txt');
  expect(res.status).toBe(400);
  expect(res.body.message).toBe('Unsupported file type. Only PDF, DOCX and XLSX rubric files are allowed.');
});

test('PDF imports share the "Use as rubric" limit of the teacher; Word imports do not count and are not stopped by it', async () => {
  const file = Buffer.from('plain text, not a PDF at all'), docx = await word(levelRows());
  const draft = token => request(app).post(`/api/reference-files/${new mongoose.Types.ObjectId()}/rubric-draft`).set('Authorization', `Bearer ${token}`).send({});
  expect((await send(teacher, docx, 'rubric.docx')).status).toBe(200);
  expect((await draft(teacher)).status).toBe(404);
  for (let i = 0; i < 9; i += 1) expect((await send(teacher, file)).status).toBe(422);
  const limited = await send(teacher, file);
  expect(limited.status).toBe(429);
  expect(limited.body.message).toBe('Too many rubric conversions. Please wait a few minutes and try again.');
  expect((await draft(teacher)).status).toBe(429);
  expect((await send(await signIn('teacher'), file)).status).toBe(422);
  const again = await send(teacher, docx, 'rubric.docx');
  expect(again.status).toBe(200);
  expect(again.body.rubric.criteria.map(row => row.title)).toEqual(CRITERIA);
  expect(calls).toHaveLength(0);
});
