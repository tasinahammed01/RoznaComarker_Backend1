'use strict';
// Generated test files for typed and handwritten essays. Made-up text only; nothing here comes from a real student.
const sharp = require('sharp');
const { PDFDocument, StandardFonts, PDFName, TextRenderingMode, setTextRenderingMode, rgb } = require('pdf-lib');

const TYPED_LINES = [
  'Rivers have shaped the towns that grow beside them for centuries.',
  'A new bridge would help families reach the market and the school.',
  'However, the bridge would also bring more traffic into the old square.',
  'In my opinion the town should build it, but slow the cars near the school.'
];
const HANDWRITTEN_LINES = ['My favourit place is the river bank.', 'I go there with my frends after school.'];

/** Pen-like strokes: many short curves, as a photo of handwriting would show. */
function strokes(width, height, seed = 1) {
  let d = '';
  for (let row = 0; row < 12; row += 1) {
    let x = 60, y = 90 + row * ((height - 160) / 12);
    d += `M ${x} ${y} `;
    for (let i = 0; i < 18; i += 1) {
      const n = (seed * 31 + row * 17 + i * 7) % 23;
      d += `C ${x + 8} ${y - 14 - n % 9} ${x + 18} ${y + 10 + n % 7} ${x + 30} ${y + (n % 5) - 2} `;
      x += 30 + (n % 6);
      if (x > width - 80) break;
    }
  }
  return d;
}

/** A photo-like page of handwriting (grey paper, ink strokes). */
async function handwrittenPng({ width = 1000, height = 1300, seed = 1, format = 'png' } = {}) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#f4f1ea"/>
    <path d="${strokes(width, height, seed)}" stroke="#1c2a6b" stroke-width="3" fill="none" stroke-linecap="round"/></svg>`;
  const image = sharp(Buffer.from(svg));
  return format === 'jpeg' ? image.jpeg({ quality: 90 }).toBuffer() : image.png().toBuffer();
}

/** A typed page as an image: a scan of a printed essay (png/jpeg), or a phone screenshot. */
async function typedImage({ format = 'png', screenshot = false, lines = TYPED_LINES, blank = false } = {}) {
  const width = screenshot ? 1170 : 1240, height = screenshot ? 2532 : 1754;
  const text = blank ? '' : lines.map((line, i) => `<text x="80" y="${(screenshot ? 260 : 160) + i * 44}" font-family="Arial" font-size="${screenshot ? 34 : 26}" fill="#111">${line}</text>`).join('');
  const bar = screenshot ? '<rect width="100%" height="120" fill="#e8e8ed"/><text x="50" y="80" font-family="Arial" font-size="40">9:41</text>' : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#fff"/>${bar}${text}</svg>`;
  const image = sharp(Buffer.from(svg));
  return format === 'jpeg' ? image.jpeg({ quality: 92 }).toBuffer() : image.png().toBuffer();
}

