// The worksheet document subsystem is TypeScript and is loaded directly at runtime.
// Register the project's established CJS hook here so every app consumer (server,
// tests, and scripts) gets the same module behavior.
require("tsx/cjs");

const express = require("express");
const helmet = require("helmet");
const accessLog = require("./middlewares/accessLog.middleware");
const fs = require("fs");
const path = require("path");
const hpp = require("hpp");

const { sanitizeRequest } = require("./middlewares/sanitize.middleware");

const healthRoutes = require("./routes/health.routes");
const userRoutes = require("./routes/user.routes");
const authRoutes = require("./routes/auth.routes");
const demoRoutes = require("./routes/demo.routes");
const classRoutes = require("./routes/class.routes");
const membershipRoutes = require("./routes/membership.routes");
const assignmentRoutes = require("./routes/assignment.routes");
const fileRoutes = require("./routes/file.routes");
const uploadRoutes = require("./routes/upload.routes");
const secureFileRoutes = require("./routes/secureFile.routes");
const submissionRoutes = require("./routes/submission.routes");
const feedbackRoutes = require("./routes/feedback.routes");
const pdfRoutes = require("./routes/pdf.routes");
const plansRoutes = require("./routes/plans.routes");
const subscriptionRoutes = require("./routes/subscription.routes");
const writingCorrectionsRoutes = require("./routes/writingCorrections.routes");
const notificationRoutes = require("./routes/notification.routes");
const rubricRoutes = require("./routes/rubric.routes");
const flashcardRoutes = require("./routes/flashcard.routes");
const sharedFlashcardRoutes = require("./routes/sharedFlashcard.routes");
const worksheetRoutes = require("./routes/worksheet.routes");
const unsplashRoutes = require("./routes/unsplash.routes");
const adaptivePracticeRoutes = require("./routes/adaptivePractice.routes");
const creditRoutes = require("./routes/credit.routes");
const teacherActivityRoutes = require("./routes/teacherActivity.routes");
const institutionRoutes = require('./routes/institution.routes');
const retentionAdminRoutes = require('./routes/retentionAdmin.routes');
// TypeScript worksheet generator routes
// Method 1: text prompt → WorksheetDocument
const { default: worksheetTextRoute } = require("./routes/worksheetTextRoute");
// Method 2: PDF/image upload → WorksheetDocument
const { default: worksheetFileRoute } = require("./routes/worksheetFileRoute");
// CRUD for saved WorksheetDocuments (Phase 1-4 format)
const {
  default: worksheetDocumentRoute,
} = require("./routes/worksheetDocumentRoute");
const notFound = require("./middlewares/notFound.middleware");
const { errorHandler } = require("./middlewares/error.middleware");

const submissionController = require("./controllers/submission.controller");
const { verifyJwtToken } = require("./middlewares/jwtAuth.middleware");
const { requireRole } = require("./middlewares/role.middleware");
const {
  upload,
  setUploadType,
  handleUploadError,
  validateUploadedFileSignature,
} = require("./middlewares/upload.middleware");
const {
  enforceStorageLimitFromUploadedFile,
  enforceStorageLimitFromUploadedFiles,
} = require("./middlewares/usage.middleware");

const swaggerUi = require("swagger-ui-express");
const { createSwaggerSpec } = require("./config/swagger");

const { createCorsMiddleware } = require("./middlewares/cors.middleware");
const {
  createGlobalRateLimiter,
  createCoarseIpRateLimiter,
  createAuthenticatedTrafficLimiter,
  createUserRateLimiter,
  isBaselineExcludedRequest,
} = require("./middlewares/rateLimit.middleware");

const app = express();

// When running behind a reverse proxy (common on VPS with Nginx/Apache),
// trust X-Forwarded-* headers so req.protocol and req.get('host') are correct.
// This directly affects generated public URLs for uploaded files.
if (
  process.env.TRUST_PROXY === "true" ||
  process.env.NODE_ENV === "production"
) {
  app.set("trust proxy", 1);
}

app.disable("x-powered-by");

// Prevent conditional GET caching (ETag/If-None-Match) from returning 304 for API responses.
// This avoids stale submission payloads after students upload and are redirected to the submission page.
app.set("etag", false);

// API responses are user-specific: never stored by browsers or shared caches by default. Routes that set their own
// Cache-Control (PDF downloads, event streams) overwrite this default later in the request.
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

const uploadBasePath =
  (process.env.UPLOAD_BASE_PATH || "uploads").trim() || "uploads";
