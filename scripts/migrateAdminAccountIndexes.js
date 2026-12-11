'use strict';
// Creates the index that reads the audit log of one account (AdminAuditLog: targetType, targetId, createdAt). Production connects with
// autoIndex/autoCreate disabled (src/config/db.js), so it is not created by the application. Idempotent and additive: it creates only the
// index named below, read from the schema, and never drops or rewrites any other index. No account is read or changed.
//   npm run migrate:admin-account-indexes
require('dotenv').config();
const mongoose = require('mongoose');

const INDEX_NAMES = ['admin_audit_target_v1'];

async function ensureAdminAccountIndexes() {
  const AdminAuditLog = require('../src/models/AdminAuditLog');
  const specs = AdminAuditLog.schema.indexes().filter(([, options]) => INDEX_NAMES.includes(options?.name));
  if (specs.length !== INDEX_NAMES.length) throw new Error('Admin audit index definitions are missing from the schema');
  for (const [fields, options] of specs) await AdminAuditLog.collection.createIndex(fields, options);
  return (await AdminAuditLog.collection.indexes()).map(index => ({ name: index.name, key: index.key, ...(index.unique ? { unique: true } : {}) }));
}

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    console.log(JSON.stringify(await ensureAdminAccountIndexes(), null, 2));
    console.log('Admin account index migration completed');
  } finally { await mongoose.disconnect(); }
}
if (require.main === module) main().catch(error => { console.error(`Admin account index migration failed: ${error.name}`); process.exitCode = 1; });
module.exports = { main, ensureAdminAccountIndexes, INDEX_NAMES };
