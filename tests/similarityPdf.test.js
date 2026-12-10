'use strict';
// The teacher-only similarity PDF: built from the same view as the page (the saved exclusions apply), every text escaped, numbered
// highlights (colour is never the only signal), no provider name, and the route (owner only, a report needed). One real render.
process.env.JWT_SECRET = 'similarity-pdf-secret';
process.env.NODE_ENV = 'test';
const fs = require('fs');
const request = require('supertest');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const check = require('../src/services/similarity/check.service');
const internal = require('../src/services/similarity/internal.service');
const { renderSimilarityHtml } = require('../src/services/similarity/pdfHtml');
const { words, classWithEssay, student, essay } = require('./helpers/similarityFixtures');
const Submission = require('../src/models/Submission');

jest.setTimeout(300000);
let app;
beforeAll(async () => { await connectInMemoryMongo(); app = require('../src/app'); });
afterAll(async () => { delete process.env.SIMILARITY_ENABLED; delete process.env.ENABLE_TEST_PDF_HTTP; await disconnectInMemoryMongo(); });
beforeEach(async () => { await clearDatabase(); process.env.SIMILARITY_ENABLED = 'true'; delete process.env.ENABLE_TEST_PDF_HTTP; jest.restoreAllMocks(); });

const VIEW = {
  state: 'completed', checkedAt: '2026-11-27T10:00:00.000Z', outdated: false, overallPercent: 30, matchedWords: 3, totalWords: 10,
  text: 'one <script>two</script> three & four five six seven eight nine ten',
  external: { state: 'completed', reason: null }, audit: { provider: 'copyleaks', units: 1, costUsd: 0.05, resultCount: 2 },
  highlights: [{ start: 0, end: 3, sourceId: 's1' }, { start: 4, end: 24, sourceId: 's2' }],
  sources: [
    { sourceId: 's1', number: 1, kind: 'web', label: 'Internet source', title: 'A <b>page</b>', url: 'https://example.test/p?a=1&b=2', percent: 20, words: 2, excluded: false, compared: true },
    { sourceId: 's2', number: 2, kind: 'internal', label: 'Another submission in Rubrilo', percent: 10, words: 1, excluded: false, compared: true },
    { sourceId: 's3', number: null, kind: 'web', label: 'Internet source', title: 'Not compared', url: 'https://example.test/n', percent: null, words: 0, excluded: false, compared: false, approxWords: 9 },
    { sourceId: 's4', number: null, kind: 'repository', label: 'Published or institutional source', percent: null, words: 0, excluded: true, compared: true }]
};

describe('flowText and the essay in the PDF: lines flow as paragraphs', () => {
  const { flowText } = require('../src/services/similarity/pdfHtml');
  test('a single line break becomes a space of the same length; paragraph breaks and the page separator stay', () => {
    const text = 'one two\nthree\r\nfour\n\nfive\n \nsix\n\n\f\n\nseven';
    const out = flowText(text);
    expect(out).toBe('one two three  four\n\nfive\n \nsix\n\n\f\n\nseven');
    expect(out.length).toBe(text.length);
    expect(flowText(null)).toBe('');
  });
  test('the PDF essay has no line break inside a paragraph, keeps the paragraph break, and highlights the same words', () => {
    const view = { ...VIEW, text: 'one two\nthree four\n\nfive six', highlights: [{ start: 4, end: 13, sourceId: 's1' }] };
    const html = renderSimilarityHtml(view, { generatedAt: new Date() });
    const essay = html.slice(html.indexOf('<div class="essay">'), html.indexOf('</div>', html.indexOf('<div class="essay">')));
    expect(essay).toContain('one <mark class="m1" style="background:#f5b8b8;border-bottom-style:solid"><span class="nbs"><span class="nb" style="background:#f5b8b8">1</span></span>two three</mark> four<br><br>five six');
  });
});

