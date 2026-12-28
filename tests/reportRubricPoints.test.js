'use strict';
// scripts/reportRubricPoints.js: read-only count of older results that cannot be shown on the teacher's rubric scale.
// In-memory MongoDB and made-up data. "Read-only" is checked on the real database commands and on the data.
process.env.NODE_ENV = 'test';
jest.setTimeout(120000);
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { retryOnReservedPort, assertIsolatedTestDatabase } = require('./helpers/testServer');
const { reportRubricPoints } = require('../scripts/reportRubricPoints');
const { normalizeAssignmentRubric, hashNormalizedRubric, calculateCustomRubricScore } = require('../src/services/assignmentRubric.service');
const { withRubricPoints } = require('../src/services/rubricPoints.service');
const { DEFAULT_RUBRIC } = require('../src/services/audio/speakingRubric');

const SCRIPT = path.resolve(__dirname, '../scripts/reportRubricPoints.js');
const SECRET = 'SECRETTEXT';
const READS = ['find', 'getMore', 'aggregate', 'count', 'hello', 'ismaster', 'ping', 'endSessions', 'killCursors', 'buildInfo'];
const id = () => new mongoose.Types.ObjectId();
let mongo, uri, commands;
const put = (name, ...docs) => mongoose.connection.db.collection(name).insertMany(docs);
const rubric = (points = [5, 4, 3]) => ({ totalPoints: 100, criteria: ['A', 'B'].map((name, i) => ({ id: `row-${i}`, name: `${SECRET} ${name}`, weight: 50,
  levels: points.map((score, l) => ({ title: `Level ${l}`, score, description: SECRET })) })) });
function marked(source, { saved = false, copy = true } = {}) {
  const normalized = normalizeAssignmentRubric(source);
  const scores = calculateCustomRubricScore(normalized.rubric, normalized.rubric.criteria.map(c => ({ criterionId: c.id, percentage: c.levels[1].percentage,
    levelTitle: c.levels[1].title, comment: SECRET, evidence: [] })));
  return JSON.parse(JSON.stringify({ customRubricScores: saved ? withRubricPoints(scores, source) : scores, ...(copy ? { sourceRubric: normalized.rubric } : {}),
    evaluationRubricSourceHash: hashNormalizedRubric(normalized) }));
}
async function add(assignment, feedback) {
  const submissionId = id();
  await put('submissions', { _id: submissionId, assignment, transcriptText: SECRET });
  await put('submission_feedback', { submissionId, teacherComments: SECRET, ...feedback });
  return submissionId;
}
async function everything() {
  const out = {};
  for (const { name } of (await mongoose.connection.db.listCollections().toArray()).sort((a, b) => a.name.localeCompare(b.name)))
    out[name] = [await mongoose.connection.db.collection(name).find().sort({ _id: 1 }).toArray(), await mongoose.connection.db.collection(name).indexes()];
  return JSON.stringify(out);
}

beforeAll(async () => {
  mongo = await retryOnReservedPort(() => MongoMemoryServer.create({ instance: { dbName: 'rubric_points_test' } }));
  uri = mongo.getUri('rubric_points_test');
  assertIsolatedTestDatabase(uri);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, monitorCommands: true });
  commands = [];
  mongoose.connection.getClient().on('commandStarted', event => commands.push(event));
});
afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });

/** One result of every kind. */
async function seed() {
  await mongoose.connection.db.dropDatabase();
  const teacher = id(), savedRubric = id();
  const same = id(), edited = id(), removed = id(), gone = id(), speaking = id(), ownSpeaking = id();
  await put('assignments', { _id: same, title: SECRET, rubrics: rubric() }, { _id: edited, title: SECRET, rubrics: rubric([5, 3, 1]) }, { _id: removed, title: SECRET },
    { _id: speaking, resourceType: 'speaking', teacher, speaking: {} }, { _id: ownSpeaking, resourceType: 'speaking', teacher, speaking: { rubricRef: savedRubric } });
  await put('savedrubrics', { _id: savedRubric, teacher, isActive: true, name: SECRET, rubricData: rubric([10, 6, 2]) });
  const source = { title: SECRET, rubrics: rubric() };
  const submission = await add(same, marked(source));                             // convertible
  await add(edited, marked(source, { saved: true }));                             // saved when marked: a later edit does not matter
  await add(edited, marked(source));                                              // levels changed
  await add(removed, marked(source)); await add(gone, marked(source));            // rubric removed, assignment gone
  await add(edited, marked(source, { copy: false }));                             // no rubric copy
  await add(speaking, marked({ rubrics: DEFAULT_RUBRIC }));                       // speaking, the built-in rubric: convertible
  await add(ownSpeaking, marked({ rubrics: rubric([10, 6, 2]) }));                // speaking, the teacher's saved rubric: convertible
  await add(same, { rubricScores: { GRAMMAR: { score: 20, maxScore: 25 } } });    // no teacher rubric: not counted
  await put('submissionrevisions', { sourceSubmissionId: submission, assignment: same, draftNumber: 1, feedbackSnapshot: marked(source) },
    { sourceSubmissionId: submission, assignment: edited, draftNumber: 2, feedbackSnapshot: marked(source) });
  return [same, edited, submission, teacher].map(String);
}
const EXPECTED = { current: { total: 8, savedWhenMarked: 1, convertible: 3, cannotConvert: 4, levelsChanged: 1, rubricRemoved: 2, noRubricCopy: 1 },
  olderDrafts: { total: 2, savedWhenMarked: 0, convertible: 1, cannotConvert: 1, levelsChanged: 1, rubricRemoved: 0, noRubricCopy: 0 } };

test('counts every kind once, sends only read commands, loads no student text and changes nothing', async () => {
  await seed();
  const before = await everything();
  commands.length = 0;
  expect(await reportRubricPoints()).toEqual(EXPECTED);
  const sent = commands.splice(0);
  expect(sent.length).toBeGreaterThan(4);
  expect(sent.map(event => event.commandName).filter(name => !READS.includes(name))).toEqual([]);
  for (const { command } of sent.filter(event => event.commandName === 'find'))
    expect(Object.keys(command.projection || { missing: 1 }).filter(name => /missing|transcript|comment|email|displayName/iu.test(name))).toEqual([]);
  expect(await everything()).toBe(before);
});

test('the command prints whole numbers only and changes nothing', async () => {
  const ids = await seed();
  const before = await everything();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rubric-points-'));   // an empty folder: no .env file to find
  const run = env => new Promise(resolve => {
    const child = spawn(process.execPath, [SCRIPT], { cwd, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test', ...env } });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => { stdout += c; }); child.stderr.on('data', c => { stderr += c; });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
  try {
    const { code, stdout, stderr } = await run({ MONGO_URI: uri });
    expect([code, stderr]).toEqual([0, '']);
    expect(JSON.parse(stdout)).toEqual(EXPECTED);
    expect(stdout).not.toContain(SECRET);
    for (const value of ids) expect(stdout).not.toContain(value);
    expect(await everything()).toBe(before);
    expect(await run({})).toEqual({ code: 1, stdout: '', stderr: 'Rubric points report failed: MONGO_URI is not set\n' });
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});
