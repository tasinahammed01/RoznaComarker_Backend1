const mongoose = require("mongoose");

const Submission = require("../models/Submission");
const Feedback = require("../models/Feedback");
const SubmissionFeedback = require("../models/SubmissionFeedback");
const WorksheetSubmission = require("../models/WorksheetSubmission");
const Worksheet = require("../models/Worksheet");
const FlashcardSet = require("../models/FlashcardSet");
const FlashcardSubmission = require("../models/FlashcardSubmission");
const Assignment = require("../models/assignment.model");
const Membership = require("../models/membership.model");
const User = require("../models/user.model");
const logger = require("../utils/logger");

const uploadService = require("../services/upload.service");
const { ApiError } = require("../middlewares/error.middleware");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { v4: uuidv4 } = require("uuid");
const { showMarksToStudent, suggestionsHidden } = require("../services/assignmentAccessPolicy.service");
const submissionAccess = require('../services/submissionAccessContext.service');
const { hiddenSuggestionPdfInputs } = require("../services/suggestionWithholding.service");

async function getSubmissionWithPermissionsOrThrow({ user, submissionId, guestContext }) {
  if (!mongoose.Types.ObjectId.isValid(submissionId)) {
    throw new ApiError(400, "Invalid submission id");
  }

  // guest.normalizedEmail: the guest's own address for the "Student email" field. Only the callers allowed below ever get this PDF:
  // the owning teacher, the student who owns it, or the holder of that guest submission's own link.
  const submission = await Submission.findById(submissionId)
    .select('+teacherAnnotations +guest.normalizedEmail')
    .populate("student", "_id email displayName photoURL role")
    .populate({
      path: "assignment",
      populate: { path: "teacher", select: "_id email displayName" },
    })
    .populate("class")
    .populate("file")
    .populate("files")
    .populate("feedback");

  if (!submission) {
    throw new ApiError(404, "Submission not found");
  }

  if (submissionAccess.isGuest(guestContext)) {
    if (!submissionAccess.ownsSubmission(submission, guestContext) || (!submission.assignment?.isActive && !guestContext.keptTry)) throw new ApiError(403, 'Forbidden');
    return submission;
  }

  if (!user) {
    throw new ApiError(401, "Unauthorized");
  }

  if (user.role === "student") {
    if (
      String(submission.student?._id || submission.student) !== String(user._id)
    ) {
      throw new ApiError(403, "Forbidden");
    }
  } else if (user.role === "teacher") {
    await uploadService.assertTeacherOwnsClassOrThrow(
      user._id,
      submission.class,
    );
  } else {
    throw new ApiError(403, "Forbidden");
  }

  return submission;
}

