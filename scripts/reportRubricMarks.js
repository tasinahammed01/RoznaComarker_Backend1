'use strict';
// Read-only totals for the rubric import problems: criteria given equal weights (25 each for four criteria), and level points that look
// reversed (a better level worth less than a weaker one). Also counts the results marked with such rubrics, from the rubric copy stored
// with each result. Prints whole numbers only: no names, emails, titles, ids or text. No writes; safe to run any number of times.
//   npm run --silent report:rubric-marks
//
// Every count is of POSSIBLE cases. A teacher may have wanted equal weights, and an imported file is not kept, so it cannot be compared.
//   equalWeights            all weights equal, or the split an import makes (34/33/33); includes equalWeightsFourAt25
//   levelsReversed          known English level names whose points run the wrong way
//   levelsCannotTell        unknown or custom level names, equal points, a mixed order, or no level points stored
//   ...NumberedFromLeft     of those, the points are 1, 2, 3... from left to right, as the old Word import guessed them
//   rubricsWithAnAppliedReferenceFile   of the rubrics above it, an uploaded reference file was applied to the assignment at some time
// Each result is in exactly one group: savedByTeacher (a teacher saved this result), noRubricCopy (weights only),
// rubricUnchanged, or rubricChangedLater (the rubric was edited, replaced or removed, or its assignment is gone).
// Only results marked with a custom rubric are counted. A result that was marked again in the same draft is no longer stored.
const mongoose = require('mongoose');

const MAX_TIME_MS = 120000;
const BATCH = 200;
const CLOSE = 0.001;   // weights are stored to four decimals

const LOW = /\b(?:poor|weak|beginning|beginner|novice|unsatisfactory|inadequate|insufficient|below|limited|needs (?:improvement|work)|fail|failing|not|no)\b/u;
const HIGH = /\b(?:excellent|outstanding|exemplary|exceptional|exceeds|exceeding|advanced|distinguished|superior|mastery|above)\b/u;
const MIDDLE = /\b(?:good|proficient|accomplished|competent|satisfactory|adequate|average|fair|meets|meeting)\b/u;
/** 1 (low) to 3 (high) from the words of a level name, or null. Low words come first: "below average", "not satisfactory". */
function levelRank(title) {
  const name = String(title || '').toLowerCase();
  return LOW.test(name) ? 1 : HIGH.test(name) ? 3 : MIDDLE.test(name) ? 2 : null;
}

/** 'ok', 'reversed' or 'cannotTell', from every pair of levels whose names have different ranks. */
function levelOrder(levels) {
  const known = levels.map(level => ({ rank: levelRank(level.title), points: level.percentage })).filter(level => level.rank !== null);
  if (known.some(level => !Number.isFinite(level.points))) return 'cannotTell';
  const signs = new Set();
  known.forEach((a, i) => known.slice(i + 1).forEach(b => {
    if (a.rank !== b.rank) signs.add(Math.sign((a.rank - b.rank) * (a.points - b.points)));
  }));
  if (signs.size !== 1 || signs.has(0)) return 'cannotTell';
  return signs.has(1) ? 'ok' : 'reversed';
}

/** The points were 1, 2, 3... in column order (stored as percentages of the highest). */
const numberedLeftToRight = levels => levels.length > 1
  && levels.every((level, index) => Math.abs(level.percentage - ((index + 1) / levels.length) * 100) < 0.01);

/** All weights equal, or exactly the whole-number split the imports make. */
function hasEqualWeights(weights) {
  const n = weights.length;
  if (n < 2) return false;
  return weights.every(weight => Math.abs(weight - 100 / n) < CLOSE)
    || weights.every((weight, index) => weight === Math.floor(100 / n) + (index < 100 % n ? 1 : 0));
}

const emptyTally = () => ({ total: 0, equalWeights: 0, equalWeightsFourAt25: 0, levelsReversed: 0, levelsReversedNumberedFromLeft: 0,
  levelsCannotTell: 0, levelsCannotTellNumberedFromLeft: 0 });

