const mongoose = require('mongoose');

const userSchema = new mongoose.Schema(
  {
    // One MongoDB user per Firebase UID
    firebaseUid: {
      type: String,
      required: [true, 'firebaseUid is required'],
      unique: true,
      index: true,
      trim: true
    },
    email: {
      type: String,
      required: [true, 'email is required'],
      lowercase: true,
      index: true,
      trim: true
    },
    displayName: {
      type: String,
      trim: true
    },
    institution: {
      type: String,
      trim: true
    },
    bio: {
      type: String,
      trim: true
    },
    aiConfig: {
      strictness: {
        type: String,
        enum: ['friendly', 'balanced', 'strict'],
        default: 'balanced'
      },
      checks: {
        grammarSpelling: { type: Boolean, default: true },
        coherenceLogic: { type: Boolean, default: true },
        factChecking: { type: Boolean, default: false }
      }
    },
    classroomDefaults: {
      gradingScale: {
        type: String,
        enum: ['score_0_100', 'grade_a_f', 'pass_fail'],
        default: 'score_0_100'
      },
      lateSubmissionPenaltyPercent: {
        type: Number,
        default: 10,
        min: 0,
        max: 100
      },
      autoPublishGrades: {
        type: Boolean,
        default: false
      }
    },
    role: {
      type: String,
      enum: ['teacher', 'student', 'admin'],
      default: null
    },
    // Set when an admin changes the account's role (student to teacher): tokens issued before it are refused, so no stale role stays
    // in a signed-in browser. roleChange records the last change and its request id (a repeated request is answered as the first).
    roleChangedAt: { type: Date },
    roleChange: {
      from: { type: String }, to: { type: String }, at: { type: Date },
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, requestId: { type: String }
    },
    referralCode: { type: String, trim: true, uppercase: true, unique: true, sparse: true, index: true },
    referredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    plan: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Plan'
    },
    planStartedAt: {
      type: Date
    },
    planExpiresAt: {
      type: Date
    },
    stripeCustomerId: { type: String, trim: true, index: true, unique: true, sparse: true },
    stripeSubscriptionId: { type: String, trim: true, index: true, unique: true, sparse: true },
    stripePriceId: { type: String, trim: true },
    stripeProductId: { type: String, trim: true },
    stripeSubscriptionStatus: {
      type: String,
      enum: ['active', 'trialing', 'past_due', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'paused'],
      default: null
    },
    stripeCurrentPeriodStart: { type: Date },
    stripeCurrentPeriodEnd: { type: Date },
    stripeCancelAtPeriodEnd: { type: Boolean, default: false },
    stripeCanceledAt: { type: Date },
    stripeLatestInvoiceId: { type: String, trim: true },
    stripeLatestInvoiceStatus: { type: String, trim: true },
    stripeLastPaymentFailedAt: { type: Date },
    paypalSubscriptionId: { type: String, trim: true, index: true, unique: true, sparse: true },
    paypalPlanId: { type: String, trim: true },
    paypalSubscriptionStatus: {
      type: String,
      enum: ['APPROVAL_PENDING', 'APPROVAL_REQUIRED', 'APPROVED', 'CREATED', 'ACTIVE', 'SUSPENDED', 'CANCELLED', 'EXPIRED', 'FAILED'],
      default: null
    },
    paypalCurrentPeriodStart: { type: Date },
    paypalCurrentPeriodEnd: { type: Date },
    paypalLastPaymentFailedAt: { type: Date },
    paypalPaymentIssueActive: { type: Boolean, default: false },
    usage: {
      classes: { type: Number, default: 0, min: 0 },
      assignments: { type: Number, default: 0, min: 0 },
      students: { type: Number, default: 0, min: 0 },
      submissions: { type: Number, default: 0, min: 0 },
      aiFlashcards: { type: Number, default: 0, min: 0 },
      aiWorksheets: { type: Number, default: 0, min: 0 },
      storageMB: { type: Number, default: 0, min: 0 }
    },
    // Space held by uploads that are being saved right now (ownedStorage.service.js reserveStorage). Never sent to a client.
    storageHolds: { type: [{ _id: false, id: String, bytes: Number, until: Date }], default: undefined, select: false },
    photoURL: {
      type: String,
      trim: true
    },
    isActive: {
      type: Boolean,
      default: true
    },
    // Admin account status (accountStatus.service.js). Not set on accounts no admin has acted on: read as 'active', or as 'suspended'
    // when isActive is false (accounts deactivated before this field existed). Suspended and removed accounts also have isActive false,
    // so every existing isActive check refuses them. statusChange records the last admin action and its request id.
    accountStatus: { type: String, enum: ['active', 'suspended', 'removed'], default: undefined },
    statusChange: {
      from: { type: String }, to: { type: String }, at: { type: Date },
      by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, requestId: { type: String }
    },
    // Tokens issued before this time are refused (jwtAuth.middleware.js), as for roleChangedAt: set when the account is suspended or removed.
    sessionsRevokedAt: { type: Date },
    // Semantic baseline for the teacher dashboard activity summary. This is
    // deliberately separate from updatedAt and authentication timestamps.
    teacherActivityLastViewedAt: {
      type: Date,
      default: undefined
    }
  },
  {
    timestamps: true
  }
);


const User = mongoose.model('User', userSchema);

module.exports = User;
