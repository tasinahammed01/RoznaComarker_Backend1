'use strict';
const mongoose = require('mongoose');

// One browser's free try (services/freeTrialSlots.service.js). _id is a keyed hash of the browser's own random id; the token is stored as a
// hash only. claiming: a start is being counted. reserved: a slot is held until expiresAt. used: the free try is gone.
const trialSessionSchema = new mongoose.Schema({
  _id: { type: String, maxlength: 64 },
  state: { type: String, enum: ['claiming', 'reserved', 'used'], required: true },
  claimId: { type: String, required: true, maxlength: 36 },
  claimedAt: { type: Date, required: true },
  tokenHash: { type: String, maxlength: 64, select: false },
  expiresAt: Date
}, { versionKey: false });

module.exports = mongoose.model('TrialSession', trialSessionSchema);
