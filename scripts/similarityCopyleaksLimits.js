#!/usr/bin/env node
'use strict';
/**
 * The Copyleaks limits in force: the pause (after out of credits or a refused sign-in), this UTC month's credit counter and the two limits.
 *
 *   node scripts/similarityCopyleaksLimits.js                     read only: prints the state, changes nothing
 *   node scripts/similarityCopyleaksLimits.js --lift-pause        removes the pause, after you type: lift pause
 *   node scripts/similarityCopyleaksLimits.js --set-credits <n>   sets this month's counter to n (0 to 100000), after you type: set credits <n>
 *
 * The counter is the app's own safety stop by UTC calendar month (SIMILARITY_COPYLEAKS_MONTHLY_CREDITS); the account's real balance is the
 * source of truth (node scripts/similarityReportDiagnose.js --copyleaks-balance). Reads and writes only the similarityusages collection: never
 * an essay, a name or an email. Prints no key, email or connection string; errors print their name only. MONGO_URI and the limits are read
 * from the environment (or backend/.env).
 * Exit code: 0 done, 1 error or not confirmed (nothing changed), 2 usage.
 */
const path = require('path');
const { readSettings } = require('../src/services/similarity/policy');

const PROVIDER = 'copyleaks';
const PAUSE = Object.freeze({ scope: `pause:${PROVIDER}`, day: 'pause' });
const CREDITS_SCOPE = `credits:${PROVIDER}`;
const MAX_CREDITS = 100000;
const CODE = /^[a-z][a-z0-9_]{0,63}$/iu;
const USAGE = 'Usage: node scripts/similarityCopyleaksLimits.js                     (read only)\n'
  + '       node scripts/similarityCopyleaksLimits.js --lift-pause\n'
  + `       node scripts/similarityCopyleaksLimits.js --set-credits <n>   (a whole number from 0 to ${MAX_CREDITS})\n`;

const monthOf = date => date.toISOString().slice(0, 7);
const count = value => (Number.isInteger(value) && value >= 0 && value <= 10000000 ? value : null);

/** { action: 'show' | 'lift' | 'set', credits } or null (usage). */
function parse(argv) {
  if (!Array.isArray(argv)) return null;
  if (argv.length === 0) return { action: 'show' };
  if (argv.length === 1 && argv[0] === '--lift-pause') return { action: 'lift' };
  if (argv.length === 2 && argv[0] === '--set-credits' && /^\d{1,6}$/u.test(argv[1]) && Number(argv[1]) <= MAX_CREDITS) return { action: 'set', credits: Number(argv[1]) };
  return null;
}

async function stateOf(db, env, now) {
  const usages = db.collection('similarityusages');
  const pause = await usages.findOne(PAUSE, { projection: { _id: 0, pauseReason: 1, pausedUntil: 1 } });
  const month = monthOf(now);
  const counter = await usages.findOne({ scope: CREDITS_SCOPE, day: month }, { projection: { _id: 0, credits: 1 } });
  const { settings } = readSettings(env);
  const until = pause?.pausedUntil instanceof Date && Number.isFinite(pause.pausedUntil.getTime()) ? pause.pausedUntil : null;
  const creditsCounted = count(counter?.credits) ?? 0;
  return {
    pause: { active: Boolean(until && until > now), reason: typeof pause?.pauseReason === 'string' && CODE.test(pause.pauseReason) ? pause.pauseReason : null,
      pausedUntil: until ? until.toISOString() : null },
    month, creditsCounted, creditsLeftThisMonth: Math.max(0, settings.copyleaksMonthlyCredits - creditsCounted),
    limits: { SIMILARITY_COPYLEAKS_MONTHLY_CREDITS: settings.copyleaksMonthlyCredits, SIMILARITY_COPYLEAKS_MAX_CREDITS_PER_CHECK: settings.copyleaksMaxCreditsPerCheck }
  };
}

async function defaultConnect() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });   // does not override variables already set
  const uri = process.env.MONGO_URI;
  if (!uri) throw Object.assign(new Error('MONGO_URI is not set'), { name: 'ConfigurationError' });
  const mongoose = require('mongoose');
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  return { db: mongoose.connection.db, close: () => mongoose.disconnect() };
}

/** One line typed on the terminal ('' when the input ends). */
function defaultAsk(question) {
  return new Promise(resolve => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    rl.question(question, answer => { answered = true; rl.close(); resolve(answer); });
    rl.on('close', () => { if (!answered) resolve(''); });
  });
}

const print = (stdout, label, state) => stdout.write(`${label ? `${label}\n` : ''}${JSON.stringify(state, null, 2)}\n`);

async function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout, stderr = io.stderr || process.stderr, connect = io.connect || defaultConnect;
  const ask = io.ask || defaultAsk;
  const now = io.now ? io.now() : new Date();
  const command = parse(argv);
  if (!command) { stderr.write(USAGE); return 2; }
  let connection;
  try {
    connection = await connect();
    const env = io.env || process.env;
    const { db } = connection;
    const before = await stateOf(db, env, now);
    if (command.action === 'show') { print(stdout, null, before); return 0; }
    print(stdout, 'Before:', before);
    let phrase;
    if (command.action === 'lift') {
      if (!(await db.collection('similarityusages').findOne(PAUSE, { projection: { _id: 1 } }))) { stdout.write('No pause is stored; nothing to lift.\n'); return 0; }
      phrase = 'lift pause';
    } else {
      phrase = `set credits ${command.credits}`;
    }
    const answer = await ask(`Type "${phrase}" to confirm: `);
    if (typeof answer !== 'string' || answer.trim() !== phrase) { stderr.write('Not confirmed; nothing changed.\n'); return 1; }
    if (command.action === 'lift') {
      await db.collection('similarityusages').deleteOne(PAUSE);
    } else {
      await db.collection('similarityusages').updateOne({ scope: CREDITS_SCOPE, day: monthOf(now) },
        { $set: { credits: command.credits, updatedAt: now }, $setOnInsert: { createdAt: now } }, { upsert: true });
    }
    print(stdout, 'After:', await stateOf(db, env, now));
    return 0;
  } catch (error) {
    stderr.write(`Could not read or change the Copyleaks limits (${String(error?.name || 'Error').replace(/[^A-Za-z0-9_]/gu, '').slice(0, 60) || 'Error'}).\n`);
    return 1;
  } finally {
    try { await connection?.close?.(); } catch { /* nothing to report */ }
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(exitCode => { process.exit(exitCode); }).catch(() => { process.exit(1); });
}

module.exports = { main, parse, stateOf };
