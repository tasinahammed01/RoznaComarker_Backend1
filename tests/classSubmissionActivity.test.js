'use strict';
// GET /api/classes/:classId/submission-activity: what the teacher's class page needs from all its submissions, in one read-only request
// (it used to send one request per assignment every minute). In-memory MongoDB and made-up data.
process.env.JWT_SECRET = 'class-activity-test-secret';
process.env.NODE_ENV = 'test';
jest.setTimeout(120000);

const crypto = require('crypto');
const mongoose = require('mongoose');
const request = require('supertest');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { signTestJwt } = require('./helpers/auth');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Membership = require('../src/models/membership.model');
const Assignment = require('../src/models/assignment.model');
const FlashcardSubmission = require('../src/models/FlashcardSubmission');

const SECRET = 'SECRETTEXT';
const id = () => new mongoose.Types.ObjectId();
const at = day => new Date(Date.UTC(2026, 0, day, 9));
const iso = day => at(day).toISOString();
const put = (name, ...docs) => mongoose.connection.db.collection(name).insertMany(docs.map(doc => ({ _id: id(), ...doc })));
const url = classId => `/api/classes/${classId}/submission-activity`;
const get = (path, user) => { const req = request(app).get(path); return user ? req.set({ Authorization: `Bearer ${user.token}` }) : req; };

let teacher, other, student, klass;
async function person(role) {
  const user = await User.create({ firebaseUid: crypto.randomUUID(), email: `${SECRET}-${crypto.randomUUID()}@example.com`, displayName: SECRET, role });
  return { _id: user._id, token: signTestJwt({ id: user._id, role, firebaseUid: user.firebaseUid }) };
}
const newClass = owner => Class.create({ name: SECRET, teacher: owner._id, joinCode: crypto.randomUUID().slice(0, 8) });
const assign = (resourceType, extra = {}) => Assignment.create({ title: SECRET, class: klass._id, teacher: teacher._id, resourceType, ...extra });
/** A stored submission, written as it is in the database (no model defaults): old records may miss any of these fields. */
const submitted = (assignment, studentId, fields = {}) => put('submissions', { assignment: assignment._id, class: klass._id, student: studentId,
  submissionMode: 'registered', submittedAt: at(5), createdAt: at(1), updatedAt: at(9), transcriptText: SECRET, ...fields });
const guest = (assignment, fields = {}) => submitted(assignment, null, { submissionMode: 'guest',
  guest: { displayName: SECRET, normalizedEmail: `${SECRET}@example.com` }, ...fields });
const flashcards = (assignment, userId, fields = {}) => put('flashcardsubmissions', { assignmentId: assignment._id, userId, flashcardSetId: id(),
  submittedAt: at(6), score: 80, ...fields });

beforeAll(async () => { await connectInMemoryMongo(); await FlashcardSubmission.init(); });
afterAll(disconnectInMemoryMongo);
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans();
  [teacher, other, student] = [await person('teacher'), await person('teacher'), await person('student')];
  klass = await newClass(teacher);
  await Membership.create({ class: klass._id, student: student._id });
});

describe('who may read it', () => {
  test('signed out 401, a student of the class 403', async () => {
    expect((await get(url(klass._id))).status).toBe(401);
    expect((await get(url(klass._id), student)).status).toBe(403);
  });
  test('another teacher, a deleted class and an unknown class get the same 404', async () => {
    const answers = [await get(url(klass._id), other), await get(url(id()), teacher)];
    await Class.updateOne({ _id: klass._id }, { $set: { isActive: false } });
    answers.push(await get(url(klass._id), teacher));
    for (const res of answers) expect([res.status, res.body]).toEqual([404, { success: false, message: 'Class not found' }]);
  });
  test('an invalid id is 400', async () => { expect((await get(url('not-an-id'), teacher)).status).toBe(400); });
  test('an archived class still answers, as the rest of its page does', async () => {
    await Class.updateOne({ _id: klass._id }, { $set: { status: 'archived' } });
    expect((await get(`/api/assignments/class/${klass._id}`, teacher)).status).toBe(200);
    expect((await get(url(klass._id), teacher)).status).toBe(200);
  });
  test('an unexpected failure is a plain 500', async () => {
    const spy = jest.spyOn(Assignment, 'find').mockImplementation(() => { throw new Error(SECRET); });
    const res = await get(url(klass._id), teacher);
    spy.mockRestore();
    expect([res.status, res.body]).toEqual([500, { success: false, message: 'Failed to fetch submission activity' }]);
  });
});

