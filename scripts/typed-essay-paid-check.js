#!/usr/bin/env node
'use strict';
/**
 * Paid check of the typed-essay fix against the real reader (the configured model, through OpenRouter). Up to 10 pages, hard cost cap $1.00.
 *
 *   node scripts/typed-essay-paid-check.js --write-samples <folder>   free: writes 4 typed sample pages and 1 blank page (made-up text)
 *   node scripts/typed-essay-paid-check.js <folder>                   free: says what it would do; nothing is sent
 *   node scripts/typed-essay-paid-check.js <folder> --yes-paid        PAID: reads every page
 *
 * The folder holds at most 10 images (.png, .jpg, .jpeg, .webp). The file name says what the page is:
 *   typed-...   a typed or printed essay (scan, photo of a printed page, screenshot, typed page with a handwritten name)
 *   blank-...   a page with no writing (must be refused)
 *   hand-...    a handwritten page (your own test pages only, never student work)
 * Each page goes through the production reader exactly as the upload check does: one handwriting read; only when that read finds the page
 * empty, one typed read. The optional second reader is switched off, so every read is exactly one call. No database is opened and nothing
 * is stored. Before each call the script checks that the call cannot take the total past $1.00 (a call is assumed to cost at most twice
 * the dearest call so far, and at least $0.05); it stops when a call reports no cost, because the cap cannot be kept without it.
 * It prints only outcome codes, word counts, call counts and cost: never page text, file names, paths or keys.
 * OPENROUTER_API_KEY, OCR_GPT_VISION_MODEL and OCR_GPT_VISION_READER come from the environment, or backend/.env (never printed).
 */
const fs = require('fs');
const path = require('path');

const CAP_USD = 1.0, MIN_RESERVE_USD = 0.05, MAX_PAGES = 10, MAX_BYTES = 20 * 1024 * 1024;
const KINDS = { typed: 'typed', blank: 'blank', hand: 'handwritten' };
const ORDER = ['typed', 'blank', 'hand'];
const NAME = /^(typed|blank|hand)-[^/\\]*\.(png|jpe?g|webp)$/i;
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const ASSIGNMENT = { title: 'Typed essay check', instructions: 'Write an essay of about 250 words.' };
const __test = { lastKind: null };   // the kind of page being read now (lets the mocked provider in tests answer per page)

const usd = value => `$${value.toFixed(4)}`;
const safeCode = error => (/^OCR_[A-Z0-9_]{1,90}$/.test(error?.code || '') ? error.code : 'OCR_GPT_PROVIDER_FAILED');
const words = text => String(text || '').split(/\s+/u).filter(Boolean).length;

/** The pages in the folder, in a fixed order, or { error }. Reads names and sizes only. */
function listPages(folder) {
  let names;
  try { names = fs.readdirSync(folder).filter(name => fs.statSync(path.join(folder, name)).isFile()); } catch { return { error: 'The folder was not found.' }; }
  if (names.some(name => !NAME.test(name))) return { error: 'Every file name must start with typed-, blank- or hand- and end in .png, .jpg, .jpeg or .webp.' };
  if (!names.length) return { error: 'The folder has no pages.' };
  if (names.length > MAX_PAGES) return { error: `Use at most ${MAX_PAGES} pages.` };
  const pages = names.map(name => ({ name, kind: name.split('-')[0].toLowerCase(), extension: name.split('.').pop().toLowerCase() }))
    .sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.name.localeCompare(b.name));
  for (const page of pages) if (fs.statSync(path.join(folder, page.name)).size > MAX_BYTES) return { error: 'Every page must be at most 20 MB.' };
  const seen = {};
  for (const page of pages) { seen[page.kind] = (seen[page.kind] || 0) + 1; page.label = `${KINDS[page.kind]} #${seen[page.kind]} (${page.extension === 'jpeg' ? 'jpg' : page.extension})`; }
  return { pages };
}

