#!/usr/bin/env node
'use strict';
// Gives every price we sell its own PayPal sandbox plan, and moves the plan ids from .env into the database (docs/paypal-auto-renewal.md).
//   npm run paypal:plan-prices              preview: reads PayPal and the database, changes nothing
//   npm run paypal:plan-prices -- --apply   does what the preview shows; safe to run again
// Plans in .env whose price is not ours are kept in the database, only to recognise subscriptions that use them. Nothing at PayPal is edited,
// renamed or switched off. Our own prices are never changed. Sandbox only.
const path = require('path');
if (require.main === module) require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
const mongoose = require('mongoose');
const { validatePaypalConfig } = require('../../src/config/paypal');

const ARGUMENTS = ['--apply'];

function print(result, apply, output) {
  const would = apply ? '' : 'would be ';
  output.log(`PayPal sandbox plan prices: ${apply ? 'APPLIED' : 'PREVIEW (nothing was changed)'}`);
  output.log('\nPlans in .env:');
  if (!result.current.length) output.log('  none');
  for (const item of result.current) {
    const price = item.amount ? `, PayPal price ${item.amount} ${item.currency}` : '';
    const ours = item.ourPrice ? `, our price ${item.ourPrice}` : '';
    const what = item.action === 'known' ? 'already in the database' : item.action === 'skip' ? `left out: ${item.reason}`
      : item.matches ? `${would}used for new buyers` : `${would}kept for existing subscribers only${item.reason ? ` (${item.reason})` : ''}`;
    output.log(`  ${item.variable} ${item.providerPlanId}${price}${ours}: ${what}`);
  }
  output.log('\nOur prices:');
  const words = { ready: 'ready', use: 'would use the plan from .env', create: 'WOULD CREATE a new PayPal plan', failed: 'FAILED' };
  for (const item of result.prices)
    output.log(`  ${item.planSlug} ${item.billingPeriod} ${item.amount} ${item.currency}: ${words[item.action]}${item.providerPlanId ? ` ${item.providerPlanId}` : ''}${item.reason ? ` (${item.reason})` : ''}`);
  if (!apply) output.log('\nRun again with --apply to do this.');
}

async function run({ environment = process.env, args = process.argv.slice(2), client, output = console } = {}) {
  const unknown = args.find(arg => !ARGUMENTS.includes(arg));
  if (unknown) throw Object.assign(new Error(`Unknown argument ${unknown}`), { code: 'ARGUMENT_UNKNOWN' });
  const apply = args.includes('--apply');
  validatePaypalConfig(environment, { purpose: 'provisioning' });   // sandbox only
  let ownsConnection = false;
  if (mongoose.connection.readyState === 0) {
    if (!environment.MONGO_URI) throw Object.assign(new Error('MONGO_URI is not set'), { code: 'MONGO_URI_MISSING' });
    await mongoose.connect(environment.MONGO_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 }); ownsConnection = true;
  }
  try {
    const service = require('../../src/services/paypal/paypalPlanPrices.service');
    const { PayPalClient } = require('../../src/services/paypal/paypalClient.service');
    const plans = await require('../../src/models/Plan').find({}).sort({ displayOrder: 1, slug: 1 }).lean();
    const options = { client: client || new PayPalClient({ environmentVariables: environment, logger: {} }), plans, environment };
    // The unique indexes are what stops two runs, or a run and an admin, from making two plans for one price.
    if (apply) await require('../migrateAutoRenewalIndexes').ensureAutoRenewalIndexes(['PayPalPlanPrice']);
    const result = await (apply ? service.applyImport(options) : service.planImport(options));
    print(result, apply, output);
    return result;
  } finally { if (ownsConnection) await mongoose.disconnect(); }
}

if (require.main === module) run().then(result => { if (result.prices.some(item => item.action === 'failed')) process.exitCode = 1; })
  .catch(error => {
    // Messages from the database or the network can hold addresses: only our own and PayPal's (already redacted) are shown.
    const known = /^(?:PAYPAL|BILLING|MONGO_URI_MISSING|ARGUMENT)/u.test(String(error?.code || ''));
    console.error(`PayPal plan prices failed: ${known ? `${error.code} ${error.message}` : error?.name}`);
    process.exitCode = 1;
  });

module.exports = { run };
