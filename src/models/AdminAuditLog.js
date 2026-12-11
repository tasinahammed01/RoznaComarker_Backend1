const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  adminUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  action: { type: String, required: true }, targetType: { type: String, required: true }, targetId: String,
  changedFields: [String], before: mongoose.Schema.Types.Mixed, after: mongoose.Schema.Types.Mixed,
  idempotencyKey: { type: String, trim: true }, reason: { type: String, trim: true }, note: { type: String, trim: true },
  amount: Number, previousBalance: Number, newBalance: Number, operationType: String, status: String
}, { timestamps: true, versionKey: false });
schema.index({ createdAt: -1 });
// The audit log of one account (Accounts page, GET /api/admin/users/:id/audit). Created by npm run migrate:admin-account-indexes.
schema.index({ targetType: 1, targetId: 1, createdAt: -1 }, { name: 'admin_audit_target_v1' });
schema.index({ action: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });
module.exports = mongoose.model('AdminAuditLog', schema);
