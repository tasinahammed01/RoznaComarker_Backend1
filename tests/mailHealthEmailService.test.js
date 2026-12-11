'use strict';
// Bug 1: mail failures were visible to nobody. Every send now tells mailHealth what happened (a safe code, never an address or the
// server's text), the startup check is recorded, and the login check used while sending is paused never sends a message.
jest.mock('nodemailer', () => {
  const transport = { verify: jest.fn(async () => true), sendMail: jest.fn(), close: jest.fn() };
  return { createTransport: jest.fn(() => transport), transport };
});

const SECRET_USER = 'smtp-user-secret@sender.example';
const SECRET_PASS = 'synthetic-smtp-password-value';
const authError = () => Object.assign(new Error('535 5.7.8 Authentication failed for SECRET-SERVER-TEXT'), { code: 'EAUTH', responseCode: 535 });
let email, health, logger, nodemailer;

beforeEach(() => {
  jest.resetModules();
  nodemailer = require('nodemailer');
  Object.assign(process.env, { SMTP_HOST: 'smtp.hostinger.com', SMTP_PORT: '465', SMTP_SECURE: 'true', SMTP_USER: SECRET_USER, SMTP_PASS: SECRET_PASS,
    MAIL_FROM_EMAIL: SECRET_USER, MAIL_FROM_NAME: 'Rubrilo' });
  nodemailer.transport.sendMail.mockReset();
  nodemailer.transport.verify.mockReset();
  email = require('../src/services/email.service');
  health = require('../src/services/mailHealth.service');
  logger = require('../src/utils/logger');
  health._reset();
});
afterEach(() => jest.restoreAllMocks());

const guest = () => email.sendGuestSubmissionEmail({ to: 'jane@example.com', assignmentTitle: 'Essay', returnUrl: 'https://school.example/guest/submissions/1#t' });
const accepted = to => ({ accepted: [to], rejected: [], response: '250 2.0.0 Ok', messageId: '<m@x>' });

test('a password failure on any send marks mail as failing with a setup code; the next send that works clears it', async () => {
  nodemailer.transport.sendMail.mockRejectedValue(authError());
  await expect(guest()).resolves.toEqual({ success: false, code: 'SMTP_AUTH_FAILED' });
  expect(health.snapshot()).toMatchObject({ status: 'failing', failing: true, resultEmailsPaused: true,
    setupFailure: { code: 'SMTP_AUTH_FAILED' }, consecutiveFailures: 1, failuresByEmail: { guest_confirmation_email: 1 } });

  await email.sendTeacherSubmissionEmail({ to: 'teacher@example.com', assignmentTitle: 'Essay', studentName: 'Jane' });
  await email.sendTeacherRecoveryEmail({ to: 'jane@example.com', link: 'https://school.example/guest/submissions/1#t', expiresInDays: 30 });
  await email.sendRecoveryPortalEmail({ to: 'jane@example.com', link: 'https://school.example/recover/portal#t', expiresInHours: 24 });
  await email.sendGuestRecoveryEmail({ to: 'jane@example.com', link: 'https://school.example/guest/submissions/1#t', expiresInDays: 30 });
  expect(health.snapshot().failuresByEmail).toEqual({ guest_confirmation_email: 1, teacher_submission_email: 1, teacher_recovery_email: 1,
    recovery_portal_email: 1, guest_recovery_email: 1 });
  expect(health.snapshot().failuresByCode).toEqual({ SMTP_AUTH_FAILED: 5 });

  nodemailer.transport.sendMail.mockResolvedValue(accepted('jane@example.com'));
  await expect(guest()).resolves.toEqual({ success: true });
  expect(health.snapshot()).toMatchObject({ status: 'ok', failing: false, setupFailure: null, resultEmailsPaused: false, consecutiveFailures: 0 });
});

test('the existing log events stay, and nothing recorded holds an address, the password or the server text', async () => {
  const warn = jest.spyOn(logger, 'warn');
  nodemailer.transport.sendMail.mockRejectedValue(authError());
  await guest();
  expect(warn).toHaveBeenCalledWith({ event: 'guest_confirmation_email_failed', code: 'SMTP_AUTH_FAILED' });
  const text = JSON.stringify(health.snapshot());
  for (const secret of [SECRET_USER, SECRET_PASS, 'jane@example.com', 'SECRET-SERVER-TEXT', 'smtp.hostinger.com']) expect(text).not.toContain(secret);
});

test('passing timeouts are not a setup failure: failing only after three in a row, and the result queue is not paused', async () => {
  nodemailer.transport.sendMail.mockRejectedValue(Object.assign(new Error('t'), { code: 'ETIMEDOUT' }));
  await guest(); await guest();
  expect(health.snapshot()).toMatchObject({ status: 'unknown', failing: false, resultEmailsPaused: false, consecutiveFailures: 2 });
  await guest();
  expect(health.snapshot()).toMatchObject({ status: 'failing', resultEmailsPaused: false, lastFailureCode: 'TIMEOUT' });
});

test('missing settings are a setup failure without any connection attempt', async () => {
  delete process.env.SMTP_PASS;
  await expect(guest()).resolves.toEqual({ success: false, code: 'EMAIL_PROVIDER_NOT_CONFIGURED' });
  expect(nodemailer.transport.sendMail).not.toHaveBeenCalled();
  expect(health.snapshot().setupFailure).toMatchObject({ code: 'EMAIL_PROVIDER_NOT_CONFIGURED' });
});

test('the startup check records its safe code and keeps its log event; verifyConnection never sends a message', async () => {
  const error = jest.spyOn(logger, 'error');
  nodemailer.transport.verify.mockRejectedValue(authError());
  await expect(email.testEmailConfig()).resolves.toEqual({ success: false, error: 'SMTP_AUTH_FAILED' });
  expect(error).toHaveBeenCalledWith({ event: 'email_configuration_failed', code: 'SMTP_AUTH_FAILED' });
  expect(health.snapshot()).toMatchObject({ status: 'failing', startupCheck: { ok: false, code: 'SMTP_AUTH_FAILED' } });

  nodemailer.transport.verify.mockResolvedValue(true);
  await expect(email.verifyConnection()).resolves.toEqual({ success: true });
  expect(nodemailer.transport.sendMail).not.toHaveBeenCalled();
});

test('the paused queue checks the login at most every 15 minutes, and resumes once it works', async () => {
  health.record('guest_result_email', 'SMTP_AUTH_FAILED', { now: new Date('2030-01-01T10:00:00Z') });
  const verify = jest.fn(async () => ({ success: false, error: 'SMTP_AUTH_FAILED' }));
  await expect(health.probeIfDue(verify, { now: new Date('2030-01-01T10:01:00Z') })).resolves.toBe(false);
  await expect(health.probeIfDue(verify, { now: new Date('2030-01-01T10:10:00Z') })).resolves.toBe(false);
  expect(verify).toHaveBeenCalledTimes(1);
  verify.mockResolvedValue({ success: true });
  await expect(health.probeIfDue(verify, { now: new Date('2030-01-01T10:16:01Z') })).resolves.toBe(true);
  expect(verify).toHaveBeenCalledTimes(2);
  expect(health.snapshot()).toMatchObject({ status: 'ok', resultEmailsPaused: false });
  await expect(health.probeIfDue(verify)).resolves.toBe(true);
  expect(verify).toHaveBeenCalledTimes(2);
});
