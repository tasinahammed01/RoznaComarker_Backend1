'use strict';
// scripts/migrateAssignmentAiGrading.js: essays get their teacher's current profile settings, speaking gets the defaults, other types untouched,
// an assignment that already has settings is never overwritten, a second run changes nothing, profile data is kept, the dry run writes nothing,
// and the report of results an earlier profile save marked stale is read-only.
jest.setTimeout(60000);
const mongoose = require('mongoose');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { migrate, parseCliArgs } = require('../scripts/migrateAssignmentAiGrading');

const settings = (strictness, grammarSpelling = true, coherenceLogic = true) => ({ strictness, checks: { grammarSpelling, coherenceLogic, factChecking: false } });
const DEFAULTS = settings('balanced');
let db; let ids;

beforeAll(async () => { await connectInMemoryMongo(); db = mongoose.connection.db; });
afterAll(disconnectInMemoryMongo);
beforeEach(async () => {
  await clearDatabase();
  // This file writes through the raw driver (as the script does), so clear its collections directly.
  for (const name of ['users', 'assignments', 'submissionfeedbacks']) await db.collection(name).deleteMany({});
  const id = () => new mongoose.Types.ObjectId();
  ids = { custom: id(), plain: id(), missing: id(), a: {} };
  await db.collection('users').insertMany([
    { _id: ids.custom, role: 'teacher', aiConfig: { strictness: 'strict', checks: { grammarSpelling: false, coherenceLogic: true, factChecking: true } } },
    { _id: ids.plain, role: 'teacher' }
  ]);
  const rows = {
    customEssay: { teacher: ids.custom, resourceType: 'essay' },
    customNoType: { teacher: ids.custom },
    customNullType: { teacher: ids.custom, resourceType: null },
    customSpeaking: { teacher: ids.custom, resourceType: 'speaking' },
    customFlashcard: { teacher: ids.custom, resourceType: 'flashcard' },
    customWorksheet: { teacher: ids.custom, resourceType: 'worksheet' },
    customAlready: { teacher: ids.custom, resourceType: 'essay', aiGrading: settings('friendly') },
    plainEssay: { teacher: ids.plain, resourceType: 'essay' },
    deletedTeacherEssay: { teacher: ids.missing, resourceType: 'essay' },
    inactiveEssay: { teacher: ids.custom, resourceType: 'essay', isActive: false }
  };
  for (const [name, row] of Object.entries(rows)) {
    ids.a[name] = (await db.collection('assignments').insertOne({ title: name, ...row })).insertedId;
  }
  await db.collection('submissionfeedbacks').insertMany([
    { submissionId: id(), evaluationStatus: 'stale', evaluationStaleReason: 'policy', overallScore: 70 },
    { submissionId: id(), evaluationStatus: 'stale', evaluationStaleReason: 'policy', overriddenByTeacher: true },
    { submissionId: id(), evaluationStatus: 'stale', evaluationStaleReason: 'rubric' },
    { submissionId: id(), evaluationStatus: 'completed' }
  ]);
});

const grading = async name => (await db.collection('assignments').findOne({ _id: ids.a[name] })).aiGrading;

test('the command line: dry run by default; --apply needs --backup-confirmed; unknown arguments refused', () => {
  expect(parseCliArgs([])).toEqual({ apply: false, backupConfirmed: false });
  expect(() => parseCliArgs(['--apply'])).toThrow('BACKUP_CONFIRMATION_REQUIRED');
  expect(parseCliArgs(['--apply', '--backup-confirmed'])).toEqual({ apply: true, backupConfirmed: true });
  expect(() => parseCliArgs(['--force'])).toThrow('UNKNOWN_CLI_ARGUMENT');
});

test('dry run: counts only, writes nothing', async () => {
  const before = await db.collection('assignments').find().toArray();
  const report = await migrate(db);
  expect(report).toMatchObject({ dryRun: true, essayAssignmentsToFill: 6, speakingAssignmentsToFill: 1, teachers: 3, teachersWithCustomSettings: 1,
    policyStaleResults: 2, policyStaleOverriddenByTeacher: 1, deletions: 0 });
  expect(await db.collection('assignments').find().toArray()).toEqual(before);
});

test('apply: essays copy the teacher profile (fact checking off), speaking gets the defaults, other types and set ones untouched', async () => {
  const report = await migrate(db, { apply: true, backupConfirmed: true });
  expect(report).toMatchObject({ applied: true, essayFilled: 6, speakingFilled: 1, deletions: 0 });
  for (const name of ['customEssay', 'customNoType', 'customNullType', 'inactiveEssay']) expect(await grading(name)).toEqual(settings('strict', false, true));
  expect(await grading('customSpeaking')).toEqual(DEFAULTS);
  expect(await grading('plainEssay')).toEqual(DEFAULTS);
  expect(await grading('deletedTeacherEssay')).toEqual(DEFAULTS);
  expect(await grading('customAlready')).toEqual(settings('friendly'));
  expect(await grading('customFlashcard')).toBeUndefined();
  expect(await grading('customWorksheet')).toBeUndefined();
  // The profile data is kept.
  expect((await db.collection('users').findOne({ _id: ids.custom })).aiConfig).toEqual({ strictness: 'strict',
    checks: { grammarSpelling: false, coherenceLogic: true, factChecking: true } });
  // The stale results are reported, never changed.
  expect(await db.collection('submissionfeedbacks').countDocuments({ evaluationStatus: 'stale', evaluationStaleReason: 'policy' })).toBe(2);
});

test('a second run changes nothing and never overwrites settings saved in between', async () => {
  await migrate(db, { apply: true, backupConfirmed: true });
  await db.collection('assignments').updateOne({ _id: ids.a.customEssay }, { $set: { aiGrading: settings('friendly', true, false) } });
  const snapshot = await db.collection('assignments').find().toArray();
  const second = await migrate(db, { apply: true, backupConfirmed: true });
  expect(second).toMatchObject({ essayAssignmentsToFill: 0, speakingAssignmentsToFill: 0, essayFilled: 0, speakingFilled: 0 });
  expect(await db.collection('assignments').find().toArray()).toEqual(snapshot);
});

test('the migrated settings equal what the assignment graded with before (no change in grading)', async () => {
  const Assignment = require('../src/models/assignment.model');
  const service = require('../src/services/assignmentAiGrading.service');
  const before = {};
  for (const name of Object.keys(ids.a)) {
    const doc = await Assignment.findById(ids.a[name]).lean();
    const teacher = await db.collection('users').findOne({ _id: doc.teacher });
    before[name] = service.appliesTo(doc) ? service.settingsFor(doc, teacher?.aiConfig) : null;
  }
  await migrate(db, { apply: true, backupConfirmed: true });
  for (const name of Object.keys(ids.a)) {
    const doc = await Assignment.findById(ids.a[name]).lean();
    expect([name, service.appliesTo(doc) ? service.settingsFor(doc, null) : null]).toEqual([name, before[name]]);
  }
});
