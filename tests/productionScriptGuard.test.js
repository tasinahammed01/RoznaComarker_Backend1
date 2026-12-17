'use strict';
// Scripts that delete, reseed, fake or re-run data (or spend AI money) must not run against production by accident.
const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PRELOAD = path.join(__dirname, 'helpers', 'stopAtAppCode.cjs');
const GUARDED = ['debug_plan.js', 'check_db.js', 'recover_submission.js', 'scripts/seedPhase1bPricing.js', 'scripts/phase3SyntheticE2E.js',
  'scripts/phase4TeacherMonitoringE2E.js', 'scripts/benchmarkAdaptivePracticeLive.js', 'scripts/liveGeminiSemanticSmoke.js', 'scripts/migrateAdminPricing.js'];
const FAKE_URI = 'mongodb://someone:hunter2@db.invalid/made_up';

function run(script, args = [], env = {}) {
  const { NODE_ENV, FAKE_DOTENV_NODE_ENV, ...base } = process.env;
  const result = spawnSync(process.execPath, ['--require', PRELOAD, path.join(ROOT, script), ...args],
    { cwd: ROOT, encoding: 'utf8', timeout: 20000, input: '', env: { ...base, MONGO_URI: FAKE_URI, ...env } });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

describe('scripts that must not run in production by accident', () => {
  test.each(GUARDED)('%s refuses when NODE_ENV=production, before it loads anything', script => {
    const { code, output } = run(script, [], { NODE_ENV: 'production' });
    expect(output).not.toContain('REACHED_APP_CODE');
    expect(code).toBe(1);
    expect(output).toContain(path.basename(script));
    expect(output).toContain('--confirm-production');
    expect(output).not.toMatch(/hunter2|db\.invalid|mongodb:/u);
  });

  test.each(GUARDED)('%s starts in production only with the confirmation flag, and starts as before elsewhere', script => {
    expect(run(script, ['--confirm-production'], { NODE_ENV: 'production' }).output).toContain('REACHED_APP_CODE');
    expect(run(script, [], { NODE_ENV: 'development' }).output).toContain('REACHED_APP_CODE');
  });

  test('a NODE_ENV that is written only in the .env file counts, and so does other capitalisation', () => {
    const fromFile = run('scripts/seedPhase1bPricing.js', [], { FAKE_DOTENV_NODE_ENV: 'production' });
    expect(fromFile.code).toBe(1); expect(fromFile.output).toContain('--confirm-production');
    expect(run('check_db.js', [], { NODE_ENV: ' Production ' }).code).toBe(1);
  });

  test('a flag that only looks like the confirmation is not one', () => {
    expect(run('check_db.js', ['--confirm-production=no'], { NODE_ENV: 'production' }).code).toBe(1);
    expect(run('check_db.js', ['confirm-production'], { NODE_ENV: 'production' }).code).toBe(1);
  });

  test('the retired credit pack seed still refuses, in production with the guard message', () => {
    const { code, output } = run('scripts/seedAssessmentCreditPacks.js', [], { NODE_ENV: 'production' });
    expect(code).toBe(1); expect(output).toContain('--confirm-production');
  });
});

describe('debug_plan.js (deletes every plan)', () => {
  const debugPlan = deps => require('../debug_plan').run(deps);
  const setup = (answer, plan = {}) => {
    const calls = [], lines = [];
    const Plan = { countDocuments: async () => 4, deleteMany: async () => { calls.push('deleteMany'); }, seedDefaults: async () => { calls.push('seedDefaults'); },
      findOne: async () => ({ limits: {} }), ...plan };
    const ask = jest.fn(async () => answer);
    const connect = jest.fn(async () => 'rozna_test');
    return { calls, lines, ask, connect, deps: { Plan, ask, connect, log: line => lines.push(String(line)) } };
  };

  test('names the database and the number of plans, and asks for a typed confirmation', async () => {
    const it = setup('delete plans in rozna_test');
    expect(await debugPlan(it.deps)).toBe(0);
    const shown = `${it.lines.join('\n')}\n${it.ask.mock.calls[0][0]}`;
    expect(shown).toContain('rozna_test'); expect(shown).toContain('4'); expect(shown).toContain('delete plans in rozna_test');
    expect(it.calls).toEqual(['deleteMany', 'seedDefaults']);
  });

  test.each([['nothing typed', null], ['yes', 'yes'], ['another database', 'delete plans in other'], ['empty', '']])('deletes nothing after: %s', async (_name, answer) => {
    const it = setup(answer);
    expect(await debugPlan(it.deps)).toBe(1);
    expect(it.calls).toEqual([]);
  });

  test('deletes nothing when there are no default plans to put back (the model has no seedDefaults today)', async () => {
    const it = setup('delete plans in rozna_test', { seedDefaults: undefined });
    expect(await debugPlan(it.deps)).toBe(1);
    expect(it.ask).not.toHaveBeenCalled(); expect(it.calls).toEqual([]);
    expect(typeof require('../src/models/Plan').seedDefaults).toBe('undefined');
  });

  test('an error never prints the connection string', async () => {
    const it = setup('x'); it.deps.connect = async () => { throw new Error(`bad ${FAKE_URI}`); };
    expect(await debugPlan(it.deps)).toBe(1);
    expect(it.lines.join('\n')).not.toMatch(/hunter2|db\.invalid/u);
  });
});
