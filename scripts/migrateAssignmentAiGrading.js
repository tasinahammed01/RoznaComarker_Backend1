'use strict';
// Gives every Writing (essay) and Speaking assignment its own AI grading settings (Assignment.aiGrading), now that they are per assignment
// instead of per teacher (User.aiConfig, the old profile tab).
// - Essay assignments get a copy of their teacher's CURRENT profile settings, which is exactly what they grade with until this runs
//   (services/assignmentAiGrading.service.js reads the profile for an essay without its own settings). Fact checking is always copied as off.
// - Speaking assignments get the defaults (Balanced, Grammar on, Coherence on): speaking never read the profile.
// - Flashcard and worksheet assignments are not touched.
// - Rerunnable: it only fills assignments that have no aiGrading yet (the filter is in every write), so a second run changes nothing and an
//   assignment saved by a teacher in between is never overwritten. The profile data (User.aiConfig) is NOT deleted.
// - Dry run by default (counts only). --apply writes; it requires --backup-confirmed.
// - Also reports, READ-ONLY, how many essay results an earlier profile save marked out of date ("stale", reason "policy"). It never changes them.
//   npm run migrate:assignment-ai-grading                       (dry run)
//   npm run migrate:assignment-ai-grading -- --apply --backup-confirmed
const mongoose = require('mongoose');
const aiGrading = require('../src/services/assignmentAiGrading.service');

const ALLOWED = new Set(['--apply', '--backup-confirmed']);
const ESSAY = { $or: [{ resourceType: 'essay' }, { resourceType: { $exists: false } }, { resourceType: null }] };
const MISSING = { aiGrading: { $exists: false } };

function parseCliArgs(argv = []) {
  if (argv.some(a => !ALLOWED.has(a)) || new Set(argv).size !== argv.length) throw new Error('UNKNOWN_CLI_ARGUMENT');
  const apply = argv.includes('--apply'); const backupConfirmed = argv.includes('--backup-confirmed');
  if (apply && !backupConfirmed) throw new Error('BACKUP_CONFIRMATION_REQUIRED');
  return { apply, backupConfirmed };
}

/** Read-only: essay results hidden as out of date by an earlier profile save (evaluationStaleReason 'policy'). */
async function policyStaleReport(db) {
  const feedback = db.collection('submissionfeedbacks');
  const [stale, overridden] = await Promise.all([
    feedback.countDocuments({ evaluationStatus: 'stale', evaluationStaleReason: 'policy' }),
    feedback.countDocuments({ evaluationStatus: 'stale', evaluationStaleReason: 'policy', overriddenByTeacher: true })
  ]);
  return { policyStaleResults: stale, policyStaleOverriddenByTeacher: overridden };
}

async function migrate(db, { apply = false, backupConfirmed = false } = {}) {
  if (apply && !backupConfirmed) throw new Error('BACKUP_CONFIRMATION_REQUIRED');
  const assignments = db.collection('assignments');
  const users = db.collection('users');
  const essayFilter = { $and: [ESSAY, MISSING] };
  const speakingFilter = { resourceType: 'speaking', ...MISSING };
  const teacherIds = await assignments.distinct('teacher', essayFilter);
  const report = { essayAssignmentsToFill: await assignments.countDocuments(essayFilter),
    speakingAssignmentsToFill: await assignments.countDocuments(speakingFilter), teachers: teacherIds.length,
    teachersWithCustomSettings: 0, ...(await policyStaleReport(db)) };
  const plan = [];
  for (const teacherId of teacherIds) {
    const teacher = teacherId ? await users.findOne({ _id: teacherId }, { projection: { aiConfig: 1 } }) : null;
    const settings = aiGrading.toStored(aiGrading.settingsFor({ resourceType: 'essay' }, teacher?.aiConfig));
    if (!aiGrading.isDefault(settings)) report.teachersWithCustomSettings += 1;
    plan.push({ teacherId, settings });
  }
  if (!apply) return { dryRun: true, ...report, deletions: 0 };

  let essayFilled = 0;
  for (const { teacherId, settings } of plan) {
    const result = await assignments.updateMany({ $and: [ESSAY, MISSING, { teacher: teacherId }] }, { $set: { aiGrading: settings } });
    essayFilled += result.modifiedCount;
  }
  const speaking = await assignments.updateMany(speakingFilter, { $set: { aiGrading: aiGrading.toStored(aiGrading.DEFAULT_AI_GRADING) } });
  return { applied: true, ...report, essayFilled, speakingFilled: speaking.modifiedCount, deletions: 0 };
}

async function main() {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    console.log(options.apply ? 'MODE=APPLY\nBACKUP_CONFIRMED=true' : 'MODE=DRY_RUN');
    require('dotenv').config({ quiet: true });
    if (!process.env.MONGO_URI) throw new Error('MONGO_URI_MISSING');
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    console.log(await migrate(mongoose.connection.db, options));
  } catch (error) { console.error(`FAIL ${error.message}`); process.exitCode = 1; }
  finally { await mongoose.disconnect(); }
}
if (require.main === module) main();
module.exports = { parseCliArgs, migrate, policyStaleReport };
