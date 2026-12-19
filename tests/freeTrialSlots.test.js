'use strict';
// The free trial, commit B2: a slot is reserved before any paid work. Daily, monthly, per-address and per-browser limits are counted in
// MongoDB with atomic updates, so simultaneous visitors can never go over a cap. Nothing here reads an image or calls a provider.
process.env.JWT_SECRET = 'free-trial-slots-secret';
process.env.NODE_ENV = 'test';
const crypto = require('crypto');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const slots = require('../src/services/freeTrialSlots.service');
const { hash } = require('../src/services/guestAccess.service');
const TrialCounter = require('../src/models/TrialCounter');
const TrialSession = require('../src/models/TrialSession');

jest.setTimeout(60000);
beforeAll(connectInMemoryMongo);
afterAll(disconnectInMemoryMongo);
beforeEach(clearDatabase);
afterEach(() => jest.restoreAllMocks());

const LIMITS = { dailyCap: 10, monthlyCap: 300, perIpDaily: 3 };
const DAY = new Date('2026-12-19T10:00:00Z');
const visitor = () => crypto.randomUUID();
let ipSeq = 0;
const reserve = (extra = {}) => slots.reserve({ visitorId: visitor(), ip: `synthetic-address-${++ipSeq}`, settings: LIMITS, now: DAY, ...extra });
const codeOf = promise => promise.then(() => 'ok', error => error.code);
const count = async id => (await TrialCounter.findById(id).lean())?.count ?? 0;
const ipTotal = async () => (await TrialCounter.find({ _id: /^ip:/ }).lean()).reduce((sum, row) => sum + row.count, 0);
const tally = codes => codes.reduce((all, code) => ({ ...all, [code]: (all[code] || 0) + 1 }), {});

describe('daily and monthly caps', () => {
  test('20 visitors at the same moment with a cap of 5: never more than 5, and the counts say what was given', async () => {
    const settings = { ...LIMITS, dailyCap: 5 };
    const codes = await Promise.all(Array.from({ length: 20 }, () => codeOf(reserve({ settings }))));
    expect(tally(codes)).toEqual({ ok: 5, TRIAL_FULL: 15 });
    expect(await count('day:2026-12-19')).toBe(5);
    expect(await count('month:2026-12')).toBe(5);
    // A refused visitor keeps nothing: they can come back tomorrow, and their address is not charged.
    expect(await TrialSession.countDocuments()).toBe(5);
    expect(await ipTotal()).toBe(5);
  });
  test('the monthly cap holds on another day of the same month and opens in the next month', async () => {
    const settings = { ...LIMITS, monthlyCap: 2 };
    await reserve({ settings });
    await reserve({ settings, now: new Date('2026-12-20T10:00:00Z') });
    await TrialSession.updateMany({}, { $set: { state: 'used' } }); // an unused start would give its place back
    expect(await codeOf(reserve({ settings, now: new Date('2026-12-21T10:00:00Z') }))).toBe('TRIAL_FULL');
    expect(await count('day:2026-12-21')).toBe(0);
    expect(await codeOf(reserve({ settings, now: new Date('2027-01-01T00:00:00Z') }))).toBe('ok');
  });
  test('a new UTC day opens the daily cap again', async () => {
    const settings = { ...LIMITS, dailyCap: 1 };
    await reserve({ settings, now: new Date('2026-12-19T23:59:59Z') });
    expect(await codeOf(reserve({ settings, now: new Date('2026-12-19T23:59:59Z') }))).toBe('TRIAL_FULL');
    expect(await count('month:2026-12')).toBe(1);
    expect(await codeOf(reserve({ settings, now: new Date('2026-12-20T00:00:00Z') }))).toBe('ok');
  });
  test('a cap of 0 refuses everyone', async () => {
    expect(await codeOf(reserve({ settings: { ...LIMITS, dailyCap: 0 } }))).toBe('TRIAL_FULL');
  });
});

describe('per address', () => {
  test('8 browsers at one address: 3 get in that day, the others take nothing from the caps; the next day is open', async () => {
    const ip = '203.0.113.9';
    const codes = await Promise.all(Array.from({ length: 8 }, () => codeOf(reserve({ ip }))));
    expect(tally(codes)).toEqual({ ok: 3, TRIAL_ADDRESS_LIMIT: 5 });
    expect(await count('day:2026-12-19')).toBe(3);
    expect(await codeOf(reserve({ ip: '203.0.113.10' }))).toBe('ok');
    expect(await codeOf(reserve({ ip, now: new Date('2026-12-20T10:00:00Z') }))).toBe('ok');
  });
});

