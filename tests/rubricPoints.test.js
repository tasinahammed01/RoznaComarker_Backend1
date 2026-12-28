'use strict';
// Criterion scores on the teacher's own rubric scale ("4/5", not "20/25"): the shared rule, marking, older results, the PDF and the draft
// comparison. Stored scores, weights and the overall score must be the same as before. Made-up data only; no database.
process.env.NODE_ENV = 'test';
const { normalizeAssignmentRubric, hashNormalizedRubric, calculateCustomRubricScore } = require('../src/services/assignmentRubric.service');
const { withRubricPoints, classify, presentRubricPoints, hasRubricPoints } = require('../src/services/rubricPoints.service');
const { redactStudentMarks } = require('../src/services/assignmentAccessPolicy.service');
const { matchCategories, compareDrafts } = require('../src/services/draftComparison.service');
const { buildSubmissionFeedbackReportViewModel } = require('../src/pdf/sample/submissionFeedbackReportViewModel');
const { renderSubmissionFeedbackReportHtml } = require('../src/pdf/submissionFeedbackReportTemplate');
const { ASSESSMENT_VERSION, EVALUATION_VERSION } = require('../src/services/rubricLanguageScoring.service');

const LEVELS = { five: [5, 4, 3, 2, 1], four: [4, 3, 2, 1], hundred: [100, 85, 70, 50], ten: [10, 7.5, 5, 0] };
const NAMES = ['Excellent', 'Good', 'Fair', 'Weak', 'Poor'];
/** An assignment with one criterion per [name, weight, points of its levels]. */
const assignment = (...criteria) => ({ title: 'Essay', rubrics: { totalPoints: 100, criteria: criteria.map(([name, weight, points], i) => ({ id: `row-${i}`, name, weight,
  levels: points.map((score, l) => ({ title: NAMES[l], score, description: `${NAMES[l]} work.` })) })) } });
/** The result the marking code stored before this change: levels are the index of the given level per criterion. */
function marked(source, levels) {
  const normalized = normalizeAssignmentRubric(source);
  const scores = calculateCustomRubricScore(normalized.rubric, normalized.rubric.criteria.map((criterion, i) => ({ criterionId: criterion.id,
    percentage: criterion.levels[levels[i]].percentage, levelTitle: criterion.levels[levels[i]].title, comment: `Comment ${i}`, evidence: [] })));
  return { overallScore: scores.overallScore, customRubricScores: scores, sourceRubric: JSON.parse(JSON.stringify(normalized.rubric)),
    evaluationRubricSourceHash: hashNormalizedRubric(normalized), scoringAudit: { overallMethod: 'custom_rubric_weighted_total' } };
}
const shown = scores => scores.criteria.map(c => `${c.rubricScore}/${c.rubricMaxScore}`);
const withoutPoints = scores => ({ ...scores, criteria: scores.criteria.map(({ rubricScore: _s, rubricMaxScore: _m, ...rest }) => rest) });
const clone = value => JSON.parse(JSON.stringify(value));

describe('marking: the two display numbers', () => {
  test.each([
    ['5 points', LEVELS.five, 1, '4/5', 20], ['4 points', LEVELS.four, 1, '3/4', 18.75], ['100/85/70/50', LEVELS.hundred, 1, '85/100', 21.25],
    ['half points', LEVELS.ten, 1, '7.5/10', 18.75], ['a level worth 0', LEVELS.ten, 3, '0/10', 0]
  ])('%s: the teacher\'s own points, with the weighted points unchanged', (_name, points, level, expected, weighted) => {
    const source = assignment(...[0, 1, 2, 3].map(i => [`Criterion ${i}`, 25, points]));
    const before = marked(source, [level, level, level, level]).customRubricScores;
    const after = withRubricPoints(before, source);
    expect(shown(after)).toEqual(Array(4).fill(expected));
    expect(after.criteria[0].weightedPoints).toBe(weighted);
    expect(withoutPoints(after)).toEqual(before);   // every stored score, weight and the overall score stay as they were
  });
  test('unequal weights and a different scale per criterion do not change the shown points', () => {
    const source = assignment(['Ideas', 50, LEVELS.five], ['Language', 30, LEVELS.four], ['Layout', 20, LEVELS.hundred]);
    const before = marked(source, [1, 1, 2]).customRubricScores;
    const after = withRubricPoints(before, source);
    expect(shown(after)).toEqual(['4/5', '3/4', '70/100']);
    expect(after.criteria.map(c => c.weightedPoints)).toEqual([40, 22.5, 14]);
    expect(after.overallScore).toBe(before.overallScore);
  });
  test('levels in ascending order: the maximum is the highest level, wherever it stands', () => {
    const source = assignment(['Ideas', 100, [1, 2, 3, 4]]);
    expect(shown(withRubricPoints(marked(source, [2]).customRubricScores, source))).toEqual(['3/4']);
  });
  test('the rubric and its hash used for marking have no new fields, so no earlier result becomes outdated', () => {
    const { rubric } = normalizeAssignmentRubric(assignment(['Ideas', 100, LEVELS.five]));
    expect(Object.keys(rubric.criteria[0].levels[0]).sort()).toEqual(['description', 'percentage', 'title']);
  });
  test('no rubric: the scores are returned as they are', () => {
    expect(withRubricPoints(null, {})).toBeNull();
    const scores = marked(assignment(['Ideas', 100, LEVELS.five]), [0]).customRubricScores;
    expect(withRubricPoints(scores, { title: 'No rubric' })).toBe(scores);
  });
});

