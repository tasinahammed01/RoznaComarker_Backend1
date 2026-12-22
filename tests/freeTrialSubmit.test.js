'use strict';
// The free trial, commit B4: image check, submit, page limit and running limit, through the real routes, upload, handwriting evidence,
// marking pipeline and recovery worker. Only the paid providers are fakes, and every call to them is counted. Invented text only.
process.env.JWT_SECRET = 'free-trial-submit-secret';
process.env.NODE_ENV = 'test';
process.env.UPLOAD_BASE_PATH = `uploads/free-trial-submit-${process.pid}`;
process.env.MAX_FILE_SIZE = String(50 * 1024 * 1024); // the trial has its own, lower limit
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
const request = require('supertest');
const sharp = require('sharp');
const { PDFDocument, StandardFonts } = require('pdf-lib');

const network = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); });
const originalFetch = globalThis.fetch;
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { classWithEssay } = require('./helpers/similarityFixtures');
const { createApp } = require('./helpers/freeTrialApp');
const { annotation } = require('./fixtures/orientationAnnotation');
const Assignment = require('../src/models/assignment.model');
const CreditTransaction = require('../src/models/CreditTransaction');
const File = require('../src/models/File');
const SimilarityFingerprint = require('../src/models/SimilarityFingerprint');
const Submission = require('../src/models/Submission');
const TrialCounter = require('../src/models/TrialCounter');
const TrialSession = require('../src/models/TrialSession');
const User = require('../src/models/user.model');
const credits = require('../src/services/assessmentCreditRouter.service');
const coordinator = require('../src/services/semanticCorrectionCoordinator.service');
const email = require('../src/services/email.service');
const gateway = require('../src/services/aiGateway.service');
const recovery = require('../src/services/assessmentRecovery.service');
const rubricAI = require('../src/services/semanticRubricAssessment.service');
const contract = require('../src/services/gptVisionExact/contract');
const sourcePreflight = require('../src/services/gptVisionExact/preflight');

jest.setTimeout(120000);
const FULL = "Today's free tries are used up. Try again tomorrow or create a free account.";
const ESSAY = 'Social media helps students share notes with classmates after lectures. It also distracts them during study time. '
  + 'Students should silence notifications while reading and protect their privacy online.';
const reading = { version: contract.VERSION, activeTranscript: ESSAY, uncertainties: [],
  physicalLines: [{ segments: [{ classification: 'STUDENT_ACTIVE_TEXT', text: ESSAY, confidence: 1 }] }] };
const correction = { id: 'SP-0', category: 'MECHANICS', symbol: 'SP', source: 'AI', quotedText: 'Social media', suggestedText: 'Better words', message: 'Revise this wording.',
  correctionKind: 'localized', severity: 'medium', confidence: 0.99, startChar: 0, endChar: 12, page: 1 };
const corrected = () => ({ status: 'completed', corrections: [{ ...correction }], diagnostics: { rawCorrectionCount: 1 }, metrics: { attempts: [] },
  coverage: { complete: true, coverageComplete: true, totalChunks: 1, successfulChunks: 1, failedChunks: 0, structuralPassStatus: 'completed',
    categoryCoverageComplete: { CONTENT: true, ORGANIZATION: true, VOCABULARY: true, GRAMMAR: true, MECHANICS: true } } });
const marked = input => ({ sourceHash: input.sourceHash, status: 'completed', provider: 'openrouter', model: 'google/gemini-3.8-flash',
  categories: Object.fromEntries(['CONTENT', 'ORGANIZATION', 'VOCABULARY', 'GRAMMAR', 'MECHANICS'].map(category => [category, { score: 15, maxScore: 20,
    comment: 'Clear but brief.', issueCount: 1, strengthEvidence: [{ quotedText: 'Social media helps students share notes', explanation: 'A clear idea.' }], improvementEvidence: [] }])),
  customCriteria: (input.customRubric?.criteria || []).map(criterion => ({ criterionId: criterion.id, levelTitle: criterion.levels[0].title, percentage: criterion.levels[0].percentage, comment: 'Clear.', evidence: [] })), metrics: {} });