describe('per browser', () => {
  test('10 starts from one browser at the same moment use one slot', async () => {
    const visitorId = visitor();
    await Promise.all(Array.from({ length: 10 }, () => codeOf(reserve({ visitorId }))));
    expect(await count('day:2026-12-19')).toBe(1);
    expect(await TrialSession.countDocuments({ state: 'reserved' })).toBe(1);
  });
  test('starting again before submitting gives a new token for the same slot; the old token stops working', async () => {
    const visitorId = visitor();
    const first = await reserve({ visitorId });
    const again = await reserve({ visitorId });
    expect(again.token).not.toBe(first.token);
    expect(again.expiresAt).toEqual(first.expiresAt);
    expect(await count('day:2026-12-19')).toBe(1);
    expect((await TrialSession.findOne().select('+tokenHash').lean()).tokenHash).toBe(hash(again.token));
  });
  test('a browser that has used its try is refused, the next month too', async () => {
    const visitorId = visitor();
    await reserve({ visitorId });
    await TrialSession.updateMany({}, { $set: { state: 'used' } });
    expect(await codeOf(reserve({ visitorId }))).toBe('TRIAL_ALREADY_USED');
    expect(await codeOf(reserve({ visitorId, now: new Date('2027-01-05T10:00:00Z') }))).toBe('TRIAL_ALREADY_USED');
    expect(await count('day:2026-12-19')).toBe(1);
  });
  test('a browser that let its 20 minutes pass has had its try: it is refused, also after the slot was given back', async () => {
    const visitorId = visitor();
    const { expiresAt } = await reserve({ visitorId });
    expect(expiresAt.getTime() - DAY.getTime()).toBe(20 * 60 * 1000);
    const later = new Date(expiresAt.getTime() + 1);
    expect(await codeOf(reserve({ visitorId, now: later }))).toBe('TRIAL_EXPIRED');
    await slots.capsOpen({ settings: { ...LIMITS, dailyCap: 1 }, now: later });
    expect((await TrialSession.findOne().lean()).state).toBe('abandoned');
    expect(await codeOf(reserve({ visitorId, now: later }))).toBe('TRIAL_EXPIRED');
  });
  test('a start that died half-way blocks its browser for one minute only', async () => {
    const visitorId = visitor();
    await reserve({ visitorId });
    await TrialSession.updateMany({}, { $set: { state: 'claiming', claimedAt: DAY } });
    expect(await codeOf(reserve({ visitorId, now: new Date(DAY.getTime() + 30000) }))).toBe('TRIAL_STARTING');
    expect(await codeOf(reserve({ visitorId, now: new Date(DAY.getTime() + 61000) }))).toBe('ok');
  });
  test.each([[undefined], [''], ['short'], ['x'.repeat(65)], ['has spaces in it and more'], [{ $ne: null }], [['a'.repeat(30)]]])(
    'browser id %j is refused and counts nothing', async visitorId => {
      expect(await codeOf(slots.reserve({ visitorId, ip: '203.0.113.1', settings: LIMITS, now: DAY }))).toBe('TRIAL_VISITOR_INVALID');
      expect(await TrialCounter.countDocuments()).toBe(0);
    });
});

test('nothing that names the visitor is stored: no address, browser id or token', async () => {
  const visitorId = visitor(), ip = '203.0.113.77';
  const { token } = await reserve({ visitorId, ip });
  const stored = JSON.stringify([await TrialSession.collection.find().toArray(), await TrialCounter.collection.find().toArray()]);
  for (const secret of [visitorId, ip, token]) expect(stored).not.toContain(secret);
});

test('a database failure after the slot was counted lets nobody in and gives the slot back', async () => {
  const settings = { ...LIMITS, dailyCap: 1 };
  jest.spyOn(TrialSession, 'updateOne').mockRejectedValueOnce(new Error('synthetic database failure'));
  await expect(reserve({ settings })).rejects.toThrow('synthetic database failure');
  expect(await count('day:2026-12-19')).toBe(0);
  expect(await TrialSession.countDocuments()).toBe(0);
  const codes = await Promise.all(Array.from({ length: 3 }, () => codeOf(reserve({ settings }))));
  expect(codes.filter(code => code === 'ok')).toHaveLength(1);
});

