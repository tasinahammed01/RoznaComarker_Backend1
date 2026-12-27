'use strict';
const mongoose = require('mongoose');

// The one full check of a kept free try that an account gets (services/freeTrialFull.service.js). _id is the account's id, so an account can
// never have two and no other index is needed. It stays when the try is deleted (deletedAt), so a second free try is never checked in full.
const trialFullCheckSchema = new mongoose.Schema({
  _id: mongoose.Schema.Types.ObjectId,
  sourceId: { type: mongoose.Schema.Types.ObjectId, required: true }, // the kept try
  submissionId: mongoose.Schema.Types.ObjectId, // its full result; unset an hour or more after deletedAt, once everything it left is gone
  starts: { type: Number, required: true, min: 1 }, // paid starts: the first one and "Try again"
  startedAt: { type: Date, required: true },
  consentVersion: { type: String, maxlength: 60 },
  consentAt: Date,
  practiceSets: { type: Number, default: 0, min: 0 }, // times the AI was asked to write practice
  practiceChecks: { type: Number, default: 0, min: 0 }, // practice answers the AI was asked to check
  deletedAt: Date
}, { versionKey: false });

module.exports = mongoose.model('TrialFullCheck', trialFullCheckSchema);
