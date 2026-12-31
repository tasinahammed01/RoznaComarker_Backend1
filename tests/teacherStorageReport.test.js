'use strict';
// scripts/teacherStorageReport.js: who becomes full, whose students would be blocked, and that it writes nothing. Synthetic data only.
process.env.NODE_ENV = 'test';
jest.setTimeout(60000);
const crypto = require('crypto');
const mongoose = require('mongoose');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { fillStorage } = require('./helpers/fillStorage');
const Plan = require('../src/models/Plan');
const PlanEntitlement = require('../src/models/PlanEntitlement');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Membership = require('../src/models/membership.model');
const Submission = require('../src/models/Submission');
const { run } = require('../scripts/teacherStorageReport');

beforeAll(connectInMemoryMongo); afterAll(disconnectInMemoryMongo);
let free, paid;
beforeEach(async () => { await clearDatabase(); await seedTestPlans(); free = await Plan.findOne({ slug: 'free' }); paid = await Plan.findOne({ slug: 'starter_monthly' }); });
const person = (role, extra = {}) => User.create({ firebaseUid: crypto.randomUUID(), email: `${crypto.randomUUID()}@secret.test`, displayName: 'Secret Name', role, plan: free._id, ...extra });
/** A teacher with one class, `students` active students, and `megabytes` handed in by the first of them. */
async function teacherWith({ megabytes, students = 1, ...extra }) {
  const teacher = await person('teacher', extra);
  const klass = await Class.create({ name: 'Secret Class', teacher: teacher._id, joinCode: crypto.randomUUID() });
  const assignment = await Assignment.create({ title: 'Secret', class: klass._id, teacher: teacher._id, instructions: 'x', qrToken: crypto.randomUUID() });
  for (let index = 0; index < students; index += 1) {
    const student = await person('student');
    await Membership.create({ student: student._id, class: klass._id, status: 'active' });
    if (index) continue;
    const file = await fillStorage(student._id, megabytes, 'student');
    await Submission.create({ student: student._id, assignment: assignment._id, class: klass._id, file: file._id, files: [file._id], status: 'submitted', submittedAt: new Date(), isLate: false });
  }
  return teacher;
}
const report = async args => { const lines = []; const result = await run({ args, output: { log: line => lines.push(line) } }); return { ...result, text: lines.join('\n') }; };
const rowOf = (result, teacher) => result.teachers.find(item => item.teacherId === String(teacher._id));
const snapshot = async () => { const all = {}; for (const [name, collection] of Object.entries(mongoose.connection.collections)) { const rows = await collection.find({}).sort({ _id: 1 }).toArray(); if (rows.length) all[name] = rows; } return JSON.stringify(all); };

test('before and after, who becomes full, and whose students are blocked; nothing is written and nobody is named', async () => {
  const blocked = await teacherWith({ megabytes: 600, students: 3, usage: { storageMB: 1 } });
  const relieved = await teacherWith({ megabytes: 5, usage: { storageMB: 700 } });
  const nearly = await teacherWith({ megabytes: 490 });
  const alone = await teacherWith({ megabytes: 1 }); await fillStorage(alone._id, 800);
  await person('student', { usage: { storageMB: 500 } });
  const before = await snapshot();
  const result = await report([]);
  expect(await snapshot() === before).toBe(true);
  expect(rowOf(result, blocked)).toMatchObject({ limitMB: 500, enforcedBeforeMB: 1, shownBeforeMB: 600, newMB: 600, state: 'full', fullBefore: false, activeStudents: 3 });
  expect(rowOf(result, relieved)).toMatchObject({ enforcedBeforeMB: 700, newMB: 5, state: 'ok', fullBefore: true });
  expect(rowOf(result, nearly).state).toBe('nearly full');
  expect(result.totals).toMatchObject({ teachers: 4, newlyFull: 2, fullBeforeAndAfter: 0, noLongerFull: 1, nearlyFull: 1, teachersWhoseStudentsAreBlocked: 2, blockedStudentPlaces: 4,
    studentsBlockedBefore: 1 });
  expect(result.text).toContain('STUDENTS BLOCKED: 3');
  expect(result.text).not.toMatch(/Secret|secret\.test/u);
});

test('the limit is the plan that runs now: a paid term, and Free once a stored plan has expired', async () => {
  const onTerm = await teacherWith({ megabytes: 600 }), expired = await teacherWith({ megabytes: 600, plan: paid._id, planExpiresAt: new Date(Date.now() - 1000) });
  await PlanEntitlement.create({ userId: onTerm._id, planId: paid._id, planSlug: paid.slug, billingPeriod: 'monthly', status: 'active', source: 'admin',
    startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 86400000) });
  const result = await report(['--json']);
  expect([rowOf(result, onTerm).limitMB, rowOf(result, onTerm).state]).toEqual([2048, 'ok']);
  expect([rowOf(result, expired).limitMB, rowOf(result, expired).state]).toEqual([500, 'full']);
});

test('warns when files cannot be measured on this machine, and refuses an unknown argument', async () => {
  const teacher = await teacherWith({ megabytes: 1 });
  await require('../src/models/File').updateMany({}, { $unset: { sizeBytes: 1 } });
  const result = await report(['--all']);
  expect(rowOf(result, teacher).unmeasuredFiles).toBe(1);
  expect(result.text).toContain('WARNING: 1 files');
  await expect(run({ args: ['--apply'] })).rejects.toMatchObject({ code: 'ARGUMENT_UNKNOWN' });
});
