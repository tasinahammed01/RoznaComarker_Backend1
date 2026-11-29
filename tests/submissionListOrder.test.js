'use strict';
// The teacher's submission list for one assignment (GET /api/submissions/assignment/:id, every view): newest first, and submissions handed
// in at the same moment in a fixed order (newest id first), so the essay and speaking pages step through them the same way every time.
process.env.JWT_SECRET = 'submission-list-order-secret';
process.env.NODE_ENV = 'test';
const request = require('supertest');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const Submission = require('../src/models/Submission');
const { words, classWithEssay, student, essay } = require('./helpers/similarityFixtures');

jest.setTimeout(120000);
let app;
beforeAll(async () => { await connectInMemoryMongo(); app = require('../src/app'); });
afterAll(disconnectInMemoryMongo);
beforeEach(clearDatabase);

test('the query itself breaks ties by id (MongoDB leaves the order of equal keys undefined, so the result above alone proves nothing)', async () => {
  const a = await classWithEssay({ label: 'spec' });
  const s = await student(a.klass, 'spec-1');
  await essay({ ...a, studentUser: s.user, text: words('sp', 12) });
  const mongoose = require('mongoose');
  const sorts = [];
  const original = mongoose.Query.prototype.sort;
  mongoose.Query.prototype.sort = function (spec) { if (this.model?.modelName === 'Submission') sorts.push(JSON.stringify(spec)); return original.call(this, spec); };
  try {
    for (const view of ['cards', 'activity', null]) {
      await request(app).get(`/api/submissions/assignment/${a.assignment._id}${view ? `?view=${view}` : ''}`).set('Authorization', `Bearer ${a.teacher.token}`);
    }
  } finally { mongoose.Query.prototype.sort = original; }
  expect(sorts.length).toBeGreaterThanOrEqual(3);
  expect([...new Set(sorts)]).toEqual([JSON.stringify({ submittedAt: -1, _id: -1 })]);
});

test('newest first; equal times in a fixed order (newest id first), the same in the cards, activity and full views', async () => {
  const a = await classWithEssay({ label: 'order' });
  const same = new Date('2026-11-20T10:00:00Z');
  const made = [];
  for (let i = 0; i < 4; i++) {
    const s = await student(a.klass, `order-${i}`);
    made.push(await essay({ ...a, studentUser: s.user, text: words(`o${i}`, 12) }));
  }
  // three handed in at the same moment (inserted oldest id first), one later
  await Submission.updateMany({ _id: { $in: made.slice(0, 3).map(s => s._id) } }, { $set: { submittedAt: same } });
  await Submission.updateOne({ _id: made[3]._id }, { $set: { submittedAt: new Date('2026-11-21T10:00:00Z') } });
  const expected = [made[3], made[2], made[1], made[0]].map(s => String(s._id));
  for (const view of ['cards', 'activity', null]) {
    const res = await request(app).get(`/api/submissions/assignment/${a.assignment._id}${view ? `?view=${view}` : ''}`).set('Authorization', `Bearer ${a.teacher.token}`);
    expect(res.status).toBe(200);
    expect({ view, order: res.body.data.map(s => String(s._id)) }).toEqual({ view, order: expected });
  }
});
