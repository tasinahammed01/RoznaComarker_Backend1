'use strict';
// The free trial, commit B5: only the first part of a text is marked, and the visitor gets that part with its corrections and nothing else.
// Through the real routes, upload, stored reading, marking pipeline and recovery worker. Only the paid providers are fakes. Invented text only.
process.env.JWT_SECRET = 'free-trial-result-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.UPLOAD_BASE_PATH = `uploads/free-trial-result-${process.pid}`;
const mockGoogle = jest.fn();
jest.mock('@google-cloud/vision', () => ({ ImageAnnotatorClient: jest.fn(() => ({ documentTextDetection: mockGoogle })) }));
jest.mock('../src/services/email.service', () => ({ sendGuestSubmissionEmail: jest.fn(async () => ({ success: true })),
  sendTeacherSubmissionEmail: jest.fn(async () => ({ success: true })), verifyConnection: jest.fn(async () => ({ success: true })) }));
jest.mock('../src/middlewares/rateLimit.middleware', () => {
  const original = jest.requireActual('../src/middlewares/rateLimit.middleware');
  return { ...original, createSensitiveRateLimiter: options => original.createSensitiveRateLimiter({ ...options, limit: 100000 }) };
});
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');

const network = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); });
const originalFetch = globalThis.fetch;
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { classWithEssay } = require('./helpers/similarityFixtures');
const { createApp } = require('./helpers/freeTrialApp');
const { annotation } = require('./fixtures/orientationAnnotation');
const Assignment = require('../src/models/assignment.model');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const TrialSession = require('../src/models/TrialSession');
const coordinator = require('../src/services/semanticCorrectionCoordinator.service');
const evidence = require('../src/services/correctionEvidenceIdentity.service');
const gateway = require('../src/services/aiGateway.service');
const rubricAI = require('../src/services/semanticRubricAssessment.service');
const contract = require('../src/services/gptVisionExact/contract');
const { buildCanonicalSubmissionTranscript } = require('../src/utils/ocrTranscriptNormalizer');

jest.setTimeout(120000);
const SENTENCE = 'Students share clear notes after every long lesson.'; // 8 words
const PLANTED = 'PlantedRest';
const sentences = (count, text = SENTENCE) => Array.from({ length: count }, () => text).join(' ');
/** 12 ordinary sentences (96 words), then 8 sentences (64 words) that carry the planted word. */
const LONG = `${sentences(12)} ${sentences(8, `Later ${PLANTED} ideas never reach the marking step.`)}`;
const flat = text => text.replace(/\s+/gu, ' ').trim();
const RUBRIC = { criteria: ['Ideas', 'Language'].map(name => ({ name, weight: 50, levels: [
  { title: 'Strong', score: 10, description: 'Clear and detailed.' }, { title: 'Weak', score: 4, description: 'Hard to follow.' }] })) };
const finding = (text, quote, id, message, from = 0) => { const startChar = text.indexOf(quote, from); return startChar < 0 ? [] : [{ id, category: 'MECHANICS', symbol: 'SP',
  symbolLabel: 'Spelling', groupLabel: 'Mechanics', source: 'AI', quotedText: quote, suggestedText: `better ${quote}`, message, correctionKind: 'localized',
  severity: 'medium', confidence: 0.99, startChar, endChar: startChar + quote.length, page: 1, modelInternal: 'PlantedInternal' }]; };
const corrected = input => ({ status: 'completed', diagnostics: { rawCorrectionCount: 2 }, metrics: { attempts: [] },
  corrections: [...finding(input.transcript, 'Students', 'ai_0000000000000001', 'Shown message.'), ...finding(input.transcript, 'lesson', 'ai_0000000000000002', 'PlantedHidden message.')],
  coverage: { complete: true, coverageComplete: true, totalChunks: 1, successfulChunks: 1, failedChunks: 0, structuralPassStatus: 'completed',
    categoryCoverageComplete: { CONTENT: true, ORGANIZATION: true, VOCABULARY: true, GRAMMAR: true, MECHANICS: true } } });
const marked = input => ({ sourceHash: input.sourceHash, status: 'completed', provider: 'openrouter', model: 'google/gemini-3.8-flash',
  categories: Object.fromEntries(['CONTENT', 'ORGANIZATION', 'VOCABULARY', 'GRAMMAR', 'MECHANICS'].map(category => [category, { score: 13, maxScore: 20,
    comment: 'PlantedFeedback comment.', issueCount: 1, strengthEvidence: [{ quotedText: 'clear notes', explanation: 'PlantedFeedback strength.' }], improvementEvidence: [] }])),
  customCriteria: (input.customRubric?.criteria || []).map(criterion => ({ criterionId: criterion.id, levelTitle: criterion.levels[0].title,
    percentage: criterion.levels[0].percentage, comment: 'PlantedFeedback criterion.', evidence: [] })), metrics: { attempts: [] } });

const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
let app, demo, correct, rubric, serial = 0;
beforeAll(async () => {
  globalThis.fetch = jest.fn(async () => network());
  await connectInMemoryMongo(); await Submission.init();
  app = express(); app.use(createApp()); app.use(express.json()); app.use('/api/guest', require('../src/routes/guestSubmission.routes'));
});
afterAll(async () => { globalThis.fetch = originalFetch; await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); jest.clearAllMocks(); await seedTestPlans();
  demo = await classWithEssay({ label: 'demo' });
  await Assignment.updateOne({ _id: demo.assignment._id }, { $set: { rubrics: RUBRIC } });
  Object.assign(process.env, { FREE_TRIAL_ENABLED: 'true', FREE_TRIAL_ASSIGNMENT_ID: String(demo.assignment._id), OCR_SOURCE_MODE: 'gpt_vision_exact',
    OCR_GPT_VISION_MODEL: 'openai/gpt-6-astra', OPENROUTER_API_KEY: 'mock-only' });
  mockGoogle.mockImplementation(async () => [{ fullTextAnnotation: annotation() }]);
  correct = jest.spyOn(coordinator, 'analyze').mockImplementation(async input => corrected(input));
  rubric = jest.spyOn(rubricAI, 'assess').mockImplementation(async input => marked(input));
});
afterEach(() => {
  jest.restoreAllMocks();
  for (const name of Object.keys(process.env)) if (/^(FREE_TRIAL_|OCR_SOURCE_MODE|OCR_GPT_VISION|OPENROUTER_API_KEY)/.test(name)) delete process.env[name];
  expect(network).not.toHaveBeenCalled();
});

