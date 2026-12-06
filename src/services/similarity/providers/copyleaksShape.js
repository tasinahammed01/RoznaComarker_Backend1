'use strict';
// TEMPORARY diagnosis, off unless SIMILARITY_COPYLEAKS_SHAPE_LOG=true: the SHAPE of what Copyleaks uploads to the export endpoints (and how its
// passages fall on our text), to find why live passages are not placed. One warn line per upload and one at the export's completion, event
// similarity.copyleaks.export_shape. Never a text: every string of a payload is logged as { type, length }; numbers (positions, counts) and
// booleans as they are. Object keys are logged only when they are plain identifiers (else #index). Remove once the cause is known.
const { tokenize } = require('../normalize');

const EVENT = 'similarity.copyleaks.export_shape';
const MATCH_TYPES = Object.freeze(['identical', 'minorChanges', 'relatedMeaning']);
const MAX_DEPTH = 8;
const MAX_KEYS = 40;
const MAX_NUMBERS = 200;
const MAX_PASSAGES = 50;
const KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/u;
const RESULT_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const MEDIA_TYPE = /^[a-z0-9.+-]{1,40}\/[a-z0-9.+-]{1,60}$/u;

const shapeLogOn = env => String(env?.SIMILARITY_COPYLEAKS_SHAPE_LOG || '').trim().toLowerCase() === 'true';

const typeOf = value => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

/** The type tree of a value: strings { type, length }, arrays { length, item types, first item }, objects their keys. No value but numbers' types. */
function shapeOf(value, depth = 0) {
  const type = typeOf(value);
  if (type === 'string') return { type, length: value.length };
  if (type === 'array') {
    const out = { type, length: value.length, types: [...new Set(value.slice(0, MAX_NUMBERS).map(typeOf))] };
    if (value.length && depth < MAX_DEPTH) out.first = shapeOf(value[0], depth + 1);
    return out;
  }
  if (type === 'object') {
    const keys = Object.keys(value);
    if (depth >= MAX_DEPTH) return { type, keyCount: keys.length };
    const out = { type, keys: Object.fromEntries(keys.slice(0, MAX_KEYS).map((k, i) => [KEY.test(k) ? k : `#${i}`, shapeOf(value[k], depth + 1)])) };
    if (keys.length > MAX_KEYS) out.keyCount = keys.length;
    return out;
  }
  return { type };
}

// a number as it is; anything else by its shape
const num = value => (typeof value === 'number' ? value : shapeOf(value));
// a list of numbers: its length and its values (anything not a number by its shape); not a list: its shape
const numbers = value => (Array.isArray(value) ? { length: value.length, values: value.slice(0, MAX_NUMBERS).map(num) } : shapeOf(value));

/** Positions of one exported result, both sides (source = the crawled copy, suspected = the matched page), per match type, chars and words. */
function positionsOf(body) {
  const out = {};
  for (const type of MATCH_TYPES) {
    out[type] = {};
    for (const side of ['source', 'suspected']) {
      out[type][side] = {};
      for (const unit of ['chars', 'words']) {
        const at = body?.text?.comparison?.[type]?.[side]?.[unit];
        out[type][side][unit] = { starts: numbers(at?.starts), lengths: numbers(at?.lengths) };
      }
    }
  }
  return out;
}

const crawledOf = body => ({ textValue: shapeOf(body?.text?.value), pagesStartPosition: numbers(body?.text?.pages?.startPosition),
  exclude: { starts: numbers(body?.text?.exclude?.starts), lengths: numbers(body?.text?.exclude?.lengths), reasons: numbers(body?.text?.exclude?.reasons) },
  metadata: { words: num(body?.metadata?.words), excluded: num(body?.metadata?.excluded) } });

const mediaType = value => {
  if (typeof value !== 'string') return shapeOf(value);
  const type = value.split(';')[0].trim().toLowerCase();
  return MEDIA_TYPE.test(type) ? type : shapeOf(value);
};
const bodyOf = body => (typeOf(body) === 'object' ? { type: 'object', keyCount: Object.keys(body).length } : { type: typeOf(body) });
// which of our endpoints a task of the export-completed payload names (never the URL itself)
const endpointOf = url => (typeof url !== 'string' ? typeOf(url)
  : /\/crawled$/u.test(url) ? 'crawled' : /\/results\/[^/]+$/u.test(url) ? 'results' : /\/completed$/u.test(url) ? 'completed' : 'other');

