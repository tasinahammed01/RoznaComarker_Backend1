'use strict';
// The similarity PDF's number badges, laid out by a real browser at the PDF's A4 text width: a passage shared by 1, 3 or 12 sources (a
// short one inside a sentence and a long one cut at its sentence ends). Each badge is measured on its own (not the box of its group,
// which spans two lines when the group wraps): every number shown, no badge on another badge or on a word, each badge whole on one line
// and inside the essay box. Synthetic text only; no network.
const puppeteer = require('puppeteer');
const { renderSimilarityHtml } = require('../src/services/similarity/pdfHtml');

jest.setTimeout(120000);
let browser;
beforeAll(async () => { browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] }); });
afterAll(async () => { if (browser) await browser.close(); });

const TEXT = 'The children walked to the old market by the river every Saturday morning. They bought bread, apples and cheese, then sat on the '
  + 'wall to watch the boats. Later they walked home along the long road past the mill. The next week it rained, so they stayed at home '
  + 'and read books about boats and rivers. In the spring they planted beans in the garden. The beans grew tall and the children were proud.';
const short = { start: TEXT.indexOf('bread'), end: TEXT.indexOf(', then') };
const long = { start: TEXT.indexOf('The next week'), end: TEXT.indexOf('The beans') - 1 };

function view(count) {
  const sources = Array.from({ length: count }, (_, i) => ({ sourceId: `s${i + 1}`, number: i + 1, kind: 'web', label: 'Internet source',
    percent: 10, words: 5, excluded: false, compared: true }));
  const also = sources.slice(1).map(s => s.sourceId);
  return { state: 'completed', checkedAt: '2026-12-01T10:00:00.000Z', outdated: false, overallPercent: 40, matchedWords: 30, totalWords: 75,
    text: TEXT, external: { state: 'completed', reason: null }, sources,
    highlights: [{ ...short, sourceId: 's1', alsoIn: also }, { ...long, sourceId: 's1', alsoIn: also }] };
}

async function measure(count, width) {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width, height: 1000 });
    await page.emulateMediaType('print');
    await page.setContent(renderSimilarityHtml(view(count), { generatedAt: new Date('2026-12-01T10:00:00.000Z') }));
    return await page.evaluate(() => {
      const hit = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
      const essay = document.querySelector('.essay').getBoundingClientRect();
      const words = [];
      const walk = node => {
        if (node.nodeType === 1 && node.classList.contains('nbs')) return;
        if (node.nodeType === 3) {
          for (const m of node.textContent.matchAll(/\S+/g)) {
            const r = document.createRange(); r.setStart(node, m.index); r.setEnd(node, m.index + m[0].length);
            for (const rect of r.getClientRects()) words.push({ word: m[0], rect });
          }
          return;
        }
        node.childNodes.forEach(walk);
      };
      walk(document.querySelector('.essay'));
      const marks = [...document.querySelectorAll('.essay mark')].map((m, i) => {
        const badges = [...m.querySelectorAll('.nb')].map(b => ({ n: b.textContent, rect: b.getBoundingClientRect(), pieces: b.getClientRects().length }));
        return {
          numbers: badges.map(b => b.n),
          onBadge: badges.filter((b, k) => badges.some((o, j) => j > k && hit(b.rect, o.rect))).map(b => `${i}:${b.n}`),
          onWord: badges.filter(b => words.some(w => hit(b.rect, w.rect))).map(b => `${i}:${b.n}`),
          split: badges.filter(b => b.pieces !== 1).map(b => `${i}:${b.n}`),
          outside: badges.filter(b => b.rect.left < essay.left - 0.5 || b.rect.right > essay.right + 0.5).map(b => `${i}:${b.n}`),
          lines: new Set(badges.map(b => Math.round(b.rect.top))).size
        };
      });
      return { marks, wordsOutside: words.filter(w => w.rect.right > essay.right + 0.5).map(w => w.word) };
    });
  } finally { await page.close(); }
}

describe('the PDF number badges, measured one by one at the PDF text width (703px, A4)', () => {
  for (const count of [1, 3, 12]) {
    test(`${count} source(s) on a short and a long passage: every number, no badge on a badge or a word, each whole and inside the essay`, async () => {
      const numbers = Array.from({ length: count }, (_, i) => String(i + 1));
      const { marks, wordsOutside } = await measure(count, 703);
      expect(marks.length).toBe(3);   // the short passage, and the long one cut at its sentence end (2 pieces), each with every badge
      for (const m of marks) expect(m.numbers).toEqual(numbers);
      expect(marks.flatMap(m => m.onBadge)).toEqual([]);
      expect(marks.flatMap(m => m.onWord)).toEqual([]);
      expect(marks.flatMap(m => m.split)).toEqual([]);
      expect(marks.flatMap(m => m.outside)).toEqual([]);
      expect(wordsOutside).toEqual([]);
    });
  }
  test('a narrow page (a 12-badge group wider than a line wraps between its badges): still no overlap, nothing outside', async () => {
    const { marks } = await measure(12, 220);
    expect(marks.some(m => m.lines > 1)).toBe(true);
    expect(marks.flatMap(m => [...m.onBadge, ...m.onWord, ...m.split, ...m.outside])).toEqual([]);
  });
});
