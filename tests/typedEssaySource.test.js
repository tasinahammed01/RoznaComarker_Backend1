'use strict';
// Typed essays and the handwriting check (OCR_SOURCE_MODE=gpt_vision_exact). Through the real routes (student, guest), the real evidence store,
// the real OCR worker and the real similarity text; only the AI provider (aiGateway) and Google geometry are mocked. Generated files only.
// Handwritten pages must behave exactly as before: one reader call with the same prompt, the same evidence key, the same marked text.
jest.setTimeout(120000);
process.env.GUEST_SUBMISSION_ENABLED = 'true'; process.env.NODE_ENV = 'test'; process.env.JWT_SECRET = 'typed-essay-offline';
process.env.UPLOAD_USER_RATE_LIMIT_MAX = '500'; process.env.AUTH_WRITE_RATE_LIMIT_MAX = '1000';
process.env.UPLOAD_BASE_PATH = 'uploads/typed-essay-test-' + process.pid;
jest.mock('../src/services/assessmentRecovery.service', () => ({ scheduleSubmissionAnalysis: jest.fn() }));
jest.mock('../src/services/canonicalCorrectionsPipeline.service', () => ({ generateAndPersist: jest.fn(async () => {}) }));
jest.mock('../src/services/imagePreflight.service', () => ({ evaluateImage: jest.fn(async () => ({ ready: true, checks: [] })) }));
jest.mock('../src/services/aiGateway.service', () => ({ providerAttempt: jest.fn() }));
jest.mock('../src/services/email.service', () => ({ sendGuestSubmissionEmail: jest.fn(async () => ({ success: true })) }));
jest.mock('../src/services/notification.service', () => ({ createNotification: jest.fn(async () => null) }));
jest.mock('@google-cloud/vision', () => ({ ImageAnnotatorClient: jest.fn(() => ({ documentTextDetection: jest.fn(async () => [{ fullTextAnnotation: { pages: [] } }]) })) }));
const request = require('supertest'), fs = require('fs'), path = require('path');
const app = require('../src/app');
const { connectInMemoryMongo, disconnectInMemoryMongo } = require('./helpers/testServer'), { seedTestPlans } = require('./helpers/seedTestPlans'), { signTestJwt } = require('./helpers/auth');
const User = require('../src/models/user.model'), Class = require('../src/models/class.model'), Assignment = require('../src/models/assignment.model'), Membership = require('../src/models/membership.model');
const Submission = require('../src/models/Submission'), Evidence = require('../src/models/SourceFidelityEvidence');
const gateway = require('../src/services/aiGateway.service');
const c = require('../src/services/gptVisionExact/contract'), verbatim = require('../src/services/gptVisionExact/verbatimReader');
const source = require('../src/services/gptVisionExact/preflight');
const { buildCanonicalSubmissionTranscript } = require('../src/utils/ocrTranscriptNormalizer');
const files = require('./helpers/typedEssayFiles');

const VERBATIM = 'gpt_vision_exact_verbatim_v1';
const QUESTION = 'Would you build a new bridge over the river? Explain your answer.';
const HANDWRITTEN = files.HANDWRITTEN_LINES;
let token, student, teacher, cls, a, serial = 0, readerReply;
const reply = (over = {}) => JSON.stringify({ version: 'verbatim-page-v2', name_present: false, question_lines: [], struck_through: [], answer_lines: HANDWRITTEN, uncertain: [], ...over });
const profiles = () => gateway.providerAttempt.mock.calls.map(([o]) => o.requestProfile);
const MIME = { png: 'image/png', jpeg: 'image/jpeg', pdf: 'application/pdf' };
const check = (bytes, kind) => request(app).post('/api/submissions/image-preflight').set('Authorization', 'Bearer ' + token).field('assignmentId', String(a._id))
  .field('phase', 'source').attach('file', bytes, { filename: 'essay.' + kind, contentType: MIME[kind] });
const submit = (bytes, kind) => request(app).post('/api/submissions/' + a._id).set('Authorization', 'Bearer ' + token).field('canSubmit', 'true')
  .attach('files', bytes, { filename: 'essay.' + kind, contentType: MIME[kind] });
