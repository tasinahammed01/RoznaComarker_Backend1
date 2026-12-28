'use strict';
// A PayPal plan for every price: made before an admin's new price is saved, never twice, never edited, and earlier ones still recognised.
// Also the move from .env. In-memory database and a fake PayPal only.
Object.assign(process.env, { NODE_ENV: 'test', PAYMENT_PROVIDER: 'paypal', PAYPAL_ENV: 'sandbox', PAYPAL_AUTO_RENEWAL_ENABLED: 'true', PAYPAL_SANDBOX_PRODUCT_ID: 'PROD' });
const mockPayPal = {};
jest.mock('../src/services/paypal/paypalClient.service', () => ({ PayPalClient: jest.fn(() => mockPayPal) }));
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const Plan = require('../src/models/Plan');
const PlanPrice = require('../src/models/PayPalPlanPrice');
const Prices = require('../src/services/paypal/paypalPlanPrices.service');
const admin = require('../src/controllers/pricingAdmin.controller');
const purchase = require('../src/controllers/paypalPurchase.controller');
const { getPayPalPlanId, getPlanByPayPalPlanId } = require('../src/services/paypal/paypalPlanMapping.service');
const { validatePayPalResources } = require('../src/services/paypal/paypalResourceValidation.service');
const { PRODUCT_NAME, PRODUCT_DESCRIPTION, PRODUCT_TYPE, PRODUCT_CATEGORY } = require('../src/services/paypal/paypalProvisioning.service');
const { ensureAutoRenewalIndexes } = require('../scripts/migrateAutoRenewalIndexes');
const script = require('../scripts/paypal/planPrices');
jest.setTimeout(60000);

const PLAN_NAMES = ['ESSENTIAL_MONTHLY', 'ESSENTIAL_ANNUAL', 'PRO_MONTHLY', 'PRO_ANNUAL'].map(name => `PAYPAL_SANDBOX_PLAN_${name}`);
let atPayPal, byRequest, mode, mutations;
const paypalPlan = (id, value, unit = 'MONTH', extra = {}) => ({ id, status: 'ACTIVE', product_id: 'PROD', name: id, billing_cycles: [{ tenure_type: 'REGULAR',
  sequence: 1, total_cycles: 0, frequency: { interval_unit: unit, interval_count: 1 }, pricing_scheme: { fixed_price: { value, currency_code: 'USD' } } }], ...extra });
const problem = (message, providerStatus = null) => Object.assign(new Error(message), { code: 'PAYPAL_API_ERROR', statusCode: 502, providerStatus });
const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
const body = change => ({ name: 'Essential', monthlyCredits: 100, monthlyPrice: 9.99, annualPrice: 99, active: true, displayOrder: 1, recommended: false,
  softThresholdPercent: 50, warningThresholdPercent: 80, stripeProductId: '', stripeMonthlyPriceId: '', stripeAnnualPriceId: '', ...change });
async function save(change, slug = 'essential') { const res = response(); await admin.updatePlan({ params: { slug }, body: body(change) }, res); return res; }
const prices = async () => { const plan = await Plan.findOne({ slug: 'essential' }).lean(); return [plan.price, plan.annualPrice]; };
const readyFor = (amount, billingPeriod = 'monthly', planSlug = 'essential') => Prices.readyPlanId({ planSlug, billingPeriod, amount, currency: 'USD' });
const term = amount => ({ planSlug: 'essential', billingPeriod: 'monthly', amount, currency: 'USD', displayName: 'Essential' });

beforeAll(async () => { await connectInMemoryMongo(); await ensureAutoRenewalIndexes(['PayPalPlanPrice']); });
afterAll(disconnectInMemoryMongo);
beforeEach(async () => {
  await clearDatabase(); process.env.PAYPAL_AUTO_RENEWAL_ENABLED = 'true'; process.env.PAYPAL_ENV = 'sandbox'; for (const name of PLAN_NAMES) delete process.env[name];
  atPayPal = new Map(); byRequest = new Map(); mode = ''; mutations = 0;
  Object.assign(mockPayPal, {
    getProduct: jest.fn(async () => ({ id: 'PROD', name: PRODUCT_NAME, description: PRODUCT_DESCRIPTION, type: PRODUCT_TYPE, category: PRODUCT_CATEGORY })),
    getPlan: jest.fn(async id => { if (mode === 'down') throw problem('timeout'); if (!atPayPal.has(id)) throw problem('not found', 404); return structuredClone(atPayPal.get(id)); }),
    createPlan: jest.fn(async (payload, requestId) => {
      if (mode === 'down' || (mode === 'annual down' && payload.billing_cycles[0].frequency.interval_unit === 'YEAR')) throw problem('timeout');
      if (mode === 'refuse') throw problem('refused', 422);
      if (!byRequest.has(requestId)) { const id = `P-NEW-${++mutations}`; byRequest.set(requestId, id); atPayPal.set(id, { id, ...structuredClone(payload) }); }
      if (mode === 'lost') throw problem('timeout');
      if (mode === 'wrong') atPayPal.get(byRequest.get(requestId)).billing_cycles[0].pricing_scheme.fixed_price.value = '1.00';
      return { id: byRequest.get(requestId) };
    })
  });
  await Plan.create({ name: 'Free', slug: 'free', price: 0, isActive: true });
  await Plan.create({ name: 'Essential', slug: 'essential', price: 9.99, annualPrice: 99, currency: 'USD', isActive: true });
});

