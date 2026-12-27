'use strict';
// Read-only report on the free tries kept in accounts: how many can still have their whole text checked (their picture is on this server's
// disk), and how many wait for the owner's press on "Check my whole text". It only reads and prints counts: no ids, names or text.
// Run it on the server that holds the uploads; elsewhere every picture counts as missing.
//   npm run report:kept-free-tries
require('dotenv').config({ quiet: true });
const fs = require('fs');
const mongoose = require('mongoose');

const MAX_TIME_MS = 120000;

/** The counts, from the connected mongoose instance. Reads only. */
async function buildReport() {
  const File = require('../src/models/File');
  const Submission = require('../src/models/Submission');
  const TrialFullCheck = require('../src/models/TrialFullCheck');
  const TrialSession = require('../src/models/TrialSession');
  const { FULL_KEEP_VERSION } = require('../src/config/freeTrial');
  const { safeUploadPath } = require('../src/services/submissionRemoval.service');

  const kept = await TrialSession.find({ keptBy: { $exists: true }, submissionId: { $exists: true } }).select('submissionId keptBy keepConsentVersion').lean().maxTimeMS(MAX_TIME_MS);
  const submissions = await Submission.find({ _id: { $in: kept.map(item => item.submissionId) } }).select('file').lean().maxTimeMS(MAX_TIME_MS);
  const files = await File.find({ _id: { $in: submissions.map(item => item.file) } }).select('path').lean().maxTimeMS(MAX_TIME_MS);
  const checks = await TrialFullCheck.find({}).select('sourceId').lean().maxTimeMS(MAX_TIME_MS);
  const submissionById = new Map(submissions.map(item => [String(item._id), item]));
  const onDisk = new Set(files.filter(file => { const target = safeUploadPath(file.path); return target && fs.existsSync(target); }).map(file => String(file._id)));
  const checkOf = new Map(checks.map(item => [String(item._id), String(item.sourceId)]));

  const report = { kept: 0, pictureAvailable: 0, pictureMissing: 0, fullCheckStarted: 0, accountUsedItsCheckOnAnother: 0, startsByItself: 0, waitsForButton: 0 };
  for (const item of kept) {
    const submission = submissionById.get(String(item.submissionId));
    if (!submission) continue;
    report.kept += 1;
    const available = onDisk.has(String(submission.file)), checked = checkOf.get(String(item.keptBy));
    report[available ? 'pictureAvailable' : 'pictureMissing'] += 1;
    if (checked === String(item.submissionId)) report.fullCheckStarted += 1;
    else if (checked) report.accountUsedItsCheckOnAnother += 1;
    else if (available) report[item.keepConsentVersion === FULL_KEEP_VERSION ? 'startsByItself' : 'waitsForButton'] += 1;
  }
  return report;
}

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('No database address is set.');
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  try { console.log(JSON.stringify(await buildReport(), null, 2)); } finally { await mongoose.disconnect(); }
}

if (require.main === module) main().catch(error => { console.error(`Report failed: ${error.name}`); process.exitCode = 1; });

module.exports = { buildReport };
