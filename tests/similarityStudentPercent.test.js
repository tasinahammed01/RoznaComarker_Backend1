'use strict';
// The overall similarity percentage for the essay's own student (GET /api/submissions/:id/similarity) and its guest link or recovery-portal
// session (GET /api/guest/submissions/:id/similarity): { shown: true, percent } only for a completed check the teacher shows, with the
// server's live percentage (the teacher's exclusions and minimum words applied); { shown: false } in every other case, the same answer
// whether the teacher hid it or never checked. Never a source, a passage, a count or a provider. Synthetic generated words only.
process.env.JWT_SECRET = 'similarity-student-percent-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.SENSITIVE_RATE_LIMIT_MAX = '100000';
const request = require('supertest');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const SimilarityReport = require('../src/models/SimilarityReport');
const Submission = require('../src/models/Submission');
const Assignment = require('../src/models/assignment.model');
const check = require('../src/services/similarity/check.service');
const internal = require('../src/services/similarity/internal.service');
const access = require('../src/services/guestAccess.service');
const { NOTICE_VERSION } = require('../src/services/similarity/policy');
const { words, classWithEssay, student, essay } = require('./helpers/similarityFixtures');

jest.setTimeout(120000);
let app;
beforeAll(async () => { await connectInMemoryMongo(); app = require('../src/app'); });
afterAll(async () => { delete process.env.SIMILARITY_ENABLED; delete process.env.SIMILARITY_PROVIDER; await disconnectInMemoryMongo(); });
beforeEach(async () => { await clearDatabase(); process.env.SIMILARITY_ENABLED = 'true'; process.env.SIMILARITY_PROVIDER = 'none'; });

const GUEST_TOKEN = 'T'.repeat(43);
const SHARED = words('s', 20);
const auth = token => ({ Authorization: `Bearer ${token}` });
async function scene() {
  const a = await classWithEssay({ label: 'a' });
  await Assignment.updateOne({ _id: a.assignment._id }, { $set: { allowGuestSubmission: true, isActive: true } });
  const sa = await student(a.klass, 'sa');
  const sb = await student(a.klass, 'sb');
  const notice = { similarityNotice: { version: NOTICE_VERSION, acceptedAt: new Date() } };
  const mine = await essay({ ...a, studentUser: sa.user, text: `${words('a', 30)} ${SHARED} ${words('a', 30, 30)}`, extra: notice });
  const guest = await essay({ ...a, guestEmail: 'guest@example.com', text: `${words('g', 20)} ${SHARED}`, extra: notice });
  await Submission.updateOne({ _id: guest._id }, { $set: { 'guest.accessHash': access.hash(GUEST_TOKEN), 'guest.expiresAt': new Date(Date.now() + 86400000) } });
  const other = await essay({ ...a, studentUser: sb.user, text: `${words('b', 10)} ${SHARED}` });
  await internal.indexSubmission(other._id);
  return { a, sa, sb, mine, guest, other, teacher: a.teacher };
}
async function checked(s, submission) {
  const res = await request(app).post(`/api/similarity/submissions/${submission._id}/checks`).set(auth(s.teacher.token)).set('Idempotency-Key', `k-${Math.random()}`).send({});
  expect(res.status).toBe(202);
  await check.runQueued({ env: process.env });
  return (await request(app).get(`/api/similarity/submissions/${submission._id}`).set(auth(s.teacher.token))).body.data;
}
const asStudent = (s, submission, who = s.sa) => request(app).get(`/api/submissions/${submission._id}/similarity`).set(auth(who.token));
const asGuest = (submission, token = GUEST_TOKEN) => request(app).get(`/api/guest/submissions/${submission._id}/similarity`).set('X-Guest-Token', token);

