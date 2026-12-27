'use strict';
// The full result of a kept free try (services/freeTrialFull.service.js): the whole text checked once per account, seen by its owner only, paid
// by the demo teacher. The trials are made through the real routes, upload, stored reading and marking pipeline; only the paid providers and
// Firebase are fakes, and every paid call is counted. Invented text and people only.
process.env.JWT_SECRET = 'free-trial-full-secret';
process.env.NODE_ENV = 'test';
process.env.UPLOAD_BASE_PATH = `uploads/free-trial-full-${process.pid}`;
const mockGoogle = jest.fn();
jest.mock('@google-cloud/vision', () => ({ ImageAnnotatorClient: jest.fn(() => ({ documentTextDetection: mockGoogle })) }));
const mockFirebase = { updateUser: jest.fn(async () => ({})), revokeRefreshTokens: jest.fn(async () => undefined), verifyIdToken: jest.fn() };
jest.mock('../src/config/firebase', () => ({ auth: () => mockFirebase }));
jest.mock('../src/middlewares/rateLimit.middleware', () => {
  const original = jest.requireActual('../src/middlewares/rateLimit.middleware');
  return { ...original, createSensitiveRateLimiter: options => original.createSensitiveRateLimiter({ ...options, limit: 100000 }),
    createUserRateLimiter: options => original.createUserRateLimiter({ ...options, limit: 100000 }) };
});
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const sharp = require('sharp');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { classWithEssay, person } = require('./helpers/similarityFixtures');
const { createApp } = require('./helpers/freeTrialApp');
const { annotation } = require('./fixtures/orientationAnnotation');
const model = name => require(`../src/models/${name}`);
const Assignment = model('assignment.model');
const CreditTransaction = model('CreditTransaction');
const CreditWallet = model('CreditWallet');
const Evidence = model('SourceFidelityEvidence');
const File = model('File');
const Plan = model('Plan');
const Practice = model('AdaptivePracticeSession');
const PracticeAttempt = model('AdaptivePracticeAttempt');
const Submission = model('Submission');
const SubmissionFeedback = model('SubmissionFeedback');
const TrialFullCheck = model('TrialFullCheck');
const TrialSession = model('TrialSession');
const User = model('user.model');
const checkAI = require('../src/services/adaptivePracticeCheckAI.service');
const generationAI = require('../src/services/adaptivePracticeGenerationAI.service');
const coordinator = require('../src/services/semanticCorrectionCoordinator.service');
const gateway = require('../src/services/aiGateway.service');
const rubricAI = require('../src/services/semanticRubricAssessment.service');
const contract = require('../src/services/gptVisionExact/contract');
const logger = require('../src/utils/logger');
const cleanup = require('../src/services/freeTrialCleanup.service');
const { FULL_CONSENT_VERSION, FULL_KEEP_VERSION, fullCheckOn } = require('../src/config/freeTrial');

jest.setTimeout(120000);
const HOUR = 3600000, DAY = 24 * HOUR;
// 27 lines of 8 words; the last one carries a word that only the full result may hold.
const LINES = [...Array.from({ length: 26 }, () => 'Students share clear notes after every long lesson.'), 'Later PlantedEnding ideas close the whole text nicely.'];
const TEXT = LINES.join('\n'), WORDS = 27 * 8;
const RUBRIC = { criteria: ['Ideas', 'Language'].map(name => ({ name, weight: 50, levels: [
  { title: 'Strong', score: 10, description: 'Clear and detailed.' }, { title: 'Weak', score: 4, description: 'Hard to follow.' }] })) };
const finding = (text, quote, id) => { const startChar = text.indexOf(quote); return startChar < 0 ? [] : [{ id, category: 'MECHANICS', symbol: 'SP', symbolLabel: 'Spelling',
  groupLabel: 'Mechanics', source: 'AI', quotedText: quote, suggestedText: `better ${quote}`, message: 'Check the spelling.', correctionKind: 'localized', severity: 'medium',
  confidence: 0.99, startChar, endChar: startChar + quote.length, page: 1 }]; };
const corrected = input => ({ status: 'completed', diagnostics: { rawCorrectionCount: 2 }, metrics: { attempts: [] },
  corrections: [...finding(input.transcript, 'Students', 'ai_0000000000000001'), ...finding(input.transcript, 'PlantedEnding', 'ai_0000000000000002')],
  coverage: { complete: true, coverageComplete: true, totalChunks: 1, successfulChunks: 1, failedChunks: 0, structuralPassStatus: 'completed',
    categoryCoverageComplete: { CONTENT: true, ORGANIZATION: true, VOCABULARY: true, GRAMMAR: true, MECHANICS: true } } });
