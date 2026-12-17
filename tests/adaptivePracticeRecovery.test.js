'use strict';
// Adaptive practice after a failure, through the real routes and the real gateway; only fetch to the AI provider is replaced.
// Made-up text only. What the student and the teacher are told, what is stored, and that Try Again recovers.
process.env.JWT_SECRET = 'adaptive-recovery-test-secret';
process.env.AI_USER_RATE_LIMIT_MAX = '1000';
process.env.SENSITIVE_RATE_LIMIT_MAX = '1000';
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Submission = require('../src/models/Submission');
const Feedback = require('../src/models/SubmissionFeedback');
const Session = require('../src/models/AdaptivePracticeSession');
const service = require('../src/services/adaptivePractice.service');
const generationAI = require('../src/services/adaptivePracticeGenerationAI.service');
const accessContext = require('../src/services/submissionAccessContext.service');
const logger = require('../src/utils/logger');
const { signJwt } = require('../src/utils/jwt');

const RETRY = "We couldn't create your practice just now. Please wait a minute and try again.";
const REFUSED = "Practice couldn't be created right now. This is not caused by your writing. Please try again later.";
const STALE = 'Your teacher needs to update this assessment before practice can be created.';
const ENV = { OPENROUTER_API_KEY: 'stub-key', OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1', ASSESSMENT_AI_MODEL: '', ASSESSMENT_AI_PRIMARY_RETRIES: '0' };
const savedEnv = {}, realFetch = global.fetch;
let app, n = 0;

function question(type, over = {}) {
  return { questionType: type, task: type === 'fill_blank' ? 'The team ___ ready.' : 'Choose or write the better sentence.', tip: 'Check the verb.',
    checklist: ['It is clear.', 'It is correct.'], modelAnswer: 'The team is ready.', explanation: '',
    options: type === 'mcq' ? [{ id: 'A', text: 'are' }, { id: 'B', text: 'is' }] : [], correctOptionId: type === 'mcq' ? 'B' : '',
    acceptedAnswers: type === 'fill_blank' ? ['is'] : [], caseSensitive: false, ...over };
}
const GOOD = [question('mcq'), question('fill_blank'), question('open_response')];
/** The provider's answers in order; the last one repeats. A list of questions is a 200 reply, a number is an HTTP error. */
function provider(...answers) {
  global.fetch = jest.fn(async (url, options) => {
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    const body = JSON.parse(options.body);
    if (typeof answer === 'number') return new Response(JSON.stringify({ error: { code: answer, message: 'stub' } }), { status: answer });
    const targets = JSON.parse(body.messages[1].content.match(/Targets: (\[.*?\])\nEvidence/s)[1]);
    const content = JSON.stringify({ activities: targets.map((t) => ({ targetId: t.targetId, skillId: t.skillId, category: t.category,
      title: 'Practice', description: 'One focused step.', evidenceId: 'e1', difficulty: 'developing', questions: answer })) });
    return new Response(JSON.stringify({ model: body.model, choices: [{ finish_reason: 'stop', message: { content } }], usage: {} }), { status: 200 });
  });
  return global.fetch;
}

async function seed({ guest = false } = {}) {
  n += 1;
  const person = (role) => User.create({ firebaseUid: `${role}-${n}`, email: `${role}-${n}@example.com`, role });
  const teacher = await person('teacher'), student = await person('student');
  const cls = await Class.create({ name: 'Class', teacher: teacher._id, joinCode: `REC${n}` });
  const assignment = await Assignment.create({ title: 'Essay', instructions: 'Write.', class: cls._id, teacher: teacher._id, qrToken: `q-${n}`,
    deadline: new Date(Date.now() + 1e6) });
  const submission = await Submission.create({ ...(guest ? { submissionMode: 'guest' } : { student: student._id }), assignment: assignment._id, class: cls._id,
    status: 'submitted', submittedAt: new Date(), transcriptText: 'This are a made up sentence. It have another made up sentence.',
    correctionStatus: 'completed', semanticStatus: 'completed', evaluationStatus: 'completed', correctionSourceHash: `h${n}`, evaluationSourceHash: `h${n}` });
  await Feedback.create({ submissionId: submission._id, classId: cls._id, ...(guest ? { submissionMode: 'guest' } : { studentId: student._id }), teacherId: teacher._id,
    assessmentVersion: 'v1', evaluationVersion: 'e1', evaluationPolicyHash: 'p1', evaluationRubricSourceHash: 'r1', evaluationSourceHash: `h${n}`,
    rubricScores: { CONTENT: { score: 15, maxScore: 20 }, ORGANIZATION: { score: 15, maxScore: 20 }, VOCABULARY: { score: 15, maxScore: 20 },
      GRAMMAR: { score: 14, maxScore: 25 }, MECHANICS: { score: 8, maxScore: 10 } } });
  const auth = (user) => ({ Authorization: `Bearer ${signJwt(user)}` });
  const url = `/api/adaptive-practice/submissions/${submission._id}`;
  return { teacher, student, assignment, submission,
    reload: () => request(app).get(url).set(auth(student)),
    press: (retry = false) => request(app).post(`${url}/generate`).set(auth(student)).send({ retry }),
    panel: () => request(app).get(`/api/adaptive-practice/teacher/submissions/${submission._id}/progress`).set(auth(teacher)),
    sessions: () => Session.find({ submissionId: submission._id }).sort({ _id: 1 }).lean(),
    work: async () => JSON.stringify([await Submission.findById(submission._id).lean(), await Feedback.findOne({ submissionId: submission._id }).lean(),
      await Assignment.findById(assignment._id).lean(), await User.findById(student._id).lean(), await User.findById(teacher._id).lean()]) };
}
/** The session as a server that stopped mid-generation leaves it. */
async function leaveGenerating(data, ageMs) {
  await Session.collection.updateOne({ submissionId: data.submission._id },
    { $set: { status: 'generating', updatedAt: new Date(Date.now() - ageMs) }, $unset: { 'generation.errorCode': '', 'generation.errorMessage': '' } });
}
const reassess = (data) => Feedback.updateOne({ submissionId: data.submission._id }, { $set: { evaluationPolicyHash: 'p2' } });
const markStale = (data) => Submission.updateOne({ _id: data.submission._id }, { $set: { evaluationStatus: 'stale' } });

beforeAll(async () => {
  for (const [key, value] of Object.entries(ENV)) { savedEnv[key] = process.env[key]; process.env[key] = value; }
  await connectInMemoryMongo();
  app = express(); app.use(express.json()); app.use('/api/adaptive-practice', require('../src/routes/adaptivePractice.routes'));
});
afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await disconnectInMemoryMongo();
});
beforeEach(async () => {
  jest.restoreAllMocks(); await clearDatabase(); await seedTestPlans();
  for (const level of ['info', 'warn', 'error', 'metric']) jest.spyOn(logger, level).mockImplementation(() => {});
});
afterEach(() => { global.fetch = realFetch; });

