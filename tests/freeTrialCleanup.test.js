'use strict';
// The free trial, commit B6: when a trial's time is over, everything it left is removed and nothing else. The trials are made through the real
// routes, upload, stored reading and marking pipeline; only the paid providers are fakes. Invented text only.
process.env.JWT_SECRET = 'free-trial-cleanup-secret';
process.env.NODE_ENV = 'test';
process.env.UPLOAD_BASE_PATH = `uploads/free-trial-cleanup-${process.pid}`;
const mockGoogle = jest.fn();
jest.mock('@google-cloud/vision', () => ({ ImageAnnotatorClient: jest.fn(() => ({ documentTextDetection: mockGoogle })) }));
jest.mock('../src/middlewares/rateLimit.middleware', () => {
  const original = jest.requireActual('../src/middlewares/rateLimit.middleware');
  return { ...original, createSensitiveRateLimiter: options => original.createSensitiveRateLimiter({ ...options, limit: 100000 }) };
});
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const request = require('supertest');
const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { classWithEssay, student } = require('./helpers/similarityFixtures');
const { createApp } = require('./helpers/freeTrialApp');
const { annotation } = require('./fixtures/orientationAnnotation');
const model = name => require(`../src/models/${name}`);
const Assignment = model('assignment.model');
const CreditTransaction = model('CreditTransaction');
const Evidence = model('SourceFidelityEvidence');
const File = model('File');
const Submission = model('Submission');
const TrialCounter = model('TrialCounter');
const TrialRun = model('TrialRun');
const TrialSession = model('TrialSession');
const User = model('user.model');
const coordinator = require('../src/services/semanticCorrectionCoordinator.service');
const gateway = require('../src/services/aiGateway.service');
const rubricAI = require('../src/services/semanticRubricAssessment.service');
const contract = require('../src/services/gptVisionExact/contract');
const logger = require('../src/utils/logger');
const cleanup = require('../src/services/freeTrialCleanup.service');

jest.setTimeout(120000);
const HOUR = 3600000, DAY = 24 * HOUR;
const PLANTED = 'PlantedReading';
const TEXT = `Students share clear ${PLANTED} notes after every long lesson. They read them again before a test.`;
const RUBRIC = { criteria: ['Ideas', 'Language'].map(name => ({ name, weight: 50, levels: [
  { title: 'Strong', score: 10, description: 'Clear and detailed.' }, { title: 'Weak', score: 4, description: 'Hard to follow.' }] })) };
const corrected = () => ({ status: 'completed', diagnostics: { rawCorrectionCount: 0 }, metrics: { attempts: [] }, corrections: [],
  coverage: { complete: true, coverageComplete: true, totalChunks: 1, successfulChunks: 1, failedChunks: 0, structuralPassStatus: 'completed',
    categoryCoverageComplete: { CONTENT: true, ORGANIZATION: true, VOCABULARY: true, GRAMMAR: true, MECHANICS: true } } });
const marked = input => ({ sourceHash: input.sourceHash, status: 'completed', provider: 'openrouter', model: 'google/gemini-3.8-flash',
  categories: Object.fromEntries(['CONTENT', 'ORGANIZATION', 'VOCABULARY', 'GRAMMAR', 'MECHANICS'].map(category => [category, { score: 13, maxScore: 20,
    comment: 'Clear.', issueCount: 1, strengthEvidence: [{ quotedText: 'Students share clear', explanation: 'Clear.' }], improvementEvidence: [] }])),
  customCriteria: (input.customRubric?.criteria || []).map(c => ({ criterionId: c.id, levelTitle: c.levels[0].title, percentage: c.levels[0].percentage,
    comment: 'Clear.', evidence: [] })), metrics: { attempts: [] } });

const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH), folder = path.join(uploadRoot, 'submissions');
const stored = () => fs.readdirSync(folder).sort();
const exists = name => fs.existsSync(path.join(folder, name));
const network = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); }), originalFetch = globalThis.fetch;
let app, demo, logs, serial = 0;
beforeAll(async () => { globalThis.fetch = jest.fn(async () => network()); await connectInMemoryMongo(); await Submission.init(); app = createApp(); });
afterAll(async () => { globalThis.fetch = originalFetch; await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase(); jest.clearAllMocks(); await seedTestPlans();
  fs.rmSync(uploadRoot, { recursive: true, force: true }); fs.mkdirSync(folder, { recursive: true });
  demo = await classWithEssay({ label: 'demo' });
  await Assignment.updateOne({ _id: demo.assignment._id }, { $set: { rubrics: RUBRIC } });
  Object.assign(process.env, { FREE_TRIAL_ENABLED: 'true', FREE_TRIAL_ASSIGNMENT_ID: String(demo.assignment._id), OCR_SOURCE_MODE: 'gpt_vision_exact',
    OCR_GPT_VISION_MODEL: 'openai/gpt-6-astra', OPENROUTER_API_KEY: 'mock-only' });
  mockGoogle.mockImplementation(async () => [{ fullTextAnnotation: annotation() }]);
  jest.spyOn(gateway, 'providerAttempt').mockImplementation(async o => ({ returnedModel: o.entry.model, content: JSON.stringify({ version: contract.VERSION,
    uncertainties: [], activeTranscript: TEXT, physicalLines: [{ segments: [{ classification: 'STUDENT_ACTIVE_TEXT', text: TEXT, confidence: 1 }] }] }) }));
  jest.spyOn(coordinator, 'analyze').mockImplementation(async () => corrected());
  jest.spyOn(rubricAI, 'assess').mockImplementation(async input => marked(input));
  logs = [];
  for (const level of ['info', 'warn', 'error']) jest.spyOn(logger, level).mockImplementation(entry => { logs.push(entry); });
});
afterEach(() => {
  jest.restoreAllMocks(); jest.useRealTimers();
  for (const name of Object.keys(process.env)) if (/^(FREE_TRIAL_|OCR_SOURCE_MODE|OCR_GPT_VISION|OPENROUTER_API_KEY)/.test(name)) delete process.env[name];
  expect(network).not.toHaveBeenCalled();
});

