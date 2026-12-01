'use strict';
// scripts/reportRubricMarks.js: read-only totals of rubrics with equal weights or reversed level points, and of the results marked with them.
// In-memory MongoDB and made-up data. "Read-only" is checked on the real database commands and on the data, not on the script's code.
process.env.NODE_ENV = 'test';
jest.setTimeout(120000);

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { retryOnReservedPort, assertIsolatedTestDatabase } = require('./helpers/testServer');
const { reportRubricMarks, levelOrder, hasEqualWeights, numberedLeftToRight } = require('../scripts/reportRubricMarks');
const { normalizeAssignmentRubric } = require('../src/services/assignmentRubric.service');

const SCRIPT = path.resolve(__dirname, '../scripts/reportRubricMarks.js');
const SECRET = 'SECRETTEXT';
const READS = ['find', 'getMore', 'distinct', 'aggregate', 'count'];
const HOUSEKEEPING = ['hello', 'ismaster', 'ping', 'endSessions', 'killCursors', 'buildInfo'];
const id = () => new mongoose.Types.ObjectId();

let mongo, uri, commands;
const db = () => mongoose.connection.db;
const put = (name, ...docs) => db().collection(name).insertMany(docs);

/** A stored assignment or saved rubric. levels: [[title, points], ...] in column order. */
const stored = (weights, levels) => ({ totalPoints: 100, criteria: weights.map((weight, i) => ({ id: `c${i}`, name: `${SECRET} criterion ${i}`, weight,
  levels: levels.map(([title, score]) => ({ title, score, description: `${SECRET} description` })) })) });
/** The rubric copy kept with a result: made by the real marking code. */
const snapshot = (weights, levels) => JSON.parse(JSON.stringify(normalizeAssignmentRubric({ rubrics: stored(weights, levels), title: SECRET }).rubric));
const scores = weights => ({ overallScore: 43.75, criteria: weights.map((weight, i) => ({ criterionId: `c${i}`, title: SECRET, normalizedWeight: weight, weight, comment: SECRET })) });

const GOOD = [['Excellent', 3], ['Good', 2], ['Poor', 1]];
const REVERSED = [['Excellent', 1], ['Good', 2], ['Poor', 3]];
const UNKNOWN = [['Alpha', 1], ['Beta', 2], ['Gamma', 3]];
const FOUR = [25, 25, 25, 25];
const OWN = [40, 30, 20, 10];
const zero = { total: 0, equalWeights: 0, equalWeightsFourAt25: 0, levelsReversed: 0, levelsReversedNumberedFromLeft: 0, levelsCannotTell: 0, levelsCannotTellNumberedFromLeft: 0 };
const tally = values => ({ ...zero, ...values });

beforeAll(async () => {
  mongo = await retryOnReservedPort(() => MongoMemoryServer.create({ instance: { dbName: 'rubric_report_test' } }));
  uri = mongo.getUri('rubric_report_test');
  assertIsolatedTestDatabase(uri);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, monitorCommands: true });
  commands = [];
  mongoose.connection.getClient().on('commandStarted', event => commands.push(event));
});
afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });
beforeEach(async () => { await db().dropDatabase(); });

/** Everything in the database: documents, collections and indexes. */
async function everything() {
  const out = {};
  for (const { name } of (await db().listCollections().toArray()).sort((a, b) => a.name.localeCompare(b.name)))
    out[name] = { docs: await db().collection(name).find().sort({ _id: 1 }).toArray(), indexes: await db().collection(name).indexes() };
  return JSON.stringify(out);
}

/** A submission with its current result. */
async function result({ assignment = id(), weights = FOUR, levels = GOOD, audio = false, submission = true, copy = true, ...feedback } = {}) {
  const submissionId = id();
  if (submission) await put('submissions', { _id: submissionId, assignment, transcriptText: SECRET, ...(audio ? { sourceKind: 'audio' } : {}) });
  await put('submission_feedback', { submissionId, customRubricScores: scores(weights), ...(copy ? { sourceRubric: snapshot(weights, levels) } : {}),
    teacherComments: SECRET, ...feedback });
  return submissionId;
}
const essay = (rubric, extra = {}) => ({ _id: id(), title: SECRET, isActive: true, teacher: id(), class: id(), ...(rubric ? { rubrics: rubric } : {}), ...extra });