describe('abandoned starts', () => {
  const settings = { ...LIMITS, dailyCap: 3, monthlyCap: 3 };
  const minutes = n => new Date(DAY.getTime() + n * 60 * 1000);
  const abandon = (n, extra) => Promise.all(Array.from({ length: n }, () => reserve({ settings, ...extra })));

  test('they cannot exhaust the caps: after 20 minutes their slots serve real visitors, and never more than the cap', async () => {
    await abandon(3);
    expect(await codeOf(reserve({ settings, now: minutes(19) }))).toBe('TRIAL_FULL');
    const codes = await Promise.all(Array.from({ length: 12 }, () => codeOf(reserve({ settings, now: minutes(21) }))));
    expect(codes.filter(code => code === 'ok').length).toBeGreaterThan(0);
    expect(codes.filter(code => code === 'ok').length).toBeLessThanOrEqual(3);
    // Whoever was refused while the slots were being given back can try again: in the end exactly 3 places are taken.
    for (let i = 0; i < 4; i += 1) await codeOf(reserve({ settings, now: minutes(21) }));
    expect(await count('day:2026-12-19')).toBe(3);
    expect(await count('month:2026-12')).toBe(3);
    expect(await TrialSession.countDocuments({ state: 'reserved' })).toBe(3);
    expect(await TrialSession.countDocuments({ state: 'abandoned' })).toBe(3);
  });
  test('a try that was used is never given back', async () => {
    await abandon(3);
    await TrialSession.updateMany({}, { $set: { state: 'used' } });
    expect(await codeOf(reserve({ settings, now: minutes(60) }))).toBe('TRIAL_FULL');
    expect(await count('day:2026-12-19')).toBe(3);
  });
  test('the address stays charged: three abandoned starts and it is done for the day', async () => {
    const ip = '203.0.113.60';
    await abandon(3, { ip });
    expect(await slots.capsOpen({ settings, now: minutes(21) })).toBe(true);
    expect(await codeOf(reserve({ settings, ip, now: minutes(21) }))).toBe('TRIAL_ADDRESS_LIMIT');
    expect(await codeOf(reserve({ settings, now: minutes(21) }))).toBe('ok');
  });
  test('many checks at the same moment give each slot back once', async () => {
    const room = { ...LIMITS, dailyCap: 8 };
    await Promise.all(Array.from({ length: 6 }, () => reserve({ settings: room })));
    await TrialSession.updateMany({}, { $set: { state: 'used' } });
    await Promise.all(Array.from({ length: 2 }, () => reserve({ settings: room })));
    await Promise.all(Array.from({ length: 10 }, () => slots.capsOpen({ settings: room, now: minutes(21) })));
    expect(await count('day:2026-12-19')).toBe(6);
    expect(await count('month:2026-12')).toBe(6);
  });
  test('a start from yesterday goes back to yesterday, not to today', async () => {
    const late = new Date('2026-12-19T23:55:00Z'), next = new Date('2026-12-20T00:20:00Z');
    const one = { ...LIMITS, monthlyCap: 2 };
    await reserve({ settings: one, now: late });
    await reserve({ settings: one, now: new Date('2026-12-20T00:10:00Z') });
    expect(await codeOf(reserve({ settings: one, now: next }))).toBe('ok');
    expect(await count('day:2026-12-19')).toBe(0);
    expect(await count('day:2026-12-20')).toBe(2);
    expect(await count('month:2026-12')).toBe(2);
  });
});

test('capsOpen only reads while there is room', async () => {
  expect(await slots.capsOpen({ settings: LIMITS, now: DAY })).toBe(true);
  expect(await TrialCounter.countDocuments()).toBe(0);
  await reserve();
  expect(await slots.capsOpen({ settings: { ...LIMITS, dailyCap: 1 }, now: DAY })).toBe(false);
  expect(await slots.capsOpen({ settings: { ...LIMITS, monthlyCap: 1 }, now: DAY })).toBe(false);
});