const RUBRIC = { criteria: ['Ideas', 'Language'].map(name => ({ name, weight: 50, levels: [
  { title: 'Strong', score: 10, description: 'Clear and detailed.' }, { title: 'Weak', score: 4, description: 'Hard to follow.' }] })) };

const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
const storedUploads = () => { try { return fs.readdirSync(path.join(uploadRoot, 'submissions')); } catch { return []; } };
let app, demo, correct, rubric, serial = 0;
const paid = () => ({ google: mockGoogle.mock.calls.length, reader: gateway.providerAttempt.mock.calls.length, corrections: correct.mock.calls.length, rubric: rubric.mock.calls.length });
const NOTHING = { google: 0, reader: 0, corrections: 0, rubric: 0 };
const CHECKED = { google: 1, reader: 1, corrections: 0, rubric: 0 };

beforeAll(async () => { globalThis.fetch = jest.fn(async () => network()); await connectInMemoryMongo(); await Submission.init(); app = createApp(); });
afterAll(async () => { globalThis.fetch = originalFetch; await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); jest.clearAllMocks(); await seedTestPlans();
  fs.rmSync(path.join(uploadRoot, 'submissions'), { recursive: true, force: true });
  demo = await classWithEssay({ label: 'demo' });
  await Assignment.updateOne({ _id: demo.assignment._id }, { $set: { rubrics: RUBRIC } });
  Object.assign(process.env, { FREE_TRIAL_ENABLED: 'true', FREE_TRIAL_ASSIGNMENT_ID: String(demo.assignment._id), OCR_SOURCE_MODE: 'gpt_vision_exact',
    OCR_GPT_VISION_MODEL: 'openai/gpt-6-astra', OPENROUTER_API_KEY: 'mock-only', HANDWRITING_MECHANICS_CHECK_ENABLED: 'true', SIMILARITY_ENABLED: 'true' });
  mockGoogle.mockImplementation(async () => [{ fullTextAnnotation: annotation() }]);
  jest.spyOn(gateway, 'providerAttempt').mockImplementation(async o => ({ returnedModel: o.entry.model, content: JSON.stringify(reading) }));
  correct = jest.spyOn(coordinator, 'analyze').mockImplementation(async () => corrected());
  rubric = jest.spyOn(rubricAI, 'assess').mockImplementation(async input => marked(input));
});
afterEach(() => {
  jest.restoreAllMocks();
  for (const name of Object.keys(process.env)) if (/^(FREE_TRIAL_|OCR_SOURCE_MODE|OCR_GPT_VISION|OPENROUTER_API_KEY|HANDWRITING_MECHANICS|SIMILARITY_ENABLED)/.test(name)) delete process.env[name];
  expect(network).not.toHaveBeenCalled();
});