const uploadsRoot = path.join(__dirname, "..", uploadBasePath);
fs.mkdirSync(path.join(uploadsRoot, "assignments"), { recursive: true });
fs.mkdirSync(path.join(uploadsRoot, "submissions"), { recursive: true });
fs.mkdirSync(path.join(uploadsRoot, "feedback"), { recursive: true });
fs.mkdirSync(path.join(uploadsRoot, "original"), { recursive: true });
fs.mkdirSync(path.join(uploadsRoot, "processed"), { recursive: true });
fs.mkdirSync(path.join(uploadsRoot, "transcripts"), { recursive: true });
fs.mkdirSync(path.join(uploadsRoot, "avatars"), { recursive: true });
fs.mkdirSync(path.join(uploadsRoot, "class-banners"), { recursive: true });
fs.mkdirSync(path.join(uploadsRoot, "flashcards"), { recursive: true });
fs.mkdirSync(path.join(uploadsRoot, "templates"), { recursive: true });

// Webhook signature verification must see the exact bytes before JSON parsing.
// Legacy Stripe routes are intentionally not mounted in this PayPal-only application.
app.use('/api/webhooks/paypal', require('./routes/paypalWebhook.routes'));
// Similarity provider callbacks (Copyleaks export files can exceed the global 1 MB JSON limit): their own parser, 404 unless configured.
app.use('/api/similarity/webhooks', require('./routes/similarityWebhook.routes'));
// Keep ordinary JSON/form requests bounded. Multipart uploads are parsed by
// Multer on their individual routes and retain their feature-specific limits.
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || "1mb" }));
app.use(express.urlencoded({
  extended: true,
  limit: process.env.URLENCODED_BODY_LIMIT || "256kb",
  parameterLimit: 1000,
}));

app.use(createCorsMiddleware());

const cspDirectives = {
  ...helmet.contentSecurityPolicy.getDefaultDirectives(),
  "frame-ancestors": ["'none'"],
};

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: cspDirectives,
    },
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    crossOriginResourcePolicy: { policy: "cross-origin" },
    frameguard: { action: "deny" },
    hsts:
      process.env.NODE_ENV === "production"
        ? { maxAge: 15552000, includeSubDomains: true, preload: false }
        : false,
    xXssProtection: true,
  }),
);

app.use(sanitizeRequest);
app.use(hpp());

app.use(accessLog());

// Coarse IP protection plus separate anonymous and verified-JWT read/write
// buckets. PayPal's raw-body webhook is mounted above these guards. Health,
// login, and long-lived SSE have dedicated semantics/limits.
app.use("/api", createCoarseIpRateLimiter({ skip: isBaselineExcludedRequest }));
app.use("/api", createGlobalRateLimiter({
  skip: isBaselineExcludedRequest,
}));
app.use("/api", createAuthenticatedTrafficLimiter({ skip: isBaselineExcludedRequest }));

// Banners and avatars are stored under a new random name on each upload (upload.middleware.js chooseSafeFilename), so the bytes behind
// one address never change and browsers may keep them for a year. Any other name in these folders keeps the default (checked each time).
const UNIQUE_IMAGE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]+$/i;
const UNIQUE_IMAGES = {
  setHeaders: (res, filePath) => {
    if (UNIQUE_IMAGE_NAME.test(path.basename(filePath))) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  },
};

// Public presentation assets only. Student/teacher artifacts are served by
// authenticated /files routes below after an ownership/relationship check.
app.use(
  "/uploads/avatars",
  createCorsMiddleware(),
  express.static(path.join(uploadsRoot, "avatars"), UNIQUE_IMAGES),
);
app.use(
  "/uploads/class-banners",
  createCorsMiddleware(),
  express.static(path.join(uploadsRoot, "class-banners"), UNIQUE_IMAGES),
);
app.use(
  "/uploads/flashcards",
  createCorsMiddleware(),
  express.static(path.join(uploadsRoot, "flashcards")),
);
app.use(
  "/uploads/templates",
  createCorsMiddleware(),
  express.static(path.join(uploadsRoot, "templates")),
);

