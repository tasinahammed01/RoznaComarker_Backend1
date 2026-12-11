'use strict';
// scripts/reportSuggestionMessages.js: read-only totals of "What to improve" messages that write their own fix. In-memory MongoDB and
// made-up data. "Read-only" is checked on the real database commands and on the data, not on the script's code.
process.env.NODE_ENV = 'test';
jest.setTimeout(120000);

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { retryOnReservedPort, assertIsolatedTestDatabase } = require('./helpers/testServer');
const { reportSuggestionMessages, classify } = require('../scripts/reportSuggestionMessages');

const SCRIPT = path.resolve(__dirname, '../scripts/reportSuggestionMessages.js');
const SECRET = 'SECRETTEXT';
const READS = ['find', 'getMore', 'distinct', 'aggregate', 'count'];
const HOUSEKEEPING = ['hello', 'ismaster', 'ping', 'endSessions', 'killCursors', 'buildInfo'];
const id = () => new mongoose.Types.ObjectId();

let mongo, uri, commands;
const db = () => mongoose.connection.db;
const put = (name, ...docs) => db().collection(name).insertMany(docs);
const tally = values => ({ withSuggestion: 0, detectorTemplate: 0, labelFixFormat: 0, freeTextContainsFix: 0, freeTextWithoutFix: 0, noMessage: 0, ...values });
const scope = (values = {}) => ({ ai: tally(values.ai), languageTool: tally(values.languageTool), teacher: tally(values.teacher) });

beforeAll(async () => {
  mongo = await retryOnReservedPort(() => MongoMemoryServer.create({ instance: { dbName: 'suggestion_report_test' } }));
  uri = mongo.getUri('suggestion_report_test');
  assertIsolatedTestDatabase(uri);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, monitorCommands: true });
  commands = [];
  mongoose.connection.getClient().on('commandStarted', event => commands.push(event));
});
afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });
beforeEach(async () => { await db().dropDatabase(); });

async function everything() {
  const out = {};
  for (const { name } of (await db().listCollections().toArray()).sort((a, b) => a.name.localeCompare(b.name)))
    out[name] = { docs: await db().collection(name).find().sort({ _id: 1 }).toArray(), indexes: await db().collection(name).indexes() };
  return JSON.stringify(out);
}

/** Two assignments (one hides suggestions), an essay with one correction of each kind and teacher entries, and a speaking result. */
async function seedEverything() {
  const hiding = id(), open = id();
  await put('assignments', { _id: hiding, title: SECRET, hideSuggestionsFromStudents: true }, { _id: open, title: SECRET });
  const essay = { _id: id(), assignment: hiding, transcriptText: SECRET, writingCorrections: [
    { id: 'ai_1', quotedText: SECRET, suggestedText: 'Home', message: 'You wrote "home". Use a capital letter: "Home".' },
    { id: 'ai_2', quotedText: SECRET, suggestedText: 'media', message: 'Word Choice: media' },
    { id: 'ai_3', quotedText: SECRET, suggestedText: 'went', message: `Use "Went" here, ${SECRET}.` },
    { id: 'ai_4', quotedText: SECRET, suggestedText: 'an', message: `Check the article, ${SECRET}.` },
    { id: 'ai_5', quotedText: SECRET, suggestedText: 'the', message: '' },
    { id: 'ai_6', quotedText: SECRET, suggestedText: '', message: `No suggestion, ${SECRET}.` },
    { id: 'lt_7', quotedText: SECRET, suggestedText: 'their', message: 'Possible spelling mistake.' }],
  teacherAnnotations: { version: 2, entries: [
    { id: 'teacher_1', status: 'visible', value: { suggestedText: 'cats', message: `Write "cats", ${SECRET}.` } },
    { id: 'ai_4', status: 'visible', value: { suggestedText: 'a', message: 'Check the article.' } },
    { id: 'ai_5', status: 'hidden', value: { suggestedText: 'x', message: 'x' } }] } };
  const speaking = { _id: id(), assignment: open, sourceKind: 'audio', writingCorrections: [{ id: 'ai_8', suggestedText: 'on foot', message: 'We say on foot.' }] };
  await put('submissions', essay, speaking);
  return [String(hiding), String(open), String(essay._id), String(speaking._id)];
}
const EXPECTED_ESSAY = scope({ ai: { withSuggestion: 5, detectorTemplate: 1, labelFixFormat: 1, freeTextContainsFix: 1, freeTextWithoutFix: 1, noMessage: 1 },
  languageTool: { withSuggestion: 1, freeTextWithoutFix: 1 }, teacher: { withSuggestion: 2, freeTextContainsFix: 1, freeTextWithoutFix: 1 } });

