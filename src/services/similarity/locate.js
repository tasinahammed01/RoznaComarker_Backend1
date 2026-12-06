'use strict';
// Turning what a provider returns into spans on OUR canonical text. A provider without positions (Copyscape) gives matched text: it is located
// by its 5-word sequences. A provider with positions on its own copy of the text (Copyleaks' crawled version) is used directly when that copy
// is our text, and otherwise its passages are located the same way. Either way the result is word runs snapped to whole words.
//
// fuzzy (external sources only; the comparison between Rubrilo essays stays exact): a handwritten essay's transcript has reading errors
// ("meida", "wonder ful"), and an error every few words leaves no exact 8-word run. The matched text is then also aligned word by word,
// starting only from three exact words in a row. From there it accepts, one at a time, a near-identical word (nearWord), a word split in two
// or two words joined, or one substituted, inserted or dropped word, and only when the next two words match again (at least one exactly).
// Every accepted essay word is marked; blocked words and the minimum run length then apply exactly as for the exact method.
const { tokenize } = require('./normalize');
const { shingleHashes, matchRuns } = require('./fingerprints');

const toSpans = (runs, tokens) => runs.map(run => ({ wordStart: run.wordStart, wordEnd: run.wordEnd,
  start: tokens[run.wordStart].start, end: tokens[run.wordEnd - 1].end, ...(run.groupWords ? { groupWords: run.groupWords } : {}) }));

const LETTERS = /^\p{L}+$/u;
const ANCHOR = 3;

/** How two different words differ, when it is one small edit: insdel | sub | transpose | swap2 (two letters one apart swapped) | null. */
function editKind(a, b) {
  if (a.length === b.length) {
    const diff = [];
    for (let i = 0; i < a.length && diff.length <= 2; i++) if (a[i] !== b[i]) diff.push(i);
    if (diff.length === 1) return 'sub';
    if (diff.length === 2 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]]) {
      return diff[1] - diff[0] === 1 ? 'transpose' : diff[1] - diff[0] === 2 ? 'swap2' : null;
    }
    return null;
  }
  if (Math.abs(a.length - b.length) !== 1) return null;
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && long[i] === short[i]) i++;
  return long.slice(i + 1) === short.slice(i) ? 'insdel' : null;
}

/**
 * Near-identical words (a reading error, not a different word): letters only, same first letter, and one small edit: a missing or extra
 * letter (4+ letters), two neighbouring letters swapped or two letters one apart swapped (5+), one letter changed (6+). Short words
 * ("are"/"age", "form"/"from", "there"/"these") are never near: those are left to the one-word gap, which needs the next words to match.
 */
function nearWord(a, b) {
  if (a === b) return true;
  if (typeof a !== 'string' || typeof b !== 'string' || !LETTERS.test(a) || !LETTERS.test(b) || a[0] !== b[0]) return false;
  const shortest = Math.min(a.length, b.length);
  switch (editKind(a, b)) {
    case 'insdel': return shortest >= 4;
    case 'transpose': case 'swap2': return shortest >= 5;
    case 'sub': return shortest >= 6;
    default: return false;
  }
}

/** Walks from essay word i and fragment word j in direction d (+1 / -1), returning the essay words it accepts. */
function extend(E, F, i, j, d, page) {
  const inE = k => k >= 0 && k < E.length && E[k].page === page;
  const inF = k => k >= 0 && k < F.length;
  const joined = (x, y) => (d > 0 ? x + y : y + x);
  // after a near-identical, split or joined word (the word itself is evidence): the next pair exact, or near with the one after it exact
  const resumes = (a, b) => {
    if (!inE(a) || !inF(b)) return false;
    if (E[a].w === F[b].w) return true;
    return nearWord(E[a].w, F[b].w) && inE(a + d) && inF(b + d) && E[a + d].w === F[b + d].w;
  };
  // after a blind one-word gap: the next two pairs each exact or near, at least one exact; one pair left: it must be exact; none left: refused
  const settles = (a, b) => {
    let exact = 0;
    let seen = 0;
    for (let k = 0; k < 2 && inE(a + k * d) && inF(b + k * d); k++) {
      const x = E[a + k * d].w;
      const y = F[b + k * d].w;
      if (x === y) exact++;
      else if (!nearWord(x, y)) return false;
      seen++;
    }
    return seen === 2 ? exact >= 1 : seen === 1 && exact === 1;
  };
  const out = [];
  while (inE(i) && inF(j)) {
    const e = E[i].w;
    const f = F[j].w;
    if (e === f) { out.push(i); i += d; j += d; continue; }
    const steps = [];
    if (nearWord(e, f)) steps.push([[i], i + d, j + d, resumes]);
    if (inE(i + d) && joined(e, E[i + d].w) === f) steps.push([[i, i + d], i + 2 * d, j + d, resumes]);   // "wonder ful" in the essay
    if (inF(j + d) && joined(f, F[j + d].w) === e) steps.push([[i], i + d, j + 2 * d, resumes]);          // two words run together in the essay
    steps.push([[i], i + d, j + d, settles]);   // one word read wrongly ("are" for "age")
    steps.push([[i], i + d, j, settles]);       // one extra word in the essay
    steps.push([[], i, j + d, settles]);        // one word missing from the essay
    const step = steps.find(([, a, b, check]) => check(a, b));
    if (!step) break;
    out.push(...step[0]);
    [, i, j] = step;
  }
  return out;
}

