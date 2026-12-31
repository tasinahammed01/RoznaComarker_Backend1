'use strict';
// The storage a teacher sees and the storage that stops an upload are one number (services/ownedStorage.service.js): the real files, including
// the work students hand in to the teacher's classes. The older counter (user.usage.storageMB) decides nothing. Nothing here deletes a file.
process.env.JWT_SECRET = 'teacher-storage-limit-test-secret';
process.env.NODE_ENV = 'test';
process.env.PAYMENT_PROVIDER = 'paypal';   // the account endpoint names the provider; nothing here calls it
process.env.UPLOAD_BASE_PATH = 'uploads/storage-limit-test-' + process.pid;
jest.setTimeout(60000);
jest.mock('../src/services/assessmentRecovery.service', () => ({ scheduleSubmissionAnalysis: jest.fn() }));
jest.mock('../src/services/imagePreflight.service', () => ({ evaluateImage: jest.fn(async () => ({ ready: true, checks: [] })) }));

const request = require('supertest');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { signTestJwt } = require('./helpers/auth');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Membership = require('../src/models/membership.model');
const Submission = require('../src/models/Submission');
const SubmissionRevision = require('../src/models/SubmissionRevision');
const Upload = require('../src/models/Upload');
const File = require('../src/models/File');
const storage = require('../src/services/ownedStorage.service');

const MB = 1024 * 1024, LIMIT = 500 * MB;   // the Free plan of seedTestPlans
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6FYQAAAAASUVORK5CYII=', 'base64');
const root = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
const stored = folder => (fs.existsSync(path.join(root, folder)) ? fs.readdirSync(path.join(root, folder)) : []);

let teacher, student, classmate, classDoc, assignment;
const person = (role, email) => User.create({ firebaseUid: crypto.randomUUID(), email, role });
const auth = user => ({ Authorization: `Bearer ${signTestJwt({ id: user._id, role: user.role, firebaseUid: user.firebaseUid })}` });
const fileOf = (user, sizeBytes) => File.create({ originalName: 'a.png', filename: `${crypto.randomUUID()}.png`, path: `none/${crypto.randomUUID()}.png`,
  url: '/a.png', uploadedBy: user._id, role: user.role, type: 'submissions', sizeBytes });
/** A classmate's submission that takes `bytes`. A student has one submission per assignment, so each gets its own classmate. */
async function classWork(bytes, from) {
  const by = from || await person('student', `${crypto.randomUUID()}@example.test`);
  const file = await fileOf(by, bytes);
  return Submission.create({ student: by._id, assignment: assignment._id, class: classDoc._id, file: file._id, files: [file._id], status: 'submitted',
    submittedAt: new Date(), isLate: false });
}
const attach = (req, field = 'file') => req.attach(field, png, { filename: 'p.png', contentType: 'image/png' });
const handIn = () => attach(request(app).post(`/api/submissions/${assignment._id}`).set(auth(student)), 'files');
const byQr = () => attach(request(app).post('/api/submissions/qr/storage-qr').set(auth(student)), 'files');
const teacherFile = () => attach(request(app).post('/api/files/assignment').set(auth(teacher)));
const shown = async user => (await request(app).get('/api/subscription/me').set(auth(user))).body.data.storage;

beforeAll(async () => { await connectInMemoryMongo(); await Submission.init(); });
afterAll(async () => { await disconnectInMemoryMongo(); fs.rmSync(root, { recursive: true, force: true }); });   // this test's folder only
beforeEach(async () => {
  await clearDatabase(); await seedTestPlans();
  for (const folder of ['submissions', 'assignments']) fs.rmSync(path.join(root, folder), { recursive: true, force: true });
  for (const folder of ['submissions', 'assignments']) fs.mkdirSync(path.join(root, folder), { recursive: true });
  teacher = await person('teacher', 't@example.test');
  student = await person('student', 's@example.test');
  classmate = await person('student', 'c@example.test');
  classDoc = await Class.create({ name: 'Writing', teacher: teacher._id, joinCode: 'STORAGE' });
  for (const user of [student, classmate]) await Membership.create({ student: user._id, class: classDoc._id, status: 'active' });
  assignment = await Assignment.create({ title: 'Essay', class: classDoc._id, teacher: teacher._id, instructions: 'x', qrToken: 'storage-qr', allowResubmission: true,
    requireAdaptiveBeforeResubmission: false, deadline: new Date(Date.now() + 86400000) });
});

describe('the number shown is the number enforced', () => {
  test('a teacher whose classes fill the storage is shown as full and cannot upload, whatever the old counter says', async () => {
    await classWork(LIMIT);
    expect((await shown(teacher)).percent).toBe(100);
    const res = await teacherFile();
    expect([res.status, res.body.message]).toEqual([403, 'Limit exceeded: storage']);
  });

  test('an old counter above the limit does not stop a teacher who has room', async () => {
    await User.updateOne({ _id: teacher._id }, { $set: { 'usage.storageMB': 9999 } });
    expect((await shown(teacher)).usedBytes).toBe(0);
    expect((await teacherFile()).status).toBe(200);
    expect((await shown(teacher)).usedBytes).toBe(png.length);
  });
});

