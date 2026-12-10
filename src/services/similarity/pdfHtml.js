'use strict';
// The teacher-only similarity PDF as HTML, built from the same view the page shows (views.js), so the saved exclusions and the server's
// percentages apply. Every text is escaped. Each highlight starts with its source number as text (colour is never the only signal); each
// source shows its type (origin) and the settings in use (quotes, the shortest match counted) are stated. No provider
// name appears (the PDF may be shared). The renderer waits for window.__REPORT_READY__. It opens with the Rubrilo logo (the same file the
// feedback PDF embeds, read once, so rendering never needs the network) and a details block: student, class, teacher and assignment
// (display names only; never an email or an id; the controller decides the values).
const fs = require('fs');
const path = require('path');

const LOGO_DATA_URI = `data:image/png;base64,${fs.readFileSync(path.join(__dirname, '..', '..', 'pdf', 'assets', 'rubrilo-logo-horizontal-fullcolor@512w.png')).toString('base64')}`;
const NOT_AVAILABLE = 'Not available';
// Ten distinct hues, each at least 7.9:1 with the text colour; from source 11 on they repeat (the number is always shown, and the repeat is
// drawn with a dashed, then dotted, underline). The same list as the teacher page (frontend utils/similarity-display.ts SIMILARITY_COLORS).
const COLORS = Object.freeze(['#f5b8b8', '#f5d6b8', '#f1ea9d', '#ccf5b8', '#b8f5d1', '#b8f5f5', '#b8d6f5', '#bdb8f5', '#e0b8f5', '#f5b8e0']);
const cycleOf = number => Math.floor((Math.max(1, number) - 1) / COLORS.length);
const UNDERLINE = ['solid', 'dashed', 'dotted'];
const escapeHtml = value => String(value ?? '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
  .replace(/"/gu, '&quot;').replace(/'/gu, '&#39;');
const colorOf = number => COLORS[(Math.max(1, number) - 1) % COLORS.length];
/** The source type under its name: the same words as the teacher page (frontend utils/similarity-display.ts ORIGIN_TEXT). */
const ORIGIN_TEXT = Object.freeze({ web: 'Web', repository: 'Academic or repository', own_class: 'Rubrilo essay', same_student: 'Same student, another assignment',
  other_class: 'Another class', removed: '' });
const typeOf = s => { const text = ORIGIN_TEXT[s.origin] || ''; return text && text !== s.label ? text : ''; };
const pct = value => `${value}%`;
const dateOf = value => { const d = new Date(value); return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10); };

/**
 * Display only: a single line break (the handwriting's line ends) becomes a space of the same length; a paragraph break (a blank line, also
 * with spaces or a carriage return on it) and the page separator stay. Same length, so the highlight offsets are unchanged. The same rule as
 * the teacher page (frontend utils/similarity-display.ts flowText).
 */
function flowText(text) {
  const t = typeof text === 'string' ? text : '';
  const out = t.split('');
  const blank = c => c === ' ' || c === '\t' || c === '\r';
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== '\n') continue;
    let j = i - 1; while (j >= 0 && blank(t[j])) j--;
    let k = i + 1; while (k < t.length && blank(t[k])) k++;
    if ((j >= 0 && t[j] === '\n') || (k < t.length && t[k] === '\n')) continue;
    out[i] = ' ';
    if (i > 0 && t[i - 1] === '\r') out[i - 1] = ' ';
  }
  return out.join('');
}

/** A source number as a badge in its colour (the list uses the same badge). */
const numberBadge = n => `<span class="nb" style="background:${colorOf(n)}">${n}</span>`;

/**
 * A passage cut at its sentence and paragraph ends, so that every piece starts with its source numbers (a long match never shows colour
 * alone): [[start, end], ...] on the same text, the spaces between pieces left out. A sentence ends at . ! or ? (and any closing quote or
 * bracket) before a space; a paragraph at a line break. The same rule as the teacher page (frontend similarity-display.ts passagePieces).
 */
function passagePieces(text, start, end) {
  const out = [];
  let from = start;
  for (let i = start; i < end; i++) {
    let stop = -1;
    if (text[i] === '\n') stop = i;
    else if ('.!?'.includes(text[i])) {
      let k = i + 1;
      while (k < end && '"\'\u2019\u201d)]'.includes(text[k])) k++;
      if (k < end && /\s/.test(text[k])) stop = k;
    }
    if (stop < 0) continue;
    if (text.slice(from, stop).trim()) out.push([from, stop]);
    let j = stop;
    while (j < end && /\s/.test(text[j])) j++;
    from = j;
    i = j - 1;
  }
  if (from < end && text.slice(from, end).trim()) out.push([from, end]);
  return out.length ? out : [[start, end]];
}

