'use strict';
// scripts/typed-essay-paid-check.js with the AI provider mocked: nothing leaves this machine. The script must refuse without --yes-paid,
// follow production (one handwriting read; a typed read only after an empty one), stop at the cost cap, and print codes, counts and
// cost only: never page text, file names, keys or paths.
jest.mock('../src/services/aiGateway.service', () => ({ providerAttempt: jest.fn() }));
const fs = require('fs'), os = require('os'), path = require('path');
const gateway = require('../src/services/aiGateway.service');
const c = require('../src/services/gptVisionExact/contract');
const check = require('../scripts/typed-essay-paid-check');

const SECRET_LINES = ['Zebracorn lanterns hum beside the quiet harbour tonight.', 'Marmalade engines whistle across the frozen valley again.'];
const HAND_LINES = ['Pomegranate kites drift over the sleepy library roof.'];
const TYPED = 'gpt_vision_exact_typed_v1', VERBATIM = 'gpt_vision_exact_verbatim_v1';
const KEY = 'sk-or-v1-paid-check-test-key-never-printed';
const reply = lines => JSON.stringify({ version: 'verbatim-page-v2', name_present: false, question_lines: [], struck_through: [], answer_lines: lines, uncertain: [] });
const env = { OPENROUTER_API_KEY: KEY, OCR_GPT_VISION_MODEL: c.GEMINI_MODEL, OCR_GPT_VISION_READER: 'verbatim_json', NODE_ENV: 'test' };
let dir, out, err;
const fetchGuard = jest.fn(async () => { throw new Error('no network in this test'); });   // the second reader would use fetch directly
const io = () => ({ stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } }, env: { ...env }, loadEnv: () => {}, fetchImpl: fetchGuard });
const profiles = () => gateway.providerAttempt.mock.calls.map(([o]) => o.requestProfile);

/** Writes the free sample pages, plus `hand` handwritten-style pages (made-up images; the mocked reader decides what they "say"). */
async function folder({ hand = 5, typed = true } = {}) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paid-check-'));
  if (typed) expect(await check.main(['--write-samples', dir], io())).toBe(0);
  const sharp = require('sharp');
  for (let i = 1; i <= hand; i += 1) {
    await sharp({ create: { width: 900, height: 1200, channels: 3, background: { r: 240 - i, g: 236, b: 228 } } }).jpeg().toFile(path.join(dir, `hand-${i}-my-test-page.jpg`));
  }
  return dir;
}
/** The mocked provider: what each page "says" to each reader, by the kind of page the script is reading. */
function provider({ cost = 0.002, typedLines = SECRET_LINES, handLines = HAND_LINES } = {}) {
  gateway.providerAttempt.mockImplementation(async o => {
    const isHand = check.__test.lastKind === 'hand', isBlank = check.__test.lastKind === 'blank';
    const content = o.requestProfile === TYPED ? reply(isBlank ? [] : typedLines) : reply(isHand ? handLines : []);
    return { returnedModel: o.entry.model, content, usage: cost === null ? { prompt_tokens: 10 } : { prompt_tokens: 10, cost } };
  });
}

beforeEach(() => { out = ''; err = ''; gateway.providerAttempt.mockReset(); fetchGuard.mockClear(); });
afterEach(() => expect(fetchGuard).not.toHaveBeenCalled());
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = null; });

test('without --yes-paid nothing is sent: it says how many pages and the most calls it could make', async () => {
  await folder();
  expect(await check.main([dir], io())).toBe(2);
  expect(gateway.providerAttempt).not.toHaveBeenCalled();
  expect(err).toContain('10 pages (4 typed, 1 blank, 5 handwritten)');
  expect(err).toContain('at most 15 calls');
  expect(err).toContain('$1.00');
  expect(err).toContain('Nothing was sent');
});

test('--write-samples is free and writes the 5 typed and blank sample pages only', async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paid-check-'));
  expect(await check.main(['--write-samples', dir], io())).toBe(0);
  expect(fs.readdirSync(dir).sort()).toEqual(['blank-1.png', 'typed-1-scan.png', 'typed-2-photo.jpg', 'typed-3-screenshot.png', 'typed-4-name.png']);
  expect(gateway.providerAttempt).not.toHaveBeenCalled();
});