describe('students of a class', () => {
  test.each([['assignment page', handIn], ['QR link', byQr]])('%s: refused when the teacher is full; nothing is kept, no existing file is deleted', async (_name, send) => {
    await classWork(LIMIT);
    const files = await File.countDocuments();
    const res = await send();
    expect([res.status, res.body.code]).toEqual([403, 'TEACHER_STORAGE_FULL']);
    expect(JSON.stringify(res.body)).not.toContain(teacher.email);
    expect(await Submission.countDocuments({ student: student._id })).toBe(0);
    expect(await File.countDocuments()).toBe(files);
    expect(stored('submissions')).toEqual([]);
  });

  test('a student with a full account of their own can still hand in work to a teacher who has room', async () => {
    await User.updateOne({ _id: student._id }, { $set: { 'usage.storageMB': 501 } });
    await fileOf(student, LIMIT);
    expect((await handIn()).status).toBe(200);
    expect((await shown(teacher)).usedBytes).toBe(png.length);
  });

  test('class work counts for the teacher, not for the student', async () => {
    await handIn();
    expect((await shown(teacher)).usedBytes).toBe(png.length);
    expect((await shown(student)).usedBytes).toBe(0);
  });

  test('another draft is refused when the teacher is full, and the current draft stays as it was', async () => {
    await handIn();
    const before = await Submission.findOne({ student: student._id }).lean();
    await Submission.updateOne({ _id: before._id }, { $set: { ocrStatus: 'completed' } });
    await classWork(LIMIT);
    const res = await handIn();
    expect([res.status, res.body.code]).toEqual([403, 'TEACHER_STORAGE_FULL']);
    const after = await Submission.findById(before._id).lean();
    expect([after.draftNumber, String(after.file)]).toEqual([before.draftNumber, String(before.file)]);
  });

  test('the older "original" upload is counted for the teacher and stopped by the teacher\'s storage', async () => {
    const send = () => attach(request(app).post('/api/uploads/original').set(auth(student)).field('assignmentId', String(assignment._id)));
    expect((await send()).status).toBe(200);
    expect((await shown(teacher)).usedBytes).toBe(png.length);
    await classWork(LIMIT);
    const res = await send();
    expect([res.status, res.body.code]).toEqual([403, 'TEACHER_STORAGE_FULL']);
  });
});

describe('what is counted', () => {
  const used = async user => (await storage.calculateOwnedStorageUsage(user._id)).usedBytes;

  test('files of earlier drafts stay with the teacher', async () => {
    const submission = await classWork(100, classmate);
    const old = await fileOf(classmate, 40);
    await SubmissionRevision.create({ sourceSubmissionId: submission._id, student: classmate._id, assignment: assignment._id, class: classDoc._id, draftNumber: 1,
      file: old._id, files: [old._id], submittedAt: new Date() });
    expect([await used(teacher), await used(classmate)]).toEqual([140, 0]);
  });

  test('a free try kept by another account counts for that account only', async () => {
    const keeper = await person('teacher', 'keeper@example.test');
    const file = await fileOf(keeper, 70);
    await Submission.create({ submissionMode: 'guest', freeTrial: true, trialOwner: keeper._id, guest: { displayName: 'Free trial' }, assignment: assignment._id,
      class: classDoc._id, file: file._id, files: [file._id], status: 'submitted', submittedAt: new Date(), isLate: false });
    expect([await used(teacher), await used(keeper)]).toEqual([0, 70]);
  });

  test('a class banner counts, and a picture from another site does not', async () => {
    expect((await attach(request(app).post(`/api/classes/${classDoc._id}/banner`).set(auth(teacher)))).status).toBe(200);
    expect(await used(teacher)).toBe(png.length);
    await Class.updateOne({ _id: classDoc._id }, { $set: { bannerUrl: 'https://images.example/x.png' } });
    expect(await used(teacher)).toBe(0);
  });

  test('a file reached in two ways is counted once', async () => {
    const name = `${crypto.randomUUID()}.png`, onDisk = path.join(root, 'submissions', name);
    fs.writeFileSync(onDisk, png);
    const submission = await classWork(png.length, classmate);
    await File.updateOne({ _id: submission.file }, { $set: { path: `${process.env.UPLOAD_BASE_PATH}/submissions/${name}` } });
    await Upload.create({ assignmentId: assignment._id, studentId: classmate._id, submissionId: submission._id, uploadedBy: classmate._id, originalFilePath: onDisk });
    expect(await used(teacher)).toBe(png.length);
  });
});

describe('two uploads at the same moment', () => {
  test('cannot both take the last free space', async () => {
    await classWork(LIMIT - 100);
    const holds = await Promise.all(Array.from({ length: 6 }, () => storage.reserveStorage(teacher, 60)));
    expect(holds.filter(Boolean).length).toBeLessThanOrEqual(1);
    for (const hold of holds) if (hold) await hold.release();
    expect(await storage.reserveStorage(teacher, 60)).toBeTruthy();   // released: the space is free again
  });

  test('space held by a request that never ended is free again later, and a hold is never sent to a client', async () => {
    await classWork(LIMIT - 100);
    expect(await storage.reserveStorage(teacher, 60)).toBeTruthy();
    expect(await storage.reserveStorage(teacher, 60)).toBeNull();
    expect(JSON.stringify(await User.findById(teacher._id))).not.toContain('storageHolds');
    await User.collection.updateOne({ _id: teacher._id }, { $set: { 'storageHolds.0.until': new Date(0) } });
    expect(await storage.reserveStorage(teacher, 60)).toBeTruthy();
  });

  test('a finished upload leaves no hold behind', async () => {
    await handIn(); await teacherFile();
    await new Promise(resolve => setTimeout(resolve, 200));
    const { storageHolds = [] } = await User.findById(teacher._id).select('+storageHolds').lean();
    expect(storageHolds).toEqual([]);
  });
});
