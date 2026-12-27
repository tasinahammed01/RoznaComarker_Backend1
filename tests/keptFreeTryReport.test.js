'use strict';
// scripts/keptFreeTryReport.js: the counts of kept free tries, and that nothing is written. Synthetic data only.
process.env.JWT_SECRET = 'kept-report-secret';
process.env.NODE_ENV = 'test';
process.env.UPLOAD_BASE_PATH = `uploads/kept-report-${process.pid}`;
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { connectInMemoryMongo, disconnectInMemoryMongo } = require('./helpers/testServer');
const { classWithEssay } = require('./helpers/similarityFixtures');
const File = require('../src/models/File');
const Submission = require('../src/models/Submission');
const TrialFullCheck = require('../src/models/TrialFullCheck');
const TrialSession = require('../src/models/TrialSession');
const { FULL_KEEP_VERSION } = require('../src/config/freeTrial');
const { buildReport } = require('../scripts/keptFreeTryReport');

const root = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH), folder = path.join(root, 'submissions');
beforeAll(async () => { fs.mkdirSync(folder, { recursive: true }); await connectInMemoryMongo(); });
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(root, { recursive: true, force: true }); });

/** Every document (loading the models may add empty collections). */
async function snapshot() {
  const out = [], { db } = mongoose.connection;
  for (const { name } of await db.listCollections().toArray()) for (const doc of await db.collection(name).find({}).toArray()) out.push(`${name} ${JSON.stringify(doc)}`);
  return out.sort();
}

test('counts the kept tries by what can still happen to them, and writes nothing', async () => {
  const demo = await classWithEssay({ label: 'demo' });
  let n = 0;
  const add = async ({ owner = new mongoose.Types.ObjectId(), picture = true, version = 'free-trial-keep-2027-01-v2', keep = true }) => {
    n += 1;
    const target = path.join(folder, `try-${n}.jpg`);
    if (picture) fs.writeFileSync(target, 'x');
    const file = await File.create({ originalName: 'essay.jpg', filename: `try-${n}.jpg`, path: target, url: `/files/submissions/try-${n}.jpg`,
      uploadedBy: owner, role: 'student', type: 'submissions', sizeBytes: 1 });
    const submission = await Submission.create({ assignment: demo.assignment._id, class: demo.klass._id, submissionMode: 'guest', freeTrial: true,
      guest: { displayName: 'Free trial' }, file: file._id, files: [file._id], status: 'submitted', submittedAt: new Date() });
    await TrialSession.collection.insertOne({ _id: `session-${n}`, state: 'used', submissionId: submission._id, ...(keep ? { keptBy: owner, keepConsentVersion: version } : {}) });
    return { owner, id: submission._id };
  };
  await add({ keep: false });
  await add({});
  await add({ version: FULL_KEEP_VERSION });
  await add({ picture: false });
  const checked = await add({});
  await TrialFullCheck.create({ _id: checked.owner, sourceId: checked.id, submissionId: new mongoose.Types.ObjectId(), starts: 1, startedAt: new Date(),
    consentVersion: 'v', consentAt: new Date() });
  await add({ owner: checked.owner });
  const before = await snapshot();
  expect(await buildReport()).toEqual({ kept: 5, pictureAvailable: 4, pictureMissing: 1, fullCheckStarted: 1, accountUsedItsCheckOnAnother: 1, startsByItself: 1, waitsForButton: 1 });
  expect(await snapshot()).toEqual(before);
});
