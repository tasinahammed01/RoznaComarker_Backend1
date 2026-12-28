'use strict';
// Creates the auto-renewal collections and indexes, and the one new index on PlanEntitlement (one grace term per paid term). Production connects
// with autoIndex/autoCreate disabled (src/config/db.js), so the application does not create them. Idempotent and additive: only the indexes
// named below, read from the schemas, and no other index is dropped or rewritten. Run it before PAYPAL_AUTO_RENEWAL_ENABLED is switched on.
//   npm run migrate:auto-renewal-indexes
if (require.main === module) require('dotenv').config();   // CLI only: requiring this module (tests) never loads .env
const mongoose = require('mongoose');

const INDEX_NAMES = Object.freeze({
  AutoRenewalSubscription: ['auto_renewal_attempt_v1', 'auto_renewal_provider_v1', 'auto_renewal_user_status_v1', 'auto_renewal_next_check_v1'],
  SubscriptionPayment: ['subscription_payment_transaction_v1', 'subscription_payment_subscription_v1'],
  PlanEntitlement: ['plan_entitlement_grace_v1'],
  PayPalPlanPrice: ['paypal_plan_price_v1', 'paypal_plan_price_provider_v1']
});

/** Creates the indexes on the connected database (of all these models, or only the named ones) and returns each collection's index names. */
async function ensureAutoRenewalIndexes(models = Object.keys(INDEX_NAMES)) {
  const result = {};
  for (const name of models) {
    const indexNames = INDEX_NAMES[name];
    const Model = require(`../src/models/${name}`);
    const specs = Model.schema.indexes().filter(([, options]) => indexNames.includes(options?.name));
    if (specs.length !== indexNames.length) throw new Error(`${name} index definitions are missing from the schema`);
    await Model.createCollection().catch(error => { if (error?.codeName !== 'NamespaceExists' && error?.code !== 48) throw error; });
    for (const [fields, options] of specs) await Model.collection.createIndex(fields, options);
    result[name] = (await Model.collection.indexes()).map(index => index.name);
  }
  return result;
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    console.log(JSON.stringify(await ensureAutoRenewalIndexes(), null, 2));
    console.log('Auto-renewal index migration completed');
  } finally { await mongoose.disconnect(); }
}
if (require.main === module) main().catch(error => { console.error(`Auto-renewal index migration failed: ${error.name}`); process.exitCode = 1; });
module.exports = { main, ensureAutoRenewalIndexes, INDEX_NAMES };
