'use strict';
// Banners and avatars are stored under a new random name on every upload, so a browser may keep them for a year. Everything else keeps
// its own rule: student files stay no-store and are never cached. Synthetic bytes and made-up users only.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'public-image-cache-secret';
process.env.UPLOAD_BASE_PATH = `uploads/public-image-cache-${process.pid}`;
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const request = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { retryOnReservedPort } = require('./helpers/testServer');
const { signTestJwt } = require('./helpers/auth');
const app = require('../src/app');
const User = require('../src/models/user.model');
const File = require('../src/models/File');

const root = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const YEAR = 'public, max-age=31536000, immutable';
const put = (folder, name) => fs.writeFileSync(path.join(root, folder, name), PNG);
let mongo, teacher, token;

beforeAll(async () => {
  mongo = await retryOnReservedPort(() => MongoMemoryServer.create({ instance: { dbName: 'public_image_cache_test' } }));
  await mongoose.connect(mongo.getUri('public_image_cache_test'));
  teacher = await User.create({ firebaseUid: 'cache-teacher', email: 'cache-teacher@example.com', role: 'teacher', displayName: 'Cache Teacher' });
  token = signTestJwt({ id: teacher._id, firebaseUid: teacher.firebaseUid, role: 'teacher' });
});
afterAll(async () => { await mongoose.disconnect(); await mongo?.stop(); fs.rmSync(root, { recursive: true, force: true }); });

describe.each(['avatars', 'class-banners'])('/uploads/%s', folder => {
  test('an image with a unique stored name is cached for a year', async () => {
    const name = `${crypto.randomUUID()}.png`;
    put(folder, name);
    const response = await request(app).get(`/uploads/${folder}/${name}`).expect(200);
    expect(response.headers['cache-control']).toBe(YEAR);
    expect(response.body.equals(PNG)).toBe(true);
  });

  test('a name that is not unique (it could be replaced) is still checked every time', async () => {
    put(folder, 'logo.png');
    const response = await request(app).get(`/uploads/${folder}/logo.png`).expect(200);
    expect(response.headers['cache-control']).toBe('public, max-age=0');
  });

  test('a missing image falls through to the private handler (401 without a sign-in) and is not cached', async () => {
    const response = await request(app).get(`/uploads/${folder}/${crypto.randomUUID()}.png`).expect(401);
    expect(response.headers['cache-control'] || '').not.toMatch(/max-age=[1-9]|immutable/);
  });
});

test('replacing an avatar gives a new address, so the long cache never shows the old picture', async () => {
  const upload = () => request(app).post('/api/users/me/avatar').set('Authorization', `Bearer ${token}`)
    .attach('file', PNG, { filename: 'me.png', contentType: 'image/png' });
  const addresses = [];
  for (let i = 0; i < 2; i++) {
    const response = await upload();
    expect(response.status).toBe(200);
    addresses.push((await User.findById(teacher._id).lean()).photoURL);
  }
  expect(addresses[0]).not.toBe(addresses[1]);
  for (const address of addresses) expect(path.basename(address)).toMatch(/^[0-9a-f-]{36}\.png$/);
});

test('other public folders keep their rule', async () => {
  const name = `${crypto.randomUUID()}.png`;
  for (const folder of ['flashcards', 'templates']) {
    put(folder, name);
    expect((await request(app).get(`/uploads/${folder}/${name}`).expect(200)).headers['cache-control']).toBe('public, max-age=0');
  }
});

test('a private student file stays no-store', async () => {
  const name = `${crypto.randomUUID()}.png`;
  put('submissions', name);
  await File.create({ originalName: 'page.png', filename: name, path: `${path.basename(root)}/submissions/${name}`, url: `/uploads/submissions/${name}`,
    uploadedBy: teacher._id, role: 'teacher', type: 'submissions' });
  const response = await request(app).get(`/files/submissions/${name}`).set('Authorization', `Bearer ${token}`).expect(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  await request(app).get(`/files/submissions/${name}`).expect(401);
});