const photo = () => { serial += 1; return sharp({ create: { width: 800, height: 1000, channels: 3, background: { r: 200, g: serial % 250, b: 90 } } }).png().toBuffer(); };
async function pdf() {
  serial += 1; const doc = await PDFDocument.create();
  for (let i = 0; i < 2; i += 1) doc.addPage([400, 500]).drawRectangle({ x: 20 + i, y: 20 + serial, width: 200, height: 90 });
  return Buffer.from(await doc.save());
}
async function visitor() {
  const visitorId = crypto.randomUUID(); serial += 1;
  const res = await request(app).post('/api/trial/start').set('X-Forwarded-For', `198.51.100.${serial % 250}`).send({ visitorId, consentAccepted: true });
  expect(res.status).toBe(201);
  return { 'X-Trial-Visitor': visitorId, 'X-Trial-Token': res.body.data.token };
}
const send = (route, who, bytes, isPdf) => request(app).post(`/api/trial/${route}`).set(who)
  .attach('file', bytes, isPdf ? { filename: 'My Name.pdf', contentType: 'application/pdf' } : { filename: 'My Name.png', contentType: 'image/png' });
/** A finished trial: { who, doc, session }. */
async function trial({ asPdf = false } = {}) {
  const who = await visitor(), bytes = asPdf ? await pdf() : await photo();
  expect((await send('image-check', who, bytes, asPdf)).body.data.status).toBe('ready');
  expect((await send('submit', who, bytes, asPdf)).status).toBe(202);
  for (let i = 0; i < 400; i += 1) {
    const status = (await request(app).get('/api/trial/try').set(who)).body.data.status;
    if (status !== 'processing' && !(await Submission.exists({ analysisLeaseOwner: { $exists: true } }))) { expect(status).toBe('ready'); break; }
    await new Promise(r => setTimeout(r, 25));
  }
  const doc = await Submission.findOne({ freeTrial: true }).sort({ _id: -1 }).lean();
  return { who, doc, session: await TrialSession.findOne({ submissionId: doc._id }).lean() };
}
/** Everything in the database as text, by collection. */
async function dump() {
  const out = {};
  for (const { name } of await mongoose.connection.db.listCollections().toArray())
    out[name] = JSON.stringify(await mongoose.connection.db.collection(name).find().sort({ _id: 1 }).toArray());
  return out;
}
const LATER = () => new Date(Date.now() + 7 * DAY + HOUR);
const NONE = { trials: 0, abandoned: 0, readings: 0, submissions: 0, linkedRecords: 0, files: 0, strayFiles: 0, filesRefused: 0, places: 0, counters: 0, oldVisitors: 0, failed: 0 };
const LINKED = 20;

