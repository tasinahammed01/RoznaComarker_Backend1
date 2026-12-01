'use strict';
// PATCH /api/feedback/:submissionId/teacher-comments { teacherComments, revision, requestId }: one click, one save; a page that has not seen the
// latest save is refused; an unchanged comment with a recorded date keeps its date. { teacherComments } alone (the page as it was before this
// change, still open in a browser) still works. Text, date, draft and revision are saved together. The scores and the marking never change.
process.env.JWT_SECRET = 'teacher-comment-save-secret';
process.env.NODE_ENV = 'test';
process.env.UPLOAD_BASE_PATH = `uploads/teacher-comment-save-${process.pid}`;
for (const name of ['SENSITIVE_RATE_LIMIT_MAX', 'AUTH_READ_RATE_LIMIT_MAX', 'AUTH_WRITE_RATE_LIMIT_MAX', 'BASELINE_RATE_LIMIT_MAX', 'COARSE_IP_RATE_LIMIT_MAX']) process.env[name] = '1000000';
jest.mock('../src/middlewares/rateLimit.middleware', () => {
  const original = jest.requireActual('../src/middlewares/rateLimit.middleware');
  return { ...original, createUserRateLimiter: jest.fn(options => original.createUserRateLimiter({ ...options, ...(options?.reason === 'teacher_comments' ? { limit: 100000 } : {}) })) };
});
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../src/app');
const limiterOptions = require('../src/middlewares/rateLimit.middleware').createUserRateLimiter.mock.calls.map(([options]) => options);
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedAnnotationFixture } = require('./helpers/annotationFixture');
const { signTestJwt } = require('./helpers/auth');
const logger = require('../src/utils/logger');
const Class = require('../src/models/class.model');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');

jest.setTimeout(120000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
let fixture, id;
const jwt = user => signTestJwt({ id: user._id, role: user.role, firebaseUid: user.firebaseUid });
beforeAll(async () => { await connectInMemoryMongo(); await SubmissionFeedback.init(); });
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(uploadRoot, { recursive: true, force: true }); });
beforeEach(async () => {
  await clearDatabase();
  fixture = await seedAnnotationFixture({ uploadRoot });
  id = fixture.IDS.registered;
  await SubmissionFeedback.collection.updateOne({ submissionId: id }, { $set: { teacherComments: '' }, $unset: { teacherCommentsUpdatedAt: 1 } });
});
afterEach(() => jest.restoreAllMocks());

const send = (body, user = fixture.teacher, submission = id) => request(app).patch(`/api/feedback/${submission}/teacher-comments`)
  .set('Authorization', `Bearer ${jwt(user)}`).send(body);
const save = (teacherComments, revision, extra = {}) => send({ teacherComments, revision, requestId: crypto.randomUUID(), ...extra });
const stored = () => SubmissionFeedback.findOne({ submissionId: id }).select('+teacherCommentsRevision +teacherCommentsDraftNumber +teacherCommentsRequests').lean();
const later = () => new Promise(resolve => setTimeout(resolve, 15));

describe('one click, one save', () => {
  test('the same request again (a retry after a lost answer): the same result, one change, the same date', async () => {
    const body = { teacherComments: 'Well done.', revision: 0, requestId: crypto.randomUUID() };
    const first = await send(body);
    await later();
    const again = await send(body);
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(again.body.data).toEqual(first.body.data);
    expect(await stored()).toMatchObject({ teacherComments: 'Well done.', teacherCommentsRevision: 1 });
  });
  test('the same request three times at once: one change', async () => {
    const body = { teacherComments: 'Well done.', revision: 0, requestId: crypto.randomUUID() };
    const answers = await Promise.all([send(body), send(body), send(body)]);
    expect(answers.map(r => r.status)).toEqual([200, 200, 200]);
    expect((await stored()).teacherCommentsRevision).toBe(1);
  });
  test('a retry after a newer save answers with what is stored now, and changes nothing', async () => {
    const body = { teacherComments: 'First.', revision: 0, requestId: crypto.randomUUID() };
    await send(body);
    await save('Second.', 1);
    const again = await send(body);
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ teacherComments: 'Second.', teacherCommentStatus: { text: 'Second.', revision: 2 } });
    expect((await stored()).teacherComments).toBe('Second.');
  });
  test('the same request id with another text: 409, nothing changed', async () => {
    const requestId = crypto.randomUUID();
    await send({ teacherComments: 'First.', revision: 0, requestId });
    const res = await send({ teacherComments: 'Other.', revision: 1, requestId });
    expect([res.status, res.body.code]).toEqual([409, 'TEACHER_COMMENTS_REQUEST_REUSED']);
    expect((await stored()).teacherComments).toBe('First.');
  });
  test('only the last 20 request ids are kept, as hashes of the text (never the text)', async () => {
    for (let i = 0; i < 23; i++) expect((await save(`Comment number ${i} secretwords`, i)).status).toBe(200);
    const { teacherCommentsRequests } = await stored();
    expect(teacherCommentsRequests).toHaveLength(20);
    expect(JSON.stringify(teacherCommentsRequests)).not.toContain('secretwords');
  });
});