async function downloadSubmissionPdf(req, res, next) {
  const requestStartedAt = Date.now();
  try {
    // Lazy-load the read-only browser report pipeline during an authorized download.
    // eslint-disable-next-line global-require
    const renderer = require("../modules/submissionFeedbackPdfGenerator");
    const { generateSubmissionFeedbackPdf } = renderer;
    const pdfCache = require("../services/submissionFeedbackPdfCache.service");
    // eslint-disable-next-line global-require
    const { buildPersistedSubmissionFeedbackReport } = require("../services/submissionFeedbackReport.service");

    const submissionId =
      req.params && req.params.submissionId
        ? String(req.params.submissionId)
        : "";

    const submission = await getSubmissionWithPermissionsOrThrow({
      user: req.user,
      submissionId,
      guestContext: req.guestAccessContext,
    });

    if (renderer.PDF_RENDERER_VERSION !== pdfCache.PDF_RENDERER_VERSION || renderer.PDF_ANNOTATION_VERSION !== pdfCache.PDF_ANNOTATION_VERSION) {
      throw new ApiError(503, "PDF renderer update requires an application restart.");
    }

    const marksVisible = (req.user?.role !== "student" && !submissionAccess.isGuest(req.guestAccessContext)) || showMarksToStudent(submission.assignment);
    // "Hide error suggestions from students": the student's and the guest's PDF has no correction or suggestion (the teacher's has them all).
    const hideSuggestions = (req.user?.role === "student" || submissionAccess.isGuest(req.guestAccessContext)) && suggestionsHidden(submission.assignment);

    if (process.env.NODE_ENV === "test" && process.env.ENABLE_TEST_PDF_HTTP !== "true") {
      throw new ApiError(
        501,
        "PDF generation is not available in test environment",
      );
    }

    // Feedback collection is the single source of truth.
    // Do not rely on `submission.feedback` being present/populated.
    const feedback = await Feedback.findOne({ submission: submission._id });

    // Phase B2: the PDF shows the teacher's final values (and its cache key follows them).
    // Criterion scores are shown on the teacher's own rubric scale, for older results too when they can be converted.
    const submissionFeedback = require('../services/rubricPoints.service').presentRubricPoints(require('../services/teacherEvaluation.service').finalFeedback(await SubmissionFeedback.findOne({
      submissionId: submission._id,
    }).select('+teacherEvaluation').lean(), submission), submission.assignment);

    // A class member's account email, or the address a guest (or the teacher, on a teacher upload) typed for this submission.
    const studentEmail =
      submission.student && typeof submission.student === "object"
        ? String(
            submission.student.email || submission.student.userEmail || "",
          ).trim()
        : submission.submissionMode === "guest" ? String(submission.guest?.normalizedEmail || "").trim() : "";

    const studentName =
      submission.student && typeof submission.student === "object"
        ? String(
            submission.student.displayName || submission.student.email || "",
          ).trim()
        : "";

    const assignmentPublishDateRaw =
      submission.assignment && typeof submission.assignment === "object"
        ? submission.assignment.publishedAt || submission.assignment.createdAt
        : null;

    const identity = {
      studentName: studentName || req.guestAccessContext?.displayName || submission.guest?.displayName || '',
      studentEmail,
      title: String(submission.assignment?.title || submission.assignment?.name || ""),
      className: String(submission.class?.name || ""),
      // Never the teacher's email (students download this PDF): their display name, else a neutral label.
      teacherName: String(submission.assignment?.teacher?.displayName || "").trim() || "Teacher",
      submittedAt: submission.submittedAt ? new Date(submission.submittedAt).toLocaleString() : assignmentPublishDateRaw ? new Date(assignmentPublishDateRaw).toLocaleString() : "",
      assignmentInstructions: String(submission.assignment?.instructions || submission.assignment?.description || ""),
    };

    const abortController = new AbortController();
    let requestBudgetExpired = false;
    const requestBudgetMs = (() => {
      const configured = Number(process.env.PDF_REQUEST_TIMEOUT_MS);
      return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 55000;
    })();
    const requestBudgetTimer = setTimeout(() => {
      requestBudgetExpired = true;
      abortController.abort();
    }, requestBudgetMs);
    const abortRequest = () => abortController.abort();
    req.once("aborted", abortRequest);
    const abortClosedResponse = () => { if (!res.writableEnded) abortController.abort(); };
    res.once("close", abortClosedResponse);
    let savedPath;
    try {
      logger.info({ message: "Assessment pipeline timing", submissionId: String(submission._id),
        stage: "reportRequestedAt", timestamp: new Date().toISOString() });
      const resolvedLegend = await require("../services/correctionLegendResolver.service").resolveLegend();
      const cacheIdentity = pdfCache.cacheIdentity({ submission, submissionFeedback, feedback, identity, marksVisible, hideSuggestions,
        audience: submissionAccess.isGuest(req.guestAccessContext) ? "guest" : `${req.user.role}:${req.user._id}`,
        legendIdentity: resolvedLegend.contentHash, fileIdentity: await pdfCache.sourceFileIdentity(submission) });
      const cacheResult = await pdfCache.cachedSubmissionPdf({ identity: cacheIdentity, submissionId: submission._id, signal: abortController.signal,
        generate: async cacheOutputPath => {
          const memoryBefore = process.memoryUsage().rss;
          const { viewModel, diagnostics, timings } = await buildPersistedSubmissionFeedbackReport({
            // Hidden suggestions: the unchanged builder gets every marked error without its suggestion (the cache key carries hideSuggestions).
            ...(hideSuggestions ? await hiddenSuggestionPdfInputs({ submission, submissionFeedback, feedback }) : { submission, submissionFeedback, feedback }),
            identity, marksVisible, resolvedLegend, abortSignal: abortController.signal
          });
          logger.info(`[PDF MAP] submissionId=${String(submission._id)} diagnostics=${JSON.stringify({
            ...diagnostics, assetMetrics: undefined
          })} statisticsMismatch=${viewModel.diagnostics.persistedStatisticsMismatch}`);
          logger.metric({ event: "pdf_view_model_completed", submissionId: String(submission._id),
            uploadedFileCount: Array.isArray(submission.files) ? submission.files.length : submission.file ? 1 : 0,
            ocrPageCount: Array.isArray(submission.ocrPages) ? submission.ocrPages.length : 0,
            submittedPageCount: viewModel.submittedPages.length, correctionCount: viewModel.statistics.total,
            missingAssetCount: diagnostics.missingAssetCount, totalEmbeddedAssetBytes: diagnostics.totalEmbeddedAssetBytes,
            memoryRssDeltaBytes: process.memoryUsage().rss - memoryBefore, ...timings });
          await generateSubmissionFeedbackPdf(viewModel, cacheOutputPath, { abortSignal: abortController.signal });
        }
      });
      savedPath = cacheResult.path;
      res.setHeader("X-PDF-Renderer-Version", cacheResult.pdfRendererVersion);
      res.setHeader("X-PDF-Annotation-Version", cacheResult.pdfAnnotationVersion);
      res.setHeader("X-PDF-Renderer-Fingerprint", cacheResult.rendererFingerprint);
      res.setHeader("X-PDF-Cache", cacheResult.pdfCacheHit ? "HIT" : "MISS");
      res.setHeader("X-PDF-Generated-At", cacheResult.pdfGeneratedAt);
      logger.info({ message: "Assessment pipeline timing", submissionId: String(submission._id),
        stage: "reportReadyAt", timestamp: new Date().toISOString(), durationMs: Date.now() - requestStartedAt });
    } catch (error) {
      if (requestBudgetExpired) throw new ApiError(504, "PDF generation timed out.");
      throw error;
    } finally {
      clearTimeout(requestBudgetTimer);
      req.removeListener("aborted", abortRequest);
      res.removeListener("close", abortClosedResponse);
    }

    const safeFilename = "submission-feedback.pdf";

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeFilename}"`,
    );
    res.setHeader("Cache-Control", "private, no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("X-Content-Type-Options", "nosniff");

    return res.download(savedPath, safeFilename, async (err) => {
      if (err) {
        logger.error(
          `[PDF ERROR] Download failed submissionId=${String(submission._id)} message=${err && err.message ? err.message : String(err)}`,
        );
        if (!res.headersSent && !res.destroyed) return next(new ApiError(500, "Failed to download PDF"));
        return undefined;
      }
      logger.metric({ event: "pdf_request_completed", submissionId: String(submission._id),
        durationMs: Date.now() - requestStartedAt });
      return undefined;
    });
  } catch (err) {
    try {
      const submissionId =
        req.params && req.params.submissionId
          ? String(req.params.submissionId)
          : "";
      logger.error(
        `[PDF ERROR] PDF generation failed submissionId=${submissionId} message=${err && err.message ? err.message : String(err)}`,
      );
    } catch {
      // ignore
    }
    if (req.aborted || res.destroyed) return undefined;
    if (err instanceof ApiError) {
      return next(err);
    }
    return next(new ApiError(500, "PDF generation failed."));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// WORKSHEET: individual student submission PDF
// ─────────────────────────────────────────────────────────────────────────────
async function downloadWorksheetSubmissionPdf(req, res, next) {
  try {
    if (process.env.NODE_ENV === "test") {
      throw new ApiError(
        501,
        "PDF generation is not available in test environment",
      );
    }
    // eslint-disable-next-line global-require
    const {
      generateWorksheetSubmissionPdf,
    } = require("../modules/worksheetPdfGenerator");

    const submissionId =
      req.params && req.params.submissionId
        ? String(req.params.submissionId)
        : "";
    if (!mongoose.Types.ObjectId.isValid(submissionId)) {
      throw new ApiError(400, "Invalid submission id");
    }

    const submission = await WorksheetSubmission.findById(submissionId)
      .populate("studentId", "_id email displayName")
      .populate("worksheetId")
      .populate({
        path: "assignmentId",
        populate: { path: "class", select: "_id name teacher" },
      });

    if (!submission) throw new ApiError(404, "Submission not found");

    const user = req.user;
    if (!user) throw new ApiError(401, "Unauthorized");

    if (user.role === "student") {
      if (
        String(submission.studentId?._id || submission.studentId) !==
        String(user._id)
      ) {
        throw new ApiError(403, "Forbidden");
      }
    } else if (user.role === "teacher") {
      const classId =
        submission.assignmentId?.class?._id || submission.assignmentId?.class;
      if (!classId) throw new ApiError(403, "Forbidden");
      await uploadService.assertTeacherOwnsClassOrThrow(user._id, classId);
    } else {
      throw new ApiError(403, "Forbidden");
    }

    const ws = submission.worksheetId;
    const student = submission.studentId;
    const studentName =
      student && typeof student === "object"
        ? String(student.displayName || student.email || "").trim()
        : "";
    const submittedAt = submission.submittedAt
      ? new Date(submission.submittedAt).toLocaleString()
      : "";
    const studentEmail =
      student && typeof student === "object"
        ? String(student.email || "").trim()
        : "";
    const className = submission.assignmentId?.class?.name
      ? String(submission.assignmentId.class.name).trim()
      : "";

    const tmpDir = path.join(os.tmpdir(), "rozna-pdf");
    const outFile = path.join(
      tmpDir,
      `worksheet-submission-${String(submission._id)}-${uuidv4()}.pdf`,
    );
    const savedPath = await generateWorksheetSubmissionPdf(
      {
        worksheet: ws,
        submission,
        studentName,
        studentEmail,
        className,
        submittedAt,
        assignment: submission.assignmentId,
      },
      outFile,
    );

    const safeFilename = "worksheet-submission.pdf";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeFilename}"`,
    );
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("X-Content-Type-Options", "nosniff");

    return res.download(savedPath, safeFilename, async (err) => {
      try {
        await fs.promises.unlink(savedPath);
      } catch {
        /* ignore */
      }
      if (err) return next(new ApiError(500, "Failed to download PDF"));
      return undefined;
    });
  } catch (err) {
    if (err instanceof ApiError) return next(err);
    return next(
      new ApiError(
        500,
        `PDF generation failed: ${err && err.message ? err.message : String(err)}`,
      ),
    );
  }
}