const marked = input => ({ sourceHash: input.sourceHash, status: 'completed', provider: 'openrouter', model: 'google/gemini-3.8-flash',
  categories: Object.fromEntries(['CONTENT', 'ORGANIZATION', 'VOCABULARY', 'GRAMMAR', 'MECHANICS'].map(category => [category, { score: 9, maxScore: 20,
    comment: `${category} comment.`, issueCount: 1, strengthEvidence: [{ quotedText: 'Students share clear', explanation: 'Clear.' }], improvementEvidence: [] }])),
  customCriteria: (input.customRubric?.criteria || []).map(c => ({ criterionId: c.id, levelTitle: c.levels[0].title, percentage: c.levels[0].percentage,
    comment: 'Clear.', evidence: [] })), metrics: { attempts: [] } });

const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH), folder = path.join(uploadRoot, 'submissions');
const network = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); }), originalFetch = globalThis.fetch;
let app, demo, serial = 0;
beforeAll(async () => { globalThis.fetch = jest.fn(async () => network()); await connectInMemoryMongo(); await Submission.init(); app = createApp(); });
afterAll(async () => { globalThis.fetch = originalFetch; await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); jest.clearAllMocks(); await seedTestPlans();
  fs.rmSync(uploadRoot, { recursive: true, force: true }); fs.mkdirSync(folder, { recursive: true });
  demo = await classWithEssay({ label: 'demo' });
  await Assignment.updateOne({ _id: demo.assignment._id }, { $set: { rubrics: RUBRIC, allowResubmission: true } });
  Object.assign(process.env, { FREE_TRIAL_ENABLED: 'true', FREE_TRIAL_ASSIGNMENT_ID: String(demo.assignment._id), OCR_SOURCE_MODE: 'gpt_vision_exact',
    OCR_GPT_VISION_MODEL: 'openai/gpt-6-astra', OPENROUTER_API_KEY: 'mock-only' });
  mockGoogle.mockImplementation(async () => [{ fullTextAnnotation: annotation() }]);
  jest.spyOn(gateway, 'providerAttempt').mockImplementation(async o => ({ returnedModel: o.entry.model, content: JSON.stringify({ version: contract.VERSION,
    uncertainties: [], activeTranscript: TEXT, physicalLines: LINES.map(text => ({ segments: [{ classification: 'STUDENT_ACTIVE_TEXT', text, confidence: 1 }] })) }) }));
  jest.spyOn(coordinator, 'analyze').mockImplementation(async input => corrected(input));
  jest.spyOn(rubricAI, 'assess').mockImplementation(async input => marked(input));
  for (const level of ['info', 'warn', 'error']) jest.spyOn(logger, level).mockImplementation(() => {});
});
afterEach(async () => {
  await idle();
  jest.restoreAllMocks();
  for (const name of Object.keys(process.env)) if (/^(FREE_TRIAL_|OCR_SOURCE_MODE|OCR_GPT_VISION|OPENROUTER_API_KEY)/.test(name)) delete process.env[name];
  expect(network).not.toHaveBeenCalled();
});

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
/** Until no marking is running or about to run. */
async function idle() {
  for (let i = 0; i < 600; i += 1) {
    if (!(await Submission.exists({ $or: [{ analysisLeaseOwner: { $exists: true } }, { assessmentStatus: 'started', ocrStatus: 'pending' }] }))) return;
    await wait(25);
  }
}
const photo = () => { serial += 1; return sharp({ create: { width: 800, height: 1000, channels: 3, background: { r: 200, g: serial % 250, b: 90 } } }).png().toBuffer(); };
async function visitor() {
  const visitorId = crypto.randomUUID(); serial += 1;
  const res = await request(app).post('/api/trial/start').set('X-Forwarded-For', `198.51.100.${serial % 250}`).send({ visitorId, consentAccepted: true });
  expect(res.status).toBe(201);
  return { 'X-Trial-Visitor': visitorId, 'X-Trial-Token': res.body.data.token };
}
const send = (route, who, bytes) => request(app).post(`/api/trial/${route}`).set(who).attach('file', bytes, { filename: 'My Name.png', contentType: 'image/png' });
/** A finished trial: { who, id, doc, session }. */
async function trial() {
  const who = await visitor(), bytes = await photo();
  expect((await send('image-check', who, bytes)).body.data.status).toBe('ready');
  expect((await send('submit', who, bytes)).status).toBe(202);
  await idle();
  const doc = await Submission.findOne({ freeTrial: true, trialFull: { $ne: true } }).sort({ _id: -1 }).lean();
  expect(doc.assessmentStatus).toBe('complete');
  return { who, id: String(doc._id), doc, session: await TrialSession.findOne({ submissionId: doc._id }).lean() };
}
const bearer = account => ({ Authorization: `Bearer ${account.token}` });
const keep = (account, who, method) => request(app).post('/api/trial/keep').set({ ...bearer(account), ...who }).send({ keepConsent: true, method });
const get = (account, route) => request(app).get(`/api/trial/kept/${route}`).set(account ? bearer(account) : {});
const post = (account, route, body = {}) => request(app).post(`/api/trial/kept/${route}`).set(account ? bearer(account) : {}).send(body);
const begin = (account, id) => post(account, `${id}/full`, { agree: true });
const stateOf = async (account, id) => (await get(account, `${id}/full`)).body.data;
const fullDoc = () => Submission.findOne({ trialFull: true }).select('+trialOwner').lean();
const paid = () => ({ reads: gateway.providerAttempt.mock.calls.length, corrections: coordinator.analyze.mock.calls.length, scoring: rubricAI.assess.mock.calls.length });
const since = (now, before) => Object.fromEntries(Object.keys(now).map(key => [key, now[key] - before[key]]));
/** A try kept with the old words, by a new account. */
async function keptEarlier(role = 'student', label = 'early') {
  const account = await person(role, label), tried = await trial();
  expect((await keep(account, tried.who, 'banner')).status).toBe(200);
  return { account, ...tried };
}
async function finished(role, label) {
  const kept = await keptEarlier(role, label);
  expect((await begin(kept.account, kept.id)).status).toBe(202);
  await idle();
  expect((await stateOf(kept.account, kept.id)).state).toBe('ready');
  return { ...kept, full: await fullDoc() };
}

