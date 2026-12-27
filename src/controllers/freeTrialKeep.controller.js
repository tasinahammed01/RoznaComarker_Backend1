'use strict';
// A signed-in teacher or student keeps their free try in their account, and opens or deletes it there (services/freeTrialKeep.service.js).
// Same answers as the rest of the trial: a TRIAL_ error in its own words, anything else one plain answer.
const keep = require('../services/freeTrialKeep.service');
const { endpoint, sendPhoto, pageNumber } = require('./freeTrial.controller');

const keepTry = endpoint('keep', async (req, res) => {
  const data = await keep.keepTry({ user: req.user, visitorId: req.get('X-Trial-Visitor'), token: req.get('X-Trial-Token'),
    keepConsent: req.body?.keepConsent, method: req.body?.method });
  const fullUsed = await require('../services/freeTrialFull.service').startAfterKeep(req.user, data.id);
  res.json({ success: true, data: fullUsed ? { ...data, fullUsed } : data });
});
const listKept = endpoint('kept_list', async (req, res) => {
  const [kept, fullUsed] = await Promise.all([keep.listKept(req.user._id), require('../services/freeTrialFull.service').accountUsed(req.user._id)]);
  res.json({ success: true, data: fullUsed ? { kept, fullUsed } : { kept } });
});
const keptResult = endpoint('kept_result', async (req, res) => res.json({ success: true, data: await keep.keptResult(req.user._id, req.params.id) }));
const keptPhoto = endpoint('kept_photo', async (req, res) => {
  const kept = await keep.ownKept(req.user._id, req.params.id);
  await sendPhoto(res, kept._id, pageNumber(req.params.page));
});
const deleteKept = endpoint('kept_delete', async (req, res) => res.json({ success: true, data: await keep.deleteKept(req.user._id, req.params.id) }));

module.exports = { keepTry, listKept, keptResult, keptPhoto, deleteKept };