const photo = () => { serial += 1; return sharp({ create: { width: 800, height: 1000, channels: 3, background: { r: 200, g: serial % 250, b: 90 } } }).png().toBuffer(); };
async function pdf(pages) { const doc = await PDFDocument.create(); for (let i = 0; i < pages; i += 1) doc.addPage([400, 500]).drawRectangle({ x: 20 + i, y: 20, width: 200, height: 90 }); return Buffer.from(await doc.save()); }
async function visitor() {
  serial += 1;
  const visitorId = crypto.randomUUID();
  const res = await request(app).post('/api/trial/start').set('X-Forwarded-For', `198.51.${Math.floor(serial / 250)}.${serial % 250}`).send({ visitorId, consentAccepted: true });
  expect(res.status).toBe(201);
  return { 'X-Trial-Visitor': visitorId, 'X-Trial-Token': res.body.data.token };
}
const send = (route, who, bytes, name = 'page.png', contentType = 'image/png') => request(app).post(`/api/trial/${route}`).set(who || {}).attach('file', bytes, { filename: name, contentType });
const check = (who, bytes, ...rest) => send('image-check', who, bytes, ...rest);
const submit = (who, bytes, ...rest) => send('submit', who, bytes, ...rest);
const mine = who => request(app).get('/api/trial/try').set(who);
async function settled(who) { for (let i = 0; i < 400; i += 1) { const status = (await mine(who)).body.data.status; if (status !== 'processing') return status; await new Promise(r => setTimeout(r, 25)); } throw new Error('still processing'); }
/** The charge is the last step of a marking, just after the result is complete. */
async function charges() { for (let i = 0; i < 200 && await Submission.exists({ analysisLeaseOwner: { $exists: true } }); i += 1) await new Promise(r => setTimeout(r, 25)); return CreditTransaction.countDocuments({ type: 'ASSESSMENT_DEBIT' }); }
const answered = res => [res.status, res.body.code];
/** Nothing that names the demo class, its teacher or the result may be in an answer to the visitor. */
function expectClean(res) {
  const text = JSON.stringify([res.body, res.headers]);
  for (const secret of [demo.assignment._id, demo.assignment.qrToken, demo.klass._id, demo.teacher.user._id, demo.teacher.user.email]) expect(text).not.toContain(String(secret));
  expect(text).not.toMatch(/Social media|qrToken|score|feedback|correction|submissionId/i);
}

describe('the whole way', () => {
  test('check, submit and marking: exactly one orientation check, one handwriting read, one position read, one correction and one rubric call', async () => {
    const who = await visitor(), page = await photo();
    const checked = await check(who, page);
    expect(checked.status).toBe(200);
    expect(checked.body).toEqual({ success: true, data: { status: 'ready', checksLeft: 1, message: expect.any(String) } });
    expect(paid()).toEqual(CHECKED);
    const sent = await submit(who, page);
    expect(sent.status).toBe(202);
    expect(sent.body).toEqual({ success: true, data: { status: 'processing', token: who['X-Trial-Token'] } });
    expect(await settled(who)).toBe('ready');
    const result = await mine(who);
    expect(result.body).toEqual({ success: true, data: { status: 'ready', token: who['X-Trial-Token'] } });
    [checked, sent, result].forEach(expectClean);
    // The spacing check and the similarity index are switched on above: neither ran. Google twice: the orientation check, then the word positions.
    expect(paid()).toEqual({ google: 2, reader: 1, corrections: 1, rubric: 1 });
    expect(await SimilarityFingerprint.countDocuments()).toBe(0);
    expect(await charges()).toBe(1);
    const doc = await Submission.findOne().lean();
    expect(doc).toMatchObject({ freeTrial: true, submissionMode: 'guest', assessmentStatus: 'complete' });
    expect(doc.qrToken).toBeUndefined();
    expect(email.sendGuestSubmissionEmail).not.toHaveBeenCalled();
    expect(email.sendTeacherSubmissionEmail).not.toHaveBeenCalled();
  });

  test('a two-page PDF is accepted: one read, one orientation check and one position read per page', async () => {
    const who = await visitor(), file = await pdf(2);
    expect((await check(who, file, 'essay.pdf', 'application/pdf')).body.data.status).toBe('ready');
    expect(paid()).toEqual({ google: 2, reader: 2, corrections: 0, rubric: 0 });
    expect((await submit(who, file, 'essay.pdf', 'application/pdf')).status).toBe(202);
    expect(await settled(who)).toBe('ready');
    expect(paid()).toEqual({ google: 4, reader: 2, corrections: 1, rubric: 1 });
  });

  test('sending the same try again answers its status and costs nothing', async () => {
    const who = await visitor(), page = await photo();
    await check(who, page);
    const both = await Promise.all([submit(who, page), submit(who, page)]);
    expect(both.some(res => res.status === 202)).toBe(true);
    both.forEach(expectClean);
    await settled(who);
    const before = paid();
    const again = await submit(who, await photo());
    expect([again.status, again.body.data]).toEqual([202, { status: 'ready', token: who['X-Trial-Token'] }]);
    expect(answered(await check(who, page))).toEqual([409, 'TRIAL_ALREADY_USED']);
    expect(paid()).toEqual(before);
    expect(await Submission.countDocuments()).toBe(1);
  });

  test('the optional second handwriting reader is left out for a trial', async () => {
    const pages = jest.spyOn(sourcePreflight, 'checkPages');
    await check(await visitor(), await photo());
    expect(pages.mock.calls[0][2].env.OCR_GPT_VISION_SECOND_READER).toBe('off');
  });
});

