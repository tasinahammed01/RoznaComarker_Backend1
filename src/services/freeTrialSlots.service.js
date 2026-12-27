'use strict';
// Reserves one free-trial slot BEFORE any paid work. The browser is claimed first, then its address, the month and the day are counted with
// one conditional $inc each, so simultaneous visitors (or several server processes) can never go over a cap. A refusal gives back what it
// took. If the server dies in between, a count can only stay too HIGH, never too low. Only keyed hashes are stored.
// A start without an essay within 20 minutes is abandoned: the day and the month get the slot back, the address and the browser do not.
const crypto = require('crypto');
const { CONSENT_VERSION } = require('../config/freeTrial');
const TrialCounter = require('../models/TrialCounter');
const TrialSession = require('../models/TrialSession');
const { fail, issueToken } = require('./guestAccess.service');
const logger = require('../utils/logger');

const SESSION_MS = 20 * 60 * 1000; // how long a reserved slot may wait for its essay
const CLAIM_MS = 60 * 1000; // a start that died half-way blocks its browser for this long
const DAY_MS = 86400000;
const VISITOR_ID = /^[\w-]{20,64}$/;
// Paid file checks. An abandoned start gives its slot back, so the checks have their own ceiling: what the caps allow at most.
const CHECKS_PER_TRY = 2;

function keyed(kind, value) {
  const secret = process.env.RATE_LIMIT_HASH_SECRET || process.env.JWT_SECRET;
  if (!secret) throw fail(503, 'The free trial is not available right now.', 'TRIAL_UNAVAILABLE');
  return crypto.createHmac('sha256', secret).update(`free-trial:${kind}:${value}`).digest('hex');
}

/** The UTC day and month of `now`, and when their counts are no longer needed (two days after they end). */
function periods(now) {
  const day = now.toISOString().slice(0, 10), month = day.slice(0, 7);
  const [year, monthNumber] = month.split('-').map(Number);
  return { day, month, dayEnds: new Date(Date.parse(`${day}T00:00:00Z`) + 3 * DAY_MS), monthEnds: new Date(Date.UTC(year, monthNumber, 3)) };
}
const expired = () => fail(409, 'Your free try has ended because no essay was sent within 20 minutes. Create a free account to continue.', 'TRIAL_EXPIRED');
const full = () => fail(429, "Today's free tries are used up. Try again tomorrow or create a free account.", 'TRIAL_FULL');
const validVisitorId = value => typeof value === 'string' && VISITOR_ID.test(value);
const visitorKey = visitorId => keyed('visitor', visitorId);
const dayId = now => `day:${periods(now).day}`;
const monthId = now => `month:${periods(now).month}`;
const checkCounters = (settings, now) => [
  { id: `checks:${dayId(now)}`, cap: settings.dailyCap * CHECKS_PER_TRY, expiresAt: periods(now).dayEnds },
  { id: `checks:${monthId(now)}`, cap: settings.monthlyCap * CHECKS_PER_TRY, expiresAt: periods(now).monthEnds }];

/** Adds one to a counter only while it is below its cap. */
async function take({ id, cap, expiresAt }) {
  try { await TrialCounter.updateOne({ _id: id }, { $setOnInsert: { count: 0, expiresAt } }, { upsert: true }); }
  catch (error) { if (error?.code !== 11000) throw error; } // another visitor created it at the same moment
  return Boolean(await TrialCounter.findOneAndUpdate({ _id: id, count: { $lt: cap } }, { $inc: { count: 1 } }).lean());
}

/** Claims this browser for one start. Returns { claimId }, or { resumed } when it already holds an unused slot; throws when refused. */
async function claimVisitor(visitorKey, now) {
  const claimId = crypto.randomUUID();
  const claim = { state: 'claiming', claimId, claimedAt: now };
  try { await TrialSession.create({ _id: visitorKey, ...claim }); return { claimId }; }
  catch (error) { if (error?.code !== 11000) throw error; }

  const issued = issueToken();
  const resumed = await TrialSession.findOneAndUpdate({ _id: visitorKey, state: 'reserved', expiresAt: { $gt: now } },
    { $set: { tokenHash: issued.accessHash } }, { new: true }).lean();
  if (resumed) return { resumed: { token: issued.token, expiresAt: resumed.expiresAt } };

  // A start that died half-way: start over.
  const taken = await TrialSession.findOneAndUpdate({ _id: visitorKey, state: 'claiming', claimedAt: { $lte: new Date(now.getTime() - CLAIM_MS) } },
    { $set: claim }).lean();
  if (taken) return { claimId };
  const session = await TrialSession.findById(visitorKey).lean();
  if (session?.state === 'used') throw fail(409, 'You have already used your free try.', 'TRIAL_ALREADY_USED');
  if (session?.state === 'abandoned' || (session?.state === 'reserved' && session.expiresAt <= now)) throw expired();
  throw fail(409, 'Your free try is already starting. Please try again in a minute.', 'TRIAL_STARTING');
}

