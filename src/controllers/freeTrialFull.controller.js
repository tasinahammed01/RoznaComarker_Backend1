'use strict';
// The full result of a kept free try, for the signed-in account that kept it (services/freeTrialFull.service.js). `open` checks the owner on
// every request and then hands over to the handlers of the ordinary guest result, so the result is built in one place only.
const Assignment = require('../models/assignment.model');
const Class = require('../models/class.model');
const { fullCheckOn } = require('../config/freeTrial');
const full = require('../services/freeTrialFull.service');
const { guestContext } = require('../services/submissionAccessContext.service');
const { endpoint } = require('./freeTrial.controller');

const status = endpoint('full_status', async (req, res) => res.json({ success: true, data: await full.fullStatus(req.user._id, req.params.id) }));
const start = endpoint('full_start', async (req, res) => res.status(202).json({ success: true,
  data: await full.startFull({ user: req.user, id: req.params.id, agree: req.body?.agree }) }));

const open = endpoint('full_open', async (req, _res, next) => {
  const submission = await full.ownFull(req.user._id, req.params.id);
  // The owner's own name, for the page and the PDF. It is not stored on the submission, which the demo teacher can list.
  const displayName = String(req.user.displayName || '').trim().slice(0, 120) || 'Free try';
  submission.guest.displayName = displayName;
  const [assignment, classDoc] = await Promise.all([Assignment.findById(submission.assignment), Class.findById(submission.class)]);
  Object.assign(req, { guestSubmission: submission, guestAssignment: assignment || new Assignment({ _id: submission.assignment, title: 'Free try' }),
    guestClass: classDoc || { name: 'Free try' }, guestAccessContext: guestContext(submission, { keptTry: true, displayName }),
    guestMediaBase: `/api/trial/kept/${req.params.id}/full/media`,
    takePracticeSet: () => full.takePracticeSet(req.user._id, submission._id), takePracticeCheck: () => full.takePracticeCheck(req.user._id, submission._id) });
  req.params.submissionId = String(submission._id);
  next();
});

/** Before a retry that asks the AI again: refused while the full check is switched off. */
const paidWorkOn = (_req, res, next) => (fullCheckOn() ? next()
  : res.status(503).json({ success: false, code: 'TRIAL_FULL_OFF', message: 'This is not available right now. Please try again later.' }));

module.exports = { status, start, open, paidWorkOn };
