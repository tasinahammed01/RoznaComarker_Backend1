'use strict';
// The PayPal plan for each price we sell with auto-renewal. Checkout looks a PayPal plan up BY the current price, so a price without its own
// PayPal plan is simply not offered: the two cannot differ unnoticed. An admin price change makes the PayPal plan first and saves the price only
// after PayPal has confirmed it. PayPal plans are never edited or switched off here, because running subscriptions keep the price they started at.
// Sandbox only, like auto-renewal itself.
const crypto = require('crypto');
const PlanPrice = require('../../models/PayPalPlanPrice');
const { fail, minor, money } = require('../billingMoney.service');
const { getPaypalConfig, getPaypalEnvironment, getPaypalPlanId } = require('../../config/paypal');
const { assertProductMatches, billingPlanPayload, normalizePayPalPlan } = require('./paypalProvisioning.service');
const logger = require('../../utils/logger');

const NOT_SOLD = ['free', 'custom', 'institution'];
const BRAND = 'Rubrilo';
const sameTerm = (a, b) => a.planSlug === b.planSlug && a.billingPeriod === b.billingPeriod && a.amount === b.amount && a.currency === b.currency;
const keyOf = ({ planSlug, billingPeriod, amount, currency }, providerEnvironment = getPaypalEnvironment()) =>
  ({ providerEnvironment, planSlug, billingPeriod, amount, currency });

/** The prices a plan is sold at: [{ planSlug, billingPeriod, amount: '9.99', currency, displayName }]. Throws for a price with fractions of a cent. */
function planTerms(plan) {
  const planSlug = String(plan?.slug || '').trim().toLowerCase();
  if (!planSlug || plan.isActive !== true || NOT_SOLD.includes(planSlug)) return [];
  const variant = /_(monthly|annual)$/u.exec(planSlug)?.[1];   // a separate record per period has its price in `price`, as in billingMoney.planMinor
  return (variant ? [variant] : ['monthly', 'annual']).flatMap(billingPeriod => {
    const price = variant || billingPeriod === 'monthly' ? plan.price : plan.annualPrice;
    if (price === null || price === undefined || price === 0) return [];
    return [{ planSlug, billingPeriod, amount: money(minor(price)), currency: String(plan.currency || 'USD').trim().toUpperCase(),
      displayName: String(plan.display?.title || plan.name || planSlug).trim() }];
  });
}

/** Why PayPal's own plan cannot be used for these terms, or null. PayPal charges what its plan says, so everything must be exactly ours. */
function planProblem(remote, providerPlanId, terms) {
  const plan = normalizePayPalPlan(remote);
  if (plan.planId !== providerPlanId) return 'another plan';
  if (plan.status !== 'ACTIVE') return 'not active';
  if (plan.intervalUnit !== (terms.billingPeriod === 'annual' ? 'YEAR' : 'MONTH') || plan.intervalCount !== 1 || plan.totalCycles !== 0
    || remote.billing_cycles?.length !== 1) return 'another billing period';
  if (Number(remote.payment_preferences?.setup_fee?.value || 0) > 0 || Number(remote.taxes?.percentage || 0) > 0) return 'extra charges';
  if (plan.price !== terms.amount || plan.currency !== terms.currency) return 'another price';
  return null;
}

/** The PayPal plan id for exactly these terms, or null. Reads our database only. */
async function readyPlanId(terms, environment = process.env) {
  const row = await PlanPrice.findOne({ ...keyOf(terms, getPaypalEnvironment(environment)), forCheckout: true, status: 'ready' }).select('providerPlanId').lean();
  return row?.providerPlanId || null;
}
/** Any PayPal plan we ever used, by its id, so a subscription on an earlier price is recognised. */
function byProviderPlanId(providerPlanId, environment = process.env) {
  return PlanPrice.findOne({ providerPlanId, providerEnvironment: getPaypalEnvironment(environment) }).lean();
}
/** Of these plans, the terms that have their PayPal plan. */
async function readyTerms(plans) {
  const terms = plans.flatMap(plan => { try { return planTerms(plan); } catch { return []; } });
  if (!terms.length) return [];
  const rows = await PlanPrice.find({ providerEnvironment: getPaypalEnvironment(), planSlug: { $in: [...new Set(terms.map(term => term.planSlug))] },
    forCheckout: true, status: 'ready' }).lean();
  return terms.filter(term => rows.some(row => sameTerm(row, term)));
}

function assertSandbox() {
  if (getPaypalEnvironment() !== 'sandbox') throw fail('PAYPAL_SANDBOX_REQUIRED', 'PayPal plans are created in the sandbox only.', 409);
}
/** PayPal's plan, or null when PayPal does not know the id. */
async function remotePlan(client, id) {
  try { return await client.getPlan(id); }
  catch (error) { if (error?.providerStatus === 404) return null; throw error; }
}

