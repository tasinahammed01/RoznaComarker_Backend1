'use strict';
// "Hide error suggestions from students" (assignment.hideSuggestionsFromStudents). On: every student and guest surface (registered, guest
// own link, recovery-portal session; JSON bodies, PDFs, draft comparison) still carries every marked error (position, code, original text,
// "What to improve"), but no replacement text: no suggestedText, no holistic "Suggested: ..." sentence or suggestion, no draft suggestion,
// no punctuation mark of a target. The known fixes of the fixture ("media", "wanders", ...) are searched in the raw responses and PDF text.
// Off: everything is there (positive control). Scores, counts and all other feedback are identical on and off. The practice input still
// gets no correction at all. The teacher still sees everything. A PDF cached by the earlier version (no marked error) is not served again.
// Synthetic text only.
process.env.JWT_SECRET = 'hide-suggestions-secret';
process.env.NODE_ENV = 'test';
process.env.GUEST_SUBMISSION_ENABLED = 'true';
process.env.FRONTEND_URL = 'https://school.example';
process.env.UPLOAD_BASE_PATH = 'uploads/hide-suggestions';
process.env.SENSITIVE_RATE_LIMIT_MAX = '1000';
process.env.ENABLE_TEST_PDF_HTTP = 'true';   // real PDF rendering (headless browser) for the text check
jest.mock('../src/services/email.service', () => ({ sendGuestSubmissionEmail: jest.fn(async () => ({ success: true })),
  sendTeacherSubmissionEmail: jest.fn(async () => ({ success: true })), sendRecoveryPortalEmail: jest.fn(async () => ({ success: true })) }));
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
process.env.PDF_FEEDBACK_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hide-suggestions-pdf-'));
const app = require('../src/app');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const Assignment = require('../src/models/assignment.model');
const emailService = require('../src/services/email.service');
const { connectInMemoryMongo, disconnectInMemoryMongo } = require('./helpers/testServer');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { signTestJwt } = require('./helpers/auth');
const { seedAnnotationFixture } = require('./helpers/annotationFixture');
const { surfaces } = require('./helpers/studentSurfaces');
const { withholdSuggestions, withholdCorrections, neutralMessage, NEUTRAL_ACTION } = require('../src/services/suggestionWithholding.service');
const { suggestionsHidden } = require('../src/services/assignmentAccessPolicy.service');

jest.setTimeout(600000);
const uploadRoot = path.resolve(__dirname, '..', process.env.UPLOAD_BASE_PATH);
const cacheDir = process.env.PDF_FEEDBACK_CACHE_DIR;

// The fixture's corrections ([word index, symbol, category, suggestion, message] on "I goes to the park every day. I ate a apple and I dont
// like it. She goes home and she is realy tired."), one per kind of "What to improve" message.
const SPECS = [
  [1, 'AGR', 'GRAMMAR', 'wanders', 'Check the verb form after this subject.'],                         // free text, no fix: kept
  [[9, 10], 'ART', 'GRAMMAR', 'an apricot', 'Use "an apricot" here.'],                                   // free text WITH the fix: kept as is
  [4, 'WC', 'VOCABULARY', 'media', 'Choose a more precise word.'],                                      // the client's example word
  [13, 'SP', 'MECHANICS', "don't", "SP: don't"],                                                         // older "Label: fix" format
  [18, 'CAP', 'MECHANICS', 'Homeward', 'You wrote "home". Use a capital letter: "Homeward".'],           // detector template (CAP)
  [[21, 22], 'SPC', 'MECHANICS', 'is,really', 'You wrote "is realy". Write "is,really".']                // detector template (SPC)
];
const NEUTRAL = { "SP: don't": 'SP: Check the marked passage.', 'You wrote "home". Use a capital letter: "Homeward".': 'You wrote "home". Check the capital letters.',
  'You wrote "is realy". Write "is,really".': 'You wrote "is realy". Check the spacing.' };
