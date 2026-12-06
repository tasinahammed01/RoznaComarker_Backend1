'use strict';
// Locating a web page's matched text on a handwritten (transcribed) essay whose copy has reading errors. Invented text only (no student
// writing, no real website). The exact 5-word method finds nothing when an error falls every few words; the conservative fuzzy alignment
// (external sources only) starts from three exact words in a row and accepts a near-identical word, a split word, or one substituted /
// inserted / dropped word only when the next words match again. Unrelated text never matches.
const { tokenize } = require('../src/services/similarity/normalize');
const { locateFragments, mapForeignSpans, nearWord } = require('../src/services/similarity/locate');
const { resolveSources } = require('../src/services/similarity/provider');
const { readSettings } = require('../src/services/similarity/policy');

const settings = readSettings({}).settings;
// What the (invented) web page says
const PAGE = 'In an age where social media shapes every part of daily life many young people find it wonderful to share their thoughts online '
  + 'but they also become addictive to the constant attention and approval of strangers';
// The essay's transcript of a copy of it: reading errors every few words (swapped letters, a split word, a wrong word, a dropped letter)
const ESSAY = 'In an are where social meida shapes evry part of dialy life many young people find it wonder ful to share their thougths online '
  + 'but they also become addictives to the constant atention and approval of strangers';
const covered = spans => spans.reduce((n, s) => n + (s.wordEnd - s.wordStart), 0);
const words = text => tokenize(text).length;

describe('nearWord: near-identical words only', () => {
  test.each([['meida', 'media'], ['midea', 'media'], ['evry', 'every'], ['dialy', 'daily'], ['thougths', 'thoughts'], ['addictives', 'addictive'],
    ['atention', 'attention'], ['peple', 'people']])('%s ~ %s', (a, b) => { expect(nearWord(a, b)).toBe(true); });
  test.each([['there', 'these'], ['form', 'from'], ['are', 'age'], ['cat', 'car'], ['media', 'medal'], ['mouse', 'house'], ['addicted', 'addictives'],
    ['their', 'other'], ['abcdefgh', 'abcdzyxh'], ['reading', 'beading'], ['lighter', 'fighter'], ['plan2026', 'plan2025']])('%s is not near %s',
    (a, b) => { expect(nearWord(a, b)).toBe(false); });
});

describe('locateFragments on a transcribed copy', () => {
  const t = tokenize(ESSAY);
  test('the exact method finds nothing (the bug): every 8-word run is broken by an error', () => {
    expect(locateFragments([PAGE], ESSAY, t, { minWords: 8 })).toEqual([]);
  });
  test('fuzzy: the whole copied passage is one span, misspelt, split and substituted words included', () => {
    const spans = locateFragments([PAGE], ESSAY, t, { minWords: 8, fuzzy: true });
    expect(spans).toEqual([{ wordStart: 0, wordEnd: t.length, start: 0, end: ESSAY.length }]);
    expect(covered(spans)).toBe(words(ESSAY));
  });
  test('an extra word in the essay, or a word the essay dropped, is bridged once', () => {
    const extra = ESSAY.replace('share their', 'share all their');
    const dropped = ESSAY.replace('the constant', 'constant');
    const droppedNearEnd = ESSAY.replace('approval of strangers', 'approval strangers');   // no exact anchor after the gap
    const extraNearEnd = ESSAY.replace('approval of strangers', 'approval of all strangers');
    const runTogether = ESSAY.replace('online but they', 'online butthey');   // two words read as one
    for (const text of [extra, dropped, droppedNearEnd, extraNearEnd, runTogether]) {
      const tk = tokenize(text);
      expect(covered(locateFragments([PAGE], text, tk, { minWords: 8, fuzzy: true }))).toBe(tk.length);
    }
  });
  test('the copied passage inside other writing: only the copied words are marked', () => {
    const text = `My own opening sentence talks about my school garden today. ${ESSAY}. Then I write about my weekend with my family and my dog.`;
    const tk = tokenize(text);
    const spans = locateFragments([PAGE], text, tk, { minWords: 8, fuzzy: true });
    expect(spans).toHaveLength(1);
    expect(tk.slice(spans[0].wordStart, spans[0].wordEnd).map(x => x.w)).toEqual(tokenize(ESSAY).map(x => x.w));
  });
  test('blocked words (quotes, the task brief) still split the span, and each part must reach the minimum', () => {
    const blocked = new Array(t.length).fill(false);
    for (let i = 10; i < 14; i++) blocked[i] = true;
    const spans = locateFragments([PAGE], ESSAY, t, { minWords: 8, fuzzy: true, blocked });
    expect(spans.every(s => s.wordEnd <= 10 || s.wordStart >= 14)).toBe(true);
    expect(covered(spans)).toBe(t.length - 4);
  });
  test('a span never crosses a page break', () => {
    const half = ESSAY.split(' ');
    const paged = `${half.slice(0, 18).join(' ')}\n\f\n${half.slice(18).join(' ')}`;
    const tk = tokenize(paged);
    const spans = locateFragments([PAGE], paged, tk, { minWords: 8, fuzzy: true });
    for (const s of spans) expect(tk[s.wordStart].page).toBe(tk[s.wordEnd - 1].page);
  });
});

