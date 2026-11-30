'use strict';
// "Submit Comment to Student": what the teacher's page may truthfully say about the comment (teacherCommentStatus, the owning teacher only):
//   submitted  text with a recorded submit date (the last one), and the draft it was submitted for when that was recorded
//   undated    text the student can get, with no recorded submit date (an old record; older text or old AI text): never "not submitted"
//   cleared    no text, with the date it was last saved empty
//   none       nothing stored
// Read from what is stored, whatever the marking state. Nothing is invented for old records, and students and guests get nothing new.
process.env.JWT_SECRET = 'teacher-comment-status-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.UPLOAD_BASE_PATH = `uploads/teacher-comment-status-${process.pid}`;
for (const name of ['SENSITIVE_RATE_LIMIT_MAX', 'AUTH_READ_RATE_LIMIT_MAX', 'AUTH_WRITE_RATE_LIMIT_MAX', 'BASELINE_RATE_LIMIT_MAX', 'COARSE_IP_RATE_LIMIT_MAX']) process.env[name] = '1000000';
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedAnnotationFixture } = require('./helpers/annotationFixture');
const { surfaces } = require('./helpers/studentSurfaces');
const { signTestJwt } = require('./helpers/auth');
const Feedback = require('../src/models/Feedback');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');

jest.setTimeout(120000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
let fixture, id, teacherJwt, studentJwt;
const jwt = user => signTestJwt({ id: user._id, role: user.role, firebaseUid: user.firebaseUid });
beforeAll(connectInMemoryMongo);
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase();
  fixture = await seedAnnotationFixture({ uploadRoot });
  id = fixture.IDS.registered;
  teacherJwt = jwt(fixture.teacher); studentJwt = jwt(fixture.student);
});

const read = async (token = teacherJwt, submission = id) => (await request(app).get(`/api/feedback/${submission}`).set('Authorization', `Bearer ${token}`)).body.data;
const status = async (submission = id) => (await read(teacherJwt, submission)).teacherCommentStatus;
const submit = (teacherComments, submission = id) => request(app).patch(`/api/feedback/${submission}/teacher-comments`)
  .set('Authorization', `Bearer ${teacherJwt}`).send({ teacherComments });
/** Straight to the stored record, past the schema's defaults (how an old record looks). */
const store = (set, unset = {}, submission = id) => SubmissionFeedback.collection.updateOne({ submissionId: submission },
  { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) });
const AT = new Date('2026-09-01T10:00:00.000Z');

describe('what is stored', () => {
  test('nothing: none', async () => {
    await store({ teacherComments: '' }, { teacherCommentsUpdatedAt: 1 });
    expect(await status()).toEqual({ state: 'none', text: '', at: null, draftNumber: null, currentDraftNumber: 1, revision: 0, onStudentPage: false });
  });
  test('no feedback record at all: none', async () => {
    await SubmissionFeedback.deleteMany({ submissionId: id });
    expect(await status()).toMatchObject({ state: 'none', text: '', at: null, revision: 0 });
  });
  test('text and a date (an existing record): submitted, with its date and no draft number', async () => {
    await store({ teacherComments: 'Well done.', teacherCommentsUpdatedAt: AT });
    expect(await status()).toEqual({ state: 'submitted', text: 'Well done.', at: AT.toISOString(), draftNumber: null, currentDraftNumber: 1, revision: 0, onStudentPage: true });
  });
  test('text without a date: undated', async () => {
    await store({ teacherComments: 'Well done.' }, { teacherCommentsUpdatedAt: 1 });
    expect(await status()).toMatchObject({ state: 'undated', text: 'Well done.', at: null });
  });
  test('an old record without the field: old AI text is undated, never submitted, and the student still reads it', async () => {
    await store({ 'aiFeedback.overallComments': 'Old AI text.' }, { teacherComments: 1, teacherCommentsUpdatedAt: 1 });
    expect(await status()).toMatchObject({ state: 'undated', text: 'Old AI text.', at: null });
    expect((await read(studentJwt)).teacherComments).toBe('Old AI text.');
  });
  test('an old record without the field: a date beside it is not the date of the old text', async () => {
    await store({ 'aiFeedback.overallComments': 'Old AI text.', teacherCommentsUpdatedAt: AT }, { teacherComments: 1 });
    expect(await status()).toMatchObject({ state: 'undated', at: null });
  });
  test('an older feedback record\'s text: undated', async () => {
    await store({}, { teacherComments: 1, teacherCommentsUpdatedAt: 1 });
    await Feedback.create({ teacher: fixture.teacher._id, student: fixture.student._id, class: fixture.IDS.class, assignment: fixture.IDS.assignment,
      submission: id, textFeedback: 'Older text.' });
    expect(await status()).toMatchObject({ state: 'undated', text: 'Older text.' });
  });
  test('empty with a date: cleared; spaces only counts as empty', async () => {
    for (const text of ['', '  \n ']) {
      await store({ teacherComments: text, teacherCommentsUpdatedAt: AT });
      expect(await status()).toMatchObject({ state: 'cleared', text: '', at: AT.toISOString(), onStudentPage: false });
    }
  });
  test('an empty record is not filled from old AI text', async () => {
    await store({ teacherComments: '', 'aiFeedback.overallComments': 'Old AI text.' }, { teacherCommentsUpdatedAt: 1 });
    expect(await status()).toMatchObject({ state: 'none', text: '' });
  });
});