describe('a page that has not seen the latest save', () => {
  test('409 with the latest status; nothing is overwritten', async () => {
    await save('From the first tab.', 0);
    const res = await save('From the second tab.', 0);
    expect([res.status, res.body.code]).toEqual([409, 'TEACHER_COMMENTS_REVISION_CONFLICT']);
    expect(res.body.data.teacherCommentStatus).toMatchObject({ state: 'submitted', text: 'From the first tab.', revision: 1 });
    expect((await stored()).teacherComments).toBe('From the first tab.');
    expect((await save('From the second tab.', 1)).status).toBe(200);
  });
  test('two tabs at the same moment: one is saved, the other is a conflict', async () => {
    const answers = await Promise.all([save('One.', 0), save('Two.', 0)]);
    expect(answers.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = answers.find(r => r.status === 200).body.data.teacherComments;
    expect(await stored()).toMatchObject({ teacherComments: winner, teacherCommentsRevision: 1 });
  });
  test('a save that lands between the check and the write: a conflict, nothing overwritten', async () => {
    const real = SubmissionFeedback.updateOne.bind(SubmissionFeedback);
    let done = false;
    jest.spyOn(SubmissionFeedback, 'updateOne').mockImplementation((filter, update, ...rest) => {
      if (done || !update?.$set || !('teacherComments' in update.$set)) return real(filter, update, ...rest);
      done = true;
      return (async () => { await save('The other tab.', 0); return real(filter, update, ...rest); })();
    });
    const res = await save('This tab.', 0);
    expect([res.status, res.body.code]).toEqual([409, 'TEACHER_COMMENTS_REVISION_CONFLICT']);
    expect(await stored()).toMatchObject({ teacherComments: 'The other tab.', teacherCommentsRevision: 1 });
  });
  test('a revision ahead of the stored one is a conflict too', async () => {
    expect((await save('Text.', 5)).body.code).toBe('TEACHER_COMMENTS_REVISION_CONFLICT');
  });
  test('an unchanged text from a page that is behind is still a conflict (it never hides a newer save)', async () => {
    await save('Text.', 0);
    expect((await save('Text.', 0)).body.code).toBe('TEACHER_COMMENTS_REVISION_CONFLICT');
  });
});

describe('an unchanged comment', () => {
  test('with a recorded date: the date, the draft and the revision stay (spaces around it and line endings do not count)', async () => {
    const first = (await save('Line one\nLine two', 0)).body.data;
    await Submission.updateOne({ _id: id }, { $set: { draftNumber: 2 } });
    for (const text of ['Line one\nLine two', '  Line one\r\nLine two \n']) {
      await later();
      const res = await save(text, 1);
      expect(res.status).toBe(200);
      expect(res.body.data.teacherCommentsUpdatedAt).toBe(first.teacherCommentsUpdatedAt);
      expect(res.body.data.teacherCommentStatus).toMatchObject({ revision: 1, draftNumber: 1, currentDraftNumber: 2 });
    }
  });
  test('an old record without who saved it: null, never the text "undefined"', async () => {
    await SubmissionFeedback.collection.updateOne({ submissionId: id }, { $set: { teacherComments: 'Old.', teacherCommentsUpdatedAt: new Date('2026-09-01') },
      $unset: { teacherCommentsUpdatedBy: 1 } });
    expect((await save('Old.', 0)).body.data.teacherCommentsUpdatedBy).toBeNull();
  });
  test('without a recorded date (an old comment): submitting it records the date', async () => {
    await SubmissionFeedback.collection.updateOne({ submissionId: id }, { $set: { teacherComments: 'Old comment.' } });
    const res = await save('Old comment.', 0);
    expect(res.body.data.teacherCommentStatus).toMatchObject({ state: 'submitted', text: 'Old comment.', revision: 1 });
    expect(res.body.data.teacherCommentStatus.at).toBeTruthy();
  });
  test('old AI text served without a field: submitting it stores it as the comment; the AI text itself is not changed', async () => {
    await SubmissionFeedback.collection.updateOne({ submissionId: id }, { $set: { 'aiFeedback.overallComments': 'Old AI text.' }, $unset: { teacherComments: 1 } });
    expect((await save('Old AI text.', 0)).body.data.teacherCommentStatus).toMatchObject({ state: 'submitted', text: 'Old AI text.' });
    expect((await stored()).aiFeedback.overallComments).toBe('Old AI text.');
  });
});

describe('removing a comment', () => {
  test('an empty save clears it for the student, with its date; it can be repeated and written again', async () => {
    await save('A comment.', 0);
    const cleared = (await save('', 1)).body.data;
    expect(cleared.teacherCommentStatus).toMatchObject({ state: 'cleared', text: '', revision: 2 });
    const student = await request(app).get(`/api/feedback/${id}`).set('Authorization', `Bearer ${jwt(fixture.student)}`);
    expect(student.body.data.teacherComments).toBe('');
    await later();
    expect((await save(' ', 2)).body.data.teacherCommentStatus).toEqual(cleared.teacherCommentStatus);
    expect((await save('New.', 2)).body.data.teacherCommentStatus).toMatchObject({ state: 'submitted', revision: 3 });
  });
  test('removing old AI text stores an empty comment, so the student no longer gets it as the comment; the AI text itself is not changed', async () => {
    await SubmissionFeedback.collection.updateOne({ submissionId: id }, { $set: { 'aiFeedback.overallComments': 'Old AI text.' }, $unset: { teacherComments: 1 } });
    expect((await save('', 0)).body.data.teacherCommentStatus).toMatchObject({ state: 'cleared', text: '' });
    expect((await stored()).aiFeedback.overallComments).toBe('Old AI text.');
  });
});

describe('the feedback record is created at the same moment', () => {
  test('marking creates it between the check and the save: the comment is saved on that record, its marking is kept', async () => {
    const { _id, ...record } = await SubmissionFeedback.collection.findOne({ submissionId: id });
    await SubmissionFeedback.deleteMany({ submissionId: id });
    const real = SubmissionFeedback.findOneAndUpdate.bind(SubmissionFeedback);
    let done = false;
    jest.spyOn(SubmissionFeedback, 'findOneAndUpdate').mockImplementation((filter, update, options) => {
      if (done || !update?.$set || !('teacherComments' in update.$set)) return real(filter, update, options);
      done = true;
      return (async () => { await SubmissionFeedback.collection.insertOne({ ...record, _id: new mongoose.Types.ObjectId(), overallScore: 77 }); return real(filter, update, options); })();
    });
    const res = await save('First comment.', 0);
    expect(res.status).toBe(200);
    expect(await SubmissionFeedback.countDocuments({ submissionId: id })).toBe(1);
    expect(await stored()).toMatchObject({ teacherComments: 'First comment.', teacherCommentsRevision: 1, overallScore: 77 });
  });
  test('another first comment lands between the check and the save: a conflict, and that comment stays', async () => {
    await SubmissionFeedback.deleteMany({ submissionId: id });
    const real = SubmissionFeedback.findOneAndUpdate.bind(SubmissionFeedback);
    let done = false;
    jest.spyOn(SubmissionFeedback, 'findOneAndUpdate').mockImplementation((filter, update, options) => {
      if (done || !update?.$set || !('teacherComments' in update.$set)) return real(filter, update, options);
      done = true;
      return (async () => { expect((await save('The other tab.', 0)).status).toBe(200); return real(filter, update, options); })();
    });
    const res = await save('This tab.', 0);
    expect([res.status, res.body.code]).toEqual([409, 'TEACHER_COMMENTS_REVISION_CONFLICT']);
    expect(await stored()).toMatchObject({ teacherComments: 'The other tab.', teacherCommentsRevision: 1 });
    expect(await SubmissionFeedback.countDocuments({ submissionId: id })).toBe(1);
  });
  test('two first comments at once, with no record yet: one is saved, one is a conflict, one record', async () => {
    await SubmissionFeedback.deleteMany({ submissionId: id });
    const answers = await Promise.all([save('One.', 0), save('Two.', 0)]);
    expect(answers.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await SubmissionFeedback.countDocuments({ submissionId: id })).toBe(1);
  });
});

describe('the page as it was before (teacherComments only)', () => {
  test('still saves, counts as a change, and an up-to-date page then sees a conflict', async () => {
    await save('New page.', 0);
    const old = await send({ teacherComments: 'Old page.' });
    expect(old.status).toBe(200);
    expect(old.body.data).toMatchObject({ teacherComments: 'Old page.', teacherCommentStatus: { revision: 2 } });
    expect((await save('New page again.', 1)).body.code).toBe('TEACHER_COMMENTS_REVISION_CONFLICT');
  });
  test('two old pages at once: both are saved, the last one stays, every change is counted', async () => {
    const answers = await Promise.all([send({ teacherComments: 'One.' }), send({ teacherComments: 'Two.' })]);
    expect(answers.map(r => r.status)).toEqual([200, 200]);
    expect((await stored()).teacherCommentsRevision).toBe(2);
  });
});

describe('what is refused', () => {
  test.each([
    ['a revision without a request id', { teacherComments: 'x', revision: 0 }],
    ['a request id without a revision', { teacherComments: 'x', requestId: 'a'.repeat(20) }],
    ['a negative revision', { teacherComments: 'x', revision: -1, requestId: 'a'.repeat(20) }],
    ['a revision that is text', { teacherComments: 'x', revision: '0', requestId: 'a'.repeat(20) }],
    ['a request id with other characters', { teacherComments: 'x', revision: 0, requestId: 'has spaces in it' }],
    ['a request id that is too long', { teacherComments: 'x', revision: 0, requestId: 'a'.repeat(65) }],
    ['a request id that is not text', { teacherComments: 'x', revision: 0, requestId: { $ne: 1 } }],
    ['another field', { teacherComments: 'x', revision: 0, requestId: 'a'.repeat(20), draftNumber: 4 }],
    ['no text', { revision: 0, requestId: 'a'.repeat(20) }],
    ['too long', { teacherComments: 'x'.repeat(5001), revision: 0, requestId: 'a'.repeat(20) }]
  ])('%s: 400, nothing saved', async (_label, body) => {
    expect((await send(body)).status).toBe(400);
    expect(await stored()).toMatchObject({ teacherComments: '' });
    expect((await stored()).teacherCommentsRevision).toBeUndefined();
  });
  test('another teacher, a closed class and an unknown submission all get the same 404; a student 403', async () => {
    const unknown = await save('x', 0, {}).then(() => send({ teacherComments: 'x' }, fixture.teacher, new mongoose.Types.ObjectId()));
    const other = await send({ teacherComments: 'From another teacher.' }, fixture.otherTeacher);
    expect([unknown.status, other.status]).toEqual([404, 404]);
    expect(other.body).toEqual(unknown.body);
    expect((await send({ teacherComments: 'x' }, fixture.student)).status).toBe(403);
    await Class.updateOne({ _id: fixture.IDS.class }, { $set: { isActive: false } });
    const inactive = await send({ teacherComments: 'After the class was removed.' });
    expect([inactive.status, inactive.body]).toEqual([404, unknown.body]);
    expect((await stored()).teacherComments).toBe('x');
  });
  test('a per-teacher limit is in place', () => {
    expect(limiterOptions).toContainEqual(expect.objectContaining({ reason: 'teacher_comments', limit: 60, windowMs: 15 * 60 * 1000 }));
    const routes = fs.readFileSync(path.join(__dirname, '../src/routes/feedback.routes.js'), 'utf8').replace(/\r\n/g, '\n');
    expect(routes).toMatch(/'\/:submissionId\/teacher-comments',\n {2}createSensitiveRateLimiter\(\),\n {2}verifyJwtToken,\n {2}requireRole\('teacher'\),\n {2}teacherCommentsUserLimiter,/);
  });
});

test('a failed write is an error, never a status: nothing is saved and nothing says submitted', async () => {
  jest.spyOn(SubmissionFeedback, 'updateOne').mockImplementation(() => { throw new Error('write failed'); });
  const res = await save('Text.', 0);
  expect(res.status).toBe(500);
  expect(res.body.data?.teacherCommentStatus).toBeUndefined();
  jest.restoreAllMocks();
  expect(await stored()).toMatchObject({ teacherComments: '' });
});

test('only the comment changes (scores, marking and AI feedback stay), and no comment text is logged', async () => {
  const logged = [];
  for (const level of ['info', 'warn', 'error', 'debug']) if (typeof logger[level] === 'function') jest.spyOn(logger, level).mockImplementation((...args) => { logged.push(JSON.stringify(args)); });
  const own = /^(teacherComments|updatedAt$)/;
  const rest = doc => Object.fromEntries(Object.entries(doc).filter(([key]) => !own.test(key)));
  const before = JSON.stringify(rest(await SubmissionFeedback.collection.findOne({ submissionId: id })));
  const submissionBefore = JSON.stringify(await Submission.collection.findOne({ _id: id }));
  await save('Very private words.', 0); await save('Very private words.', 0); await save('', 1);
  expect(JSON.stringify(rest(await SubmissionFeedback.collection.findOne({ submissionId: id })))).toBe(before);
  expect(JSON.stringify(await Submission.collection.findOne({ _id: id }))).toBe(submissionBefore);
  expect(logged.join('\n')).not.toContain('Very private words');
});