describe('the AI answers with practice the server refuses', () => {
  it.each([
    ['INVALID_FILL_BLANK', 'a fill-in-the-blank question without an accepted answer', [GOOD[0], question('fill_blank', { acceptedAnswers: [] }), GOOD[2]]],
    ['INVALID_FILL_BLANK', 'a fill-in-the-blank question with choices', [GOOD[0], question('fill_blank', { options: [{ id: 'A', text: 'is' }] }), GOOD[2]]],
    ['INVALID_QUESTION_COUNT', 'fewer questions than asked for', [GOOD[0], GOOD[1]]]
  ])('%s (%s): the retry message, a failed session that is not stuck, nothing else changed, and Try Again works', async (code, _name, bad) => {
    const d = await seed(); const before = await d.work(); const fetchMock = provider(bad, GOOD);
    const pressed = await d.press();
    expect(pressed.status).toBe(502);
    expect(pressed.body).toEqual({ success: false, code: 'AI_GENERATION_FAILED', message: RETRY });
    expect(fetchMock).toHaveBeenCalledTimes(1);   // no automatic retry
    const [failed, ...others] = await d.sessions();
    expect(others).toEqual([]);
    expect(failed).toMatchObject({ status: 'failed', activities: [], generation: { errorMessage: RETRY } });
    expect(failed.generation.metrics.attempts).toEqual([expect.objectContaining({ code: 'AI_OUTPUT_VALIDATION_FAILED', validationCode: code })]);
    const reloaded = await d.reload();
    expect(reloaded.body.data.state).toBe('failed');
    expect(reloaded.body.data.session.generation.errorMessage).toBe(RETRY);
    expect(JSON.stringify([pressed.body, reloaded.body])).not.toContain(code);
    expect(await d.work()).toBe(before);
    const again = await d.press(true);
    expect(again.body.data.state).toBe('ready');
    expect(again.body.data.session.activities[0].questions).toHaveLength(3);
    const after = await d.sessions();
    expect(after).toHaveLength(1);
    expect(String(after[0]._id)).toBe(String(failed._id));
    expect(await d.work()).toBe(before);
  });
});