/** Makes sure PayPal has a plan with exactly these terms, and returns its row. Asking again, or twice at once, uses the same PayPal plan. */
async function ensurePlan(terms, { client, source }) {
  assertSandbox();
  const productId = getPaypalConfig().productId;
  if (!productId) throw fail('PAYPAL_PRODUCT_NOT_CONFIGURED', 'The PayPal product is not configured.', 503);
  const key = keyOf(terms);
  const current = () => PlanPrice.findOne({ ...key, forCheckout: true });
  let row = await current();
  if (row?.status === 'ready') {
    const remote = await remotePlan(client, row.providerPlanId);
    const problem = remote ? planProblem(remote, row.providerPlanId, terms) : 'not found';
    if (!problem) return row;
    logger.warn({ event: 'paypal_plan_price_replaced', planSlug: key.planSlug, billingPeriod: key.billingPeriod, problem });
    await PlanPrice.updateOne({ _id: row._id }, { $set: { forCheckout: false } });
    row = await current();
  }
  if (!row) {
    try { row = await PlanPrice.create({ ...key, status: 'creating', requestId: crypto.randomUUID(), source }); }
    catch (error) { if (error?.code !== 11000) throw error; row = await current(); }
  }
  if (!row) throw fail('PAYPAL_PLAN_PRICE_CONFLICT', 'This price is being saved by someone else. Please try again.', 409);
  if (row.status === 'ready') return row;
  if (!row.providerPlanId) {
    const name = terms.displayName.startsWith(BRAND) ? terms.displayName : `${BRAND} ${terms.displayName}`;
    const annual = terms.billingPeriod === 'annual';
    let created;
    try {
      created = await client.createPlan(billingPlanPayload(productId, { displayName: name, interval: annual ? 'yearly' : 'monthly',
        frequencyUnit: annual ? 'YEAR' : 'MONTH', price: terms.amount, currency: terms.currency }), `plan-price:${row.requestId}`);
    } catch (error) {
      // PayPal refused it, so nothing was made: the next try is a new request. After no answer the same request finds what was made.
      if (error?.providerStatus >= 400 && error.providerStatus < 500)
        await PlanPrice.updateOne({ _id: row._id, requestId: row.requestId, providerPlanId: null }, { $set: { requestId: crypto.randomUUID() } });
      throw error;
    }
    if (!created?.id) throw fail('PAYPAL_PLAN_CREATE_FAILED', 'PayPal did not return a plan.', 502);
    await PlanPrice.updateOne({ _id: row._id, providerPlanId: null }, { $set: { providerPlanId: String(created.id) } });
    row = await PlanPrice.findById(row._id);
  }
  const remote = await remotePlan(client, row.providerPlanId);
  const problem = remote ? planProblem(remote, row.providerPlanId, terms) : 'not found';
  if (problem) {
    logger.error({ event: 'paypal_plan_price_unusable', planSlug: key.planSlug, billingPeriod: key.billingPeriod, problem });
    // "Not found" can be PayPal lagging behind its own create call: the row stays, and the next try reads it again.
    if (remote) await PlanPrice.updateOne({ _id: row._id }, { $set: { forCheckout: false } });
    throw fail('PAYPAL_PLAN_CREATE_FAILED', 'PayPal did not create the plan as asked.', 502);
  }
  row = await PlanPrice.findOneAndUpdate({ _id: row._id }, { $set: { status: 'ready' } }, { returnDocument: 'after' });
  logger.info({ event: 'paypal_plan_price_ready', planSlug: key.planSlug, billingPeriod: key.billingPeriod, amount: key.amount, currency: key.currency });
  return row;
}

/**
 * Before an admin's change is saved: every price that is new has its PayPal plan, or this throws and nothing may be saved. A price that did not
 * change but has no PayPal plan yet is tried too, without stopping the save.
 */
async function preparePriceChange(before, after, client) {
  let old = []; try { old = planTerms(before); } catch { /* an earlier price PayPal could not charge */ }
  const terms = planTerms(after);
  const changed = terms.filter(term => !old.some(item => sameTerm(item, term)));
  const results = await Promise.allSettled(changed.map(async term => ensurePlan(term, { client: client(), source: 'admin' })));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) {
    const error = failed.reason;
    logger.error({ event: 'paypal_price_change_failed', planSlug: after.slug, code: error?.code, issue: error?.providerIssue });
    throw fail('PAYPAL_PRICE_CHANGE_FAILED', 'The price was not changed because PayPal could not be updated. Please try again.', 502);
  }
  for (const term of terms.filter(item => !changed.includes(item))) {
    if (await readyPlanId(term)) continue;
    try { await ensurePlan(term, { client: client(), source: 'admin' }); }
    catch (error) { logger.warn({ event: 'paypal_plan_price_missing', planSlug: term.planSlug, billingPeriod: term.billingPeriod, code: error?.code }); }
  }
}