describe('false positives: unrelated or loosely similar text never matches', () => {
  const opts = { minWords: 8, fuzzy: true };
  test('near-identical words with no three exact words in a row: nothing', () => {
    const fragment = 'these form shapes evry dialy peple thougths atention addictives';
    const text = 'there from shapez every daily people thoughts attention addictive';
    expect(locateFragments([fragment], text, tokenize(text), opts)).toEqual([]);
  });
  test('a common three-word phrase followed by different writing: nothing', () => {
    const fragment = 'at the end of the day the council voted to close the harbour bridge for repairs';
    const text = 'at the end of the story my grandmother baked bread and we walked to the river';
    expect(locateFragments([fragment], text, tokenize(text), opts)).toEqual([]);
  });
  test('alternating wrong words after an anchor stop the alignment (one gap at a time, then the words must match again)', () => {
    const fragment = 'the old lighthouse keeper rowed a small boat across the grey bay every winter morning';
    const text = 'the old lighthouse keeper sang a tiny song across a green hill every summer evening';
    expect(locateFragments([fragment], text, tokenize(text), opts)).toEqual([]);
  });
  test('near-identical words separated by different words after an anchor: the alignment stops at the first one', () => {
    const fragment = 'the old lighthouse keeper rowed across the harbour every morning before breakfast with his brother';
    const text = 'the old lighthouse keeper rowedd quickly beside harbourr slowly mornings during breakfasts beside his sister';
    expect(locateFragments([fragment], text, tokenize(text), opts)).toEqual([]);
  });
  test('a one-word gap followed only by near-identical words (no exact word) is not bridged', () => {
    const fragment = 'the old lighthouse keeper rowed across distant harbours yesterday morning';
    const text = 'the old lighthouse keeper sang acros distent harbours yesterday morning';
    expect(locateFragments([fragment], text, tokenize(text), opts)).toEqual([]);
  });
  test('a near-identical word is counted only when the word after it matches again', () => {
    const fragment = 'the old lighthouse keeper and his son rowed across the grey bay';
    const text = 'the old lighthouse keeper and his son rowedd slowly the green hill';
    expect(locateFragments([fragment], text, tokenize(text), opts)).toEqual([]);
  });
  test('the same essay against another invented page about the same topic: nothing', () => {
    const other = 'Teenagers who spend hours on their screens often report feeling tired anxious and distracted during lessons and at home';
    expect(locateFragments([other], ESSAY, tokenize(ESSAY), opts)).toEqual([]);
  });
});

test('cost: a 2,500-word repetitive essay against ten 2,500-word repetitive fragments finishes quickly', () => {
  const loop = (n, typo) => Array.from({ length: n }, (_, i) => (typo && i % 7 === 3 ? 'catt' : ['the', 'cat', 'sat', 'on', 'mat'][i % 5])).join(' ');
  const essay = loop(2500, true);
  const started = Date.now();
  const spans = locateFragments(Array(10).fill(loop(2500, false)), essay, tokenize(essay), { minWords: 8, fuzzy: true });
  expect(Date.now() - started).toBeLessThan(10000);
  expect(spans.length).toBeGreaterThan(0);
});