describe('no paid call without a valid reserved slot', () => {
  const doors = [['image-check', check], ['submit', submit]];
  test.each(doors)('%s: no token, a made-up token, another browser and an expired slot are refused before the file is kept', async (_name, door) => {
    const who = await visitor(), other = await visitor(), page = await photo();
    for (const bad of [{}, { ...who, 'X-Trial-Token': 'a'.repeat(43) }, { ...who, 'X-Trial-Visitor': other['X-Trial-Visitor'] }, { 'X-Trial-Token': who['X-Trial-Token'] }])
      expect(answered(await door(bad, page))).toEqual([401, 'TRIAL_SESSION_INVALID']);
    await TrialSession.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect(answered(await door(who, page))).toEqual([409, 'TRIAL_EXPIRED']);
    expect(paid()).toEqual(NOTHING);
    expect(storedUploads()).toEqual([]);
  });
  test.each(doors)('%s is 404 while the trial is off', async (_name, door) => {
    const who = await visitor();
    process.env.FREE_TRIAL_ENABLED = 'false';
    expect((await door(who, await photo())).status).toBe(404);
    expect(paid()).toEqual(NOTHING);
  });
  test.each(doors)('%s: no credits left is told in plain words before the upload', async (_name, door) => {
    const who = await visitor();
    jest.spyOn(credits, 'canRunAssessment').mockResolvedValue({ allowed: false, availableCredits: 0 });
    const res = await door(who, await photo());
    expect([...answered(res), res.body.message]).toEqual([429, 'TRIAL_FULL', FULL]);
    expect(paid()).toEqual(NOTHING);
    expect(storedUploads()).toEqual([]);
  });
  test.each(doors)('%s: no room left to store files is found out before the upload', async (_name, door) => {
    const who = await visitor();
    await User.updateOne({ _id: demo.teacher.user._id }, { $set: { 'usage.storageMB': 495 } });
    expect(answered(await door(who, await photo()))).toEqual([503, 'TRIAL_UNAVAILABLE']);
    expect(paid()).toEqual(NOTHING);
    expect(storedUploads()).toEqual([]);
  });
  test('a slot that expires while the file is uploading is refused and nothing is read', async () => {
    const who = await visitor(), page = await photo();
    await check(who, page);
    const before = paid();
    const pagesFor = sourcePreflight.pagesFor;
    jest.spyOn(sourcePreflight, 'pagesFor').mockImplementation(async file => { await TrialSession.updateMany({}, { $set: { expiresAt: new Date(0) } }); return pagesFor(file); });
    expect(answered(await submit(who, page))).toEqual([409, 'TRIAL_EXPIRED']);
    expect(await Submission.countDocuments()).toBe(0);
    expect(paid()).toEqual(before);
    expect(storedUploads()).toEqual([]);
  });
});