describe('the full check', () => {
  test.each(['teacher', 'student'])('a %s who kept the try with the new words gets the whole text, every mark, score and comment, without another press', async role => {
    const account = await person(role, `keeper-${role}`), tried = await trial();
    const preview = (await request(app).get('/api/trial/result').set(tried.who)).body.data.result;
    const before = paid();
    const saved = await keep(account, tried.who, 'account_button_full');
    expect([saved.status, 'fullUsed' in saved.body.data]).toEqual([200, false]);
    await idle();
    expect(await stateOf(account, tried.id)).toEqual({ state: 'ready', automatic: false, available: true, canRetry: false });
    // The reading of the file check is used again: no second paid read.
    expect(since(paid(), before)).toEqual({ reads: 0, corrections: 1, scoring: 1 });

    const page = await get(account, `${tried.id}/full/presentation`), feedback = await get(account, `${tried.id}/full/feedback`),
      marks = await get(account, `${tried.id}/full/ocr-corrections`), results = await get(account, `${tried.id}/full/results`);
    expect([page.status, feedback.status, marks.status, results.status]).toEqual([200, 200, 200, 200]);
    expect(page.body.data.submission.combinedOcrText.match(/\S+/g)).toHaveLength(WORDS);
    expect(JSON.stringify(marks.body)).toContain('better PlantedEnding');
    expect(Object.keys(feedback.body.data.rubricScores).sort()).toEqual(['CONTENT', 'GRAMMAR', 'MECHANICS', 'ORGANIZATION', 'PRESENTATION', 'VOCABULARY']);
    expect(feedback.body.data.rubricScores.CONTENT.comment).toBe('CONTENT comment.');
    expect(Number.isFinite(results.body.data.feedback.overallScore)).toBe(true);
    expect(results.body.data).toMatchObject({ status: 'complete', name: `keeper-${role}`, marksVisible: true });
    expect(page.body.data.assignment.allowResubmission).toBe(false);
    // Its picture comes through the owner's own address.
    const { url } = page.body.data.submission.files[0];
    expect(url).toMatch(new RegExp(`^/api/trial/kept/${tried.id}/full/media/`));
    const picture = await request(app).get(url).set(bearer(account));
    expect([picture.status, picture.headers['content-type']]).toEqual([200, 'image/png']);
    // The preview is what it was, and the list still has one try.
    expect((await get(account, tried.id)).body.data.result).toEqual(preview);
    expect((await get(account, '')).body.data.kept).toHaveLength(1);
    // Nothing that names the demo teacher or the pipeline.
    const rest = [await get(account, `${tried.id}/full/drafts`), await get(account, `${tried.id}/full/practice`), await get(account, `${tried.id}/full`)];
    expect(rest.map(res => res.status)).toEqual([200, 200, 200]);
    const all = JSON.stringify([page.body, feedback.body, marks.body, results.body, ...rest.map(res => res.body)]);
    for (const secret of [demo.teacher.user.email, String(demo.teacher.user._id), 'trialOwner', 'uploadedBy', 'openrouter', 'gemini', 'promptVersion'])
      expect(all).not.toContain(secret);
  });

  test('the preview a guest or the owner sees never holds the words of the full result', async () => {
    const { account, who, id } = await finished();
    for (const res of [await request(app).get('/api/trial/result').set(who), await get(account, id)]) {
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain('PlantedEnding');
    }
  });

  test('a try kept earlier waits for the press: nothing is paid before it, and the press is recorded', async () => {
    const { account, id } = await keptEarlier();
    const before = paid();
    expect(await stateOf(account, id)).toEqual({ state: 'none', automatic: false, available: true, canRetry: false });
    const silent = await post(account, `${id}/full`);
    expect([silent.status, silent.body.code]).toEqual([400, 'TRIAL_FULL_CONSENT_NEEDED']);
    expect(await TrialFullCheck.countDocuments()).toBe(0);
    expect((await begin(account, id)).body.data.state).toBe('checking');
    await idle();
    expect(since(paid(), before)).toEqual({ reads: 0, corrections: 1, scoring: 1 });
    expect(await TrialFullCheck.findById(account.user._id).lean()).toMatchObject({ starts: 1, consentVersion: FULL_CONSENT_VERSION, consentAt: expect.any(Date) });
  });

  test('the versions of the words: the new keep methods are recorded with the new version, the old ones are not', async () => {
    const { keepRecord } = require('../src/config/freeTrial');
    expect(['account_button_full', 'banner_full', 'account_button', 'banner'].map(method => keepRecord(method).keepConsentVersion === FULL_KEEP_VERSION)).toEqual([true, true, false, false]);
  });

  test('the account is not charged; the demo teacher pays one credit for the try and one for the full check', async () => {
    const { account } = await finished();
    const rows = await CreditTransaction.find({ amount: { $lt: 0 } }).lean();
    expect(rows.map(row => String(row.userId))).toEqual([String(demo.teacher.user._id), String(demo.teacher.user._id)]);
    expect(await CreditWallet.exists({ userId: account.user._id, monthlyCreditsUsed: { $gt: 0 } })).toBeNull();
  });
});

