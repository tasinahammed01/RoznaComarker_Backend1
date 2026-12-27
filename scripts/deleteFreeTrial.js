'use strict';
// Deletes one free trial early, when its visitor asks for it by email with the date and time of the try. A trial holds no name and no email
// address, so the time is the only way to find it. The removal itself is the cleanup's (services/freeTrialCleanup.service.js).
//   node scripts/deleteFreeTrial.js --at "2026-12-20 14:05+04:00"             only reports the free tries within 10 minutes of that time
//   node scripts/deleteFreeTrial.js --at "2026-12-20 10:05" --window 3        a time without an offset is UTC
//   node scripts/deleteFreeTrial.js --at "..." --apply                        deletes it, when exactly one matches
//   node scripts/deleteFreeTrial.js --at "..." --apply --ids <id>,<id>        when more than one matches: exactly these
// A free try kept in an account is never deleted here: its owner deletes it on its page in the account.
// Prints ids, times and counts only, never a text or a file name. Either every chosen trial may be deleted, or nothing is.
if (require.main === module) require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });
const mongoose = require('mongoose');

const USAGE = 'Usage: node scripts/deleteFreeTrial.js --at "2026-12-20 14:05+04:00" [--window minutes] [--ids id,id] [--apply]';
const usage = message => Object.assign(new Error(`${message}\n${USAGE}`), { name: 'UsageError' });
const MAX_WINDOW = 1440;
const TIME = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d)(:\d\d)?(Z|[+-]\d\d:\d\d)?$/;
const ID = /^(?:[a-f\d]{24}|[a-f\d]{64})$/;

function readTime(value) {
  const [, date, time, seconds = ':00', offset = 'Z'] = TIME.exec(value) || [];
  const at = new Date(`${date}T${time}${seconds}${offset}`), day = new Date(`${date}T00:00:00Z`);
  // JavaScript reads 31 February as 3 March: a wrong date must not find somebody else's trial.
  if (Number.isNaN(at.getTime()) || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) throw usage('--at needs a date and a time, in UTC or with an offset.');
  return at;
}

/** { at, window, ids, apply }. Anything unknown, missing or given twice is refused: a typing mistake must never delete. */
function readArguments(argv) {
  const given = {};
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i];
    if (!['--at', '--window', '--ids', '--apply'].includes(name)) throw usage(`Unknown argument: ${name}`);
    if (name in given) throw usage(`${name} is given twice.`);
    given[name] = name === '--apply' ? true : argv[i += 1] ?? '';
  }
  if (!given['--at']) throw usage('--at is required.');
  const window = given['--window'] ?? '10';
  if (!/^\d{1,4}$/.test(window) || Number(window) < 1 || Number(window) > MAX_WINDOW) throw usage(`--window needs whole minutes from 1 to ${MAX_WINDOW}.`);
  const ids = '--ids' in given ? given['--ids'].split(',').map(id => id.trim()) : null;
  if (ids && !ids.every(id => ID.test(id))) throw usage('--ids needs the ids of the report, separated by commas.');
  return { at: readTime(given['--at']), window: Number(window), ids, apply: Boolean(given['--apply']) };
}

const iso = date => (date ? date.toISOString().replace(/\.\d{3}Z$/, 'Z') : '-');

/** Why this trial cannot be deleted now, or null. */
async function obstacle(session, now) {
  const Submission = require('../src/models/Submission');
  if (session.state !== 'used') return 'was never sent; the hourly cleanup removes it by itself, about two and a half hours after its start at the latest';
  if (await require('../src/services/freeTrialCleanup.service').isKept(session.submissionId)) return 'is kept in an account; only its owner can delete it, on its page in the account';
  const submission = await Submission.findById(session.submissionId).select('analysisLeaseOwner analysisLeaseExpiresAt').lean();
  const held = submission?.analysisLeaseOwner && submission.analysisLeaseExpiresAt > now; // also for a moment after the result is ready
  return held || await require('../src/services/freeTrialRun.service').tryStatus(session, now) === 'processing' ? 'is still being marked; try again in a few minutes' : null;
}

