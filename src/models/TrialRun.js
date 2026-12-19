'use strict';
const mongoose = require('mongoose');

// One place for a trial that is being marked (services/freeTrialRun.service.js): run:0, run:1, ... up to FREE_TRIAL_MAX_RUNNING.
const trialRunSchema = new mongoose.Schema({
  _id: { type: String, maxlength: 10 },
  submissionId: { type: mongoose.Schema.Types.ObjectId, required: true },
  claimedAt: { type: Date, required: true }
}, { versionKey: false });

module.exports = mongoose.model('TrialRun', trialRunSchema);
