'use strict';
// The landing page's free trial, commit B1: the switch and its settings. Off unless FREE_TRIAL_ENABLED is exactly "true" AND a demo
// assignment is named: then /api/trial/status says so and every other trial address answers 404.
process.env.JWT_SECRET = 'free-trial-status-secret';
process.env.NODE_ENV = 'test';
const request = require('supertest');
const config = require('../src/config/freeTrial');
const { createApp } = require('./helpers/freeTrialApp');

const ID = '507f1f77bcf86cd799439011';
const NAMES = ['FREE_TRIAL_ENABLED', 'FREE_TRIAL_ASSIGNMENT_ID'];
afterEach(() => NAMES.forEach(name => delete process.env[name]));

const DEFAULTS = { assignmentId: null, dailyCap: 10, monthlyCap: 300, perIpDaily: 3, maxRunning: 2, retentionDays: 7, maxInputWords: 600, maxWords: 100, fullDailyCap: 20, fullPracticeChecks: 50 };

describe('settings', () => {
  test('nothing set: off, with the approved defaults', () => {
    expect(config.freeTrialOn({})).toBe(false);
    expect(config.readSettings({})).toEqual({ settings: DEFAULTS, issues: [] });
  });
  test.each(['TRUE', 'True', ' true', 'true ', '1', 'yes', 'on', ''])('FREE_TRIAL_ENABLED=%j is off', value => {
    expect(config.freeTrialOn({ FREE_TRIAL_ENABLED: value, FREE_TRIAL_ASSIGNMENT_ID: ID })).toBe(false);
  });
  test('on needs exactly "true" and a demo assignment id', () => {
    expect(config.freeTrialOn({ FREE_TRIAL_ENABLED: 'true', FREE_TRIAL_ASSIGNMENT_ID: ID })).toBe(true);
    expect(config.freeTrialOn({ FREE_TRIAL_ENABLED: 'true' })).toBe(false);
    expect(config.freeTrialOn({ FREE_TRIAL_ENABLED: 'true', FREE_TRIAL_ASSIGNMENT_ID: 'legacy-class' })).toBe(false);
  });
  test('every limit can be set; a value that is not valid keeps the default and is reported by name only', () => {
    expect(config.readSettings({ FREE_TRIAL_ASSIGNMENT_ID: ID, FREE_TRIAL_DAILY_CAP: '4', FREE_TRIAL_MONTHLY_CAP: '50', FREE_TRIAL_PER_IP_DAILY: '1',
      FREE_TRIAL_MAX_RUNNING: '3', FREE_TRIAL_RETENTION_DAYS: '14', FREE_TRIAL_MAX_INPUT_WORDS: '400', FREE_TRIAL_MAX_WORDS: '300',
      FREE_TRIAL_FULL_DAILY_CAP: '7', FREE_TRIAL_PRACTICE_CHECKS: '9' }))
      .toEqual({ settings: { assignmentId: ID, dailyCap: 4, monthlyCap: 50, perIpDaily: 1, maxRunning: 3, retentionDays: 14, maxInputWords: 400, maxWords: 300, fullDailyCap: 7, fullPracticeChecks: 9 }, issues: [] });
    expect(config.readSettings({ FREE_TRIAL_DAILY_CAP: '-1', FREE_TRIAL_MONTHLY_CAP: 'Infinity', FREE_TRIAL_PER_IP_DAILY: '2.5',
      FREE_TRIAL_MAX_RUNNING: '99999', FREE_TRIAL_RETENTION_DAYS: '0', FREE_TRIAL_MAX_INPUT_WORDS: '0', FREE_TRIAL_MAX_WORDS: '301', FREE_TRIAL_ASSIGNMENT_ID: 'nope' }))
      .toEqual({ settings: DEFAULTS, issues: ['FREE_TRIAL_DAILY_CAP', 'FREE_TRIAL_MONTHLY_CAP', 'FREE_TRIAL_PER_IP_DAILY', 'FREE_TRIAL_MAX_RUNNING',
        'FREE_TRIAL_RETENTION_DAYS', 'FREE_TRIAL_MAX_INPUT_WORDS', 'FREE_TRIAL_MAX_WORDS', 'FREE_TRIAL_ASSIGNMENT_ID'] });
  });
  test('a cap of 0 is allowed and means no tries', () => {
    expect(config.readSettings({ FREE_TRIAL_DAILY_CAP: '0' }).settings.dailyCap).toBe(0);
  });
});

describe('routes while off', () => {
  test('status answers disabled, is never cached and names nothing else', async () => {
    const res = await request(createApp()).get('/api/trial/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { enabled: false, available: false } });
    expect(res.headers['cache-control']).toBe('no-store');
  });
  test('the flag without a demo assignment is still off', async () => {
    process.env.FREE_TRIAL_ENABLED = 'true';
    expect((await request(createApp()).get('/api/trial/status')).body.data).toEqual({ enabled: false, available: false });
  });
  test.each([['post', '/start'], ['post', '/image-preflight'], ['post', '/submit'], ['get', '/result'], ['get', '/anything']])(
    '%s %s answers 404', async (method, path) => {
      const res = await request(createApp())[method](`/api/trial${path}`).send({});
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ success: false, code: 'TRIAL_NOT_FOUND', message: 'Not found.' });
      expect(res.headers['cache-control']).toBe('no-store');
    });
  test('the real application serves the trial address', async () => {
    const res = await request(require('../src/app')).get('/api/trial/status');
    expect(res.body).toEqual({ success: true, data: { enabled: false, available: false } });
  }, 120000); // loading the whole application is slow on a cold start
});

describe('the marker on a submission', () => {
  const { connectInMemoryMongo, disconnectInMemoryMongo } = require('./helpers/testServer');
  const mongoose = require('mongoose');
  const Submission = require('../src/models/Submission');
  beforeAll(connectInMemoryMongo, 60000);
  afterAll(disconnectInMemoryMongo);
  const data = extra => ({ submissionMode: 'guest', assignment: new mongoose.Types.ObjectId(), class: new mongoose.Types.ObjectId(),
    submittedAt: new Date(), status: 'submitted', ...extra });
  test('is absent unless set, and cannot be set or removed later', async () => {
    const normal = await Submission.create(data()), trial = await Submission.create(data({ freeTrial: true }));
    const raw = id => Submission.collection.findOne({ _id: id });
    expect(await raw(normal._id)).not.toHaveProperty('freeTrial');
    expect((await raw(trial._id)).freeTrial).toBe(true);
    await Submission.updateOne({ _id: normal._id }, { $set: { freeTrial: true } });
    await Submission.updateOne({ _id: trial._id }, { $set: { freeTrial: false } });
    expect(await raw(normal._id)).not.toHaveProperty('freeTrial');
    expect((await raw(trial._id)).freeTrial).toBe(true);
  });
});
