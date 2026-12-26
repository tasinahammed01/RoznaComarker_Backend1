'use strict';
// The index for free tries kept in an account (Submission.trialOwner, services/freeTrialKeep.service.js). Production builds no index by
// itself (autoIndex off), so run this once before the keep feature is used. Dry-run by default; --apply creates it. Safe to run again: an
// index that is already there is left as it is. A partial index on a field only kept tries have, so it is small and built online.
//   npm run migrate:trial-owner-index            (reports only)
//   npm run migrate:trial-owner-index -- --apply
require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

const NAME = 'trial_owner_v1';
const KEY = { trialOwner: 1 };
const OPTIONS = { name: NAME, partialFilterExpression: { trialOwner: { $type: 'objectId' } } };

/** { present, created } on the connected mongoose instance. */
async function ensureTrialOwnerIndex({ apply = false } = {}) {
  const Submission = require('../src/models/Submission');
  const present = (await Submission.collection.indexes()).some(index => index.name === NAME);
  if (!present && apply) await Submission.collection.createIndex(KEY, OPTIONS);
  return { present, created: !present && apply };
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  const apply = process.argv.slice(2).includes('--apply');
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    console.log(JSON.stringify({ dryRun: !apply, ...(await ensureTrialOwnerIndex({ apply })) }));
  } finally { await mongoose.disconnect(); }
}
if (require.main === module) main().catch(error => { console.error(`Trial owner index failed: ${error.name}`); process.exitCode = 1; });
module.exports = { main, ensureTrialOwnerIndex, NAME };