describe('renderSimilarityHtml', () => {
  const html = renderSimilarityHtml(VIEW, { generatedAt: new Date('2026-11-27T12:00:00Z'), title: 'Essay <1>' });
  test('escapes every text: the essay, titles, URLs and the assignment title', () => {
    expect(html).not.toContain('<script>two');
    expect(html).toContain('&lt;script&gt;two&lt;/script&gt;');
    expect(html).toContain('three &amp; four');
    expect(html).toContain('A &lt;b&gt;page&lt;/b&gt;');
    expect(html).toContain('https://example.test/p?a=1&amp;b=2');
    expect(html).toContain('Essay &lt;1&gt;');
  });
  test('the overall percentage, the numbered sources, the found-but-not-compared and the excluded lists', () => {
    expect(html).toContain('30%');
    expect(html).toMatch(/data-number="1"[^>]*>[\s\S]*?Internet source[\s\S]*?20%/);
    expect(html).toMatch(/data-number="2"[^>]*>[\s\S]*?Another submission in Rubrilo[\s\S]*?10%/);
    expect(html).toMatch(/Found but not compared[\s\S]*Not compared/);
    expect(html).toMatch(/Excluded by the teacher[\s\S]*Published or institutional source/);
  });
  test('each highlight carries its source number as text, at the start of the passage (not only a colour)', () => {
    expect(html).toMatch(/<mark class="m1"[^>]*><span class="nbs"><span class="nb"[^>]*>1<\/span><\/span>one<\/mark>/);
    expect(html).toMatch(/<mark class="m2"[^>]*><span class="nbs"><span class="nb"[^>]*>2<\/span><\/span>&lt;script&gt;two&lt;\/script&gt;<\/mark>/);
  });
  test('overlap: the passage takes the owner\'s colour and shows the owner\'s number first, then every other source sharing its words', () => {
    const out = renderSimilarityHtml({ ...VIEW, highlights: [{ start: 0, end: 3, sourceId: 's1', alsoIn: ['s2'] }] }, { generatedAt: new Date() });
    expect(out).toMatch(/<mark class="m1" style="background:#f5b8b8;[^"]*"><span class="nbs"><span class="nb" style="background:#f5b8b8">1<\/span><span class="nb" style="background:#f5d6b8">2<\/span><\/span>one<\/mark>/);
    expect(out).toContain('Where sources overlap, the passage takes the colour of the source with the most matching words');
  });
  test('an alsoIn source with no number (not counted) is not shown as a badge', () => {
    const out = renderSimilarityHtml({ ...VIEW, highlights: [{ start: 0, end: 3, sourceId: 's1', alsoIn: ['s4', 'nope'] }] }, { generatedAt: new Date() });
    expect(out).toMatch(/<span class="nbs"><span class="nb"[^>]*>1<\/span><\/span>one/);
  });
  test('a long passage: every sentence and paragraph starts with the same badges (colour is never alone), the words unchanged', () => {
    const text = 'Alpha one. Beta two? "Gamma three." Delta\n\nEpsilon four';
    const out = renderSimilarityHtml({ ...VIEW, text, highlights: [{ start: 0, end: text.length, sourceId: 's1', alsoIn: ['s2'] }] }, { generatedAt: new Date() });
    const essay = out.slice(out.indexOf('<div class="essay">'), out.indexOf('</div>', out.indexOf('<div class="essay">')));
    const marks = essay.match(/<mark[^>]*>[\s\S]*?<\/mark>/g);
    expect(marks.map(m => m.replace(/<span class="nbs">[\s\S]*?<\/span><\/span>/, '').replace(/<[^>]+>/g, '')))
      .toEqual(['Alpha one.', 'Beta two?', '&quot;Gamma three.&quot;', 'Delta', 'Epsilon four']);
    for (const m of marks) expect(m).toMatch(/<span class="nbs"><span class="nb"[^>]*>1<\/span><span class="nb"[^>]*>2<\/span><\/span>/);
    expect(essay.replace(/<span class="nbs">[\s\S]*?<\/span><\/span>/g, '').replace(/<br>/g, '\n').replace(/<[^>]+>/g, '')).toBe(text.replace(/"/g, '&quot;'));
  });
  test('passagePieces: sentence ends (with closing quotes) and line breaks; spaces left out; never empty', () => {
    const { passagePieces } = require('../src/services/similarity/pdfHtml');
    const t = 'One. "Two!" Three\n\nFour e.g. five';
    expect(passagePieces(t, 0, t.length).map(([a, b]) => t.slice(a, b))).toEqual(['One.', '"Two!"', 'Three', 'Four e.g.', 'five']);
    expect(passagePieces('a. b', 0, 2)).toEqual([[0, 2]]);
    expect(passagePieces('   ', 0, 3)).toEqual([[0, 3]]);
    expect(passagePieces('x 3.5 y', 0, 7)).toEqual([[0, 7]]);
  });
  test('more than 10 sources: colours repeat from source 11, the number and a different underline tell them apart', () => {
    const sources = Array.from({ length: 12 }, (_, i) => ({ sourceId: 'x' + (i + 1), number: i + 1, kind: 'web', label: 'Internet source', percent: 1, words: 1, excluded: false, compared: true }));
    const text = Array.from({ length: 12 }, (_, i) => 'w' + (i + 1)).join(' ');
    let at = 0; const highlights = [];
    text.split(' ').forEach((w, i) => { highlights.push({ start: at, end: at + w.length, sourceId: 'x' + (i + 1) }); at += w.length + 1; });
    const out = renderSimilarityHtml({ ...VIEW, text, sources, highlights }, { generatedAt: new Date() });
    expect(out).toMatch(/<mark class="m1" style="background:#f5b8b8;border-bottom-style:solid">/);
    expect(out).toMatch(/<mark class="m11" style="background:#f5b8b8;border-bottom-style:dashed">[\s\S]*?>11<\/span>/);
    expect(out).toMatch(/<mark class="m12" style="background:#f5d6b8;border-bottom-style:dashed">[\s\S]*?>12<\/span>/);
  });
  test('a highlight of a source that does not count (no number) is not marked', () => {
    const out = renderSimilarityHtml({ ...VIEW, highlights: [{ start: 0, end: 3, sourceId: 's4' }] }, { generatedAt: new Date() });
    expect(out).not.toContain('<mark');
  });
  test('never a provider name; signals readiness for the renderer', () => {
    expect(html).not.toMatch(/copyleaks|copyscape/i);
    expect(html).toContain('window.__REPORT_READY__ = true');
  });
  test('an outdated report says so; a report without matches says no matching text', () => {
    expect(renderSimilarityHtml({ ...VIEW, outdated: true }, { generatedAt: new Date() })).toContain('The essay changed after this check');
    expect(renderSimilarityHtml({ ...VIEW, sources: [], highlights: [], overallPercent: 0, matchedWords: 0 }, { generatedAt: new Date() }))
      .toContain('No matching text was found');
  });
});

describe('GET /api/similarity/submissions/:id/pdf', () => {
  async function scene() {
    const a = await classWithEssay({ label: 'a' });
    const sa = await student(a.klass, 'sa');
    const sb = await student(a.klass, 'sb');
    const shared = words('s', 20);
    const mine = await essay({ ...a, studentUser: sa.user, text: `${words('a', 30)} ${shared}` });
    const other = await essay({ ...a, studentUser: sb.user, text: `${words('b', 10)} ${shared}` });
    await internal.indexSubmission(other._id);
    return { a, mine, teacher: a.teacher };
  }
  const pdf = (s, token) => request(app).get(`/api/similarity/submissions/${s.mine._id}/pdf`).set('Authorization', `Bearer ${token}`);

  test('404 for another teacher; 409 before a check; the generator gets the saved exclusions', async () => {
    const s = await scene();
    const other = await classWithEssay({ label: 'o' });
    expect((await pdf(s, other.teacher.token)).status).toBe(404);
    expect((await pdf(s, s.teacher.token)).status).toBe(409);
    await request(app).post(`/api/similarity/submissions/${s.mine._id}/checks`).set('Authorization', `Bearer ${s.teacher.token}`).set('Idempotency-Key', 'k1').send({});
    await check.runQueued({ env: process.env });
    process.env.ENABLE_TEST_PDF_HTTP = 'true';
    const generator = require('../src/modules/assignmentReportPdfGenerator');
    const seen = [];
    jest.spyOn(generator, 'generateAssignmentReportPdf').mockImplementation(async (html, outputPath, options) => {
      seen.push({ html, options }); await fs.promises.writeFile(outputPath, Buffer.from('%PDF-1.4 fake')); return { path: outputPath, pageCount: 1 };
    });
    const first = await pdf(s, s.teacher.token);
    expect(first.status).toBe(200);
    expect(first.headers['content-type']).toBe('application/pdf');
    expect(first.headers['content-disposition']).toMatch(/^attachment; filename="similarity-report-\d{4}-\d{2}-\d{2}\.pdf"$/);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(seen[0].html).toContain('<mark class="m1"');
    expect(seen[0].options.headerTitle).toBe('Similarity Report');
    const view = (await request(app).get(`/api/similarity/submissions/${s.mine._id}`).set('Authorization', `Bearer ${s.teacher.token}`)).body.data;
    await request(app).patch(`/api/similarity/submissions/${s.mine._id}/sources/s1`).set('Authorization', `Bearer ${s.teacher.token}`)
      .send({ excluded: true, revision: view.revision, requestId: 'x1' });
    await pdf(s, s.teacher.token);
    expect(seen[1].html).not.toContain('<mark class="m1"');
    expect(seen[1].html).toMatch(/Excluded by the teacher/);
  });

  test('a real render: a PDF whose text has the overall percentage', async () => {
    const s = await scene();
    await request(app).post(`/api/similarity/submissions/${s.mine._id}/checks`).set('Authorization', `Bearer ${s.teacher.token}`).set('Idempotency-Key', 'k2').send({});
    await check.runQueued({ env: process.env });
    process.env.ENABLE_TEST_PDF_HTTP = 'true';
    const res = await pdf(s, s.teacher.token).buffer(true).parse((r, cb) => { const c = []; r.on('data', d => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); });
    expect(res.status).toBe(200);
    const text = (await require('pdf-parse')(res.body)).text.replace(/\s+/g, ' ');
    expect(text).toContain('40%');
    expect(text).toContain('Another submission in Rubrilo');
  });
});

describe('the PDF: each source\'s own percentage, the overall line and its note', () => {
  const OVERLAP = { ...VIEW, overallPercent: 30, matchedWords: 3, totalWords: 10,
    highlights: [{ start: 0, end: 3, sourceId: 's1' }],
    sources: [
      { sourceId: 's1', number: 1, kind: 'internal', label: 'Another submission in Rubrilo', percent: 30, words: 3, excluded: false, compared: true, sameAs: null, alsoIn: [2] },
      { sourceId: 's2', number: 2, kind: 'internal', label: 'Another submission in Rubrilo', percent: 20, words: 2, excluded: false, compared: true, sameAs: 1, alsoIn: [1] }] };
  const html = renderSimilarityHtml(OVERLAP, { generatedAt: new Date() });
  test('every counted source with its own percentage (they may add up to more than the overall), and the note', () => {
    expect(html).toContain('Overall counts each word once; sources can overlap.');
    expect(html).toMatch(/data-number="1"[\s\S]*?30%/);
    expect(html).toMatch(/data-number="2"[\s\S]*?same text as source 1[\s\S]*?20%/);
  });
  test('another teacher\'s essay: only its label and percentage, never a name, text or id', () => {
    expect(html).not.toMatch(/refSubmissionId|refTeacherId|"open"|studentId/);
    const line = html.slice(html.indexOf('<li data-number="2"'), html.indexOf('</li>', html.indexOf('<li data-number="2"')));
    expect(line.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).toBe('2 Another submission in Rubrilo same text as source 1 20%');
  });
});

describe('the PDF: the source type line and the settings in use', () => {
  const line = (html, n) => { const at = html.indexOf(`<li data-number="${n}"`); return html.slice(at, html.indexOf('</li>', at)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); };
  const ORIGINS = { ...VIEW, sources: [
    { sourceId: 's1', number: 1, kind: 'web', origin: 'web', label: 'Internet source', title: 'A page', percent: 20, words: 2, excluded: false, compared: true },
    { sourceId: 's2', number: 2, kind: 'repository', origin: 'repository', label: 'Published or institutional source', percent: 10, words: 1, excluded: false, compared: true },
    { sourceId: 's3', number: 3, kind: 'internal', origin: 'own_class', label: 'Another submission in Rubrilo', percent: 10, words: 1, excluded: false, compared: true },
    { sourceId: 's4', number: 4, kind: 'internal', origin: 'other_class', label: 'Another submission in Rubrilo', percent: 10, words: 1, excluded: false, compared: true },
    { sourceId: 's5', number: 5, kind: 'internal', origin: 'same_student', label: 'Same student, another assignment', percent: 10, words: 1, excluded: false, compared: true },
    { sourceId: 's6', number: 6, kind: 'internal', origin: 'removed', label: 'A submission that was removed', percent: 10, words: 1, excluded: false, compared: true }] };
  const html = renderSimilarityHtml(ORIGINS, { generatedAt: new Date() });
  test('each source shows its type under its name, the same words as the page; never twice, nothing for a removed essay', () => {
    expect(line(html, 1)).toBe('1 Internet source &middot; A page Web 20%');
    expect(line(html, 2)).toBe('2 Published or institutional source Academic or repository 10%');
    expect(line(html, 3)).toBe('3 Another submission in Rubrilo Rubrilo essay 10%');
    expect(line(html, 4)).toBe('4 Another submission in Rubrilo Another class 10%');
    expect(line(html, 5)).toBe('5 Same student, another assignment 10%');
    expect(line(html, 6)).toBe('6 A submission that was removed 10%');
    expect(html).toContain('<span class="type">Rubrilo essay</span>');
  });
  test('the settings in use: quotes, and the shortest match counted (the teacher\'s raised minimum)', () => {
    const at = view => renderSimilarityHtml(view, { generatedAt: new Date() });
    expect(at({ ...VIEW, settings: { excludeQuotes: true, minMatchWords: 8, viewMinMatchWords: 8 } }))
      .toContain('<p class="meta settings">Quotes excluded. Matches shorter than 8 words are not counted.</p>');
    expect(at({ ...VIEW, settings: { excludeQuotes: false, minMatchWords: 8, viewMinMatchWords: 15 } }))
      .toContain('<p class="meta settings">Quotes included. Matches shorter than 15 words are not counted.</p>');
    expect(at(VIEW)).not.toContain('class="meta settings"');
  });
  test('the badge sits before the words in the flow (inline, with its own space): it never covers the text', () => {
    expect(html).toMatch(/\.nbs \{[^}]*margin-right: 0\.8mm[^}]*\}/);
    expect(html).not.toMatch(/\.nbs? \{[^}]*position: absolute/);
  });
});

