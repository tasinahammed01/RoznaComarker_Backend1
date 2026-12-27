'use strict';
// Keeping a free try in an account (client request 2): after signing up from /try, the visitor keeps the uploaded sample and its result in
// their account. Only the browser that made the try can keep it, only once, never by guessing an id; a kept try is never removed by the 7-day
// cleanup, and is removed when its owner deletes it or deletes their account. The trials are made through the real routes, upload, stored
// reading and marking pipeline; only the paid providers and Firebase are fakes. Invented text and people only.
process.env.JWT_SECRET = 'free-trial-keep-secret';
process.env.NODE_ENV = 'test';
process.env.UPLOAD_BASE_PATH = `uploads/free-trial-keep-${process.pid}`;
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
const mongoose = require('mongoose');
const request = require('supertest');
const sharp = require('sharp');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { classWithEssay, student, person } = require('./helpers/similarityFixtures');
const { createApp } = require('./helpers/freeTrialApp');
const { annotation } = require('./fixtures/orientationAnnotation');
const model = name => require(`../src/models/${name}`);
const Assignment = model('assignment.model');
const Evidence = model('SourceFidelityEvidence');
const File = model('File');
const Submission = model('Submission');
const TrialSession = model('TrialSession');
const User = model('user.model');
const coordinator = require('../src/services/semanticCorrectionCoordinator.service');
const gateway = require('../src/services/aiGateway.service');
const rubricAI = require('../src/services/semanticRubricAssessment.service');
const contract = require('../src/services/gptVisionExact/contract');
const logger = require('../src/utils/logger');
const cleanup = require('../src/services/freeTrialCleanup.service');
const selfDeletion = require('../src/services/selfDeletion.service');
const accountStatus = require('../src/services/accountStatus.service');
const { signTestJwt } = require('./helpers/auth');
const { KEEP_CONSENT_VERSION } = require('../src/config/freeTrial');
const { ensureTrialOwnerIndex } = require('../scripts/ensureTrialOwnerIndex');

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
const exists = name => fs.existsSync(path.join(folder, name));
const network = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); }), originalFetch = globalThis.fetch;
let app, demo, serial = 0;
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
  for (const level of ['info', 'warn', 'error']) jest.spyOn(logger, level).mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks(); jest.useRealTimers();
  for (const name of Object.keys(process.env)) if (/^(FREE_TRIAL_|OCR_SOURCE_MODE|OCR_GPT_VISION|OPENROUTER_API_KEY)/.test(name)) delete process.env[name];
  expect(network).not.toHaveBeenCalled();
});

const photo = () => { serial += 1; return sharp({ create: { width: 800, height: 1000, channels: 3, background: { r: 200, g: serial % 250, b: 90 } } }).png().toBuffer(); };
async function visitor() {
  const visitorId = crypto.randomUUID(); serial += 1;
  const res = await request(app).post('/api/trial/start').set('X-Forwarded-For', `198.51.100.${serial % 250}`).send({ visitorId, consentAccepted: true });
  expect(res.status).toBe(201);
  return { 'X-Trial-Visitor': visitorId, 'X-Trial-Token': res.body.data.token };
}
const send = (route, who, bytes) => request(app).post(`/api/trial/${route}`).set(who).attach('file', bytes, { filename: 'My Name.png', contentType: 'image/png' });
/** A finished trial: { who, doc, session }. */
async function trial() {
  const who = await visitor(), bytes = await photo();
  expect((await send('image-check', who, bytes)).body.data.status).toBe('ready');
  expect((await send('submit', who, bytes)).status).toBe(202);
  for (let i = 0; i < 400; i += 1) {
    const status = (await request(app).get('/api/trial/try').set(who)).body.data.status;
    if (status !== 'processing' && !(await Submission.exists({ analysisLeaseOwner: { $exists: true } }))) { expect(status).toBe('ready'); break; }
    await new Promise(r => setTimeout(r, 25));
  }
  const doc = await Submission.findOne({ freeTrial: true }).sort({ _id: -1 }).lean();
  return { who, doc, session: await TrialSession.findOne({ submissionId: doc._id }).lean() };
}
const bearer = account => ({ Authorization: `Bearer ${account.token}` });
const keep = (account, who, body = { keepConsent: true }) => request(app).post('/api/trial/keep').set({ ...(account ? bearer(account) : {}), ...(who || {}) }).send(body);
const get = (account, route) => request(app).get(`/api/trial${route}`).set(bearer(account));
const storage = async id => Number((await User.findById(id).lean()).usage?.storageMB || 0);
const LATER = () => new Date(Date.now() + 7 * DAY + HOUR);
/** Sets the demo teacher's storage and the trial file's size, so the move can be seen. */
async function sized(doc) {
  await User.updateOne({ _id: demo.teacher.user._id }, { $set: { 'usage.storageMB': 50 } });
  await File.updateOne({ _id: doc.file }, { $set: { sizeBytes: 2 * 1024 * 1024 } });
}