/** Free: four typed sample pages and one blank page, made-up text only. */
async function writeSamples(folder) {
  const sharp = require('sharp');
  fs.mkdirSync(folder, { recursive: true });
  const essay = ['Rivers have shaped the towns that grow beside them for centuries.', 'A new bridge would help families reach the market and the school.',
    'However, the bridge would also bring more traffic into the old square.', 'Shops near the water could lose the quiet that brings visitors.',
    'Some people say a ferry would be cheaper and kinder to the river.', 'Others think a ferry is too slow for workers who start early.',
    'In my opinion the town should build the bridge, but it should be narrow,', 'with a path for walkers and bicycles and a low speed limit for cars.',
    'That way the town gains a crossing without losing its calm streets.'];
  const page = ({ width = 1240, height = 1754, top = 200, size = 26, extra = '', background = '#fff', lines = essay }) => Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${background}"/>${extra}`
    + lines.map((line, i) => `<text x="80" y="${top + i * (size + 18)}" font-family="Arial, Helvetica, sans-serif" font-size="${size}" fill="#111">${line}</text>`).join('') + '</svg>');
  const pen = '<path d="M 80 120 C 90 90 110 140 125 110 C 140 80 150 140 170 115 C 185 95 200 130 215 110 C 230 90 240 130 260 112" stroke="#1c2a6b" stroke-width="4" fill="none"/>';
  await sharp(page({})).png().toFile(path.join(folder, 'typed-1-scan.png'));
  await sharp(page({ background: '#e9e5dc' })).rotate(2, { background: '#9a958c' }).jpeg({ quality: 85 }).toFile(path.join(folder, 'typed-2-photo.jpg'));
  await sharp(page({ width: 1170, height: 2532, top: 300, size: 34, extra: '<rect width="100%" height="120" fill="#e8e8ed"/><text x="50" y="80" font-family="Arial, Helvetica, sans-serif" font-size="40">9:41</text>' }))
    .png().toFile(path.join(folder, 'typed-3-screenshot.png'));
  await sharp(page({ extra: pen })).png().toFile(path.join(folder, 'typed-4-name.png'));
  await sharp(page({ lines: [] })).png().toFile(path.join(folder, 'blank-1.png'));
}

/** The provider, wrapped so that every call is counted and priced, and no call can take the total past the cap. */
function meter(gateway) {
  const state = { calls: 0, spent: 0, dearest: 0, estimated: false, capped: false, costMissing: false };
  const original = gateway.providerAttempt;
  state.canCall = () => !state.costMissing && state.spent + Math.max(MIN_RESERVE_USD, 2 * state.dearest) <= CAP_USD;
  gateway.providerAttempt = async options => {
    if (!state.canCall()) { state.capped = !state.costMissing; throw Object.assign(new Error('cap'), { code: 'PAID_CHECK_CAP' }); }
    state.calls += 1;
    try {
      const result = await original.call(gateway, options);
      const cost = result?.usage?.cost;
      if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) { state.spent += cost; state.dearest = Math.max(state.dearest, cost); state.last = cost; }
      else { state.costMissing = true; state.last = 0; }
      return result;
    } catch (error) {
      // A failed call may still be billed (for example a timeout after the provider started): count it at the most a call may cost.
      const charge = Math.max(MIN_RESERVE_USD, state.dearest);
      state.spent += charge; state.estimated = true; state.last = charge; state.lastEstimated = true;
      throw error;
    }
  };
  state.restore = () => { gateway.providerAttempt = original; };
  return state;
}

/** One page, as the upload check reads it. { first, typed, words, calls, cost, estimated, notRun } */
async function readOne({ bytes, mimetype, env, fetchImpl, state }) {
  const { pagesFor } = require('../src/services/gptVisionExact/preflight');
  const { readPage } = require('../src/services/gptVisionExact.service');
  const [page] = await pagesFor({ buffer: bytes, mimetype, detectedMime: mimetype });
  const reservation = { acquire: async () => ({ _id: 'paid-check', cached: false }), complete: async () => {}, annotate: async () => {} };
  const outcome = { first: null, typed: null, words: 0, calls: 0, cost: 0, estimated: false };
  const read = async typed => {
    if (!state.canCall()) { state.capped = !state.costMissing; return { code: state.costMissing ? 'COST_NOT_REPORTED' : 'NOT RUN (cost cap)', notRun: true }; }
    const before = state.calls; state.lastEstimated = false; state.last = 0;
    try {
      const result = await readPage({ bytes: page.bytes, mimeType: page.mimeType, assignment: ASSIGNMENT, env, fetchImpl, reservation,
        identity: { submissionId: 'paid-check', fileId: 'paid-check', pageNumber: 1, sourceSha256: page.sourceSha256, width: page.width, height: page.height,
          sourceImagePrepareMs: page.sourceImagePrepareMs }, ...(typed ? { typed: true } : {}) });
      return { code: 'PASSED', words: words(result.fullText), called: state.calls - before };
    } catch (error) {
      return { code: safeCode(error), words: 0, called: state.calls - before };
    } finally {
      outcome.calls += state.calls - before; outcome.cost += state.calls > before ? state.last : 0;
      if (state.lastEstimated && state.calls > before) outcome.estimated = true;
    }
  };
  const first = await read(false);
  outcome.first = first.code; outcome.words = first.words || 0;
  if (first.code === 'OCR_GPT_SOURCE_EMPTY') {
    const typed = await read(true);
    outcome.typed = typed.code; outcome.words = typed.words || 0;
  }
  return outcome;
}