describe('what the student is told', () => {
  it.each([['rate limit', 429], ['outage', 503], ['account', 402]])('a temporary failure (%s) says the same when pressed and after a reload', async (_name, status) => {
    const d = await seed(); provider(status, GOOD);
    expect((await d.press()).body.message).toBe(RETRY);
    expect((await d.reload()).body.data.session.generation.errorMessage).toBe(RETRY);
    expect((await d.press(true)).body.data.state).toBe('ready');
  });
  it('a refused request says the same when pressed and after a reload', async () => {
    const d = await seed(); provider(400);
    expect((await d.press()).body).toEqual({ success: false, code: 'AI_REQUEST_REJECTED', message: REFUSED });
    expect((await d.reload()).body.data.session.generation.errorMessage).toBe(REFUSED);
  });
  it('a stale assessment says the teacher must act, on load and on a press, and no AI call is made', async () => {
    const d = await seed(); const fetchMock = provider(GOOD); await markStale(d);
    for (const answer of [await d.reload(), await d.press(), await d.press(true)]) {
      expect(answer.status).toBe(400);
      expect(answer.body).toEqual({ success: false, code: 'STALE_EVALUATION', message: STALE });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await d.sessions()).toEqual([]);
  });
  it('a session that failed before this release shows the new sentence, without a change to the stored record', async () => {
    const d = await seed(); provider(503); await d.press();
    await Session.collection.updateOne({ submissionId: d.submission._id }, { $set: { 'generation.errorMessage': 'An older sentence.', 'generation.errorCode': 'AI_CHAIN_EXHAUSTED' } });
    const stored = JSON.stringify(await d.sessions());
    expect((await d.reload()).body.data.session.generation.errorMessage).toBe(RETRY);
    expect((await d.press()).body.data.session.generation.errorMessage).toBe(RETRY);
    expect(JSON.stringify(await d.sessions())).toBe(stored);
  });
  it('an unexpected server error never shows its own text', async () => {
    const d = await seed(); jest.spyOn(service, 'getCurrentSession').mockRejectedValue(new Error('raw database text'));
    expect((await d.reload()).body.message).toBe('Adaptive practice is temporarily unavailable.');
  });
});