describe('keeping a try', () => {
  test.each(['teacher', 'student'])('a %s keeps their finished try: the same result, the photo, the storage moves, nothing is marked again', async role => {
    const account = await person(role, `keeper-${role}`);
    const { who, doc, session } = await trial();
    await sized(doc);
    const before = (await request(app).get('/api/trial/result').set(who)).body.data.result;
    const calls = rubricAI.assess.mock.calls.length;

    const res = await keep(account, who);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { id: String(doc._id) } });
    expect(await TrialSession.findById(session._id).lean()).toMatchObject({ keptBy: account.user._id, keepConsentVersion: KEEP_CONSENT_VERSION });
    expect((await Submission.findById(doc._id).select('+trialOwner').lean()).trialOwner).toEqual(account.user._id);
    expect(String((await File.findById(doc.file).lean()).uploadedBy)).toBe(String(account.user._id));
    expect(await storage(demo.teacher.user._id)).toBe(48);
    expect(await storage(account.user._id)).toBe(2);

    const list = await get(account, '/kept');
    expect(list.body.data.kept).toEqual([{ id: String(doc._id), submittedAt: expect.any(String) }]);
    const one = await get(account, `/kept/${doc._id}`);
    expect(one.status).toBe(200);
    expect(one.body.data.result).toEqual(before);
    const picture = await get(account, `/kept/${doc._id}/photo/1`);
    expect([picture.status, picture.headers['content-type']]).toEqual([200, 'image/png']);
    expect(rubricAI.assess.mock.calls.length).toBe(calls);
    // Nothing that names the demo teacher, the account or the pipeline.
    const all = JSON.stringify([res.body, list.body, one.body]);
    for (const secret of [demo.teacher.user.email, String(demo.teacher.user._id), String(account.user._id), 'trialOwner', 'uploadedBy', 'openrouter', 'gemini'])
      expect(all).not.toContain(secret);
    // The demo teacher's ordinary reads never carry the account's id.
    expect(JSON.stringify(await Submission.findById(doc._id).lean())).not.toContain(String(account.user._id));
  });

  test('asking again from the same account, also twice at once, answers the same and moves the storage once', async () => {
    const account = await person('student', 'again');
    const { who, doc } = await trial();
    await sized(doc);
    const answers = await Promise.all([keep(account, who), keep(account, who)]);
    expect(answers.map(a => a.status)).toEqual([200, 200]);
    expect((await keep(account, who)).body.data).toEqual({ id: String(doc._id) });
    expect(await storage(demo.teacher.user._id)).toBe(48);
    expect(await storage(account.user._id)).toBe(2);
  });

  test('a request that stopped after the claim is finished by the next one', async () => {
    const account = await person('student', 'halfway');
    const { who, doc, session } = await trial();
    await TrialSession.updateOne({ _id: session._id }, { $set: { keptBy: account.user._id, keptAt: new Date(), keepConsentVersion: KEEP_CONSENT_VERSION } });
    expect((await keep(account, who)).status).toBe(200);
    expect((await Submission.findById(doc._id).select('+trialOwner').lean()).trialOwner).toEqual(account.user._id);
  });

  test('another account cannot keep a kept try, and of two accounts at once exactly one wins', async () => {
    const [first, second, third] = await Promise.all(['one', 'two', 'three'].map(label => person('student', label)));
    const { who } = await trial();
    const both = await Promise.all([keep(first, who), keep(second, who)]);
    expect(both.map(a => a.status).sort()).toEqual([200, 409]);
    expect(both.find(a => a.status === 409).body.code).toBe('TRIAL_ALREADY_KEPT');
    const late = await keep(third, who);
    expect([late.status, late.body.code]).toEqual([409, 'TRIAL_ALREADY_KEPT']);
  });

  test('only the browser that made the try: no token, a wrong token, an id alone or another browser\'s token are refused', async () => {
    const account = await person('teacher', 'guesser');
    const { who, doc } = await trial();
    const other = await visitor();
    for (const headers of [{}, { 'X-Trial-Visitor': who['X-Trial-Visitor'] }, { ...who, 'X-Trial-Token': 'x'.repeat(43) },
      { 'X-Trial-Visitor': who['X-Trial-Visitor'], 'X-Trial-Token': other['X-Trial-Token'] }, { 'X-Trial-Visitor': String(doc._id), 'X-Trial-Token': who['X-Trial-Token'] }]) {
      const res = await keep(account, headers);
      expect([res.status, res.body.code]).toEqual([401, 'TRIAL_SESSION_INVALID']);
    }
    expect(await TrialSession.exists({ keptBy: { $exists: true } })).toBeNull();
    // A kept try's id opens nothing for an account that does not own it.
    expect((await get(account, `/kept/${doc._id}`)).status).toBe(404);
  });

  test('signed out, an admin or an account without a role cannot keep a try; without the agreement it is refused', async () => {
    const { who } = await trial();
    expect((await keep(null, who)).status).toBe(401);
    expect((await keep(await person('admin', 'admin'), who)).status).toBe(403);
    expect((await keep(await person(undefined, 'norole'), who)).status).toBe(403);
    const res = await keep(await person('student', 'noconsent'), who, {});
    expect([res.status, res.body.code]).toEqual([400, 'TRIAL_KEEP_CONSENT_NEEDED']);
    expect(await TrialSession.exists({ keptBy: { $exists: true } })).toBeNull();
  });

  test('a try whose 7 days are over, or that was removed, cannot be kept', async () => {
    const account = await person('student', 'late');
    const { who, session } = await trial();
    await TrialSession.updateOne({ _id: session._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await keep(account, who);
    expect([res.status, res.body.code]).toEqual([409, 'TRIAL_EXPIRED']);
    await cleanup.run({ now: new Date() });
    const gone = await keep(account, who);
    expect([gone.status, gone.body.code]).toEqual([409, 'TRIAL_EXPIRED']);
  });

  test('a try not sent, still being marked, or failed cannot be kept', async () => {
    const account = await person('student', 'early');
    const reserved = await visitor();
    expect((await keep(account, reserved)).body.code).toBe('TRIAL_NOT_SENT');
    const { who, doc } = await trial();
    await Submission.updateOne({ _id: doc._id }, { $set: { assessmentStatus: 'processing', analysisAttempt: 0 } });
    expect((await keep(account, who)).body.code).toBe('TRIAL_NOT_READY');
    await Submission.updateOne({ _id: doc._id }, { $set: { assessmentStatus: 'failed', analysisAttempt: 99 } });
    expect((await keep(account, who)).body.code).toBe('TRIAL_FAILED');
    expect(await TrialSession.exists({ keptBy: { $exists: true } })).toBeNull();
  });
});