describe('rules', () => {
  test.each([
    [FOUR, true], [[34, 33, 33], true], [[17, 17, 17, 17, 16, 16], true], [[33.3333, 33.3333, 33.3334], true], [[50, 50], true],
    [[33, 34, 33], false], [OWN, false], [[25, 25, 26, 24], false], [[100], false], [[], false], [[undefined, undefined], false]
  ])('equal weights %j: %s', (weights, expected) => expect(hasEqualWeights(weights)).toBe(expected));

  test.each([
    ['best first, right points', GOOD, 'ok'], ['lowest first, right points', [['Poor', 1], ['Good', 2], ['Excellent', 3]], 'ok'],
    ['reversed', REVERSED, 'reversed'], ['lowest first, reversed', [['Poor', 3], ['Excellent', 1]], 'reversed'],
    ['numbers in the titles', [['Excellent (1)', 1], ['Poor (3)', 3]], 'reversed'],
    ['needs improvement is low', [['Meets expectations', 1], ['Needs improvement', 2]], 'reversed'],
    ['unsatisfactory is not satisfactory', [['Satisfactory', 2], ['Unsatisfactory', 1]], 'ok'],
    ['not satisfactory is low', [['Satisfactory', 2], ['Not satisfactory', 1]], 'ok'],
    ['below expectations is low', [['Below expectations', 1], ['Exceeds expectations', 2]], 'ok'],
    ['only some names known', [['Excellent', 1], ['Beta', 2], ['Poor', 3]], 'reversed'],
    ['mixed order', [['Excellent', 2], ['Good', 3], ['Poor', 1]], 'cannotTell'],
    ['same points', [['Excellent', 2], ['Poor', 2]], 'cannotTell'],
    ['unknown names', UNKNOWN, 'cannotTell'], ['names of the same rank', [['Good', 1], ['Satisfactory', 2]], 'cannotTell'],
    ['one known name', [['Excellent', 1], ['Beta', 2]], 'cannotTell'], ['no levels', [], 'cannotTell'],
    ['missing points', [['Excellent', undefined], ['Poor', 1]], 'cannotTell']
  ])('level order, %s: %s', (_name, levels, expected) =>
    expect(levelOrder(levels.map(([title, percentage]) => ({ title, percentage })))).toBe(expected));

  test('1, 2, 3 from the left is recognised after the marking code turns points into percentages', () => {
    for (const n of [2, 3, 4, 5, 6, 7]) {
      const levels = Array.from({ length: n }, (_, i) => [`L${i}`, i + 1]);
      expect(numberedLeftToRight(snapshot([100], levels).criteria[0].levels)).toBe(true);
      expect(numberedLeftToRight(snapshot([100], [...levels].reverse()).criteria[0].levels)).toBe(false);
    }
    expect(numberedLeftToRight(snapshot([100], [['A', 10], ['B', 50], ['C', 60]]).criteria[0].levels)).toBe(false);
    expect(numberedLeftToRight([])).toBe(false);
  });
});

test('an empty database: every total is 0', async () => {
  const report = await reportRubricMarks();
  expect(report.assignments.active).toEqual({ essays: 0, withoutRubric: 0, unreadableRubric: 0, rubrics: zero, rubricsWithAnAppliedReferenceFile: zero });
  expect(report.savedRubrics.archived).toEqual({ unreadableRubric: 0, rubrics: zero });
  expect(Object.values(report.results.essay.current)).toEqual([zero, zero, zero, zero]);
});

