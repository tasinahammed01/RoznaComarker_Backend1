'use strict';
// The student's name in the bar between Previous and Next (essay and speaking teacher pages): one rule on the server, the same for both.
//   registered            the account name, then (a teacher upload) the name the teacher typed
//   guest, own work       the name the guest typed
//   guest, teacher upload the name the teacher typed last, then the guest record's name
//   none stored           null (the page says "Name not provided"); an email address is never a name, and no name is made from one
// Owning teacher only: the typed name is never in a student, guest, portal or PDF response. Real upload routes; everything external is mocked.
process.env.JWT_SECRET = 'teacher-student-name-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.AUDIO_STT_ENABLED = 'true';
process.env.ENABLE_TEST_PDF_HTTP = 'true';
process.env.OCR_SOURCE_MODE = 'legacy';
process.env.FRONTEND_URL = 'https://school.example';
process.env.UPLOAD_BASE_PATH = `uploads/teacher-student-name-${process.pid}`;
for (const name of ['SENSITIVE_RATE_LIMIT_MAX', 'AUTH_READ_RATE_LIMIT_MAX', 'AUTH_WRITE_RATE_LIMIT_MAX', 'BASELINE_RATE_LIMIT_MAX', 'COARSE_IP_RATE_LIMIT_MAX']) process.env[name] = '1000000';
jest.mock('../src/services/assessmentRecovery.service', () => ({ scheduleSubmissionAnalysis: jest.fn() }));
jest.mock('../src/services/assessmentCreditRouter.service', () => ({ canRunAssessment: jest.fn(async () => ({ allowed: true, availableCredits: 100 })) }));
jest.mock('../src/services/imagePreflight.service', () => ({ evaluateImage: jest.fn(async () => ({ ready: true, checks: [] })) }));
jest.mock('../src/services/audio/duration', () => ({ ...jest.requireActual('../src/services/audio/duration'),
  measureAudioDuration: jest.fn(async () => ({ durationSeconds: 8, hasVideo: false })) }));
jest.mock('../src/services/email.service', () => Object.fromEntries(['sendTeacherUploadFeedbackEmail', 'sendGuestSubmissionEmail', 'sendTeacherSubmissionEmail',
  'sendRecoveryPortalEmail', 'sendGuestRecoveryEmail', 'sendTeacherRecoveryEmail'].map(name => [name, jest.fn(async () => ({ success: true }))])));
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.PDF_FEEDBACK_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teacher-student-name-'));
const realNetwork = jest.fn(() => { throw new Error('REAL_NETWORK_CALL_BLOCKED'); });
const originalFetch = globalThis.fetch;
beforeAll(() => { globalThis.fetch = jest.fn(async () => realNetwork()); });
afterAll(() => { globalThis.fetch = originalFetch; });
afterEach(() => expect(realNetwork).not.toHaveBeenCalled());

const request = require('supertest');
const app = require('../src/app');
const renderer = require('../src/modules/submissionFeedbackPdfGenerator');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { seedSpeaking } = require('./helpers/speakingFixtures');
const { seedAnnotationFixture } = require('./helpers/annotationFixture');
const { surfaces } = require('./helpers/studentSurfaces');
const { signTestJwt } = require('./helpers/auth');
const samples = require('./helpers/audioSamples');
const AudioRecording = require('../src/models/AudioRecording');
const RecoveryToken = require('../src/models/RecoveryToken');
const Submission = require('../src/models/Submission');
const User = require('../src/models/user.model');
const portal = require('../src/services/recoveryPortal.service');
const { teacherStudentName } = require('../src/services/teacherStudentName.service');

