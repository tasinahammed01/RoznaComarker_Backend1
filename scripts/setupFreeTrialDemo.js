'use strict';
// Makes the demo teacher, class and essay assignment of the free trial, and prints the assignment id for FREE_TRIAL_ASSIGNMENT_ID.
//   node scripts/setupFreeTrialDemo.js                  makes what is missing
//   node scripts/setupFreeTrialDemo.js --credits=300    also fills the demo teacher's credits up to 300 (bonus credits; never takes any away)
// It may run any number of times. The three records have fixed ids, so a second run finds them; nothing that exists is ever changed: when one
// of them was altered by hand, the script stops and says which. The teacher has no Firebase login, so nobody can sign in to the account, and
// the email uses the reserved domain .invalid, so no message can be delivered to anyone.
if (require.main === module) require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
const crypto = require('crypto');
const mongoose = require('mongoose');
const Assignment = require('../src/models/assignment.model');
const Class = require('../src/models/class.model');
const User = require('../src/models/user.model');
const credits = require('../src/services/credit.service');
const { normalizeAssignmentRubric } = require('../src/services/assignmentRubric.service');

const fixedId = name => new mongoose.Types.ObjectId(crypto.createHash('sha256').update(`rubrilo-free-trial-demo:${name}`).digest('hex').slice(0, 24));
const TEACHER = fixedId('teacher'), CLASS = fixedId('class'), ASSIGNMENT = fixedId('assignment');
const EMAIL = 'free-trial-demo@rubrilo.invalid';
const MAX_CREDITS = 10000;

const level = (title, score, description) => ({ title, score, description });
const criterion = (id, name, strong, good, weak) => ({ id, name, weight: 25, levels: [level('Strong', 100, strong), level('Good', 70, good), level('Needs work', 40, weak)] });
const RUBRICS = { totalPoints: 100, criteria: [
  criterion('ideas', 'Ideas', 'Clear ideas with good detail.', 'Clear ideas with some detail.', 'Ideas are hard to find or have no detail.'),
  criterion('organization', 'Organization', 'The order is easy to follow from start to end.', 'The order is mostly easy to follow.', 'The order is hard to follow.'),
  criterion('vocabulary', 'Vocabulary', 'Varied words that fit well.', 'Simple words that mostly fit.', 'Few words, or words that do not fit.'),
  criterion('language', 'Grammar and mechanics', 'Few mistakes in grammar, spelling or punctuation.', 'Some mistakes, but the meaning is clear.', 'Many mistakes that hide the meaning.')
] };

const stop = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** The record with this fixed id, made now when there is none. Two runs at the same moment end up with the same one. */
async function findOrMake(Model, _id, fields) {
  const found = await Model.findById(_id);
  if (found) return found;
  try { return await Model.create({ _id, ...fields }); }
  catch (error) {
    const other = error?.code === 11000 && await Model.findById(_id);
    if (other) return other;
    throw error;
  }
}

async function setupDemo({ credits: target } = {}) {
  if (await User.exists({ email: EMAIL, _id: { $ne: TEACHER } })) stop('DEMO_EMAIL_IN_USE', 'Another account already has the demo email address.');
  const teacher = await findOrMake(User, TEACHER, { firebaseUid: 'rubrilo-free-trial-demo', email: EMAIL, displayName: 'Free trial demo', role: 'teacher' });
  if (teacher.role !== 'teacher' || teacher.isActive === false || teacher.email !== EMAIL) stop('DEMO_TEACHER_CHANGED', 'The demo teacher exists but was changed.');

  // The join code is a long random value that is shown nowhere, so nobody can join this class.
  const klass = await findOrMake(Class, CLASS, { name: 'Free trial', teacher: TEACHER, joinCode: crypto.randomBytes(16).toString('hex') });
  if (String(klass.teacher) !== String(TEACHER) || klass.isActive === false || klass.status !== 'active' || klass.institutionId) stop('DEMO_CLASS_CHANGED', 'The demo class exists but was changed.');

  // No guest submissions and no QR token: only the trial's own address can send an essay here.
  const assignment = await findOrMake(Assignment, ASSIGNMENT, { title: 'Free trial essay', writingType: 'essay', resourceType: 'essay', class: CLASS, teacher: TEACHER,
    instructions: 'Write a short text about a topic of your choice.', rubrics: RUBRICS, allowGuestSubmission: false,
    aiGrading: { strictness: 'balanced', checks: { grammarSpelling: true, coherenceLogic: true, factChecking: false } } });
  if (String(assignment.teacher) !== String(TEACHER) || String(assignment.class) !== String(CLASS) || assignment.isActive === false
    || assignment.allowGuestSubmission || assignment.resourceType !== 'essay' || normalizeAssignmentRubric(assignment.toObject()).status !== 'valid')
    stop('DEMO_ASSIGNMENT_CHANGED', 'The demo assignment exists but was changed.');

  if (target !== undefined) await fillCredits(target);
  return { assignmentId: String(ASSIGNMENT) };
}

/** Bonus credits up to `target` in total. The key names the wallet's present version, so two runs at the same moment add them once. */
async function fillCredits(target) {
  const { wallet, availableCredits } = await credits.canRunAssessment(await User.findById(TEACHER));
  if (availableCredits >= target) return;
  await credits.addBonusCredits({ userId: TEACHER, amount: target - availableCredits, reason: 'Free trial demo credits',
    idempotencyKey: `free-trial-demo:${TEACHER}:${wallet.creditMutationVersion || 0}:${target}` });
}

function readArguments(argv) {
  const options = {};
  for (const arg of argv) {
    const value = /^--credits=(\d{1,5})$/.exec(arg)?.[1];
    if (value === undefined || Number(value) > MAX_CREDITS) stop('ARGUMENT_NOT_ACCEPTED', `Only --credits=0 to --credits=${MAX_CREDITS} is accepted.`);
    options.credits = Number(value);
  }
  return options;
}

async function report(argv) {
  const result = await setupDemo(readArguments(argv));
  process.stdout.write(`${result.assignmentId}\n`);
  return result;
}

async function main(argv = process.argv.slice(2)) {
  readArguments(argv);
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  // The credit service writes log lines; they go to stderr here so that the output is the id alone.
  console.log = (...args) => console.error(...args);
  try { await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false }); await report(argv); }
  finally { await mongoose.disconnect(); }
}
if (require.main === module) main().catch(error => { process.stderr.write(`Free trial demo setup failed: ${error.code || error.name}\n`); process.exitCode = 1; });
module.exports = { main, report, setupDemo, readArguments };
