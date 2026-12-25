const dotenv = require('dotenv');
const path = require('path');
const { isPaypalSandbox, validatePaypalRuntimeConfig } = require('./paypal');

dotenv.config({ path: path.join(__dirname, '..', '..', '.env') });

function isPlaceholder(value) {
  return /replace|change[_-]?me|your[_-]|example|placeholder/iu.test(String(value || ''));
}

// Both domains are live on one backend: the old one and rubrilo.com (primary). Each check accepts either, so .env can move at any time.
const PRODUCTION_FRONTEND_HOSTS = ['comarkers.roznahub.com', 'rubrilo.com'];
const PRODUCTION_API_HOSTS = ['comarkerback.roznahub.com', 'rubrilo.com'];
const PRODUCTION_CORS_ORIGINS = ['https://comarkers.roznahub.com', 'https://rubrilo.com'];

function assertHttpsUrl(name, value, expectedHosts) {
  let url;
  try { url = new URL(String(value || '')); } catch { throw new Error(`${name} must be a valid HTTPS URL`); }
  if (url.protocol !== 'https:' || url.username || url.password || (expectedHosts && !expectedHosts.includes(url.hostname))) {
    throw new Error(`${name} must be a trusted HTTPS URL`);
  }
  return url;
}

function paymentProvider(environment = process.env) {
  const provider = String(environment.PAYMENT_PROVIDER || '').trim().toLowerCase();
  if (provider !== 'paypal') throw new Error('PAYMENT_PROVIDER must explicitly be paypal');
  return provider;
}

/** In the PayPal sandbox no real money moves, so a live site would hand out plans and credits for nothing. Names only, never a value. */
function assertNoSandboxPayments(environment) {
  if (!isPaypalSandbox(environment) || String(environment.PAYPAL_ALLOW_SANDBOX_IN_PRODUCTION || '').trim().toLowerCase() === 'true') return;
  throw new Error('PAYPAL_ENV selects the PayPal test environment in production. Use live, or set PAYPAL_ALLOW_SANDBOX_IN_PRODUCTION=true to accept test payments on purpose');
}

function validateProductionSecurity(environment = process.env) {
  if (environment.NODE_ENV !== 'production') return;
  const host = String(environment.HOST || '127.0.0.1').trim();
  if (host !== '127.0.0.1') {
    throw new Error('HOST must be 127.0.0.1 in production so the API is reachable only through Nginx');
  }
  const secret = String(environment.JWT_SECRET || '');
  if (secret.length < 32 || isPlaceholder(secret)) {
    throw new Error('JWT_SECRET must be a non-placeholder secret of at least 32 characters in production');
  }
  if (/localhost|127\.0\.0\.1/iu.test(String(environment.MONGO_URI || ''))) {
    throw new Error('MONGO_URI must not use localhost in production');
  }
  assertHttpsUrl('FRONTEND_URL', environment.FRONTEND_URL, PRODUCTION_FRONTEND_HOSTS);
  assertHttpsUrl('PUBLIC_API_URL', environment.PUBLIC_API_URL, PRODUCTION_API_HOSTS);

  const allowedOrigins = String(environment.CORS_ALLOWED_ORIGINS || environment.CORS_ORIGINS || '')
    .split(',').map((value) => value.trim()).filter(Boolean);
  if (!allowedOrigins.length || new Set(allowedOrigins).size !== allowedOrigins.length
    || allowedOrigins.some((origin) => !PRODUCTION_CORS_ORIGINS.includes(origin))) {
    throw new Error(`Production CORS must allow only ${PRODUCTION_CORS_ORIGINS.join(' and/or ')}, each once`);
  }

  paymentProvider(environment);
  validatePaypalRuntimeConfig(environment);
  assertNoSandboxPayments(environment);
}

const required = [
  'PORT',
  'MONGO_URI',
  'NODE_ENV',
  'JWT_SECRET',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS'
];

if (process.env.NODE_ENV === 'production') {
  required.push('FRONTEND_URL', 'PUBLIC_API_URL', 'BASE_URL');
  if (!String(process.env.CORS_ALLOWED_ORIGINS || process.env.CORS_ORIGINS || '').trim()) {
    throw new Error('Missing required env var: CORS_ALLOWED_ORIGINS');
  }
}

paymentProvider(process.env);
validatePaypalRuntimeConfig(process.env);
validateProductionSecurity(process.env);

// Validate each required variable with a clear, individual error message
// so misconfiguration is surfaced precisely at startup (not silently at runtime).
for (const key of required) {
  if (!process.env[key] || String(process.env[key]).trim() === '') {
    throw new Error(`Missing required env var: ${key}`);
  }
}

const env = {
  HOST: process.env.HOST || (process.env.NODE_ENV === 'production' ? '127.0.0.1' : '0.0.0.0'),
  PORT: Number(process.env.PORT),
  MONGO_URI: process.env.MONGO_URI,
  NODE_ENV: process.env.NODE_ENV,
  PAYMENT_PROVIDER: paymentProvider(process.env),
  JWT_SECRET: process.env.JWT_SECRET,
  FRONTEND_URL: process.env.FRONTEND_URL,
  CORS_ALLOWED_ORIGINS: process.env.CORS_ALLOWED_ORIGINS || process.env.CORS_ORIGINS,
  CORS_ORIGINS: process.env.CORS_ORIGINS,
  PUBLIC_API_URL: process.env.PUBLIC_API_URL,
  BASE_URL: process.env.BASE_URL,
  FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
  FIREBASE_CLIENT_EMAIL: process.env.FIREBASE_CLIENT_EMAIL,
  FIREBASE_PRIVATE_KEY: process.env.FIREBASE_PRIVATE_KEY,
  SMTP_HOST: process.env.SMTP_HOST,
  SMTP_PORT: Number(process.env.SMTP_PORT),
  SMTP_SECURE: process.env.SMTP_SECURE,
  SMTP_USER: process.env.SMTP_USER,
  SMTP_PASS: process.env.SMTP_PASS,
  MAIL_FROM_EMAIL: process.env.MAIL_FROM_EMAIL,
  MAIL_FROM_NAME: process.env.MAIL_FROM_NAME,
  UNSPLASH_ACCESS_KEY: process.env.UNSPLASH_ACCESS_KEY,
  UNSPLASH_SECRET_KEY: process.env.UNSPLASH_SECRET_KEY
};

module.exports = env;
module.exports.validateProductionSecurity = validateProductionSecurity;
module.exports.validatePayPalRuntimeConfig = validatePaypalRuntimeConfig;
module.exports.paymentProvider = paymentProvider;
