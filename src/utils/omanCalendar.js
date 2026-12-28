'use strict';
// Plan dates in Oman time (UTC+4, no daylight saving). A plan period runs to the END of its last day, and the next period starts at 00:00 the
// day after: a plan started on the 28th runs to the end of the 28th of the next month, and its credits reset on the 29th.
// The last day is the plan's start day ("anchor day"), or the month's last day when the month is shorter. The anchor day is remembered, so a
// plan started on the 31st is not moved to the 28th for good by a February.

const OMAN_OFFSET_MS = 4 * 60 * 60 * 1000;
const PERIOD_MONTHS = { monthly: 1, annual: 12 };

function omanParts(value) {
  const local = new Date(new Date(value).getTime() + OMAN_OFFSET_MS);
  return { year: local.getUTCFullYear(), month: local.getUTCMonth(), day: local.getUTCDate() };
}
const daysIn = (year, month) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
/** 00:00 Oman time on the day after this month's last plan day. `month` may be 12 or more (it carries into the next years). */
const boundary = (year, month, anchorDay) =>
  new Date(Date.UTC(year, month, Math.min(anchorDay, daysIn(year, month)) + 1) - OMAN_OFFSET_MS);

/** The month a term is counted from. A renewal of a plan started on the 31st can start on 1 March, but it is counted from February. */
function baseOf(startsAt, anchorDay) {
  const before = omanParts(new Date(startsAt).getTime() - 1);
  return boundary(before.year, before.month, anchorDay).getTime() === new Date(startsAt).getTime() ? before : omanParts(startsAt);
}

function periodEnd(startsAt, billingPeriod, anchorDay = omanParts(startsAt).day) {
  const base = baseOf(startsAt, anchorDay);
  return boundary(base.year, base.month + PERIOD_MONTHS[billingPeriod], anchorDay);
}

/** The anchor day for a term that starts when `term` ends: the same day, unless that term did not end on it (a custom end date). */
function nextAnchorDay(term) {
  const last = omanParts(new Date(term.endsAt).getTime() - 1);
  const anchorDay = term.anchorDay || omanParts(term.startsAt).day;
  return last.day === Math.min(anchorDay, daysIn(last.year, last.month)) ? anchorDay : last.day;
}

/** The credit period of a term that contains `now`, as UTC instants [start, end). Monthly for every plan; never past the end of the term. */
function creditPeriod({ startsAt, endsAt = null, anchorDay }, now = new Date()) {
  const first = new Date(startsAt); const day = anchorDay || omanParts(first).day; const base = baseOf(first, day);
  let start = first; let step = 1; let end = boundary(base.year, base.month + step, day);
  while (end <= now) { start = end; step += 1; end = boundary(base.year, base.month + step, day); }
  return { start, end: endsAt && new Date(endsAt) < end ? new Date(endsAt) : end };
}

/** Whole Oman calendar days from `now` to the last day of a term: 0 means it ends today. */
function daysToLastDay(endsAt, now = new Date()) {
  const last = omanParts(new Date(endsAt).getTime() - 1); const today = omanParts(now);
  return Math.round((Date.UTC(last.year, last.month, last.day) - Date.UTC(today.year, today.month, today.day)) / 86400000);
}

module.exports = { OMAN_OFFSET_MS, periodEnd, nextAnchorDay, creditPeriod, daysToLastDay };