const guestSubmit = (bytes, kind, key) => request(app).post('/api/guest/assignments/' + a.qrToken + '/submit').set('Idempotency-Key', key)
  .field('name', 'Guest writer').field('email', 'writer@guest.invalid').attach('files', bytes, { filename: 'essay.' + kind, contentType: MIME[kind] });
async function runWorker(filter = { assignment: a._id }) {
  const doc = await Submission.findOne(filter);
  await require('../src/services/ocrPipeline.service').runOcrAndPersistForFiles({ fileIds: doc.files, targetDoc: doc, jobId: doc.ocrJobId });
  return Submission.findById(doc._id);
}
/** The marked text, and the text the similarity check indexes: they must be the same. */
async function texts(doc) {
  const marked = buildCanonicalSubmissionTranscript(doc).text;
  const essay = await require('../src/services/similarity/internal.service').loadEssay(doc._id);
  return { marked, similarity: essay.text, eligible: essay.eligible };
}
/** The evidence keys today's handwriting check uses for these pages (the unchanged binding of each page). */
async function todaysKeys(bytes, kind, ownerId = String(student._id), sorted = true) {
  const pages = await source.pagesFor({ buffer: bytes, mimetype: MIME[kind], detectedMime: MIME[kind] });
  const context = { assignment: await Assignment.findById(a._id).lean(), ownerId };
  const keys = pages.map(page => source.binding(context, page).key);
  return sorted ? keys.sort() : keys;
}
const evidenceKeys = async () => (await Evidence.find({ 'identity.assignmentId': String(a._id) }).lean()).map(e => String(e._id)).sort();

beforeAll(async () => {
  await connectInMemoryMongo(); await seedTestPlans(); await Submission.createIndexes();
  [student, teacher] = await User.create(['student', 'teacher'].map(role => ({ role, firebaseUid: 'typed-essay-' + role, email: role + '@typed-essay.invalid' })));
  token = signTestJwt({ id: student._id, role: 'student', firebaseUid: student.firebaseUid });
  cls = await Class.create({ name: 'Typed essays', teacher: teacher._id, joinCode: 'TYP', qrCodeUrl: 'data:,' }); await Membership.create({ student: student._id, class: cls._id });
});
beforeEach(async () => {
  await require('../src/models/SourceVerificationCircuit').deleteMany({});
  Object.assign(process.env, { OCR_SOURCE_MODE: 'gpt_vision_exact', OPENROUTER_API_KEY: 'mock-only', OCR_GPT_VISION_MODEL: c.GEMINI_MODEL, OCR_GPT_VISION_READER: 'verbatim_json' });
  delete process.env.OCR_GPT_VISION_SECOND_READER;
  a = await Assignment.create({ title: 'The bridge ' + (++serial), instructions: QUESTION, class: cls._id, teacher: teacher._id, qrToken: 'typed-' + serial, allowGuestSubmission: true });
  readerReply = reply();
  gateway.providerAttempt.mockReset().mockImplementation(async o => ({ returnedModel: o.entry.model, content: readerReply }));
});
afterAll(async () => {
  for (const key of ['OCR_SOURCE_MODE', 'OCR_GPT_VISION_READER', 'OCR_GPT_VISION_MODEL']) delete process.env[key];
  fs.rmSync(path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH), { recursive: true, force: true });   // this test's folder only
  await disconnectInMemoryMongo();
});