/**
 * The essay with its highlights. A passage is coloured by its owner (the source with the most matching words) and starts with the owner's
 * badge, then the badges of every other source that also matches part of it (highlight.alsoIn, by rank): an overlap never hides a number.
 * A long passage is cut at its sentence and paragraph ends (passagePieces): every piece starts with the same badges.
 */
function essayHtml(view, numberOf) {
  const text = flowText(String(view.text || ''));
  let out = '';
  let at = 0;
  for (const h of (view.highlights || []).slice().sort((a, b) => a.start - b.start)) {
    const n = numberOf.get(h.sourceId);
    if (!n || h.start < at || h.end > text.length) continue;
    const also = (Array.isArray(h.alsoIn) ? h.alsoIn : []).map(id => numberOf.get(id)).filter(Boolean);
    const badges = `<span class="nbs">${[n, ...also].map(numberBadge).join('')}</span>`;
    for (const [a, b] of passagePieces(text, h.start, h.end)) {
      out += escapeHtml(text.slice(at, a));
      out += `<mark class="m${n}" style="background:${colorOf(n)};border-bottom-style:${UNDERLINE[Math.min(cycleOf(n), 2)]}">${badges}${escapeHtml(text.slice(a, b))}</mark>`;
      at = b;
    }
    at = h.end;
  }
  return (out + escapeHtml(text.slice(at))).replace(/\f/gu, '').replace(/\n/gu, '<br>');
}

// the same words as the teacher page (frontend similarity-display.ts NOT_COMPARED_TEXT)
const NOT_COMPARED_TEXT = Object.freeze({ excluded_quotes: 'Matched text excluded: inside quotation marks',
  excluded_assignment_material: 'Matched text excluded: from the assignment material' });
const notComparedOf = s => (!s.compared && Object.prototype.hasOwnProperty.call(NOT_COMPARED_TEXT, s.notComparedReason) ? NOT_COMPARED_TEXT[s.notComparedReason] : '');
const sourceLine = s => `<li data-number="${s.number ?? ''}"><span class="badge" style="background:${s.number ? colorOf(s.number) : '#eee'}">${s.number ?? '&ndash;'}</span>`
  + ` <b>${escapeHtml(s.label)}</b>${s.title ? ` &middot; ${escapeHtml(s.title)}` : ''}${typeOf(s) ? ` <span class="type">${escapeHtml(typeOf(s))}</span>` : ''}${Number.isInteger(s.sameAs) ? ` <span class="same">same text as source ${s.sameAs}</span>` : ''}${notComparedOf(s) ? ` <span class="type">${escapeHtml(notComparedOf(s))}</span>` : ''}${s.url ? `<br><span class="url">${escapeHtml(s.url)}</span>` : ''}`
  + `<span class="pct">${s.percent === null || s.percent === undefined ? '' : pct(s.percent)}</span></li>`;

const detail = value => { const text = String(value ?? '').trim(); return text || NOT_AVAILABLE; };
function detailsHtml(details) {
  if (!details) return '';
  const rows = [['Student', details.student], ['Class', details.className], ['Teacher', details.teacher], ['Assignment', details.assignment]];
  return `<dl class="details">${rows.map(([label, value]) => `<div><dt>${label}</dt><dd>${escapeHtml(detail(value))}</dd></div>`).join('')}</dl>`;
}

/**
 * view: the teacher view of a completed (or expired) report. { generatedAt, title, details: { student, className, teacher, assignment } }
 * -> a whole HTML document. With details, the assignment is in the details block and not repeated in the date line.
 */