describe('limits before any paid call', () => {
  const refused = async (res, status, code) => {
    expect(answered(res)).toEqual([status, code]);
    expect(paid()).toEqual(NOTHING);
    expect(storedUploads()).toEqual([]);
    expect((await TrialSession.findOne().lean()).imageChecks || 0).toBe(0); // a refused file does not use up a check
  };
  test('a PDF of 3 pages', async () => refused(await check(await visitor(), await pdf(3), 'a.pdf', 'application/pdf'), 400, 'TRIAL_TOO_MANY_PAGES'));
  test('a PDF that cannot be opened', async () => refused(await check(await visitor(), Buffer.from('%PDF-1.7 broken'), 'a.pdf', 'application/pdf'), 400, 'TRIAL_FILE_INVALID'));
  test('a file over 10 MB, also when the server allows more elsewhere', async () =>
    refused(await check(await visitor(), Buffer.concat([await photo(), Buffer.alloc(10 * 1024 * 1024)])), 413, 'TRIAL_FILE_TOO_LARGE'));
  test('two files', async () => refused(await check(await visitor(), await photo()).attach('file', await photo(), 'b.png'), 400, 'TRIAL_ONE_FILE'));
  test('no file', async () => refused(await request(app).post('/api/trial/image-check').set(await visitor()).field('x', '1'), 400, 'TRIAL_ONE_FILE'));
  test('another file type', async () => refused(await check(await visitor(), Buffer.from('plain'), 'a.txt', 'text/plain'), 400, 'TRIAL_FILE_INVALID'));
  test('another file type under an image name', async () => {
    const res = await check(await visitor(), Buffer.from('plain text, not an image'));
    expect(res.status).toBe(400);
    expect(paid()).toEqual(NOTHING);
    expect(storedUploads()).toEqual([]);
  });

  test('2 image checks per try, also when 6 arrive at the same moment', async () => {
    const who = await visitor(), pages = await Promise.all(Array.from({ length: 6 }, photo));
    const codes = (await Promise.all(pages.map(page => check(who, page)))).map(res => res.body.code || res.body.data.status);
    expect(codes.filter(code => code === 'ready')).toHaveLength(2);
    expect(codes.filter(code => code === 'TRIAL_CHECKS_USED')).toHaveLength(4);
    expect(paid().reader).toBe(2);
  });
  test('checking the same good file again is free and does not count', async () => {
    const who = await visitor(), page = await photo();
    await check(who, page);
    expect((await check(who, page)).body.data).toMatchObject({ status: 'ready', checksLeft: 1 });
    expect(paid()).toEqual(CHECKED);
  });
  test('abandoning starts does not give endless image checks: the day allows 2 per slot, then everyone is told before the upload', async () => {
    process.env.FREE_TRIAL_DAILY_CAP = '1';
    for (let round = 0; round < 2; round += 1) {
      const who = await visitor();
      expect((await check(who, await photo())).body.data.status).toBe('ready');
      await TrialSession.updateMany({ state: 'reserved' }, { $set: { expiresAt: new Date(0) } });
    }
    expect(paid().reader).toBe(2);
    expect((await request(app).get('/api/trial/status')).body.data.available).toBe(false);
    const late = await request(app).post('/api/trial/start').send({ visitorId: crypto.randomUUID(), consentAccepted: true });
    expect([...answered(late), late.body.message]).toEqual([429, 'TRIAL_FULL', FULL]);
  });
  test('someone who holds a slot is told before the upload when the day has no checks left', async () => {
    const who = await visitor();
    await TrialCounter.create({ _id: `checks:day:${new Date().toISOString().slice(0, 10)}`, count: 20, expiresAt: new Date() });
    const res = await check(who, await photo());
    expect([...answered(res), res.body.message]).toEqual([429, 'TRIAL_FULL', FULL]);
    expect(paid()).toEqual(NOTHING);
    expect(storedUploads()).toEqual([]);
  });
  test('when the paid reading of a checked file is gone, the submit refuses instead of paying for it again', async () => {
    const who = await visitor(), page = await photo();
    await check(who, page);
    const before = paid();
    await require('../src/models/SourceFidelityEvidence').deleteMany({});
    expect(answered(await submit(who, page))).toEqual([503, 'TRIAL_UNAVAILABLE']);
    expect(paid()).toEqual(before);
    expect(await Submission.countDocuments()).toBe(0);
    expect((await mine(who)).body.data.status).toBe('reserved');
  });
  test('a file that was not checked, or did not pass, cannot be submitted', async () => {
    const who = await visitor(), page = await photo();
    expect(answered(await submit(who, page))).toEqual([422, 'TRIAL_CHECK_NEEDED']);
    gateway.providerAttempt.mockImplementation(async () => { throw Object.assign(new Error('synthetic'), { code: 'AI_PROVIDER_PERMISSION_DENIED' }); });
    const failed = await check(who, page);
    expect(failed.body.data.status).not.toBe('ready');
    expectClean(failed);
    const before = paid();
    expect(answered(await submit(who, page))).toEqual([422, 'TRIAL_CHECK_NEEDED']);
    expect(paid()).toEqual(before);
    expect(await Submission.countDocuments()).toBe(0);
    expect(storedUploads()).toEqual([]);
  });
});

