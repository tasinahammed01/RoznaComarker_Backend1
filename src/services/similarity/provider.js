'use strict';
// The external similarity provider behind one interface, chosen by SIMILARITY_PROVIDER (copyscape | copyleaks | stub; none = internal only).
//
//   name                       'copyscape' | 'copyleaks' | 'stub' (stored only in the teacher-only audit)
//   modeFor(env)               'sync' (submit returns the result) | 'async' (submit returns submitted; webhooks or poll complete it)
//   isConfigured(env, settings) every credential and setting it needs is present
//   estimate(words, settings)  { units, usd }: the provider's billing units and the estimated dollars (for the daily spend stop)
//   submit(input, ctx)         input { text, words, scanId }; ctx { env, settings, fetch }
//                              -> { state: 'completed', result } | { state: 'submitted', externalRef, pending }
//   poll?(ref, pending, ctx)   async without webhooks: { state: 'waiting' | 'completed' | 'failed', ... }
//   resend?(ref, ctx)          async with webhooks: ask the provider to send the status event again
//
// A normalised result (the only thing above the adapter): { units, costUsd, queryWords, resultCount, foreignText, sources: [{ kind: web |
// repository, title, url, viewUrl, compared, matchedWords, passages: [{ start, length }] on foreignText | null, fragments: [matched text] | null }] }.
// Provider percentages are never used: the report computes its own (overall.js). Errors are ProviderError { code, retryable, charged }.
const { providerName } = require('./policy');
const { locateFragments, mapForeignSpans } = require('./locate');

class ProviderError extends Error {
  constructor(code, { retryable = false, charged = false } = {}) {
    super(`similarity provider error: ${code}`);
    this.name = 'ProviderError';
    this.code = code;
    this.retryable = retryable;
    this.charged = charged;
  }
  toJSON() { return { code: this.code, retryable: this.retryable, charged: this.charged }; }
}

const ADAPTERS = {
  copyscape: () => require('./providers/copyscape'),
  copyleaks: () => require('./providers/copyleaks'),
  stub: () => require('./providers/stub')
};

/** The adapter for SIMILARITY_PROVIDER, or null (none). */
function getProvider(env = process.env) {
  return providerByName(providerName(env));
}
/** The adapter by its name (a job in flight finishes with the provider it started with), or null. */
function providerByName(name) {
  return Object.prototype.hasOwnProperty.call(ADAPTERS, name) ? ADAPTERS[name]() : null;
}

/** Copyleaks' positions on our own text: runs split by up to this many words it did not mark count together against the minimum (locate.js). */
const POSITION_GAP_WORDS = 2;

/** Why a found source was not compared, when exclusions removed its matched words (the more words of the two; as many: the material). */
const NOT_COMPARED_REASONS = Object.freeze(['excluded_quotes', 'excluded_assignment_material']);

/** Generic labels shown to the teacher (provider names never appear). */
const SOURCE_LABELS = Object.freeze({ web: 'Internet source', repository: 'Published or institutional source', internal: 'Another submission in Rubrilo' });

const safeUrl = value => {
  try { const url = new URL(String(value)); return ['http:', 'https:'].includes(url.protocol) ? url.toString().slice(0, 2048) : undefined; } catch { return undefined; }
};

/**
 * The normalised result's sources as report sources (no sourceId yet): spans on the canonical text from the provider's positions or by
 * locating its matched text (fuzzy: a transcribed essay's reading errors must not hide a copied passage; locate.js). A compared source that
 * cannot be placed on the essay is kept as "not compared" (no highlight, no percentage). stats (optional, filled in): numbers only, for the
 * teacher-only audit: returned, withText, fragments, runsLocated, runsBelowMin, wordsLocated, fuzzyWords, and by stage (locate.js): passages
 * kept/dropped by the bounds check and per branch (direct/searched), words marked, words blocked (in all and by reason: quote, brief, common).
 * reasons: blockedReasons' { quote, brief, common } masks (the counters by reason; blocked is what removes words).
 */
function resolveSources(result, { text, tokens, blocked, reasons = null, settings, stats = null }) {
  const list = Array.isArray(result?.sources) ? result.sources : [];
  // counted always (each source's exclusions decide its reason); returned through stats when given
  stats = stats || {};
  Object.assign(stats, { returned: list.length, withText: 0, fragments: 0, runsLocated: 0, runsBelowMin: 0, wordsLocated: 0, fuzzyWords: 0,
    passagesKept: 0, passagesDropped: 0, passagesDirect: 0, passagesSearched: 0, wordsMarked: 0, wordsBlocked: 0, blockedQuote: 0, blockedBrief: 0, blockedCommon: 0 });
  const opts = { minWords: settings.minMatchWords, blocked, reasons, fuzzy: true, stats };
  return list.map(source => {
    const before = { blocked: stats.wordsBlocked, quote: stats.blockedQuote, brief: stats.blockedBrief };
    let spans = [];
    const passages = source.compared && Array.isArray(source.passages) ? source.passages : null;
    const fragments = !passages && source.compared && Array.isArray(source.fragments) ? source.fragments : null;
    if (passages || fragments) { stats.withText++; stats.fragments += (passages || fragments).length; }
    if (passages) spans = mapForeignSpans(result.foreignText, passages, text, tokens, { ...opts, bridge: POSITION_GAP_WORDS });
    else if (fragments) spans = locateFragments(fragments, text, tokens, opts);
    const kind = source.kind === 'repository' ? 'repository' : 'web';
    const out = { kind, label: SOURCE_LABELS[kind], title: String(source.title || '').slice(0, 300) || undefined, url: safeUrl(source.url),
      viewUrl: source.viewUrl ? safeUrl(source.viewUrl) : undefined, compared: spans.length > 0, spans };
    if (!out.compared) out.approxWords = Math.max(0, Math.round(Number(source.matchedWords) || 0));
    if (!out.compared && stats.wordsBlocked > before.blocked) {
      out.notComparedReason = stats.blockedQuote - before.quote > stats.blockedBrief - before.brief ? 'excluded_quotes' : 'excluded_assignment_material';
    }
    return out;
  });
}

module.exports = { getProvider, providerByName, resolveSources, ProviderError, SOURCE_LABELS, NOT_COMPARED_REASONS };
