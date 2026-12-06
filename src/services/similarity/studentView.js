'use strict';
// What a student or guest may know about their essay's similarity check: the overall percentage, and only when the teacher shows it
// ("Show percentage to the student", SimilarityReport.studentVisible). Never a source, a passage, a source type, a count, a provider or the
// fact that a check happened: every other case answers the same { shown: false }. The percentage is the live one the teacher sees
// (views.js liveFigures: the teacher's exclusions and minimum words applied on read).
const crypto = require('crypto');
const SimilarityReport = require('../../models/SimilarityReport');
const { similarityEnabled, readSettings, providerName } = require('./policy');
const { liveFigures } = require('./views');
const internal = require('./internal.service');

const HIDDEN = Object.freeze({ shown: false });
// The internet part did not finish (or never ran because of the spend stop): the percentage would be incomplete.
const INCOMPLETE_EXTERNAL = Object.freeze(['pending', 'submitted', 'failed', 'expired', 'skipped']);
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

/** { shown: true, percent } or { shown: false }, for the essay submission with this id (the caller has checked who may ask). */
async function studentSimilarity(submissionId, env = process.env) {
  if (!similarityEnabled(env)) return { ...HIDDEN };
  const report = await SimilarityReport.findOne({ submissionId }).select('status studentVisible external sources settings viewMinMatchWords text').lean();
  if (!report || report.status !== 'completed' || report.studentVisible !== true) return { ...HIDDEN };
  if (INCOMPLETE_EXTERNAL.includes(report.external?.state)) return { ...HIDDEN };
  // an internet provider is selected but was not set up for this check: the percentage covers Rubrilo only (with no provider, none, that
  // is the normal state and it stays shown)
  if (report.external?.state === 'not_configured' && providerName(env) !== 'none') return { ...HIDDEN };
  // completed with only part of the provider's results: the percentage would be incomplete too
  if (report.external?.reason === 'partial_results') return { ...HIDDEN };
  const essay = await internal.loadEssay(submissionId);
  if (!essay || !essay.tokens.length) return { ...HIDDEN };
  // the essay changed after the check: the stored matches no longer describe it
  if (!report.text?.sha256 || report.text.sha256 !== sha256(essay.text)) return { ...HIDDEN };
  const { computed } = liveFigures(report, essay, readSettings(env).settings);
  return { shown: true, percent: computed.overallPercent };
}

module.exports = { studentSimilarity };