function renderSimilarityHtml(view, { generatedAt = new Date(), title = '', details = null } = {}) {
  const sources = view.sources || [];
  const counted = sources.filter(s => s.number);
  const numberOf = new Map(counted.map(s => [s.sourceId, s.number]));
  const notCompared = sources.filter(s => !s.excluded && !s.compared);
  const excluded = sources.filter(s => s.excluded);
  const notes = [];
  if (view.outdated) notes.push('The essay changed after this check. Run a new check for an up-to-date report.');
  if (view.state === 'expired' || view.external?.state === 'expired') notes.push('The internet check did not finish; this report shows the comparison with other Rubrilo essays only.');
  if (view.external?.state === 'failed') notes.push('The internet check could not be completed; this report shows the comparison with other Rubrilo essays only.');
  const set = view.settings;
  const settingsLine = set && Number.isInteger(set.viewMinMatchWords ?? set.minMatchWords)
    ? `<p class="meta settings">Quotes ${set.excludeQuotes ? 'excluded' : 'included'}. Matches shorter than ${escapeHtml(set.viewMinMatchWords ?? set.minMatchWords)} words are not counted.</p>` : '';
  const list = (heading, items) => (items.length ? `<h2>${heading}</h2><ul class="sources">${items.map(sourceLine).join('')}</ul>` : '');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Similarity Report</title><style>
@page { size: A4 portrait; margin: 18mm 12mm 16mm; }
body { font: 10pt/1.5 Arial, sans-serif; color: #1d2a33; }
h1 { font-size: 16pt; margin: 0 0 2mm; } h2 { font-size: 11pt; margin: 6mm 0 2mm; }
.overall { font-size: 28pt; font-weight: bold; color: #087f83; } .meta { color: #5a6b77; font-size: 9pt; }
.note { background: #fff6e0; border: 1px solid #f0d9a0; padding: 2mm 3mm; margin: 2mm 0; }
ul.sources { list-style: none; padding: 0; margin: 0; } ul.sources li { padding: 1.5mm 0; border-bottom: 1px solid #e6ecef; position: relative; padding-right: 16mm; }
.badge { display: inline-block; min-width: 5mm; text-align: center; border-radius: 1mm; font-weight: bold; border: 1px solid #9aa9b3; }
.same { color: #5a6b77; font-size: 8pt; } .pct { position: absolute; right: 0; top: 1.5mm; font-weight: bold; } .url { color: #5a6b77; font-size: 8pt; word-break: break-all; }
.essay { border: 1px solid #dfe6ea; padding: 4mm; white-space: normal; } mark { border-bottom: 1px solid #6b7b86; }
.nbs { margin-right: 0.8mm; } .nb { display: inline-block; min-width: 3.4mm; padding: 0 0.6mm; margin-right: 0.4mm; text-align: center; border-radius: 0.8mm;
  border: 1px solid #5f6f7a; font-size: 6.5pt; font-weight: bold; line-height: 1.25; vertical-align: 0.4mm; color: #17233d; }
.type { display: block; color: #5a6b77; font-size: 8pt; }
.brand { margin: 0 0 4mm; } .brand img { display: block; height: 11mm; width: auto; }
dl.details { display: grid; grid-template-columns: repeat(2, 1fr); gap: 1.5mm 6mm; margin: 2mm 0 3mm; } dl.details div { min-width: 0; }
dl.details dt { color: #5a6b77; font-size: 8pt; text-transform: uppercase; letter-spacing: 0.04em; } dl.details dd { margin: 0; font-weight: bold; overflow-wrap: anywhere; }
</style></head><body>
<header class="brand"><img src="${LOGO_DATA_URI}" width="512" height="164" alt="Rubrilo"></header>
<h1>Similarity Report</h1>
${detailsHtml(details)}
<div class="meta">${title && !details ? `${escapeHtml(title)} &middot; ` : ''}Checked ${escapeHtml(dateOf(view.checkedAt))} &middot; Generated ${escapeHtml(dateOf(generatedAt))}</div>
<p><span class="overall">${pct(view.overallPercent)}</span> of the essay matches other text (${escapeHtml(view.matchedWords)} of ${escapeHtml(view.totalWords)} words; each word counted once).</p>
<p class="meta">Overall counts each word once; sources can overlap. Each source's percentage is its own match.</p>
${settingsLine}
${notes.map(n => `<div class="note">${escapeHtml(n)}</div>`).join('')}
${counted.length ? list('Sources', counted) : '<p>No matching text was found.</p>'}
${list('Found but not compared', notCompared)}
${list('Excluded by the teacher', excluded)}
<h2>Essay</h2>
<p class="meta overlap">Each passage starts with the number of its source. Where sources overlap, the passage takes the colour of the source with the most matching words, and the numbers after it are the other sources with the same words.</p>
<div class="essay">${essayHtml(view, numberOf)}</div>
<p class="meta">Similarity shows where words match other text. It is not, on its own, evidence of copying: check each match and its source.</p>
<script>window.__REPORT_READY__ = true;</script>
</body></html>`;
}

module.exports = { renderSimilarityHtml, escapeHtml, flowText, passagePieces };