describe('the student', () => {
  test('a completed check the teacher shows: the live percentage only, the same number the teacher sees; never cached', async () => {
    const s = await scene();
    const view = await checked(s, s.mine);
    expect(view.overallPercent).toBeGreaterThan(0);
    const res = await asStudent(s, s.mine);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toMatch(/no-store/u);
    expect(res.body).toEqual({ success: true, data: { shown: true, percent: view.overallPercent } });
  });
  test("the teacher's exclusions and minimum words change it at once", async () => {
    const s = await scene();
    const view = await checked(s, s.mine);
    const excluded = await request(app).patch(`/api/similarity/submissions/${s.mine._id}/sources/s1`).set(auth(s.teacher.token))
      .send({ excluded: true, revision: view.revision, requestId: 'x1' });
    expect(excluded.status).toBe(200);
    expect((await asStudent(s, s.mine)).body.data).toEqual({ shown: true, percent: excluded.body.data.overallPercent });
    expect(excluded.body.data.overallPercent).toBe(0);
    await request(app).post(`/api/similarity/submissions/${s.mine._id}/sources/restore-all`).set(auth(s.teacher.token))
      .send({ revision: view.revision + 1, requestId: 'x2' });
    const raised = await request(app).post(`/api/similarity/submissions/${s.mine._id}/sources/settings`).set(auth(s.teacher.token))
      .send({ minMatchWords: 21, revision: view.revision + 2, requestId: 'x3' });
    expect((await asStudent(s, s.mine)).body.data).toEqual({ shown: true, percent: raised.body.data.overallPercent });
  });
  test('hidden by the teacher, never checked, or a report from before this change: { shown: false } and nothing else', async () => {
    const s = await scene();
    expect((await asStudent(s, s.mine)).body).toEqual({ success: true, data: { shown: false } });
    const view = await checked(s, s.mine);
    await request(app).post(`/api/similarity/submissions/${s.mine._id}/student-visibility`).set(auth(s.teacher.token))
      .send({ show: false, revision: view.revision, requestId: 'h1' });
    expect((await asStudent(s, s.mine)).body).toEqual({ success: true, data: { shown: false } });
    await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $unset: { studentVisible: 1 } });
    expect((await asStudent(s, s.mine)).body).toEqual({ success: true, data: { shown: false } });
  });
  test('only a completed check: queued, running, failed, and an internet check that failed, expired, was skipped or still runs show nothing', async () => {
    const s = await scene();
    await checked(s, s.mine);
    const shown = async () => (await asStudent(s, s.mine)).body.data.shown;
    expect(await shown()).toBe(true);
    for (const status of ['queued', 'running', 'submitted', 'failed', 'expired']) {
      await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { status } });
      expect({ status, shown: await shown() }).toEqual({ status, shown: false });
    }
    await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { status: 'completed' } });
    for (const state of ['failed', 'expired', 'skipped', 'pending', 'submitted']) {
      await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { 'external.state': state } });
      expect({ state, shown: await shown() }).toEqual({ state, shown: false });
    }
    // an internet check that completed with only part of its results (a partial export): the percentage would be incomplete
    await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { external: { state: 'completed', reason: 'partial_results' } } });
    expect({ partial: await shown() }).toEqual({ partial: false });
    // a result reused for the unchanged essay is complete: shown
    await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { external: { state: 'completed', reason: 'reused_unchanged_text' } } });
    expect({ reused: await shown() }).toEqual({ reused: true });
    await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $unset: { 'external.reason': 1 } });
    for (const state of ['completed', 'not_configured', 'not_permitted']) {
      await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { 'external.state': state } });
      expect({ state, shown: await shown() }).toEqual({ state, shown: true });
    }
  });
  test('an internet provider is selected but not set up (not_configured): the percentage is internal only, so the student and the guest see nothing', async () => {
    const s = await scene();
    process.env.SIMILARITY_PROVIDER = 'copyleaks';                 // no Copyleaks settings in this test: the internet part cannot run
    const view = await checked(s, s.mine);
    const guestView = await checked(s, s.guest);
    expect((await SimilarityReport.findOne({ submissionId: s.mine._id }).lean()).external.state).toBe('not_configured');
    expect(view.overallPercent).toBeGreaterThan(0);               // the teacher still sees it
    expect(guestView.overallPercent).toBeGreaterThan(0);
    expect((await asStudent(s, s.mine)).body).toEqual({ success: true, data: { shown: false } });
    expect((await asGuest(s.guest)).body).toEqual({ success: true, data: { shown: false } });
    // the internet part was not asked for (not_permitted) is unchanged: shown
    await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { 'external.state': 'not_permitted' } });
    expect((await asStudent(s, s.mine)).body.data.shown).toBe(true);
    // internal comparison only (provider none): not_configured is the normal state, shown as before
    await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { 'external.state': 'not_configured' } });
    process.env.SIMILARITY_PROVIDER = 'none';
    expect((await asStudent(s, s.mine)).body).toEqual({ success: true, data: { shown: true, percent: view.overallPercent } });
    expect((await asGuest(s.guest)).body.data).toEqual({ shown: true, percent: guestView.overallPercent });
  });
  test('the essay changed after the check (outdated): nothing until the teacher checks again', async () => {
    const s = await scene();
    await checked(s, s.mine);
    await SimilarityReport.updateOne({ submissionId: s.mine._id }, { $set: { 'text.sha256': 'b'.repeat(64) } });
    expect((await asStudent(s, s.mine)).body.data).toEqual({ shown: false });
  });
  test('the feature switched off: { shown: false }', async () => {
    const s = await scene();
    await checked(s, s.mine);
    process.env.SIMILARITY_ENABLED = 'false';
    expect((await asStudent(s, s.mine)).body).toEqual({ success: true, data: { shown: false } });
  });
  test("404 for another student's essay, a teacher, an unknown or bad id, and an audio submission; 401 without sign-in", async () => {
    const s = await scene();
    await checked(s, s.mine);
    expect((await asStudent(s, s.mine, s.sb)).status).toBe(404);
    expect((await asStudent(s, s.mine, s.teacher)).status).toBe(404);
    expect((await asStudent(s, { _id: '0123456789abcdef01234567' })).status).toBe(404);
    expect((await asStudent(s, { _id: 'nope' })).status).toBe(404);
    expect((await request(app).get(`/api/submissions/${s.mine._id}/similarity`)).status).toBe(401);
    await Submission.updateOne({ _id: s.mine._id }, { $set: { sourceKind: 'audio' } });
    expect((await asStudent(s, s.mine)).status).toBe(404);
  });
});