test('assignments: active and removed, old rubrics, unreadable rubrics, other types, and applied reference files', async () => {
  const withFile = essay(stored(FOUR, REVERSED));
  const fileNotApplied = essay(stored(OWN, GOOD));
  await put('assignments', withFile, fileNotApplied, essay(stored([34, 33, 33], UNKNOWN), { resourceType: 'essay' }), essay(null),
    essay(null, { rubric: JSON.stringify(stored(FOUR, GOOD)) }), essay(null, { rubric: `${SECRET} not json` }),
    essay(stored(FOUR, REVERSED), { resourceType: 'worksheet' }), essay(stored(FOUR, REVERSED), { resourceType: 'speaking' }),
    essay(stored(FOUR, [['Excellent', 5], ['Poor', 9]]), { isActive: false }));
  await put('referencefiles', { _id: id(), assignment: withFile._id, rubricAppliedAt: new Date(), text: SECRET, originalName: SECRET },
    { _id: id(), assignment: withFile._id, rubricAppliedAt: new Date(), removedAt: new Date() },
    { _id: id(), assignment: fileNotApplied._id, rubricAppliedAt: null });
  const { assignments } = await reportRubricMarks();
  expect(assignments.active).toEqual({ essays: 6, withoutRubric: 1, unreadableRubric: 1,
    rubrics: tally({ total: 4, equalWeights: 3, equalWeightsFourAt25: 2, levelsReversed: 1, levelsReversedNumberedFromLeft: 1, levelsCannotTell: 1, levelsCannotTellNumberedFromLeft: 1 }),
    rubricsWithAnAppliedReferenceFile: tally({ total: 1, equalWeights: 1, equalWeightsFourAt25: 1, levelsReversed: 1, levelsReversedNumberedFromLeft: 1 }) });
  expect(assignments.removed).toEqual({ essays: 1, withoutRubric: 0, unreadableRubric: 0, rubricsWithAnAppliedReferenceFile: zero,
    rubrics: tally({ total: 1, equalWeights: 1, equalWeightsFourAt25: 1, levelsReversed: 1 }) });
});

test('one reversed criterion is enough to count the rubric', async () => {
  const rubric = stored(OWN, GOOD);
  rubric.criteria[3].levels = REVERSED.map(([title, score]) => ({ title, score, description: 'x' }));
  await put('assignments', essay(rubric));
  expect((await reportRubricMarks()).assignments.active.rubrics).toEqual(tally({ total: 1, levelsReversed: 1, levelsReversedNumberedFromLeft: 1 }));
});

test('saved rubrics: active and archived', async () => {
  await put('savedrubrics', { _id: id(), name: SECRET, isActive: true, rubricData: stored(FOUR, GOOD) }, { _id: id(), isActive: true, rubricData: { totalPoints: 100, criteria: [] } },
    { _id: id(), isActive: false, rubricData: stored(OWN, REVERSED) });
  expect((await reportRubricMarks()).savedRubrics).toEqual({
    active: { unreadableRubric: 1, rubrics: tally({ total: 1, equalWeights: 1, equalWeightsFourAt25: 1 }) },
    archived: { unreadableRubric: 0, rubrics: tally({ total: 1, levelsReversed: 1, levelsReversedNumberedFromLeft: 1 }) } });
});