describe('after Submit', () => {
  test('the answer and the next read agree: the text, its date, the draft and a higher revision', async () => {
    const answer = (await submit('  First comment. ')).body.data;
    expect(answer.teacherCommentStatus).toEqual({ state: 'submitted', text: 'First comment.', at: answer.teacherCommentsUpdatedAt, draftNumber: 1,
      currentDraftNumber: 1, revision: 1, onStudentPage: true });
    expect(await status()).toEqual(answer.teacherCommentStatus);
    expect((await submit('Second comment.')).body.data.teacherCommentStatus.revision).toBe(2);
  });
  test('the first comment on a submission without a feedback record', async () => {
    await SubmissionFeedback.deleteMany({ submissionId: id });
    expect((await submit('Hello.')).body.data.teacherCommentStatus).toMatchObject({ state: 'submitted', revision: 1, draftNumber: 1 });
    expect(await status()).toMatchObject({ state: 'submitted', revision: 1 });
  });
  test('a new draft: the comment stays, for the draft it was submitted for', async () => {
    await submit('For draft one.');
    await Submission.updateOne({ _id: id }, { $set: { draftNumber: 2 } });
    expect(await status()).toMatchObject({ state: 'submitted', draftNumber: 1, currentDraftNumber: 2 });
    expect((await submit('For draft two.')).body.data.teacherCommentStatus).toMatchObject({ draftNumber: 2, currentDraftNumber: 2 });
  });
  test('two submissions never share a status', async () => {
    await submit('For the first student.');
    await store({ teacherComments: '' }, { teacherCommentsUpdatedAt: 1 }, fixture.IDS.guest);
    expect(await status(fixture.IDS.guest)).toMatchObject({ state: 'none', text: '', revision: 0 });
  });
});

describe('marking does not change the status, only whether the student\'s page shows the comment', () => {
  const OLD = { evaluationSourceHash: 'an-older-source', evaluationStatus: 'stale' };
  test.each([
    ['marking is queued', { evaluationStatus: 'pending', semanticStatus: 'pending' }, OLD, ['pending', 'processing'], false],
    ['marking runs', { evaluationStatus: 'processing', evaluationJobId: 'job-1', evaluationUpdatedAt: new Date() }, OLD, ['pending', 'processing'], false],
    ['marking failed', { evaluationStatus: 'failed' }, { ...OLD, evaluationStatus: 'failed' }, ['failed'], false],
    ['marking is blocked', { semanticStatus: 'failed' }, OLD, ['blocked'], false],
    ['marking is done', {}, {}, ['completed'], true],
    ['marking runs, but the teacher changed this result (it stays shown)', { evaluationStatus: 'processing' }, { overriddenByTeacher: true }, ['completed'], true]
  ])('%s', async (_label, submissionFields, feedbackFields, expected, onStudentPage) => {
    const saved = (await submit('A comment.')).body.data.teacherCommentStatus;
    if (Object.keys(submissionFields).length) await Submission.updateOne({ _id: id }, { $set: submissionFields });
    await store({ overriddenByTeacher: false, ...feedbackFields });
    const body = await read();
    expect(expected).toContain(body.evaluationStatus);
    expect(body.teacherCommentStatus).toEqual({ ...saved, onStudentPage });
    // the student's page uses the same value from the student's own answer, and hides the comment for these four (my-submission-page)
    const student = await read(studentJwt);
    expect(!['pending', 'processing', 'failed', 'blocked'].includes(student.evaluationStatus)).toBe(onStudentPage);
    expect(student.teacherComments).toBe('A comment.');
    expect((await submit('A comment, again.')).body.data.teacherCommentStatus.onStudentPage).toBe(onStudentPage);
  });
});