describe('the PDF follows the teacher\'s minimum (route)', () => {
  test('raising N changes the PDF like the page: fewer highlights, and the setting line', async () => {
    const a = await classWithEssay({ label: 'm' });
    const sa = await student(a.klass, 'ma');
    const sb = await student(a.klass, 'mb');
    const mine = await essay({ ...a, studentUser: sa.user, text: `${words('a', 30)} ${words('s', 20)} ${words('a', 10, 30)} ${words('t', 10)}` });
    const other = await essay({ ...a, studentUser: sb.user, text: `${words('b', 10)} ${words('s', 20)} ${words('c', 4)} ${words('t', 10)}` });
    await internal.indexSubmission(other._id);
    const auth = { Authorization: `Bearer ${a.teacher.token}` };
    await request(app).post(`/api/similarity/submissions/${mine._id}/checks`).set(auth).set('Idempotency-Key', 'km').send({});
    await check.runQueued({ env: process.env });
    process.env.ENABLE_TEST_PDF_HTTP = 'true';
    const generator = require('../src/modules/assignmentReportPdfGenerator');
    const seen = [];
    jest.spyOn(generator, 'generateAssignmentReportPdf').mockImplementation(async (html, outputPath) => {
      seen.push(html); await fs.promises.writeFile(outputPath, Buffer.from('%PDF-1.4 fake')); return { path: outputPath, pageCount: 1 };
    });
    await request(app).get(`/api/similarity/submissions/${mine._id}/pdf`).set(auth);
    const view = (await request(app).get(`/api/similarity/submissions/${mine._id}`).set(auth)).body.data;
    expect(view.overallPercent).toBe(43);   // 30 of 70 words: the runs of 20 and 10
    await request(app).post(`/api/similarity/submissions/${mine._id}/sources/settings`).set(auth).send({ minMatchWords: 15, revision: view.revision, requestId: 'pm' });
    await request(app).get(`/api/similarity/submissions/${mine._id}/pdf`).set(auth);
    expect(seen[0]).toContain('43%');
    expect(seen[0]).toContain('Matches shorter than 8 words are not counted.');
    expect(seen[1]).toContain('29%');       // only the run of 20 counts
    expect(seen[1]).toContain('Matches shorter than 15 words are not counted.');
    expect((seen[0].match(/<mark /g) || []).length).toBe(2);
    expect((seen[1].match(/<mark /g) || []).length).toBe(1);
  });
});

