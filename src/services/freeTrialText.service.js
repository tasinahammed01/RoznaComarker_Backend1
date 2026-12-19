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

/** The pages of a reading cut to the first part: { pages, words: { total, shown } }. A page after the cut is left out completely. */
function firstPages(pages, maxWords) {
  const full = pages.map(page => page.sourceTextExact ?? '').join(PAGE_SEPARATOR);
  const part = firstPart(full, maxWords), end = part.text.length, kept = [];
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
  return { pages: kept, words: { total: part.total, shown: part.shown } };
}

module.exports = { fits, firstPart, firstPages };