jest.setTimeout(120000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6FYQAAAAASUVORK5CYII=', 'base64');
const otherPng = Buffer.concat([png, Buffer.from('second page')]);
const TYPED = 'Typed-Only Zebulon';
beforeAll(async () => { await connectInMemoryMongo(); await Submission.init(); });
afterAll(async () => {
  await disconnectInMemoryMongo();
  fs.rmSync(uploadRoot, { recursive: true, force: true });
  fs.rmSync(process.env.PDF_FEEDBACK_CACHE_DIR, { recursive: true, force: true });
});
beforeEach(async () => { await clearDatabase(); await seedTestPlans(); await AudioRecording.createIndexes(); });

describe('the rule', () => {
  const upload = typedName => ({ uploadedBy: 't', typedName });
  test.each([
    ['registered: the account name', { submissionMode: 'registered' }, { displayName: ' Ana  Lima ' }, 'Ana Lima'],
    ['registered upload: the account name before the typed one', { submissionMode: 'registered', teacherUpload: upload('Anna') }, { displayName: 'Ana Lima' }, 'Ana Lima'],
    ['registered upload without an account name: the typed one', { submissionMode: 'registered', teacherUpload: upload('Anna') }, { displayName: '' }, 'Anna'],
    ['registered, nothing stored', { submissionMode: 'registered' }, { displayName: undefined, email: 'ana@example.com' }, null],
    ['registered, the account is gone', { submissionMode: 'registered' }, null, null],
    ['registered: a guest name on the record is never used', { submissionMode: 'registered', guest: { displayName: 'Stray' } }, {}, null],
    ['guest, own work: the name they typed', { submissionMode: 'guest', guest: { displayName: 'Gia' } }, null, 'Gia'],
    ['guest upload: the typed name before the record name', { submissionMode: 'guest', guest: { displayName: 'Old Name' }, teacherUpload: upload('New Name') }, null, 'New Name'],
    ['guest upload without a typed name: the record name', { submissionMode: 'guest', guest: { displayName: 'Gia' }, teacherUpload: upload('') }, null, 'Gia'],
    ['a typed name without an upload is ignored', { submissionMode: 'guest', guest: { displayName: 'Gia' }, teacherUpload: { typedName: 'Stray' } }, null, 'Gia'],
    ['guest, nothing stored', { submissionMode: 'guest', guest: { normalizedEmail: 'gia.lee@example.com' } }, null, null],
    ['an address as a name is no name (the next one is used)', { submissionMode: 'registered', teacherUpload: upload('Anna') }, { displayName: 'ana@example.com' }, 'Anna'],
    ['an address as the only name', { submissionMode: 'guest', guest: { displayName: 'gia@example.com' } }, null, null],
    ['control characters become spaces', { submissionMode: 'guest', guest: { displayName: 'Gia\u0000\nLee' } }, null, 'Gia Lee'],
    ['spaces only', { submissionMode: 'guest', guest: { displayName: '   ' } }, null, null],
    ['not text', { submissionMode: 'guest', guest: { displayName: 42 } }, null, null],
    ['nothing at all', null, null, null]
  ])('%s', (_label, row, user, expected) => { expect(teacherStudentName(row, user)).toBe(expected); });
  test('at most 200 characters', () => {
    expect(teacherStudentName({ submissionMode: 'guest', guest: { displayName: 'x'.repeat(500) } })).toHaveLength(200);
  });
});

describe.each(['essay', 'speaking'])('through the real routes: %s', kind => {
  let f, assignment;
  const as = (req, token = f.teacher.token) => req.set('Authorization', `Bearer ${token}`);
  beforeEach(async () => {
    f = await seedSpeaking();
    assignment = kind === 'essay' ? f.essay : f.assignment;
    await User.updateOne({ _id: f.student.user._id }, { $set: { displayName: 'Ana Lima' } });
  });
  async function upload(name, email, { mode, bytes = png } = {}) {
    let req = as(request(app).post(kind === 'essay' ? `/api/assignments/${assignment._id}/teacher-uploads` : `/api/speaking/assignments/${assignment._id}/teacher-uploads`))
      .field('name', name).field('email', email).field('requestKey', crypto.randomUUID()).field('batchId', 'batch-0001');
    if (mode) req = req.field('mode', mode);
    const res = await (kind === 'essay' ? req.attach('files', bytes, { filename: 'page.png', contentType: 'image/png' })
      : req.attach('audio', samples.wav(8), { filename: 'a.wav', contentType: 'audio/wav' }));
    expect([200, 201]).toContain(res.status);
    return res.body.data.item.submissionId;
  }
  /** What the page gets for this submission. */
  async function shown(id) {
    if (kind === 'speaking') return (await as(request(app).get(`/api/speaking/submissions/${id}`))).body.data;
    return (await as(request(app).get(`/api/submissions/assignment/${assignment._id}`))).body.data.find(s => String(s._id) === String(id));
  }

  test('a teacher upload as a guest, replaced with a corrected name: the name typed last', async () => {
    const id = await upload('Sam Leee', 'sam@example.com');
    expect((await shown(id)).teacherStudentName).toBe('Sam Leee');
    expect(await upload('Sam Lee', 'sam@example.com', { mode: 'replace', bytes: otherPng })).toBe(id);
    const body = await shown(id);
    expect(body.teacherStudentName).toBe('Sam Lee');
    expect(JSON.stringify(body)).not.toMatch(/"typedName"|"teacherUpload"/);
  });

  test('a teacher upload for a class member: the account name; without one, the typed name; without either, null', async () => {
    const id = await upload(TYPED, f.student.user.email);
    expect((await shown(id)).teacherStudentName).toBe('Ana Lima');
    await User.updateOne({ _id: f.student.user._id }, { $unset: { displayName: 1 } });
    expect((await shown(id)).teacherStudentName).toBe(TYPED);
    await Submission.updateOne({ _id: id }, { $unset: { 'teacherUpload.typedName': 1 } });
    expect((await shown(id)).teacherStudentName).toBeNull();
  });

  test("a guest's own work: the name they typed", async () => {
    const doc = await Submission.create({ submissionMode: 'guest', guest: { displayName: 'Gia Guest', normalizedEmail: 'gia@example.com' }, assignment: assignment._id,
      class: f.klass._id, ...(kind === 'speaking' ? { sourceKind: 'audio' } : {}), status: 'submitted', submittedAt: new Date(), files: [] });
    expect((await shown(doc._id)).teacherStudentName).toBe('Gia Guest');
  });

  test('only the owning teacher: another teacher and the student never get it', async () => {
    const id = await upload(TYPED, f.student.user.email);
    const url = kind === 'speaking' ? `/api/speaking/submissions/${id}` : `/api/submissions/assignment/${assignment._id}`;
    for (const token of [f.otherTeacher.token, f.student.token]) {
      const res = await as(request(app).get(url), token);
      expect([403, 404]).toContain(res.status);
      expect(JSON.stringify(res.body)).not.toContain(TYPED);
    }
    if (kind === 'speaking') {
      for (const route of [`/api/speaking/submissions/${id}/result`, `/api/speaking/${assignment._id}/my`]) {
        const res = await as(request(app).get(route), f.student.token);
        expect([route, res.status]).toEqual([route, 200]);
        expect(JSON.stringify(res.body)).not.toMatch(/Typed-Only Zebulon|teacherStudentName/);
      }
    }
  });
});

test('the short list views (cards and activity) have no new field', async () => {
  const f = await seedSpeaking();
  await Submission.create({ submissionMode: 'guest', guest: { displayName: 'Gia' }, assignment: f.essay._id, class: f.klass._id, status: 'submitted', submittedAt: new Date(), files: [] });
  for (const view of ['cards', 'activity']) {
    const res = await request(app).get(`/api/submissions/assignment/${f.essay._id}?view=${view}`).set('Authorization', `Bearer ${f.teacher.token}`);
    expect(res.body.data).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toContain('teacherStudentName');
  }
});

test('no leak: every essay student and guest surface, the recovery portal and both PDFs, with a typed name stored', async () => {
  const fixture = await seedAnnotationFixture({ uploadRoot });
  for (const id of [fixture.IDS.registered, fixture.IDS.guest]) {
    await Submission.updateOne({ _id: id }, { $set: { teacherUpload: { uploadedBy: fixture.IDS.teacher, batchId: 'batch-0001', uploadedAt: new Date(), typedName: TYPED,
      email: { status: 'none', attempts: 0 } } } });
  }
  const jwt = user => signTestJwt({ id: user._id, role: user.role, firebaseUid: user.firebaseUid });
  const teacherList = await request(app).get(`/api/submissions/assignment/${fixture.IDS.assignment}`).set('Authorization', `Bearer ${jwt(fixture.teacher)}`);
  expect(teacherList.body.data.find(s => String(s._id) === String(fixture.IDS.guest)).teacherStudentName).toBe(TYPED);   // positive control
  const clean = (name, text) => expect({ name, found: /teacherStudentName|typedName|Typed-Only Zebulon/.test(text) }).toEqual({ name, found: false });
  for (const [name, call] of Object.entries(surfaces({ app, ids: fixture.IDS, studentJwt: jwt(fixture.student), guestToken: fixture.guestToken }))) {
    const res = await call();
    expect({ name, ok: res.status < 500 }).toEqual({ name, ok: true });
    clean(name, JSON.stringify(res.body));
  }
  // the recovery portal of the guest's address
  const token = crypto.randomBytes(32).toString('base64url'), expiresAt = new Date(Date.now() + 86400000);
  await RecoveryToken.create({ emailNormalized: 'guest.student@example.com', tokenHash: portal.sha(token), expiresAt, source: 'student', purgeAt: expiresAt });
  const session = (await request(app).post('/api/recovery/exchange').send({ token })).body.data.session;
  const listed = await request(app).get('/api/recovery/assignments').set('X-Recovery-Session', session);
  const rows = JSON.stringify(listed.body);
  expect(listed.status).toBe(200);
  expect(rows).toContain(String(fixture.IDS.guest));
  clean('portal', rows);
  // the PDFs: what the real routes hand to the renderer
  let captured = null;
  const spy = jest.spyOn(renderer, 'generateSubmissionFeedbackPdf').mockImplementation(async (viewModel, outputPath) => {
    captured = viewModel;
    await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.promises.writeFile(outputPath, Buffer.from('%PDF-1.4\n%%EOF\n'));
    return outputPath;
  });
  for (const [name, call] of [
    ['student PDF', () => request(app).get(`/api/pdf/download/${fixture.IDS.registered}`).set('Authorization', `Bearer ${jwt(fixture.student)}`)],
    ['guest PDF', () => request(app).get(`/api/guest/submissions/${fixture.IDS.guest}/pdf`).set('X-Guest-Token', fixture.guestToken)]]) {
    captured = null;
    expect([name, (await call()).status]).toEqual([name, 200]);
    expect(captured).not.toBeNull();
    clean(name, JSON.stringify(captured));
  }
  spy.mockRestore();
});
