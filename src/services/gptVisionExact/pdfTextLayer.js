'use strict';
// The text a typed PDF carries, page by page, for the handwriting check: a typed page is read from its own text, with no AI read.
// Only a page that cannot hold handwriting qualifies. Anything that could hide or carry handwriting sends the page to the reader as before:
//   IMAGE          a picture (a photo or scan of handwriting, also a scan with a hidden OCR text layer)
//   HIDDEN_TEXT    invisible text (scanner OCR layers)
//   ANNOTATION     any annotation except a link (ink, stamps, notes added on a tablet)
//   DRAWING        pen-like curves (handwriting drawn in a note app and saved as vector strokes)
//   TOO_FEW_WORDS  almost no text (a heading or an empty template)
// Returns [{ pageNumber, lines }] for a page that qualifies and [{ pageNumber, reason }] otherwise; [] when the file cannot be read. Never throws.
const path = require('path');

const VERSION = 'pdf-text-layer-v1';
const MIN_WORDS = 10;
const MAX_CURVES = 20;

async function analyse(buffer) {
  let document = null;
  try {
    const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
    const root = path.dirname(require.resolve('pdfjs-dist/package.json'));
    // isEvalSupported:false as everywhere else (CVE-2024-4367); no rendering here, so no canvas is needed.
    document = await pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, disableFontFace: true, verbosity: 0,
      standardFontDataUrl: path.join(root, 'standard_fonts') + path.sep }).promise;
    const { OPS } = pdfjs;
    const images = new Set([OPS.paintImageXObject, OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObject, OPS.paintInlineImageXObjectGroup,
      OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectRepeat, OPS.paintImageMaskXObjectGroup, OPS.paintSolidColorImageMask, OPS.paintJpegXObject]);
    const curves = new Set([OPS.curveTo, OPS.curveTo2, OPS.curveTo3]);
    const pages = [];
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      try { pages.push({ pageNumber, ...await readPage(page, { OPS, images, curves }) }); } finally { page.cleanup(); }
    }
    return pages;
  } catch {
    return [];
  } finally {
    if (document) await document.destroy().catch(() => {});
  }
}

async function readPage(page, { OPS, images, curves }) {
  const operators = await page.getOperatorList();
  let curveCount = 0, hidden = false;
  for (let i = 0; i < operators.fnArray.length; i += 1) {
    const fn = operators.fnArray[i];
    if (images.has(fn)) return { reason: 'IMAGE' };
    if (fn === OPS.setTextRenderingMode && [3, 7].includes(operators.argsArray[i][0])) hidden = true;
    if (fn === OPS.constructPath) curveCount += operators.argsArray[i][0].filter(op => curves.has(op)).length;
  }
  if (hidden) return { reason: 'HIDDEN_TEXT' };
  if ((await page.getAnnotations()).some(annotation => annotation.subtype !== 'Link')) return { reason: 'ANNOTATION' };
  if (curveCount > MAX_CURVES) return { reason: 'DRAWING' };
  const lines = [];
  let line = '';
  for (const item of (await page.getTextContent()).items) {
    if (typeof item.str === 'string') line += item.str;
    if (item.hasEOL) { lines.push(line); line = ''; }
  }
  lines.push(line);
  const kept = lines.map(text => text.trim()).filter(Boolean);
  if (kept.join(' ').split(/\s+/u).filter(Boolean).length < MIN_WORDS) return { reason: 'TOO_FEW_WORDS' };
  return { lines: kept };
}

module.exports = { analyse, VERSION, MIN_WORDS, MAX_CURVES };
