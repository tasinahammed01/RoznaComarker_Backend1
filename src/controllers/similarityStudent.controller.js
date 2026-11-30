'use strict';
// The overall similarity percentage for the essay's own student and its guest (services/similarity/studentView.js): { shown, percent? }.
// Student: their own submission only (anyone else, a teacher included, gets 404). Guest: the submission its own link (or recovery-portal
// session) opens; requireGuestAccess has bound it. Never cached.
const mongoose = require('mongoose');
const Submission = require('../models/Submission');
const { studentSimilarity } = require('../services/similarity/studentView');

const NOT_FOUND = Object.freeze({ success: false, code: 'NOT_FOUND', message: 'Not found.' });
const reply = async (res, submissionId) => {
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data: await studentSimilarity(submissionId) });
};

async function forStudent(req, res, next) {
  try {
    if (req.user?.role !== 'student' || !mongoose.isValidObjectId(req.params.submissionId)) return res.status(404).json(NOT_FOUND);
    const submission = await Submission.findOne({ _id: req.params.submissionId, student: req.user._id }).select('_id').lean();
    if (!submission) return res.status(404).json(NOT_FOUND);
    return await reply(res, submission._id);
  } catch (error) { return next(error); }
}

async function forGuest(req, res, next) {
  try { return await reply(res, req.guestSubmission._id); } catch (error) { return next(error); }
}

module.exports = { forStudent, forGuest };