describe('the guest (own link, or a recovery-portal session through the same route)', () => {
  test('the live percentage with its own link; { shown: false } when hidden; another token is refused', async () => {
    const s = await scene();
    const view = await checked(s, s.guest);
    const res = await asGuest(s.guest);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toMatch(/no-store/u);
    expect(res.body).toEqual({ success: true, data: { shown: true, percent: view.overallPercent } });
    await request(app).post(`/api/similarity/submissions/${s.guest._id}/student-visibility`).set(auth(s.teacher.token))
      .send({ show: false, revision: view.revision, requestId: 'g1' });
    expect((await asGuest(s.guest)).body).toEqual({ success: true, data: { shown: false } });
    expect((await asGuest(s.guest, 'U'.repeat(43))).status).toBe(410);
    expect((await asGuest(s.mine)).status).toBe(410);   // the guest's token never opens another submission
  });
});

test('no response carries more than shown and percent', async () => {
  const s = await scene();
  await checked(s, s.mine);
  await checked(s, s.guest);
  for (const res of [await asStudent(s, s.mine), await asGuest(s.guest)]) {
    expect(Object.keys(res.body).sort()).toEqual(['data', 'success']);
    expect(Object.keys(res.body.data).sort()).toEqual(['percent', 'shown']);
    expect(Number.isInteger(res.body.data.percent)).toBe(true);
  }
});