describe('the PDF text layer check', () => {
  const layer = () => require('../src/services/gptVisionExact/pdfTextLayer');
  test('a typed PDF gives its lines, page by page; every PDF that may hold handwriting gives none', async () => {
    expect(await layer().analyse(await files.typedPdf({ pages: [files.TYPED_LINES.slice(0, 2), files.TYPED_LINES.slice(2)] }))).toEqual([
      { pageNumber: 1, lines: ['The River Bridge', ...files.TYPED_LINES.slice(0, 2)] }, { pageNumber: 2, lines: ['The River Bridge', ...files.TYPED_LINES.slice(2)] }]);
    const refused = async (bytes, reason) => (await layer().analyse(bytes)).map(page => page.reason);
    expect(await refused(await files.photoPdf())).toEqual(['IMAGE']);
    expect(await refused(await files.scannedPdf())).toEqual(['IMAGE']);
    expect(await refused(await files.worksheetPdf())).toEqual(['IMAGE']);
    expect(await refused(await files.inkAnnotatedPdf())).toEqual(['ANNOTATION']);
    expect(await refused(await files.vectorHandwritingPdf())).toEqual(['DRAWING']);
    expect(await refused(await files.headingOnlyPdf())).toEqual(['TOO_FEW_WORDS']);
    expect((await layer().analyse(await files.mixedPdf())).map(page => page.reason || 'TEXT')).toEqual(['TEXT', 'IMAGE']);
  });
  test('hidden text alone also refuses a page, even without an image', async () => {
    const { PDFDocument, StandardFonts, setTextRenderingMode, TextRenderingMode } = require('pdf-lib');
    const doc = await PDFDocument.create(), font = await doc.embedFont(StandardFonts.Helvetica), page = doc.addPage([595, 842]);
    page.drawText(files.TYPED_LINES[0], { x: 50, y: 780, size: 12, font });
    page.pushOperators(setTextRenderingMode(TextRenderingMode.Invisible));
    page.drawText(files.TYPED_LINES[1], { x: 50, y: 750, size: 12, font });
    expect((await layer().analyse(Buffer.from(await doc.save()))).map(p => p.reason)).toEqual(['HIDDEN_TEXT']);
  });
  test('spaces around a typed line are dropped, and blank lines are left out', async () => {
    const lines = ['   ' + files.TYPED_LINES[0] + '   ', '    ', files.TYPED_LINES[1] + '  '];
    expect(await layer().analyse(await files.typedPdf({ pages: [lines] }))).toEqual([
      { pageNumber: 1, lines: ['The River Bridge', files.TYPED_LINES[0], files.TYPED_LINES[1]] }]);
  });
  test('a file that is not a readable PDF gives no text and never throws', async () => {
    expect(await layer().analyse(Buffer.from('%PDF-1.7 broken'))).toEqual([]);
  });
});

describe('handwritten work behaves exactly as before (these also pass on the code before this change)', () => {
  const cases = [
    ['a handwritten photo (PNG)', () => files.handwrittenPng({ seed: 11 }), 'png'],
    ['a handwritten photo (JPG)', () => files.handwrittenPng({ seed: 12, format: 'jpeg' }), 'jpeg'],
    ['a handwritten photo inside a PDF', () => files.photoPdf({ seed: 13 }), 'pdf'],
    ['a scanned handwritten PDF with a hidden OCR text layer', () => files.scannedPdf(), 'pdf'],
    ['handwriting on a printed worksheet (PDF)', () => files.worksheetPdf(), 'pdf'],
    ['a typed PDF with handwriting added as an ink annotation', () => files.inkAnnotatedPdf(), 'pdf'],
    ['a note-app PDF with handwriting drawn as pen strokes', () => files.vectorHandwritingPdf(), 'pdf']
  ];
  test.each(cases)('%s: one reader call with today\'s prompt, today\'s evidence key, the reader\'s text is marked and indexed', async (_name, make, kind) => {
    const bytes = await make();
    const checked = await check(bytes, kind);
    expect(checked.body.data).toMatchObject({ canSubmit: true, sourceReadStatus: 'PASSED' });
    expect(profiles()).toEqual([VERBATIM]);
    const [call] = gateway.providerAttempt.mock.calls[0];
    expect(call.messages[0]).toEqual({ role: 'system', content: verbatim.PROMPT });
    expect(call.messages[1].content[0].text).toBe(verbatim.userText({ title: a.title, instructions: QUESTION }));
    expect(await evidenceKeys()).toEqual(await todaysKeys(bytes, kind));
    expect((await submit(bytes, kind)).status).toBe(200);
    const doc = await runWorker();
    expect(doc.ocrStatus).toBe('completed');
    expect(profiles()).toEqual([VERBATIM]);                     // the worker reuses the check's reading
    expect(await texts(doc)).toEqual({ marked: HANDWRITTEN.join('\n'), similarity: HANDWRITTEN.join('\n'), eligible: true });
    expect(await evidenceKeys()).toEqual(await todaysKeys(bytes, kind));
  });

  test('a page the reader finds empty is still refused', async () => {
    readerReply = reply({ answer_lines: [] });
    const checked = await check(await files.handwrittenPng({ seed: 14 }), 'png');
    expect(checked.body.data).toMatchObject({ canSubmit: false, sourceReadStatus: 'FAILED_IMAGE' });
  });
});

