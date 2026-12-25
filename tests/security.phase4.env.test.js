'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase4-test-secret-with-at-least-32-characters';
// config/env checks the process settings while it loads: made-up values, so this file also runs on a machine without a .env file.
for (const [name, value] of Object.entries({ PORT: '5000', MONGO_URI: 'mongodb://127.0.0.1:1/made_up', FIREBASE_PROJECT_ID: 'made-up', FIREBASE_CLIENT_EMAIL: 'made-up',
  FIREBASE_PRIVATE_KEY: 'made-up', GOOGLE_APPLICATION_CREDENTIALS: 'made-up.json', PAYMENT_PROVIDER: 'paypal', PAYPAL_ENV: 'sandbox', FRONTEND_URL: 'http://localhost:4200',
  PAYPAL_SANDBOX_CLIENT_ID: 'made-up', PAYPAL_SANDBOX_CLIENT_SECRET: 'made-up', PAYPAL_SANDBOX_WEBHOOK_ID: 'made-up-webhook', PAYPAL_SANDBOX_PRODUCT_ID: 'made-up-product',
  PAYPAL_SANDBOX_PLAN_ESSENTIAL_MONTHLY: 'P-1', PAYPAL_SANDBOX_PLAN_ESSENTIAL_ANNUAL: 'P-2', PAYPAL_SANDBOX_PLAN_PRO_MONTHLY: 'P-3', PAYPAL_SANDBOX_PLAN_PRO_ANNUAL: 'P-4' })) {
  process.env[name] = process.env[name] || value;
}

const { validateProductionSecurity } = require('../src/config/env');

function production(overrides = {}) {
  return {
    NODE_ENV: 'production',
    JWT_SECRET: 'a-production-secret-with-more-than-32-characters',
    MONGO_URI: 'mongodb+srv://database.example.test/rozna',
    FRONTEND_URL: 'https://comarkers.roznahub.com',
    PUBLIC_API_URL: 'https://comarkerback.roznahub.com',
    CORS_ALLOWED_ORIGINS: 'https://comarkers.roznahub.com',
    // The test environment is refused in production (PayPal modes below); these tests are about the other settings.
    PAYMENT_PROVIDER: 'paypal', PAYPAL_ENV: 'sandbox', PAYPAL_ALLOW_SANDBOX_IN_PRODUCTION: 'true',
    PAYPAL_SANDBOX_CLIENT_ID: 'sandbox-client', PAYPAL_SANDBOX_CLIENT_SECRET: 'sandbox-secret',
    PAYPAL_SANDBOX_WEBHOOK_ID: 'WH-SANDBOX', PAYPAL_SANDBOX_PRODUCT_ID: 'PROD-SANDBOX',
    PAYPAL_SANDBOX_PLAN_ESSENTIAL_MONTHLY: 'P-ESSENTIAL-MONTHLY',
    PAYPAL_SANDBOX_PLAN_ESSENTIAL_ANNUAL: 'P-ESSENTIAL-ANNUAL',
    PAYPAL_SANDBOX_PLAN_PRO_MONTHLY: 'P-PRO-MONTHLY', PAYPAL_SANDBOX_PLAN_PRO_ANNUAL: 'P-PRO-ANNUAL',
    ...overrides
  };
}