/** A typed page with handwriting on it: only a short name at the top (name: true), or a handwritten answer under a typed heading. */
async function typedWithHandwritingImage({ name = false } = {}) {
  const width = 1240, height = 1754;
  const typed = name ? TYPED_LINES : ['Worksheet 3: Rivers and towns', 'Write your answer below in full sentences.'];
  const text = typed.map((line, i) => `<text x="80" y="${240 + i * 44}" font-family="Arial" font-size="26" fill="#111">${line}</text>`).join('');
  const pen = name ? `<path d="M 80 140 C 90 110 110 160 125 130 C 140 100 150 160 170 135 C 185 115 200 150 215 130" stroke="#1c2a6b" stroke-width="3" fill="none"/>`
    : `<g transform="translate(0 420)"><path d="${strokes(width, height - 500, 9)}" stroke="#1c2a6b" stroke-width="3" fill="none" stroke-linecap="round"/></g>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#fff"/>${text}${pen}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}
const typedWithNameImage = () => typedWithHandwritingImage({ name: true });

async function pdf(build) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  await build(doc, font);
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
const write = (page, font, lines, top = 780) => lines.forEach((line, i) => page.drawText(line, { x: 60, y: top - i * 22, size: 13, font, color: rgb(0, 0, 0) }));

/** A typed essay saved as PDF (one page per entry of `pages`). */
const typedPdf = ({ pages = [TYPED_LINES], title = 'The River Bridge' } = {}) => pdf(async (doc, font) => {
  for (const lines of pages) { const page = doc.addPage([595, 842]); write(page, font, [title, ...lines]); }
});

/** A photo of handwriting placed in a PDF (no text). */
const photoPdf = async ({ seed = 2 } = {}) => {
  const png = await handwrittenPng({ seed });
  return pdf(async doc => { const page = doc.addPage([595, 842]); const image = await doc.embedPng(png); page.drawImage(image, { x: 0, y: 0, width: 595, height: 842 }); });
};

/** A scanned handwritten page with a hidden OCR text layer (as scanner apps add). */
const scannedPdf = async () => {
  const png = await handwrittenPng({ seed: 3 });
  return pdf(async (doc, font) => {
    const page = doc.addPage([595, 842]); page.drawImage(await doc.embedPng(png), { x: 0, y: 0, width: 595, height: 842 });
    page.pushOperators(setTextRenderingMode(TextRenderingMode.Invisible));
    write(page, font, [...HANDWRITTEN_LINES, 'and some more words the scanner guessed from the handwriting on this page']);
    page.pushOperators(setTextRenderingMode(TextRenderingMode.Fill));
  });
};

/** A printed worksheet (typed questions) with the student's handwriting photographed onto it. */
const worksheetPdf = async () => {
  const png = await handwrittenPng({ seed: 4, height: 700 });
  return pdf(async (doc, font) => {
    const page = doc.addPage([595, 842]);
    write(page, font, ['Worksheet 3: Rivers and towns', 'Question 1. Describe a river you know and explain why towns grow beside rivers.',
      'Question 2. Would you build a new bridge? Give two reasons for your answer in full sentences.']);
    page.drawImage(await doc.embedPng(png), { x: 40, y: 60, width: 515, height: 560 });
  });
};

/** A typed essay with handwriting added on a tablet as an ink annotation. */
const inkAnnotatedPdf = () => pdf(async (doc, font) => {
  const page = doc.addPage([595, 842]); write(page, font, ['The River Bridge', ...TYPED_LINES]);
  const ink = doc.context.obj({ Type: 'Annot', Subtype: 'Ink', Rect: [50, 100, 400, 300], C: [0, 0, 1], InkList: [[60, 120, 90, 160, 130, 140, 170, 190]] });
  page.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(ink)]));
});

/** A note-app page: a short printed header and handwriting drawn as vector pen strokes. */
const vectorHandwritingPdf = () => pdf(async (doc, font) => {
  const page = doc.addPage([595, 842]);
  write(page, font, ['English homework, written with a stylus on the class tablet for this week']);
  page.drawSvgPath(strokes(595, 760, 5), { x: 0, y: 800, borderColor: rgb(0.1, 0.1, 0.4), borderWidth: 1.5 });
});

/** Two pages: a typed page, then a photo of handwriting. */
const mixedPdf = async () => {
  const png = await handwrittenPng({ seed: 6 });
  return pdf(async (doc, font) => {
    write(doc.addPage([595, 842]), font, ['The River Bridge', ...TYPED_LINES]);
    doc.addPage([595, 842]).drawImage(await doc.embedPng(png), { x: 0, y: 0, width: 595, height: 842 });
  });
};

/** A typed page with only a few words (a blank template with a heading). */
const headingOnlyPdf = () => pdf(async (doc, font) => { write(doc.addPage([595, 842]), font, ['Essay', 'Name:']); });

module.exports = { TYPED_LINES, HANDWRITTEN_LINES, handwrittenPng, typedImage, typedPdf, photoPdf, scannedPdf, worksheetPdf, inkAnnotatedPdf,
  vectorHandwritingPdf, mixedPdf, headingOnlyPdf, typedWithHandwritingImage, typedWithNameImage };