describe('only once', () => {
  test('five presses at the same moment, a reload and a later press start one check', async () => {
    const { account, id } = await keptEarlier();
    const before = paid();
    const answers = await Promise.all(Array.from({ length: 5 }, () => begin(account, id)));
    expect(answers.filter(res => res.status === 202).length).toBeGreaterThan(0);
    for (const res of answers) if (res.status !== 202) expect(res.body.code).toBe('TRIAL_BUSY'); // refused a place while another press won
    await idle();
    expect((await begin(account, id)).body.data.state).toBe('ready');
    expect(since(paid(), before)).toEqual({ reads: 0, corrections: 1, scoring: 1 });
    expect(await Submission.countDocuments({ trialFull: true })).toBe(1);
    expect((await model('TrialCounter').findOne({ _id: /^full:/ }).lean()).count).toBe(1);
  });

  test('a second free try in the same account stays a preview, also after the first one was deleted', async () => {
    const first = await finished();
    const second = await trial();
    // Known before anything is kept, so that the banner that offers it promises no full result.
    expect((await get(first.account, '')).body.data.fullUsed).toBe(true);
    expect('fullUsed' in (await get(await person('student', 'fresh'), '')).body.data).toBe(false);
    const saved = await keep(first.account, second.who, 'account_button_full');
    expect([saved.status, saved.body.data.fullUsed]).toEqual([200, true]); // so that the saved message promises no full result
    await idle();
    const before = paid();
    expect((await stateOf(first.account, second.id)).state).toBe('used');
    const refused = await begin(first.account, second.id);
    expect([refused.status, refused.body.code]).toEqual([409, 'TRIAL_FULL_USED']);
    expect((await get(first.account, `${second.id}/full/results`)).status).toBe(404);
    expect((await request(app).delete(`/api/trial/kept/${first.id}`).set(bearer(first.account))).status).toBe(200);
    expect((await begin(first.account, second.id)).body.code).toBe('TRIAL_FULL_USED');
    expect(since(paid(), before)).toEqual({ reads: 0, corrections: 0, scoring: 0 });
  });

  test('a try kept with the words for an account whose full check is used records them, and they never start a full check', async () => {
    const { account } = await finished(), second = await trial();
    expect((await keep(account, second.who, 'banner_preview')).status).toBe(200);
    const session = await TrialSession.findById(second.session._id).lean();
    expect([session.keepMethod, session.keepConsentVersion]).toEqual(['banner_preview', 'free-trial-keep-2027-01-v3-preview']);
    const other = await person('student', 'never-checked'), third = await trial(), before = paid();
    expect((await keep(other, third.who, 'banner_preview')).status).toBe(200);
    await idle();
    expect(await stateOf(other, third.id)).toMatchObject({ state: 'none', automatic: false });
    expect(since(paid(), before)).toEqual({ reads: 0, corrections: 0, scoring: 0 });
  });

  test('a failed check says so and may be tried again twice; it goes on from the step that failed', async () => {
    const { account, id } = await keptEarlier();
    const before = paid();
    rubricAI.assess.mockImplementation(async () => { throw Object.assign(new Error('down'), { code: 'AI_TIMEOUT' }); });
    await begin(account, id); await idle();
    expect(await stateOf(account, id)).toMatchObject({ state: 'failed', canRetry: true });
    expect((await get(account, `${id}/full/results`)).status).toBe(404);
    expect((await post(account, `${id}/full`)).body.code).toBe('TRIAL_FULL_CONSENT_NEEDED'); // a reload never tries again by itself
    const corrections = coordinator.analyze.mock.calls.length;
    rubricAI.assess.mockImplementation(async input => marked(input));
    expect((await Promise.all([begin(account, id), begin(account, id)])).some(res => res.status === 202)).toBe(true);
    await idle();
    expect((await stateOf(account, id)).state).toBe('ready');
    expect(coordinator.analyze.mock.calls.length).toBe(corrections); // the finished step was not paid for again
    expect(since(paid(), before).reads).toBe(0);
    expect((await TrialFullCheck.findById(account.user._id).lean()).starts).toBe(2);
    expect(await CreditTransaction.countDocuments({ amount: { $lt: 0 } })).toBe(2);
  });

  test('after the third failed start there is no other one', async () => {
    const { account, id } = await keptEarlier();
    coordinator.analyze.mockImplementation(async () => { throw Object.assign(new Error('down'), { code: 'OCR_SOURCE_BROKEN', retryable: false }); });
    rubricAI.assess.mockImplementation(async () => { throw Object.assign(new Error('down'), { code: 'AI_TIMEOUT' }); });
    for (let i = 0; i < 3; i += 1) { expect((await begin(account, id)).status).toBe(202); await idle(); }
    expect(await stateOf(account, id)).toMatchObject({ state: 'failed', canRetry: false });
    const last = await begin(account, id);
    expect([last.status, last.body.code]).toEqual([409, 'TRIAL_FULL_FAILED']);
    expect((await get(account, id)).status).toBe(200); // the preview stays
  });

  test('a start whose server stopped before saving can be started again with the same place in the record', async () => {
    const { account, id, doc } = await keptEarlier();
    const submissionId = new (require('mongoose').Types.ObjectId)();
    await TrialFullCheck.create({ _id: account.user._id, sourceId: doc._id, submissionId, starts: 1, startedAt: new Date(Date.now() - 5 * 60000) });
    expect(await stateOf(account, id)).toMatchObject({ state: 'failed', canRetry: true });
    await begin(account, id); await idle();
    expect((await stateOf(account, id)).state).toBe('ready');
    expect((await fullDoc())._id).toEqual(submissionId);
  });
});