/** Marks every essay word a fragment aligns to (fuzzy alignment from exact 3-word anchors). */
function markFuzzy(E, F, marked) {
  if (F.length < ANCHOR || E.length < ANCHOR) return;
  const key = (T, k) => `${T[k].w} ${T[k + 1].w} ${T[k + 2].w}`;
  const anchors = new Map();
  for (let j = 0; j + ANCHOR <= F.length; j++) {
    const k = key(F, j);
    if (!anchors.has(k)) anchors.set(k, []);
    anchors.get(k).push(j);
  }
  const done = new Uint8Array(E.length);
  for (let i = 0; i + ANCHOR <= E.length; i++) {
    if (done[i] || E[i].page !== E[i + ANCHOR - 1].page) continue;
    for (const j of anchors.get(key(E, i)) || []) {
      const page = E[i].page;
      const accepted = [i, i + 1, i + 2, ...extend(E, F, i + ANCHOR, j + ANCHOR, 1, page), ...extend(E, F, i - 1, j - 1, -1, page)];
      for (const k of accepted) { marked[k] = true; done[k] = 1; }
    }
  }
}

/**
 * Word runs of marked words (blocked words split a run); each kept run reaches minWords. Counts go to stats when given. bridge (Copyleaks'
 * own positions only): runs separated by up to that many unmarked, unblocked words form a group, kept when the group's MARKED words reach
 * minWords. The runs stay separate (the gap words are never part of a run, so never highlighted or counted); a group of several runs puts
 * its marked word count on each of them (groupWords), so the teacher's own minimum later keeps or drops them together.
 */
function keptRuns(marked, { minWords, blocked = null, reasons = null, stats = null, exact = null, bridge = 0 }) {
  if (stats) {
    for (const key of ['runsLocated', 'runsBelowMin', 'wordsLocated', 'fuzzyWords', 'wordsMarked', 'wordsBlocked', 'blockedQuote', 'blockedBrief', 'blockedCommon']) {
      stats[key] = stats[key] || 0;
    }
    // before the runs: the words marked, and those an exclusion removes (once in all, and under each of its reasons)
    for (let k = 0; k < marked.length; k++) {
      if (!marked[k]) continue;
      stats.wordsMarked++;
      if (blocked?.[k]) stats.wordsBlocked++;
      if (reasons?.quote?.[k]) stats.blockedQuote++;
      if (reasons?.brief?.[k]) stats.blockedBrief++;
      if (reasons?.common?.[k]) stats.blockedCommon++;
    }
  }
  const groups = [];
  for (let i = 0; i < marked.length;) {
    if (!marked[i] || blocked?.[i]) { i++; continue; }
    let j = i;
    while (j < marked.length && marked[j] && !blocked?.[j]) j++;
    const last = groups[groups.length - 1]?.[groups[groups.length - 1].length - 1];
    let joins = Boolean(last) && i - last.wordEnd <= bridge;
    for (let k = last ? last.wordEnd : i; joins && k < i; k++) if (blocked?.[k]) joins = false;
    if (joins) groups[groups.length - 1].push({ wordStart: i, wordEnd: j });
    else groups.push([{ wordStart: i, wordEnd: j }]);
    i = j;
  }
  const runs = [];
  for (const group of groups) {
    const words = group.reduce((sum, run) => sum + run.wordEnd - run.wordStart, 0);
    if (words >= minWords) runs.push(...(group.length > 1 ? group.map(run => ({ ...run, groupWords: words })) : group));
    else if (stats) stats.runsBelowMin = (stats.runsBelowMin || 0) + group.length;
  }
  if (stats) {
    stats.runsLocated = (stats.runsLocated || 0) + runs.length;
    for (const run of runs) {
      stats.wordsLocated = (stats.wordsLocated || 0) + run.wordEnd - run.wordStart;
      if (exact) for (let k = run.wordStart; k < run.wordEnd; k++) if (!exact[k]) stats.fuzzyWords = (stats.fuzzyWords || 0) + 1;
    }
  }
  return runs;
}