// ---- The move from .env (scripts/paypal/planPrices.js) ----

/** What a run would do. Reads PayPal and the database; changes nothing. */
async function planImport({ client, plans, environment = process.env }) {
  assertSandbox();
  const productId = getPaypalConfig(environment).productId;
  if (!productId) throw fail('PAYPAL_PRODUCT_NOT_CONFIGURED', `${getPaypalConfig(environment).variables.productId} is not configured`, 503);
  assertProductMatches(await client.getProduct(productId));
  const needed = plans.flatMap(planTerms);

  // The plan ids in .env, each with the plan of ours it belongs to (as paypalPlanMapping reads them).
  const configured = new Map();
  for (const plan of plans) for (const billingPeriod of ['monthly', 'annual']) {
    const variant = /_(monthly|annual)$/u.exec(plan.slug)?.[1];
    if (NOT_SOLD.includes(plan.slug) || (variant && variant !== billingPeriod)) continue;
    const { value, variable } = getPaypalPlanId(plan.slug, billingPeriod, environment);
    if (!value) continue;
    const item = configured.get(value) || { providerPlanId: value, variable, owners: [] };
    item.owners.push({ planSlug: plan.slug, billingPeriod, active: plan.isActive === true });
    configured.set(value, item);
  }
  const current = [];
  for (const { owners, ...entry } of configured.values()) {
    const active = owners.filter(owner => owner.active);
    const owner = owners.length === 1 ? owners[0] : active.length === 1 ? active[0] : null;
    if (!owner) { current.push({ ...entry, action: 'skip', reason: 'used for more than one of our plans' }); continue; }
    Object.assign(entry, { planSlug: owner.planSlug, billingPeriod: owner.billingPeriod });
    const price = needed.find(term => term.planSlug === owner.planSlug && term.billingPeriod === owner.billingPeriod);
    entry.ourPrice = price ? `${price.amount} ${price.currency}` : null;
    if (await byProviderPlanId(entry.providerPlanId, environment)) { current.push({ ...entry, action: 'known' }); continue; }
    const remote = await remotePlan(client, entry.providerPlanId);
    if (!remote) { current.push({ ...entry, action: 'skip', reason: 'not found at PayPal' }); continue; }
    const { price: amount, currency, productId: product } = normalizePayPalPlan(remote);
    if (!amount || !currency) { current.push({ ...entry, action: 'skip', reason: 'no fixed price at PayPal' }); continue; }
    const terms = { planSlug: owner.planSlug, billingPeriod: owner.billingPeriod, amount, currency };
    const problem = planProblem(remote, entry.providerPlanId, terms) || (product === productId ? null : 'another PayPal product');
    if (problem === 'another billing period') { current.push({ ...entry, action: 'skip', reason: problem }); continue; }
    const taken = await PlanPrice.exists({ ...keyOf(terms), forCheckout: true });
    current.push({ ...entry, amount, currency, action: 'import', forCheckout: !problem && !taken, ...(problem ? { reason: problem } : {}),
      matches: Boolean(price && !problem && !taken && sameTerm(price, terms)) });
  }

  const prices = [];
  for (const term of needed) {
    const row = await PlanPrice.findOne({ ...keyOf(term), forCheckout: true }).lean();
    const remote = row?.status === 'ready' ? await remotePlan(client, row.providerPlanId) : null;
    const ready = Boolean(remote) && !planProblem(remote, row.providerPlanId, term);
    const fromEnv = current.find(item => item.matches && item.planSlug === term.planSlug && item.billingPeriod === term.billingPeriod);
    prices.push({ ...term, action: ready ? 'ready' : fromEnv ? 'use' : 'create', providerPlanId: ready ? row.providerPlanId : fromEnv?.providerPlanId || null });
  }
  return { current, prices };
}

/** Does what planImport shows. Safe to run again: what is done is found, and only the rest is made. */
async function applyImport({ client, plans, environment = process.env }) {
  const { current } = await planImport({ client, plans, environment });
  for (const { action, forCheckout, providerPlanId, ...terms } of current) {
    if (action !== 'import') continue;
    try { await PlanPrice.create({ ...keyOf(terms), providerPlanId, status: 'ready', forCheckout, source: 'env' }); }
    catch (error) { if (error?.code !== 11000) throw error; }
  }
  const prices = [];
  for (const term of plans.flatMap(planTerms)) {
    try { prices.push({ ...term, action: 'ready', providerPlanId: (await ensurePlan(term, { client, source: 'script' })).providerPlanId }); }
    catch (error) { prices.push({ ...term, action: 'failed', reason: error?.providerIssue || error?.code || error?.name }); }
  }
  return { current, prices };
}

module.exports = { planTerms, planProblem, readyPlanId, byProviderPlanId, readyTerms, ensurePlan, preparePriceChange, planImport, applyImport };