describe('older results', () => {
  const source = () => assignment(['Ideas', 60, LEVELS.five], ['Language', 40, LEVELS.five]);
  test('unchanged rubric: converted for display, and the stored result is not touched', () => {
    const stored = marked(source(), [1, 2]);
    const copy = clone(stored);
    const seen = presentRubricPoints(stored, source());
    expect(classify(stored, source()).status).toBe('convertible');
    expect(shown(seen.customRubricScores)).toEqual(['4/5', '3/5']);
    expect(stored).toEqual(copy);
    expect({ ...seen, customRubricScores: withoutPoints(seen.customRubricScores) }).toEqual(copy);
  });
  test('only weights, descriptions or the criteria order changed: still converted, each criterion with its own points', () => {
    const now = assignment(['Ideas', 30, LEVELS.five], ['Language', 70, LEVELS.five]);
    now.rubrics.criteria[0].levels[0].description = 'New words.';
    now.rubrics.criteria.reverse();
    expect(shown(presentRubricPoints(marked(source(), [1, 2]), now).customRubricScores)).toEqual(['4/5', '3/5']);
  });
  test('one criterion\'s levels changed: the whole result keeps its earlier display, never a mix', () => {
    const now = assignment(['Ideas', 60, LEVELS.five], ['Language', 40, [5, 4, 2, 1.5, 1]]);
    const stored = marked(source(), [1, 2]);
    expect(classify(stored, now).status).toBe('levels_changed');
    expect(presentRubricPoints(stored, now)).toBe(stored);
  });
  test.each([
    ['a level was renamed', now => { now.rubrics.criteria[0].levels[1].title = 'Very good'; }, 'levels_changed'],
    ['a level was added', now => { now.rubrics.criteria[0].levels.push({ title: 'None', score: 0, description: 'x' }); }, 'levels_changed'],
    ['a criterion was removed', now => { now.rubrics.criteria.pop(); }, 'levels_changed'],
    ['the rubric was removed', now => { delete now.rubrics; }, 'no_rubric_now']
  ])('%s: not converted', (_name, change, status) => {
    const now = source(); change(now);
    const stored = marked(source(), [1, 2]);
    expect(classify(stored, now).status).toBe(status);
    expect(presentRubricPoints(stored, now)).toBe(stored);
  });
  test('no rubric copy with the result: converted only when today\'s rubric is exactly the one it was marked with', () => {
    const { sourceRubric: _copy, ...stored } = marked(source(), [1, 2]);
    expect(classify(stored, source()).status).toBe('convertible');
    expect(classify(stored, assignment(['Ideas', 50, LEVELS.five], ['Language', 50, LEVELS.five])).status).toBe('no_rubric_copy');
    expect(classify({ ...stored, evaluationRubricSourceHash: undefined }, source()).status).toBe('no_rubric_copy');
  });
  test('rows without ids: a new row put before them does not give a criterion another row\'s points', () => {
    const plain = value => { value.rubrics.criteria.forEach(row => { delete row.id; }); return value; };
    const stored = marked(plain(source()), [1, 2]);
    const now = plain(assignment(['Layout', 20, LEVELS.hundred], ['Ideas', 40, LEVELS.five], ['Language', 40, LEVELS.five]));
    const seen = presentRubricPoints(stored, now);
    if (hasRubricPoints(seen.customRubricScores)) expect(shown(seen.customRubricScores)).toEqual(['4/5', '3/5']);
    else expect(seen).toBe(stored);
  });
  test('known limit: the same levels written on a proportional scale cannot be told apart, so the new scale is shown', () => {
    const now = assignment(['Ideas', 60, [100, 80, 60, 40, 20]], ['Language', 40, [100, 80, 60, 40, 20]]);
    expect(shown(presentRubricPoints(marked(source(), [1, 2]), now).customRubricScores)).toEqual(['80/100', '60/100']);
  });
  test('points stored at marking stay, whatever happens to the rubric later', () => {
    const stored = marked(source(), [1, 2]);
    stored.customRubricScores = withRubricPoints(stored.customRubricScores, source());
    for (const now of [assignment(['Other', 100, LEVELS.hundred]), {}, null]) {
      expect(classify(stored, now).status).toBe('saved');
      expect(presentRubricPoints(stored, now)).toBe(stored);
    }
  });
  test('a teacher override of the overall or the built-in scores does not change the criterion points, and stays as it is', () => {
    const stored = { ...marked(source(), [1, 2]), overriddenByTeacher: true, overallScore: 91, grade: 'A', rubricScores: { GRAMMAR: { score: 12, maxScore: 25 } } };
    const seen = presentRubricPoints(stored, source());
    expect(shown(seen.customRubricScores)).toEqual(['4/5', '3/5']);
    expect(seen).toMatchObject({ overallScore: 91, grade: 'A', rubricScores: { GRAMMAR: { score: 12, maxScore: 25 } } });
  });
  test.each([[null], [{}], [{ rubricScores: { GRAMMAR: { score: 20, maxScore: 25 } } }], [{ customRubricScores: { criteria: [] } }]])('no teacher rubric result (%j): unchanged', value => {
    expect(presentRubricPoints(value, source())).toBe(value);
  });
  test('hidden marks: the new numbers are removed with the other marks', () => {
    const seen = presentRubricPoints(marked(source(), [1, 2]), source());
    expect(JSON.stringify(redactStudentMarks(clone(seen)))).not.toMatch(/rubricScore"|rubricMaxScore/);
  });
});

describe('the PDF', () => {
  function pdf(result, { marksVisible } = {}) {
    const text = 'Page one text.';
    const vm = buildSubmissionFeedbackReportViewModel({ generatedAt: 'x', identity: {}, legend: [], marksVisible,
      submission: { _id: 's', files: ['a'], canonicalText: text, correctionStatus: 'completed', correctionSourceHash: 'h', imageDataByFileId: { a: null },
        transcriptPages: [{ fileId: 'a', pageNumber: 1, startChar: 0, endChar: text.length, text, imageWidth: 900, imageHeight: 1180 }], writingCorrections: [] },
      evaluation: { status: 'completed', evaluationSourceHash: 'h', assessmentVersion: ASSESSMENT_VERSION, evaluationVersion: EVALUATION_VERSION, grade: 'B',
        rubricScores: { GRAMMAR: { score: 21, maxScore: 25, comment: '' }, CONTENT: { score: 17, maxScore: 20, comment: '' } }, ...result },
      feedback: { overriddenByTeacher: false, detailedFeedbackSourceHash: 'h', detailedFeedback: { areasForImprovement: [{ category: 'GRAMMAR', title: 'Grammar', score: 21, maxScore: 25, issueCount: 2, explanation: 'Check verbs.' }],
        strengths: [{ category: 'CONTENT', title: 'Content', score: 17, maxScore: 20, explanation: 'Clear.' }], actionSteps: [] } } });
    return { vm, html: renderSubmissionFeedbackReportHtml(vm) };
  }
  const source = assignment(['Ideas & evidence', 50, LEVELS.five], ['Language', 30, LEVELS.four], ['Layout', 20, LEVELS.hundred]);
  test('a teacher rubric: the teacher\'s criteria on their own scales, no built-in scores, and the same overall score', () => {
    const stored = marked(source, [1, 1, 1]);
    const { vm, html } = pdf(presentRubricPoints(stored, source));
    expect(vm.categoryScores.map(row => [row.category, `${row.score}/${row.maxScore}`, row.level])).toEqual([['Ideas & evidence', '4/5', 'Good'], ['Language', '3/4', 'Good'], ['Layout', '85/100', 'Good']]);
    expect(html).toContain('<strong>4/5</strong>'); expect(html).toContain('Ideas &amp; evidence'); expect(html).toContain('Level: Good');
    expect(html).not.toMatch(/21\/25|17\/20|40\/50|22\.5\/30/);
    expect(html).toContain('Check verbs.');
    expect(vm.result.overallScore).toBe(stored.overallScore);
    expect(vm.result).toEqual(pdf(stored).vm.result);
  });
  test('an older result that cannot be converted, and a result without a teacher rubric, print as before', () => {
    const stored = marked(source, [1, 1, 1]);
    for (const { html } of [pdf(presentRubricPoints(stored, assignment(['Other', 100, LEVELS.five]))), pdf({ overallScore: 80 })]) {
      expect(html).toContain('<strong>21/25</strong>'); expect(html).toContain('Grammar - 21/25'); expect(html).not.toContain('Level:');
    }
  });
  test('hidden marks: no criterion score, level or maximum', () => {
    const { vm, html } = pdf(presentRubricPoints(marked(source, [1, 1, 1]), source), { marksVisible: false });
    expect(vm.categoryScores).toEqual([]);
    expect(html).not.toMatch(/4\/5|3\/4|85\/100|Level: /);
  });
});

describe('the draft comparison', () => {
  const source = assignment(['Ideas', 60, LEVELS.five], ['Language', 40, LEVELS.four]);
  const rows = (before, after, options = { rubricScale: true }) => matchCategories(before, after, options).map(r => [r.name, r.previousScore, r.currentScore, r.delta, r.maxScore, r.available]);
  test('both drafts on the teacher\'s scale, with the change in the teacher\'s points', () => {
    const [before, after] = [[2, 1], [1, 1]].map(levels => presentRubricPoints(marked(source, levels), source));
    expect(rows(before, after)).toEqual([['Ideas', 3, 4, 1, 5, true], ['Language', 3, 3, 0, 4, true]]);
  });
  test('one draft cannot be converted: both keep the weighted points', () => {
    const after = presentRubricPoints(marked(source, [1, 1]), source), before = marked(source, [2, 1]);
    expect(rows(before, after)).toEqual(rows(before, withoutAll(after), {}));
    expect(rows(before, after)[0]).toEqual(['Ideas', 36, 48, 12, 60, true]);
  });
  const withoutAll = value => ({ ...value, customRubricScores: withoutPoints(value.customRubricScores) });
  test('the same percentages on another scale (5, then 100): both numbers, but no change is claimed', () => {
    const later = assignment(['Ideas', 60, [100, 80, 60, 40, 20]], ['Language', 40, LEVELS.four]);
    const before = marked(source, [2, 1]); before.customRubricScores = withRubricPoints(before.customRubricScores, source);
    const row = matchCategories(before, presentRubricPoints(marked(later, [1, 1]), later), { rubricScale: true })[0];
    expect(row).toMatchObject({ previousScore: 3, currentScore: 80, delta: null, maxScore: null, available: false, reason: 'Criterion score scale changed between drafts.' });
  });
  test('class progress and other callers that do not ask for the teacher\'s scale keep the weighted points; the overall change is the same', () => {
    const [previous, current] = [[2, 1], [1, 1]].map((levels, i) => ({ id: `d${i}`, chainId: 'c', draftNumber: i + 1, assessedAt: new Date(2026, 0, i + 1),
      submission: { evaluationStatus: 'completed', assessmentStatus: 'complete', writingCorrections: [] },
      feedback: { evaluationStatus: 'completed', ...presentRubricPoints(marked(source, levels), source) } }));
    const plain = compareDrafts(previous, current), scaled = compareDrafts(previous, current, { rubricScale: true });
    expect(plain.rubricCategories[0]).toMatchObject({ previousScore: 36, currentScore: 48, delta: 12 });
    expect(scaled.rubricCategories[0]).toMatchObject({ previousScore: 3, currentScore: 4, delta: 1 });
    expect(scaled.overall).toEqual(plain.overall);
  });
});