/** { text, deleted, exitCode } */
async function run({ at, window, ids, apply }, { now = new Date() } = {}) {
  const TrialSession = require('../src/models/TrialSession');
  const { removeTrials } = require('../src/services/freeTrialCleanup.service');
  const { leavePlace } = require('../src/services/freeTrialRun.service');
  const from = new Date(at.getTime() - window * 60000), to = new Date(at.getTime() + window * 60000), near = { $gte: from, $lte: to };
  const found = await TrialSession.find({ state: { $ne: 'claiming' }, $or: [{ claimedAt: near }, { submittedAt: near }] }).sort({ claimedAt: 1 }).lean();
  const trials = [], lines = [`Free try, early deletion. ${apply ? 'APPLY' : 'DRY RUN: nothing is changed.'}`, `Window: ${iso(from)} to ${iso(to)}`];
  for (const session of found.filter(item => !item.cleanedAt)) {
    const report = await removeTrials(session.submissionId ? [session] : [], { now, dryRun: true });
    trials.push({ id: String(session.submissionId || session._id), session, report, problem: await obstacle(session, now) });
  }
  const removed = found.length - trials.length;
  lines.push(`Free tries in this window: ${trials.length}`);
  for (const { id, session, report, problem } of trials) {
    lines.push(`  id ${id}  ${problem ? 'cannot be deleted now' : 'finished'}  started ${iso(session.claimedAt)}  sent ${iso(session.submittedAt)}`
      + (session.submissionId ? `  readings ${report.readings}, files ${report.files}, linked records ${report.linkedRecords}` : ''));
    if (problem) lines.push(`    This one ${problem}.`);
  }
  if (removed) lines.push(`Already removed in this window: ${removed}. One of them may be the one that is meant.`);
  const stop = message => { lines.push(message); return { text: lines.join('\n'), deleted: 0, exitCode: apply ? 1 : 0 }; };

  const unknown = (ids || []).filter(id => !trials.some(trial => trial.id === id));
  if (unknown.length) return stop(`Not in this window: ${unknown.join(', ')}. Nothing was deleted.`);
  const chosen = ids ? trials.filter(trial => ids.includes(trial.id)) : trials;
  if (!chosen.length) return stop('There is nothing to delete.');
  if (!ids && chosen.length > 1) return stop('More than one free try matches. Nothing was deleted. Use a narrower --window, or name the right one with --ids.');
  if (chosen.some(trial => trial.problem)) return stop('Nothing was deleted: see the reason above.');
  if (!apply) return stop(`Nothing was deleted. To delete ${chosen.map(trial => trial.id).join(', ')}, run the same command with --apply.`);

  const done = [], failed = [];
  for (const { id, session } of chosen) {
    const report = await removeTrials([session], { now, dryRun: false });
    if (report.failed || !report.trials) { failed.push(id); continue; }
    await leavePlace(session.submissionId);
    done.push(id);
    lines.push(`  ${id}: removed readings ${report.readings}, submissions ${report.submissions}, linked records ${report.linkedRecords}, files ${report.files}`);
  }
  if (done.length) lines.push(`Deleted ${done.length} free ${done.length === 1 ? 'try' : 'tries'}: ${done.join(', ')}. Only the mark that this browser had its try is kept.`);
  if (failed.length) lines.push(`Not completely deleted: ${failed.join(', ')}. Run the same command again.`);
  return { text: lines.join('\n'), deleted: done.length, exitCode: failed.length ? 1 : 0 };
}

async function main(argv = process.argv.slice(2)) {
  const options = readArguments(argv);
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    const { text, exitCode } = await run(options);
    process.stdout.write(`${text}\n`);
    process.exitCode = exitCode;
  } finally { await mongoose.disconnect(); }
}
if (require.main === module) main().catch(error => { process.stderr.write(`Free try deletion failed: ${error.name === 'UsageError' ? error.message : error.name}\n`); process.exitCode = 1; });
module.exports = { main, readArguments, run };
