'use strict';

const canonicalEvaluation = require('./canonicalEvaluation.service');
const { normalizeAssignmentRubric, hashNormalizedRubric } = require('./assignmentRubric.service');
const { normalizeTeacherEvaluationPolicy, evaluationPolicyHash } = require('./teacherEvaluationPolicy.service');

async function currentEvaluationSettings(assignment) {
  const normalizedRubric = normalizeAssignmentRubric(assignment || {});
  const hasValidCustomRubric = normalizedRubric.status === 'valid';
  const rubricHash = hasValidCustomRubric
    ? hashNormalizedRubric(normalizedRubric)
    : canonicalEvaluation.hashRubric(assignment);
  // The assignment's AI grading settings (an essay not yet migrated: its teacher's profile). Reported for display only: a different policy hash
  // never makes a stored result out of date (canonicalResultState), because a settings change is used by new grading; older results change only if the teacher chooses to re-evaluate them.
  const policyHash = evaluationPolicyHash(normalizeTeacherEvaluationPolicy(await require('./assignmentAiGrading.service').loadSettingsFor(assignment)));
  return { rubricHash, policyHash, hasValidCustomRubric };
}

module.exports = { currentEvaluationSettings };