/** The reader returns this text, ten words on a line. */
function reads(text) {
  const lines = text.match(/(?:\S+\s*){1,10}/gu).map(line => line.trim());
  jest.spyOn(gateway, 'providerAttempt').mockImplementation(async o => ({ returnedModel: o.entry.model, content: JSON.stringify({ version: contract.VERSION,
    uncertainties: [], activeTranscript: lines.join('\n'), physicalLines: lines.map(line => ({ segments: [{ classification: 'STUDENT_ACTIVE_TEXT', text: line, confidence: 1 }] })) }) }));
}
/** Google finds every word of this text, ten to a line as the reader has them, on a picture of the size it is sent. */
function googleSees(text) {
  const lines = text.match(/(?:\S+\s*){1,10}/gu).map(line => line.trim().split(/\s+/u));
  mockGoogle.mockImplementation(async ({ image }) => {
    const { width, height } = await sharp(image.content).metadata();
    const words = lines.flatMap((line, row) => line.map((word, column) => { const x = 20 + column * 75, y = 20 + row * 40;
      return { confidence: 0.99, symbols: [...word].map(letter => ({ text: letter, confidence: 0.99 })),
        boundingBox: { vertices: [{ x, y }, { x: x + 60, y }, { x: x + 60, y: y + 25 }, { x, y: y + 25 }] } }; }));
    return [{ fullTextAnnotation: { text, pages: [{ width, height, blocks: [{ paragraphs: [{ words }] }] }] } }];
  });
}
/** Words that are all different, so each one can be placed: "Note1 ... Note8." and so on, a sentence end every 8 words. */
const named = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${i + 1}${(i + 1) % 8 ? '' : '.'}`).join(' ');
/** 96 words that are shown, then 64 that are locked and carry the planted word. */
const PLACED = `${named('Note', 96)} ${named(PLANTED, 64)}`;
/** Everything written to the console while `work` runs. */
async function consoleOf(work) {
  const lines = [], spies = ['log', 'info', 'warn', 'error', 'debug'].map(name => jest.spyOn(console, name).mockImplementation((...args) => { lines.push(args); }));
  try { return [await work(), JSON.stringify(lines)]; } finally { spies.forEach(spy => spy.mockRestore()); }
}
const photo = () => { serial += 1; return sharp({ create: { width: 800, height: 1000, channels: 3, background: { r: 200, g: serial % 250, b: 90 } } }).png().toBuffer(); };
async function pdf(pages) { const doc = await PDFDocument.create(); for (let i = 0; i < pages; i += 1) doc.addPage([400, 500]).drawRectangle({ x: 20 + i, y: 20, width: 200, height: 90 }); return Buffer.from(await doc.save()); }
async function visitor() {
  const visitorId = crypto.randomUUID(); serial += 1;
  const res = await request(app).post('/api/trial/start').set('X-Forwarded-For', `198.51.100.${serial % 250}`).send({ visitorId, consentAccepted: true });
  expect(res.status).toBe(201);
  return { 'X-Trial-Visitor': visitorId, 'X-Trial-Token': res.body.data.token };
}
const send = (route, who, bytes, pages) => request(app).post(`/api/trial/${route}`).set(who)
  .attach('file', bytes, pages ? { filename: 'a.pdf', contentType: 'application/pdf' } : { filename: 'a.png', contentType: 'image/png' });
const result = who => request(app).get('/api/trial/result').set(who || {});
const statusNow = async who => (await request(app).get('/api/trial/try').set(who)).body.data.status;
async function settled(who) {
  for (let i = 0; i < 400; i += 1) { const now = await statusNow(who); if (now !== 'processing' && !(await Submission.exists({ analysisLeaseOwner: { $exists: true } }))) return now; await new Promise(r => setTimeout(r, 25)); }
  throw new Error('still processing');
}
/** A whole try with this text. */
async function tried(text, pages = 0) {
  reads(text);
  const who = await visitor(), bytes = pages ? await pdf(pages) : await photo();
  expect((await send('image-check', who, bytes, pages)).body.data.status).toBe('ready');
  expect((await send('submit', who, bytes, pages)).status).toBe(202);
  return { who, status: await settled(who), bytes };
}
const SHOWN = { symbol: 'SP', symbolLabel: 'Spelling', category: 'MECHANICS', quotedText: 'Students', suggestedText: 'better Students', message: 'Shown message.', startChar: 0, endChar: 8,
  wordIds: ['w1'] };

describe('only the first part is marked', () => {
  test('a long text is cut at a sentence end: the rest is in no AI input, no stored result and no answer', async () => {
    const { who, status } = await tried(LONG);
    expect(status).toBe('ready');
    const inputs = JSON.stringify([correct.mock.calls.map(([input]) => input), rubric.mock.calls.map(([input]) => input)]);
    expect(flat(correct.mock.calls[0][0].transcript)).toBe(sentences(12));
    expect(flat(rubric.mock.calls[0][0].transcript)).toBe(sentences(12));
    expect(inputs).not.toContain(PLANTED);
    // Everything that is stored, except the reading itself (kept as evidence of the file check, until the trial is deleted).
    for (const { name } of await mongoose.connection.db.listCollections().toArray()) {
      if (name === 'sourcefidelityevidences') continue;
      expect([name, JSON.stringify(await mongoose.connection.db.collection(name).find().toArray()).includes(PLANTED)]).toEqual([name, false]);
    }
    const doc = await Submission.findOne().lean();
    expect(doc.trialWords).toEqual({ total: 160, shown: 96 });
    const res = await result(who);
    expect(JSON.stringify([res.body, res.headers])).not.toContain(PLANTED);
    expect(flat(res.body.data.result.text)).toBe(sentences(12));
    expect(res.body.data.result.words).toEqual({ total: 160, shown: 96, locked: 64, label: '+64 more words not marked in the free try' });
  });
  test('marking sends the photo to Google once more, for the word positions, as for any student', async () => {
    reads(LONG);
    const who = await visitor(), page = await photo();
    await send('image-check', who, page);
    const checked = mockGoogle.mock.calls.length;
    await send('submit', who, page);
    expect(await settled(who)).toBe('ready');
    expect([checked, mockGoogle.mock.calls.length]).toEqual([1, 2]); // the orientation check, then the positions
  });
  test('without word positions from Google a correction can still be placed in the text', async () => {
    await tried(LONG);
    const doc = await Submission.findOne().lean(), canonical = buildCanonicalSubmissionTranscript(doc);
    expect(canonical).toMatchObject({ isComplete: true });
    const placed = require('../src/services/correctionCanonical.service').normalizeCorrection({ symbol: 'SP', quotedText: 'Students', startChar: 0, endChar: 8,
      message: 'm', suggestedText: 'Pupils', confidence: 1 }, canonical.text, canonical.wordSpans, await require('../src/services/correctionLegendResolver.service').resolveLegend(), 'AI');
    expect(placed).toMatchObject({ quotedText: 'Students', wordIds: [expect.any(String)] });
  });
  test('two pages count together; a cut on the second page keeps its corrections in place', async () => {
    correct.mockImplementation(async input => ({ ...corrected(input), corrections: finding(input.transcript, 'lesson', 'ai_0000000000000003', 'On page 2.', input.transcript.indexOf('\f')) }));
    const { who } = await tried(sentences(7), 2); // 56 words on each page
    const { text, corrections, words } = (await result(who)).body.data.result;
    expect(words).toMatchObject({ total: 112, shown: 96, locked: 16 });
    expect(flat(text)).toBe(sentences(12));
    expect(corrections).toHaveLength(1);
    expect(corrections[0].startChar).toBeGreaterThan(text.length / 2);
    expect(text.slice(corrections[0].startChar, corrections[0].endChar)).toBe('lesson');
  });
  test('a page after the cut is not stored at all', async () => {
    await tried(sentences(15), 2);
    const doc = await Submission.findOne().lean();
    expect(doc.ocrPages).toHaveLength(1);
    expect(doc.trialWords).toEqual({ total: 240, shown: 96 });
  });
  test('FREE_TRIAL_MAX_WORDS sets the part, and a text under it is shown whole with the score still locked', async () => {
    process.env.FREE_TRIAL_MAX_WORDS = '20';
    const { who } = await tried(sentences(3));
    expect((await result(who)).body.data.result.words).toMatchObject({ total: 24, shown: 16 });
    const short = await tried(sentences(2));
    const { text, words, locked } = (await result(short.who)).body.data.result;
    expect(flat(text)).toBe(sentences(2));
    expect(words).toEqual({ total: 16, shown: 16, locked: 0, label: null });
    expect(locked).toEqual({ score: true, feedback: true, words: false });
  });
  test('a reader that cannot be cut never marks a trial: a server restarted with another reader fails it without an AI call', async () => {
    reads(LONG);
    const who = await visitor(), page = await photo();
    await send('image-check', who, page);
    const recovery = require('../src/services/assessmentRecovery.service');
    const start = jest.spyOn(recovery, 'scheduleSubmissionAnalysis').mockImplementation(() => {});
    await send('submit', who, page);
    const [id, job] = start.mock.calls[0];
    mockGoogle.mockClear();
    process.env.OCR_SOURCE_MODE = 'legacy';
    await recovery.processSubmission(id, job);
    process.env.OCR_SOURCE_MODE = 'gpt_vision_exact';
    expect(await statusNow(who)).toBe('failed');
    expect([mockGoogle, correct, rubric].map(fake => fake.mock.calls.length)).toEqual([0, 0, 0]);
  });
});

describe('word positions on the photo (B1)', () => {
  test('a two-page PDF: marking asks for the positions once for each page', async () => {
    reads(sentences(7));
    const who = await visitor(), file = await pdf(2);
    expect((await send('image-check', who, file, 2)).body.data).toMatchObject({ status: 'ready' });
    const checked = mockGoogle.mock.calls.length;
    expect((await send('submit', who, file, 2)).body).toMatchObject({ success: true });
    expect(await settled(who)).toBe('ready');
    expect(mockGoogle.mock.calls.length - checked).toBe(2);
  });
  test('only the shown words are stored, each with its box; the locked words, their boxes and every box in a log are nowhere', async () => {
    googleSees(PLACED);
    const [{ status }, logged] = await consoleOf(() => tried(PLACED));
    expect(status).toBe('ready');
    const doc = await Submission.findOne().lean(), words = doc.ocrPages.flatMap(page => page.words);
    // The half split: 16 lines of 10 words; the edge after line 8 is the middle of the writing, and line 8 ends a sentence ("Note80.").
    expect(words.map(word => word.text)).toEqual(named('Note', 80).split(' '));
    // Stored as percent corners of the picture.
    expect({ boxed: words.filter(({ bbox }) => bbox?.x1 > bbox?.x0 && bbox?.y1 > bbox?.y0).length,
      outcome: doc.ocrPages[0].sourceVerificationSummary.performance.geometry.safeOutcomeCode }).toEqual({ boxed: 80, outcome: 'GEOMETRY_ORDERED' });
    for (const { name } of await mongoose.connection.db.listCollections().toArray()) {
      const stored = JSON.stringify(await mongoose.connection.db.collection(name).find().toArray());
      // The reading of the file check is kept as evidence until the trial is deleted: its text, but never a position.
      if (name === 'sourcefidelityevidences') { expect(stored).not.toMatch(/bbox|vertices|polygon/u); continue; }
      expect([name, stored.includes(PLANTED)]).toEqual([name, false]);
    }
    expect(logged).not.toMatch(/bbox|vertices|polygon|PlantedRest|Note\d/u);
  });
  test('when Google fails during marking, the try is still ready and its words have no box', async () => {
    googleSees(PLACED);
    const seen = mockGoogle.getMockImplementation();
    let calls = 0;
    mockGoogle.mockImplementation(async request => { calls += 1; if (calls > 1) throw Object.assign(new Error('synthetic outage'), { code: 14 }); return seen(request); });
    const { status } = await tried(PLACED);
    expect([status, calls]).toEqual(['ready', 2]);
    const words = (await Submission.findOne().lean()).ocrPages.flatMap(page => page.words);
    expect(words).toHaveLength(96);
    expect(words.every(word => word.bbox === null)).toBe(true);
  });
});

describe('the photo in the result (B2)', () => {
  const WORD_KEYS = ['bbox', 'id', 'page', 'separatorBefore', 'text'];
  const markNotes = () => correct.mockImplementation(async input => ({ ...corrected(input), corrections: [...finding(input.transcript, 'Note3', 'ai_0000000000000001', 'Shown message.'),
    ...finding(input.transcript, 'Note41', 'ai_0000000000000002', 'Second message.')] }));
  test('the size of each page and the shown words with their boxes, named w1, w2 ...; each correction names its words', async () => {
    googleSees(PLACED); markNotes();
    const { who } = await tried(PLACED);
    const { photo, corrections } = (await result(who)).body.data.result;
    expect(photo.status).toBe('ready');
    expect(photo.pages).toEqual([{ page: 1, width: 800, height: 1000, locked: false }]);
    expect(photo.words).toHaveLength(80); // the half split (see "only the shown words are stored")
    // 20 px from the corner of an 800 x 1000 picture, 60 x 25 px: in percent.
    expect(photo.words[0]).toEqual({ id: 'w1', page: 1, text: 'Note1', bbox: { x: 2.5, y: 2, w: 7.5, h: 2.5 }, separatorBefore: '' });
    expect(photo.words.slice(9, 11).map(word => [word.id, word.separatorBefore])).toEqual([['w10', ' '], ['w11', '\n']]);
    expect(corrections.map(item => [item.quotedText, item.wordIds])).toEqual([['Note3', ['w3']], ['Note41', ['w41']]]);
  });
  test('nothing of the locked part and nothing that names a file or the reading, even when a locked word with a box is stored', async () => {
    googleSees(PLACED); markNotes();
    const { who } = await tried(PLACED);
    const doc = await Submission.findOne().lean(), page = doc.ocrPages[0], end = page.sourceTextExact.length;
    // As if the cut had kept one locked word with its box (low on the page), and one word whose text is not the text at its place.
    await Submission.collection.updateOne({ _id: doc._id }, { $push: { 'ocrPages.0.words': { $each: [
      { text: 'PlantedBox', sourceStart: end + 1, sourceEnd: end + 11, bbox: { x0: 1, y0: 90, x1: 9, y1: 95 }, id: 'word_planted_1' },
      { text: 'PlantedSwap', sourceStart: 0, sourceEnd: 5, bbox: { x0: 1, y0: 80, x1: 9, y1: 85 }, id: 'word_planted_2' }] } } });
    // And a shown word whose stored box reaches past the picture: it is shown without a box.
    await Submission.collection.updateOne({ _id: doc._id }, { $set: { 'ocrPages.0.words.1.bbox': { x0: 50, y0: 2, x1: 140, y1: 4.5 } } });
    const res = await result(who), { photo } = res.body.data.result, raw = JSON.stringify(res.body);
    expect(photo.words).toHaveLength(80);
    expect(photo.words[1]).toMatchObject({ id: 'w2', text: 'Note2', bbox: null });
    expect(photo.words.every(word => Object.keys(word).sort().join() === WORD_KEYS.join())).toBe(true);
    expect(Object.keys(photo).sort()).toEqual(['pages', 'status', 'words']);
    expect(Math.max(...photo.words.map(word => word.bbox?.y ?? 0))).toBeLessThan(80);
    expect(raw).not.toMatch(/Planted|word_|geometry|x0|sourceStart|derivedImage|pageImage|rasterHash|\/files\/|uploads|f4ee7a1a/u);
    for (const id of [doc._id, doc.files[0], doc.ocrJobId]) expect(raw).not.toContain(String(id));
  });
  test('a two-page PDF cut on its first page: the second page is only listed, as locked, without its size or a word', async () => {
    googleSees(PLACED);
    const { who } = await tried(PLACED, 2);
    const { photo } = (await result(who)).body.data.result;
    expect(photo.pages).toEqual([{ page: 1, width: expect.any(Number), height: expect.any(Number), locked: false }, { page: 2, locked: true }]);
    expect(photo.words.every(word => word.page === 1)).toBe(true);
  });
  test('a two-page PDF cut on its second page: both pages are open, with the words of each', async () => {
    const { who } = await tried(sentences(7), 2); // 56 words on each page, 96 shown
    const { photo } = (await result(who)).body.data.result;
    expect(photo.pages.map(page => [page.page, page.locked])).toEqual([[1, false], [2, false]]);
    expect([photo.words.filter(word => word.page === 1).length, photo.words.filter(word => word.page === 2).length]).toEqual([56, 40]);
  });
  test('without word positions the photo is "unavailable" and no word has a box', async () => {
    const { who } = await tried(LONG);
    const { photo } = (await result(who)).body.data.result;
    expect(photo.status).toBe('unavailable');
    expect(photo.words.every(word => word.bbox === null)).toBe(true);
  });
});

describe('the photo route (B3)', () => {
  /** GET /api/trial/photo/:page, with the answer as bytes whatever its type. */
  const picture = (who, page) => request(app).get(`/api/trial/photo/${page}`).set(who || {}).buffer(true)
    .parse((res, done) => { const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => done(null, Buffer.concat(chunks))); });
  const json = res => { try { return JSON.parse(res.body.toString('utf8')); } catch { return null; } };
  const stored = async () => { const doc = await Submission.findOne().lean(); return { doc, file: await require('../src/models/File').findById(doc.file).lean() }; };
  const IMAGE_HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-disposition': 'inline' };

  test('the visitor gets their own photo, byte for byte, as a picture that is never cached or sniffed', async () => {
    const { who, bytes } = await tried(LONG);
    const res = await picture(who, 1);
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({ 'content-type': 'image/png', ...IMAGE_HEADERS });
    expect(res.body.equals(bytes)).toBe(true);
    expect((await picture(who, 2)).status).toBe(404); // a photo has one page
  });
  test('a PDF: the picture of each page, as JPEG, never the PDF itself', async () => {
    const { who } = await tried(sentences(7), 2);
    const { doc, file } = await stored();
    const { pageFilename } = require('../src/services/pdfSubmissionPages.service');
    for (const page of [1, 2]) {
      const res = await picture(who, page);
      expect([page, res.status, res.headers['content-type']]).toEqual([page, 200, 'image/jpeg']);
      expect(res.headers).toMatchObject(IMAGE_HEADERS);
      expect(res.body.equals(fs.readFileSync(path.join(uploadRoot, 'submissions', pageFilename(file._id, doc.fileContentIdentity, page))))).toBe(true);
    }
    expect((await picture(who, 3)).status).toBe(404);
  });
  test('only with the browser and the token of the try, a ready result, the trial on and a page that exists', async () => {
    const { who } = await tried(LONG), other = await visitor();
    for (const bad of [{}, { 'X-Trial-Token': who['X-Trial-Token'] }, { ...who, 'X-Trial-Token': 'a'.repeat(43) }, { ...who, 'X-Trial-Visitor': other['X-Trial-Visitor'] }, other]) {
      const res = await picture(bad, 1);
      expect([res.status, res.headers['content-type']?.startsWith('image/')]).toEqual([bad === other ? 404 : 401, false]);
    }
    for (const page of ['0', '3', '01', '1.5', 'x', '..%2F1', '%2e%2e', '1%00']) {
      const res = await picture(who, page);
      expect([page, res.status, res.headers['content-type']?.startsWith('image/')]).toEqual([page, 404, false]);
    }
    process.env.FREE_TRIAL_ENABLED = 'false';
    expect((await picture(who, 1)).status).toBe(404);
    process.env.FREE_TRIAL_ENABLED = 'true';
    await TrialSession.updateMany({}, { $set: { expiresAt: new Date(0) } });
    expect(json(await picture(who, 1))).toMatchObject({ success: false, code: 'TRIAL_EXPIRED' });
  });
  test('nothing before the result is ready', async () => {
    reads(LONG);
    let open; const gate = new Promise(resolve => { open = resolve; });
    correct.mockImplementation(async input => { await gate; return corrected(input); });
    const who = await visitor(), page = await photo();
    expect((await picture(who, 1)).status).toBe(404);
    await send('image-check', who, page);
    await send('submit', who, page);
    expect((await picture(who, 1)).status).toBe(404);
    open();
    expect(await settled(who)).toBe('ready');
    expect((await picture(who, 1)).status).toBe(200);
  });
  test('a file that is not a free try\'s, or not a picture, is never sent', async () => {
    const { who, bytes } = await tried(LONG);
    const File = require('../src/models/File'), { doc, file } = await stored();
    // Not a trial's file name: refused, even though the file is there.
    await File.updateOne({ _id: file._id }, { $set: { filename: 'aaaaaaaa-0000-4000-8000-000000000000.png' } });
    fs.copyFileSync(path.join(uploadRoot, 'submissions', file.filename), path.join(uploadRoot, 'submissions', 'aaaaaaaa-0000-4000-8000-000000000000.png'));
    expect((await picture(who, 1)).status).toBe(404);
    await File.updateOne({ _id: file._id }, { $set: { filename: file.filename, type: 'assignments' } });
    expect((await picture(who, 1)).status).toBe(404);
    await File.updateOne({ _id: file._id }, { $set: { type: 'submissions' } });
    expect((await picture(who, 1)).status).toBe(200);
    // What is on the disk is not a picture (an SVG with a script, then HTML): never sent, whatever the name says.
    for (const content of ['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', '<!doctype html><script>alert(1)</script>']) {
      fs.writeFileSync(path.join(uploadRoot, 'submissions', file.filename), content);
      const res = await picture(who, 1);
      expect([res.status, res.body.toString('utf8').includes('<script>')]).toEqual([404, false]);
    }
    // A session that points at a submission that is not a trial (with the real photo back in place, so that only this can refuse it).
    fs.writeFileSync(path.join(uploadRoot, 'submissions', file.filename), bytes);
    expect((await picture(who, 1)).status).toBe(200);
    await Submission.collection.updateOne({ _id: doc._id }, { $unset: { freeTrial: 1 } });
    expect((await picture(who, 1)).status).toBe(404);
  });
  test('the cleanup removes the photo with the try: afterwards nothing is sent', async () => {
    const { who } = await tried(LONG);
    const { file } = await stored(), onDisk = path.join(uploadRoot, 'submissions', file.filename);
    expect((await picture(who, 1)).status).toBe(200);
    await require('../src/services/freeTrialCleanup.service').run({ now: new Date(Date.now() + 8 * 86400000) });
    expect(fs.existsSync(onDisk)).toBe(false);
    const res = await picture(who, 1);
    expect(res.status).not.toBe(200);
    expect(res.headers['content-type']?.startsWith('image/')).toBe(false);
  });
  test('the photo is never written to a log', async () => {
    const [{ who }] = await consoleOf(() => tried(LONG));
    const [res, logged] = await consoleOf(() => picture(who, 1));
    expect(res.status).toBe(200);
    expect(logged).not.toMatch(/photo|PNG|image\/png|base64/iu);
  });
});

describe('where the text is cut', () => {
  const cut = (text, max) => { const { text: part, total, shown } = require('../src/services/freeTrialText.service').firstPart(text, max); return [part, total, shown]; };
  test.each([
    ['at the last sentence end at or before the limit', 'One two three. Four five six! Seven eight nine ten.', 7, 'One two three. Four five six!', 10, 6],
    ['a sentence that ends exactly at the limit', 'One two three. Four five six? Seven eight.', 6, 'One two three. Four five six?', 8, 6],
    ['a quotation mark after the full stop belongs to the sentence', 'He said "go home." Then we left the old house.', 6, 'He said "go home."', 10, 4],
    ['no sentence end: at the limit', 'one two three four five six seven', 4, 'one two three four', 7, 4],
    ['a title, a number and an initial do not end a sentence', '1. I met Mr. Brown and J. Smith near the old school gate.', 8, '1. I met Mr. Brown and J. Smith', 13, 8],
    ['a decimal number does not end a sentence', 'It costs 3.50 dollars for every single person here', 5, 'It costs 3.50 dollars for', 9, 5],
    ['a text under the limit stays as it is', 'One two. Three four', 10, 'One two. Three four', 4, 4],
    ['a text of exactly the limit stays as it is', 'One two. Three four', 4, 'One two. Three four', 4, 4]
  ])('%s', (_name, text, max, part, total, shown) => expect(cut(text, max)).toEqual([part, total, shown]));
  test('joined-up words cannot make the part long', () => {
    const [part] = cut(Array.from({ length: 50 }, () => 'word/'.repeat(20)).join(' '), 20);
    expect(part.length).toBeLessThanOrEqual(160);
    expect(cut('x'.repeat(5000), 20)[0]).toHaveLength(160);
  });
});

test('the list of uncertain words that a reading can carry is for the whole page, so it is not kept', () => {
  const { firstPages } = require('../src/services/freeTrialText.service');
  const page = { sourceTextExact: `One two. Three ${PLANTED}.`, words: [{ text: 'One', sourceStart: 0, sourceEnd: 3 }, { text: `${PLANTED}.`, sourceStart: 15, sourceEnd: 27 }],
    sourceVerificationSummary: { performance: { geometryMs: 0 }, review: { uncertain: [{ word: PLANTED }] } } };
  const { pages, words } = firstPages([page, page], 3);
  expect(JSON.stringify(pages)).not.toContain(PLANTED);
  expect(pages).toMatchObject([{ sourceTextExact: 'One two.', words: [{ text: 'One' }], sourceVerificationSummary: { performance: { geometryMs: 0 } } }]);
  expect(words).toEqual({ total: 8, shown: 2 });
});

describe('the locked result', () => {
  test('carries exactly the part, its corrections, the word counts and what is locked; no score, feedback, hidden correction or internal field', async () => {
    const { who } = await tried(LONG);
    const doc = await Submission.findOne().select('+teacherAnnotations').lean();
    const hidden = doc.writingCorrections.find(item => item.id === 'ai_0000000000000002');
    await Submission.updateOne({ _id: doc._id }, { $set: { teacherAnnotations: { revision: 1, audit: [], entries: [{ id: hidden.id, status: 'hidden', value: hidden, original: hidden,
      sourceHash: evidence.ocrEvidenceHash(buildCanonicalSubmissionTranscript(doc), doc) }] } } });
    const feedback = await SubmissionFeedback.findOne().lean();
    expect(feedback.overallScore).toBeGreaterThan(0); // there is a score to leak
    expect(JSON.stringify(feedback)).toContain('PlantedFeedback');
    const res = await result(who);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    // Of the evaluation, only the stored Grammar row (no grammar mark here: the stored comment already says 0) and the words it is based on.
    const grammar = feedback.rubricScores.GRAMMAR;
    expect(grammar.comment).toMatch(/^0 grammar issues detected\./);
    expect(res.body).toEqual({ success: true, data: { status: 'ready', result: { text: expect.any(String), corrections: [SHOWN], correctionsAvailable: true,
      words: { total: 160, shown: 96, locked: 64, label: '+64 more words not marked in the free try' }, locked: { score: true, feedback: true, words: true },
      evaluation: { grammar: { score: grammar.score, maxScore: grammar.maxScore, comment: grammar.comment }, words: 96 },
      // This fake Google finds no words: the photo has no positions.
      photo: { status: 'unavailable', pages: [{ page: 1, width: 800, height: 1000, locked: false }], words: expect.any(Array) } } } });
    const raw = JSON.stringify([res.body, res.headers]);
    expect(raw).not.toMatch(/Planted|gemini|openrouter/i);
    // No other row, score or feedback of the evaluation is sent.
    expect(raw).not.toMatch(/"(CONTENT|ORGANIZATION|VOCABULARY|MECHANICS|PRESENTATION)":|overall|grade|rubricScores|strength|actionStep/i);
    for (const [name, item] of Object.entries(feedback.rubricScores)) if (name !== 'GRAMMAR' && item?.comment) expect(raw).not.toContain(item.comment);
    for (const id of [doc._id, doc.files[0], demo.assignment._id, demo.assignment.qrToken, demo.klass._id, demo.teacher.user._id, demo.teacher.user.email]) expect(raw).not.toContain(String(id));
  });
  test('when the corrections failed, the part is shown and says that there are no corrections', async () => {
    correct.mockRejectedValue(Object.assign(new Error('synthetic provider failure'), { code: 'AI_PROVIDER_UNAVAILABLE' }));
    const { who, status } = await tried(LONG);
    expect(status).toBe('ready');
    expect((await result(who)).body.data.result).toMatchObject({ corrections: [], correctionsAvailable: false, locked: { score: true, feedback: true } });
  });
  test('"hide error suggestions" on the demo assignment is respected', async () => {
    await Assignment.updateOne({ _id: demo.assignment._id }, { $set: { hideSuggestionsFromStudents: true } });
    const { who } = await tried(LONG);
    const res = await result(who);
    expect(res.body.data.result.corrections[0]).toEqual({ ...SHOWN, suggestedText: undefined });
    expect(JSON.stringify(res.body)).not.toContain('better Students');
  });
  test('before there is a result: only the status, and while it is marked the real page\'s stage (B4)', async () => {
    reads(LONG);
    let open; const gate = new Promise(resolve => { open = resolve; });
    correct.mockImplementation(async input => { await gate; return corrected(input); });
    rubric.mockRejectedValue(Object.assign(new Error('synthetic provider failure'), { code: 'AI_PROVIDER_UNAVAILABLE' }));
    const who = await visitor(), page = await photo();
    expect((await result(who)).body).toEqual({ success: true, data: { status: 'reserved' } });
    await send('image-check', who, page);
    await send('submit', who, page);
    expect((await result(who)).body).toEqual({ success: true, data: { status: 'processing',
      progress: { stage: expect.any(String), percent: expect.any(Number), message: expect.any(String) } } });
    open();
    expect(await settled(who)).toBe('failed');
    expect((await result(who)).body).toEqual({ success: true, data: { status: 'failed' } });
  });
  test('needs the browser and the token of the try, in time, and the trial switched on', async () => {
    const { who } = await tried(LONG), other = await visitor();
    for (const bad of [{}, { 'X-Trial-Token': who['X-Trial-Token'] }, { ...who, 'X-Trial-Token': 'a'.repeat(43) }, { ...who, 'X-Trial-Visitor': other['X-Trial-Visitor'] }]) {
      const res = await result(bad);
      expect([res.status, res.body.code, res.body.data]).toEqual([401, 'TRIAL_SESSION_INVALID', undefined]);
    }
    process.env.FREE_TRIAL_ENABLED = 'false';
    expect((await result(who)).status).toBe(404);
    process.env.FREE_TRIAL_ENABLED = 'true';
    await TrialSession.updateMany({}, { $set: { expiresAt: new Date(0) } });
    expect((await result(who)).body).toMatchObject({ success: false, code: 'TRIAL_EXPIRED' });
  });
  test('a submission that is not a trial is never served, even when a session points to it', async () => {
    const { who } = await tried(LONG);
    await Submission.collection.updateMany({}, { $unset: { freeTrial: 1 } });
    expect((await result(who)).body).toEqual({ success: true, data: { status: 'failed' } });
  });
});

test('every ordinary guest address refuses the trial token', async () => {
  const { who } = await tried(LONG);
  const { _id } = await Submission.findOne().lean();
  const routes = require('../src/routes/guestSubmission.routes').stack.filter(layer => layer.route?.path.includes(':submissionId'))
    .flatMap(layer => Object.keys(layer.route.methods).map(method => [method, layer.route.path]))
    .filter(([, address]) => !address.endsWith('/recover')); // opens nothing: it emails a link to a stored address, and a trial has none
  expect(routes.length).toBeGreaterThan(10);
  for (const [method, address] of routes) for (const header of ['X-Guest-Token', 'X-Recovery-Session']) {
    const url = address.replace(':submissionId', String(_id)).replace(/:\w+/g, '507f1f77bcf86cd799439011');
    const res = await request(app)[method](`/api/guest${url}`).set(who).set(header, who['X-Trial-Token']).send({});
    expect([method, address, header, [401, 403, 404, 410].includes(res.status)]).toEqual([method, address, header, true]);
    expect(JSON.stringify(res.body)).not.toMatch(/Students share|Planted|Shown message/);
  }
});

describe('the progress while it is marked (B4)', () => {
  /** A finished try put back to a running stage: the same fields the marking sets. */
  async function markingAgain(who, fields) {
    await Submission.updateOne({ freeTrial: true }, { $set: { assessmentStatus: 'processing', analysisAttempt: 0, ...fields } });
    expect(await statusNow(who)).toBe('processing');
    return (await result(who)).body.data;
  }

  test('the stages of the real result page, and nothing but the stage, the percent and its sentence', async () => {
    const { who, status } = await tried(sentences(5));
    expect(status).toBe('ready');
    expect(await markingAgain(who, { ocrStatus: 'processing' }))
      .toEqual({ status: 'processing', progress: { stage: 'source', percent: 20, message: 'Checking the submitted handwriting' } });
    const corrections = await markingAgain(who, { ocrStatus: 'completed', correctionStatus: 'processing' });
    expect(corrections).toEqual({ status: 'processing', progress: { stage: 'corrections', percent: 50, message: 'Analyzing writing corrections' } });
    // The same as the real page would say for this submission (submissionProgress.resultProgress), never a guess.
    const { buildCanonicalResultState } = require('../src/services/canonicalResultState.service');
    const submission = await Submission.findOne({ freeTrial: true }).lean();
    const real = buildCanonicalResultState({ submission, feedback: await SubmissionFeedback.findOne({ submissionId: submission._id }).lean() }).processingProgress;
    expect(corrections.progress).toEqual({ stage: real.stage, percent: real.percent, message: real.message });
    expect(JSON.stringify(corrections)).not.toMatch(new RegExp(`Planted|Students share|${submission._id}|attempt|lease|status":"(failed|completed)`, 'u'));
  });

  test('no progress before the file is sent, once the result is ready, or when the real page would not say "processing"', async () => {
    const reserved = await visitor();
    expect((await result(reserved)).body.data).toEqual({ status: 'reserved' });
    const { who } = await tried(sentences(5));
    expect((await result(who)).body.data).not.toHaveProperty('progress');
    // A failed reading while the try may still be retried: the real page says "failed", so the try says only "processing".
    expect(await markingAgain(who, { ocrStatus: 'failed' })).toEqual({ status: 'processing' });
  });

  test('a fault in the progress never breaks the answer: the try is still processing, without a progress', async () => {
    const { who } = await tried(sentences(5));
    const progress = require('../src/services/submissionProgress.service');
    const broken = jest.spyOn(progress, 'resultProgress').mockImplementation(() => { throw new Error('progress broke'); });
    try {
      const res = await Submission.updateOne({ freeTrial: true }, { $set: { assessmentStatus: 'processing', analysisAttempt: 0, ocrStatus: 'processing' } })
        .then(() => result(who));
      expect([res.status, res.body.data]).toEqual([200, { status: 'processing' }]);
      expect(broken).toHaveBeenCalled();
    } finally { broken.mockRestore(); }
  });
});

describe('the half split through the whole try', () => {
  /** "Wb1 ... Wb60": a sentence ends every 7 words, never at a line end (10 words a line). */
  const SEVENS = Array.from({ length: 60 }, (_, i) => `Wb${i + 1}${(i + 1) % 7 ? '' : '.'}`).join(' ');
  const mark = (text, quote, symbol, category, id) => { const startChar = text.indexOf(quote); return startChar < 0 ? [] : [{ ...finding(text, quote, id, `${symbol} message.`)[0],
    symbol, symbolLabel: symbol, category, groupLabel: category }]; };
  test('short writing (60 words, 6 lines) cut at the middle line, inside a sentence: word-level marks stay, the cut\'s own marks go', async () => {
    googleSees(SEVENS);
    correct.mockImplementation(async input => ({ ...corrected(input), corrections: [
      ...mark(input.transcript, 'Wb1 Wb2', 'FRAG', 'GRAMMAR', 'ai_0000000000000011'), // a finished sentence: the writer's
      ...mark(input.transcript, 'Wb7.', 'P', 'MECHANICS', 'ai_0000000000000012'), // the writer's
      ...mark(input.transcript, 'Wb29', 'SP', 'MECHANICS', 'ai_0000000000000013'), // word-level, in the unfinished sentence: kept
      ...mark(input.transcript, 'Wb29 Wb30', 'FRAG', 'GRAMMAR', 'ai_0000000000000014'), // the cut's
      ...mark(input.transcript, 'Wb30', 'P', 'MECHANICS', 'ai_0000000000000015'), // the missing end: the cut's
      ...mark(input.transcript, 'Wb27', 'CONC', 'ORGANIZATION', 'ai_0000000000000016'), // in a finished sentence: kept
      ...mark(input.transcript, 'Wb28. Wb29', 'COH', 'ORGANIZATION', 'ai_0000000000000017'), // reaches into the unfinished sentence: the cut's
      ...mark(input.transcript, 'Wb29', 'P', 'MECHANICS', 'ai_0000000000000018'), // a mark inside it (a missing comma), not its end: kept
    ] }));
    const { who, status } = await tried(SEVENS);
    expect(status).toBe('ready');
    // Under 100 words, the half split applies too: 6 lines, the middle of the writing is after line 3 (30 words; line 3 ends "Wb30").
    const doc = await Submission.findOne().lean();
    expect(flat(doc.sourceTranscriptExact)).toBe(flat(SEVENS.split(' ').slice(0, 30).join(' ')));
    expect(correct.mock.calls[0][0].transcript).not.toMatch(/Wb31/u);
    const { words, corrections, photo } = (await result(who)).body.data.result;
    expect(words).toEqual({ total: 60, shown: 30, locked: 30, label: '+30 more words not marked in the free try' });
    expect(corrections.map(item => [item.symbol, item.quotedText]).sort()).toEqual([['CONC', 'Wb27'], ['FRAG', 'Wb1 Wb2'], ['P', 'Wb29'], ['P', 'Wb7.'], ['SP', 'Wb29']]);
    expect(photo.words).toHaveLength(30);
    // The cut's marks are dropped before they are stored or scored (canonicalCorrectionsPipeline): the store holds what the visitor gets.
    expect(doc.writingCorrections.map(item => item.id).sort()).toEqual(['ai_0000000000000011', 'ai_0000000000000012', 'ai_0000000000000013',
      'ai_0000000000000016', 'ai_0000000000000018']);
  });
  test('a cut at a sentence end keeps every mark, sentence-level ones included', async () => {
    // 6 lines of 10 words, a sentence every 10 words: every line end ends a sentence.
    const TENS = Array.from({ length: 60 }, (_, i) => `Wc${i + 1}${(i + 1) % 10 ? '' : '.'}`).join(' ');
    googleSees(TENS);
    correct.mockImplementation(async input => ({ ...corrected(input), corrections: [...mark(input.transcript, 'Wc29 Wc30.', 'FRAG', 'GRAMMAR', 'ai_0000000000000021'),
      ...mark(input.transcript, 'Wc30.', 'P', 'MECHANICS', 'ai_0000000000000022')] }));
    const { who } = await tried(TENS);
    const { words, corrections } = (await result(who)).body.data.result;
    expect(words).toMatchObject({ shown: 30, locked: 30 });
    expect(corrections.map(item => item.symbol)).toEqual(['FRAG', 'P']);
  });
  test('without word positions: today\'s rule (the first 100 words up to a sentence end)', async () => {
    const { who } = await tried(LONG); // this fake Google finds no words
    expect((await result(who)).body.data.result.words).toMatchObject({ total: 160, shown: 96, locked: 64 });
  });
});

describe('the Grammar card (the one part of the AI-assisted Evaluation a guest sees)', () => {
  const mark = (text, quote, symbol, id) => { const startChar = text.indexOf(quote); return startChar < 0 ? [] : [{ ...finding(text, quote, id, `${symbol} message.`)[0],
    symbol, symbolLabel: symbol, category: 'GRAMMAR', groupLabel: 'GRAMMAR' }]; };
  const SEVENS = Array.from({ length: 60 }, (_, i) => `Wd${i + 1}${(i + 1) % 7 ? '' : '.'}`).join(' ');
  async function grammarTry() {
    googleSees(SEVENS);
    correct.mockImplementation(async input => ({ ...corrected(input), corrections: [
      ...mark(input.transcript, 'Wd1 Wd2', 'FRAG', 'ai_0000000000000031'), ...mark(input.transcript, 'Wd12', 'AGR', 'ai_0000000000000032'),
      ...mark(input.transcript, 'Wd29 Wd30', 'FRAG', 'ai_0000000000000033')] })); // the last one: the cut's, never stored or scored
    return tried(SEVENS);
  }
  test('scored without the cut\'s mark: it is dropped before it is stored or scored, and the stored row is sent as it is', async () => {
    const { who } = await grammarTry();
    const feedback = await SubmissionFeedback.findOne().lean(), stored = feedback.rubricScores.GRAMMAR;
    // The evaluation scored the writer's two marks from the corrections; the cut's Fragment never reached the store or the score.
    expect((await Submission.findOne({ freeTrial: true }).lean()).writingCorrections.map(item => item.quotedText).sort()).toEqual(['Wd1 Wd2', 'Wd12']);
    expect(feedback.scoringAudit.scoringSourceByCategory.GRAMMAR).toBe('canonical_corrections');
    expect(stored.comment).toMatch(/^2 grammar issues detected\./);
    const { evaluation, corrections, words } = (await result(who)).body.data.result;
    expect(corrections.filter(item => item.category === 'GRAMMAR').map(item => item.quotedText)).toEqual(['Wd1 Wd2', 'Wd12']);
    expect(evaluation).toEqual({ grammar: { score: stored.score, maxScore: stored.maxScore, comment: expect.stringMatching(/^2 grammar issues detected\./) }, words: 30 });
    expect(evaluation.words).toBe(words.shown);
    expect(evaluation.grammar.comment).toBe(stored.comment);
  });
  test('none when the Grammar score was not calculated from the corrections (the AI fallback reads the cut sentence too), or it is not recorded', async () => {
    const { who } = await grammarTry();
    expect((await result(who)).body.data.result.evaluation).not.toBeNull();
    await SubmissionFeedback.updateOne({}, { $set: { 'scoringAudit.scoringSourceByCategory.GRAMMAR': 'prepared_rubric' } });
    expect((await result(who)).body.data.result.evaluation).toBeNull();
    await SubmissionFeedback.updateOne({}, { $set: { 'scoringAudit.scoringSourceByCategory.GRAMMAR': 'reused_canonical_evaluation' } });
    expect((await result(who)).body.data.result.evaluation).toBeNull();
    await SubmissionFeedback.updateOne({}, { $unset: { scoringAudit: 1 } });
    expect((await result(who)).body.data.result.evaluation).toBeNull();
  });
  test('none while the evaluation is not finished, when it failed, or without one', async () => {
    const { who } = await grammarTry();
    const seen = [];
    for (const evaluationStatus of ['partial', 'failed', 'pending']) {
      await SubmissionFeedback.updateOne({}, { $set: { evaluationStatus } });
      seen.push([evaluationStatus, (await result(who)).body.data.result.evaluation]);
    }
    expect(seen).toEqual([['partial', null], ['failed', null], ['pending', null]]);
    await SubmissionFeedback.deleteMany({});
    expect((await result(who)).body.data.result.evaluation).toBeNull();
  });
  test('none when the evaluation policy turned grammar scoring off (its row would read as a full score)', async () => {
    const { who } = await grammarTry();
    await SubmissionFeedback.updateOne({}, { $set: { 'evaluationPolicy.checks.grammarSpelling': false } });
    expect((await result(who)).body.data.result.evaluation).toBeNull();
  });
});