describe('a text that is too long', () => {
  const TOO_LONG = 'This text is too long for a free try, please upload a shorter one.';
  const WORD = ['Students ', 'often ', 'share ', 'their ', 'notes ', 'after ', 'class ', 'with ', 'good ', 'friends. '];
  const wordsOf = count => Array.from({ length: count }, (_, i) => WORD[i % WORD.length]).join('').trim();
  /** The reader returns this text, ten words on a line. */
  function reads(text) {
    const lines = text.match(/(?:\S+\s*){1,10}/gu).map(line => line.trim());
    gateway.providerAttempt.mockImplementation(async o => ({ returnedModel: o.entry.model, content: JSON.stringify({ version: contract.VERSION, uncertainties: [],
      activeTranscript: lines.join('\n'), physicalLines: lines.map(line => ({ segments: [{ classification: 'STUDENT_ACTIVE_TEXT', text: line, confidence: 1 }] })) }) }));
  }
  async function refused(who, bytes, ...rest) {
    const res = await check(who, bytes, ...rest);
    expect([...answered(res), res.body.message]).toEqual([422, 'TRIAL_TEXT_TOO_LONG', TOO_LONG]);
    expect(res.body.data).toEqual({ checksLeft: 1 });
    expectClean(res);
    const before = paid();
    expect(before).toMatchObject({ corrections: 0, rubric: 0 });
    expect(answered(await submit(who, bytes, ...rest))).toEqual([422, 'TRIAL_CHECK_NEEDED']);
    expect(paid()).toEqual(before);
    expect(await Submission.countDocuments()).toBe(0);
    expect(storedUploads()).toEqual([]);
    expect((await mine(who)).body.data.status).toBe('reserved'); // a shorter text may still be sent
  }
  test('601 words: told at the file check, no correction or scoring call, and a shorter text can still be sent', async () => {
    const who = await visitor(), short = await photo();
    reads(wordsOf(601));
    await refused(who, await photo());
    expect(paid()).toEqual(CHECKED);
    reads(ESSAY);
    expect((await check(who, short)).body.data).toMatchObject({ status: 'ready', checksLeft: 0 });
    expect((await submit(who, short)).status).toBe(202);
    expect(await settled(who)).toBe('ready');
  });
  test('exactly 600 words is accepted', async () => {
    reads(wordsOf(600));
    const who = await visitor(), page = await photo();
    expect((await check(who, page)).body.data.status).toBe('ready');
    expect((await submit(who, page)).status).toBe(202);
    expect(await settled(who)).toBe('ready');
  });
  test('FREE_TRIAL_MAX_INPUT_WORDS sets the limit, and the pages are counted together', async () => {
    process.env.FREE_TRIAL_MAX_INPUT_WORDS = '50';
    reads(wordsOf(30));
    expect((await check(await visitor(), await photo())).body.data.status).toBe('ready');
    await refused(await visitor(), await pdf(2), 'essay.pdf', 'application/pdf');
  });
  test('words without spaces between them do not get around the limit', async () => {
    reads(Array.from({ length: 100 }, () => 'student/'.repeat(8)).join(' '));
    await refused(await visitor(), await photo());
  });
  test('a typed PDF is counted from its own text, without a handwriting read', async () => {
    process.env.FREE_TRIAL_MAX_INPUT_WORDS = '50';
    const doc = await PDFDocument.create(), font = await doc.embedFont(StandardFonts.Helvetica), page = doc.addPage([595, 842]);
    wordsOf(60).match(/(?:\S+\s*){1,10}/gu).forEach((line, i) => page.drawText(line.trim(), { x: 50, y: 780 - i * 30, size: 14, font }));
    page.drawRectangle({ x: 50, y: 60, width: 480, height: 420 }); // enough ink for the basic picture check
    await refused(await visitor(), Buffer.from(await doc.save()), 'typed.pdf', 'application/pdf');
    expect(paid().reader).toBe(0);
  });
  test('the submit counts again: a limit lowered after the check is kept, and the visitor keeps the slot', async () => {
    const who = await visitor(), page = await photo();
    reads(wordsOf(100));
    await check(who, page);
    const before = paid();
    process.env.FREE_TRIAL_MAX_INPUT_WORDS = '50';
    const res = await submit(who, page);
    expect([...answered(res), res.body.message]).toEqual([422, 'TRIAL_TEXT_TOO_LONG', TOO_LONG]);
    expect(paid()).toEqual(before);
    expect(await Submission.countDocuments()).toBe(0);
    expect(storedUploads()).toEqual([]);
    expect((await mine(who)).body.data.status).toBe('reserved');
  });
  test('a reader that shows the text only during marking cannot be used for a trial: not available, before the upload', async () => {
    const who = await visitor(), page = await photo();
    process.env.OCR_SOURCE_MODE = 'legacy';
    expect((await request(app).get('/api/trial/status')).body.data).toEqual({ enabled: true, available: false });
    for (const door of [check, submit]) expect(answered(await door(who, page))).toEqual([503, 'TRIAL_UNAVAILABLE']);
    expect(paid()).toEqual(NOTHING);
    expect(storedUploads()).toEqual([]);
  });
});