test('a good run: typed pages pass after one handwriting and one typed read, the blank page is refused, handwriting needs one read', async () => {
  await folder(); provider();
  expect(await check.main([dir, '--yes-paid'], io())).toBe(0);
  expect(profiles().filter(p => p === VERBATIM)).toHaveLength(10);
  expect(profiles().filter(p => p === TYPED)).toHaveLength(5);
  expect(out).toMatch(/typed #1 \(png\): handwriting read OCR_GPT_SOURCE_EMPTY -> typed read PASSED \| words 16 \| calls 2 \| cost \$0\.0040/);
  expect(out).toMatch(/blank #1 \(png\): handwriting read OCR_GPT_SOURCE_EMPTY -> typed read OCR_GPT_SOURCE_NO_WRITING \| words 0 \| calls 2/);
  expect(out).toMatch(/handwritten #1 \(jpg\): handwriting read PASSED \| words 8 \| calls 1 \| cost \$0\.0020/);
  expect(out).toContain('Typed pages passed: 4 of 4');
  expect(out).toContain('Blank pages refused with OCR_GPT_SOURCE_NO_WRITING: 1 of 1');
  expect(out).toContain('Handwritten pages that came back empty: 0 of 5');
  expect(out).toContain('Handwritten pages that needed a typed read: 0 of 5');
  expect(out).toContain('Calls: 15 | cost $0.0300 of the $1.00 cap | stopped at the cap: no');
});

test('never prints page text, file names, the folder, or the key', async () => {
  await folder(); provider();
  await check.main([dir, '--yes-paid'], io());
  const printed = out + err;
  const distinctive = [...SECRET_LINES, ...HAND_LINES].flatMap(line => line.replace(/[.,]/g, '').split(' ')).filter(word => word.length >= 6);
  expect(distinctive.length).toBeGreaterThan(10);
  for (const word of distinctive) expect(printed.toLowerCase()).not.toContain(word.toLowerCase());
  for (const name of ['my-test-page', 'scan', 'screenshot', 'name.png', path.basename(dir), KEY, 'sk-or']) expect(printed).not.toContain(name);
});

test('a handwritten page that comes back empty is counted (the bad sign), and its typed read is shown', async () => {
  await folder(); provider({ handLines: [] });
  expect(await check.main([dir, '--yes-paid'], io())).toBe(0);
  expect(out).toContain('Handwritten pages that came back empty: 5 of 5');
  expect(out).toContain('Handwritten pages that needed a typed read: 5 of 5');
});

test('it stops before a call that could pass the cap, and says so', async () => {
  await folder(); provider({ cost: 0.3 });
  expect(await check.main([dir, '--yes-paid'], io())).toBe(0);
  const calls = gateway.providerAttempt.mock.calls.length;
  expect(calls).toBe(2);                                       // 0.6 spent; a third call at 2 x 0.3 could pass $1.00
  expect(out).toContain('stopped at the cap: yes');
  expect(out).toContain('NOT RUN (cost cap)');
});

test('a call that reports no cost stops the run: the cap cannot be kept without it', async () => {
  await folder(); provider({ cost: null });
  await check.main([dir, '--yes-paid'], io());
  expect(gateway.providerAttempt).toHaveBeenCalledTimes(1);
  expect(out).toContain('COST_NOT_REPORTED');
});

test('a provider failure is a code, counted at the most a call has cost so far (it may still be billed)', async () => {
  await folder({ hand: 1, typed: false });
  gateway.providerAttempt.mockRejectedValue(Object.assign(new Error('rate'), { code: 'AI_PROVIDER_RATE_LIMIT' }));
  expect(await check.main([dir, '--yes-paid'], io())).toBe(0);
  expect(out).toMatch(/handwritten #1 \(jpg\): handwriting read OCR_GPT_PROVIDER_RATE_LIMIT \| words 0 \| calls 1 \| cost \$0\.0500 \(estimated\)/);
  expect(out).toContain('Calls: 1 | cost $0.0500 of the $1.00 cap (includes estimated failed calls)');
});

test('refuses more than 10 pages, unknown file names, and a missing folder, before any call', async () => {
  await folder({ hand: 6 });
  expect(await check.main([dir, '--yes-paid'], io())).toBe(2);
  expect(err).toContain('at most 10 pages');
  fs.writeFileSync(path.join(dir, 'essay.png'), 'x'); fs.rmSync(path.join(dir, 'hand-6-my-test-page.jpg'));
  expect(await check.main([dir, '--yes-paid'], io())).toBe(2);
  expect(err).toContain('must start with typed-, blank- or hand-');
  expect(await check.main([path.join(dir, 'missing'), '--yes-paid'], io())).toBe(2);
  expect(gateway.providerAttempt).not.toHaveBeenCalled();
});

test('the second reader stays off, so every read is exactly one call', async () => {
  await folder({ hand: 1, typed: false }); provider();
  const withSecond = { ...io(), env: { ...env, OCR_GPT_VISION_SECOND_READER: c.QWEN_MODEL } };
  await check.main([dir, '--yes-paid'], withSecond);
  expect(gateway.providerAttempt).toHaveBeenCalledTimes(1);
});