describe('the PDF: the Rubrilo logo and the details block (student, class, teacher, assignment)', () => {
  const LOGO = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'pdf', 'assets', 'rubrilo-logo-horizontal-fullcolor@512w.png')).toString('base64');
  const detailsOf = html => { const at = html.indexOf('<dl class="details">'); return html.slice(at, html.indexOf('</dl>', at)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); };
  const withoutLogo = html => html.replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/u, 'LOGO');
  test('the same logo file as the feedback PDF, embedded (no network), with alt text', () => {
    const html = renderSimilarityHtml(VIEW, { generatedAt: new Date(), details: { student: 'S', className: 'C', teacher: 'T', assignment: 'A' } });
    expect(html).toContain(`<img src="data:image/png;base64,${LOGO}" width="512" height="164" alt="Rubrilo">`);
    expect(detailsOf(html)).toBe('Student S Class C Teacher T Assignment A');
  });
  test('every value is escaped; a missing value reads "Not available"', () => {
    const html = renderSimilarityHtml(VIEW, { generatedAt: new Date(), details: { student: '<b>Al</b>', className: '', teacher: null, assignment: 'Essay & <1>' } });
    expect(html).toContain('&lt;b&gt;Al&lt;/b&gt;');
    expect(detailsOf(html)).toBe('Student &lt;b&gt;Al&lt;/b&gt; Class Not available Teacher Not available Assignment Essay &amp; &lt;1&gt;');
  });

  async function rendered(submission, teacherToken) {
    await request(app).post(`/api/similarity/submissions/${submission._id}/checks`).set('Authorization', `Bearer ${teacherToken}`)
      .set('Idempotency-Key', `k-${Math.random()}`).send({});
    await check.runQueued({ env: process.env });
    process.env.ENABLE_TEST_PDF_HTTP = 'true';
    const generator = require('../src/modules/assignmentReportPdfGenerator');
    const seen = [];
    jest.spyOn(generator, 'generateAssignmentReportPdf').mockImplementation(async (html, outputPath) => {
      seen.push(html); await fs.promises.writeFile(outputPath, Buffer.from('%PDF-1.4 fake')); return { path: outputPath, pageCount: 1 };
    });
    expect((await request(app).get(`/api/similarity/submissions/${submission._id}/pdf`).set('Authorization', `Bearer ${teacherToken}`)).status).toBe(200);
    return seen[0];
  }
  const noIdentifiers = html => {
    const text = withoutLogo(html);
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.-]+/u);   // no email anywhere (the CSS @page rule is not one)
    expect(text).not.toContain('example.com');
    expect(text).not.toMatch(/\b[a-f0-9]{24}\b/u);        // no database id
    expect(text).not.toMatch(/copyscape|copyleaks/iu);    // no provider name
  };

  test('a registered student: display names of the student and the teacher, the class and assignment; no email or id', async () => {
    const a = await classWithEssay({ label: 'd' });
    const sa = await student(a.klass, 'Dana Student');
    const mine = await essay({ ...a, studentUser: sa.user, text: words('d', 40) });
    const html = await rendered(mine, a.teacher.token);
    expect(detailsOf(html)).toBe('Student Dana Student Class Class d Teacher d-teacher Assignment Essay d');
    noIdentifiers(html);
  });
  test('a guest: the stored guest name, or "Guest" when none; never the guest email', async () => {
    const a = await classWithEssay({ label: 'g' });
    const named = await essay({ ...a, guestEmail: 'guest-one@example.com', text: words('g', 40) });
    await Submission.updateOne({ _id: named._id }, { $set: { 'guest.displayName': 'Gina Guest' } });
    expect(detailsOf(await rendered(named, a.teacher.token))).toBe('Student Gina Guest Class Class g Teacher g-teacher Assignment Essay g');
    jest.restoreAllMocks();
    const unnamed = await essay({ ...a, guestEmail: 'guest-two@example.com', text: words('h', 40) });
    await Submission.updateOne({ _id: unnamed._id }, { $unset: { 'guest.displayName': 1 } });
    const html = await rendered(unnamed, a.teacher.token);
    expect(detailsOf(html)).toBe('Student Guest Class Class g Teacher g-teacher Assignment Essay g');
    noIdentifiers(html);
  });
  test('a display name that is an email address is never printed', async () => {
    const a = await classWithEssay({ label: 'e' });
    const se = await student(a.klass, 'e-student');
    await require('../src/models/user.model').updateOne({ _id: se.user._id }, { $set: { displayName: 'someone@example.com' } });
    await require('../src/models/user.model').updateOne({ _id: a.teacher.user._id }, { $set: { displayName: 'teacher@example.com' } });
    const mine = await essay({ ...a, studentUser: se.user, text: words('e', 40) });
    const html = await rendered(mine, a.teacher.token);
    expect(detailsOf(html)).toBe('Student Not available Class Class e Teacher Not available Assignment Essay e');
    noIdentifiers(html);
  });
});
