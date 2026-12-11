jest.mock('../src/models/Submission', () => ({ findById: jest.fn(), updateOne: jest.fn() }));
jest.mock('../src/models/assignment.model', () => ({ findById: jest.fn() }));
jest.mock('../src/models/SubmissionFeedback', () => ({ exists: jest.fn() }));
jest.mock('../src/services/canonicalEvaluation.service', () => ({ generate: jest.fn(), resolveAssessmentPolicy: jest.fn(async () => ({ policy: {}, policyHash: 'p' })) }));
jest.mock('../src/services/canonicalCorrectionsPipeline.service', () => ({ generateAndPersist: jest.fn(), correctionReviewChange: jest.fn(() => ({ mode: 'current', reason: null })) }));
jest.mock('../src/services/ocrPipeline.service', () => ({ runOcrAndPersist: jest.fn(), runOcrAndPersistForFiles: jest.fn() }));
jest.mock('../src/services/upload.service', () => ({ assertTeacherOwnsClassOrThrow: jest.fn() }));

const Submission = require('../src/models/Submission');
const Assignment = require('../src/models/assignment.model');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const evaluation = require('../src/services/canonicalEvaluation.service');
const corrections = require('../src/services/canonicalCorrectionsPipeline.service');
const ocr = require('../src/services/ocrPipeline.service');
const upload = require('../src/services/upload.service');
const controller = require('../src/controllers/submission.controller');
const fs = require('fs');
const path = require('path');

const response = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((code) => { res.statusCode = code; return res; });
  res.json = jest.fn((body) => { res.body = body; return res; });
  return res;
};

const submission = (overrides = {}) => ({
  _id: 'submission-1', student: 'student-1', class: 'class-1', assignment: 'assignment-1',
  correctionStatus: 'completed', semanticStatus: 'completed', evaluationStatus: 'failed',
  correctionSourceHash: 'correction-hash',
  correctionVersion: require('../src/services/correctionCanonical.service').VERSION,
  correctionTranscriptLayoutVersion: require('../src/utils/ocrTranscriptNormalizer').CANONICAL_TRANSCRIPT_LAYOUT_VERSION,
  writingCorrections: [{ id: 'c1', category: 'GRAMMAR', symbol: 'AGR' }],
  correctionStatistics: { content: 0, grammar: 1, organization: 0, vocabulary: 0, mechanics: 0, total: 1 },
  ...overrides
});

describe('evaluation-only retry controller', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Submission.updateOne.mockResolvedValue({ modifiedCount: 1 });
    SubmissionFeedback.exists.mockResolvedValue(false);
    Assignment.findById.mockReturnValue({ lean: jest.fn().mockResolvedValue({ title: 'Essay' }) });
    evaluation.generate.mockResolvedValue({ status: 'completed', provider: 'openrouter', model: 'openai/gpt-oss-20b' });
  });

  test('student owner is forbidden from starting canonical evaluation', async () => {
    Submission.findById.mockResolvedValue(submission());
    const res = response();
    await controller.retryCanonicalEvaluation({ params: { submissionId: 'submission-1' },
      user: { _id: 'student-1', role: 'student' } }, res);
    expect(res.statusCode).toBe(403);
    expect(evaluation.generate).not.toHaveBeenCalled();
    expect(Submission.updateOne).not.toHaveBeenCalled();
  });

  test('other student is forbidden', async () => {
    Submission.findById.mockResolvedValue(submission());
    const res = response();
    await controller.retryCanonicalEvaluation({ params: { submissionId: 'submission-1' },
      user: { _id: 'student-2', role: 'student' } }, res);
    expect(res.statusCode).toBe(403);
    expect(Submission.updateOne).not.toHaveBeenCalled();
  });

  test('owning teacher can retry evaluation without correction regeneration', async () => {
    Submission.findById.mockResolvedValue(submission());
    const latestAssignment = {
      title: 'Updated essay', description: 'Current instructions',
      rubric: { legacy: true }, rubrics: { criteria: [{ name: 'Current criterion' }] }
    };
    Assignment.findById.mockReturnValueOnce({ lean: jest.fn().mockResolvedValue(latestAssignment) });
    upload.assertTeacherOwnsClassOrThrow.mockResolvedValue();
    const res = response();
    await controller.retryCanonicalEvaluation({ params: { submissionId: 'submission-1' },
      user: { _id: 'teacher-1', role: 'teacher' } }, res);
    expect(res.statusCode).toBe(202);
    expect(upload.assertTeacherOwnsClassOrThrow).toHaveBeenCalledWith('teacher-1', 'class-1');
    await new Promise((resolve) => setImmediate(resolve));
    expect(evaluation.generate).toHaveBeenCalledTimes(1);
    expect(evaluation.generate).toHaveBeenCalledWith(expect.objectContaining({
      assignment: latestAssignment
    }));
    expect(corrections.generateAndPersist).not.toHaveBeenCalled();
  });

  test('teacher-overridden feedback cannot be replaced', async () => {
    Submission.findById.mockResolvedValue(submission());
    SubmissionFeedback.exists.mockResolvedValue(true);
    upload.assertTeacherOwnsClassOrThrow.mockResolvedValue();
    const res = response();

    await controller.retryCanonicalEvaluation({ params: { submissionId: 'submission-1' },
      user: { _id: 'teacher-1', role: 'teacher' } }, res);

    expect(res.statusCode).toBe(409);
    expect(Submission.updateOne).not.toHaveBeenCalled();
    expect(evaluation.generate).not.toHaveBeenCalled();
  });

  test('active evaluation is rejected without starting another operation', async () => {
    Submission.findById.mockResolvedValue(submission({ evaluationStatus: 'processing' }));
    upload.assertTeacherOwnsClassOrThrow.mockResolvedValue();
    const res = response();
    await controller.retryCanonicalEvaluation({ params: { submissionId: 'submission-1' },
      user: { _id: 'teacher-1', role: 'teacher' } }, res);
    expect(res.statusCode).toBe(409);
    expect(evaluation.generate).not.toHaveBeenCalled();
  });

  test('concurrent evaluation retries acquire one single-flight job', async () => {
    Submission.findById.mockResolvedValue(submission());
    upload.assertTeacherOwnsClassOrThrow.mockResolvedValue();
    Submission.updateOne.mockResolvedValueOnce({ modifiedCount: 1 }).mockResolvedValueOnce({ modifiedCount: 0 });
    const first = response(); const second = response();
    await Promise.all([
      controller.retryCanonicalEvaluation({ params: { submissionId: 'submission-1' }, user: { _id: 'teacher-1', role: 'teacher' } }, first),
      controller.retryCanonicalEvaluation({ params: { submissionId: 'submission-1' }, user: { _id: 'teacher-1', role: 'teacher' } }, second)
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([202, 409]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(evaluation.generate).toHaveBeenCalledTimes(1);
  });

  test('pipeline uses truthful evaluation outcome stage names', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/services/canonicalCorrectionsPipeline.service.js'), 'utf8');
    expect(source).not.toContain("stage: 'evaluationCompleted'");
    expect(source).toContain("'evaluationSucceeded'");
    expect(source).toContain("'evaluationFailed'");
    expect(source).toContain("'evaluationReused'");
    expect(source).toContain("'evaluationSuperseded'");
  });
});
