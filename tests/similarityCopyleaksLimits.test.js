'use strict';
// scripts/similarityCopyleaksLimits.js: read-only by default (the Copyleaks pause, this UTC month's credit counter and the two limits);
// lifting the pause or setting the counter only with its flag AND a typed confirmation. Synthetic data, in-memory database, no network.
process.env.NODE_ENV = 'test';
const crypto = require('crypto');
const mongoose = require('mongoose');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const usage = require('../src/services/similarity/usage');

const script = () => require('../scripts/similarityCopyleaksLimits.js');
const NOW = new Date(Date.UTC(2026, 11, 6, 9, 30, 0));
const ENV = { SIMILARITY_PROVIDER: 'copyleaks', COPYLEAKS_EMAIL: 'sentinel@limits.invalid', COPYLEAKS_API_KEY: 'SENTINELKEY',
  SIMILARITY_WEBHOOK_SECRET: 'S'.repeat(40), MONGO_URI: 'mongodb://sentineluser:SENTINELPASS@host/db' };
const SECRETS = ['sentinel@limits.invalid', 'SENTINELKEY', 'SSSSSSSS', 'SENTINELPASS', 'sentineluser'];

let db;
beforeAll(async () => { await connectInMemoryMongo(); db = mongoose.connection.db; });
afterAll(() => disconnectInMemoryMongo());
beforeEach(() => clearDatabase());

const usages = () => db.collection('similarityusages');
const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const snapshot = async () => {
  const out = {};
  for (const { name } of await db.listCollections().toArray()) out[name] = sha(await db.collection(name).find({}).sort({ _id: 1 }).toArray());
  return out;
};
async function seed({ pausedUntil = new Date(NOW.getTime() + 3600e3), credits = 37 } = {}) {
  if (pausedUntil) await usages().insertOne({ scope: 'pause:copyleaks', day: 'pause', pauseReason: 'out_of_credits', pausedUntil });
  if (credits !== null) await usages().insertOne({ scope: 'credits:copyleaks', day: '2026-12', credits });
  await usages().insertOne({ scope: 'credits:copyleaks', day: '2026-11', credits: 88 });
  await usages().insertOne({ scope: 'teacher:0123456789abcdef01234567', day: '2026-12-06', checks: 2 });
  await db.collection('submissions').insertOne({ transcriptText: 'Invented essay words that must never be read.' });
}
async function cli(argv, { answer = null, env = ENV, connect } = {}) {
  const out = [], err = [], asked = [];
  const ask = jest.fn(async question => { asked.push(question); return answer; });
  const close = jest.fn();
  const connectFn = connect || jest.fn(async () => ({ db, close }));
  const code = await script().main(argv, { stdout: { write: s => out.push(s) }, stderr: { write: s => err.push(s) }, connect: connectFn, env, now: () => NOW, ask });
  return { code, out: out.join(''), err: err.join(''), asked, ask, close, connect: connectFn };
}
const stateOf = text => JSON.parse(text.slice(text.indexOf('{'), text.indexOf('\n}') + 2));

describe('read only (no flag)', () => {
  test('prints the pause, this month\'s counter and the limits; asks nothing; the database is byte-identical afterwards', async () => {
    await seed();
    const before = await snapshot();
    const r = await cli([]);
    expect(r.code).toBe(0);
    expect(r.ask).not.toHaveBeenCalled();
    expect(stateOf(r.out)).toEqual({
      pause: { active: true, reason: 'out_of_credits', pausedUntil: '2026-12-06T10:30:00.000Z' },
      month: '2026-12', creditsCounted: 37, creditsLeftThisMonth: 53,
      limits: { SIMILARITY_COPYLEAKS_MONTHLY_CREDITS: 90, SIMILARITY_COPYLEAKS_MAX_CREDITS_PER_CHECK: 4 } });
    expect(await snapshot()).toEqual(before);
    expect(r.close).toHaveBeenCalled();
  });
  test('the limits come from the environment; a pause that has ended is shown as not active; no documents: zero and no pause', async () => {
    await seed({ pausedUntil: new Date(NOW.getTime() - 1000), credits: null });
    const r = await cli([], { env: { ...ENV, SIMILARITY_COPYLEAKS_MONTHLY_CREDITS: '50', SIMILARITY_COPYLEAKS_MAX_CREDITS_PER_CHECK: '2' } });
    expect(stateOf(r.out)).toMatchObject({ pause: { active: false, reason: 'out_of_credits' }, creditsCounted: 0, creditsLeftThisMonth: 50,
      limits: { SIMILARITY_COPYLEAKS_MONTHLY_CREDITS: 50, SIMILARITY_COPYLEAKS_MAX_CREDITS_PER_CHECK: 2 } });
    await clearDatabase();
    expect(stateOf((await cli([])).out)).toMatchObject({ pause: { active: false, reason: null, pausedUntil: null }, creditsCounted: 0, creditsLeftThisMonth: 90 });
  });
  test('nothing secret is printed, and only the similarityusages collection is read', async () => {
    await seed();
    const r = await cli([]);
    for (const secret of SECRETS) expect(r.out + r.err).not.toContain(secret);
    expect(r.out).not.toContain('Invented essay');
    const seen = [];
    const spy = { collection: name => { seen.push(name); return db.collection(name); } };
    await cli([], { connect: async () => ({ db: spy, close: () => {} }) });
    expect([...new Set(seen)]).toEqual(['similarityusages']);
  });
});