describe('a generation left unfinished by a server stop', () => {
  it('older than 2 minutes: retryable on load, the record untouched, and Try Again creates practice in the same session', async () => {
    const d = await seed(); provider(503, GOOD); await d.press(); await leaveGenerating(d, 2 * 60 * 1000 + 5000);
    const stored = JSON.stringify(await d.sessions()), before = await d.work();
    const loaded = await d.reload();
    expect(loaded.status).toBe(200);
    expect(loaded.body.data).toMatchObject({ state: 'failed', eligibilityReason: 'RETRYABLE_FAILURE' });
    expect(loaded.body.data.session.generation.errorMessage).toBe(RETRY);
    const panel = await d.panel();
    expect(panel.body.data).toMatchObject({ state: 'failed', notice: 'failed' });
    expect(JSON.stringify(await d.sessions())).toBe(stored);
    expect(await d.work()).toBe(before);
    expect((await d.press(true)).body.data.state).toBe('ready');
    const after = await d.sessions();
    expect(after).toHaveLength(1);
    expect(String(after[0]._id)).toBe(JSON.parse(stored)[0]._id);
  });
  it('practice created long ago is still practice, for the student and the teacher', async () => {
    const d = await seed(); provider(GOOD); await d.press();
    await Session.collection.updateOne({ submissionId: d.submission._id }, { $set: { updatedAt: new Date(Date.now() - 24 * 60 * 60 * 1000) } });
    expect((await d.reload()).body.data.state).toBe('ready');
    expect((await d.panel()).body.data).toMatchObject({ state: 'in-progress', notice: null });
  });
  it('younger than 2 minutes: still generating, and a press does not start a second one', async () => {
    const d = await seed(); provider(503); await d.press(); await leaveGenerating(d, 2 * 60 * 1000 - 10000); const fetchMock = provider(GOOD);
    expect((await d.reload()).body.data.state).toBe('generating');
    expect((await d.press(true)).status).toBe(202);
    expect((await d.panel()).body.data).toMatchObject({ state: 'generating', notice: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(['fails', 'succeeds'])('a slow first generation that %s late does not replace the practice created by Try Again', async (how) => {
    const d = await seed(); provider(GOOD);
    const real = generationAI.generate; let finish; const started = new Promise((resolve) => { finish = { started: resolve }; });
    jest.spyOn(generationAI, 'generate').mockImplementationOnce(async (messages, options) => {
      const gate = new Promise((resolve) => { finish.release = resolve; }); finish.started(); await gate;
      if (how === 'fails') throw Object.assign(new Error('late'), { code: 'AI_CHAIN_EXHAUSTED' });
      return real(messages, options);
    });
    const slow = service.generateSession(d.submission._id, d.student._id); await started;
    await Session.collection.updateOne({ submissionId: d.submission._id }, { $set: { updatedAt: new Date(Date.now() - 3 * 60 * 1000) } });
    expect((await d.press(true)).body.data.state).toBe('ready');
    const practice = JSON.stringify((await d.sessions())[0].activities);
    finish.release();
    expect((await slow).state).toBe('ready');   // the slow request gets the practice that exists
    const [stored, ...others] = await d.sessions();
    expect(others).toEqual([]);
    expect(stored.status).toBe('ready');
    expect(JSON.stringify(stored.activities)).toBe(practice);
  });
});

describe('what the teacher panel is told: one true notice', () => {
  const failedPractice = async (options) => { const d = await seed(options); provider(503); await d.press(); return d; };
  it('failed', async () => {
    const d = await failedPractice(); const answer = await d.panel();
    expect(answer.body.data).toMatchObject({ state: 'failed', sourceStatus: 'current', notice: 'failed' });
    expect(JSON.stringify(answer.body)).not.toMatch(/AI_|provider|openrouter|gemini|errorCode|Fingerprint/i);
  });
  it('failed, then re-assessed; the student can create new practice and the failed session is kept', async () => {
    const d = await failedPractice(); await reassess(d);
    expect((await d.panel()).body.data).toMatchObject({ state: 'failed', sourceStatus: 'outdated', notice: 'failed-reassessed' });
    provider(GOOD);
    expect((await d.press()).body.data.state).toBe('ready');
    expect((await d.sessions()).map((session) => session.status)).toEqual(['failed', 'ready']);
    expect((await d.panel()).body.data).toMatchObject({ state: 'in-progress', sourceStatus: 'current', notice: null });
  });
  it('stale assessment, after a failure and before any practice', async () => {
    const d = await failedPractice(); await markStale(d);
    expect((await d.panel()).body.data).toMatchObject({ state: 'failed', notice: 'assessment-stale' });
    const fresh = await seed(); await markStale(fresh);
    expect((await fresh.panel()).body.data).toMatchObject({ state: 'not-started', notice: 'assessment-stale' });
  });
  it('a failure while the assessment is running again does not claim that it has changed', async () => {
    const d = await failedPractice(); await Submission.updateOne({ _id: d.submission._id }, { $set: { evaluationStatus: 'processing' } });
    expect((await d.panel()).body.data.notice).toBe('failed');
  });
  it('practice from an earlier assessment keeps its notice; current practice and no practice have none', async () => {
    const d = await seed(); provider(GOOD);
    expect((await d.panel()).body.data).toMatchObject({ state: 'not-started', notice: null });
    await d.press();
    expect((await d.panel()).body.data).toMatchObject({ state: 'in-progress', notice: null });
    await reassess(d);
    expect((await d.panel()).body.data).toMatchObject({ state: 'in-progress', sourceStatus: 'outdated', notice: 'earlier-version' });
  });
  it("a guest's failed practice is compared with the guest's own assessment", async () => {
    const d = await seed({ guest: true }); provider(503);
    const guest = accessContext.guestContext(d.submission);
    await expect(service.generateSession(d.submission._id, guest)).rejects.toMatchObject({ status: 502, message: RETRY });
    expect((await d.panel()).body.data).toMatchObject({ state: 'failed', sourceStatus: 'current', notice: 'failed' });
    await reassess(d);
    expect((await d.panel()).body.data.notice).toBe('failed-reassessed');
  });
});