describe('a typed PDF uses its own text', () => {
  test('student: the check passes with no reader call; the worker marks the typed text; similarity indexes the same text', async () => {
    const bytes = await files.typedPdf();
    const checked = await check(bytes, 'pdf');
    expect(checked.body.data).toMatchObject({ canSubmit: true, sourceReadStatus: 'PASSED' });
    expect(gateway.providerAttempt).not.toHaveBeenCalled();
    expect((await submit(bytes, 'pdf')).status).toBe(200);
    const doc = await runWorker();
    expect(doc.ocrStatus).toBe('completed');
    const typed = ['The River Bridge', ...files.TYPED_LINES].join('\n');
    expect(await texts(doc)).toEqual({ marked: typed, similarity: typed, eligible: true });
    expect(doc.sourceTranscriptExact).toBe(typed);
    expect(gateway.providerAttempt).not.toHaveBeenCalled();
    const [saved] = await Evidence.find({ 'identity.assignmentId': String(a._id) }).select('+payload').lean();
    expect(saved).toMatchObject({ status: 'GPT_SOURCE_ACCEPTED', identity: { sourceKind: 'pdf_text_layer' }, payload: { sourceKind: 'pdf_text_layer' } });
    expect(String(saved._id)).not.toEqual((await todaysKeys(bytes, 'pdf'))[0]);   // its own key: never mixed with a handwriting reading
  });

  test.each([['as written', QUESTION], ['in other capitals', QUESTION.toUpperCase()]])('the copied assignment question (%s) is left out, as the reader leaves it out', async (_name, copied) => {
    const bytes = await files.typedPdf({ pages: [[copied, ...files.TYPED_LINES]] });
    expect((await check(bytes, 'pdf')).body.data).toMatchObject({ canSubmit: true });
    expect((await submit(bytes, 'pdf')).status).toBe(200);
    expect((await texts(await runWorker())).marked).toBe(['The River Bridge', ...files.TYPED_LINES].join('\n'));
  });

  test('two typed pages: no reader call, both pages marked in order', async () => {
    const bytes = await files.typedPdf({ pages: [files.TYPED_LINES.slice(0, 2), files.TYPED_LINES.slice(2)] });
    expect((await check(bytes, 'pdf')).body.data).toMatchObject({ canSubmit: true });
    expect((await submit(bytes, 'pdf')).status).toBe(200);
    const doc = await runWorker();
    expect(gateway.providerAttempt).not.toHaveBeenCalled();
    const { marked, similarity } = await texts(doc);
    expect(marked).toContain(files.TYPED_LINES[1]); expect(marked.indexOf(files.TYPED_LINES[1])).toBeLessThan(marked.indexOf(files.TYPED_LINES[2]));
    expect(similarity).toBe(marked);
  });

  test('a typed page then a handwritten photo: the typed page uses its text, the photo is read by the reader exactly as before', async () => {
    const bytes = await files.mixedPdf();
    expect((await check(bytes, 'pdf')).body.data).toMatchObject({ canSubmit: true });
    expect(profiles()).toEqual([VERBATIM]);                     // the photo page only
    const [typedPageKey, photoPageKey] = await todaysKeys(bytes, 'pdf', String(student._id), false);
    expect(await evidenceKeys()).toContain(photoPageKey);       // the photo page: today's key
    expect(await evidenceKeys()).not.toContain(typedPageKey);   // the typed page never bought a handwriting reading
    expect((await submit(bytes, 'pdf')).status).toBe(200);
    const { marked } = await texts(await runWorker());
    expect(marked).toContain(files.TYPED_LINES[0]); expect(marked).toContain(HANDWRITTEN[0]);
    expect(profiles()).toEqual([VERBATIM]);
  });

  test('guest: the typed PDF is accepted at submit with no reader call, and marked from its text', async () => {
    const bytes = await files.typedPdf();
    const sent = await guestSubmit(bytes, 'pdf', 'typed-pdf-guest-key-123456789012345678');
    expect(sent.status).toBe(200);
    expect(gateway.providerAttempt).not.toHaveBeenCalled();
    const doc = await runWorker();
    expect(doc.ocrStatus).toBe('completed');
    expect((await texts(doc)).marked).toBe(['The River Bridge', ...files.TYPED_LINES].join('\n'));
  });
});
