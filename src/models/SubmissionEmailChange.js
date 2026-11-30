'use strict';
// The audit of a teacher correcting the email address of a guest submission (services/guestEmail.service.js): who, when, which submission,
// what was revoked and whether a new link went to the new address. It NEVER stores an email address, old or new (strict schema: any other
// field is dropped). One record per teacher and request id (a repeated request is the same change).
// Indexes are created in production by scripts/migrateSubmissionEmailChangeIndexes.js (autoIndex is off).
const mongoose = require('mongoose');
const { Schema } = mongoose;

const NEW_LINK = Object.freeze(['sent', 'skipped', 'failed', 'throttled', 'refused']);

const schema = new Schema({
  submissionId: { type: Schema.Types.ObjectId, required: true },
  assignmentId: { type: Schema.Types.ObjectId, required: true },
  classId: { type: Schema.Types.ObjectId, required: true },
  teacherId: { type: Schema.Types.ObjectId, required: true },
  requestId: { type: String, required: true, maxlength: 64 },
  at: { type: Date, required: true },
  sourceKind: { type: String, enum: ['essay', 'audio'], required: true },
  // which of this submission's links stopped working (all were sent to the previous address)
  revoked: {
    submitLink: { type: Boolean, default: false },
    resultLink: { type: Boolean, default: false },
    recoveryLinks: { type: Number, min: 0, default: 0 }
  },
  // the new link to the new address (teacherRecovery.sendLink): its outcome, or skipped when the teacher unticked it; code: its error code
  newLink: { type: String, enum: NEW_LINK, required: true },
  newLinkCode: { type: String, maxlength: 64 }
}, { strict: true, versionKey: false });

schema.index({ submissionId: 1, at: -1 }, { name: 'submission_email_change_submission_v1' });
schema.index({ teacherId: 1, requestId: 1 }, { name: 'submission_email_change_request_v1', unique: true });

module.exports = mongoose.models.SubmissionEmailChange || mongoose.model('SubmissionEmailChange', schema);
module.exports.NEW_LINK = NEW_LINK;