/** One record of every kind that names this submission: LINKED records. */
async function linked(submissionId, label) {
  const at = new Date(), sessionId = new mongoose.Types.ObjectId();
  const raw = (name, doc) => model(name).collection.insertOne({ label, ...doc });
  await raw('Feedback', { submission: submissionId });
  await raw('AssessmentRun', { runId: `${label}-run`, submissionId });
  await raw('SimilarityFingerprint', { submissionId });
  await raw('SimilarityReport', { submissionId });
  await raw('SourceFidelitySnapshot', { _id: `${label}-snapshot`, submissionId, sourceTranscriptExact: `${label} text` });
  await raw('SourceHumanReview', { _id: `${label}-review`, submissionId });
  await raw('HybridOcrEvidence', { _id: `${label}-hybrid`, submissionId });
  await raw('CorrectionShadowReview', { _id: `${label}-shadow`, submissionId });
  await raw('Upload', { submissionId });
  await raw('AnnotationAudit', { submissionId, requestId: `${label}-audit` });
  await raw('AdaptivePracticeSession', { _id: sessionId, submissionId, studentId: sessionId });
  await raw('AdaptivePracticeAttempt', { submissionId, sessionId, idempotencyKey: `${label}-attempt` });
  await raw('SubmissionRevision', { sourceSubmissionId: submissionId, draftNumber: 1 });
  await raw('SubmissionWritingModel', { submission: submissionId });
  await raw('RecoveryLinkAudit', { submissionId, createdAt: at });
  await raw('SubmissionEmailChange', { submissionId, at, requestId: `${label}-change` });
  await raw('GuestRevisionRequest', { submissionId, requestId: `${label}-revision` });
  await raw('notification.model', { data: { submissionId: String(submissionId) } });
  await raw('SourceFidelityEvidence', { identity: { submissionId: String(submissionId), ownerId: label }, payload: { text: `${label} reading` } });
}
/** An ordinary guest and an ordinary student with their own files and records, older than any trial. Returns the file names. */
async function ordinaryWork() {
  const other = await classWithEssay({ label: 'other' }), pupil = await student(other.klass, 'pupil'), out = [], old = new Date(Date.now() - 400 * DAY);
  const owners = { guest: { submissionMode: 'guest', guest: { displayName: 'Guest', normalizedEmail: 'guest@example.com' } }, student: { student: pupil.user._id } };
  for (const [label, owner] of Object.entries(owners)) {
    const name = `${crypto.randomUUID()}.png`;
    fs.writeFileSync(path.join(folder, name), `${label} file`); fs.utimesSync(path.join(folder, name), old, old);
    const file = await File.create({ originalName: 'a.png', filename: name, path: path.join(folder, name), url: `/files/submissions/${name}`,
      uploadedBy: other.teacher.user._id, role: 'teacher', type: 'submissions', sizeBytes: 11, createdAt: old });
    const doc = await Submission.create({ ...owner, assignment: other.assignment._id, class: other.klass._id, file: file._id, files: [file._id], status: 'submitted', submittedAt: old });
    await model('SubmissionFeedback').collection.insertOne({ label, submissionId: doc._id });
    await linked(doc._id, label);
    out.push(name);
  }
  // The demo assignment could also hold ordinary work by mistake: it is not a trial.
  await Submission.create({ student: pupil.user._id, assignment: demo.assignment._id, class: demo.klass._id, status: 'submitted', submittedAt: old });
  return out;
}