describe('limits and the switch', () => {
  test("the day's limit is for everyone together; a refused start costs nothing and leaves nothing", async () => {
    process.env.FREE_TRIAL_FULL_DAILY_CAP = '1';
    const first = await keptEarlier('student', 'one'), second = await keptEarlier('student', 'two');
    await begin(first.account, first.id); await idle();
    const before = paid(), refused = await begin(second.account, second.id);
    expect([refused.status, refused.body.code]).toEqual([429, 'TRIAL_FULL_DAY']);
    expect(await TrialFullCheck.countDocuments()).toBe(1);
    expect(await model('TrialRun').countDocuments({ submissionId: { $nin: await Submission.distinct('_id') } })).toBe(0);
    expect(since(paid(), before)).toEqual({ reads: 0, corrections: 0, scoring: 0 });
    process.env.FREE_TRIAL_FULL_DAILY_CAP = '2';
    expect((await begin(second.account, second.id)).status).toBe(202);
  });

  test('switched off: no new check, no practice from the AI; a finished result stays open', async () => {
    const done = await finished('student', 'done'), waiting = await keptEarlier('student', 'waiting');
    process.env.FREE_TRIAL_FULL_ENABLED = 'false';
    expect(await stateOf(waiting.account, waiting.id)).toMatchObject({ state: 'none', available: false });
    const refused = await begin(waiting.account, waiting.id);
    expect([refused.status, refused.body.code]).toEqual([503, 'TRIAL_FULL_OFF']);
    expect((await get(done.account, `${done.id}/full/results`)).status).toBe(200);
    const spy = jest.spyOn(generationAI, 'generate');
    expect((await post(done.account, `${done.id}/full/practice`)).status).toBe(503);
    expect((await post(done.account, `${done.id}/full/corrections/retry`)).status).toBe(503);
    expect(spy).not.toHaveBeenCalled();
  });

  test.each([[undefined, true], ['', true], ['true', true], ['false', false], ['off', false], ['0', false], ['True', false]])('the switch %s is %s', (value, on) => {
    expect(fullCheckOn({ FREE_TRIAL_ENABLED: 'true', FREE_TRIAL_ASSIGNMENT_ID: 'a'.repeat(24), ...(value === undefined ? {} : { FREE_TRIAL_FULL_ENABLED: value }) })).toBe(on);
    expect(fullCheckOn({ FREE_TRIAL_FULL_ENABLED: value })).toBe(false); // never without the free trial
  });

  test('an empty demo wallet refuses before anything is written', async () => {
    const { account, id } = await keptEarlier();
    await CreditWallet.updateOne({ userId: demo.teacher.user._id }, { $set: { monthlyCreditsUsed: 100000, bonusCredits: 0, purchasedCredits: 0 } });
    const refused = await begin(account, id);
    expect([refused.status, refused.body.code]).toEqual([503, 'TRIAL_FULL_OFF']);
    expect(logger.warn).toHaveBeenCalledWith({ event: 'free_trial_full_unavailable', reason: 'demo_credits' });
    expect(await TrialFullCheck.countDocuments()).toBe(0);
  });

  test('practice: only the answers the AI checks are counted, up to the limit of this try', async () => {
    process.env.FREE_TRIAL_PRACTICE_CHECKS = '1';
    const { account, id, full } = await finished();
    const list = ['Connect the ideas clearly.', 'Use precise words.'];
    const activity = (activityId, extra) => ({ activityId, skillId: 'ORGANIZATION', category: 'Coherence & Flow', title: 'Connect ideas', description: 'Improve flow.',
      evidence: 'Ideas are separate.', task: 'Join the ideas clearly.', tip: 'Use a transition.', checklist: list, modelAnswer: 'However, the ideas connect.', difficulty: 'developing', ...extra });
    const session = await Practice.create({ submissionId: full._id, guestSubmissionId: full._id, assignmentId: full.assignment, status: 'ready', sourceFingerprint: 'source',
      sourceSnapshot: { transcriptFingerprint: 'transcript', feedbackId: full._id, feedbackUpdatedAt: new Date(), skills: [{ id: 'ORGANIZATION', category: 'Coherence & Flow', earnedPoints: 9,
        maximumPoints: 20, percentage: 45, status: 'priority' }] }, targetSkills: ['ORGANIZATION'], activities: [activity('open'), activity('typed', { questionType: 'fill_blank', acceptedAnswers: ['notes'] })] });
    const ai = jest.spyOn(checkAI, 'generateCheckCompletion').mockImplementation(async () => JSON.stringify({ taskFulfillment: 24, targetSkillApplication: 39, checklistCompletion: 16,
      summary: 'Clear.', strength: 'Good link.', nextImprovement: 'One more word.', checklist: list.map(item => ({ item, met: true, feedback: 'Present.' })), suggestedRevision: 'However, the ideas connect well.' }));
    const answer = (activityId, response) => post(account, `${id}/full/practice/${session._id}/${activityId}`, { response });
    const typed = await answer('typed', 'notes');
    expect([typed.status, typed.body.data.attempt.result.passed]).toEqual([200, true]); // no AI: not counted
    const text = 'The first idea leads to the second one because both help students remember.';
    expect((await answer('open', text)).status).toBe(200);
    expect((await answer('open', text)).status).toBe(200); // the same answer again is not checked again
    const over = await answer('open', `${text} They also share notes.`);
    expect([over.status, over.body.code]).toEqual([429, 'TRIAL_PRACTICE_LIMIT']);
    expect(over.body.message).toContain('used all the checked practice answers');
    expect(ai).toHaveBeenCalledTimes(1);
    expect(await PracticeAttempt.countDocuments()).toBe(2);
    expect((await answer('typed', 'words')).status).toBe(200);
    expect((await TrialFullCheck.findById(account.user._id).lean()).practiceChecks).toBe(1);
  });

  test('practice the AI writes is asked for at most five times', async () => {
    const { account, id } = await finished();
    const ai = jest.spyOn(generationAI, 'generate').mockImplementation(async () => { throw Object.assign(new Error('down'), { code: 'AI_TIMEOUT', status: 502 }); });
    for (let i = 0; i < 7; i += 1) await post(account, `${id}/full/practice`, { retry: true });
    expect(ai).toHaveBeenCalledTimes(5);
    expect((await post(account, `${id}/full/practice`, { retry: true })).body.code).toBe('TRIAL_PRACTICE_LIMIT');
  });
});

