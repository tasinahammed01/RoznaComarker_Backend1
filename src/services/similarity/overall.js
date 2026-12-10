'use strict';
// The percentages of a report, computed on the server from the stored sources and exclusions on every read (never stored, never taken from a
// provider). The overall percentage is the union of matched words over the sources that are not excluded, divided by the essay's words: a
// word found in several sources counts once. Each word is credited to the highest-ranked source containing it (ranked by how many of the
// essay's words it matches, ties by source number), so the source percentages add up to the overall (before rounding).

const percentOf = (words, total) => (total > 0 ? Math.round((words * 100) / total) : 0);
const sourceNumber = id => Number(String(id).replace(/\D/gu, '')) || 0;

/**
 * sources: [{ sourceId, spans: [{ wordStart, wordEnd }], excluded, compared }], tokens: the canonical text's words.
 * Returns { totalWords, matchedWords, overallPercent, sources: [...] (ranked sources first, then the others by number), highlights }.
 * Per source: rank (its number), ownWords and ownPercent (ITS OWN matched words / the essay's words: what the teacher sees; sources may
 * overlap, so they can add up to more than the overall), words and percent (the words credited to it for the highlights: each word to the
 * highest-ranked source), sameAs (the number of the source that owns its words in the highlights, when it has no word of its own) and
 * alsoIn (the numbers of the other counted sources sharing at least one of its words). Excluded or not compared: no number or percentage.
 * highlights: [{ start, end, sourceId, alsoIn? }], one owner per word (the highest-ranked); alsoIn: the other sources sharing its words.
 */
function computeView(sources, tokens) {
  const totalWords = tokens.length;
  const list = (Array.isArray(sources) ? sources : []).map(source => {
    const own = new Set();
    for (const span of source.spans || []) {
      for (let i = Math.max(0, span.wordStart); i < Math.min(totalWords, span.wordEnd); i++) own.add(i);
    }
    return { source, own, counted: !source.excluded && source.compared !== false && own.size > 0 };
  });
  const ranked = list.filter(x => x.counted)
    .sort((a, b) => b.own.size - a.own.size || sourceNumber(a.source.sourceId) - sourceNumber(b.source.sourceId));
  const owner = new Array(totalWords).fill(null);
  const assigned = new Map();
  for (const x of ranked) {
    let count = 0;
    for (const i of x.own) if (owner[i] === null) { owner[i] = x.source.sourceId; count++; }
    assigned.set(x.source.sourceId, count);
  }
  const matchedWords = owner.filter(Boolean).length;
  const rankOf = new Map(ranked.map((x, i) => [x.source.sourceId, i + 1]));
  // which counted sources contain each word (by rank), for "also in" and "same text as"
  const holders = new Array(totalWords).fill(null).map(() => []);
  for (const x of ranked) for (const i of x.own) holders[i].push(rankOf.get(x.source.sourceId));
  const relations = (own, rank) => {
    const also = new Set();
    const ownerCount = new Map();
    for (const i of own) {
      for (const r of holders[i]) if (r !== rank) also.add(r);
      const ownerRank = rankOf.get(owner[i]);
      ownerCount.set(ownerRank, (ownerCount.get(ownerRank) || 0) + 1);
    }
    const top = [...ownerCount.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
    return { alsoIn: [...also].sort((a, b) => a - b), mainOwner: top ? top[0] : null };
  };
  const rows = list.map(({ source, own, counted }) => {
    const rank = counted ? rankOf.get(source.sourceId) : null;
    const rel = counted ? relations(own, rank) : { alsoIn: [], mainOwner: null };
    const credited = counted ? assigned.get(source.sourceId) : 0;
    return {
      sourceId: source.sourceId,
      rank,
      words: credited,
      ownWords: own.size,
      percent: counted ? percentOf(credited, totalWords) : null,
      ownPercent: counted ? percentOf(own.size, totalWords) : null,
      sameAs: counted && credited === 0 ? rel.mainOwner : null,
      alsoIn: rel.alsoIn,
      excluded: Boolean(source.excluded),
      compared: source.compared !== false
    };
  }).sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || sourceNumber(a.sourceId) - sourceNumber(b.sourceId));
  // A highlight is a run of words with the same owner. Its alsoIn lists the other counted sources containing any of its words (their source
  // ids, by rank), so the teacher's view can show every source number on the passage: no number is ever hidden by an overlap. Only present
  // when there are any; the owner, the runs and every percentage are unchanged.
  const idByRank = new Map(ranked.map((x, i) => [i + 1, x.source.sourceId]));
  const highlights = [];
  for (let i = 0; i < totalWords; i++) {
    if (!owner[i]) continue;
    let last = highlights[highlights.length - 1];
    if (last && last.sourceId === owner[i] && last.lastWord === i - 1) { last.end = tokens[i].end; last.lastWord = i; }
    else { last = { start: tokens[i].start, end: tokens[i].end, sourceId: owner[i], lastWord: i, also: new Set() }; highlights.push(last); }
    const ownerRank = rankOf.get(owner[i]);
    for (const r of holders[i]) if (r !== ownerRank) last.also.add(r);
  }
  return { totalWords, matchedWords, overallPercent: percentOf(matchedWords, totalWords), sources: rows,
    highlights: highlights.map(({ start, end, sourceId, also }) => (also.size
      ? { start, end, sourceId, alsoIn: [...also].sort((a, b) => a - b).map(r => idByRank.get(r)) } : { start, end, sourceId })) };
}

/**
 * The teacher's "exclude matches shorter than N words", applied on read like the exclusions: each source keeps only its matched runs of at
 * least N words (a stored span is one run). Returns new source objects; the stored ones are not changed. No N: the sources as they are.
 */
function withMinWords(sources, minWords) {
  const list = Array.isArray(sources) ? sources : [];
  if (!Number.isInteger(minWords)) return list;
  // runs kept together (groupWords, Copyleaks positions across a short gap) stay or go together, on their marked words only
  return list.map(source => ({ ...source, spans: (source.spans || []).filter(span => (span.groupWords ?? span.wordEnd - span.wordStart) >= minWords) }));
}

module.exports = { computeView, percentOf, withMinWords };