describe('an expired trial', () => {
  test.each([['a photo', false, 1], ['a PDF with 2 pages', true, 3]])('%s: the reading, the submission, every linked record and the files are gone, ordinary work is untouched', async (_label, asPdf, files) => {
    const names = await ordinaryWork(), before = await dump();
    const { doc, session } = await trial({ asPdf });
    const runs = await model('AssessmentRun').countDocuments({ submissionId: doc._id });
    await linked(doc._id, 'trial-record');
    expect(JSON.stringify(await Evidence.find().select('+payload').lean())).toContain(PLANTED);
    expect(stored()).toHaveLength(names.length + files);
    const report = await cleanup.run({ now: LATER() });
    expect(report).toMatchObject({ trials: 1, submissions: 1, files, failed: 0, filesRefused: 0, strayFiles: 0 });
    expect(report.linkedRecords).toBeGreaterThanOrEqual(LINKED + runs);
    const after = await dump(), all = JSON.stringify(after);
    expect(all).not.toContain(PLANTED);
    expect(all).not.toContain('trial-record');
    expect(all).not.toContain(`trial:${session._id}`);
    for (const name of Object.keys(after)) if (name !== 'credittransactions') expect([name, after[name].includes(String(doc._id))]).toEqual([name, false]);
    expect(stored()).toEqual([...names].sort());
    // Every collection that held ordinary data before the trial is exactly as it was (the demo teacher's own balance and the trial's counters aside).
    const mine = new Set(['users', 'trialsessions', 'trialcounters', 'trialruns', 'creditwallets', 'credittransactions', 'notifications']);
    for (const name of Object.keys(before)) if (!mine.has(name) && before[name] !== '[]') expect([name, after[name]]).toEqual([name, before[name]]);
    expect(await model('notification.model').collection.countDocuments({ label: { $in: ['guest', 'student'] } })).toBe(2);
    expect(await CreditTransaction.countDocuments({ type: 'ASSESSMENT_DEBIT' })).toBe(1); // the credit ledger keeps its line
  });

  test('a trial whose time is not over keeps everything', async () => {
    const { who } = await trial(), before = await dump(), files = stored();
    expect(await cleanup.run({ now: new Date(Date.now() + 7 * DAY - HOUR) })).toMatchObject({ trials: 0, submissions: 0, files: 0, strayFiles: 0 });
    const after = await dump();
    for (const name of ['submissions', 'files', 'sourcefidelityevidences', 'trialsessions', 'assessmentruns']) expect(after[name]).toBe(before[name]);
    expect(stored()).toEqual(files);
    expect((await request(app).get('/api/trial/result').set(who)).body.data.status).toBe('ready');
  });

  test('running twice, or twice at the same moment, gives the storage back once and changes nothing more', async () => {
    const { session } = await trial();
    await User.updateOne({ _id: demo.teacher.user._id }, { $set: { 'usage.storageMB': 50 } });
    await File.updateOne({ originalName: 'My Name.png' }, { $set: { sizeBytes: 2 * 1024 * 1024 } });
    await Promise.all([cleanup.run({ now: LATER() }), cleanup.run({ now: LATER() })]);
    expect((await User.findById(demo.teacher.user._id).lean()).usage.storageMB).toBe(48);
    const after = await dump();
    expect(await cleanup.run({ now: LATER() })).toEqual(NONE);
    expect(await dump()).toEqual(after);
    expect((await TrialSession.findById(session._id).lean()).state).toBe('used');
  });

  test('another run that removed the file record a moment earlier has given the storage back already', async () => {
    const { doc } = await trial();
    await User.updateOne({ _id: demo.teacher.user._id }, { $set: { 'usage.storageMB': 50 } });
    await File.updateOne({ _id: doc.file }, { $set: { sizeBytes: 2 * 1024 * 1024 } });
    jest.spyOn(File, 'findOneAndDelete').mockImplementation(() => ({ lean: async () => { await File.deleteOne({ _id: doc.file }); return null; } }));
    expect(await cleanup.run({ now: LATER() })).toMatchObject({ trials: 1, failed: 0 });
    expect((await User.findById(demo.teacher.user._id).lean()).usage.storageMB).toBe(50);
  });

  test.each([
    ['after the readings', () => model('SubmissionFeedback'), 'deleteMany'],
    ['after the file was removed from the disk', () => File, 'findOneAndDelete'],
    ['before the submission', () => Submission, 'deleteOne'],
    ['before the session was closed', () => TrialSession, 'updateOne']
  ])('a server that stops %s: the next run finishes the trial', async (_label, Model, method) => {
    const { doc } = await trial();
    const broken = jest.spyOn(Model(), method).mockImplementation(() => { throw Object.assign(new Error('server stopped'), { name: 'Stopped' }); });
    expect((await cleanup.run({ now: LATER() })).failed).toBe(1);
    broken.mockRestore();
    expect((await TrialSession.findOne().lean()).submissionId).toEqual(doc._id); // still on the list
    expect(await cleanup.run({ now: LATER() })).toMatchObject({ trials: 1, failed: 0 });
    expect(JSON.stringify(await dump())).not.toContain(PLANTED);
    expect([await Submission.countDocuments(), await File.countDocuments(), stored()]).toEqual([0, 0, []]);
  });

  test('one trial whose file cannot be removed does not stop the others, and its reading is gone all the same', async () => {
    const first = await trial(), second = await trial();
    const unlink = fs.promises.unlink, name = (await File.findById(first.doc.file).lean()).filename;
    jest.spyOn(fs.promises, 'unlink').mockImplementation(async target => {
      if (String(target).endsWith(name)) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      return unlink(target);
    });
    expect(await cleanup.run({ now: LATER() })).toMatchObject({ trials: 1, failed: 1 });
    expect(await Submission.exists({ _id: second.doc._id })).toBeNull();
    expect(await Evidence.countDocuments()).toBe(0);
    expect([exists(name), await File.countDocuments({ filename: name })]).toEqual([true, 1]); // tried again at the next run
  });

  test('a dry run reports the same counts and changes nothing', async () => {
    await trial({ asPdf: true }); await visitor();
    const before = await dump(), files = stored(), plan = await cleanup.run({ now: LATER(), dryRun: true });
    expect([await dump(), stored()]).toEqual([before, files]);
    expect(plan).toMatchObject({ trials: 1, abandoned: 1, submissions: 1, files: 3, failed: 0 });
    expect(await cleanup.run({ now: LATER() })).toEqual(plan);
  });

  test('the logs hold counts and ids only', async () => {
    await trial(); logs.length = 0;
    await cleanup.run({ now: LATER() });
    const text = JSON.stringify(logs);
    expect(text).toContain('free_trial_cleanup');
    expect(text).not.toMatch(/PlantedReading|My Name|\.png|submissions[\\/]/);
  });

  test('afterwards the visitor is told that the time is over, and the browser cannot start again', async () => {
    const { who } = await trial();
    await cleanup.run({ now: LATER() });
    for (const route of ['try', 'result']) {
      const res = await request(app).get(`/api/trial/${route}`).set(who);
      expect([res.status, res.body.code, res.body.message]).toEqual([409, 'TRIAL_EXPIRED', 'Your free result is no longer available.']);
    }
    const again = await request(app).post('/api/trial/start').send({ visitorId: who['X-Trial-Visitor'], consentAccepted: true });
    expect([again.status, again.body.code]).toEqual([409, 'TRIAL_ALREADY_USED']);
    // What stays: that this browser had its try. No submission, no file, no time of the essay.
    expect(Object.keys(await TrialSession.findOne().select('+tokenHash').lean()).sort()).toEqual(['_id', 'claimId', 'claimedAt', 'cleanedAt', 'state', 'tokenHash']);
  });
});