describe('a kept try', () => {
  test('the 7-day cleanup leaves it, and removes the try next to it that was not kept', async () => {
    const account = await person('student', 'stays');
    const kept = await trial(), other = await trial();
    expect((await keep(account, kept.who)).status).toBe(200);
    const file = (await File.findById(kept.doc.file).lean()).filename;
    const report = await cleanup.run({ now: LATER() });
    expect(report).toMatchObject({ trials: 1, submissions: 1, failed: 0 });
    expect(await Submission.exists({ _id: other.doc._id })).toBeNull();
    expect((await get(account, `/kept/${kept.doc._id}`)).status).toBe(200);
    expect(exists(file)).toBe(true);
    expect(JSON.stringify(await Evidence.find({ 'identity.ownerId': `trial:${kept.session._id}` }).select('+payload').lean())).toContain(PLANTED);
  });

  test('kept in the last moment, after the cleanup read its list: the cleanup still leaves it', async () => {
    const account = await person('student', 'lastminute');
    const { who, doc } = await trial();
    const stale = await TrialSession.findOne({ submissionId: doc._id }).lean(); // the list, as the cleanup read it
    expect((await keep(account, who)).status).toBe(200);
    expect(await cleanup.removeTrials([stale], { now: LATER(), dryRun: false })).toMatchObject({ trials: 0, failed: 0 });
    expect(await Submission.exists({ _id: doc._id })).not.toBeNull();
    expect((await get(account, `/kept/${doc._id}`)).status).toBe(200);
  });

  test('it stays reachable while the free trial is switched off', async () => {
    const account = await person('teacher', 'off');
    const { who, doc } = await trial();
    delete process.env.FREE_TRIAL_ENABLED;
    expect((await request(app).get('/api/trial/result').set(who)).status).toBe(404);
    expect((await keep(account, who)).status).toBe(200);
    expect((await get(account, '/kept')).body.data.kept).toHaveLength(1);
    expect((await get(account, `/kept/${doc._id}`)).status).toBe(200);
  });

  test('only its owner can open, see the photo of or delete it; any other id is 404', async () => {
    const [owner, stranger] = await Promise.all([person('student', 'owner'), person('teacher', 'stranger')]);
    const { who, doc } = await trial();
    expect((await keep(owner, who)).status).toBe(200);
    const ordinary = await Submission.create({ student: owner.user._id, assignment: demo.assignment._id, class: demo.klass._id, status: 'submitted', submittedAt: new Date() });
    for (const route of [`/kept/${doc._id}`, `/kept/${doc._id}/photo/1`]) expect((await get(stranger, route)).status).toBe(404);
    expect((await request(app).delete(`/api/trial/kept/${doc._id}`).set(bearer(stranger))).status).toBe(404);
    for (const id of [ordinary._id, new mongoose.Types.ObjectId(), 'not-an-id', `${doc._id}x`]) expect((await get(owner, `/kept/${id}`)).status).toBe(404);
    for (const page of ['0', '2', 'x', '10']) expect((await get(owner, `/kept/${doc._id}/photo/${page}`)).status).toBe(404);
    expect((await get(stranger, '/kept')).body.data.kept).toEqual([]);
    expect(await Submission.exists({ _id: doc._id })).not.toBeNull();
  });

  test('its owner deletes it: the submission, the reading, the files go and the storage comes back', async () => {
    const owner = await person('student', 'deleter');
    const { who, doc, session } = await trial();
    await sized(doc);
    expect((await keep(owner, who)).status).toBe(200);
    const file = (await File.findById(doc.file).lean()).filename;
    const res = await request(app).delete(`/api/trial/kept/${doc._id}`).set(bearer(owner));
    expect(res.body).toEqual({ success: true, data: { deleted: true } });
    expect(await Submission.exists({ _id: doc._id })).toBeNull();
    expect(await File.exists({ _id: doc.file })).toBeNull();
    expect(exists(file)).toBe(false);
    expect(await Evidence.countDocuments({ 'identity.ownerId': `trial:${session._id}` })).toBe(0);
    expect(await storage(owner.user._id)).toBe(0);
    expect(await storage(demo.teacher.user._id)).toBe(48);
    const closed = await TrialSession.findById(session._id).lean();
    expect(closed).toMatchObject({ cleanedAt: expect.any(Date) });
    expect(closed.keptBy).toBeUndefined();
    expect((await get(owner, `/kept/${doc._id}`)).status).toBe(404);
    expect((await get(owner, '/kept')).body.data.kept).toEqual([]);
    expect((await request(app).delete(`/api/trial/kept/${doc._id}`).set(bearer(owner))).status).toBe(404);
  });

  test('deleting the account removes its kept tries; a refused deletion keeps them', async () => {
    const pupil = await student(demo.klass, 'leaver');
    const busyTeacher = await classWithEssay({ label: 'busy' });
    const first = await trial(), second = await trial();
    expect((await keep(pupil, first.who)).status).toBe(200);
    expect((await keep(busyTeacher.teacher, second.who)).status).toBe(200);

    await expect(selfDeletion.removeSelf({ userId: busyTeacher.teacher.user._id, requestId: 'r-busy', confirm: 'DELETE' })).rejects.toMatchObject({ code: 'ACCOUNT_DELETE_BLOCKED' });
    expect(await Submission.exists({ _id: second.doc._id })).not.toBeNull();

    expect(await selfDeletion.removeSelf({ userId: pupil.user._id, requestId: 'r-leaver', confirm: 'DELETE' })).toEqual({ removed: true });
    expect(await Submission.exists({ _id: first.doc._id })).toBeNull();
    expect(await File.exists({ _id: first.doc.file })).toBeNull();
    expect(await Submission.exists({ _id: second.doc._id })).not.toBeNull();
  });
});

