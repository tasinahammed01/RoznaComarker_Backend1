'use strict';
const mongoose = require('mongoose');

// One count of free tries (services/freeTrialSlots.service.js). _id is day:<UTC day>, month:<UTC month> or ip:<UTC day>:<keyed hash>, so no
// other index is needed. No address is stored.
const trialCounterSchema = new mongoose.Schema({
  _id: { type: String, maxlength: 100 },
  count: { type: Number, required: true, min: 0 },
  expiresAt: { type: Date, required: true } // not needed after this; the hourly cleanup removes it (services/freeTrialCleanup.service.js)
}, { versionKey: false });

module.exports = mongoose.model('TrialCounter', trialCounterSchema);