describe('only a trial\'s own files', () => {
  const ORDINARY = '11111111-1111-4111-8111-111111111111.png', OWN = 'f4ee7a1a-0000-0000-0000-000000000001.png';
  const outside = path.join(uploadRoot, 'outside.png');
  /** A trial whose file record was changed to `patch`. */
  async function tampered(patch) { const { doc } = await trial(); await File.updateOne({ _id: doc.file }, { $set: patch }); return doc; }

  test('a trial upload has a name that no other upload can have', async () => {
    const { doc } = await trial(), { filename } = await File.findById(doc.file).lean();
    expect(filename).toMatch(/^f4ee7a1a-0000-0000-[0-9a-f]{4}-[0-9a-f]{12}\.png$/);
    expect(filename).toMatch(/^[0-9a-fA-F-]{36}\.(pdf|jpg|jpeg|png|webp)$/); // the pattern of the private file address
  });

  test.each([
    ['a path that climbs out of the folder', '../outside.png'],
    ['a trial name in another folder', `../${OWN}`],
    ['an ordinary upload', ORDINARY],
    ['a Windows path', '..\\outside.png']
  ])('%s is never deleted', async (_label, filename) => {
    const doc = await tampered({ filename, path: path.join(folder, filename) });
    const targets = [outside, path.join(uploadRoot, OWN), path.join(folder, ORDINARY)];
    for (const target of targets) fs.writeFileSync(target, 'not a trial');
    expect(await cleanup.run({ now: LATER() })).toMatchObject({ trials: 1, filesRefused: 1, failed: 0 });
    for (const target of targets) expect(fs.readFileSync(target, 'utf8')).toBe('not a trial');
    expect(await File.exists({ _id: doc.file })).toBeTruthy(); // a record that is not a trial's stays as well
    expect(await Submission.countDocuments()).toBe(0);
  });

  test('the stored path is not used: only the name counts, inside the upload folder', async () => {
    const doc = await tampered({ path: outside }), { filename } = await File.findById(doc.file).lean();
    fs.writeFileSync(outside, 'not a trial');
    await cleanup.run({ now: LATER() });
    expect([fs.readFileSync(outside, 'utf8'), exists(filename)]).toEqual(['not a trial', false]);
  });

  test('a session that names an ordinary submission removes nothing of it', async () => {
    const names = await ordinaryWork(), target = await Submission.findOne({ submissionMode: 'guest' }).lean(), before = await dump();
    await TrialSession.collection.insertOne({ _id: 'planted', state: 'used', claimId: 'x', claimedAt: new Date(0), submissionId: target._id, submittedAt: new Date(0), expiresAt: new Date(1) });
    expect(await cleanup.run()).toMatchObject({ trials: 0, failed: 1, submissions: 0, files: 0, linkedRecords: 0 });
    const after = await dump(); delete after.trialsessions; delete before.trialsessions;
    expect(after).toEqual(before);
    expect(stored()).toEqual([...names].sort());
  });

  test('a file left by a server that stopped during an upload goes after a day, and an ordinary one stays', async () => {
    const [ordinary] = await ordinaryWork(), old = new Date(Date.now() - 2 * DAY);
    const stray = 'f4ee7a1a-0000-0000-aaaa-bbbbbbbbbbbb.png', fresh = 'f4ee7a1a-0000-0000-aaaa-cccccccccccc.png', unknown = `${crypto.randomUUID()}.png`;
    for (const name of [stray, fresh, unknown]) fs.writeFileSync(path.join(folder, name), 'x');
    for (const name of [stray, unknown]) fs.utimesSync(path.join(folder, name), old, old);
    expect((await cleanup.run({ dryRun: true })).strayFiles).toBe(1);
    expect(exists(stray)).toBe(true);
    expect((await cleanup.run()).strayFiles).toBe(1);
    expect([stray, fresh, unknown, ordinary].map(exists)).toEqual([false, true, true, true]);
  });

  test('the file of a trial that is still shown is not a left-over, however old it is', async () => {
    const { doc } = await trial(), { filename } = await File.findById(doc.file).lean(), old = new Date(Date.now() - 2 * DAY);
    fs.utimesSync(path.join(folder, filename), old, old);
    expect((await cleanup.run()).strayFiles).toBe(0);
    expect(exists(filename)).toBe(true);
  });

  test('the name of a page picture is the one it always was', () => {
    expect(require('../src/services/pdfSubmissionPages.service').pageFilename('65a000000000000000000001', 'ab'.repeat(32), 2)).toBe('bcf3d420-1eba-9a55-1d38-5fab4c603d66.jpg');
  });

  test('a page picture written just before a stop, without its record, goes with the trial', async () => {
    const { doc } = await trial({ asPdf: true });
    expect((await File.deleteMany({ sourceFileId: doc.file })).deletedCount).toBe(2);
    expect(stored()).toHaveLength(3);
    await cleanup.run({ now: LATER() });
    expect(stored()).toEqual([]);
  });
});

