'use strict';
// Runs the free trial cleanup by hand (services/freeTrialCleanup.service.js). The server runs the same cleanup every hour by itself.
//   node scripts/cleanupFreeTrials.js           only counts what would be removed
//   node scripts/cleanupFreeTrials.js --apply   removes it
// Prints counts only.
if (require.main === module) require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
const mongoose = require('mongoose');

function readArguments(argv) {
  for (const arg of argv) if (arg !== '--apply') throw new Error(`Unknown argument: ${arg}`);
  return { dryRun: !argv.includes('--apply') };
}

async function main(argv = process.argv.slice(2)) {
  const options = readArguments(argv);
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    const report = await require('../src/services/freeTrialCleanup.service').run(options);
    process.stdout.write(`${JSON.stringify({ dryRun: options.dryRun, ...report })}\n`);
    if (report.failed) process.exitCode = 1;
  } finally { await mongoose.disconnect(); }
}
if (require.main === module) main().catch(error => { process.stderr.write(`Free trial cleanup failed: ${error.name}\n`); process.exitCode = 1; });
module.exports = { main, readArguments };
