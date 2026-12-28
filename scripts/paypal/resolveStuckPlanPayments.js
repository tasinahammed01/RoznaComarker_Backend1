#!/usr/bin/env node
'use strict';
// Plan payments stuck without an outcome. Without --apply it only lists them and what it would do; it reads the database and PayPal.
//   node scripts/paypal/resolveStuckPlanPayments.js
//   node scripts/paypal/resolveStuckPlanPayments.js --attempt=<id>
//   node scripts/paypal/resolveStuckPlanPayments.js --attempt=<id> --apply --backup-confirmed --admin-email=<email> --reason="<why>"
// One payment at a time. It never charges, captures or refunds at PayPal. With NODE_ENV=production, --apply also needs --confirm-production.
const path = require('path');
const mongoose = require('mongoose');

const FLAGS = new Set(['--apply', '--backup-confirmed', '--confirm-production']);
const VALUES = new Set(['--attempt', '--admin-email', '--reason']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const fail = code => Object.assign(new Error(code), { code });

function parseCliArgs(argv = []) {
  const found = {};
  for (const argument of argv) {
    const at = argument.indexOf('='); const name = at < 0 ? argument : argument.slice(0, at);
    if (!(at < 0 ? FLAGS : VALUES).has(name) || name in found) throw fail('UNKNOWN_CLI_ARGUMENT');
    found[name] = at < 0 ? true : argument.slice(at + 1).trim();
  }
  const options = { apply: !!found['--apply'], attemptId: found['--attempt'], adminEmail: found['--admin-email'], reason: found['--reason'] };
  if ('--attempt' in found && !UUID.test(options.attemptId)) throw fail('ATTEMPT_ID_INVALID');
  if (options.apply) {
    if (!options.attemptId) throw fail('ATTEMPT_REQUIRED');
    if (!found['--backup-confirmed']) throw fail('BACKUP_CONFIRMATION_REQUIRED');
    if (!options.adminEmail) throw fail('ADMIN_REQUIRED');
    if (!options.reason) throw fail('REASON_REQUIRED');
  }
  return options;
}

/** Uses the open database connection. Prints ids, amounts and states only: no names, emails or PayPal ids. */
async function run({ argv = [], client, output = console } = {}) {
  const options = parseCliArgs(argv);
  const Stuck = require('../../src/services/paypal/paypalStuckPlanPayment.service');
  if (!options.apply) {
    const rows = await Stuck.inspect({ client, attemptId: options.attemptId });
    output.log('MODE=READ_ONLY (nothing is changed)');
    for (const row of rows) output.log(JSON.stringify(row));
    output.log(`PAYMENTS=${rows.length}`);
    return rows;
  }
  const result = await Stuck.resolve({ client, attemptId: options.attemptId, adminEmail: options.adminEmail, reason: options.reason });
  output.log(`MODE=APPLY\n${JSON.stringify(result)}`);
  return result;
}

async function main() {
  try {
    const argv = process.argv.slice(2);
    if (parseCliArgs(argv).apply) require('../lib/productionGuard').refuseInProduction(__filename, 'settles a plan payment');
    require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
    if (!process.env.MONGO_URI) throw fail('MONGO_URI_MISSING');
    const { PayPalClient } = require('../../src/services/paypal/paypalClient.service');
    const client = new PayPalClient({ logger: {} });
    console.log(`PAYPAL_ENVIRONMENT=${client.environment}`);
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 10000 });
    const result = await run({ argv, client });
    if (result.action === 'refuse') process.exitCode = 1;
  } catch (error) { console.error(`FAIL ${error.code || 'STUCK_PAYMENT_CHECK_FAILED'}`); process.exitCode = 1; }
  finally { await mongoose.disconnect(); }
}
if (require.main === module) main();

module.exports = { parseCliArgs, run };