/**
 * Spans of the canonical text matching any of the fragments (pieces joined by an ellipsis need no split: a sequence across the joint is not in
 * the essay). fuzzy: also the conservative word alignment above (external sources). stats: counters added to (numbers only).
 */
function locateFragments(fragments, text, tokens, { minWords, blocked = null, reasons = null, fuzzy = false, stats = null }) {
  const list = (Array.isArray(fragments) ? fragments : []).map(fragment => tokenize(String(fragment || ''))).filter(f => f.length);
  const shared = new Set();
  for (const fragment of list) for (const hash of shingleHashes(fragment)) if (hash !== null) shared.add(hash);
  if (!fuzzy) {
    if (!shared.size) return [];
    if (!stats) return toSpans(matchRuns(shingleHashes(tokens), shared, { minWords, blocked }), tokens);
  }
  const exact = new Array(tokens.length).fill(false);
  if (shared.size) for (const run of matchRuns(shingleHashes(tokens), shared, { minWords: 1 })) for (let k = run.wordStart; k < run.wordEnd; k++) exact[k] = true;
  const marked = [...exact];
  if (fuzzy) for (const fragment of list) markFuzzy(tokens, fragment, marked);
  return toSpans(keptRuns(marked, { minWords, blocked, reasons, stats, exact: fuzzy ? exact : null }), tokens);
}

/** Merges overlapping or touching word runs. */
function mergeRuns(runs) {
  const sorted = [...runs].sort((a, b) => a.wordStart - b.wordStart);
  const out = [];
  for (const run of sorted) {
    const last = out[out.length - 1];
    if (last && run.wordStart <= last.wordEnd) last.wordEnd = Math.max(last.wordEnd, run.wordEnd);
    else out.push({ ...run });
  }
  return out;
}

/**
 * foreignSpans: [{ start, length }] in characters on foreignText. Same text as ours: each span is snapped to the words it touches. A different
 * copy: the passages are cut from foreignText and located (fuzzy when asked; never bridged). Spans outside the text are ignored. Returns spans on
 * the canonical text.
 */
function mapForeignSpans(foreignText, foreignSpans, text, tokens, { minWords, blocked = null, reasons = null, fuzzy = false, stats = null, bridge = 0 }) {
  const list = Array.isArray(foreignSpans) ? foreignSpans : [];
  const valid = list.filter(s => Number.isInteger(s?.start) && Number.isInteger(s?.length)
    && s.start >= 0 && s.length > 0 && typeof foreignText === 'string' && s.start + s.length <= foreignText.length);
  // the passages this bounds check keeps and drops (a passage outside the foreign text, e.g. an empty one, places nothing)
  if (stats) {
    stats.passagesKept = (stats.passagesKept || 0) + valid.length;
    stats.passagesDropped = (stats.passagesDropped || 0) + list.length - valid.length;
  }
  if (!valid.length) return [];
  // the branch the kept passages take: direct (the foreign text is ours) or searched for in our text
  const direct = foreignText === text;
  if (stats) {
    stats.passagesDirect = (stats.passagesDirect || 0) + (direct ? valid.length : 0);
    stats.passagesSearched = (stats.passagesSearched || 0) + (direct ? 0 : valid.length);
  }
  if (!direct) {
    return locateFragments(valid.map(s => foreignText.slice(s.start, s.start + s.length)), text, tokens, { minWords, blocked, reasons, fuzzy, stats });
  }
  const runs = [];
  for (const s of valid) {
    const end = s.start + s.length;
    let a = -1;
    let b = -1;
    tokens.forEach((token, i) => { if (token.end > s.start && token.start < end) { if (a < 0) a = i; b = i + 1; } });
    if (a >= 0) runs.push({ wordStart: a, wordEnd: b });
  }
  const marked = new Array(tokens.length).fill(false);
  for (const run of mergeRuns(runs)) for (let k = run.wordStart; k < run.wordEnd; k++) marked[k] = true;
  // blocked words split a run; each part (or its group of runs across a short unmarked gap, bridge) must still reach the minimum
  return toSpans(keptRuns(marked, { minWords, blocked, reasons, stats, bridge }), tokens);
}

module.exports = { locateFragments, mapForeignSpans, mergeRuns, nearWord };
