'use strict';
// Creates the SubmissionEmailChange indexes (the audit of a teacher correcting a guest's email address). Production connects with
// autoIndex/autoCreate disabled (src/config/db.js), so they are not created by the application. Idempotent and additive: it creates only the
// indexes named below, read from the schema (no drift between the two), and never drops or rewrites any other index.
//   npm run migrate:submission-email-change-indexes
if (require.main === module) require('dotenv').config();   // CLI only: requiring this module (tests) never loads .env
const mongoose = require('mongoose');

const INDEX_NAMES = Object.freeze(['submission_email_change_submission_v1', 'submission_email_change_request_v1']);

/** Creates the indexes on the given (connected) mongoose instance and returns the collection's index list. */
async function ensureSubmissionEmailChangeIndexes() {
  const Model = require('../src/models/SubmissionEmailChange');
  const specs = Model.schema.indexes().filter(([, options]) => INDEX_NAMES.includes(options?.name));
  if (specs.length !== INDEX_NAMES.length) throw new Error('SubmissionEmailChange index definitions are missing from the schema');
  await Model.createCollection().catch(error => { if (error?.codeName !== 'NamespaceExists' && error?.code !== 48) throw error; });
  for (const [fields, options] of specs) await Model.collection.createIndex(fields, options);
  return (await Model.collection.indexes()).map(index => ({ name: index.name, key: index.key, ...(index.unique ? { unique: true } : {}),
    ...(index.partialFilterExpression ? { partialFilterExpression: index.partialFilterExpression } : {}) }));
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    console.log(JSON.stringify(await ensureSubmissionEmailChangeIndexes(), null, 2));
    console.log('SubmissionEmailChange index migration completed');
  } finally { await mongoose.disconnect(); }
}
if (require.main === module) main().catch(error => { console.error(`SubmissionEmailChange index migration failed: ${error.name}`); process.exitCode = 1; });
module.exports = { main, ensureSubmissionEmailChangeIndexes, INDEX_NAMES };