describe('teacher only', () => {
  const everySurface = async () => {
    const out = {};
    for (const [name, call] of Object.entries(surfaces({ app, ids: fixture.IDS, studentJwt, guestToken: fixture.guestToken }))) {
      const res = await call();
      out[name] = { status: res.status, body: JSON.parse(JSON.stringify(res.body).replace(/127\.0\.0\.1:\d+/g, 'test-server')) };   // a new port per request
    }
    return out;
  };
  test('every student and guest response is identical with and without the new stored fields; the raw date they already got stays', async () => {
    for (const submission of [id, fixture.IDS.guest]) await store({ teacherComments: 'Shared comment.', teacherCommentsUpdatedAt: AT }, {}, submission);
    const before = await everySurface();
    for (const submission of [id, fixture.IDS.guest]) await store({ teacherCommentsRevision: 7, teacherCommentsDraftNumber: 1,
      teacherCommentsRequests: [{ requestId: 'NOLEAK_REQUEST', requestHash: 'NOLEAK_HASH' }] }, {}, submission);
    const after = await everySurface();
    expect(after).toEqual(before);
    expect(after['registered: feedback'].body.data).toMatchObject({ teacherComments: 'Shared comment.', teacherCommentsUpdatedAt: AT.toISOString() });
    expect(after['guest: feedback'].body.data).toMatchObject({ teacherComments: 'Shared comment.', teacherCommentsUpdatedAt: AT.toISOString() });
    expect(JSON.stringify(after)).not.toMatch(/teacherCommentStatus|teacherCommentsRevision|teacherCommentsDraftNumber|teacherCommentsRequests|onStudentPage|NOLEAK/);
    expect((await status()).revision).toBe(7);                // positive control
  });
  test('the same while marking runs (the shorter response)', async () => {
    await SubmissionFeedback.deleteMany({ submissionId: id });
    expect((await read()).teacherCommentStatus).toBeDefined();
    expect(JSON.stringify(await read(studentJwt))).not.toContain('teacherCommentStatus');
  });
  test('the teacher\'s student preview (what a student gets) and other teachers get none of it', async () => {
    await submit('A comment.');
    const preview = await request(app).get(`/api/submissions/${id}/teacher-annotations/preview`).set('Authorization', `Bearer ${teacherJwt}`);
    expect(preview.status).toBe(200);
    expect(JSON.stringify(preview.body)).toContain('A comment.');
    expect(JSON.stringify(preview.body)).not.toMatch(/teacherCommentStatus|teacherCommentsRevision|teacherCommentsDraftNumber/);
    const other = await request(app).get(`/api/feedback/${id}`).set('Authorization', `Bearer ${jwt(fixture.otherTeacher)}`);
    expect([403, 404]).toContain(other.status);
    expect(JSON.stringify(other.body)).not.toContain('A comment.');
  });
});

test('reading the status writes nothing', async () => {
  await store({ 'aiFeedback.overallComments': 'Old AI text.' }, { teacherComments: 1, teacherCommentsUpdatedAt: 1 });
  const before = JSON.stringify(await SubmissionFeedback.collection.findOne({ submissionId: id }));
  await status();
  expect(JSON.stringify(await SubmissionFeedback.collection.findOne({ submissionId: id }))).toBe(before);
});
