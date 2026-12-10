'use strict';
// "Hide error suggestions from students" (assignment.hideSuggestionsFromStudents). On: no student or guest surface (registered, guest own
// link, guest resend link, recovery-portal session; JSON bodies, PDFs with a warm cache, draft comparison, progress, practice input) carries
// a correction or a suggestion. Off: they do (positive control, so their absence means something). Scores, rubric, counts and all other
// feedback are identical on and off. The teacher still sees every correction. Synthetic text only.
process.env.JWT_SECRET = 'hide-suggestions-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.FRONTEND_URL = 'https://school.example';
process.env.UPLOAD_BASE_PATH = 'uploads/hide-suggestions';
process.env.SENSITIVE_RATE_LIMIT_MAX = '1000';
process.env.ENABLE_TEST_PDF_HTTP = 'true';   // real PDF rendering (headless browser) for the text check
jest.mock('../src/services/email.service', () => ({ sendGuestSubmissionEmail: jest.fn(async () => ({ success: true })),
  sendTeacherSubmissionEmail: jest.fn(async () => ({ success: true })), sendRecoveryPortalEmail: jest.fn(async () => ({ success: true })) }));
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
process.env.PDF_FEEDBACK_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hide-suggestions-pdf-'));
const app = require('../src/app');
const Submission = require('../src/models/Submission');
const Assignment = require('../src/models/assignment.model');
const emailService = require('../src/services/email.service');
const { connectInMemoryMongo, disconnectInMemoryMongo } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { signTestJwt } = require('./helpers/auth');
const { seedAnnotationFixture } = require('./helpers/annotationFixture');
const { surfaces } = require('./helpers/studentSurfaces');
const { withholdSuggestions } = require('../src/services/suggestionWithholding.service');
const { suggestionsHidden } = require('../src/services/assignmentAccessPolicy.service');

