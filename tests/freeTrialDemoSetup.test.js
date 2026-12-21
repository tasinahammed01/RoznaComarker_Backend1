'use strict';
// The free trial, commit B6: the script that makes the demo teacher, class and assignment. It may run any number of times and never changes
// anything that exists.
process.env.JWT_SECRET = 'free-trial-demo-secret';
process.env.NODE_ENV = 'test';
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const request = require('supertest');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { classWithEssay } = require('./helpers/similarityFixtures');
const { createApp } = require('./helpers/freeTrialApp');
const Assignment = require('../src/models/assignment.model');
const Class = require('../src/models/class.model');
const CreditTransaction = require('../src/models/CreditTransaction');
const CreditWallet = require('../src/models/CreditWallet');
const User = require('../src/models/user.model');
const credits = require('../src/services/credit.service');
const { normalizeAssignmentRubric } = require('../src/services/assignmentRubric.service');
const setup = require('../scripts/setupFreeTrialDemo');

jest.setTimeout(60000);
beforeAll(async () => { await connectInMemoryMongo(); await Promise.all([User, Class, Assignment, CreditTransaction, CreditWallet].map(Model => Model.init())); });
afterAll(disconnectInMemoryMongo);
beforeEach(async () => { await clearDatabase(); await seedTestPlans(); });
afterEach(() => { for (const name of ['FREE_TRIAL_ENABLED', 'FREE_TRIAL_ASSIGNMENT_ID', 'OCR_SOURCE_MODE']) delete process.env[name]; jest.restoreAllMocks(); });

async function rows() {
  const out = {};
  for (const { name } of await mongoose.connection.db.listCollections().toArray()) out[name] = await mongoose.connection.db.collection(name).find().sort({ _id: 1 }).toArray();
  return out;
}
const dump = async () => JSON.stringify(Object.entries(await rows()).filter(([, list]) => list.length).sort());
const available = async () => { const { teacher } = await Assignment.findOne().lean(); return (await credits.canRunAssessment(teacher)).availableCredits; };

test('it makes one teacher, one class and one essay that the trial accepts and that ordinary guests and students cannot reach', async () => {
  const { assignmentId } = await setup.setupDemo();
  expect([await User.countDocuments(), await Class.countDocuments(), await Assignment.countDocuments()]).toEqual([1, 1, 1]);
  const assignment = await Assignment.findById(assignmentId).lean(), klass = await Class.findById(assignment.class).lean(), teacher = await User.findById(assignment.teacher).lean();
  expect(assignment).toMatchObject({ resourceType: 'essay', allowGuestSubmission: false, isActive: true });
  expect(assignment.qrToken).toBeUndefined();
  expect(normalizeAssignmentRubric(assignment).status).toBe('valid'); // so no paid call has to write one
  expect(klass.joinCode).toMatch(/^[0-9a-f]{32}$/);
  expect([teacher.role, /\.invalid$/.test(teacher.email)]).toEqual(['teacher', true]);
  Object.assign(process.env, { FREE_TRIAL_ENABLED: 'true', FREE_TRIAL_ASSIGNMENT_ID: assignmentId, OCR_SOURCE_MODE: 'gpt_vision_exact' });
  expect((await request(createApp()).get('/api/trial/status')).body.data).toEqual({ enabled: true, available: true });
});

test('a second run, or two at the same moment, gives the same id and changes nothing', async () => {
  const [a, b] = await Promise.all([setup.setupDemo(), setup.setupDemo()]);
  expect(a).toEqual(b);
  expect([await User.countDocuments(), await Class.countDocuments(), await Assignment.countDocuments()]).toEqual([1, 1, 1]);
  const before = await dump();
  expect(await setup.setupDemo()).toEqual(a);
  expect(await dump()).toBe(before);
});

test('nothing that exists is changed: users, classes, assignments, plans and credits', async () => {
  const one = await classWithEssay({ label: 'one' }); await classWithEssay({ label: 'two' });
  await credits.canRunAssessment(one.teacher.user._id); // this teacher has a wallet
  const before = await rows();
  await setup.setupDemo({ credits: 120 });
  for (const [name, list] of Object.entries(before)) for (const row of list)
    expect([name, await mongoose.connection.db.collection(name).findOne({ _id: row._id })]).toEqual([name, row]);
  expect(await mongoose.connection.db.collection('plans').countDocuments()).toBe(before.plans.length);
});

test.each([
  ['an account that has the demo email', async () => User.create({ firebaseUid: 'someone', email: 'free-trial-demo@rubrilo.invalid', role: 'teacher' }), 'DEMO_EMAIL_IN_USE'],
  ['a demo account that is not a teacher any more', async () => { await setup.setupDemo(); await User.updateOne({}, { $set: { role: 'student' } }); }, 'DEMO_TEACHER_CHANGED'],
  ['a demo class that was archived', async () => { await setup.setupDemo(); await Class.updateOne({}, { $set: { status: 'archived' } }); }, 'DEMO_CLASS_CHANGED'],
  ['a demo assignment opened to guests', async () => { await setup.setupDemo(); await Assignment.updateOne({}, { $set: { allowGuestSubmission: true } }); }, 'DEMO_ASSIGNMENT_CHANGED'],
  ['a demo assignment without its rubric', async () => { await setup.setupDemo(); await Assignment.updateOne({}, { $unset: { rubrics: 1 } }); }, 'DEMO_ASSIGNMENT_CHANGED']
])('%s: it stops, says why and repairs nothing', async (_label, prepare, code) => {
  await prepare(); const before = await dump();
  await expect(setup.setupDemo({ credits: 900 })).rejects.toMatchObject({ code });
  expect(await dump()).toBe(before);
});

test('--credits fills the balance up to a number, once, as bonus credits, and never takes any away', async () => {
  await setup.setupDemo();
  expect(await available()).toBe(100); // the free plan of the test data
  await Promise.all([setup.setupDemo({ credits: 130 }), setup.setupDemo({ credits: 130 })]);
  expect(await available()).toBe(130);
  await setup.setupDemo({ credits: 130 }); await setup.setupDemo({ credits: 5 });
  expect(await available()).toBe(130);
  expect((await CreditWallet.findOne().lean()).bonusCredits).toBe(30);
});

describe('the command line', () => {
  test.each([[[], {}], [['--credits=300'], { credits: 300 }]])('%j is accepted', (argv, options) => expect(setup.readArguments(argv)).toEqual(options));
  test.each([[['--credits=-5']], [['--credits=abc']], [['--credits=100000']], [['--credits']], [['--force']]])('%j is refused', argv => {
    expect(() => setup.readArguments(argv)).toThrow();
  });
  test('it prints the assignment id and nothing else', async () => {
    const out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const { assignmentId } = await setup.report([]);
    const printed = out.mock.calls.map(([text]) => text).join('');
    out.mockRestore();
    expect(printed).toBe(`${assignmentId}\n`);
  });
  test('loading the scripts never reads .env', () => {
    for (const name of ['setupFreeTrialDemo.js', 'cleanupFreeTrials.js'])
      expect(fs.readFileSync(path.join(__dirname, '../scripts', name), 'utf8')).toMatch(/if \(require\.main === module\) require\('dotenv'\)/);
  });
  test('the cleanup script only reports unless it is told to apply', () => {
    const { readArguments } = require('../scripts/cleanupFreeTrials');
    expect([readArguments([]), readArguments(['--apply'])]).toEqual([{ dryRun: true }, { dryRun: false }]);
    expect(() => readArguments(['--aply'])).toThrow();
  });
});
