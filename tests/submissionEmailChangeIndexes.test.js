'use strict';
// SubmissionEmailChange: the audit of a teacher correcting a guest's email address (who, when, which submission, what was revoked, whether a
// new link went out). It never stores an email address, old or new. scripts/migrateSubmissionEmailChangeIndexes.js creates its indexes
// (production connects with autoIndex off): idempotent and additive.
process.env.NODE_ENV = 'test';
const mongoose = require('mongoose');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const SubmissionEmailChange = require('../src/models/SubmissionEmailChange');
const { ensureSubmissionEmailChangeIndexes, INDEX_NAMES, main } = require('../scripts/migrateSubmissionEmailChangeIndexes');

beforeAll(connectInMemoryMongo);
afterAll(disconnectInMemoryMongo);
beforeEach(clearDatabase);
const id = () => new mongoose.Types.ObjectId();
const NAMES = ['submission_email_change_submission_v1', 'submission_email_change_request_v1'];

test('the index names match the schema exactly', () => {
  expect(INDEX_NAMES).toEqual(NAMES);
  expect(SubmissionEmailChange.schema.indexes().map(([, o]) => o.name).sort()).toEqual([...NAMES].sort());
});

test('creates both indexes, twice without error, and leaves other indexes alone', async () => {
  await SubmissionEmailChange.collection.drop().catch(() => {});
  await SubmissionEmailChange.createCollection();
  await SubmissionEmailChange.collection.createIndex({ at: 1 }, { name: 'someone_elses_index' });
  const first = await ensureSubmissionEmailChangeIndexes();
  expect(await ensureSubmissionEmailChangeIndexes()).toEqual(first);
  const byName = Object.fromEntries(first.map(index => [index.name, index]));
  expect(byName.submission_email_change_submission_v1).toEqual({ name: 'submission_email_change_submission_v1', key: { submissionId: 1, at: -1 } });
  expect(byName.submission_email_change_request_v1).toEqual({ name: 'submission_email_change_request_v1', key: { teacherId: 1, requestId: 1 }, unique: true });
  expect(byName.someone_elses_index).toBeTruthy();
});

test('main refuses to run without MONGO_URI', async () => {
  const saved = process.env.MONGO_URI; delete process.env.MONGO_URI;
  try { await expect(main()).rejects.toThrow('MONGO_URI is required'); } finally { if (saved !== undefined) process.env.MONGO_URI = saved; }
});

test('the record has no place for an email address: unknown fields are dropped, and no field holds one', async () => {
  const doc = await SubmissionEmailChange.create({ submissionId: id(), assignmentId: id(), classId: id(), teacherId: id(), requestId: 'r-1', at: new Date(),
    sourceKind: 'essay', revoked: { submitLink: true, resultLink: false, recoveryLinks: 2 }, newLink: 'sent',
    email: 'someone@example.com', oldEmail: 'old@example.com', newEmail: 'new@example.com' });
  const stored = await SubmissionEmailChange.findById(doc._id).lean();
  expect(JSON.stringify(stored)).not.toMatch(/@/u);
  expect(Object.keys(SubmissionEmailChange.schema.paths).some(p => /mail/i.test(p))).toBe(false);
});

test('one record per teacher and request id', async () => {
  const base = { submissionId: id(), assignmentId: id(), classId: id(), teacherId: id(), requestId: 'same', at: new Date(), sourceKind: 'audio', newLink: 'skipped' };
  await SubmissionEmailChange.create(base);
  await expect(SubmissionEmailChange.create({ ...base, submissionId: id() })).rejects.toMatchObject({ code: 11000 });
});