describe('starts without an essay, counters and places', () => {
  test('a text that was checked but never sent is removed one hour after the start ended; the slot is given back once', async () => {
    const who = await visitor();
    expect((await send('image-check', who, await photo())).body.data.status).toBe('ready');
    const day = async () => (await TrialCounter.findOne({ _id: /^day:/ }).lean()).count;
    expect(await TrialSession.findOne().lean()).toMatchObject({ consentAccepted: true, consentVersion: expect.any(String), consentAt: expect.any(Date) });
    expect([await Evidence.countDocuments(), await day()]).toEqual([1, 1]);
    expect(await cleanup.run({ now: new Date(Date.now() + 30 * 60000) })).toMatchObject({ abandoned: 0, readings: 0 });
    expect(await Evidence.countDocuments()).toBe(1); // a check that is still running could write it again
    expect(await cleanup.run({ now: new Date(Date.now() + 81 * 60000) })).toMatchObject({ abandoned: 1, readings: 1 });
    expect([await Evidence.countDocuments(), await day()]).toEqual([0, 0]);
    expect(Object.keys(await TrialSession.findOne().lean()).filter(key => key.startsWith('consent'))).toEqual([]);
    expect(await cleanup.run({ now: new Date(Date.now() + 82 * 60000) })).toEqual(NONE);
    const again = await request(app).post('/api/trial/start').send({ visitorId: who['X-Trial-Visitor'], consentAccepted: true });
    expect([again.status, again.body.code]).toEqual([409, 'TRIAL_EXPIRED']);
  });

  test('a running start and the counters of today and this month stay', async () => {
    await visitor(); const before = await dump();
    expect(await cleanup.run()).toEqual(NONE);
    expect(await dump()).toEqual(before);
  });

  test('old counters, dead starts, old places and old visitor marks go; current ones stay', async () => {
    const now = new Date('2026-12-20T12:00:00Z'), ago = ms => new Date(now.getTime() - ms), base = { claimId: 'x' };
    const counters = [['day:2026-12-16', -DAY], ['ip:2026-12-16:a', -1], ['month:2026-10', -DAY], ['checks:day:2026-12-16', -DAY], ['day:2026-12-19', DAY], ['month:2026-12', 14 * DAY]];
    await TrialCounter.insertMany(counters.map(([_id, ms]) => ({ _id, count: 1, expiresAt: new Date(now.getTime() + ms) })));
    await TrialSession.insertMany([{ ...base, _id: 'dead', state: 'claiming', claimedAt: ago(2 * HOUR) }, { ...base, _id: 'starting', state: 'claiming', claimedAt: ago(60000) },
      { ...base, _id: 'old', state: 'used', claimedAt: ago(98 * DAY), cleanedAt: ago(91 * DAY) }, { ...base, _id: 'recent', state: 'used', claimedAt: ago(96 * DAY), cleanedAt: ago(89 * DAY) }]);
    await TrialRun.insertMany([{ _id: 'run:0', submissionId: new mongoose.Types.ObjectId(), claimedAt: ago(3 * HOUR) },
      { _id: 'run:1', submissionId: new mongoose.Types.ObjectId(), claimedAt: ago(HOUR) }]);
    const expected = { ...NONE, counters: 4, places: 1, oldVisitors: 2 };
    expect(await cleanup.run({ now, dryRun: true })).toEqual(expected);
    expect(await cleanup.run({ now })).toEqual(expected);
    const ids = async Model => (await Model.find().lean()).map(row => row._id).sort();
    expect([await ids(TrialCounter), await ids(TrialSession), await ids(TrialRun)]).toEqual([['day:2026-12-19', 'month:2026-12'], ['recent', 'starting'], ['run:1']]);
  });
});