/** The line for one upload (results or crawled). report: the submitted report (null when none); arrival: this upload's count (null when not counted). */
function uploadLine({ kind, scanId, resultId, headers, body, report, arrival }) {
  const pending = report?.providerPending;
  const line = { event: EVENT, stage: 'upload', kind, scanId, resultId: resultId ?? null, known: Boolean(report),
    exportStage: typeof pending?.stage === 'string' ? pending.stage : null, arrival,
    contentType: mediaType(headers?.['content-type']), contentLength: /^\d{1,12}$/u.test(String(headers?.['content-length'] ?? '')) ? Number(headers['content-length']) : null,
    body: bodyOf(body), crawledPresent: typeof pending?.crawledText === 'string', crawledArrivals: Number(pending?.arrivals?.crawled) || 0 };
  if (kind === 'results') line.expectedResult = Boolean(pending?.summary?.results?.some(r => r.id === resultId));
  line.shape = shapeOf(body);
  if (kind === 'results') line.positions = positionsOf(body);
  if (kind === 'crawled') line.crawled = crawledOf(body);
  return line;
}

const words = text => (typeof text === 'string' ? tokenize(text).length : null);
const squeeze = text => (typeof text === 'string' ? text.replace(/\s+/gu, '') : null);

/**
 * The line at the export's completion: what the export-completed payload says, what arrived (per upload, how many times), and for each stored
 * passage whether it lies inside the crawled text, how many words its slice has and how many of its 3-word sequences are in our essay.
 */
function completedLine({ scanId, body, report, essay }) {
  const pending = report?.providerPending;
  const crawled = typeof pending?.crawledText === 'string' ? pending.crawledText : null;
  const ours = typeof essay?.text === 'string' ? essay.text : null;
  const expected = Array.isArray(pending?.summary?.results) ? pending.summary.results : [];
  const tokens = Array.isArray(essay?.tokens) ? essay.tokens : [];
  const anchors = new Set();
  for (let i = 0; i + 3 <= tokens.length; i++) anchors.add(`${tokens[i].w} ${tokens[i + 1].w} ${tokens[i + 2].w}`);
  const passage = s => {
    const inRange = crawled !== null && Number.isInteger(s?.start) && Number.isInteger(s?.length) && s.start >= 0 && s.length > 0 && s.start + s.length <= crawled.length;
    if (!inRange) return { start: num(s?.start), length: num(s?.length), inRange: false, tokens: null, anchors: null, anchorsInEssay: null };
    const slice = tokenize(crawled.slice(s.start, s.start + s.length));
    let found = 0;
    for (let i = 0; i + 3 <= slice.length; i++) if (anchors.has(`${slice[i].w} ${slice[i + 1].w} ${slice[i + 2].w}`)) found++;
    return { start: s.start, length: s.length, inRange: true, tokens: slice.length, anchors: Math.max(0, slice.length - 2), anchorsInEssay: found };
  };
  const stored = pending?.results || {};
  // a result id as Copyleaks gives it (letters, digits, - and _), else its position
  const idOf = (id, i) => (typeof id === 'string' && RESULT_ID.test(id) ? id : `#${i}`);
  return { event: EVENT, stage: 'completed', kind: 'completed', scanId, known: Boolean(report), arrival: null,
    exportStage: typeof pending?.stage === 'string' ? pending.stage : null, body: bodyOf(body), shape: shapeOf(body),
    completedFlag: typeof body?.completed === 'boolean' ? body.completed : shapeOf(body?.completed),
    tasks: (Array.isArray(body?.tasks) ? body.tasks : []).slice(0, MAX_PASSAGES).map(t => ({ endpoint: endpointOf(t?.endpoint),
      httpStatusCode: num(t?.httpStatusCode), isHealthy: typeof t?.isHealthy === 'boolean' ? t.isHealthy : shapeOf(t?.isHealthy) })),
    essay: ours === null ? null : { chars: ours.length, words: tokens.length },
    crawled: { present: crawled !== null, chars: crawled === null ? null : crawled.length, words: words(crawled) },
    sameText: crawled !== null && crawled === ours, sameIgnoringWhitespace: crawled !== null && ours !== null && squeeze(crawled) === squeeze(ours),
    expectedResults: expected.length, resultsArrived: expected.filter(r => Array.isArray(stored[r.id])).length,
    arrivals: { crawled: Number(pending?.arrivals?.crawled) || 0,
      results: Object.fromEntries(expected.map((r, i) => [idOf(r.id, i), Number(pending?.arrivals?.results?.[r.id]) || 0])) },
    results: expected.map((r, i) => {
      const list = Array.isArray(stored[r.id]) ? stored[r.id] : null;
      return { id: idOf(r.id, i), passageCount: list ? list.length : null, passages: (list || []).slice(0, MAX_PASSAGES).map(passage) };
    }) };
}

module.exports = { EVENT, shapeLogOn, shapeOf, uploadLine, completedLine };