jest.setTimeout(600000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
// Correction messages of the fixture (AI_SPECS) that appear nowhere else; the correction ids are added once seeded.
const SENTINELS = ['before a vowel sound', 'Missing apostrophe', 'Check the verb', 'after \\"I\\"'];
let fixture, studentJwt, teacherJwt, session, correctionIds = [];
const pdfOff = {};

async function portalSession() {
  const before = emailService.sendRecoveryPortalEmail.mock.calls.length;
  expect((await request(app).post('/api/recovery/request').send({ email: 'guest.student@example.com' })).status).toBe(202);
  for (let i = 0; i < 1000 && emailService.sendRecoveryPortalEmail.mock.calls.length === before; i++) await new Promise(r => setTimeout(r, 10));
  const link = new URL(emailService.sendRecoveryPortalEmail.mock.calls.at(-1)[0].link);
  const res = await request(app).post('/api/recovery/exchange').send({ token: link.hash.slice(1) });
  expect(res.status).toBe(200);
  return res.body.data.session;
}
async function pdfText(res) {
  expect(res.status).toBe(200);
  return (await require('pdf-parse')(res.body)).text.replace(/\s+/g, ' ');
}
const binary = r => r.buffer(true).parse((res, cb) => { const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
const pdfs = async () => ({
  registered: await pdfText(await binary(request(app).get(`/api/pdf/download/${fixture.IDS.registered}`).set('Authorization', `Bearer ${studentJwt}`))),
  guest: await pdfText(await binary(request(app).get(`/api/guest/submissions/${fixture.IDS.guest}/pdf`).set('X-Guest-Token', fixture.guestToken))),
  portal: await pdfText(await binary(request(app).get(`/api/guest/submissions/${fixture.IDS.guest}/pdf`).set('X-Recovery-Session', session)))
});
const setHidden = on => Assignment.updateOne({ _id: fixture.IDS.assignment }, { $set: { hideSuggestionsFromStudents: on } });

/** Every student and guest JSON surface: registered, guest own link, recovery-portal session, and the class progress. */
function calls() {
  const guestId = String(fixture.IDS.guest);
  return {
    ...surfaces({ app, ids: fixture.IDS, studentJwt, guestToken: fixture.guestToken }),
    ...Object.fromEntries(['', 'presentation', 'ocr-corrections', 'feedback', 'drafts']
      .map(s => [`portal: ${s || 'results'}`, () => request(app).get(`/api/guest/submissions/${guestId}/${s}`).set('X-Recovery-Session', session)])),
    'registered: progress': () => request(app).get(`/api/classes/${fixture.IDS.class}/students/${fixture.student._id}/progress`).set('Authorization', `Bearer ${studentJwt}`)
  };
}
async function capture() {
  const out = {};
  for (const [name, call] of Object.entries(calls())) { const res = await call(); out[name] = { status: res.status, body: res.body }; }
  return out;
}
const leaksIn = text => [...SENTINELS, ...correctionIds].filter(s => text.includes(s));
function keysIn(value, keys, at = '$', out = []) {
  if (Array.isArray(value)) value.forEach((v, i) => keysIn(v, keys, `${at}[${i}]`, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { if (keys.includes(k)) out.push(`${at}.${k}`); keysIn(v, keys, `${at}.${k}`, out); }
  return out;
}
/**
 * A body without the correction and suggestion data (and the flag that says so): what must be identical on and off. Also left out: the
 * setting itself and the assignment's updatedAt (the test changes it), and the test server's port in file links.
 */
function withoutSuggestionData(value) {
  if (typeof value === 'string') return value.replace(/127\.0\.0\.1:\d+/g, 'host');
  if (Array.isArray(value)) return value.filter(item => !(item && typeof item === 'object' && ('correctionId' in item || 'suggestedText' in item))
    && !(typeof item === 'string' && correctionIds.includes(item))).map(withoutSuggestionData);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => !['corrections', 'writingCorrections', 'examples', 'relatedCorrectionIds', 'suggestedText', 'suggestionsHidden', 'hideSuggestionsFromStudents', 'updatedAt'].includes(k))
    .map(([k, v]) => [k, withoutSuggestionData(v)]));
}

beforeAll(async () => {
  await connectInMemoryMongo(); await seedTestPlans();
  await Promise.all(['Submission', 'RecoveryToken', 'RecoverySession', 'RecoveryEmailWindow'].map(m => require(`../src/models/${m}`).init()));
  fixture = await seedAnnotationFixture({ uploadRoot });
  studentJwt = signTestJwt({ id: fixture.student._id, role: 'student', firebaseUid: fixture.student.firebaseUid });
  teacherJwt = signTestJwt({ id: fixture.teacher._id, role: 'teacher', firebaseUid: fixture.teacher.firebaseUid });
  for (const id of [fixture.IDS.registered, fixture.IDS.guest]) correctionIds.push(...(await Submission.findById(id).lean()).writingCorrections.map(c => String(c.id)));
  session = await portalSession();
  // Warm the PDF cache with the setting off: the reports made while it is on must not be served from it.
  Object.assign(pdfOff, await pdfs());
});
afterAll(async () => {
  await disconnectInMemoryMongo();
  fs.rmSync(uploadRoot, { recursive: true, force: true });
  fs.rmSync(process.env.PDF_FEEDBACK_CACHE_DIR, { recursive: true, force: true });
});

describe('the setting', () => {
  test('on only when set to true: absent (every older assignment) or any other value is off', () => {
    expect([undefined, null, {}, { hideSuggestionsFromStudents: false }, { hideSuggestionsFromStudents: 'true' }].map(suggestionsHidden)).toEqual([false, false, false, false, false]);
    expect(suggestionsHidden({ hideSuggestionsFromStudents: true })).toBe(true);
  });
  test('withholdSuggestions: correction lists emptied, correction items and suggestedText dropped, everything else kept as is', () => {
    const payload = { overallScore: 82, grade: 'B', marksVisible: true, statistics: { grammar: 3, total: 3 }, transcript: 'I goes home.',
      corrections: [{ id: 'ai_0123456789abcdef', message: 'm', suggestedText: 'go' }], writingCorrections: [{ id: 'x' }],
      detailedFeedback: { strengths: [{ category: 'GRAMMAR', explanation: '3 grammar issues remain.' }],
        areasForImprovement: [{ category: 'GRAMMAR', issueCount: 3, explanation: 'E', examples: [{ correctionId: 'ai_0123456789abcdef', quotedText: 'goes', suggestedText: 'go' }] },
          { category: 'CONTENT', evidenceKind: 'holistic', holisticEvidence: [{ quotedText: 'q', explanation: 'x', suggestion: 'Add an example.' }] }],
        actionSteps: [{ action: 'Revise', relatedCorrectionIds: ['ai_0123456789abcdef'] }] },
      list: ['ai_0123456789abcdef', 'keep', { evidenceId: 'correction:ai_0123456789abcdef' }, { evidenceId: 'other' }], at: new Date(0) };
    expect(withholdSuggestions(payload)).toEqual({ overallScore: 82, grade: 'B', marksVisible: true, statistics: { grammar: 3, total: 3 }, transcript: 'I goes home.',
      corrections: [], writingCorrections: [],
      detailedFeedback: { strengths: [{ category: 'GRAMMAR', explanation: '3 grammar issues remain.' }],
        areasForImprovement: [{ category: 'GRAMMAR', issueCount: 3, explanation: 'E', examples: [] },
          { category: 'CONTENT', evidenceKind: 'holistic', holisticEvidence: [{ quotedText: 'q', explanation: 'x', suggestion: 'Add an example.' }] }],
        actionSteps: [{ action: 'Revise', relatedCorrectionIds: [] }] },
      list: ['keep', { evidenceId: 'other' }], at: new Date(0).toISOString(), suggestionsHidden: true });
    expect(withholdSuggestions(null)).toBeNull();
  });
});

describe('students and guests, on every path', () => {
  let off;
  test('off (positive control): the result surfaces and the PDFs carry the corrections and their suggestions', async () => {
    await setHidden(false);
    off = await capture();
    for (const name of ['registered: ocr-corrections', 'registered: feedback', 'guest: ocr-corrections', 'guest: feedback', 'portal: ocr-corrections']) {
      expect({ name, status: off[name].status }).toEqual({ name, status: 200 });
      expect({ name, leaks: leaksIn(JSON.stringify(off[name].body)).length > 0 }).toEqual({ name, leaks: true });
      expect({ name, flag: off[name].body.data.suggestionsHidden }).toEqual({ name, flag: undefined });
    }
    expect(off['registered: ocr-corrections'].body.data.corrections.length).toBeGreaterThan(0);
    for (const which of ['registered', 'guest', 'portal']) expect({ which, leaks: leaksIn(pdfOff[which]).length > 0 }).toEqual({ which, leaks: true });
  });

  test('on: no JSON surface carries a correction or a suggestion; correction lists are empty; the result payloads say so', async () => {
    await setHidden(true);
    const on = await capture();
    for (const [name, { status, body }] of Object.entries(on)) {
      expect({ name, status }).toEqual({ name, status: off[name].status });
      expect({ name, leaks: leaksIn(JSON.stringify(body)) }).toEqual({ name, leaks: [] });
      expect({ name, keys: keysIn(body, ['suggestedText', 'correctionId']) }).toEqual({ name, keys: [] });
      for (const list of [body.data?.corrections, body.data?.writingCorrections, body.data?.submission?.writingCorrections]) if (list) expect({ name, list }).toEqual({ name, list: [] });
    }
    for (const name of ['registered: ocr-corrections', 'registered: feedback', 'guest: ocr-corrections', 'guest: feedback', 'guest: results', 'portal: ocr-corrections', 'portal: feedback'])
      expect({ name, flag: on[name].body.data.suggestionsHidden }).toEqual({ name, flag: true });
  });

  test('on: the score, the rubric and all other feedback are identical to off', async () => {
    await setHidden(true);
    const on = await capture();
    for (const name of Object.keys(off)) expect({ name, body: withoutSuggestionData(on[name].body) }).toEqual({ name, body: withoutSuggestionData(off[name].body) });
    // not vacuous: the score and the rubric are there, the same numbers
    for (const name of ['registered: feedback', 'guest: feedback']) {
      expect(typeof on[name].body.data.overallScore).toBe('number');
      expect(on[name].body.data.overallScore).toBe(off[name].body.data.overallScore);
      expect(on[name].body.data.rubricScores).toEqual(off[name].body.data.rubricScores);
      expect(on[name].body.data.grade).toBe(off[name].body.data.grade);
    }
  });

  test('on: the PDFs (registered, guest, portal) carry none, although the cache was warmed while off', async () => {
    await setHidden(true);
    const on = await pdfs();
    for (const which of ['registered', 'guest', 'portal']) {
      expect(on[which].length).toBeGreaterThan(50);
      expect({ which, leaks: leaksIn(on[which]) }).toEqual({ which, leaks: [] });
    }
  });

  test('on: the draft comparison carries none (a second draft)', async () => {
    await setHidden(true);
    const doc = await Submission.findById(fixture.IDS.registered);
    await require('../src/services/submissionRevision.service').captureCurrentRevision(doc);
    await Submission.updateOne({ _id: doc._id }, { $set: { draftNumber: 2, fileContentIdentity: 'hide-draft-2' } });
    try {
      for (const call of [() => request(app).get(`/api/submissions/${fixture.IDS.registered}/draft-comparison`).set('Authorization', `Bearer ${studentJwt}`),
        () => request(app).get(`/api/classes/${fixture.IDS.class}/students/${fixture.student._id}/progress`).set('Authorization', `Bearer ${studentJwt}`)]) {
        const res = await call();
        expect(res.status).toBe(200);
        expect(leaksIn(JSON.stringify(res.body))).toEqual([]);
        expect(keysIn(res.body, ['suggestedText', 'correctionId'])).toEqual([]);
      }
    } finally { await Submission.updateOne({ _id: doc._id }, { $set: { draftNumber: 1, fileContentIdentity: 'fixture-registered' } }); }
  });

  test('on: the practice generation input carries no correction or suggestion', async () => {
    await setHidden(true);
    const practice = require('../src/services/adaptivePractice.service');
    const doc = await Submission.findById(fixture.IDS.guest).lean();
    const source = await practice.loadOwnedSource(fixture.IDS.guest, require('../src/services/submissionAccessContext.service').guestContext(doc));
    const messages = JSON.stringify(practice.buildMessages(source, []));
    expect(messages).toContain('I goes');   // positive control: the transcript is in the input
    expect(leaksIn(messages)).toEqual([]);
  });

  test('on: the teacher still sees every correction', async () => {
    await setHidden(true);
    for (const url of [`/api/submissions/${fixture.IDS.registered}/ocr-corrections`, `/api/feedback/${fixture.IDS.registered}`]) {
      const res = await request(app).get(url).set('Authorization', `Bearer ${teacherJwt}`);
      expect(res.status).toBe(200);
      expect(leaksIn(JSON.stringify(res.body)).length).toBeGreaterThan(0);
      expect(res.body.data.suggestionsHidden).toBeUndefined();
    }
    const snapshot = await request(app).get(`/api/submissions/${fixture.IDS.registered}/teacher-annotations`).set('Authorization', `Bearer ${teacherJwt}`);
    expect(snapshot.status).toBe(200);
    expect(snapshot.body.data.corrections.length).toBeGreaterThan(0);
  });
});

// suggestionWithholding.service.js copies the correction id pattern so studentCorrectionView.service.js (pinned by the PDF renderer
// fingerprint) stays unchanged; this fails if the two copies drift apart.
test('the correction id pattern matches studentCorrectionView.service.js', () => {
  const pattern = file => fs.readFileSync(path.join(__dirname, '../src/services', file), 'utf8').match(/^const CORRECTION_ID = (.+);\r?$/m)?.[1];
  expect(pattern('suggestionWithholding.service.js')).toBeTruthy();
  expect(pattern('suggestionWithholding.service.js')).toBe(pattern('studentCorrectionView.service.js'));
});