describe('an admin changes a price', () => {
  test('both new prices get a PayPal plan, then both are saved', async () => {
    const res = await save({ monthlyPrice: 12.99, annualPrice: 120 });
    expect(res.statusCode).toBe(200); expect(await prices()).toEqual([12.99, 120]); expect(res.body.plan.autoRenewal).toEqual({ monthly: 'ready', annual: 'ready' });
    const monthly = atPayPal.get(await readyFor('12.99')); const annual = atPayPal.get(await readyFor('120.00', 'annual'));
    expect(monthly).toMatchObject({ product_id: 'PROD', status: 'ACTIVE', billing_cycles: [{ frequency: { interval_unit: 'MONTH', interval_count: 1 }, total_cycles: 0, pricing_scheme: { fixed_price: { value: '12.99', currency_code: 'USD' } } }] });
    expect(annual.billing_cycles[0]).toMatchObject({ frequency: { interval_unit: 'YEAR' }, pricing_scheme: { fixed_price: { value: '120.00' } } });
    expect(monthly.name).toContain('Rubrilo Essential'); expect(await getPayPalPlanId({ planKey: 'essential', billingInterval: 'monthly' })).toBe(monthly.id);
  });
  test('up, down and back again: each price has one PayPal plan, and none is changed or switched off', async () => {
    await save({ monthlyPrice: 12.99 }); const first = await readyFor('12.99'); const before = structuredClone(atPayPal.get(first));
    await save({ monthlyPrice: 7.5 }); await save({ monthlyPrice: 12.99 });
    expect(await readyFor('12.99')).toBe(first); expect(atPayPal.get(first)).toEqual(before);
    expect(await PlanPrice.countDocuments({ billingPeriod: 'monthly' })).toBe(2);
    expect((await getPlanByPayPalPlanId(await readyFor('7.50')))).toMatchObject({ slug: 'essential', resolvedBillingInterval: 'monthly' });
  });
  test.each(['down', 'lost', 'refuse', 'wrong', 'annual down'])('PayPal fails (%s): nothing is saved, and the next try works without a second plan for a price', async how => {
    mode = how; const res = await save({ name: 'Renamed', monthlyPrice: 12.99, annualPrice: 120 });
    expect([res.statusCode, res.body.code, res.body.message]).toEqual([502, 'PAYPAL_PRICE_CHANGE_FAILED', 'The price was not changed because PayPal could not be updated. Please try again.']);
    expect(await prices()).toEqual([9.99, 99]); expect((await Plan.findOne({ slug: 'essential' })).name).toBe('Essential');
    const made = mutations; mode = ''; expect((await save({ monthlyPrice: 12.99, annualPrice: 120 })).statusCode).toBe(200); expect(await prices()).toEqual([12.99, 120]);
    if (how === 'lost') expect(mutations).toBe(made);           // the plans PayPal had made are found
    else if (how === 'annual down') expect(mutations).toBe(2);   // the monthly one is reused
    expect(await PlanPrice.countDocuments({ status: 'ready', forCheckout: true })).toBe(2);
  });
  test('our own save fails after PayPal: the old price stays, and its plan is used next time', async () => {
    const broken = jest.spyOn(Plan.prototype, 'save').mockRejectedValueOnce(new Error('database')); await expect(save({ monthlyPrice: 12.99 })).rejects.toThrow('database'); broken.mockRestore();
    expect(await prices()).toEqual([9.99, 99]); const id = await readyFor('12.99'); expect(id).toBeTruthy();
    await save({ monthlyPrice: 12.99 }); expect(await readyFor('12.99')).toBe(id);
  });
  test('two saves at once make one PayPal plan', async () => {
    const both = await Promise.all([save({ monthlyPrice: 12.99, annualPrice: null }), save({ monthlyPrice: 12.99, annualPrice: null })]);
    expect(both.map(res => res.statusCode)).toEqual([200, 200]); expect(mutations).toBe(1); expect(await PlanPrice.countDocuments()).toBe(1);
  });
  test('an edit that keeps the price is saved even when PayPal is down, and does not contact PayPal once the plans exist', async () => {
    mode = 'down'; const res = await save({ name: 'Renamed' });
    expect(res.statusCode).toBe(200); expect(res.body.plan).toMatchObject({ name: 'Renamed', autoRenewal: { monthly: 'missing', annual: 'missing' } });
    mode = ''; expect((await save({})).body.plan.autoRenewal).toEqual({ monthly: 'ready', annual: 'ready' });
    mockPayPal.createPlan.mockClear(); mockPayPal.getPlan.mockClear(); await save({ displayOrder: 4 });
    expect(mockPayPal.createPlan).not.toHaveBeenCalled(); expect(mockPayPal.getPlan).not.toHaveBeenCalled();
  });
  test('a plan that is switched off is not sent to PayPal; switching it on again needs its PayPal plans', async () => {
    expect((await save({ active: false, monthlyPrice: 12.99 })).statusCode).toBe(200); expect(mockPayPal.createPlan).not.toHaveBeenCalled();
    mode = 'down'; expect((await save({ active: true, monthlyPrice: 12.99 })).statusCode).toBe(502); expect((await Plan.findOne({ slug: 'essential' })).isActive).toBe(false);
  });
  test('a fraction of a cent is refused; Free never goes to PayPal', async () => {
    const res = await save({ monthlyPrice: 9.999 }); expect([res.statusCode, res.body.code]).toEqual([400, 'BILLING_AMOUNT_INVALID']); expect(await prices()).toEqual([9.99, 99]);
    expect((await save({ name: 'Free', monthlyPrice: 0, annualPrice: null }, 'free')).statusCode).toBe(200); expect(mockPayPal.createPlan).not.toHaveBeenCalled();
  });
  test('with auto-renewal off, or with live PayPal, prices are saved as before and PayPal is not contacted', async () => {
    process.env.PAYPAL_AUTO_RENEWAL_ENABLED = 'false'; const res = await save({ monthlyPrice: 12.99 });
    expect(res.statusCode).toBe(200); expect(res.body.plan).not.toHaveProperty('autoRenewal');
    process.env.PAYPAL_AUTO_RENEWAL_ENABLED = 'true'; process.env.PAYPAL_ENV = 'live'; expect((await save({ monthlyPrice: 13.99 })).statusCode).toBe(200);
    expect(mockPayPal.createPlan).not.toHaveBeenCalled(); await expect(Prices.ensurePlan(term('1.00'), { client: mockPayPal })).rejects.toMatchObject({ code: 'PAYPAL_SANDBOX_REQUIRED' });
  });
  test('a plan someone switched off at PayPal is replaced, and still recognised', async () => {
    await save({ monthlyPrice: 12.99 }); const old = await readyFor('12.99'); atPayPal.get(old).status = 'INACTIVE';
    const row = await Prices.ensurePlan(term('12.99'), { client: mockPayPal, source: 'script' });
    expect(row.providerPlanId).not.toBe(old); expect(await readyFor('12.99')).toBe(row.providerPlanId); expect((await getPlanByPayPalPlanId(old)).slug).toBe('essential');
  });
  test('checkout is told which prices can renew', async () => {
    const plans = async () => { const res = response(); await purchase.capabilities({}, res); return res.body.data.autoRenewalPlans; };
    expect(await plans()).toEqual([]); await save({ monthlyPrice: 12.99, annualPrice: null }); expect(await plans()).toEqual([{ planSlug: 'essential', billingPeriod: 'monthly' }]);
    await Plan.updateOne({ slug: 'essential' }, { price: 20 }); expect(await plans()).toEqual([]);   // changed some other way (a script): not offered, never the wrong price
    process.env.PAYPAL_AUTO_RENEWAL_ENABLED = 'false'; expect(await plans()).toBeUndefined();
  });
});

