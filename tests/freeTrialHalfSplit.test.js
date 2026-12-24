'use strict';
// The free trial's half split (freeTrialText.trialPages): page 1 is cut at the line end nearest the middle of its writing, every later
// page is locked, FREE_TRIAL_MAX_WORDS stays a hard maximum, and without enough word positions the first-part rule is kept. Invented
// words only.
const { trialPages, firstPages, unfinishedSentence } = require('../src/services/freeTrialText.service');

/**
 * A page from lines of words: line `i` sits at `top + i * step` percent of the picture, its words `height` high. `boxed(line, word)`
 * says whether a word has a box; `corners` stores {x0, y0, x1, y1} instead of {x, y, w, h}.
 */
function page(lines, { top = 10, step = 5, height = 3, boxed = () => true, corners = false } = {}) {
  let text = '';
  const words = [];
  lines.forEach((line, row) => {
    if (row) text += '\n';
    line.split(' ').forEach((word, column) => {
      if (column) text += ' ';
      const y = top + row * step, x = 5 + column * 9;
      const bbox = !boxed(row, column) ? null : corners ? { x0: x, y0: y, x1: x + 8, y1: y + height } : { x, y, w: 8, h: height };
      words.push({ text: word, sourceStart: text.length, sourceEnd: text.length + word.length, bbox });
      text += word;
    });
  });
  return { pageNumber: 1, sourceTextExact: text, words };
}
/** Line `i` (from 1): five words "L<i>a ... L<i>e", the last one ending a sentence when `ends(i)`. */
const line = (i, ends = false) => ['a', 'b', 'c', 'd', 'e'].map(letter => `L${i}${letter}`).join(' ') + (ends ? '.' : '');
const lines = (count, ends = () => false) => Array.from({ length: count }, (_, i) => line(i + 1, ends(i + 1)));
const shownText = result => result.pages.map(item => item.sourceTextExact).join('|');