const uncount = ids => TrialCounter.updateMany({ _id: { $in: ids }, count: { $gt: 0 } }, { $inc: { count: -1 } });

/** Removes this start's own claim, then gives its counts back. If the claim cannot be removed the counts stay (too high is the safe side). */
async function giveBack(visitorKey, claimId, taken) {
  try {
    await TrialSession.deleteOne({ _id: visitorKey, claimId });
    if (taken.length) await uncount(taken);
  } catch (error) {
    logger.warn({ event: 'free_trial_slot_not_returned', errorName: error?.name || 'Error' });
  }
}

/** Gives the day and the month back the slots of starts that ended without an essay. Marking each one first gives it back once only. */
async function releaseAbandoned(now) {
  for (;;) {
    const session = await TrialSession.findOneAndUpdate({ state: 'reserved', expiresAt: { $lte: now } },
      { $set: { state: 'abandoned' }, $unset: { tokenHash: 1 } }).lean();
    if (!session) return;
    await uncount(session.counted || []);
  }
}

/** Counts one paid file check for the day and the month. False when either is used up. */
async function takeCheckOfDay({ settings, now }) {
  const [day, month] = checkCounters(settings, now);
  if (!(await take(month))) return false;
  if (await take(day)) return true;
  await uncount([month.id]);
  return false;
}

/** Counts one full check of a kept try (freeTrialFull.service.js) for the day. False when the day's are used up. */
const takeFullOfDay = ({ cap, now }) => take({ id: `full:${dayId(now)}`, cap, expiresAt: periods(now).dayEnds });
const returnFullOfDay = now => uncount([`full:${dayId(now)}`]);

/** { token, expiresAt } for one free try, or throws an error with statusCode and code. Only the hash of the token is stored. Only for a visitor who
 *  agreed (the controller refuses anyone else): that is recorded here. */
async function reserve({ visitorId, ip, settings, now = new Date() }) {
  if (!validVisitorId(visitorId)) throw fail(400, 'Please reload the page and try again.', 'TRIAL_VISITOR_INVALID');
  const { day, dayEnds, monthEnds } = periods(now);
  const key = visitorKey(visitorId);
  const ipId = `ip:${day}:${keyed(`ip:${day}`, ip)}`;

  const { claimId, resumed } = await claimVisitor(key, now);
  if (resumed) return resumed;

  const taken = [];
  try {
    if (!(await capsOpen({ settings, now }))) throw full(); // when full, this first gives back abandoned slots
    for (const step of [
      { id: ipId, cap: settings.perIpDaily, expiresAt: dayEnds, refuse: () => fail(429, 'Too many free tries from your network today. Please try again tomorrow.', 'TRIAL_ADDRESS_LIMIT') },
      { id: monthId(now), cap: settings.monthlyCap, expiresAt: monthEnds, refuse: full },
      { id: dayId(now), cap: settings.dailyCap, expiresAt: dayEnds, refuse: full }
    ]) {
      if (!(await take(step))) throw step.refuse();
      taken.push(step.id);
    }
    const { token, accessHash } = issueToken();
    const expiresAt = new Date(now.getTime() + SESSION_MS);
    const saved = await TrialSession.updateOne({ _id: key, claimId, state: 'claiming' },
      { $set: { state: 'reserved', tokenHash: accessHash, expiresAt, counted: [monthId(now), dayId(now)],
        consentAccepted: true, consentAt: now, consentVersion: CONSENT_VERSION } });
    if (!saved.matchedCount) throw fail(409, 'Your free try is already starting. Please try again in a minute.', 'TRIAL_STARTING');
    return { token, expiresAt };
  } catch (error) {
    await giveBack(key, claimId, taken);
    throw error;
  }
}

async function allBelow(limits) {
  const rows = await TrialCounter.find({ _id: { $in: limits.map(limit => limit.id) } }).lean();
  return limits.every(({ id, cap }) => (rows.find(row => row._id === id)?.count || 0) < cap);
}

/** Whether today and this month still have room for a start and a file check. Reads only, unless they are full: then it gives back abandoned slots and looks again. */
async function capsOpen({ settings, now = new Date() }) {
  const look = () => allBelow([{ id: dayId(now), cap: settings.dailyCap }, { id: monthId(now), cap: settings.monthlyCap }, ...checkCounters(settings, now)]);
  if (await look()) return true;
  await releaseAbandoned(now);
  return look();
}

/** Whether a file check is still possible today and this month. Reads only. */
const checksOpen = ({ settings, now = new Date() }) => allBelow(checkCounters(settings, now));

module.exports = { reserve, releaseAbandoned, capsOpen, checksOpen, takeCheckOfDay, takeFullOfDay, returnFullOfDay, visitorKey, validVisitorId, full, expired, CHECKS_PER_TRY };