/** One assignment of the answer, in a fixed order. */
const find = (res, assignment) => {
  const row = res.body.data.find(item => item.assignmentId === String(assignment._id));
  return row && { ...row, students: [...row.students].sort((a, b) => a.studentId.localeCompare(b.studentId)) };
};
const only = (assignment, values = {}) => ({ assignmentId: String(assignment._id), guestSubmissions: 0, students: [], ...values });
const row = (studentId, lastActivityAt) => ({ studentId: String(studentId), lastActivityAt });

describe('what it counts', () => {
  test('a class without assignments, and an assignment without submissions', async () => {
    expect((await get(url(klass._id), teacher)).body).toEqual({ success: true, data: [] });
    const essay = await assign('essay');
    expect((await get(url(klass._id), teacher)).body.data).toEqual([only(essay)]);
  });

  test('guests are counted, students are listed once with their latest activity', async () => {
    const essay = await assign('essay');
    await guest(essay); await guest(essay); await guest(essay);
    await submitted(essay, student._id, { submittedAt: at(3) });
    const second = await person('student');
    await Membership.create({ class: klass._id, student: second._id });
    await submitted(essay, second._id, { submittedAt: at(8) });
    const res = await get(url(klass._id), teacher);
    expect(find(res, essay)).toEqual(only(essay, { guestSubmissions: 3,
      students: [row(student._id, iso(3)), row(second._id, iso(8))].sort((a, b) => a.studentId.localeCompare(b.studentId)) }));
  });

  test('two old records of one student for one assignment are one student, with the latest time', async () => {
    const essay = await assign('essay');
    // A database without the unique index (production does not build indexes by itself) can hold these.
    const submissions = mongoose.connection.db.collection('submissions');
    const unique = (await submissions.indexes()).find(index => index.name === 'student_1_assignment_1');
    if (unique) await submissions.dropIndex(unique.name);
    try {
      await put('submissions', ...[7, 18, 2].map(day => ({ assignment: essay._id, class: klass._id, student: student._id, submittedAt: at(day) })));
      expect(find(await get(url(klass._id), teacher), essay)).toEqual(only(essay, { students: [row(student._id, iso(18))] }));
    } finally {
      await submissions.deleteMany({ assignment: essay._id });
      if (unique) await submissions.createIndex(unique.key, { name: unique.name, unique: true, partialFilterExpression: unique.partialFilterExpression });
    }
  });

  test('the time is the submission time, then the update time, then the creation time, then none', async () => {
    const cases = [[{}, iso(5)], [{ submittedAt: null }, iso(9)], [{ submittedAt: null, updatedAt: null }, iso(1)],
      [{ submittedAt: null, updatedAt: null, createdAt: null }, null]];
    for (const [fields, expected] of cases) {
      const essay = await assign('essay');
      await submitted(essay, student._id, fields);
      expect(find(await get(url(klass._id), teacher), essay).students).toEqual([row(student._id, expected)]);
    }
  });

  test('essay, speaking and flashcard work is read; worksheets are left out, as before', async () => {
    const [essay, speaking, cards, sheet] = [await assign('essay'), await assign('speaking'), await assign('flashcard'), await assign('worksheet')];
    await submitted(essay, student._id); await submitted(speaking, student._id, { sourceKind: 'audio' }); await flashcards(cards, student._id);
    await submitted(sheet, student._id); await put('worksheetsubmissions', { assignmentId: sheet._id, studentId: student._id, submittedAt: at(7) });
    const res = await get(url(klass._id), teacher);
    expect(res.body.data).toHaveLength(3);
    expect(find(res, essay).students).toEqual([row(student._id, iso(5))]);
    expect(find(res, speaking).students).toEqual([row(student._id, iso(5))]);
    expect(find(res, cards)).toEqual(only(cards, { students: [row(student._id, iso(6))] }));
    expect(find(res, sheet)).toBeUndefined();
  });

  test('an old assignment without a type is an essay', async () => {
    const old = { _id: id() };
    await put('assignments', { ...old, title: SECRET, class: klass._id, teacher: teacher._id, isActive: true });
    await submitted(old, student._id);
    expect(find(await get(url(klass._id), teacher), old).students).toHaveLength(1);
  });

  test('each type is read only from its own collection', async () => {
    const [essay, cards] = [await assign('essay'), await assign('flashcard')];
    await flashcards(essay, student._id); await submitted(cards, student._id); await guest(cards);
    const res = await get(url(klass._id), teacher);
    expect([find(res, essay), find(res, cards)]).toEqual([only(essay), only(cards)]);
  });

  test('left out: students who left, strangers, removed assignments, other classes, and other teachers', async () => {
    const left = await person('student');
    await Membership.create({ class: klass._id, student: left._id, status: 'left' });
    const [essay, cards] = [await assign('essay'), await assign('flashcard')];
    await submitted(essay, left._id); await submitted(essay, id()); await flashcards(cards, left._id);
    await submitted(essay, student._id, { class: id() });                    // a record of another class
    await guest(essay, { class: id() });
    const removed = await assign('essay', { isActive: false });
    await submitted(removed, student._id);
    const otherClass = await newClass(teacher);
    const elsewhere = await Assignment.create({ title: 'x', class: otherClass._id, teacher: teacher._id, resourceType: 'essay' });
    await put('submissions', { assignment: elsewhere._id, class: otherClass._id, student: student._id, submittedAt: at(2) });
    const notMine = await assign('essay', { teacher: other._id });
    await submitted(notMine, student._id);
    const res = await get(url(klass._id), teacher);
    expect(res.body.data).toHaveLength(2);
    expect([find(res, essay), find(res, cards)]).toEqual([only(essay), only(cards)]);
  });
});