describe('Phase 4 production security configuration', () => {
  test('accepts the exact HTTPS topology and PayPal provider', () => {
    expect(() => validateProductionSecurity(production({
      STRIPE_PUBLISHABLE_KEY: 'pk_test_public-identifier'
    }))).not.toThrow();
  });

  // Old domain and rubrilo.com run side by side on one backend: today's .env, the new one, and every mix in between must start.
  test.each([
    ['current values (old domain only)', {}],
    ['new domain only', { FRONTEND_URL: 'https://rubrilo.com', PUBLIC_API_URL: 'https://rubrilo.com', CORS_ALLOWED_ORIGINS: 'https://rubrilo.com' }],
    ['new domain primary, both origins allowed', { FRONTEND_URL: 'https://rubrilo.com', PUBLIC_API_URL: 'https://rubrilo.com',
      CORS_ALLOWED_ORIGINS: 'https://rubrilo.com, https://comarkers.roznahub.com' }],
    ['old URLs, both origins allowed', { CORS_ALLOWED_ORIGINS: 'https://comarkers.roznahub.com,https://rubrilo.com' }],
    ['mixed hosts with a path', { FRONTEND_URL: 'https://rubrilo.com/', PUBLIC_API_URL: 'https://comarkerback.roznahub.com/' }],
    ['both origins through CORS_ORIGINS', { CORS_ALLOWED_ORIGINS: undefined, CORS_ORIGINS: 'https://rubrilo.com,https://comarkers.roznahub.com' }]
  ])('accepts both production domains: %s', (_label, values) => {
    expect(() => validateProductionSecurity(production(values))).not.toThrow();
  });

  test.each([
    ['weak JWT secret', { JWT_SECRET: 'short' }, /JWT_SECRET/],
    ['localhost database', { MONGO_URI: 'mongodb://127.0.0.1/rozna' }, /MONGO_URI/],
    ['public production bind', { HOST: '0.0.0.0' }, /HOST must be 127\.0\.0\.1/],
    ['HTTP frontend', { FRONTEND_URL: 'http://comarkers.roznahub.com' }, /FRONTEND_URL/],
    ['wrong frontend host', { FRONTEND_URL: 'https://attacker.example' }, /FRONTEND_URL/],
    ['extra CORS origin', { CORS_ALLOWED_ORIGINS: 'https://comarkers.roznahub.com,https://attacker.example' }, /CORS/],
    ['third CORS origin beside both domains', { CORS_ALLOWED_ORIGINS: 'https://rubrilo.com,https://comarkers.roznahub.com,https://attacker.example' }, /CORS/],
    ['duplicate CORS origin', { CORS_ALLOWED_ORIGINS: 'https://rubrilo.com,https://rubrilo.com' }, /CORS/],
    ['HTTP CORS origin on the new domain', { CORS_ALLOWED_ORIGINS: 'http://rubrilo.com' }, /CORS/],
    ['www CORS origin (www redirects at the proxy)', { CORS_ALLOWED_ORIGINS: 'https://www.rubrilo.com' }, /CORS/],
    ['empty CORS list', { CORS_ALLOWED_ORIGINS: ' , ' }, /CORS/],
    ['HTTP frontend on the new domain', { FRONTEND_URL: 'http://rubrilo.com' }, /FRONTEND_URL/],
    ['look-alike frontend host', { FRONTEND_URL: 'https://rubrilo.com.attacker.example' }, /FRONTEND_URL/],
    ['old API host used as the frontend', { FRONTEND_URL: 'https://comarkerback.roznahub.com' }, /FRONTEND_URL/],
    ['old frontend host used as the API', { PUBLIC_API_URL: 'https://comarkers.roznahub.com' }, /PUBLIC_API_URL/],
    ['wrong API host', { PUBLIC_API_URL: 'https://attacker.example' }, /PUBLIC_API_URL/],
    ['HTTP API on the new domain', { PUBLIC_API_URL: 'http://rubrilo.com' }, /PUBLIC_API_URL/],
    ['Stripe provider', { PAYMENT_PROVIDER: 'stripe' }, /PAYMENT_PROVIDER/],
    ['missing provider', { PAYMENT_PROVIDER: undefined }, /PAYMENT_PROVIDER/]
  ])('fails closed for %s', (_label, values, expected) => {
    expect(() => validateProductionSecurity(production(values))).toThrow(expected);
  });

  describe('PayPal mode in production', () => {
    const live = { PAYPAL_ENV: 'live', PAYPAL_ALLOW_SANDBOX_IN_PRODUCTION: undefined, PAYPAL_LIVE_CLIENT_ID: 'live-client', PAYPAL_LIVE_CLIENT_SECRET: 'live-hidden-value',
      PAYPAL_LIVE_WEBHOOK_ID: 'WH-LIVE', PAYPAL_LIVE_PRODUCT_ID: 'PROD-LIVE', PAYPAL_LIVE_PLAN_ESSENTIAL_MONTHLY: 'L-1', PAYPAL_LIVE_PLAN_ESSENTIAL_ANNUAL: 'L-2',
      PAYPAL_LIVE_PLAN_PRO_MONTHLY: 'L-3', PAYPAL_LIVE_PLAN_PRO_ANNUAL: 'L-4' };
    const message = values => { try { validateProductionSecurity(production(values)); return ''; } catch (error) { return error.message; } };

    test.each([['missing', undefined], ['empty', ''], ['false', 'false'], ['1', '1'], ['yes', 'yes']])('the sandbox is refused when the override is %s, naming the variables only', (_label, value) => {
      const text = message({ PAYPAL_ALLOW_SANDBOX_IN_PRODUCTION: value });
      expect(text).toContain('PAYPAL_ENV'); expect(text).toContain('PAYPAL_ALLOW_SANDBOX_IN_PRODUCTION');
      expect(text).not.toMatch(/sandbox-client|sandbox-secret|WH-SANDBOX|mongodb/u);
    });

    test('the sandbox starts with the explicit override', () => {
      expect(message({ PAYPAL_ALLOW_SANDBOX_IN_PRODUCTION: 'true' })).toBe('');
    });

    test.each([['switched on', 'true'], ['not switched on yet', 'false']])('live starts without the override, %s', (_label, enabled) => {
      expect(message({ ...live, PAYPAL_LIVE_ENABLED: enabled })).toBe('');
    });

    test('the sandbox still works without the override outside production', () => {
      expect(() => validateProductionSecurity(production({ NODE_ENV: 'development', PAYPAL_ALLOW_SANDBOX_IN_PRODUCTION: undefined }))).not.toThrow();
    });
  });

  test('does not impose production-only values on local development', () => {
    expect(() => validateProductionSecurity({ NODE_ENV: 'development' })).not.toThrow();
  });
});