const KEPT_MESSAGES = ['Check the verb form after this subject.', 'Use "an apricot" here.', 'Choose a more precise word.'];
// Holistic content evidence: its suggestion is written into the area's explanation as "Suggested: ..." and is its action step.
const HOLISTIC = 'Read the prompt carefully and add a closing sentence.';
const PUNCTUATION = '⁂';   // the mark a punctuation target names (no such character anywhere else)
// The replacement text that must not reach a student or guest when on, searched as whole words in the raw responses.
const FIXES = ['wanders', 'media', "don't", 'Homeward', 'is,really', HOLISTIC, PUNCTUATION];
// Whole words, not parts of a URL path (the guest file links are /api/guest/submissions/<id>/media/...).
const found = (text, fix) => new RegExp(`(?<![A-Za-z/])${fix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z/])`, 'u').test(text);
// Case-insensitive: a scoring-audit group key holds the fix in lower case.
const leaksIn = text => FIXES.filter(fix => found(text.toLowerCase(), fix.toLowerCase()));
const REPLACEMENT_KEYS = ['suggestedText', 'suggestion', 'previousSuggestion'];

let fixture, studentJwt, teacherJwt, session;
const pdfOff = {};

async function portalSession() {
  const before = emailService.sendRecoveryPortalEmail.mock.calls.length;
  expect((await request(app).post('/api/recovery/request').send({ email: 'guest.student@example.com' })).status).toBe(202);
  for (let i = 0; i < 1000 && emailService.sendRecoveryPortalEmail.mock.calls.length === before; i++) await new Promise(r => setTimeout(r, 10));
  const link = new URL(emailService.sendRecoveryPortalEmail.mock.calls.at(-1)[0].link);
  const res = await request(app).post('/api/recovery/exchange').send({ token: link.hash.slice(1) });
  expect(res.status).toBe(200);
  return res.body.data.session;
}
async function pdfText(res) {
  expect(res.status).toBe(200);
  return (await require('pdf-parse')(res.body)).text.replace(/\s+/g, ' ');
}
const binary = r => r.buffer(true).parse((res, cb) => { const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
const registeredPdfResponse = () => binary(request(app).get(`/api/pdf/download/${fixture.IDS.registered}`).set('Authorization', `Bearer ${studentJwt}`));
const registeredPdf = async () => pdfText(await registeredPdfResponse());
const pdfs = async () => ({
  registered: await registeredPdf(),
  guest: await pdfText(await binary(request(app).get(`/api/guest/submissions/${fixture.IDS.guest}/pdf`).set('X-Guest-Token', fixture.guestToken))),
  portal: await pdfText(await binary(request(app).get(`/api/guest/submissions/${fixture.IDS.guest}/pdf`).set('X-Recovery-Session', session)))
});
const setHidden = on => Assignment.updateOne({ _id: fixture.IDS.assignment }, { $set: { hideSuggestionsFromStudents: on } });

/** Every student and guest JSON surface: registered, guest own link, recovery-portal session, and the class progress. */
function calls() {
  const guestId = String(fixture.IDS.guest);
  return {
    ...surfaces({ app, ids: fixture.IDS, studentJwt, guestToken: fixture.guestToken }),
    ...Object.fromEntries(['', 'presentation', 'ocr-corrections', 'feedback', 'drafts']
      .map(s => [`portal: ${s || 'results'}`, () => request(app).get(`/api/guest/submissions/${guestId}/${s}`).set('X-Recovery-Session', session)])),
    'registered: progress': () => request(app).get(`/api/classes/${fixture.IDS.class}/students/${fixture.student._id}/progress`).set('Authorization', `Bearer ${studentJwt}`)
  };
}
async function capture() {
  const out = {};
  for (const [name, call] of Object.entries(calls())) { const res = await call(); out[name] = { status: res.status, body: res.body }; }
  return out;
}
function keysIn(value, keys, at = '$', out = []) {
  if (Array.isArray(value)) value.forEach((v, i) => keysIn(v, keys, `${at}[${i}]`, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { if (keys.includes(k)) out.push(`${at}.${k}`); keysIn(v, keys, `${at}.${k}`, out); }
  return out;
}
/**
 * A body without what the setting changes (the replacement text, the messages and holistic texts checked one by one below, the flag),
 * scoring-audit group keys (they hold the fix), the setting itself and the assignment's updatedAt (the test changes it), and the test server's port in file links: what must be
 * identical on and off. The corrections themselves stay in: their number, ids, positions, codes and original text are compared.
 */
function withoutSettingChanges(value) {
  if (typeof value === 'string') return value.replace(/127\.0\.0\.1:\d+/g, 'host');
  if (Array.isArray(value)) return value.map(withoutSettingChanges);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => ![...REPLACEMENT_KEYS, 'punctuation', 'message', 'explanation', 'action',
    'key', 'suggestionsHidden', 'hideSuggestionsFromStudents', 'updatedAt'].includes(k)).map(([k, v]) => [k, withoutSettingChanges(v)]));
}
const correctionsOf = body => body?.data?.corrections || body?.data?.writingCorrections || body?.data?.submission?.writingCorrections || null;

/** Holistic content evidence on both submissions' stored feedback, exactly as the canonical evaluation builds it. */
async function addHolisticContentArea(submissionId) {
  const stored = await Submission.findById(submissionId).lean();
  const quote = 'She goes home', start = stored.transcriptText.indexOf(quote);
  const categoryScores = { GRAMMAR: { score: 18, maxScore: 25, comment: 'Watch verb agreement.' }, MECHANICS: { score: 8, maxScore: 10, comment: 'Check spelling.' },
    CONTENT: { score: 5, maxScore: 10, comment: 'The ending is weak.', improvementEvidence: [{ findingScope: 'holistic', evidenceType: 'transcript', correctionId: null,
      evidenceId: 'evidence:content:1', quotedText: quote, startChar: start, endChar: start + quote.length, explanation: 'The ending stops suddenly.', suggestion: HOLISTIC }] } };
  const feedback = await SubmissionFeedback.findOne({ submissionId }).lean();
  const detailedFeedback = { ...require('../src/services/canonicalDetailedFeedback.service').buildDeterministicDetailedFeedback({ corrections: stored.writingCorrections,
    statistics: stored.correctionStatistics, categoryScores, sourceHash: feedback.detailedFeedbackSourceHash, transcript: stored.transcriptText }), summary: 'Short paragraph.' };
  expect(JSON.stringify(detailedFeedback)).toContain(`Suggested: ${HOLISTIC}`);
  await SubmissionFeedback.updateOne({ submissionId }, { $set: { detailedFeedback } });
}
/** A punctuation target on the SPC correction, naming the missing mark, as correctionVisualTarget.service.js derives it. */
async function addPunctuationTarget(submissionId) {
  const doc = await Submission.findById(submissionId);
  const index = doc.writingCorrections.findIndex(c => c.symbol === 'SPC');
  const correction = doc.writingCorrections[index];
  doc.writingCorrections.set(index, { ...JSON.parse(JSON.stringify(correction)), visualTarget: { version: 1, wordIds: [],
    anchors: [{ wordId: correction.wordIds[0], side: 'after', operation: 'INSERT', punctuation: PUNCTUATION }] } });
  await doc.save();
}

beforeAll(async () => {
  await connectInMemoryMongo(); await seedTestPlans();
  await Promise.all(['Submission', 'RecoveryToken', 'RecoverySession', 'RecoveryEmailWindow'].map(m => require(`../src/models/${m}`).init()));
  fixture = await seedAnnotationFixture({ uploadRoot, specs: SPECS });
  studentJwt = signTestJwt({ id: fixture.student._id, role: 'student', firebaseUid: fixture.student.firebaseUid });
  teacherJwt = signTestJwt({ id: fixture.teacher._id, role: 'teacher', firebaseUid: fixture.teacher.firebaseUid });
  for (const id of [fixture.IDS.registered, fixture.IDS.guest]) { await addHolisticContentArea(id); await addPunctuationTarget(id); }
  session = await portalSession();
  // Warm the PDF cache with the setting off: the reports made while it is on must not be served from it.
  Object.assign(pdfOff, await pdfs());
});
afterAll(async () => {
  await disconnectInMemoryMongo();
  fs.rmSync(uploadRoot, { recursive: true, force: true });
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

describe('the setting and the rule', () => {
  test('on only when set to true: absent (every older assignment) or any other value is off', () => {
    expect([undefined, null, {}, { hideSuggestionsFromStudents: false }, { hideSuggestionsFromStudents: 'true' }].map(suggestionsHidden)).toEqual([false, false, false, false, false]);
    expect(suggestionsHidden({ hideSuggestionsFromStudents: true })).toBe(true);
  });

  test('withholdSuggestions keeps every correction and its position, and removes only the replacement text', () => {
    const anchor = { wordId: 'w2', side: 'after', operation: 'INSERT', punctuation: ',' };
    const correction = { id: 'ai_0123456789abcdef', symbol: 'P', category: 'MECHANICS', quotedText: 'Yes I', message: 'Add a comma.', suggestedText: 'Yes, I',
      startChar: 0, endChar: 5, page: 1, fileId: 'f1', wordIds: ['w1', 'w2'], bboxList: [{ x: 1 }],
      visualTarget: { version: 1, wordIds: [], anchors: [anchor] }, renderTarget: { version: 1, anchors: [anchor], textAnchors: [{ ...anchor, at: 3 }] } };
    const holisticEvidence = [{ evidenceId: 'e1', quotedText: 'q', explanation: 'Too short.', suggestion: 'Add an example.' }];
    const payload = { overallScore: 82, grade: 'B', statistics: { mechanics: 1, total: 1 }, transcript: 'Yes I can.', corrections: [correction], writingCorrections: [correction],
      detailedFeedback: {
        areasForImprovement: [{ category: 'MECHANICS', issueCount: 1, explanation: '1 distinct issue.', examples: [{ correctionId: correction.id, symbol: 'P', quotedText: 'Yes I', message: 'Add a comma.', suggestedText: 'Yes, I' }] },
          { category: 'CONTENT', evidenceKind: 'holistic', explanation: 'Too short. Evidence: “q” Suggested: Add an example.', holisticEvidence }],
        actionSteps: [{ action: 'Revise the P correction in the highlighted passages.', relatedCorrectionIds: [correction.id] },
          { evidenceKind: 'holistic', category: 'CONTENT', action: 'Add an example.', relatedEvidenceIds: ['e1'] }] },
      issues: [{ originalText: 'Yes I', previousSuggestion: 'Yes, I', suggestion: 'Yes, I', revisedText: 'Yes I' }], at: new Date(0) };
    const { suggestedText: _s, ...kept } = correction;
    const keptAnchor = { wordId: 'w2', side: 'after', operation: 'INSERT' };
    const keptCorrection = { ...kept, visualTarget: { version: 1, wordIds: [], anchors: [keptAnchor] }, renderTarget: { version: 1, anchors: [keptAnchor], textAnchors: [{ ...keptAnchor, at: 3 }] } };
    expect(withholdSuggestions(payload)).toEqual({ overallScore: 82, grade: 'B', statistics: { mechanics: 1, total: 1 }, transcript: 'Yes I can.',
      corrections: [keptCorrection], writingCorrections: [keptCorrection],
      detailedFeedback: {
        areasForImprovement: [{ category: 'MECHANICS', issueCount: 1, explanation: '1 distinct issue.', examples: [{ correctionId: correction.id, symbol: 'P', quotedText: 'Yes I', message: 'Add a comma.' }] },
          { category: 'CONTENT', evidenceKind: 'holistic', explanation: 'Too short. Evidence: “q”', holisticEvidence: [{ evidenceId: 'e1', quotedText: 'q', explanation: 'Too short.' }] }],
        actionSteps: [{ action: 'Revise the P correction in the highlighted passages.', relatedCorrectionIds: [correction.id] },
          { evidenceKind: 'holistic', category: 'CONTENT', action: NEUTRAL_ACTION, relatedEvidenceIds: ['e1'] }] },
      issues: [{ originalText: 'Yes I', revisedText: 'Yes I' }], at: new Date(0).toISOString(), suggestionsHidden: true });
    expect(withholdSuggestions(null)).toBeNull();
    expect(NEUTRAL_ACTION).toBe('Revise this part using the feedback above.');
  });

  test('"What to improve": the two fixed templates that write the fix get a neutral wording; free text is unchanged', () => {
    expect([
      ['You wrote "realy ,". Write "realy," (no space before the comma).', 'realy,'],
      ['You wrote "day.I". Write "day. I".', 'day. I'],
      ['You wrote "Home" in the middle of a sentence. Use a small letter: "home".', 'home'],
      ['You wrote "she" at the start of a sentence. Use a capital letter: "She".', 'She'],
      ['You wrote "london". Use a capital letter: "London".', 'London'],
      ['Spelling: media', 'media'],
      [`Word Choice: ${'x'.repeat(227)}`, 'x'.repeat(260)]   // cut at 240 characters
    ].map(([message, fix]) => neutralMessage(message, fix))).toEqual([
      'You wrote "realy ,". Check the spacing.', 'You wrote "day.I". Check the spacing.',
      'You wrote "Home" in the middle of a sentence. Check the capital letters.', 'You wrote "she" at the start of a sentence. Check the capital letters.',
      'You wrote "london". Check the capital letters.', 'Spelling: Check the marked passage.', 'Word Choice: Check the marked passage.']);
    // Not the template's own fix, free text, no suggestion: unchanged.
    expect([
      ['You wrote "Home" in the middle of a sentence. Use a small letter: "home".', 'house'],
      ['Use "media" here.', 'media'], ['Spelling: check this word.', 'media'], ['Spelling: media', ''], ['Spelling: media', undefined]
    ].map(([message, fix]) => neutralMessage(message, fix))).toEqual(['You wrote "Home" in the middle of a sentence. Use a small letter: "home".',
      'Use "media" here.', 'Spelling: check this word.', 'Spelling: media', 'Spelling: media']);
  });

  test('a scoring-audit group key loses the fix it holds (numbered instead); the group itself is unchanged', () => {
    const groups = [{ key: 'MECHANICS|SP|media', symbol: 'SP', count: 2, weightedPenalty: 2, correctionIds: ['ai_0123456789abcdef'] },
      { key: 'MECHANICS|SP|a|b', symbol: 'SP', count: 1, weightedPenalty: 1, correctionIds: [] }];
    expect(withholdSuggestions({ scoringAudit: { overallMethod: 'x', categories: [{ category: 'MECHANICS', groups }] } }).scoringAudit.categories[0].groups)
      .toEqual([{ ...groups[0], key: 'MECHANICS|SP|1' }, { ...groups[1], key: 'MECHANICS|SP|2' }]);
  });

  test('withholdCorrections (the practice input): correction lists emptied, correction items dropped, replacement text removed', () => {
    const payload = { overallScore: 82, corrections: [{ id: 'ai_0123456789abcdef', message: 'm', suggestedText: 'go' }], writingCorrections: [{ id: 'x' }],
      detailedFeedback: { areasForImprovement: [{ category: 'GRAMMAR', issueCount: 3, explanation: 'E', examples: [{ correctionId: 'ai_0123456789abcdef', quotedText: 'goes', suggestedText: 'go' }] },
        { category: 'CONTENT', evidenceKind: 'holistic', explanation: 'x Evidence: “q” Suggested: Add an example.', holisticEvidence: [{ quotedText: 'q', explanation: 'x', suggestion: 'Add an example.' }] }],
      actionSteps: [{ action: 'Revise', relatedCorrectionIds: ['ai_0123456789abcdef'] }] },
      list: ['ai_0123456789abcdef', 'keep', { evidenceId: 'correction:ai_0123456789abcdef' }, { evidenceId: 'other' }] };
    expect(withholdCorrections(payload)).toEqual({ overallScore: 82, corrections: [], writingCorrections: [],
      detailedFeedback: { areasForImprovement: [{ category: 'GRAMMAR', issueCount: 3, explanation: 'E', examples: [] },
        { category: 'CONTENT', evidenceKind: 'holistic', explanation: 'x Evidence: “q”', holisticEvidence: [{ quotedText: 'q', explanation: 'x' }] }],
      actionSteps: [{ action: 'Revise', relatedCorrectionIds: [] }] },
      list: ['keep', { evidenceId: 'other' }], suggestionsHidden: true });
  });
});

describe('students and guests, on every path', () => {
  let off, on;
  test('off (positive control): the surfaces and the PDFs carry the corrections, their fixes, the holistic suggestion and the punctuation mark', async () => {
    await setHidden(false);
    off = await capture();
    for (const name of ['registered: ocr-corrections', 'registered: feedback', 'guest: ocr-corrections', 'guest: feedback', 'portal: ocr-corrections', 'portal: feedback']) {
      expect({ name, status: off[name].status }).toEqual({ name, status: 200 });
      expect({ name, flag: off[name].body.data.suggestionsHidden }).toEqual({ name, flag: undefined });
    }
    for (const name of ['registered: ocr-corrections', 'guest: ocr-corrections', 'portal: ocr-corrections']) {
      expect({ name, leaks: leaksIn(JSON.stringify(off[name].body)) }).toEqual({ name, leaks: expect.arrayContaining(FIXES.filter(f => f !== HOLISTIC)) });
      expect(correctionsOf(off[name].body)).toHaveLength(SPECS.length);
    }
    for (const name of ['registered: feedback', 'guest: feedback', 'portal: feedback'])
      expect({ name, holistic: JSON.stringify(off[name].body).includes(`Suggested: ${HOLISTIC}`) }).toEqual({ name, holistic: true });
    for (const which of ['registered', 'guest', 'portal']) for (const fix of ['media', 'wanders', 'Homeward'])
      expect({ which, fix, inPdf: found(pdfOff[which], fix) }).toEqual({ which, fix, inPdf: true });
  });

  test('on: no surface carries replacement text (searched in the raw responses), and the result payloads say so', async () => {
    await setHidden(true);
    on = await capture();
    for (const [name, { status, body }] of Object.entries(on)) {
      expect({ name, status }).toEqual({ name, status: off[name].status });
      expect({ name, leaks: leaksIn(JSON.stringify(body)) }).toEqual({ name, leaks: [] });
      expect({ name, keys: keysIn(body, [...REPLACEMENT_KEYS, 'punctuation']) }).toEqual({ name, keys: [] });
      expect({ name, suggestedSentence: JSON.stringify(body).includes(' Suggested: ') }).toEqual({ name, suggestedSentence: false });
    }
    for (const name of ['registered: ocr-corrections', 'registered: feedback', 'guest: ocr-corrections', 'guest: feedback', 'guest: results', 'portal: ocr-corrections', 'portal: feedback'])
      expect({ name, flag: on[name].body.data.suggestionsHidden }).toEqual({ name, flag: true });
  });

  test('on: every marked error is still there, at the same place, with its code, original text and "What to improve"', async () => {
    for (const name of Object.keys(on)) {
      const before = correctionsOf(off[name].body), after = correctionsOf(on[name].body);
      expect({ name, has: Boolean(after) }).toEqual({ name, has: Boolean(before) });
      if (!before) continue;
      expect({ name, count: after.length }).toEqual({ name, count: before.length });
      after.forEach((correction, i) => {
        const { suggestedText: _s, visualTarget: _v, renderTarget: _r, message: _m, ...same } = before[i];
        expect(correction).toEqual(expect.objectContaining(same));   // id, code, category, original text, start/end, words, boxes, page, file
        expect(correction.message).toBe(NEUTRAL[before[i].message] || before[i].message);
        for (const target of ['visualTarget', 'renderTarget']) if (before[i][target])
          expect(JSON.parse(JSON.stringify(correction[target]).replace(/,?"punctuation":"[^"]*"/g, '')))
            .toEqual(JSON.parse(JSON.stringify(before[i][target]).replace(/,?"punctuation":"[^"]*"/g, '')));
      });
    }
    const messages = correctionsOf(on['registered: ocr-corrections'].body).map(c => c.message);
    expect(messages).toEqual(expect.arrayContaining([...KEPT_MESSAGES, ...Object.values(NEUTRAL)]));
    expect(correctionsOf(on['registered: ocr-corrections'].body).find(c => c.symbol === 'SPC').visualTarget.anchors).toHaveLength(1);
  });

  test('on: the feedback cards keep their examples and texts, without "Suggested"; the holistic action step is the fixed sentence', async () => {
    for (const name of ['registered: feedback', 'guest: feedback', 'portal: feedback']) {
      const before = off[name].body.data.detailedFeedback, after = on[name].body.data.detailedFeedback;
      const holistic = list => list.find(a => a.evidenceKind === 'holistic');
      expect(holistic(after.areasForImprovement).explanation).toBe(holistic(before.areasForImprovement).explanation.replace(` Suggested: ${HOLISTIC}`, ''));
      expect(holistic(after.areasForImprovement).explanation).toContain('The ending stops suddenly. Evidence: “She goes home”');
      expect(holistic(after.actionSteps).action).toBe(NEUTRAL_ACTION);
      const examples = list => list.flatMap(a => a.examples || []);
      expect(examples(after.areasForImprovement).length).toBe(examples(before.areasForImprovement).length);
      expect(examples(after.areasForImprovement).length).toBeGreaterThan(0);
    }
  });

  test('on: the score, the rubric, the counts and all other feedback are identical to off', async () => {
    for (const name of Object.keys(off)) expect({ name, body: withoutSettingChanges(on[name].body) }).toEqual({ name, body: withoutSettingChanges(off[name].body) });
    for (const name of ['registered: feedback', 'guest: feedback']) {
      expect(typeof on[name].body.data.overallScore).toBe('number');
      expect(on[name].body.data.overallScore).toBe(off[name].body.data.overallScore);
      expect(on[name].body.data.rubricScores).toEqual(off[name].body.data.rubricScores);
      expect(on[name].body.data.grade).toBe(off[name].body.data.grade);
    }
  });

  test('on: the PDFs (registered, guest, portal) draw every marked error without a fix, although the cache was warmed while off', async () => {
    await setHidden(true);
    const pdf = await pdfs();
    for (const which of ['registered', 'guest', 'portal']) {
      expect({ which, leaks: leaksIn(pdf[which]) }).toEqual({ which, leaks: [] });
      expect(pdf[which]).not.toContain('Suggested:');
      for (const text of ['Check the verb form after this subject', 'Choose a more precise word', 'Check the capital letters', 'Check the spacing', 'Review the marked passage'])
        expect({ which, text, inPdf: pdf[which].includes(text) }).toEqual({ which, text, inPdf: true });
      for (const symbol of ['AGR', 'ART', 'WC', 'SP', 'CAP', 'SPC']) expect({ which, symbol, inPdf: found(pdf[which], symbol) }).toEqual({ which, symbol, inPdf: true });
    }
  });

  test('on: a PDF cached by the earlier version (no marked error at all) is not served again', async () => {
    await setHidden(true);
    for (const file of fs.readdirSync(cacheDir)) fs.rmSync(path.join(cacheDir, file), { force: true });
    await registeredPdf();
    const manifests = fs.readdirSync(cacheDir).filter(f => f.endsWith('.json'));
    expect(manifests).toHaveLength(1);
    const manifestPath = path.join(cacheDir, manifests[0]);
    const current = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(current.hiddenSuggestionsVersion).toBe(2);
    // submissionFeedbackPdfCache.service.js: cacheKey = sha256 of the stable JSON of the identity.
    const stable = v => Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => [k, stable(v[k])])) : v;
    const digest = v => crypto.createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
    const { hiddenSuggestionsVersion, cacheKey, scope, pdfGeneratedAt: _g, pdfSha256: _p, ...earlier } = current;
    expect(digest({ ...earlier, hiddenSuggestionsVersion })).toBe(cacheKey);
    const { PDFDocument, StandardFonts } = require('pdf-lib');
    const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    // The stale report: a small valid PDF, recognised by its bytes (served = the response is exactly these bytes).
    const doc = await PDFDocument.create();
    doc.addPage().drawText('STALE CACHED REPORT WITHOUT MARKED ERRORS', { x: 40, y: 700, size: 12, font: await doc.embedFont(StandardFonts.Helvetica) });
    const stale = Buffer.from(await doc.save());
    const plant = identity => {
      fs.writeFileSync(path.join(cacheDir, `${identity.cacheKey}.pdf`), stale);
      fs.writeFileSync(manifestPath, JSON.stringify({ ...identity, pdfGeneratedAt: new Date().toISOString(), pdfSha256: sha(stale) }));
    };
    // Control: planted under the current identity, the stale report is served (the plant reaches the cache).
    plant({ ...earlier, hiddenSuggestionsVersion, cacheKey, scope });
    const control = await registeredPdfResponse();
    expect(control.status).toBe(200);
    expect(sha(control.body)).toBe(sha(stale));
    // What the earlier version cached: the same identity without hiddenSuggestionsVersion, under its own key. Not served.
    plant({ ...earlier, cacheKey: digest(earlier), scope });
    const fresh = await registeredPdfResponse();
    expect(sha(fresh.body)).not.toBe(sha(stale));
    expect(await pdfText(fresh)).toContain('Choose a more precise word');
  });

  test('on: the draft comparison (a second draft) keeps the issues, without their suggestions', async () => {
    const doc = await Submission.findById(fixture.IDS.registered);
    process.env.DRAFT_COMPARISON_V2_ENABLED = 'true';   // v2 lists the issues (with their suggestions)
    await require('../src/services/submissionRevision.service').captureCurrentRevision(doc);
    await Submission.updateOne({ _id: doc._id }, { $set: { draftNumber: 2, fileContentIdentity: 'hide-draft-2' } });
    try {
      const comparisons = {};
      for (const hidden of [false, true]) {
        await setHidden(hidden);
        const res = await request(app).get(`/api/submissions/${fixture.IDS.registered}/draft-comparison`).set('Authorization', `Bearer ${studentJwt}`);
        expect(res.status).toBe(200);
        comparisons[hidden] = res.body;
      }
      expect(keysIn(comparisons.false, ['suggestion', 'previousSuggestion']).length).toBeGreaterThan(0);   // positive control
      expect(found(JSON.stringify(comparisons.false), 'media')).toBe(true);
      expect(leaksIn(JSON.stringify(comparisons.true))).toEqual([]);
      expect(keysIn(comparisons.true, [...REPLACEMENT_KEYS, 'punctuation'])).toEqual([]);
      expect(withoutSettingChanges(comparisons.true)).toEqual(withoutSettingChanges(comparisons.false));
    } finally {
      delete process.env.DRAFT_COMPARISON_V2_ENABLED;
      await Submission.updateOne({ _id: doc._id }, { $set: { draftNumber: 1, fileContentIdentity: 'fixture-registered' } });
    }
  });

  test('on: the practice generation input still carries no correction, no message of one and no fix', async () => {
    await setHidden(true);
    const practice = require('../src/services/adaptivePractice.service');
    const doc = await Submission.findById(fixture.IDS.guest).lean();
    const source = await practice.loadOwnedSource(fixture.IDS.guest, require('../src/services/submissionAccessContext.service').guestContext(doc));
    const messages = JSON.stringify(practice.buildMessages(source, []));
    expect(messages).toContain('I goes');   // positive control: the transcript is in the input
    expect(leaksIn(messages)).toEqual([]);
    for (const message of KEPT_MESSAGES) expect(messages).not.toContain(message.replace(/"/g, '\\"'));
  });

  test('on: the teacher still sees every correction with its suggestion and its own message', async () => {
    await setHidden(true);
    for (const [url, fix] of [[`/api/submissions/${fixture.IDS.registered}/ocr-corrections`, 'media'], [`/api/feedback/${fixture.IDS.registered}`, `Suggested: ${HOLISTIC}`]]) {
      const res = await request(app).get(url).set('Authorization', `Bearer ${teacherJwt}`);
      expect(res.status).toBe(200);
      expect({ url, fix: JSON.stringify(res.body).includes(fix) }).toEqual({ url, fix: true });
      expect(res.body.data.suggestionsHidden).toBeUndefined();
    }
    const corrections = correctionsOf((await request(app).get(`/api/submissions/${fixture.IDS.registered}/ocr-corrections`).set('Authorization', `Bearer ${teacherJwt}`)).body);
    expect(corrections.map(c => c.message)).toEqual(expect.arrayContaining(Object.keys(NEUTRAL)));
    const snapshot = await request(app).get(`/api/submissions/${fixture.IDS.registered}/teacher-annotations`).set('Authorization', `Bearer ${teacherJwt}`);
    expect(snapshot.status).toBe(200);
    expect(snapshot.body.data.corrections.length).toBe(SPECS.length);
  });
});

// suggestionWithholding.service.js copies the correction id pattern so studentCorrectionView.service.js (pinned by the PDF renderer
// fingerprint) stays unchanged; this fails if the two copies drift apart.
test('the correction id pattern matches studentCorrectionView.service.js', () => {
  const pattern = file => fs.readFileSync(path.join(__dirname, '../src/services', file), 'utf8').match(/^const CORRECTION_ID = (.+);\r?$/m)?.[1];
  expect(pattern('suggestionWithholding.service.js')).toBeTruthy();
  expect(pattern('suggestionWithholding.service.js')).toBe(pattern('studentCorrectionView.service.js'));
});