describe('the totals', () => {
  test('each message is in one group; the fixed templates are the ones students get rewritten', () => {
    expect([
      { message: 'You wrote "day.I". Write "day. I".', suggestedText: 'day. I' },
      { message: 'Spelling: media', suggestedText: 'media' },
      { message: 'Use "MEDIA"  here.', suggestedText: 'media' },
      { message: 'Choose a better word.', suggestedText: 'media' },
      { message: '  ', suggestedText: 'media' },
      { message: 'Anything', suggestedText: '' }
    ].map(classify)).toEqual(['detectorTemplate', 'labelFixFormat', 'freeTextContainsFix', 'freeTextWithoutFix', 'noMessage', null]);
  });

  test('an empty database: every total is 0', async () => {
    expect(await reportSuggestionMessages()).toEqual({ assignmentsHidingSuggestions: 0, submissions: { essay: 0, speaking: 0 },
      all: { essay: scope(), speaking: scope() }, hidingSuggestions: { essay: scope(), speaking: scope() } });
  });

  test('essays and speaking, AI, LanguageTool and teacher corrections, all assignments and those hiding suggestions', async () => {
    await seedEverything();
    expect(await reportSuggestionMessages()).toEqual({ assignmentsHidingSuggestions: 1, submissions: { essay: 1, speaking: 1 },
      all: { essay: EXPECTED_ESSAY, speaking: scope({ ai: { withSuggestion: 1, freeTextContainsFix: 1 } }) },
      hidingSuggestions: { essay: EXPECTED_ESSAY, speaking: scope() } });
  });

  test('sends only read commands, every find names its fields and has a time limit, and changes nothing', async () => {
    await seedEverything();
    const before = await everything();
    commands.length = 0;
    await reportSuggestionMessages();
    const sent = commands.splice(0);
    expect(sent.map(event => event.commandName).filter(name => !READS.includes(name) && !HOUSEKEEPING.includes(name))).toEqual([]);
    for (const event of sent.filter(item => item.commandName === 'find')) {
      const fields = Object.keys(event.command.projection || {});
      expect([event.command.find, fields.length > 0]).toEqual([event.command.find, true]);
      expect(fields.filter(name => /transcript|quotedText|email|displayName|title/iu.test(name))).toEqual([]);
      expect(event.command.maxTimeMS).toBeGreaterThan(0);
    }
    expect(await everything()).toBe(before);
  });
});

describe('the command', () => {
  let cwd;
  beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'suggestion-report-')); });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));
  // An empty working folder: there is no .env file to find.
  const run = env => new Promise(resolve => {
    const child = spawn(process.execPath, [SCRIPT], { cwd, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test', ...env } });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });

  test('prints totals only (whole numbers), changes nothing and exits', async () => {
    const ids = await seedEverything();
    const before = await everything();
    const { code, stdout, stderr } = await run({ MONGO_URI: uri });
    expect([code, stderr]).toEqual([0, '']);
    const report = JSON.parse(stdout);
    const leaves = value => (value && typeof value === 'object' ? Object.values(value).flatMap(leaves) : [value]);
    expect(leaves(report).filter(value => !Number.isInteger(value))).toEqual([]);
    expect(report.hidingSuggestions.essay).toEqual(EXPECTED_ESSAY);
    for (const text of [SECRET, 'media', 'Home', ...ids]) expect(stdout).not.toContain(text);
    expect(await everything()).toBe(before);
  });

  test('a failure prints the error type only: never the address, the password or part of a report', async () => {
    const missing = await run({});
    expect([missing.code, missing.stdout]).toEqual([1, '']);
    expect(missing.stderr.trim()).toBe('Suggestion message report failed: MONGO_URI is not set');
    const bad = await run({ MONGO_URI: `mongodb://${SECRET}:${SECRET}@127.0.0.1:1/x?serverSelectionTimeoutMS=500` });
    expect([bad.code, bad.stdout]).toEqual([1, '']);
    expect(bad.stderr).toMatch(/^Suggestion message report failed: \w+\s*$/u);
    expect(bad.stderr).not.toContain(SECRET);
  });
});