/** Adds one rubric ([{ weight, levels: [{ title, percentage }] }]) to a tally. */
function addRubric(tally, criteria) {
  tally.total += 1;
  if (hasEqualWeights(criteria.map(criterion => criterion.weight))) {
    tally.equalWeights += 1;
    if (criteria.length === 4) tally.equalWeightsFourAt25 += 1;
  }
  const orders = criteria.map(({ levels }) => ({ order: levelOrder(levels), numbered: numberedLeftToRight(levels) }));
  const key = orders.some(item => item.order === 'reversed') ? 'reversed' : orders.some(item => item.order === 'cannotTell') ? 'cannotTell' : 'ok';
  if (key === 'ok') return;
  const name = key === 'reversed' ? 'levelsReversed' : 'levelsCannotTell';
  tally[name] += 1;
  if (orders.some(item => item.order === key && item.numbered)) tally[`${name}NumberedFromLeft`] += 1;
}

/** What decides a mark: criterion names, weights, level names and level percentages. */
const signature = criteria => JSON.stringify(criteria.map(criterion => [criterion.title, criterion.weight,
  criterion.levels.map(level => [level.title, level.percentage])]));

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
async function reportRubricMarks() {
  const Assignment = require('../src/models/assignment.model');
  const SavedRubric = require('../src/models/savedRubric.model');
  const ReferenceFile = require('../src/models/ReferenceFile');
  const Submission = require('../src/models/Submission');
  const SubmissionFeedback = require('../src/models/SubmissionFeedback');
  const SubmissionRevision = require('../src/models/SubmissionRevision');
  // The marking code's own reading of a rubric, so this report sees exactly the weights and percentages that marking uses.
  const { normalizeAssignmentRubric } = require('../src/services/assignmentRubric.service');
  const { DEFAULT_RUBRIC } = require('../src/services/audio/speakingRubric');

  const applied = new Set((await ReferenceFile.distinct('assignment', { rubricAppliedAt: { $ne: null } }).maxTimeMS(MAX_TIME_MS)).map(String));
  const assignmentGroup = () => ({ essays: 0, withoutRubric: 0, unreadableRubric: 0, rubrics: emptyTally(), rubricsWithAnAppliedReferenceFile: emptyTally() });
  const assignments = { active: assignmentGroup(), removed: assignmentGroup() };
  for await (const batch of batches(Assignment, { resourceType: { $in: ['essay', null] } }, 'rubric rubrics isActive')) {
    for (const doc of batch) {
      const group = assignments[doc.isActive === false ? 'removed' : 'active'];
      const { status, rubric } = normalizeAssignmentRubric(doc);
      group.essays += 1;
      if (status === 'absent') group.withoutRubric += 1;
      else if (status !== 'valid') group.unreadableRubric += 1;
      else {
        addRubric(group.rubrics, rubric.criteria);
        if (applied.has(String(doc._id))) addRubric(group.rubricsWithAnAppliedReferenceFile, rubric.criteria);
      }
    }
  }

  const savedGroup = () => ({ unreadableRubric: 0, rubrics: emptyTally() });
  const savedRubrics = { active: savedGroup(), archived: savedGroup() };
  for await (const batch of batches(SavedRubric, {}, 'rubricData isActive')) {
    for (const doc of batch) {
      const group = savedRubrics[doc.isActive === false ? 'archived' : 'active'];
      const { status, rubric } = normalizeAssignmentRubric({ rubrics: doc.rubricData });
      if (status === 'valid') addRubric(group.rubrics, rubric.criteria); else group.unreadableRubric += 1;
    }
  }

  const resultGroups = () => ({ rubricUnchanged: emptyTally(), rubricChangedLater: emptyTally(), savedByTeacher: emptyTally(), noRubricCopy: emptyTally() });
  const typeGroups = () => ({ current: resultGroups(), olderDrafts: resultGroups() });
  const results = { essay: typeGroups(), speaking: typeGroups(), unknownType: typeGroups() };

  // The signature of each assignment's rubric today (null: none, unreadable or the assignment is gone), read once.
  const today = new Map();
  async function loadToday(ids) {
    const missing = [...new Set(ids)].filter(id => id && !today.has(id));
    if (!missing.length) return;
    const found = await byId(Assignment, missing, 'rubric rubrics resourceType teacher speaking');
    const refs = [...found.values()].map(doc => doc.speaking?.rubricRef).filter(Boolean);
    const saved = refs.length ? await byId(SavedRubric, refs, 'rubricData teacher isActive') : new Map();
    for (const id of missing) {
      const doc = found.get(id);
      let source = doc || {};
      if (doc?.resourceType === 'speaking') {
        // As speakingRubric.resolveSpeakingRubric: the teacher's own active saved rubric, otherwise the built-in default.
        const own = saved.get(String(doc.speaking?.rubricRef));
        source = { rubrics: own?.isActive && String(own.teacher) === String(doc.teacher) ? own.rubricData : DEFAULT_RUBRIC };
      }
      const { rubric } = normalizeAssignmentRubric(source);
      today.set(id, rubric ? signature(rubric.criteria) : null);
    }
  }

  /** Counts a batch of { submission, assignment?, feedback }. */
  async function addResults(period, items) {
    const submissions = await byId(Submission, items.map(item => item.submission), 'sourceKind assignment');
    const rows = items.map(item => {
      const submission = submissions.get(String(item.submission));
      return { feedback: item.feedback, assignment: String(item.assignment || submission?.assignment || ''),
        type: !submission ? 'unknownType' : submission.sourceKind === 'audio' ? 'speaking' : 'essay' };
    });
    await loadToday(rows.map(row => row.assignment));
    for (const { feedback, assignment, type } of rows) {
      const copy = feedback.sourceRubric?.criteria;
      const hasCopy = Array.isArray(copy) && copy.length > 0;
      const criteria = hasCopy ? copy.map(criterion => ({ ...criterion, levels: criterion.levels || [] }))
        : feedback.customRubricScores.criteria.map(criterion => ({ weight: criterion.normalizedWeight ?? criterion.weight, levels: [] }));
      const group = feedback.overriddenByTeacher ? 'savedByTeacher' : !hasCopy ? 'noRubricCopy'
        : signature(criteria) === today.get(assignment) ? 'rubricUnchanged' : 'rubricChangedLater';
      addRubric(results[type][period][group], criteria);
    }
  }

  const resultFields = prefix => ['overriddenByTeacher', 'customRubricScores.criteria.normalizedWeight', 'customRubricScores.criteria.weight',
    'sourceRubric.criteria.title', 'sourceRubric.criteria.weight', 'sourceRubric.criteria.levels.title', 'sourceRubric.criteria.levels.percentage']
    .map(field => prefix + field).join(' ');
  for await (const batch of batches(SubmissionFeedback, { 'customRubricScores.criteria.0': { $exists: true } }, `submissionId ${resultFields('')}`))
    await addResults('current', batch.map(doc => ({ submission: doc.submissionId, feedback: doc })));
  for await (const batch of batches(SubmissionRevision, { 'feedbackSnapshot.customRubricScores.criteria.0': { $exists: true } },
    `sourceSubmissionId assignment ${resultFields('feedbackSnapshot.')}`))
    await addResults('olderDrafts', batch.map(doc => ({ submission: doc.sourceSubmissionId, assignment: doc.assignment, feedback: doc.feedbackSnapshot })));

  return { assignments, savedRubrics, results };
}

async function main() {
  require('dotenv').config({ quiet: true });
  if (!process.env.MONGO_URI) { console.error('Rubric report failed: MONGO_URI is not set'); process.exitCode = 1; return; }
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
    console.log(JSON.stringify(await reportRubricMarks(), null, 2));
  } finally { await mongoose.disconnect(); }
}
// The error type only: a message can hold the database address or stored text.
if (require.main === module) main().catch(error => { console.error(`Rubric report failed: ${error.name}`); process.exitCode = 1; });

module.exports = { main, reportRubricMarks, levelOrder, hasEqualWeights, numberedLeftToRight };