describe('two trials at a time', () => {
  test('5 submits at the same moment: 2 are marked, 3 are told to come back, and those keep their slot', async () => {
    let open; const gate = new Promise(resolve => { open = resolve; });
    correct.mockImplementation(async () => { await gate; return corrected(); });
    const people = [];
    for (let i = 0; i < 5; i += 1) { const who = await visitor(), page = await photo(); await check(who, page); people.push({ who, page }); }
    const sent = await Promise.all(people.map(({ who, page }) => submit(who, page)));
    const busy = sent.map((res, i) => ({ res, ...people[i] })).filter(({ res }) => res.status !== 202);
    expect(busy).toHaveLength(3);
    for (const { res, who } of busy) {
      expect(answered(res)).toEqual([503, 'TRIAL_BUSY']);
      expect(res.body.message).toMatch(/few minutes/);
      expect((await mine(who)).body.data.status).toBe('reserved');
    }
    expect(await Submission.countDocuments()).toBe(2);
    expect(storedUploads()).toHaveLength(2);
    open();
    for (let i = 0; i < 5; i += 1) if (sent[i].status === 202) expect(await settled(people[i].who)).toBe('ready');
    // A place is free again as soon as one is finished.
    expect((await submit(busy[0].who, busy[0].page)).status).toBe(202);
    expect(await settled(busy[0].who)).toBe('ready');
    expect(paid().corrections).toBe(3);
  });
});

