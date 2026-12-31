#!/usr/bin/env node
'use strict';
// How each teacher's storage changes when uploads are checked against the real files (services/ownedStorage.service.js), and whose students
// could then no longer hand in work. Run it on the server BEFORE that release: files saved without a size are measured on the server's disk.
//   npm run report:teacher-storage              the teachers who need attention, and the totals
//   npm run report:teacher-storage -- --all     every teacher
//   npm run report:teacher-storage -- --json    the same as JSON
// Reads only: nothing is written to the database or the disk. It prints account ids and numbers, never a name, an email or a file name.
const path = require('path');
if (require.main === module) require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });   // tests never load .env
const mongoose = require('mongoose');

const ARGUMENTS = ['--all', '--json'];
const MB = 1024 * 1024;
/** With less room than this, a hand-in of a few photos can already be refused. */
const NEARLY_FULL_MB = 20;
const round = (value) => Math.round(value * 100) / 100;

/** The plan the server last stored for this user. ensureActivePlan is not used: it can write. */
async function storedPlan(user, { Plan, PlanEntitlement, free }, now) {
  const term = await PlanEntitlement.findOne({ userId: user._id, status: 'active', startsAt: { $lte: now }, $or: [{ endsAt: null }, { endsAt: { $gt: now } }] })
    .sort({ startsAt: -1 }).select('planId').lean();
  if (term) return await Plan.findById(term.planId).lean() || free;
  const plan = user.plan && !(user.planExpiresAt && user.planExpiresAt <= now) ? await Plan.findById(user.plan).lean() : null;
  return plan?.isActive ? plan : free;
}

/** What the account page showed before: no earlier drafts, class banners or older uploads, and kept free tries counted for the demo teacher too. */
async function shownBefore(userId, { Class, Submission, AudioRecording, File }) {
  const classes = await Class.find({ teacher: userId }).distinct('_id');
  const submissions = classes.length ? await Submission.find({ class: { $in: classes } }).select('file files +audioRecording').lean() : [];
  const recordings = submissions.map((item) => item.audioRecording).filter(Boolean);
  const audio = recordings.length ? await AudioRecording.find({ _id: { $in: recordings } }).distinct('audioFileId') : [];
  const ids = [...submissions.flatMap((item) => [item.file, ...(item.files || [])]).filter(Boolean), ...audio];
  const files = await File.find({ $or: [{ uploadedBy: userId }, { _id: { $in: ids } }], sourceFileId: { $exists: false } }).select('sizeBytes').lean();
  return files.reduce((sum, file) => sum + (Number(file.sizeBytes) || 0), 0);
}

async function collect({ now = new Date() } = {}) {
  const models = { Plan: require('../src/models/Plan'), PlanEntitlement: require('../src/models/PlanEntitlement'), Class: require('../src/models/class.model'),
    Submission: require('../src/models/Submission'), AudioRecording: require('../src/models/AudioRecording'), File: require('../src/models/File') };
  const User = require('../src/models/user.model'), Membership = require('../src/models/membership.model');
  const { getLimit } = require('../src/middlewares/usage.middleware');
  const { measureStorage } = require('../src/services/ownedStorage.service');
  const { withActiveStatus } = require('../src/services/classLifecycle.service');
  const free = await models.Plan.findOne({ slug: 'free', isActive: true }).lean() || await models.Plan.findOne({ name: 'Free', isActive: true }).lean();
  const limitOf = async (user) => getLimit(await storedPlan(user, { ...models, free }, now), 'storageMB');
  const fields = 'plan planExpiresAt usage.storageMB';

  const teachers = [];
  for await (const teacher of User.find({ role: 'teacher' }).select(fields).lean().cursor()) {
    const [limitMB, measured, before, classes] = [await limitOf(teacher), await measureStorage(teacher._id), await shownBefore(teacher._id, models),
      await models.Class.find(withActiveStatus({ teacher: teacher._id, isActive: true })).select('institutionId').lean()];
    const students = classes.length ? (await Membership.distinct('student', { class: { $in: classes.map((item) => item._id) }, status: 'active' })).length : 0;
    const counterMB = Number(teacher.usage?.storageMB || 0), usedMB = measured.usedBytes / MB;
    const roomMB = limitMB === null ? 0 : limitMB - usedMB;
    teachers.push({ teacherId: String(teacher._id), limitMB, enforcedBeforeMB: round(counterMB), shownBeforeMB: round(before / MB), newMB: round(usedMB), roomMB: round(roomMB),
      state: limitMB === null ? 'no limit found' : roomMB <= 0 ? 'full' : roomMB < NEARLY_FULL_MB ? 'nearly full' : 'ok',
      fullBefore: limitMB !== null && counterMB >= limitMB, activeClasses: classes.length, institutionClasses: classes.filter((item) => item.institutionId).length,
      activeStudents: students, unmeasuredFiles: measured.unmeasured });
  }
  // Until now a student's hand-in was checked against the student's own counter.
  let studentsFullBefore = 0;
  for await (const student of User.find({ role: 'student', 'usage.storageMB': { $gt: 0 } }).select(fields).lean().cursor()) {
    const limit = await limitOf(student);
    if (limit !== null && Number(student.usage.storageMB) >= limit) studentsFullBefore += 1;
  }
  const full = teachers.filter((item) => item.state === 'full' || item.state === 'no limit found');
  const sum = (list, key) => list.reduce((total, item) => total + item[key], 0);
  teachers.sort((a, b) => a.roomMB - b.roomMB);
  return { teachers, totals: { teachers: teachers.length, newlyFull: full.filter((item) => !item.fullBefore).length, fullBeforeAndAfter: full.filter((item) => item.fullBefore).length,
    noLongerFull: teachers.filter((item) => item.fullBefore && !full.includes(item)).length, nearlyFull: teachers.filter((item) => item.state === 'nearly full').length,
    teachersWhoseStudentsAreBlocked: full.filter((item) => item.activeStudents).length, blockedStudentPlaces: sum(full, 'activeStudents'),
    studentsBlockedBefore: studentsFullBefore, unmeasuredFiles: sum(teachers, 'unmeasuredFiles') } };
}