describe('early deletion of one trial (scripts/deleteFreeTrial.js)', () => {
  const script = () => require('../scripts/deleteFreeTrial');
  const AT = new Date('2026-12-20T10:05:00Z'), minutes = n => new Date(AT.getTime() + n * 60000);
  const early = (...args) => script().run(script().readArguments(['--at', '2026-12-20T10:05Z', ...args]));
  /** A finished trial that was started and sent at these minutes from AT. */
  async function trialAt(started, sent = started + 1) {
    const made = await trial();
    await TrialSession.updateOne({ _id: made.session._id }, { $set: { claimedAt: minutes(started), submittedAt: minutes(sent) } });
    return { ...made, id: String(made.doc._id) };
  }
  const left = async id => [await Submission.countDocuments({ _id: id }), await Evidence.countDocuments({ 'identity.ownerId': `trial:${(await TrialSession.findOne({ submissionId: id }).lean())?._id}` })];
  const unchanged = async (work, expected) => {
    const before = await dump(), files = stored(), answer = await work();
    expect(answer).toMatchObject(expected);
    expect(await dump()).toEqual(before); expect(stored()).toEqual(files);
    return answer.text;
  };

  describe('the command', () => {
    test('reads the time as UTC or with its offset; 10 minutes and no deletion unless told otherwise', () => {
      const at = value => script().readArguments(['--at', value]).at.toISOString();
      expect(script().readArguments(['--at', '2026-12-20T10:05Z'])).toEqual({ at: AT, window: 10, ids: null, apply: false });
      expect([at('2026-12-20 10:05'), at('2026-12-20T14:05+04:00'), at('2026-12-20 05:05:30-05:00')]).toEqual(['2026-12-20T10:05:00.000Z', '2026-12-20T10:05:00.000Z', '2026-12-20T10:05:30.000Z']);
      const a = 'a'.repeat(24), b = 'b'.repeat(64);
      expect(script().readArguments(['--at', '2026-12-20T10:05Z', '--window', '3', '--apply', '--ids', `${a},${b}`])).toEqual({ at: AT, window: 3, ids: [a, b], apply: true });
    });
    test.each([[], ['--apply'], ['--at'], ['--at', 'yesterday'], ['--at', '2026-12-20'], ['--at', '20/12/2026 10:05'], ['--at', '2026-02-31T10:05Z'], ['--at', '2026-12-20T25:05Z'],
      ...[['--window', '0'], ['--window', '-5'], ['--window', '1.5'], ['--window', '100000'], ['--window'], ['--ids', ''], ['--ids', 'abc'], ['--ids', '*'], ['--ids'], ['--aply'], ['everything'],
        ['--at', '2026-12-20T11:05Z'], ['--window', '5', '--window', '50'], ['--ids', '--apply']].map(rest => ['--at', '2026-12-20T10:05Z', ...rest])].map(args => [args]))(
      'refuses %j', args => { expect(() => script().readArguments(args)).toThrow(expect.objectContaining({ name: 'UsageError' })); });
  });

  test('without --apply it reports counts and ids only, and changes nothing', async () => {
    const { id, who } = await trialAt(0);
    const text = await unchanged(() => early(), { deleted: 0, exitCode: 0 });
    expect(text).toContain('DRY RUN');
    expect(text).toContain('2026-12-20T09:55:00Z to 2026-12-20T10:15:00Z');
    expect(text).toMatch(/Free tries in this window: 1\b/);
    expect(text).toContain(`id ${id}  finished  started 2026-12-20T10:05:00Z  sent 2026-12-20T10:06:00Z  readings 1, files 1, linked records `);
    expect(text).toContain('--apply');
    for (const secret of [PLANTED, 'My Name', '.png', who['X-Trial-Visitor'], who['X-Trial-Token'], 'Free trial,', '198.51']) expect(text).not.toContain(secret);
  });

  test('--apply removes that trial completely: only "this browser had its try" stays; another trial and ordinary work are untouched', async () => {
    const names = await ordinaryWork(), other = await trialAt(11, 12), { id, doc, who, session } = await trialAt(9, 10); // the edge of the window is inside it
    await linked(doc._id, 'trial-record');
    const before = await dump(), kept = new Set(stored());
    const file = (await File.findOne({ uploadedBy: demo.teacher.user._id }).sort({ _id: -1 }).lean()).filename;
    const answer = await early('--apply');
    expect(answer).toMatchObject({ deleted: 1, exitCode: 0 });
    expect(answer.text).toContain(`Deleted 1 free try: ${id}`);
    const after = await dump();
    for (const name of Object.keys(after)) if (name !== 'credittransactions') expect([name, after[name].includes(id), after[name].includes(`trial:${session._id}`), after[name].includes('trial-record')]).toEqual([name, false, false, false]);
    kept.delete(file); expect(stored()).toEqual([...kept].sort());
    for (const name of names) expect(exists(name)).toBe(true);
    expect(Object.keys(await TrialSession.findById(session._id).select('+tokenHash').lean()).sort()).toEqual(['_id', 'claimId', 'claimedAt', 'cleanedAt', 'state', 'tokenHash']);
    expect((await request(app).get('/api/trial/result').set(who)).body).toMatchObject({ code: 'TRIAL_EXPIRED', message: 'Your free result is no longer available.' });
    expect((await request(app).post('/api/trial/start').send({ visitorId: who['X-Trial-Visitor'], consentAccepted: true })).body.code).toBe('TRIAL_ALREADY_USED');
    // The other trial, and the caps, are as they were.
    expect(await left(other.id)).toEqual([1, 1]);
    expect((await request(app).get('/api/trial/result').set(other.who)).body.data.status).toBe('ready');
    for (const name of ['trialcounters', 'feedbacks', 'uploads', 'similarityreports']) expect(after[name] === undefined ? undefined : after[name].includes('guest')).toBe(before[name]?.includes('guest'));
    expect(after.trialcounters).toBe(before.trialcounters);
    // A second time there is nothing left to delete.
    const again = await early('--apply');
    expect(again).toMatchObject({ deleted: 0, exitCode: 1 });
    expect(again.text).toContain('Already removed in this window: 1');
  });

  test('more than one match: says so and deletes nothing until --ids or a narrower window names the trials', async () => {
    const first = await trialAt(0), second = await trialAt(5), third = await trialAt(8);
    const listed = await unchanged(() => early(), { deleted: 0, exitCode: 0 });
    for (const { id } of [first, second, third]) expect(listed).toContain(`id ${id}`);
    expect(listed).toContain('More than one free try matches');
    expect(await unchanged(() => early('--apply'), { deleted: 0, exitCode: 1 })).toContain('More than one free try matches');
    // An id that is not in the window stops the whole command, also when the other one is right.
    const outside = await trialAt(300);
    expect(await unchanged(() => early('--apply', '--ids', `${first.id},${outside.id}`), { deleted: 0, exitCode: 1 })).toContain(`Not in this window: ${outside.id}`);

    expect(await early('--apply', '--ids', second.id)).toMatchObject({ deleted: 1, exitCode: 0 });
    expect([await left(first.id), await left(second.id), await left(third.id)]).toEqual([[1, 1], [0, 0], [1, 1]]);
    expect(await early('--apply', '--window', '4')).toMatchObject({ deleted: 1, exitCode: 0 }); // narrower: only the first one
    expect([await left(first.id), await left(third.id), await left(outside.id)]).toEqual([[0, 0], [1, 1], [1, 1]]);
  }, 180000);

  test('several at once only when each one is named', async () => {
    const first = await trialAt(0), second = await trialAt(5), third = await trialAt(8);
    expect(await early('--apply', '--ids', `${first.id},${third.id}`)).toMatchObject({ deleted: 2, exitCode: 0 });
    expect([await left(first.id), await left(second.id), await left(third.id)]).toEqual([[0, 0], [1, 1], [0, 0]]);
  });

  test('the time may be the start or the sending; a trial outside both is never listed', async () => {
    await trialAt(-11, 3); expect((await early()).text).toMatch(/window: 1\b/);
    await trialAt(-30, -11); expect((await early()).text).toMatch(/window: 1\b/);
    await trialAt(-3, 14); expect((await early()).text).toMatch(/window: 2\b/);
  });

  test('a trial that is still being marked is not touched', async () => {
    const { id } = await trialAt(0);
    await Submission.updateOne({ _id: id }, { $set: { analysisLeaseOwner: 'worker', analysisLeaseExpiresAt: new Date(Date.now() + 60000) } });
    expect(await unchanged(() => early('--apply'), { deleted: 0, exitCode: 1 })).toContain('still being marked');
    await Submission.updateOne({ _id: id }, { $set: { analysisLeaseExpiresAt: new Date(Date.now() - 60000) } }); // the worker stopped after the result was ready
    expect(await early('--apply')).toMatchObject({ deleted: 1 });
    const other = await trialAt(1);
    await Submission.updateOne({ _id: other.id }, { $set: { assessmentStatus: 'processing', analysisAttempt: 0 }, $unset: { analysisLeaseOwner: 1 } });
    expect(await unchanged(() => early('--apply'), { deleted: 0, exitCode: 1 })).toContain('still being marked');
  });

  test('a try that was never sent: counted as a match, and left to the hourly cleanup', async () => {
    const who = await visitor();
    await send('image-check', who, await photo());
    await TrialSession.updateMany({}, { $set: { claimedAt: minutes(2) } });
    const key = (await TrialSession.findOne().lean())._id;
    expect(await unchanged(() => early('--apply'), { deleted: 0, exitCode: 1 })).toContain('was never sent');
    const sent = await trialAt(0); // now two people could mean this time
    expect(await unchanged(() => early('--apply'), { deleted: 0, exitCode: 1 })).toContain('More than one free try matches');
    expect(await unchanged(() => early('--apply', '--ids', `${sent.id},${key}`), { deleted: 0, exitCode: 1 })).toContain('was never sent');
    expect(await early('--apply', '--ids', sent.id)).toMatchObject({ deleted: 1, exitCode: 0 });
    expect(await TrialSession.findById(key).lean()).toMatchObject({ state: 'reserved', imageChecks: 1 });
  });

  test('a deletion that fails half-way is reported, stays listed and can be repeated', async () => {
    const { id } = await trialAt(0);
    const broken = jest.spyOn(Submission, 'deleteOne').mockRejectedValue(new Error(`${PLANTED} in the message`));
    const answer = await early('--apply');
    expect(answer).toMatchObject({ deleted: 0, exitCode: 1 });
    expect(answer.text).toContain(`Not completely deleted: ${id}`);
    expect(JSON.stringify([answer, logs])).not.toContain(PLANTED);
    broken.mockRestore();
    expect(await early('--apply')).toMatchObject({ deleted: 1, exitCode: 0 });
    expect(await Submission.countDocuments({ _id: id })).toBe(0);
  });

  test('nothing in the window', async () => {
    await trialAt(60);
    expect(await unchanged(() => early(), { deleted: 0, exitCode: 0 })).toMatch(/window: 0\b/);
    expect(await unchanged(() => early('--apply'), { deleted: 0, exitCode: 1 })).toMatch(/window: 0\b/);
  });
});