describe('--lift-pause', () => {
  test('typed "lift pause": the pause is removed and nothing else changes', async () => {
    await seed();
    const r = await cli(['--lift-pause'], { answer: 'lift pause' });
    expect(r.code).toBe(0);
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toContain('lift pause');
    expect(await usages().countDocuments({ scope: 'pause:copyleaks' })).toBe(0);
    expect(await usages().countDocuments({})).toBe(3);
    expect(await usage.providerPause('copyleaks', NOW)).toBeNull();
    expect(r.out).toMatch(/"active": false/u);
  });
  test('any other answer (or none) changes nothing and exits 1', async () => {
    await seed();
    const before = await snapshot();
    for (const answer of ['yes', 'y', 'LIFT PAUSE', 'lift', '', null, 'lift pause please']) {
      const r = await cli(['--lift-pause'], { answer });
      expect({ answer, code: r.code }).toEqual({ answer, code: 1 });
      expect(r.err).toMatch(/nothing changed/iu);
    }
    expect(await snapshot()).toEqual(before);
    expect(await usage.providerPause('copyleaks', NOW)).toBe('out_of_credits');
  });
  test('no pause stored: says so, asks nothing', async () => {
    await seed({ pausedUntil: null });
    const r = await cli(['--lift-pause'], { answer: 'lift pause' });
    expect(r.code).toBe(0);
    expect(r.ask).not.toHaveBeenCalled();
    expect(r.out).toMatch(/no pause/iu);
  });
});

describe('--set-credits <n>', () => {
  test('typed "set credits 12": this month\'s counter becomes 12; other months and documents unchanged; the stop then works from 12', async () => {
    await seed();
    const r = await cli(['--set-credits', '12'], { answer: 'set credits 12' });
    expect(r.code).toBe(0);
    expect(r.asked[0]).toContain('set credits 12');
    expect((await usages().findOne({ scope: 'credits:copyleaks', day: '2026-12' })).credits).toBe(12);
    expect((await usages().findOne({ scope: 'credits:copyleaks', day: '2026-11' })).credits).toBe(88);
    expect(await usages().countDocuments({})).toBe(4);
    expect(stateOf(r.out.slice(r.out.indexOf('Before:')))).toMatchObject({ creditsCounted: 37 });
    expect(stateOf(r.out.slice(r.out.indexOf('After:')))).toMatchObject({ creditsCounted: 12, creditsLeftThisMonth: 78 });
    expect(await usage.reserveCredits('copyleaks', 4, 16, NOW)).toBe(true);
    expect(await usage.reserveCredits('copyleaks', 1, 16, NOW)).toBe(false);
  });
  test('no counter yet this month: it is created; 0 resets it', async () => {
    await seed({ credits: null });
    expect((await cli(['--set-credits', '5'], { answer: 'set credits 5' })).code).toBe(0);
    expect((await usages().findOne({ scope: 'credits:copyleaks', day: '2026-12' })).credits).toBe(5);
    expect((await cli(['--set-credits', '0'], { answer: 'set credits 0' })).code).toBe(0);
    expect((await usages().findOne({ scope: 'credits:copyleaks', day: '2026-12' })).credits).toBe(0);
  });
  test('a different number or any other answer changes nothing and exits 1', async () => {
    await seed();
    const before = await snapshot();
    for (const answer of ['set credits 13', 'yes', 'set credits', '12', '', null]) {
      const r = await cli(['--set-credits', '12'], { answer });
      expect({ answer, code: r.code }).toEqual({ answer, code: 1 });
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe('command line', () => {
  test('usage errors exit 2 before touching the database', async () => {
    for (const argv of [['--set-credits'], ['--set-credits', 'abc'], ['--set-credits', '-1'], ['--set-credits', '1.5'], ['--set-credits', '100001'],
      ['--lift-pause', '--set-credits', '3'], ['--lift-pause', 'now'], ['--other'], ['--set-credits', '3', '4']]) {
      const r = await cli(argv, { answer: 'lift pause' });
      expect({ argv, code: r.code }).toEqual({ argv, code: 2 });
      expect(r.connect).not.toHaveBeenCalled();
      expect(r.err).toMatch(/Usage/u);
    }
  });
  test('an error prints its name only, never the connection string', async () => {
    const r = await cli([], { connect: async () => { throw Object.assign(new Error(ENV.MONGO_URI), { name: 'MongoServerSelectionError' }); } });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/MongoServerSelectionError/u);
    for (const secret of SECRETS) expect(r.err).not.toContain(secret);
  });
});
