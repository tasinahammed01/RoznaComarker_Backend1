'use strict';
// What the checkout pages are told about payment, per PayPal mode. No database and no PayPal call.
const { capabilities } = require('../src/controllers/paypalPurchase.controller');

const NAMES = ['PAYMENT_PROVIDER', 'PAYPAL_ENABLED', 'PAYPAL_ENV', 'PAYPAL_LIVE_ENABLED', 'PAYPAL_ADVANCED_CARD_PAYMENTS_ENABLED', 'PAYPAL_SANDBOX_CLIENT_ID',
  'PAYPAL_SANDBOX_CLIENT_SECRET', 'PAYPAL_LIVE_CLIENT_ID', 'PAYPAL_LIVE_CLIENT_SECRET'];
const before = Object.fromEntries(NAMES.map(name => [name, process.env[name]]));
const set = values => { for (const name of NAMES) { if (values[name] === undefined) delete process.env[name]; else process.env[name] = values[name]; } };
const ids = { PAYPAL_SANDBOX_CLIENT_ID: 'made-up-sandbox-id', PAYPAL_SANDBOX_CLIENT_SECRET: 'made-up-sandbox-hidden',
  PAYPAL_LIVE_CLIENT_ID: 'made-up-live-id', PAYPAL_LIVE_CLIENT_SECRET: 'made-up-live-hidden' };
const ask = values => { set({ ...ids, PAYMENT_PROVIDER: 'paypal', ...values }); let body; capabilities({}, { json: value => { body = value; } }); return body.data; };

describe('PayPal capabilities per payment mode', () => {
  afterAll(() => set(before));

  test('sandbox: checkout works and says it is the sandbox', () => {
    expect(ask({ PAYPAL_ENV: 'sandbox' })).toMatchObject({ environment: 'sandbox', clientId: 'made-up-sandbox-id', paypalCheckout: true, cardTopups: true, subscriptionCheckout: true });
  });

  test('live and switched on: checkout works and says it is live', () => {
    expect(ask({ PAYPAL_ENV: 'live', PAYPAL_LIVE_ENABLED: 'true', PAYPAL_ADVANCED_CARD_PAYMENTS_ENABLED: 'true' }))
      .toMatchObject({ environment: 'live', clientId: 'made-up-live-id', paypalCheckout: true, cardTopups: true, subscriptionCheckout: true, advancedCardPayments: true });
  });

  test.each([['missing', undefined], ['false', 'false'], ['anything but true', 'yes']])('live but not switched on (%s): no payment is offered', (_label, value) => {
    expect(ask({ PAYPAL_ENV: 'live', PAYPAL_LIVE_ENABLED: value, PAYPAL_ADVANCED_CARD_PAYMENTS_ENABLED: 'true' }))
      .toMatchObject({ environment: 'live', paypalCheckout: false, cardTopups: false, subscriptionCheckout: false, advancedCardPayments: false, embeddedCardFields: false });
  });

  test('PayPal off: no payment is offered', () => {
    expect(ask({ PAYPAL_ENV: 'sandbox', PAYMENT_PROVIDER: 'other' })).toMatchObject({ paypalCheckout: false, cardTopups: false, subscriptionCheckout: false });
  });

  test('no mode sends a hidden value to the browser', () => {
    for (const mode of [{ PAYPAL_ENV: 'sandbox' }, { PAYPAL_ENV: 'live' }, { PAYPAL_ENV: 'live', PAYPAL_LIVE_ENABLED: 'true' }]) expect(JSON.stringify(ask(mode))).not.toContain('hidden');
  });
});