describe('where page 1 is cut', () => {
  test('at the line end nearest the middle of the writing (not of the paper), when no sentence ends near it', () => {
    // 8 lines from 10 to 48 percent (the rest of the paper is empty): the middle of the writing is 29; the edge after line 4 is 29.
    const cut = trialPages([page(lines(8))], 100);
    expect(cut.rule).toBe('half');
    expect(shownText(cut)).toBe(lines(4).join('\n'));
    expect(cut.words).toEqual({ total: 40, shown: 20 });
    expect(cut.pages[0].words.map(word => word.text).at(-1)).toBe('L4e');
  });

  test('a line end that also ends a sentence wins when it is close to the middle (within a tenth of the writing\'s height)', () => {
    // Line 5 ends a sentence, but its edge (34) is 5 from the middle (29): more than a tenth of the writing's height (3.8). Line 4's wins.
    expect(shownText(trialPages([page(lines(8, i => i === 5))], 100))).toBe(lines(4, i => i === 5).join('\n'));
    // 20 lines, 4 apart (10 to 89): middle 49.5, height 79. Line 11 ends a sentence and its edge (53.5) is 4 from the middle (within 7.9);
    // line 10's edge (49.5) is nearer but would cut a sentence.
    const long = page(lines(20, i => i === 11), { step: 4 });
    const cut = trialPages([long], 300);
    expect(cut.pages[0].sourceTextExact.split('\n')).toHaveLength(11);
    expect(cut.pages[0].sourceTextExact.endsWith('L11e.')).toBe(true);
  });

  test('FREE_TRIAL_MAX_WORDS is a hard maximum: the cut moves up to the last line end within it, above the middle', () => {
    const cut = trialPages([page(lines(8))], 12);
    expect(shownText(cut)).toBe(lines(2).join('\n'));
    expect(cut.words).toEqual({ total: 40, shown: 10 });
    // Not even the first line fits: today's rule (which cuts inside it).
    expect(trialPages([page(lines(8))], 4).rule).toBe('words');
  });

  test('short writing too: one line is shown whole, of two lines the first', () => {
    expect(trialPages([page([line(1)])], 100)).toMatchObject({ rule: 'half', words: { total: 5, shown: 5 } });
    const two = trialPages([page([line(1), line(2)])], 100);
    expect([two.rule, shownText(two), two.words]).toEqual(['half', line(1), { total: 10, shown: 5 }]);
    // Three lines: the middle of the writing (10 to 23) is 16.5; the edges after line 1 (14) and line 2 (19) are as near: the higher one.
    expect(shownText(trialPages([page(lines(3))], 100))).toBe(line(1));
  });

  test('every later page is locked: its text is not kept, and its words count as locked', () => {
    const second = { ...page(lines(4)), pageNumber: 2 };
    const cut = trialPages([page(lines(6)), second], 100);
    expect(cut.pages).toHaveLength(1);
    expect(cut.words).toEqual({ total: 50, shown: 15 });
  });

  test('a page break, blank lines and paragraph gaps are not lines; both stored box shapes are read', () => {
    const spaced = page(lines(6), { corners: true });
    expect(shownText(trialPages([spaced], 100))).toBe(lines(3).join('\n'));
    const blank = { ...page(lines(6)) };
    blank.sourceTextExact = blank.sourceTextExact.replace('\nL4a', '\n\nL4a');
    blank.words = blank.words.map(word => (word.sourceStart >= blank.sourceTextExact.indexOf('L4a') - 1 ? { ...word, sourceStart: word.sourceStart + 1, sourceEnd: word.sourceEnd + 1 } : word));
    expect(trialPages([blank], 100).words.shown).toBe(15);
  });

  test('a line whose words have no box is never the cut, but the lines around it still count', () => {
    // Line 4 (the nearest to the middle of 8 lines) has no box: the cut is after line 3 or 5, whichever edge is nearer the middle.
    const cut = trialPages([page(lines(8), { boxed: row => row !== 3 })], 100);
    expect(cut.rule).toBe('half');
    expect([3, 5]).toContain(cut.pages[0].sourceTextExact.split('\n').length);
  });

  test('of two lines, the first is the cut only when it has a box; the second needs none', () => {
    // 5 of 7 words have a box (enough), but not the first line's: the blur could not be placed under it, so today's rule.
    expect(trialPages([page(['Our trip.', line(2)], { boxed: row => row === 1 })], 100).rule).toBe('words');
    const second = trialPages([page([line(1), 'The end.'], { boxed: row => row === 0 })], 100);
    expect([second.rule, shownText(second)]).toEqual(['half', line(1)]);
  });
});

describe('without enough word positions: today\'s rule', () => {
  test('fewer than 60 percent of page 1\'s words with a box: exactly the first-part rule', () => {
    const sparse = page(lines(8), { boxed: (row, column) => column < 2 }); // 40 percent
    const cut = trialPages([sparse], 12);
    const { rule, ...rest } = cut;
    expect(rule).toBe('words');
    expect(rest).toEqual(firstPages([sparse], 12));
  });
  test('60 percent is enough', () => {
    expect(trialPages([page(lines(8), { boxed: (row, column) => column < 3 })], 100).rule).toBe('half');
  });
  test('no box at all, no words, or no text', () => {
    expect(trialPages([page(lines(8), { boxed: () => false })], 100).rule).toBe('words');
    expect(trialPages([{ pageNumber: 1, sourceTextExact: 'One two three.', words: [] }], 100).rule).toBe('words');
    expect(trialPages([{ pageNumber: 1, sourceTextExact: '', words: [] }], 100).rule).toBe('words');
  });
});

describe('the unfinished last sentence', () => {
  test('where it starts and where its last word starts, only when more words follow', () => {
    expect(unfinishedSentence('She go home. We was very', 4)).toEqual({ start: 13, lastWord: 20 });
    expect(unfinishedSentence('she go home and', 4)).toEqual({ start: 0, lastWord: 12 });
    expect(unfinishedSentence('She go home.', 4)).toBeNull();
    expect(unfinishedSentence('She go home', 0)).toBeNull(); // the whole text: a missing full stop is the writer's
    expect(unfinishedSentence('', 4)).toBeNull();
    // "Mr." ends no sentence.
    expect(unfinishedSentence('We met Mr.', 3)).toEqual({ start: 0, lastWord: 7 });
  });
});