// Student-only worksheet result PDF rendered from canonical worksheet/submission
// data through the shared Chromium PDF engine.
async function downloadStudentWorksheetResultPdf(req, res, next) {
  let outFile = null;
  try {
    const submissionId = String(req.params?.submissionId || "");
    if (!mongoose.Types.ObjectId.isValid(submissionId)) throw new ApiError(400, "Invalid submission id");
    const submission = await WorksheetSubmission.findById(submissionId)
      .populate("studentId", "_id email displayName")
      .populate("worksheetId")
      .populate({ path: "assignmentId", populate: { path: "class", select: "_id name teacher" } });
    if (!submission) throw new ApiError(404, "Submission not found");
    if (!req.user) throw new ApiError(401, "Unauthorized");
    if (String(submission.studentId?._id || submission.studentId) !== String(req.user._id)) throw new ApiError(403, "Forbidden");
    const student = submission.studentId;
    const worksheet = submission.worksheetId;
    const tmpDir = path.join(os.tmpdir(), "rozna-pdf");
    outFile = path.join(tmpDir, `student-worksheet-result-${submissionId}-${uuidv4()}.pdf`);
    // eslint-disable-next-line global-require
    const { generateStudentWorksheetResultPdf } = require("../modules/studentWorksheetResultPdfGenerator");
    await generateStudentWorksheetResultPdf({
      worksheet,
      submission,
      assignment: submission.assignmentId,
      studentName: String(student?.displayName || student?.email || "Student").trim(),
      studentEmail: String(student?.email || "").trim(),
      className: String(submission.assignmentId?.class?.name || "").trim(),
      submittedAt: submission.submittedAt ? new Date(submission.submittedAt).toLocaleDateString("en-US") : "",
    }, outFile);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'attachment; filename="worksheet-result.pdf"');
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    return res.download(outFile, "worksheet-result.pdf", async (error) => {
      await fs.promises.unlink(outFile).catch(() => {});
      if (error) return next(new ApiError(500, "Failed to download PDF"));
      return undefined;
    });
  } catch (error) {
    if (outFile) await fs.promises.unlink(outFile).catch(() => {});
    return next(error);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// WORKSHEET: full class submission report PDF (teacher only)
// ─────────────────────────────────────────────────────────────────────────────
async function downloadWorksheetReportPdf(req, res, next) {
  try {
    if (process.env.NODE_ENV === "test") {
      throw new ApiError(
        501,
        "PDF generation is not available in test environment",
      );
    }
    // eslint-disable-next-line global-require
    const {
      generateWorksheetReportPdf,
    } = require("../modules/worksheetPdfGenerator");

    const worksheetId =
      req.params && req.params.worksheetId
        ? String(req.params.worksheetId)
        : "";
    if (!mongoose.Types.ObjectId.isValid(worksheetId)) {
      throw new ApiError(400, "Invalid worksheet id");
    }

    const user = req.user;
    if (!user) throw new ApiError(401, "Unauthorized");
    if (user.role !== "teacher") throw new ApiError(403, "Forbidden");

    const worksheet = await Worksheet.findById(worksheetId);
    if (!worksheet) throw new ApiError(404, "Worksheet not found");
    if (String(worksheet.createdBy) !== String(user._id))
      throw new ApiError(403, "Forbidden");

    // Fetch all assignments for this worksheet
    const assignments = await Assignment.find({
      resourceType: "worksheet",
      resourceId: worksheetId,
      isActive: true,
    }).lean();

    // Calculate total assigned students
    const assignmentIds = assignments.map((a) => a._id);
    const totalAssigned = await Membership.countDocuments({
      class: { $in: assignments.map((a) => a.class) },
      status: "active",
    });

    // Get teacher info
    const teacher = await User.findById(worksheet.createdBy)
      .select("displayName email")
      .lean();

    // Get assignment info (use first assignment or most recent)
    const assignment = assignments.length > 0 ? assignments[0] : null;

    const submissions = await WorksheetSubmission.find({ worksheetId })
      .populate("studentId", "_id email displayName")
      .sort({ submittedAt: -1 });

    const tmpDir = path.join(os.tmpdir(), "rozna-pdf");
    const outFile = path.join(
      tmpDir,
      `worksheet-report-${worksheetId}-${uuidv4()}.pdf`,
    );
    const savedPath = await generateWorksheetReportPdf(
      {
        worksheet,
        submissions,
        assignment,
        teacher,
        totalAssigned,
      },
      outFile,
    );

    const safeFilename = "worksheet-report.pdf";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeFilename}"`,
    );
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("X-Content-Type-Options", "nosniff");

    return res.download(savedPath, safeFilename, async (err) => {
      try {
        await fs.promises.unlink(savedPath);
      } catch {
        /* ignore */
      }
      if (err) return next(new ApiError(500, "Failed to download PDF"));
      return undefined;
    });
  } catch (err) {
    if (err instanceof ApiError) return next(err);
    return next(
      new ApiError(
        500,
        `PDF generation failed: ${err && err.message ? err.message : String(err)}`,
      ),
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// FLASHCARD: submission report PDF (teacher only)
// ─────────────────────────────────────────────────────────────────────────────
async function downloadFlashcardReportPdf(req, res, next) {
  try {
    if (process.env.NODE_ENV === "test") {
      throw new ApiError(
        501,
        "PDF generation is not available in test environment",
      );
    }
    // eslint-disable-next-line global-require
    const {
      generateFlashcardReportPdf,
    } = require("../modules/worksheetPdfGenerator");

    const setId =
      req.params && req.params.setId ? String(req.params.setId) : "";
    if (!mongoose.Types.ObjectId.isValid(setId)) {
      throw new ApiError(400, "Invalid flashcard set id");
    }

    const user = req.user;
    if (!user) throw new ApiError(401, "Unauthorized");
    if (user.role !== "teacher") throw new ApiError(403, "Forbidden");

    const set = await FlashcardSet.findOne({ _id: setId, ownerId: user._id });
    if (!set) throw new ApiError(404, "Flashcard set not found");

    const assignmentId =
      req.query && req.query.assignmentId
        ? String(req.query.assignmentId).trim()
        : "";
    const submissionFilter = { flashcardSetId: setId };
    if (assignmentId && mongoose.Types.ObjectId.isValid(assignmentId)) {
      submissionFilter.assignmentId = assignmentId;
    }

    const submissions = await FlashcardSubmission.find(submissionFilter)
      .populate("userId", "displayName email")
      .lean();

    const totalSubmissions = submissions.length;
    const averageScore =
      totalSubmissions > 0
        ? Math.round(
            submissions.reduce((sum, s) => sum + (s.score || 0), 0) /
              totalSubmissions,
          )
        : 0;

    const sortedTimes = submissions
      .map((s) => s.timeTaken || 0)
      .sort((a, b) => a - b);
    const mid = Math.floor(sortedTimes.length / 2);
    const medianTimeTaken =
      sortedTimes.length === 0
        ? 0
        : sortedTimes.length % 2 !== 0
          ? sortedTimes[mid]
          : Math.round((sortedTimes[mid - 1] + sortedTimes[mid]) / 2);

    const participants = submissions.map((s) => ({
      userName:
        s.userId && (s.userId.displayName || s.userId.email)
          ? s.userId.displayName || s.userId.email
          : "Unknown",
      score: s.score || 0,
      timeTaken: s.timeTaken || 0,
      submittedAt: s.submittedAt,
      status: "completed",
    }));

    const cards = (Array.isArray(set.cards) ? set.cards : []).map((card) => {
      const cardIdStr = String(card._id);
      const correctCount = submissions.filter(
        (s) =>
          Array.isArray(s.results) &&
          s.results.some(
            (r) =>
              r.cardId && String(r.cardId) === cardIdStr && r.status === "know",
          ),
      ).length;
      return {
        front: String(card.front || ""),
        correctPercentage:
          totalSubmissions > 0
            ? Math.round((correctCount / totalSubmissions) * 100)
            : 0,
      };
    });

    const tmpDir = path.join(os.tmpdir(), "rozna-pdf");
    const outFile = path.join(
      tmpDir,
      `flashcard-report-${setId}-${uuidv4()}.pdf`,
    );
    const savedPath = await generateFlashcardReportPdf(
      {
        title: String(set.title || "Flashcard Set"),
        totalSubmissions,
        averageScore,
        medianTimeTaken,
        participants,
        cards,
      },
      outFile,
    );

    const safeFilename = "flashcard-report.pdf";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeFilename}"`,
    );
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("X-Content-Type-Options", "nosniff");

    return res.download(savedPath, safeFilename, async (err) => {
      try {
        await fs.promises.unlink(savedPath);
      } catch {
        /* ignore */
      }
      if (err) return next(new ApiError(500, "Failed to download PDF"));
      return undefined;
    });
  } catch (err) {
    if (err instanceof ApiError) return next(err);
    return next(
      new ApiError(
        500,
        `PDF generation failed: ${err && err.message ? err.message : String(err)}`,
      ),
    );
  }
}

module.exports = {
  downloadSubmissionPdf,
  downloadWorksheetSubmissionPdf,
  downloadStudentWorksheetResultPdf,
  downloadWorksheetReportPdf,
  downloadFlashcardReportPdf,
};