describe('only its owner', () => {
  test('another account, a signed-out visitor, an admin, the demo teacher and the guest addresses get nothing', async () => {
    const { account, who, id, full } = await finished();
    const other = await person('student', 'other'), otherTeacher = await person('teacher', 'other-teacher'), admin = await person('admin', 'admin');
    const file = (await get(account, `${id}/full/presentation`)).body.data.submission.files[0].url.split('/full/')[1];
    const routes = ['', '/results', '/presentation', '/feedback', '/ocr-corrections', '/drafts', '/practice', '/pdf'].map(name => `${id}/full${name}`).concat(`${id}/full/${file}`);
    for (const route of routes) {
      for (const stranger of [other, otherTeacher, demo.teacher]) expect([route, (await get(stranger, route)).status]).toEqual([route, 404]);
      expect([route, (await get(null, route).set(who)).status]).toEqual([route, 401]);
      expect([route, (await get(admin, route)).status]).toEqual([route, 403]);
    }
    expect((await begin(other, id)).status).toBe(404);
    expect((await post(other, `${id}/full/practice`)).status).toBe(404);
    // The full submission's own id is not a kept try, so it opens nothing either.
    expect((await get(account, String(full._id))).status).toBe(404);
    expect((await get(account, `${full._id}/full/results`)).status).toBe(404);
    expect(full.trialOwner).toEqual(account.user._id);
    expect(full.guest.displayName).toBe('Free trial'); // the demo teacher is not told whose it is
    const { requireGuestAccess, issueToken } = require('../src/services/guestAccess.service');
    const issued = issueToken();
    await Submission.collection.updateOne({ _id: full._id }, { $set: { 'guest.accessHash': issued.accessHash, 'guest.expiresAt': new Date(Date.now() + DAY) } });
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }, next = jest.fn();
    await requireGuestAccess({ get: name => (name === 'X-Guest-Token' ? issued.token : undefined), method: 'GET', params: { submissionId: String(full._id) } }, res, next);
    expect(res.status).toHaveBeenCalledWith(404); expect(next).not.toHaveBeenCalled();
  });

  test('it stays open when the demo assignment was closed or the free trial was switched off', async () => {
    const { account, id } = await finished();
    await Assignment.updateOne({ _id: demo.assignment._id }, { $set: { isActive: false } });
    process.env.FREE_TRIAL_ENABLED = 'false';
    for (const name of ['results', 'presentation', 'feedback', 'ocr-corrections', 'practice', 'drafts']) expect([name, (await get(account, `${id}/full/${name}`)).status]).toEqual([name, 200]);
  });
});