// The page's own calculation before this change, on the answers of the per-assignment requests it used to send.
const oldStudentId = item => {
  const value = item.student ?? item.userId ?? item.studentId;
  return !value ? '' : typeof value === 'string' ? value : String(value._id || value.id || '');
};
const oldTime = item => { const raw = item.submittedAt || item.updatedAt || item.createdAt; const t = raw ? new Date(raw).getTime() : 0; return Number.isFinite(t) ? t : 0; };
async function oldPage(assignments, roster) {
  const guests = {}, students = {};
  for (const assignment of assignments.filter(item => item.resourceType !== 'worksheet')) {
    const path = assignment.resourceType === 'flashcard' ? `/api/assignments/${assignment._id}/submissions` : `/api/submissions/assignment/${assignment._id}`;
    const records = (await get(`${path}?view=activity`, teacher)).body.data;
    guests[assignment._id] = new Set(records.filter(item => item.submissionMode === 'guest' && item._id).map(item => item._id)).size;
    for (const item of records) {
      const studentId = oldStudentId(item);
      if (!studentId || !roster.has(studentId)) continue;
      students[studentId] = students[studentId] || { assignments: [], last: 0 };
      if (!students[studentId].assignments.includes(assignment._id)) students[studentId].assignments.push(assignment._id);
      students[studentId].last = Math.max(students[studentId].last, oldTime(item));
    }
  }
  return { guests, students };
}
/** The same numbers from the new answer. */
function newPage(assignments, activity, roster) {
  const byId = new Map(activity.map(item => [item.assignmentId, item]));
  const guests = {}, students = {};
  for (const assignment of assignments.filter(item => item.resourceType !== 'worksheet')) {
    const item = byId.get(assignment._id);
    guests[assignment._id] = item.guestSubmissions;
    for (const entry of item.students.filter(value => roster.has(value.studentId))) {
      students[entry.studentId] = students[entry.studentId] || { assignments: [], last: 0 };
      students[entry.studentId].assignments.push(assignment._id);
      students[entry.studentId].last = Math.max(students[entry.studentId].last, entry.lastActivityAt ? new Date(entry.lastActivityAt).getTime() : 0);
    }
  }
  return { guests, students };
}