describe('only external sources use it, and the counters', () => {
  test('resolveSources: a Copyscape-style fragment on the transcribed copy is compared, with counters (numbers only)', () => {
    const stats = {};
    const out = resolveSources({ resultCount: 2, sources: [
      { kind: 'web', title: 'P', url: 'https://example.test/p', viewUrl: null, compared: true, matchedWords: 34, fragments: [PAGE], passages: null },
      { kind: 'web', title: 'Q', url: 'https://example.test/q', viewUrl: null, compared: false, matchedWords: 9, fragments: null, passages: null }] },
    { text: ESSAY, tokens: tokenize(ESSAY), blocked: null, settings, stats });
    expect(out[0].compared).toBe(true);
    expect(covered(out[0].spans)).toBe(words(ESSAY));
    expect(out[1].compared).toBe(false);
    expect(stats).toEqual({ returned: 2, withText: 1, fragments: 1, runsLocated: 1, runsBelowMin: 0, wordsLocated: words(ESSAY), fuzzyWords: expect.any(Number),
      passagesKept: 0, passagesDropped: 0, passagesDirect: 0, passagesSearched: 0, wordsMarked: words(ESSAY), wordsBlocked: 0, blockedQuote: 0, blockedBrief: 0,
      blockedCommon: 0 });
    expect(stats.fuzzyWords).toBeGreaterThan(0);
    expect(stats.fuzzyWords).toBeLessThan(words(ESSAY));
  });
  test('a run below the minimum is counted as such', () => {
    const stats = {};
    const tk = tokenize(ESSAY);
    locateFragments(['share their thoughts online but they'], ESSAY, tk, { minWords: 8, fuzzy: true, stats });
    expect(stats).toMatchObject({ runsLocated: 0, runsBelowMin: 1, wordsLocated: 0 });
  });
  test('without fuzzy (the default) the behaviour is unchanged', () => {
    const exact = 'one two three four five six seven eight nine ten';
    const tk = tokenize(exact);
    expect(locateFragments([exact], exact, tk, { minWords: 8 })).toEqual([{ wordStart: 0, wordEnd: 10, start: 0, end: exact.length }]);
    expect(mapForeignSpans(PAGE, [{ start: 0, length: PAGE.length }], ESSAY, tokenize(ESSAY), { minWords: 8 })).toEqual([]);
  });
  test('positions (Copyleaks): the passages kept and dropped by the bounds check on the crawled text are counted, across sources', () => {
    const stats = {};
    const inside = { start: 0, length: PAGE.length };
    const out = resolveSources({ foreignText: PAGE, sources: [
      { kind: 'web', title: 'P', url: 'https://example.test/p', compared: true, matchedWords: 34, fragments: null,
        passages: [inside, { start: PAGE.length - 3, length: 4 }, { start: -1, length: 3 }, { start: 2, length: 0 }, { start: 1.5, length: 2 }] },
      { kind: 'web', title: 'Q', url: 'https://example.test/q', compared: true, matchedWords: 9, fragments: null,
        passages: [{ start: PAGE.length, length: 1 }, { start: 0, length: PAGE.length }] }] },
    { text: ESSAY, tokens: tokenize(ESSAY), blocked: null, settings, stats });
    expect(stats).toMatchObject({ withText: 2, fragments: 7, passagesKept: 2, passagesDropped: 5 });
    expect(covered(out[0].spans)).toBe(words(ESSAY));
    // every passage outside the text (e.g. an empty crawled text): all dropped, nothing placed
    const none = {};
    resolveSources({ foreignText: '', sources: [{ kind: 'web', title: 'P', url: 'https://example.test/p', compared: true, matchedWords: 34, fragments: null,
      passages: [inside, inside] }] }, { text: ESSAY, tokens: tokenize(ESSAY), blocked: null, settings, stats: none });
    expect(none).toMatchObject({ passagesKept: 0, passagesDropped: 2, runsLocated: 0, runsBelowMin: 0 });
    // the same text as ours (direct snapping) counts the same way
    const same = {};
    mapForeignSpans(ESSAY, [{ start: 0, length: ESSAY.length }, { start: 0, length: ESSAY.length + 1 }], ESSAY, tokenize(ESSAY), { minWords: 8, stats: same });
    expect(same).toMatchObject({ passagesKept: 1, passagesDropped: 1, runsLocated: 1 });
  });
  test('a different copy with positions (Copyleaks) also gets the fuzzy alignment from resolveSources', () => {
    const out = resolveSources({ foreignText: PAGE, sources: [{ kind: 'web', title: 'P', url: 'https://example.test/p', compared: true, matchedWords: 34,
      passages: [{ start: 0, length: PAGE.length }], fragments: null }] }, { text: ESSAY, tokens: tokenize(ESSAY), blocked: null, settings });
    expect(covered(out[0].spans)).toBe(words(ESSAY));
  });
});