/** Exit code: 0 done, 1 error, 2 usage or refused. */
async function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout, stderr = io.stderr || process.stderr;
  if (argv[0] === '--write-samples') {
    if (argv.length !== 2) { stderr.write('Usage: node scripts/typed-essay-paid-check.js --write-samples <folder>\n'); return 2; }
    try { await writeSamples(argv[1]); } catch { stderr.write('The sample pages could not be written.\n'); return 1; }
    stdout.write('Wrote 4 typed sample pages and 1 blank page (free; nothing was sent). Open them and check the text is visible before a paid run.\n');
    return 0;
  }
  const confirmed = argv.includes('--yes-paid'), rest = argv.filter(arg => arg !== '--yes-paid');
  if (rest.length !== 1 || rest[0].startsWith('--')) { stderr.write('Usage: node scripts/typed-essay-paid-check.js <folder> [--yes-paid]\n'); return 2; }
  const listed = listPages(rest[0]);
  if (listed.error) { stderr.write(`${listed.error}\n`); return 2; }
  const { pages } = listed, count = kind => pages.filter(page => page.kind === kind).length;
  const maxCalls = pages.length + count('typed') + count('blank');
  if (!confirmed) {
    stderr.write(`${pages.length} pages (${count('typed')} typed, ${count('blank')} blank, ${count('hand')} handwritten): at most ${maxCalls} calls `
      + `(${pages.length} handwriting reads, and a typed read only after an empty one; a handwritten page may need one too). Hard cap $1.00. `
      + 'Nothing was sent. Re-run with --yes-paid to confirm.\n');
    return 2;
  }
  if (io.loadEnv) io.loadEnv(); else require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });   // does not override variables already set
  const env = { ...(io.env || process.env) };
  delete env.OCR_GPT_VISION_SECOND_READER;   // one call per read
  try { require('../src/services/gptVisionExact/contract').config(env); }
  catch { stderr.write('The reader is not configured (OPENROUTER_API_KEY, OCR_GPT_VISION_MODEL, OCR_GPT_VISION_READER). Nothing was sent.\n'); return 2; }
  const logger = require('../src/utils/logger'), quiet = { ...logger };
  for (const level of ['info', 'warn', 'error', 'debug', 'metric']) logger[level] = () => {};   // the app's own log lines stay out of this report
  const gateway = require('../src/services/aiGateway.service'), state = meter(gateway);
  const results = [];
  try {
    for (const page of pages) {
      __test.lastKind = page.kind;
      const outcome = await readOne({ bytes: fs.readFileSync(path.join(rest[0], page.name)), mimetype: MIME[page.extension], env, fetchImpl: io.fetchImpl || global.fetch, state });
      results.push({ ...page, ...outcome });
      const steps = `handwriting read ${outcome.first}${outcome.typed ? ` -> typed read ${outcome.typed}` : ''}`;
      stdout.write(`${page.label}: ${steps} | words ${outcome.words} | calls ${outcome.calls} | cost ${usd(outcome.cost)}${outcome.estimated ? ' (estimated)' : ''}\n`);
    }
  } finally {
    state.restore(); Object.assign(logger, quiet); __test.lastKind = null;
  }
  const passed = kind => results.filter(r => r.kind === kind && (r.typed || r.first) === 'PASSED').length;
  const hand = results.filter(r => r.kind === 'hand');
  stdout.write('\n');
  stdout.write(`Typed pages passed: ${passed('typed')} of ${count('typed')}\n`);
  stdout.write(`Blank pages refused with OCR_GPT_SOURCE_NO_WRITING: ${results.filter(r => r.kind === 'blank' && r.typed === 'OCR_GPT_SOURCE_NO_WRITING').length} of ${count('blank')}\n`);
  stdout.write(`Handwritten pages that came back empty: ${hand.filter(r => r.first === 'OCR_GPT_SOURCE_EMPTY').length} of ${hand.length}\n`);
  stdout.write(`Handwritten pages that needed a typed read: ${hand.filter(r => r.typed && r.typed !== 'NOT RUN (cost cap)').length} of ${hand.length}\n`);
  stdout.write(`Calls: ${state.calls} | cost ${usd(state.spent)} of the $1.00 cap${state.estimated ? ' (includes estimated failed calls)' : ''} | stopped at the cap: ${state.capped ? 'yes' : 'no'}`
    + `${state.costMissing ? ' | stopped: COST_NOT_REPORTED (a call reported no cost)' : ''}\n`);
  return 0;
}

if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; }, () => { process.stderr.write('The check failed.\n'); process.exitCode = 1; });
module.exports = { main, listPages, CAP_USD, __test };