test('the page shows exactly the same numbers as with one request per assignment', async () => {
  const members = [student, await person('student'), await person('student')];
  for (const member of members.slice(1)) await Membership.create({ class: klass._id, student: member._id });
  const left = await person('student');
  await Membership.create({ class: klass._id, student: left._id, status: 'left' });
  const set = id();
  await put('flashcardsets', { _id: set, title: SECRET });
  const [essayA, essayB, speaking, cards] = [await assign('essay'), await assign('essay'), await assign('speaking'), await assign('flashcard', { resourceId: String(set) })];
  // Its flashcard set is gone: the page does not list it, so its late activity must not count.
  const hidden = await assign('flashcard', { resourceId: String(id()) });
  await flashcards(hidden, members[0]._id, { submittedAt: at(28) });
  await submitted(essayA, members[0]._id, { submittedAt: at(3) });
  await submitted(essayA, members[1]._id, { submittedAt: null });
  await submitted(essayA, left._id, { submittedAt: at(27) });
  await guest(essayA); await guest(essayA, { submittedAt: at(26) });
  await put('submissions', { assignment: essayA._id, class: klass._id, submissionMode: 'guest' });   // no student field at all
  await submitted(essayB, members[0]._id, { submittedAt: at(12) });
  await submitted(essayB, members[2]._id, { submittedAt: null, updatedAt: null, createdAt: null });
  await submitted(speaking, members[1]._id, { sourceKind: 'audio', submittedAt: at(20) });
  await guest(speaking, { sourceKind: 'audio' });
  await flashcards(cards, members[0]._id, { submittedAt: at(15) }); await flashcards(cards, left._id);
  const activity = (await get(url(klass._id), teacher)).body.data;         // before the list request removes the hidden assignment
  expect(activity.map(item => item.assignmentId)).toContain(String(hidden._id));
  const listed = (await get(`/api/assignments/class/${klass._id}`, teacher)).body.data;
  expect(listed.map(item => item._id)).not.toContain(String(hidden._id));
  const roster = new Set((await get(`/api/classes/${klass._id}/students`, teacher)).body.data.map(item => item.id));
  const before = await oldPage(listed, roster);
  expect(newPage(listed, activity, roster)).toEqual(before);
  expect(before.guests[essayA._id]).toBe(3);
  expect(before.students[members[0]._id]).toEqual({ assignments: expect.any(Array), last: at(15).getTime() });
  expect(before.students[members[0]._id].assignments).toHaveLength(3);
  expect(before.students[members[2]._id].last).toBe(0);
  expect(before.students[left._id]).toBeUndefined();
});

describe('privacy and cost', () => {
  test('only ids, counts and times are returned, and nothing is cached', async () => {
    const essay = await assign('essay');
    await submitted(essay, student._id); await guest(essay);
    const res = await get(url(klass._id), teacher);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(Object.keys(res.body.data[0]).sort()).toEqual(['assignmentId', 'guestSubmissions', 'students']);
    expect(Object.keys(res.body.data[0].students[0]).sort()).toEqual(['lastActivityAt', 'studentId']);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  test('nothing is written, not even for an assignment whose flashcard set is gone', async () => {
    const hidden = await assign('flashcard', { resourceId: String(id()) });
    await flashcards(hidden, student._id);
    const all = async () => JSON.stringify(await Promise.all(['assignments', 'classes', 'memberships', 'submissions', 'flashcardsubmissions', 'users']
      .map(name => mongoose.connection.db.collection(name).find().sort({ _id: 1 }).toArray())));
    const before = await all();
    expect((await get(url(klass._id), teacher)).status).toBe(200);
    expect(await all()).toBe(before);
  });

  test('the number of database calls is the same for 1 and for 40 assignments of each type', async () => {
    const calls = [];
    async function count() {
      calls.length = 0;
      mongoose.set('debug', (collection, method) => { if (collection !== 'users') calls.push(`${collection}.${method}`); });
      try { expect((await get(url(klass._id), teacher)).status).toBe(200); } finally { mongoose.set('debug', false); }
      return [...calls].sort();
    }
    for (const type of ['essay', 'flashcard']) await assign(type);
    const small = await count();
    for (let i = 1; i < 40; i += 1) for (const type of ['essay', 'flashcard']) {
      const assignment = await assign(type);
      if (type === 'essay') await submitted(assignment, student._id); else await flashcards(assignment, student._id);
    }
    const large = await count();
    expect(large).toEqual(small);
    expect(large.length).toBeLessThanOrEqual(5);
    expect((await get(url(klass._id), teacher)).body.data).toHaveLength(80);
  });

  test('flashcard results are read through the assignment index', async () => {
    const cards = await assign('flashcard');
    await flashcards(cards, student._id);
    const aggregate = jest.spyOn(FlashcardSubmission, 'aggregate');
    await get(url(klass._id), teacher);
    const pipeline = aggregate.mock.calls[0][0];
    aggregate.mockRestore();
    const plan = JSON.stringify(await FlashcardSubmission.collection.aggregate(pipeline).explain('queryPlanner'));
    expect(plan).toContain('IXSCAN');
    expect(plan).not.toContain('COLLSCAN');
  });
});
