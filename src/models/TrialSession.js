'use strict';
const mongoose = require('mongoose');

// One browser's free try (services/freeTrialSlots.service.js). _id is a keyed hash of the browser's own random id; the token is stored as a
// hash only. claiming: a start is being counted. reserved: a slot is held until expiresAt.
// abandoned: no essay was sent in time and the slot was given back; the browser's try is gone. used: an essay was sent.
const trialSessionSchema = new mongoose.Schema({
  _id: { type: String, maxlength: 64 },
  state: { type: String, enum: ['claiming', 'reserved', 'abandoned', 'used'], required: true },
  claimId: { type: String, required: true, maxlength: 36 },
  claimedAt: { type: Date, required: true },
  tokenHash: { type: String, maxlength: 64, select: false },
  expiresAt: Date,
  // The visitor ticked the consent box: when, and which version of the text (config/freeTrial.js). Removed with the trial.
  consentAccepted: Boolean,
  consentAt: Date,
  consentVersion: { type: String, maxlength: 60 },
  imageChecks: { type: Number, min: 0 }, // paid file checks used, at most 2
  passedFiles: { type: [String], default: undefined }, // sha256 of the files that passed a check
  submissionId: mongoose.Schema.Types.ObjectId,
  submittedAt: Date,
  cleanedAt: Date, // everything this try left was removed (services/freeTrialCleanup.service.js); the browser is remembered 90 days more
  counted: { type: [String], default: undefined }, // the day and month counters this slot is in
  // Kept in an account (services/freeTrialKeep.service.js): who chose to keep it, when, and which version of the keep sentence they agreed to.
  // A kept try is never removed by the 7-day cleanup; it is removed when its owner deletes it or deletes their account.
  keptBy: mongoose.Schema.Types.ObjectId,
  keptAt: Date,
  keepConsentVersion: { type: String, maxlength: 60 },
  keepMethod: { type: String, maxlength: 20 } // account_button or banner, with _full since the whole text is checked, or banner_preview (config/freeTrial.js)
}, { versionKey: false });

module.exports = mongoose.model('TrialSession', trialSessionSchema);
