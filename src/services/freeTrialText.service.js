'use strict';
// The text of a free trial: how long it is, and the first part of it. Only that part is stored on the submission, so only that part can be
// corrected, scored or shown; the rest never leaves the reading that the file check made.
const { PAGE_SEPARATOR, sha } = require('../utils/sourceFidelity');

const CHARS_PER_WORD = 8; // more than ordinary writing needs (about 6 with the space), so text without spaces cannot get around a limit
const WORD = /\S+/gu;
const SENTENCE_END = /[.!?…]["'”’)\]]*$/u;
// "1." at the start of a list, an initial and these short forms are not the end of a sentence.
const NOT_AN_END = /^["'“‘([]*(?:\d+|\p{L}|mr|mrs|ms|dr|prof|st|vs|e\.g|i\.e)\.$/iu;

const measure = text => ({ words: (text.match(WORD) || []).length, characters: text.length });
/** Whether a text may be sent at all. */
function fits(text, maxWords) {
  const { words, characters } = measure(text);
  return words <= maxWords && characters <= maxWords * CHARS_PER_WORD;
}

/** The text up to the last sentence end at or before `maxWords` words, or exactly that many words when no sentence ends there. */
function firstPart(text, maxWords) {
  const total = measure(text).words;
  if (fits(text, maxWords)) return { text, total, shown: total };
  const maxEnd = maxWords * CHARS_PER_WORD;
  let wordEnd = 0, sentenceEnd = 0, count = 0;
  for (const match of text.matchAll(WORD)) {
    const end = match.index + match[0].length;
    if (count >= maxWords || end > maxEnd) break;
    count += 1; wordEnd = end;
    if (SENTENCE_END.test(match[0]) && !NOT_AN_END.test(match[0])) sentenceEnd = end;
  }
  const part = text.slice(0, sentenceEnd || wordEnd || maxEnd);
  return { text: part, total, shown: measure(part).words };
}

/** Whether a word ends a sentence ("home." yes; "Mr." and "1." no). */
const endsSentence = token => SENTENCE_END.test(token) && !NOT_AN_END.test(token);

/** The pages of a reading cut to the first part: { pages, words: { total, shown } }. A page after the cut is left out completely. */
function firstPages(pages, maxWords) {
  const full = pages.map(page => page.sourceTextExact ?? '').join(PAGE_SEPARATOR);
  const part = firstPart(full, maxWords);
  return { pages: keep(pages, part.text.length), words: { total: part.total, shown: part.shown } };
}

/** The pages up to `end` (a position in the pages' text joined by PAGE_SEPARATOR), the last one cut there; nothing after it. */
function keep(pages, end) {
  const kept = [];
  let start = 0;
  for (const page of pages) {
    if (kept.length && start >= end) break;
    const text = (page.sourceTextExact ?? '').slice(0, Math.max(0, end - start));
    // The review lists single words of the whole page (a teacher's hint): not for a trial.
    const { review: _review, ...summary } = page.sourceVerificationSummary || {};
    kept.push({ ...page, sourceTextExact: text, sourceTextSha256: sha(text), sourceVerificationSummary: summary,
      words: (page.words || []).filter(word => word.sourceEnd <= text.length) });
    start += (page.sourceTextExact ?? '').length + PAGE_SEPARATOR.length;
  }
  return kept;
}

/** The share of page 1's words that must have a place on the picture for the half split; else the first-part rule (firstPages). */
const MIN_PLACED = 0.6;
/** A line end that also ends a sentence wins when it is this close to the middle (share of the writing's height): no sentence is cut. */
const SENTENCE_WINDOW = 0.1;

const median = values => { const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2; };
/** A word's top and bottom on the picture (percent), from either stored box ({x, y, w, h} or {x0, y0, x1, y1}), or null. */
function band(word) {
  const box = word?.bbox;
  if (!box) return null;
  const [top, bottom] = 'y0' in box ? [box.y0, box.y1] : [box.y, box.y + box.h];
  return Number.isFinite(top) && Number.isFinite(bottom) && bottom > top ? { top, bottom } : null;
}

/**
 * The written lines of a page (the reading's lines that have words), in order: where each ends in the text, its place on the picture
 * (the middle of its words' tops and bottoms; null when none of its words has a box) and whether it ends a sentence. Null when fewer than
 * MIN_PLACED of the page's words have a box.
 */
function writtenLines(page) {
  const text = page.sourceTextExact ?? '';
  const words = (page.words || []).filter(word => Number.isFinite(word.sourceStart) && Number.isFinite(word.sourceEnd));
  const count = measure(text).words;
  if (!count || words.filter(band).length / Math.max(count, words.length) < MIN_PLACED) return null;
  const lines = [];
  let start = 0;
  for (const raw of text.split('\n')) {
    const end = start + raw.length;
    if (/\S/u.test(raw)) {
      const bands = words.filter(word => word.sourceStart >= start && word.sourceEnd <= end).map(band).filter(Boolean);
      lines.push({ end: start + raw.trimEnd().length, top: bands.length ? median(bands.map(b => b.top)) : null,
        bottom: bands.length ? median(bands.map(b => b.bottom)) : null, sentence: endsSentence(raw.trim().split(/\s+/u).at(-1)) });
    }
    start = end + 1;
  }
  return lines;
}

/**
 * Where the half split cuts page 1 (a position in its text), or null when it cannot (too few words placed, no line end within
 * `maxWords`): one written line, all of it; two, the first; more, the end of the line nearest the middle of the writing (from the top of
 * its first line to the bottom of its last), where a line end that also ends a sentence wins within SENTENCE_WINDOW. `maxWords` is a hard
 * maximum: the cut moves up to the last line end within it.
 */
function halfEnd(page, maxWords) {
  const lines = page && writtenLines(page), text = page?.sourceTextExact ?? '';
  if (!lines?.length) return null;
  const fitting = index => fits(text.slice(0, lines[index].end), maxWords);
  if (lines.length <= 2) return lines[0].bottom !== null && fitting(0) ? lines[0].end : null;
  const placed = lines.filter(line => line.top !== null);
  if (placed.length < 2) return null;
  const middle = (placed[0].top + placed.at(-1).bottom) / 2, height = placed.at(-1).bottom - placed[0].top;
  // The edge after a line: halfway down the gap to the next line (or the line's bottom when the next one has no place).
  const edge = index => lines[index + 1].top === null ? lines[index].bottom : (lines[index].bottom + lines[index + 1].top) / 2;
  const candidates = lines.slice(0, -1).map((_, index) => index).filter(index => lines[index].bottom !== null && fitting(index));
  if (!candidates.length) return null;
  const distance = index => Math.abs(edge(index) - middle);
  const sentences = candidates.filter(index => lines[index].sentence && distance(index) <= height * SENTENCE_WINDOW);
  const best = (sentences.length ? sentences : candidates).reduce((a, b) => (distance(b) < distance(a) ? b : a));
  return lines[best].end;
}

/**
 * The pages of a reading cut for a free trial: page 1 at the line end nearest the middle of its writing (halfEnd), every later page
 * locked; when the words cannot be placed, the first-part rule (firstPages). `{ pages, words: { total, shown }, rule: 'half' | 'words' }`.
 */
function trialPages(pages, maxWords) {
  const end = halfEnd(pages[0], maxWords);
  if (end === null) return { ...firstPages(pages, maxWords), rule: 'words' };
  const full = pages.map(page => page.sourceTextExact ?? '').join(PAGE_SEPARATOR);
  return { pages: keep(pages, end), words: { total: measure(full).words, shown: measure(full.slice(0, end)).words }, rule: 'half' };
}

/**
 * Where the last sentence of the shown text starts when the cut left it unfinished (more words follow and its last word ends no
 * sentence), or null. Its sentence-level corrections, and a punctuation mark on its last word, come from the cut, not from the writer.
 */
function unfinishedSentence(text, locked) {
  if (!locked) return null;
  const tokens = [...String(text).matchAll(WORD)];
  if (!tokens.length || endsSentence(tokens.at(-1)[0])) return null;
  const end = tokens.findLastIndex(token => endsSentence(token[0]));
  return { start: tokens[end + 1].index, lastWord: tokens.at(-1).index };
}

/** Codes about a whole sentence or more (the legend's Fragment, Run-on, and the Content and Organization groups). */
const SENTENCE_CODES = new Set(['FRAG', 'RO']), SENTENCE_GROUPS = new Set(['CONTENT', 'ORGANIZATION']);

/**
 * Whether a correction comes from the cut, not from the writer: when the cut leaves the last shown sentence unfinished, a sentence-level
 * correction that reaches into that sentence, or a punctuation mark on its last word (the missing end of the sentence). Word-level marks
 * (spelling, word choice, agreement ...) are kept on every shown word.
 */
function fromTheCut(item, unfinished) {
  if (!unfinished || !(item.endChar > unfinished.start)) return false;
  const code = String(item.symbol || '').trim().toUpperCase(), group = String(item.category || '').trim().toUpperCase();
  return SENTENCE_CODES.has(code) || SENTENCE_GROUPS.has(group) || (code === 'P' && item.endChar > unfinished.lastWord);
}

/**
 * A free trial's corrections without those the cut made, for `text` (the marked text the corrections' characters count in) of which
 * `locked` words were cut off. Used before the corrections are stored and scored, so the cut never lowers a score.
 */
function withoutCutMarks(corrections, text, locked) {
  const unfinished = unfinishedSentence(text, locked);
  return unfinished ? corrections.filter(item => !fromTheCut(item, unfinished)) : corrections;
}

module.exports = { fits, firstPart, firstPages, trialPages, unfinishedSentence, endsSentence, fromTheCut, withoutCutMarks };