describe('the script', () => {
  const lines = []; const output = { log: line => lines.push(line) };
  const run = (...args) => { lines.length = 0; return script.run({ environment: process.env, args, client: mockPayPal, output }); };
  const all = { PAYPAL_SANDBOX_CLIENT_ID: 'c', PAYPAL_SANDBOX_CLIENT_SECRET: 's' };
  beforeEach(async () => {
    Object.assign(process.env, all, { PAYPAL_SANDBOX_PLAN_ESSENTIAL_MONTHLY: 'P-1', PAYPAL_SANDBOX_PLAN_ESSENTIAL_ANNUAL: 'P-2', PAYPAL_SANDBOX_PLAN_PRO_MONTHLY: 'P-3', PAYPAL_SANDBOX_PLAN_PRO_ANNUAL: 'P-4' });
    await Plan.create({ name: 'Pro', slug: 'pro', price: 19.99, annualPrice: 199, currency: 'USD', isActive: true });
    for (const [id, value, unit] of [['P-1', '4.99', 'MONTH'], ['P-2', '49.0', 'YEAR'], ['P-3', '14.99', 'MONTH'], ['P-4', '149.0', 'YEAR']]) atPayPal.set(id, paypalPlan(id, value, unit));
  });
  afterEach(() => { for (const name of Object.keys(all)) delete process.env[name]; });

  test('none of the four .env plans has our price: the preview says so and changes nothing', async () => {
    const result = await run(); const text = lines.join('\n');
    expect(result.prices.map(item => item.action)).toEqual(['create', 'create', 'create', 'create']); expect(result.current.map(item => [item.action, item.matches])).toEqual(Array(4).fill(['import', false]));
    expect(text).toContain('PREVIEW (nothing was changed)'); expect(text).toContain('essential monthly 9.99 USD: WOULD CREATE a new PayPal plan');
    expect(text).toContain('PAYPAL_SANDBOX_PLAN_ESSENTIAL_MONTHLY P-1, PayPal price 4.99 USD, our price 9.99 USD: would be kept for existing subscribers only');
    expect(mockPayPal.createPlan).not.toHaveBeenCalled(); expect(await PlanPrice.countDocuments()).toBe(0);
  });
  test('--apply creates the four missing plans, keeps the old ones known without .env, and changes no price of ours', async () => {
    const result = await run('--apply'); expect(result.prices.map(item => item.action)).toEqual(Array(4).fill('ready')); expect(mutations).toBe(4);
    expect(await prices()).toEqual([9.99, 99]); expect(atPayPal.get(await readyFor('199.00', 'annual', 'pro')).billing_cycles[0].pricing_scheme.fixed_price.value).toBe('199.00');
    for (const name of PLAN_NAMES) delete process.env[name];
    expect(await getPlanByPayPalPlanId('P-1')).toMatchObject({ slug: 'essential', resolvedBillingInterval: 'monthly' }); expect(await getPlanByPayPalPlanId('P-4')).toMatchObject({ slug: 'pro', resolvedBillingInterval: 'yearly' });
    expect((await run()).prices.map(item => item.action)).toEqual(Array(4).fill('ready')); await run('--apply'); expect(mutations).toBe(4);
    const plans = await Plan.find({ isActive: true }).lean(); expect(await validatePayPalResources({ client: mockPayPal, plans })).toMatchObject({ pass: true, product: { pass: true } });
  });
  test('plans with our price are used as they are', async () => {
    for (const [id, value] of [['P-1', '9.99'], ['P-2', '99.0'], ['P-3', '19.99'], ['P-4', '199.0']]) atPayPal.get(id).billing_cycles[0].pricing_scheme.fixed_price.value = value;
    expect((await run()).prices.map(item => [item.action, item.providerPlanId])).toEqual([['use', 'P-1'], ['use', 'P-2'], ['use', 'P-3'], ['use', 'P-4']]);
    await run('--apply'); expect(mutations).toBe(0); expect(await readyFor('99.00', 'annual')).toBe('P-2');
  });
  test('a missing, a wrong-period and an inactive plan in .env do not stop it', async () => {
    atPayPal.delete('P-1'); atPayPal.set('P-2', paypalPlan('P-2', '99.0', 'MONTH')); atPayPal.get('P-3').billing_cycles[0].pricing_scheme.fixed_price.value = '19.99'; atPayPal.get('P-3').status = 'INACTIVE';
    const result = await run('--apply'); expect(result.current.map(item => item.reason)).toEqual(['not found at PayPal', 'another billing period', 'not active', undefined]);
    expect(result.prices.every(item => item.action === 'ready')).toBe(true); expect(mutations).toBe(4); expect(await readyFor('19.99', 'monthly', 'pro')).not.toBe('P-3');
  });
  test('PayPal fails halfway: it says which failed, and running it again makes only the rest', async () => {
    mode = 'annual down'; expect((await run('--apply')).prices.map(item => item.action)).toEqual(['ready', 'failed', 'ready', 'failed']); expect(lines.join('\n')).toContain('essential annual 99.00 USD: FAILED');
    mode = ''; expect((await run('--apply')).prices.every(item => item.action === 'ready')).toBe(true); expect(mutations).toBe(4);
  });
  test('refuses live PayPal, another product and an unknown argument', async () => {
    await expect(run('--aply')).rejects.toMatchObject({ code: 'ARGUMENT_UNKNOWN' });
    mockPayPal.getProduct.mockResolvedValueOnce({ id: 'PROD', name: 'Other' }); await expect(run('--apply')).rejects.toThrow();
    process.env.PAYPAL_ENV = 'live'; await expect(run('--apply')).rejects.toThrow(); expect(mutations).toBe(0); expect(await PlanPrice.countDocuments()).toBe(0);
  });
});