function print({ teachers, totals }, all, output) {
  output.log('Teacher storage: before and after (nothing was changed)');
  output.log(`  Teachers: ${totals.teachers}`);
  output.log(`  Become full: ${totals.newlyFull}. Full before and after: ${totals.fullBeforeAndAfter}. No longer full: ${totals.noLongerFull}. Nearly full (under ${NEARLY_FULL_MB} MB left): ${totals.nearlyFull}`);
  output.log(`  Teachers whose students could NOT hand in work: ${totals.teachersWhoseStudentsAreBlocked} (${totals.blockedStudentPlaces} active student places)`);
  output.log(`  Students blocked today by their own counter, who no longer would be: ${totals.studentsBlockedBefore}`);
  if (totals.unmeasuredFiles) output.log(`  WARNING: ${totals.unmeasuredFiles} files have no stored size and are not on this machine, so they count as 0. Run this on the server that holds the uploads.`);
  const rows = all ? teachers : teachers.filter((item) => item.state !== 'ok' || item.fullBefore);
  output.log(rows.length ? `\n${all ? 'All teachers' : 'Teachers who need attention'} (MB):` : '\nNo teacher needs attention.');
  for (const item of rows) {
    const blocked = ['full', 'no limit found'].includes(item.state) && item.activeStudents ? `, STUDENTS BLOCKED: ${item.activeStudents}` : '';
    output.log(`  ${item.teacherId}  ${item.state.toUpperCase()}  limit ${item.limitMB ?? 'none'}, enforced before ${item.enforcedBeforeMB}, shown before ${item.shownBeforeMB}, new ${item.newMB}, left ${item.roomMB}`
      + `, active classes ${item.activeClasses}${item.institutionClasses ? ` (${item.institutionClasses} in an institution)` : ''}${blocked}`);
  }
}

async function run({ args = process.argv.slice(2), environment = process.env, output = console } = {}) {
  const unknown = args.find((arg) => !ARGUMENTS.includes(arg));
  if (unknown) throw Object.assign(new Error(`Unknown argument ${unknown}`), { code: 'ARGUMENT_UNKNOWN' });
  let ownsConnection = false;
  if (mongoose.connection.readyState === 0) {
    if (!environment.MONGO_URI) throw Object.assign(new Error('MONGO_URI is not set'), { code: 'MONGO_URI_MISSING' });
    await mongoose.connect(environment.MONGO_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 }); ownsConnection = true;
  }
  try {
    const report = await collect();
    if (args.includes('--json')) output.log(JSON.stringify(report, null, 2)); else print(report, args.includes('--all'), output);
    return report;
  } finally { if (ownsConnection) await mongoose.disconnect(); }
}

if (require.main === module) run().catch((error) => {
  // Messages from the database can hold addresses: only our own are shown.
  console.error(`Teacher storage report failed: ${/^(?:ARGUMENT|MONGO_URI_MISSING)/u.test(String(error?.code || '')) ? error.message : error?.name}`);
  process.exitCode = 1;
});

module.exports = { run };