describe('a kept try when an admin removes the account (reversible, Privacy Policy retention row)', () => {
  test('stays with the removed account, and opens again once the account is restored', async () => {
    const [owner, admin] = await Promise.all([person('student', 'removed-owner'), person('admin', 'qa-admin')]);
    const { who, doc } = await trial();
    expect((await keep(owner, who)).status).toBe(200);
    const file = (await File.findById(doc.file).lean()).filename;

    await accountStatus.changeStatus({ admin: admin.user, targetId: owner.user._id, action: 'remove', requestId: 'r-remove', reason: 'Test' });
    expect((await User.findById(owner.user._id).lean()).accountStatus).toBe('removed');
    expect(await Submission.exists({ _id: doc._id, trialOwner: owner.user._id })).not.toBeNull();
    expect(await File.exists({ _id: doc.file })).not.toBeNull();
    expect(exists(file)).toBe(true);
    expect(await TrialSession.exists({ submissionId: doc._id, keptBy: owner.user._id })).not.toBeNull();
    // The removed account is refused, as everywhere (jwtAuth: inactive account).
    expect((await get(owner, `/kept/${doc._id}`)).status).toBe(403);
    // The 7-day cleanup still leaves it.
    expect(await cleanup.run({ now: LATER() })).toMatchObject({ trials: 0, submissions: 0 });

    await accountStatus.changeStatus({ admin: admin.user, targetId: owner.user._id, action: 'restore', requestId: 'r-restore', reason: 'Test' });
    // A new sign-in after the restore (tokens from before the removal stay refused: sessionsRevokedAt). JWT times are whole seconds.
    await new Promise(resolve => setTimeout(resolve, 1100));
    const again = { token: signTestJwt({ id: owner.user._id, role: 'student', firebaseUid: owner.user.firebaseUid }) };
    const res = await get(again, `/kept/${doc._id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(String(doc._id));
  });
});

describe('a kept try never expires: nothing but its owner removes it', () => {
  /** Everything of the kept try is still there and opens: the submission, the upload, the reading, the result and the photo. */
  async function whole(account, { doc, session }) {
    expect(await Submission.exists({ _id: doc._id })).not.toBeNull();
    const file = await File.findById(doc.file).lean();
    expect(file && exists(file.filename)).toBe(true);
    expect(await Evidence.countDocuments({ 'identity.ownerId': `trial:${session._id}` })).toBeGreaterThan(0);
    const res = await get(account, `/kept/${doc._id}`);
    expect([res.status, typeof res.body.data?.result?.text]).toEqual([200, 'string']);
    expect((await get(account, `/kept/${doc._id}/photo/1`)).status).toBe(200);
  }
  const deleteAssignment = async () => {
    const answer = await new Promise(resolve => {
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { resolve({ status: this.statusCode, body }); return this; } };
      void require('../src/controllers/assignment.controller').deleteAssignment({ params: { id: String(demo.assignment._id) }, user: demo.teacher.user }, res);
    });
    await new Promise(resolve => setTimeout(resolve, 200)); // the class notice it sends after the answer
    return answer;
  };

  test('the cleanup leaves it 8 days, 60 days and 5 years later, and removes a guest try that was not kept', async () => {
    const account = await person('student', 'forever');
    const kept = await trial(), guest = await trial();
    expect((await keep(account, kept.who)).status).toBe(200);
    for (const days of [8, 60, 5 * 365]) {
      expect(await cleanup.run({ now: new Date(Date.now() + days * DAY) })).toMatchObject({ failed: 0 });
      expect(await Submission.exists({ _id: guest.doc._id })).toBeNull();
      await whole(account, kept);
    }
  });

  test('kept after the cleanup read its list: also its stored reading stays', async () => {
    const account = await person('student', 'stale');
    const kept = await trial();
    const stale = await TrialSession.findById(kept.session._id).lean();
    expect((await keep(account, kept.who)).status).toBe(200);
    expect(await cleanup.removeTrials([stale], { now: LATER(), dryRun: false })).toMatchObject({ trials: 0, readings: 0, failed: 0 });
    await whole(account, kept);
  });

  test('one mark is enough: with only the session\'s or only the submission\'s owner the cleanup leaves it', async () => {
    const account = await person('student', 'marks');
    const bySubmission = await trial(), bySession = await trial();
    await Submission.updateOne({ _id: bySubmission.doc._id }, { $set: { trialOwner: account.user._id } });
    await TrialSession.updateOne({ _id: bySession.session._id }, { $set: { keptBy: account.user._id } });
    expect(await cleanup.run({ now: LATER() })).toMatchObject({ trials: 0, submissions: 0, failed: 0 });
    for (const { doc } of [bySubmission, bySession]) expect(await Submission.exists({ _id: doc._id })).not.toBeNull();
  });

  test('the early deletion script refuses it and says why', async () => {
    const account = await person('teacher', 'script');
    const kept = await trial();
    expect((await keep(account, kept.who)).status).toBe(200);
    const res = await require('../scripts/deleteFreeTrial').run({ at: new Date(), window: 10, ids: [String(kept.doc._id)], apply: true });
    expect(res).toMatchObject({ deleted: 0, exitCode: 1 });
    expect(res.text).toContain('is kept in an account');
    await whole(account, kept);
  });

  test('deleting the demo assignment leaves it; an unkept free try is left to its 7 days, ordinary work goes as before', async () => {
    const account = await person('student', 'demo-gone');
    const kept = await trial(), guest = await trial();
    expect((await keep(account, kept.who)).status).toBe(200);
    const ordinary = await Submission.create({ student: account.user._id, assignment: demo.assignment._id, class: demo.klass._id, status: 'submitted', submittedAt: new Date() });
    expect((await deleteAssignment()).status).toBe(200);
    expect(await Submission.exists({ _id: ordinary._id })).toBeNull();
    await whole(account, kept);
    expect(await Submission.exists({ _id: guest.doc._id })).not.toBeNull();
    expect(await cleanup.run({ now: LATER() })).toMatchObject({ trials: 1, submissions: 1, failed: 0 });
    await whole(account, kept);
  });

  test('the demo teacher cannot remove it from the submissions list', async () => {
    const account = await person('student', 'demo-remove');
    const kept = await trial();
    expect((await keep(account, kept.who)).status).toBe(200);
    await expect(require('../src/services/submissionRemoval.service').removeSubmissionForTeacher(String(kept.doc._id), demo.teacher.user._id))
      .rejects.toMatchObject({ statusCode: 409, code: 'FREE_TRY_KEPT' });
    await whole(account, kept);
  });
});

test.each([['account_button', 'free-trial-keep-2027-01-v2'], ['banner', 'free-trial-keep-2027-01-v2'], [undefined, KEEP_CONSENT_VERSION], ['<other>', KEEP_CONSENT_VERSION]])(
  'how it was agreed to is recorded (%s), and removed with the try', async (method, version) => {
    const account = await person('student', 'method');
    const { who, doc, session } = await trial();
    expect((await keep(account, who, { keepConsent: true, method })).status).toBe(200);
    const saved = await TrialSession.findById(session._id).lean();
    expect([saved.keepMethod, saved.keepConsentVersion]).toEqual([version === KEEP_CONSENT_VERSION ? undefined : method, version]);
    expect((await request(app).delete(`/api/trial/kept/${doc._id}`).set(bearer(account))).status).toBe(200);
    expect((await TrialSession.findById(session._id).lean()).keepMethod).toBeUndefined();
  });

test('the index script creates the trial owner index once, and reports only without --apply', async () => {
  await Submission.collection.dropIndex('trial_owner_v1').catch(() => {});
  expect(await ensureTrialOwnerIndex()).toEqual({ present: false, created: false });
  expect(await ensureTrialOwnerIndex({ apply: true })).toEqual({ present: false, created: true });
  expect(await ensureTrialOwnerIndex({ apply: true })).toEqual({ present: true, created: false });
  const index = (await Submission.collection.indexes()).find(item => item.name === 'trial_owner_v1');
  expect(index).toMatchObject({ key: { trialOwner: 1 }, partialFilterExpression: { trialOwner: { $type: 'objectId' } } });
});