describe('the timer', () => {
  test('it runs with the trial switched off: a minute after the start, then every hour, never twice at once, until it is stopped', async () => {
    delete process.env.FREE_TRIAL_ENABLED;
    jest.useFakeTimers();
    let finish; const job = jest.fn(() => new Promise(resolve => { finish = resolve; }));
    const worker = cleanup.startFreeTrialCleanupWorker({ job });
    await jest.advanceTimersByTimeAsync(59000); expect(job).toHaveBeenCalledTimes(0);
    await jest.advanceTimersByTimeAsync(2000); expect(job).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(HOUR); expect(job).toHaveBeenCalledTimes(1); // the first one is still running
    finish(); await jest.advanceTimersByTimeAsync(HOUR); expect(job).toHaveBeenCalledTimes(2);
    job.mockRejectedValueOnce(new Error('database')); finish();
    await jest.advanceTimersByTimeAsync(HOUR); expect(job).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(HOUR); expect(job).toHaveBeenCalledTimes(4); // a failure does not end the timer
    worker.stop(); finish();
    await jest.advanceTimersByTimeAsync(5 * HOUR); expect(job).toHaveBeenCalledTimes(4);
  });
  test('the server starts it without asking whether the trial is on, and stops it on shutdown', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
    expect(source).toMatch(/^ {2}freeTrialCleanupWorker = require\('\.\/services\/freeTrialCleanup\.service'\)\.startFreeTrialCleanupWorker\(\);\r?$/m);
    expect(source).toMatch(/stopBackground:.*freeTrialCleanupWorker\?\.stop\(\)/);
  });
});
