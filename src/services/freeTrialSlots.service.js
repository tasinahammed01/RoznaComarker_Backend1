'use strict';
// Reserves one free-trial slot BEFORE any paid work. The browser is claimed first, then its address, the month and the day are counted with
// one conditional $inc each, so simultaneous visitors (or several server processes) can never go over a cap. A refusal gives back what it
// took. If the server dies in between, a count can only stay too HIGH, never too low. Only keyed hashes are stored.
const crypto = require('crypto');
const TrialCounter = require('../models/TrialCounter');
const TrialSession = require('../models/TrialSession');
const { fail, issueToken } = require('./guestAccess.service');
const logger = require('../utils/logger');

const SESSION_MS = 2 * 60 * 60 * 1000; // how long a reserved slot may wait for its essay
const CLAIM_MS = 60 * 1000; // a start that died half-way blocks its browser for this long
const DAY_MS = 86400000;
const VISITOR_ID = /^[\w-]{20,64}$/;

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
const dayId = now => `day:${periods(now).day}`;
const monthId = now => `month:${periods(now).month}`;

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

  // An abandoned start, or a slot that expired unused: start over (this needs a new slot).
  const taken = await TrialSession.findOneAndUpdate({ _id: visitorKey, $or: [
    { state: 'claiming', claimedAt: { $lte: new Date(now.getTime() - CLAIM_MS) } }, { state: 'reserved', expiresAt: { $lte: now } }] },
  { $set: claim, $unset: { tokenHash: 1, expiresAt: 1 } }).lean();
  if (taken) return { claimId };
  if (await TrialSession.exists({ _id: visitorKey, state: 'used' })) throw fail(409, 'You have already used your free try.', 'TRIAL_ALREADY_USED');
  throw fail(409, 'Your free try is already starting. Please try again in a minute.', 'TRIAL_STARTING');
}

/** Removes this start's own claim, then gives its counts back. If the claim cannot be removed the counts stay (too high is the safe side). */
async function giveBack(visitorKey, claimId, taken) {
  try {
    await TrialSession.deleteOne({ _id: visitorKey, claimId });
    if (taken.length) await TrialCounter.updateMany({ _id: { $in: taken }, count: { $gt: 0 } }, { $inc: { count: -1 } });
  } catch (error) {
    logger.warn({ event: 'free_trial_slot_not_returned', errorName: error?.name || 'Error' });
  }
}

/** { token, expiresAt } for one free try, or throws an error with statusCode and code. Only the hash of the token is stored. */
async function reserve({ visitorId, ip, settings, now = new Date() }) {
  if (typeof visitorId !== 'string' || !VISITOR_ID.test(visitorId)) throw fail(400, 'Please reload the page and try again.', 'TRIAL_VISITOR_INVALID');
  const { day, dayEnds, monthEnds } = periods(now);
  const visitorKey = keyed('visitor', visitorId);
  const ipId = `ip:${day}:${keyed(`ip:${day}`, ip)}`;

  const { claimId, resumed } = await claimVisitor(visitorKey, now);
  if (resumed) return resumed;

  const taken = [];
  try {
    for (const step of [
      { id: ipId, cap: settings.perIpDaily, expiresAt: dayEnds, refuse: ['Too many free tries from your network today. Please try again tomorrow.', 'TRIAL_ADDRESS_LIMIT'] },
      { id: monthId(now), cap: settings.monthlyCap, expiresAt: monthEnds, refuse: ['All free tries are used for now. Please try again later.', 'TRIAL_FULL'] },
      { id: dayId(now), cap: settings.dailyCap, expiresAt: dayEnds, refuse: ['All free tries are used for now. Please try again later.', 'TRIAL_FULL'] }
    ]) {
      if (!(await take(step))) throw fail(429, ...step.refuse);
      taken.push(step.id);
    }
    const { token, accessHash } = issueToken();
    const expiresAt = new Date(now.getTime() + SESSION_MS);
    const saved = await TrialSession.updateOne({ _id: visitorKey, claimId, state: 'claiming' }, { $set: { state: 'reserved', tokenHash: accessHash, expiresAt } });
    if (!saved.matchedCount) throw fail(409, 'Your free try is already starting. Please try again in a minute.', 'TRIAL_STARTING');
    return { token, expiresAt };
  } catch (error) {
    await giveBack(visitorKey, claimId, taken);
    throw error;
  }
}

/** Whether today and this month still have room. Reads only. */
async function capsOpen({ settings, now = new Date() }) {
  const rows = await TrialCounter.find({ _id: { $in: [dayId(now), monthId(now)] } }).lean();
  const used = id => rows.find(row => row._id === id)?.count || 0;
  return used(dayId(now)) < settings.dailyCap && used(monthId(now)) < settings.monthlyCap;
}

module.exports = { reserve, capsOpen };