describe('results', () => {
  test('each result is in one group: same rubric, changed rubric, saved by the teacher, or no copy', async () => {
    const same = essay(stored(FOUR, REVERSED));
    const changed = essay(stored(OWN, GOOD));
    const removed = essay(null);
    await put('assignments', same, changed, removed);
    await result({ assignment: same._id, levels: REVERSED });
    await result({ assignment: changed._id, levels: REVERSED });           // the rubric was replaced later: the copy still shows what was used
    await result({ assignment: removed._id });                             // the rubric was removed later
    await result({ assignment: id() });                                    // the assignment is gone
    await result({ assignment: same._id, levels: REVERSED, overriddenByTeacher: true });
    await result({ assignment: same._id, copy: false });                   // weights are known, level points are not
    await result({ assignment: changed._id, weights: OWN, levels: GOOD }); // nothing to report
    await put('submission_feedback', { submissionId: id(), overallScore: 80 }, { submissionId: id(), customRubricScores: null },
      { submissionId: id(), customRubricScores: { criteria: [] } });       // built-in marking: not counted
    const { current } = (await reportRubricMarks()).results.essay;
    const four = { equalWeights: 1, equalWeightsFourAt25: 1 };
    const reversed = { levelsReversed: 1, levelsReversedNumberedFromLeft: 1 };
    expect(current.rubricUnchanged).toEqual(tally({ total: 2, ...four, ...reversed }));
    expect(current.rubricChangedLater).toEqual(tally({ total: 3, equalWeights: 3, equalWeightsFourAt25: 3, ...reversed }));
    expect(current.savedByTeacher).toEqual(tally({ total: 1, ...four, ...reversed }));
    expect(current.noRubricCopy).toEqual(tally({ total: 1, ...four, levelsCannotTell: 1 }));
  });

  test('a change to a level name, the points or a criterion name is a changed rubric; a new assignment title is not', async () => {
    const edits = [r => r, r => { r.criteria[0].levels[0].title = 'Outstanding'; return r; }, r => { r.criteria.forEach(c => { c.levels[1].score = 1.5; }); return r; },
      r => { r.criteria[0].name = 'New name'; return r; }, r => { r.criteria[0].weight = 24; r.criteria[1].weight = 26; return r; }];
    for (const edit of edits) {
      const assignment = essay(edit(stored(FOUR, GOOD)), { title: 'A new title' });
      await put('assignments', assignment);
      await result({ assignment: assignment._id });
    }
    const { current } = (await reportRubricMarks()).results.essay;
    expect([current.rubricUnchanged.total, current.rubricChangedLater.total]).toEqual([1, 4]);
  });

  test('speaking results are separate and are compared with the saved rubric of their assignment', async () => {
    const teacher = id(); const rubric = id();
    const assignment = essay(null, { teacher, resourceType: 'speaking', speaking: { rubricRef: rubric } });
    await put('savedrubrics', { _id: rubric, teacher, name: SECRET, isActive: true, rubricData: stored(FOUR, GOOD) });
    await put('assignments', assignment);
    await result({ assignment: assignment._id, audio: true });
    await result({ assignment: assignment._id, audio: true, levels: REVERSED });
    const { results } = await reportRubricMarks();
    expect(results.speaking.current.rubricUnchanged).toEqual(tally({ total: 1, equalWeights: 1, equalWeightsFourAt25: 1 }));
    expect(results.speaking.current.rubricChangedLater.levelsReversed).toBe(1);
    expect(results.essay.current.rubricUnchanged.total + results.essay.current.rubricChangedLater.total).toBe(0);
  });

  test('speaking: an archived rubric, a rubric of another teacher or no rubric means the built-in default, as in marking', async () => {
    const { resolveSpeakingRubric, DEFAULT_RUBRIC } = require('../src/services/audio/speakingRubric');
    const weights = DEFAULT_RUBRIC.criteria.map(criterion => criterion.weight);
    const copy = JSON.parse(JSON.stringify(normalizeAssignmentRubric({ rubrics: DEFAULT_RUBRIC }).rubric));
    const teacher = id(); const archived = id(); const others = id();
    await put('savedrubrics', { _id: archived, teacher, isActive: false, rubricData: stored(FOUR, GOOD) }, { _id: others, teacher: id(), isActive: true, rubricData: stored(FOUR, GOOD) });
    for (const rubricRef of [archived, others, null]) {
      const assignment = essay(null, { teacher, resourceType: 'speaking', speaking: { rubricRef } });
      expect((await resolveSpeakingRubric(assignment)).source).toBe('default');
      await put('assignments', assignment);
      await result({ assignment: assignment._id, audio: true, weights, sourceRubric: copy });
    }
    expect((await reportRubricMarks()).results.speaking.current.rubricUnchanged).toEqual(tally({ total: 3 }));
  });

  test('a result whose submission is gone is counted as unknown', async () => {
    await result({ submission: false });
    const { results } = await reportRubricMarks();
    expect(results.unknownType.current.rubricChangedLater).toEqual(tally({ total: 1, equalWeights: 1, equalWeightsFourAt25: 1 }));
  });

  test('older drafts use the copy kept with each draft', async () => {
    const assignment = essay(stored(OWN, GOOD));
    await put('assignments', assignment);
    const submissionId = await result({ assignment: assignment._id, weights: OWN, levels: GOOD });
    await put('submissionrevisions',
      { sourceSubmissionId: submissionId, assignment: assignment._id, draftNumber: 1, transcriptText: SECRET,
        feedbackSnapshot: { customRubricScores: scores(FOUR), sourceRubric: snapshot(FOUR, REVERSED), teacherComments: SECRET } },
      { sourceSubmissionId: submissionId, assignment: assignment._id, draftNumber: 2,
        feedbackSnapshot: { customRubricScores: scores(FOUR), sourceRubric: snapshot(FOUR, GOOD), overriddenByTeacher: true } },
      { sourceSubmissionId: submissionId, assignment: assignment._id, draftNumber: 3 });
    const { olderDrafts, current } = (await reportRubricMarks()).results.essay;
    expect(olderDrafts.rubricChangedLater).toEqual(tally({ total: 1, equalWeights: 1, equalWeightsFourAt25: 1, levelsReversed: 1, levelsReversedNumberedFromLeft: 1 }));
    expect(olderDrafts.savedByTeacher.total).toBe(1);
    expect(current.rubricUnchanged).toEqual(tally({ total: 1 }));
  });

  test('every result is counted when there is more than one batch', async () => {
    const assignment = essay(stored(FOUR, GOOD));
    await put('assignments', assignment);
    const ids = Array.from({ length: 450 }, id);
    await put('submissions', ...ids.map(_id => ({ _id, assignment: assignment._id })));
    await put('submission_feedback', ...ids.map(submissionId => ({ submissionId, customRubricScores: scores(FOUR), sourceRubric: snapshot(FOUR, GOOD) })));
    expect((await reportRubricMarks()).results.essay.current.rubricUnchanged).toEqual(tally({ total: 450, equalWeights: 450, equalWeightsFourAt25: 450 }));
  });
});

