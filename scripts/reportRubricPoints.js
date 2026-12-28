'use strict';
// Read-only count of the older results whose criterion scores cannot be shown on the teacher's rubric scale ("4/5") and keep their earlier
// display ("20/25"). It uses the same rule as the pages (rubricPoints.service). Prints whole numbers only: no names, emails, titles, ids or
// text. No writes; safe to run any number of times.
//   npm run --silent report:rubric-points
//
//   total              results marked with a teacher's rubric (essays without one keep the built-in categories and are not counted)
//   savedWhenMarked    marked after this change: the points are stored with the result
//   convertible        older results that are shown on the teacher's scale
//   cannotConvert      older results that keep their earlier display; the three counts below it add up to it
//     levelsChanged    a criterion or its levels changed after marking
//     rubricRemoved    the assignment has no readable rubric any more, or the assignment is gone
//     noRubricCopy     the result kept no copy of its rubric, and today's rubric is not the one it was marked with
// current: the result a page shows now. olderDrafts: earlier drafts, seen only in the draft comparison.
const mongoose = require('mongoose');

const MAX_TIME_MS = 120000;
const BATCH = 200;
const REASONS = { levels_changed: 'levelsChanged', no_rubric_now: 'rubricRemoved', no_rubric_copy: 'noRubricCopy' };

/** Documents in batches, with only the named fields. */
async function* batches(Model, filter, fields) {
  let batch = [];
  for await (const doc of Model.find(filter).select(fields).lean().maxTimeMS(MAX_TIME_MS).cursor({ batchSize: BATCH })) {
    batch.push(doc);
    if (batch.length === BATCH) { yield batch; batch = []; }
  }
  if (batch.length) yield batch;
}
const byId = async (Model, ids, fields) => new Map((await Model.find({ _id: { $in: ids } }).select(fields).lean().maxTimeMS(MAX_TIME_MS))
  .map(doc => [String(doc._id), doc]));

/** The totals, on the connected mongoose instance. */
async function reportRubricPoints() {
  const Assignment = require('../src/models/assignment.model');
  const SavedRubric = require('../src/models/savedRubric.model');
  const Submission = require('../src/models/Submission');
  const SubmissionFeedback = require('../src/models/SubmissionFeedback');
  const SubmissionRevision = require('../src/models/SubmissionRevision');
  const { classify } = require('../src/services/rubricPoints.service');
  const { DEFAULT_RUBRIC } = require('../src/services/audio/speakingRubric');

  const tally = () => ({ total: 0, savedWhenMarked: 0, convertible: 0, cannotConvert: 0, levelsChanged: 0, rubricRemoved: 0, noRubricCopy: 0 });
  const results = { current: tally(), olderDrafts: tally() };

  // Each assignment's rubric today, read once ({}: no rubric, or the assignment is gone).
  const today = new Map();
  async function loadToday(ids) {
    const missing = [...new Set(ids)].filter(id => id && !today.has(id));
    if (!missing.length) return;
    const found = await byId(Assignment, missing, 'rubric rubrics resourceType teacher speaking');
    const refs = [...found.values()].map(doc => doc.speaking?.rubricRef).filter(Boolean);
    const saved = refs.length ? await byId(SavedRubric, refs, 'rubricData teacher isActive') : new Map();
    for (const id of missing) {
      const doc = found.get(id);
      let source = doc ? { rubric: doc.rubric, rubrics: doc.rubrics } : {};
      if (doc?.resourceType === 'speaking') {
        // As speakingRubric.resolveSpeakingRubric: the teacher's own active saved rubric, otherwise the built-in default.
        const own = saved.get(String(doc.speaking?.rubricRef));
        source = { rubrics: own?.isActive && String(own.teacher) === String(doc.teacher) ? own.rubricData : DEFAULT_RUBRIC };
      }
      today.set(id, source);
    }
  }

  /** Counts a batch of { submission, assignment?, feedback }. */
  async function addResults(group, items) {
    const submissions = await byId(Submission, items.filter(item => !item.assignment).map(item => item.submission), 'assignment');
    const rows = items.map(item => ({ feedback: item.feedback, assignment: String(item.assignment || submissions.get(String(item.submission))?.assignment || '') }));
    await loadToday(rows.map(row => row.assignment));
    for (const { feedback, assignment } of rows) {
      const { status } = classify(feedback, today.get(assignment) || {});
      group.total += 1;
      if (status === 'saved') group.savedWhenMarked += 1;
      else if (status === 'convertible') group.convertible += 1;
      else { group.cannotConvert += 1; group[REASONS[status]] += 1; }
    }
  }

  const criterion = ['criterionId', 'title', 'selectedLevel', 'levelTitle', 'configuredLevelPercentage', 'percentage', 'rubricScore', 'rubricMaxScore'];
  const fields = prefix => ['evaluationRubricSourceHash', ...criterion.map(field => `customRubricScores.criteria.${field}`),
    ...['id', 'title', 'levels.title', 'levels.percentage'].map(field => `sourceRubric.criteria.${field}`)].map(field => prefix + field).join(' ');
  for await (const batch of batches(SubmissionFeedback, { 'customRubricScores.criteria.0': { $exists: true } }, `submissionId ${fields('')}`))
    await addResults(results.current, batch.map(doc => ({ submission: doc.submissionId, feedback: doc })));
  for await (const batch of batches(SubmissionRevision, { 'feedbackSnapshot.customRubricScores.criteria.0': { $exists: true } },
    `sourceSubmissionId assignment ${fields('feedbackSnapshot.')}`))
    await addResults(results.olderDrafts, batch.map(doc => ({ submission: doc.sourceSubmissionId, assignment: doc.assignment, feedback: doc.feedbackSnapshot })));
  return results;
}

async function main() {
  require('dotenv').config({ quiet: true });
  if (!process.env.MONGO_URI) { console.error('Rubric points report failed: MONGO_URI is not set'); process.exitCode = 1; return; }
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    console.log(JSON.stringify(await reportRubricPoints(), null, 2));
  } finally { await mongoose.disconnect(); }
}
// The error type only: a message can hold the database address or stored text.
if (require.main === module) main().catch(error => { console.error(`Rubric points report failed: ${error.name}`); process.exitCode = 1; });

module.exports = { main, reportRubricPoints };