describe('failure', () => {
  test('a marking that fails is not tried again and charges no credit; its place becomes free', async () => {
    process.env.FREE_TRIAL_MAX_RUNNING = '1';
    rubric.mockRejectedValue(Object.assign(new Error('synthetic provider failure'), { code: 'AI_PROVIDER_UNAVAILABLE', retryable: true }));
    const who = await visitor(), page = await photo();
    await check(who, page);
    await submit(who, page);
    expect(await settled(who)).toBe('failed');
    const before = paid();
    expect(before).toEqual({ google: 2, reader: 1, corrections: 1, rubric: 1 });
    const doc = await Submission.findOne().lean();
    expect(await Submission.countDocuments(recovery.dueWorkQuery(new Date(Date.now() + 7 * 86400000), recovery.workerConfig().maxAttempts))).toBe(0);
    expect(await recovery.processSubmission(doc._id, doc.ocrJobId)).toEqual({ status: 'not_claimed' });
    expect(paid()).toEqual(before);
    expect(await charges()).toBe(0);
    rubric.mockImplementation(async input => marked(input));
    const next = await visitor(), other = await photo();
    await check(next, other);
    expect((await submit(next, other)).status).toBe(202);
    expect(await settled(next)).toBe('ready');
  });
  test('when only the corrections fail, the marks still arrive as for any essay, and the corrections are not paid for again', async () => {
    correct.mockRejectedValue(Object.assign(new Error('synthetic provider failure'), { code: 'AI_PROVIDER_UNAVAILABLE', retryable: true }));
    const who = await visitor(), page = await photo();
    await check(who, page);
    await submit(who, page);
    expect(await settled(who)).toBe('ready');
    await charges(); // the marking is over
    expect(paid()).toEqual({ google: 2, reader: 1, corrections: 1, rubric: 1 });
    const doc = await Submission.findOne().lean();
    expect(doc.semanticStatus).toBe('failed');
    expect(doc.correctionRetry?.automaticCount || 0).toBe(0); // every other essay gets one more correction run ten seconds later
    expect(await Submission.countDocuments(recovery.dueWorkQuery(new Date(Date.now() + 7 * 86400000), recovery.workerConfig().maxAttempts))).toBe(0);
  });
  test('when the submission cannot be saved, the visitor keeps the slot, the place is free and no file or storage stays behind', async () => {
    process.env.FREE_TRIAL_MAX_RUNNING = '1';
    const who = await visitor(), page = await photo();
    await check(who, page);
    const before = paid();
    jest.spyOn(Submission, 'create').mockRejectedValueOnce(new Error('synthetic database failure'));
    const res = await submit(who, page);
    expect(answered(res)).toEqual([503, 'TRIAL_UNAVAILABLE']);
    expect(JSON.stringify(res.body)).not.toContain('synthetic');
    expect(await File.countDocuments()).toBe(0);
    expect(storedUploads()).toEqual([]);
    expect((await User.findById(demo.teacher.user._id).lean()).usage?.storageMB || 0).toBe(0);
    expect(paid()).toEqual(before);
    expect((await submit(who, page)).status).toBe(202);
    expect(await settled(who)).toBe('ready');
  });
  test('a server that dies while marking: the try reads as failed once its lease is over', async () => {
    let open; const gate = new Promise(resolve => { open = resolve; });
    correct.mockImplementation(async () => { await gate; return corrected(); });
    const who = await visitor(), page = await photo();
    await check(who, page);
    await submit(who, page);
    for (let i = 0; i < 200 && !correct.mock.calls.length; i += 1) await new Promise(r => setTimeout(r, 25));
    expect((await mine(who)).body.data.status).toBe('processing');
    await Submission.updateMany({}, { $set: { analysisLeaseExpiresAt: new Date(0) } });
    expect((await mine(who)).body.data.status).toBe('failed');
    open();
    await new Promise(r => setTimeout(r, 500));
  });
});

test('a used try keeps its place in the daily cap', async () => {
  process.env.FREE_TRIAL_DAILY_CAP = '1';
  const who = await visitor(), page = await photo();
  await check(who, page);
  await submit(who, page);
  await settled(who);
  const res = await request(app).post('/api/trial/start').send({ visitorId: crypto.randomUUID(), consentAccepted: true });
  expect(res.body.message).toBe(FULL);
  expect((await TrialCounter.findById(`day:${new Date().toISOString().slice(0, 10)}`).lean()).count).toBe(1);
});