describe('the stored reading and file', () => {
  test('a reading that can no longer be used is made once more', async () => {
    const { account, id, session } = await keptEarlier();
    await Evidence.deleteMany({ 'identity.ownerId': `trial:${session._id}` });
    const before = paid();
    await begin(account, id);
    for (let i = 0; i < 400 && (await stateOf(account, id)).state === 'checking'; i += 1) await wait(25);
    expect((await stateOf(account, id)).state).toBe('ready');
    expect(since(paid(), before)).toEqual({ reads: 1, corrections: 1, scoring: 1 });
  });

  test('without the picture nothing is started or counted', async () => {
    const { account, id, doc } = await keptEarlier();
    fs.unlinkSync(path.join(folder, (await File.findById(doc.file).lean()).filename));
    const refused = await begin(account, id);
    expect([refused.status, refused.body.code]).toEqual([409, 'TRIAL_FULL_NO_FILE']);
    expect(await TrialFullCheck.countDocuments()).toBe(0);
  });
});

describe('deletion', () => {
  const left = async (...ids) => (await Promise.all([Submission.countDocuments({ _id: { $in: ids } }), SubmissionFeedback.countDocuments({ submissionId: { $in: ids } }),
    model('AssessmentRun').countDocuments({ submissionId: { $in: ids } }), Practice.countDocuments({ submissionId: { $in: ids } })])).reduce((sum, count) => sum + count, 0);

  test('the 7-day cleanup never touches it; its owner deletes the try, the full result, the file and the readings together, and gets the storage back once', async () => {
    const { account, id, doc, full, session } = await finished();
    const file = await File.findById(doc.file).lean();
    await cleanup.run({ now: new Date(Date.now() + 400 * DAY) });
    expect((await get(account, `${id}/full/results`)).status).toBe(200);
    await User.updateOne({ _id: account.user._id }, { $set: { 'usage.storageMB': 5 } });
    await File.updateOne({ _id: doc.file }, { $set: { sizeBytes: 2 * 1024 * 1024 } });
    expect((await request(app).delete(`/api/trial/kept/${id}`).set(bearer(account))).status).toBe(200);
    expect(await left(doc._id, full._id)).toBe(0);
    expect(await File.countDocuments()).toBe(0);
    expect(fs.existsSync(path.join(folder, file.filename))).toBe(false);
    expect(await Evidence.countDocuments({ 'identity.ownerId': `trial:${session._id}` })).toBe(0);
    expect((await User.findById(account.user._id).lean()).usage.storageMB).toBe(3);
    const record = await TrialFullCheck.findById(account.user._id).lean();
    expect(record).toMatchObject({ starts: 1, deletedAt: expect.any(Date) });
    expect(record.consentVersion).toBeUndefined();
  });

  test('a check that was still running when the try was deleted leaves nothing after the next cleanup', async () => {
    const { account, id, doc } = await keptEarlier();
    let release;
    rubricAI.assess.mockImplementation(input => new Promise(resolve => { release = () => resolve(marked(input)); }));
    await begin(account, id);
    for (let i = 0; i < 400 && !release; i += 1) await wait(25);
    const { submissionId } = await TrialFullCheck.findById(account.user._id).lean();
    expect((await request(app).delete(`/api/trial/kept/${id}`).set(bearer(account))).status).toBe(200);
    release(); await wait(1000);
    await SubmissionFeedback.collection.insertOne({ submissionId }); // the worst case: the marking wrote after the deletion
    await cleanup.run({ now: new Date(Date.now() + 2 * HOUR) });
    expect(await left(doc._id, submissionId)).toBe(0);
    expect((await TrialFullCheck.findById(account.user._id).lean()).submissionId).toBeUndefined();
  });

  test('deleting the account removes it; a teacher cannot remove it, and deleting the demo assignment leaves it', async () => {
    const { account, id, doc, full } = await finished('teacher', 'leaving');
    await expect(require('../src/services/submissionRemoval.service').removeSubmissionForTeacher(String(full._id), demo.teacher.user._id))
      .rejects.toMatchObject({ statusCode: 409, code: 'FREE_TRY_KEPT' });
    expect((await get(account, `${id}/full/results`)).status).toBe(200);
    expect(await require('../src/services/freeTrialKeep.service').deleteAllKept(account.user._id)).toBe(1);
    expect(await left(doc._id, full._id)).toBe(0);
  });
});