async function seedEverything() {
  const assignment = essay(stored(FOUR, REVERSED));
  const speaking = essay(null, { resourceType: 'speaking', speaking: { rubricRef: id() } });
  await put('assignments', assignment, speaking);
  await put('savedrubrics', { _id: id(), name: SECRET, isActive: true, rubricData: stored(FOUR, GOOD) });
  await put('users', { _id: id(), email: `${SECRET}@example.com`, displayName: SECRET });
  const submissionId = await result({ assignment: assignment._id, levels: REVERSED });
  await result({ assignment: speaking._id, audio: true });
  await put('submissionrevisions', { sourceSubmissionId: submissionId, assignment: assignment._id, draftNumber: 1,
    feedbackSnapshot: { customRubricScores: scores(FOUR), sourceRubric: snapshot(FOUR, GOOD) } });
  return [assignment, speaking].flatMap(doc => [doc._id, doc.teacher, doc.class]).concat(submissionId).map(String);
}

describe('read-only', () => {
  test('sends only read commands, and loads no student text, comments or names', async () => {
    await seedEverything();
    const before = await everything();
    commands.length = 0;
    await reportRubricMarks();
    const sent = commands.splice(0);
    expect(sent.length).toBeGreaterThan(5);
    expect(sent.map(event => event.commandName).filter(name => !READS.includes(name) && !HOUSEKEEPING.includes(name))).toEqual([]);
    expect(sent.some(event => event.commandName === 'aggregate' && /"\$(out|merge)"/u.test(JSON.stringify(event.command.pipeline)))).toBe(false);
    // Every find names the fields it needs, and none of them holds student text, comments or personal details.
    for (const event of sent.filter(item => item.commandName === 'find')) {
      const fields = Object.keys(event.command.projection || {});
      expect([event.command.find, fields.length > 0]).toEqual([event.command.find, true]);
      expect(fields.filter(name => /transcript|comment|email|displayName|text$|^title$|^customRubricScores$|^sourceRubric$|^feedbackSnapshot$/iu.test(name))).toEqual([]);
      expect(event.command.maxTimeMS).toBeGreaterThan(0);
    }
    expect(await everything()).toBe(before);
  });
});

describe('the command', () => {
  let cwd;
  beforeEach(() => { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rubric-report-')); });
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
    expect(leaves(report).length).toBeGreaterThan(50);
    expect(leaves(report).filter(value => !Number.isInteger(value))).toEqual([]);
    expect(report.results.essay.current.rubricUnchanged.levelsReversed).toBe(1);
    expect(report.results.speaking.current.rubricChangedLater.total).toBe(1);
    expect(stdout).not.toContain(SECRET);
    for (const value of ids) expect(stdout).not.toContain(value);
    expect(await everything()).toBe(before);
  });

  test('a failure prints the error type only: never the address, the password or part of a report', async () => {
    const missing = await run({});
    expect([missing.code, missing.stdout]).toEqual([1, '']);
    expect(missing.stderr.trim()).toBe('Rubric report failed: MONGO_URI is not set');
    const bad = await run({ MONGO_URI: `mongodb://${SECRET}:${SECRET}@127.0.0.1:1/x?serverSelectionTimeoutMS=500` });
    expect([bad.code, bad.stdout]).toEqual([1, '']);
    expect(bad.stderr).toMatch(/^Rubric report failed: \w+\s*$/u);
    expect(bad.stderr).not.toContain(SECRET);
  });
});
