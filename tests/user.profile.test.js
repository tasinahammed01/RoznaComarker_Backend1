process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

// AI grading settings moved from the profile (User.aiConfig) to each assignment (Assignment.aiGrading). PATCH /api/users/me ignores a sent
// aiConfig (an old cached page may still send one), keeps the stored profile values (essays not yet migrated still read them), and never
// touches an existing result.
const request = require('supertest');
const mongoose = require('mongoose');

const app = require('../src/app');
const User = require('../src/models/user.model');
const Class = require('../src/models/class.model');
const Assignment = require('../src/models/assignment.model');
const Submission = require('../src/models/Submission');
const SubmissionFeedback = require('../src/models/SubmissionFeedback');
const { evaluationPolicyHash } = require('../src/services/teacherEvaluationPolicy.service');
const { seedTestPlans } = require('./helpers/seedTestPlans');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const { signTestJwt } = require('./helpers/auth');

const STORED = { strictness: 'friendly', checks: { grammarSpelling: false, coherenceLogic: true, factChecking: false } };

describe('User profile updates', () => {
  beforeAll(async () => {
    await connectInMemoryMongo();
    await seedTestPlans();
  });

  afterAll(async () => {
    await disconnectInMemoryMongo();
  });

  beforeEach(async () => {
    await clearDatabase();
    await seedTestPlans();
  });

  const tokenFor = (user) => signTestJwt({ id: user._id, firebaseUid: user.firebaseUid, role: user.role });

  test('ignores a sent aiConfig, keeps the stored profile values and still saves the other fields', async () => {
    const teacher = await User.create({ firebaseUid: 'teacher-ignored-ai-config', email: 'teacher-ignored@example.com', role: 'teacher',
      aiConfig: STORED });

    const response = await request(app).patch('/api/users/me').set('Authorization', `Bearer ${tokenFor(teacher)}`)
      .send({ displayName: 'Ms Example', aiConfig: { strictness: 'strict', checks: { grammarSpelling: true, coherenceLogic: false, factChecking: true } } });

    expect(response.status).toBe(200);
    expect(response.body.data.displayName).toBe('Ms Example');
    expect(response.body.data).not.toHaveProperty('evaluationPropagation');
    const saved = await User.findById(teacher._id).lean();
    expect(saved.displayName).toBe('Ms Example');
    expect(saved.aiConfig).toMatchObject(STORED);
  });

  test('an old page that sends an invalid aiConfig is not refused', async () => {
    const teacher = await User.create({ firebaseUid: 'teacher-invalid-ai-config', email: 'teacher-invalid@example.com', role: 'teacher' });

    const response = await request(app).patch('/api/users/me').set('Authorization', `Bearer ${tokenFor(teacher)}`)
      .send({ bio: 'Teacher', aiConfig: { strictness: 'extreme', checks: { grammarSpelling: 'yes' } } });

    expect(response.status).toBe(200);
    expect((await User.findById(teacher._id).lean()).bio).toBe('Teacher');
  });

  test('saves a legacy record with unrelated invalid data', async () => {
    const teacherId = new mongoose.Types.ObjectId();
    await User.collection.insertOne({ _id: teacherId, firebaseUid: 'teacher-legacy', role: 'teacher', usage: { submissions: -1 },
      aiConfig: { strictness: 'balanced' } });
    const token = signTestJwt({ id: teacherId, firebaseUid: 'teacher-legacy', role: 'teacher' });

    const response = await request(app).patch('/api/users/me').set('Authorization', `Bearer ${token}`).send({ institution: 'School' });

    expect(response.status).toBe(200);
    expect((await User.findById(teacherId).lean()).institution).toBe('School');
  });

  test.each([false, true])('a profile save never marks an existing result out of date (override=%s)', async (overriddenByTeacher) => {
    const teacher = await User.create({ firebaseUid: 'teacher-results', email: 'teacher-results@example.com', role: 'teacher', aiConfig: STORED });
    const student = await User.create({ firebaseUid: 'student-results', email: 'student-results@example.com', role: 'student' });
    const classDoc = await Class.create({ name: 'Profile Update Class', teacher: teacher._id,
      joinCode: `J${new mongoose.Types.ObjectId().toString().slice(-7)}`, qrCodeUrl: 'data:,' });
    const assignment = await Assignment.create({ title: 'Essay', deadline: new Date(Date.now() + 86400000), class: classDoc._id,
      teacher: teacher._id, qrToken: `qr-${new mongoose.Types.ObjectId().toString().slice(-8)}` });
    const oldPolicyHash = evaluationPolicyHash(STORED);
    const submission = await Submission.create({ student: student._id, assignment: assignment._id, class: classDoc._id, status: 'submitted',
      submittedAt: new Date(), evaluationStatus: 'completed', evaluationPolicyHash: oldPolicyHash });
    await SubmissionFeedback.create({ submissionId: submission._id, classId: classDoc._id, studentId: student._id, teacherId: teacher._id,
      overallScore: 78, evaluationStatus: 'completed', evaluationPolicyHash: oldPolicyHash, evaluationSourceHash: 'source', overriddenByTeacher });

    const response = await request(app).patch('/api/users/me').set('Authorization', `Bearer ${tokenFor(teacher)}`)
      .send({ aiConfig: { strictness: 'strict', checks: { grammarSpelling: true, coherenceLogic: false, factChecking: false } } });

    expect(response.status).toBe(200);
    const updatedSubmission = await Submission.findById(submission._id).lean();
    const updatedFeedback = await SubmissionFeedback.findOne({ submissionId: submission._id }).lean();
    expect(updatedSubmission.evaluationStatus).toBe('completed');
    expect(updatedFeedback.evaluationStatus).toBe('completed');
    expect(updatedFeedback.evaluationStaleReason).toBeUndefined();
    expect(updatedFeedback.overallScore).toBe(78);
    expect(updatedFeedback.evaluationPolicyHash).toBe(oldPolicyHash);
  });
});