test('the demo teacher on the Free plan: the allowance is given once, is not refilled on the 1st, and /try then answers "full"', async () => {
  const credits = require('../src/services/credit.service');
  await Plan.updateOne({ slug: 'free' }, { $set: { 'features.essayAnalysesPerMonth': 30 } });
  const id = demo.teacher.user._id, start = () => request(app).post('/api/trial/start').set('X-Forwarded-For', '203.0.113.9').send({ visitorId: crypto.randomUUID(), consentAccepted: true });
  expect((await credits.canRunAssessment(id)).allowed).toBe(true);
  expect(await CreditWallet.findOne({ userId: id }).lean()).toMatchObject({ allowanceKind: 'one_time', monthlyCredits: 30 });
  await CreditWallet.updateOne({ userId: id }, { $set: { monthlyCreditsUsed: 30 } });
  expect((await start()).body.code).toBe('TRIAL_FULL');
  jest.useFakeTimers({ now: Date.now() + 62 * DAY, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'] });
  try {
    expect((await credits.canRunAssessment(id)).allowed).toBe(false); // two months later: still none
    expect((await start()).body.code).toBe('TRIAL_FULL');
    // Bonus credits are what reopens it: they are a separate bucket that no renewal touches.
    await CreditWallet.updateOne({ userId: id }, { $set: { bonusCredits: 1 } });
    expect((await start()).status).toBe(201);
  } finally { jest.useRealTimers(); }
});