app.use("/api", healthRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
if (process.env.NODE_ENV === "development") {
  app.use("/api/demo", demoRoutes);
}
app.use("/api/classes", classRoutes);
app.use("/api/memberships", membershipRoutes);
app.use('/api/assignments/:assignmentId/teacher-uploads', require('./routes/teacherUpload.routes'));
app.use("/api/assignments", assignmentRoutes);
app.use("/api/files", fileRoutes);
app.use("/api/uploads", uploadRoutes);
app.use("/api/submissions", submissionRoutes);
// Guests on speaking assignments (stage 10): before /api/guest, and it answers every request that reaches it.
app.use('/api/guest/speaking', require('./routes/speakingGuest.routes'));
app.use('/api/guest', require('./routes/guestSubmission.routes'));
app.use('/api/trial', require('./routes/freeTrial.routes'));
app.use('/api/recovery', require('./routes/recoveryPortal.routes'));
app.use("/api/feedback", feedbackRoutes);
app.use("/api/pdf", pdfRoutes);
app.use("/api/plans", plansRoutes);
app.use("/api/subscription", subscriptionRoutes);
app.use('/api/billing', require('./routes/billing.routes'));
app.use("/api/writing-corrections", writingCorrectionsRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/rubrics", rubricRoutes);
app.use('/api/reference-files', require('./routes/referenceFile.routes'));
app.use('/api/audio', require('./routes/audio.routes'));
// Stage 9: teacher-uploaded recordings (mounted before the speaking router, whose last handler answers 404 to anything else).
app.use('/api/speaking/assignments/:assignmentId/teacher-uploads', require('./routes/speakingTeacherUpload.routes'));
app.use('/api/speaking', require('./routes/speaking.routes'));
// Speaking Coach (SPEAKING_COACH_ENABLED, default off): practice after a speaking result. Guests: /api/guest/speaking/submissions/:id/coach.
app.use('/api/speaking-coach', require('./routes/speakingCoach.routes'));
app.use('/api/similarity', require('./routes/similarity.routes'));
app.use("/api/flashcards", flashcardRoutes);
app.use("/api/shared", sharedFlashcardRoutes);
app.use("/api/worksheets/generate/text", worksheetTextRoute);
app.use("/api/worksheets/generate/file", worksheetFileRoute);
app.use("/api/worksheet-documents", worksheetDocumentRoute);
app.use("/api/worksheets", worksheetRoutes);
app.use("/api/unsplash", unsplashRoutes);
app.use("/api/adaptive-practice", adaptivePracticeRoutes);
app.use("/api/credits", creditRoutes);
app.use("/api/teacher", teacherActivityRoutes);
app.use('/api/institutions', institutionRoutes);
app.use('/api/admin/users', require('./routes/adminUsers.routes'));
app.use('/api/admin/mail-health', require('./routes/adminMailHealth.routes'));
app.use('/api/admin', retentionAdminRoutes);

app.post(
  "/upload",
  verifyJwtToken,
  requireRole("student"),
  createUserRateLimiter({
    windowMs: process.env.UPLOAD_USER_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000,
    limit: process.env.UPLOAD_USER_RATE_LIMIT_MAX || 30,
    event: "UPLOAD_RATE_LIMITED",
    reason: "legacy_submission_upload_user",
  }),
  setUploadType("submissions"),
  upload.fields([
    { name: "files", maxCount: 20 },
    { name: "file", maxCount: 1 },
  ]),
  handleUploadError,
  validateUploadedFileSignature,
  (req, res, next) => {
    const list = Array.isArray(req.files)
      ? req.files
      : req.files && req.files.files
        ? req.files.files
        : [];
    const single = req.files && req.files.file ? req.files.file[0] : req.file;
    if (!Array.isArray(req.files)) {
      req.files = [];
      if (Array.isArray(list)) req.files.push(...list);
      if (single) req.files.push(single);
    }
    return next();
  },
  enforceStorageLimitFromUploadedFiles(),
  (req, res, next) => {
    req.params = req.params || {};
    req.params.assignmentId =
      req.body && req.body.assignmentId
        ? String(req.body.assignmentId)
        : undefined;
    return next();
  },
  submissionController.submitByAssignmentId,
);

app.use("/files", secureFileRoutes);
// Authenticated compatibility aliases for records that still contain legacy
// /uploads URLs. These are controlled handlers, not static directory mounts.
app.use("/uploads", secureFileRoutes);

if (process.env.NODE_ENV === "development") {
  const swaggerSpec = createSwaggerSpec();
  app.get("/api/docs.json", (req, res) => res.json(swaggerSpec));
  app.use("/api/docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));
}

// Root health check endpoint
app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Backend is running",
  });
});

app.use(notFound);
app.use(errorHandler);

module.exports = app;
