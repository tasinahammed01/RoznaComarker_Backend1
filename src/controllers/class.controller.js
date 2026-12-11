const mongoose = require("mongoose");
const QRCode = require("qrcode");

const Class = require("../models/class.model");
const Membership = require("../models/membership.model");
const Assignment = require("../models/assignment.model");
const Submission = require("../models/Submission");
const FlashcardSubmission = require("../models/FlashcardSubmission");
const WorksheetSubmission = require("../models/WorksheetSubmission");
const Invitation = require("../models/invitation.model");
const User = require("../models/user.model");
const InstitutionMember = require('../models/InstitutionMember');
const { sendInvitationEmail } = require("../services/email.service");
const { generateShortJoinCode } = require("../utils/joinCode");
const draftComparison = require("../services/draftComparison.service");
const {
  withActiveStatus,
  isArchivedClass,
  archiveClass,
  unarchiveClass,
} = require("../services/classLifecycle.service");

const {
  incrementUsage,
  tryDeleteUploadedFile,
} = require("../middlewares/usage.middleware");
const { releaseStudentSeats } = require('../services/studentQuota.service');
const { currentRosterAssignmentCounts } = require('../services/currentRosterProgress.service');
const { classSubmissionActivity } = require('../services/classSubmissionActivity.service');

function sendSuccess(res, data) {
  return res.json({
    success: true,
    data,
  });
}

function sendError(res, statusCode, message, code) {
  return res.status(statusCode).json({
    success: false,
    message,
    ...(code ? { code } : {}),
  });
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function toOptionalTrimmedString(value) {
  if (value === null) return undefined;
  if (typeof value === "undefined") return undefined;
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t ? t : undefined;
}

function toOptionalDate(value) {
  if (value === null) return undefined;
  if (typeof value === "undefined") return undefined;
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return null;
  return d;
}

function getRequestBaseUrl(req) {
  const raw = `${req.protocol}://${req.get("host")}`;
  return raw.replace(/\/+$/, "");
}

function buildJoinUrl(req, joinCode) {
  const baseUrl = new URL(String(process.env.FRONTEND_URL || ''));
  if (!['http:', 'https:'].includes(baseUrl.protocol) ||
    (process.env.NODE_ENV === 'production' && ['localhost', '127.0.0.1'].includes(baseUrl.hostname)))
    throw new Error('FRONTEND_URL_INVALID');
  return `${baseUrl.origin}/student/join-class?joinCode=${encodeURIComponent(joinCode)}`;
}

function normalizeClassroomDefaultsFromUser(user) {
  const d =
    user && user.classroomDefaults && typeof user.classroomDefaults === "object"
      ? user.classroomDefaults
      : {};
  const gradingScaleRaw =
    typeof d.gradingScale === "string"
      ? d.gradingScale.trim().toLowerCase()
      : "";
  const gradingScale = ["score_0_100", "grade_a_f", "pass_fail"].includes(
    gradingScaleRaw,
  )
    ? gradingScaleRaw
    : undefined;

  const lateRaw = d.lateSubmissionPenaltyPercent;
  const lateNum = typeof lateRaw === "number" ? lateRaw : Number(lateRaw);
  const lateSubmissionPenaltyPercent = Number.isFinite(lateNum)
    ? Math.max(0, Math.min(100, lateNum))
    : undefined;

  const autoPublishGrades =
    typeof d.autoPublishGrades === "boolean" ? d.autoPublishGrades : undefined;

  return {
    ...(gradingScale ? { gradingScale } : {}),
    ...(typeof lateSubmissionPenaltyPercent === "number"
      ? { lateSubmissionPenaltyPercent }
      : {}),
    ...(typeof autoPublishGrades === "boolean" ? { autoPublishGrades } : {}),
  };
}

async function createClass(req, res) {
  try {
    const { name, description, subjectLevel, startDate, endDate, institutionId } =
      req.body || {};

    if (!isNonEmptyString(name)) {
      return sendError(res, 400, "name is required");
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, "Unauthorized");
    }

    const defaults = normalizeClassroomDefaultsFromUser(req.user);
    let verifiedInstitutionId = null;
    if (institutionId) {
      if (!mongoose.Types.ObjectId.isValid(institutionId)) return sendError(res, 400, 'Invalid institution id');
      const member = await InstitutionMember.findOne({ institutionId, userId: teacherId, status: 'ACTIVE' });
      if (!member) return sendError(res, 403, 'Active institution membership is required', 'INSTITUTION_MEMBERSHIP_REQUIRED');
      verifiedInstitutionId = member.institutionId;
    }

    const normalizedSubjectLevel = toOptionalTrimmedString(subjectLevel);

    const parsedStartDate = toOptionalDate(startDate);
    if (parsedStartDate === null) {
      return sendError(res, 400, "startDate must be a valid date");
    }

    const parsedEndDate = toOptionalDate(endDate);
    if (parsedEndDate === null) {
      return sendError(res, 400, "endDate must be a valid date");
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const joinCode = generateShortJoinCode();
      const joinUrl = buildJoinUrl(req, joinCode);
      const qrCodeUrl = await QRCode.toDataURL(joinUrl);

      try {
        const createdClass = await Class.create({
          name: name.trim(),
          description: isNonEmptyString(description)
            ? description.trim()
            : undefined,
          subjectLevel: normalizedSubjectLevel,
          startDate: parsedStartDate || undefined,
          endDate: parsedEndDate || undefined,
          teacher: teacherId,
          institutionId: verifiedInstitutionId,
          joinCode,
          qrCodeUrl,
          ...defaults,
        });

        if (!verifiedInstitutionId) {
          await incrementUsage(teacherId, { classes: 1 });
          await require('../services/professionalMilestone.service')
            .evaluateProfessionalMilestonesSafely(teacherId, ['CLASSES_CREATED']);
        }

        return sendSuccess(res, createdClass);
      } catch (err) {
        if (
          err &&
          err.code === 11000 &&
          err.keyPattern &&
          err.keyPattern.joinCode
        ) {
          continue;
        }
        throw err;
      }
    }

    return sendError(res, 500, "Failed to generate unique join code");
  } catch (err) {
    return sendError(res, 500, "Failed to create class");
  }
}

async function getCopyableClasses(req, res) {
  try { return sendSuccess(res, await require('../services/semesterCopy.service').copyable(req.user._id, req.query?.search)); }
  catch { return sendError(res, 500, 'Failed to load copyable classes'); }
}

async function getSemesterCopyPreview(req, res) {
  try { return sendSuccess(res, await require('../services/semesterCopy.service').preview(req.user._id, req.params.id)); }
  catch (error) { return sendError(res, error?.statusCode || 500, error?.statusCode ? error.message : 'Failed to load semester copy preview'); }
}

async function copySemester(req, res) {
  try { return sendSuccess(res, await require('../services/semesterCopy.service').copySemester({ teacherId: req.user._id,
    sourceClassId: req.params.id, requestId: req.body?.requestId, newClass: req.body?.newClass,
    assignmentIds: req.body?.assignmentIds, deadlineMode: req.body?.deadlineMode, frontendUrl: process.env.FRONTEND_URL })); }
  catch (error) { return sendError(res, error?.statusCode || 500, error?.statusCode ? error.message : 'Failed to copy previous semester'); }
}

async function updateClass(req, res) {
  try {
    const { id } = req.params;
    const { name, description, subjectLevel, startDate, endDate } =
      req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, 400, "Invalid class id");
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, "Unauthorized");
    }

    const classDoc = await Class.findOne(withActiveStatus({
      _id: id,
      teacher: teacherId,
      isActive: true,
    }));

    if (!classDoc) {
      return sendError(res, 404, "Class not found");
    }

    if (typeof name !== "undefined") {
      if (!isNonEmptyString(name)) {
        return sendError(res, 400, "name must be a non-empty string");
      }
      classDoc.name = name.trim();
    }

    if (typeof description !== "undefined") {
      if (description === null) {
        classDoc.description = undefined;
      } else if (typeof description === "string") {
        classDoc.description = description.trim();
      } else {
        return sendError(res, 400, "description must be a string");
      }
    }

    if (typeof subjectLevel !== "undefined") {
      if (subjectLevel === null) {
        classDoc.subjectLevel = undefined;
      } else if (typeof subjectLevel === "string") {
        classDoc.subjectLevel = subjectLevel.trim() || undefined;
      } else {
        return sendError(res, 400, "subjectLevel must be a string");
      }
    }

    if (typeof startDate !== "undefined") {
      if (startDate === null) {
        classDoc.startDate = undefined;
      } else {
        const d = new Date(startDate);
        if (!Number.isFinite(d.getTime())) {
          return sendError(res, 400, "startDate must be a valid date");
        }
        classDoc.startDate = d;
      }
    }

    if (typeof endDate !== "undefined") {
      if (endDate === null) {
        classDoc.endDate = undefined;
      } else {
        const d = new Date(endDate);
        if (!Number.isFinite(d.getTime())) {
          return sendError(res, 400, "endDate must be a valid date");
        }
        classDoc.endDate = d;
      }
    }

    const saved = await classDoc.save();
    return sendSuccess(res, saved);
  } catch (err) {
    return sendError(res, 500, "Failed to update class");
  }
}

async function deleteClass(req, res) {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return sendError(res, 400, "Invalid class id");
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, "Unauthorized");
    }

    const classDoc = await Class.findOneAndUpdate({
      _id: id,
      teacher: teacherId,
      isActive: true,
    }, { $set: { isActive: false } }, { new: true });

    if (!classDoc) {
      return sendError(res, 404, "Class not found");
    }

    const releasedMemberships = await Membership.updateMany(
      { class: classDoc._id, status: 'active' },
      { $set: { status: 'left' } }
    );
    await releaseStudentSeats(teacherId, releasedMemberships.modifiedCount || 0);

    return sendSuccess(res, classDoc);
  } catch (err) {
    return sendError(res, 500, "Failed to delete class");
  }
}

async function archiveOwnedClass(req, res) {
  try {
    const teacherId = req.user?._id;
    if (!teacherId) return sendError(res, 401, 'Unauthorized');
    const classDoc = await archiveClass({ classId: req.params.id, teacherId });
    if (!classDoc) return sendError(res, 404, 'Class not found', 'CLASS_NOT_FOUND');
    return sendSuccess(res, classDoc);
  } catch {
    return sendError(res, 500, 'Failed to archive class');
  }
}

async function unarchiveOwnedClass(req, res) {
  try {
    if (!req.user?._id) return sendError(res, 401, 'Unauthorized');
    const result = await unarchiveClass({ classId: req.params.id, teacher: req.user });
    if (!result.classDoc) return sendError(res, 404, 'Class not found', 'CLASS_NOT_FOUND');
    if (result.limitReached) {
      return res.status(409).json({
        success: false,
        code: 'ACTIVE_CLASS_LIMIT_REACHED',
        message: "You've reached your active class limit. Archive another class or upgrade your plan before restoring this class.",
        data: { activeCount: result.activeCount, limit: result.limit }
      });
    }
    return sendSuccess(res, result.classDoc);
  } catch {
    return sendError(res, 500, 'Failed to restore class');
  }
}

async function getMyClasses(req, res) {
  try {
    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, "Unauthorized");
    }

    const requestedStatus = String(req.query?.status || 'active').toLowerCase();
    if (!['active', 'archived'].includes(requestedStatus)) {
      return sendError(res, 400, 'status must be active or archived', 'INVALID_CLASS_STATUS');
    }
    const query = requestedStatus === 'archived'
      ? { teacher: teacherId, isActive: true, status: 'archived' }
      : withActiveStatus({ teacher: teacherId, isActive: true });
    const classes = await Class.find(query).sort({ createdAt: -1 });

    return sendSuccess(res, classes);
  } catch (err) {
    return sendError(res, 500, "Failed to fetch classes");
  }
}

async function joinByCode(req, res) {
  try {
    const { joinCode } = req.params;

    if (!isNonEmptyString(joinCode)) {
      return sendError(res, 400, "joinCode is required");
    }

    const normalizedJoinCode = joinCode.trim();
    const anyClass = await Class.findOne({
      joinCode: { $in: [normalizedJoinCode, normalizedJoinCode.toUpperCase()] },
      isActive: true,
    }).select("_id name description status teacher createdAt updatedAt");

    if (!anyClass) {
      return sendError(res, 404, "Invalid join code");
    }
    if (isArchivedClass(anyClass)) {
      return sendError(res, 409, 'This class is archived and is no longer accepting new students.', 'CLASS_ARCHIVED');
    }
    // A suspended or removed teacher's class takes no new members (accountStatus.service.js); the teacher id is not sent.
    if (!await require('../services/accountStatus.service').teacherAcceptsWork(anyClass.teacher)) {
      return sendError(res, 403, 'This class is not accepting new students right now. Contact your teacher.', 'TEACHER_ACCOUNT_INACTIVE');
    }

    const { teacher: _teacher, ...shown } = anyClass.toJSON();
    return sendSuccess(res, shown);
  } catch (err) {
    return sendError(res, 500, "Failed to verify join code");
  }
}

async function getClassStudents(req, res) {
  try {
    const { classId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(classId)) {
      return sendError(res, 400, "Invalid class id");
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, "Unauthorized");
    }

    const classDoc = await Class.findOne({
      _id: classId,
      teacher: teacherId,
      isActive: true,
    });

    if (!classDoc) {
      return sendError(res, 404, "Class not found");
    }

    const memberships = await Membership.find({
      class: classDoc._id,
      status: "active",
    })
      .sort({ joinedAt: -1 })
      .populate("student", "_id email displayName");

    const progressByStudent = await draftComparison.classProgressSummaries(classDoc._id);
    const students = memberships
      .map((m) => {
        const student = m && m.student;
        if (!student || typeof student !== "object") return null;

        const email = student.email || "";
        const name = student.displayName || email;
        const joinedAt = m.joinedAt ? new Date(m.joinedAt).toISOString() : null;

        return {
          id: String(student._id),
          name,
          email,
          joinedAt,
          progress: progressByStudent.get(String(student._id)) || null,
        };
      })
      .filter(Boolean);

    return sendSuccess(res, students);
  } catch (err) {
    return sendError(res, 500, "Failed to fetch class students");
  }
}

async function getStudentProgress(req, res) {
  try {
    const progress = await draftComparison.studentProgress(req.params.classId, req.params.studentId, req.user);
    return sendSuccess(res, progress);
  } catch (error) {
    return sendError(res, error?.statusCode || 500, error?.message || "Failed to load student progress");
  }
}

async function removeStudentFromClass(req, res) {
  try {
    const { classId, studentId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(classId)) {
      return sendError(res, 400, "Invalid class id");
    }

    if (!mongoose.Types.ObjectId.isValid(studentId)) {
      return sendError(res, 400, "Invalid student id");
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, "Unauthorized");
    }

    const classDoc = await Class.findOne(withActiveStatus({
      _id: classId,
      teacher: teacherId,
      isActive: true,
    }));

    if (!classDoc) {
      return sendError(res, 404, "Class not found");
    }

    const membership = await Membership.findOneAndUpdate({
      class: classDoc._id,
      student: studentId,
      status: "active",
    }, { $set: { status: 'left' } }, { new: true });

    if (!membership) {
      return sendError(res, 404, "Student is not in this class");
    }

    await releaseStudentSeats(teacherId, 1);

    classDoc.updatedAt = new Date();
    await classDoc.save();

    return sendSuccess(res, membership);
  } catch (err) {
    return sendError(res, 500, "Failed to remove student from class");
  }
}

/** Teacher only: who handed in what, and when, for every assignment of the class (one request for the class page). */
async function getClassSubmissionActivity(req, res) {
  try {
    const teacherId = req.user._id;
    const classDoc = await Class.findOne({ _id: req.params.classId, teacher: teacherId, isActive: true }).select("_id").lean();
    if (!classDoc) return sendError(res, 404, "Class not found");
    res.set("Cache-Control", "no-store");
    return sendSuccess(res, await classSubmissionActivity({ classId: classDoc._id, teacherId }));
  } catch {
    return sendError(res, 500, "Failed to fetch submission activity");
  }
}

async function getClassSummary(req, res) {
  try {
    const { classId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(classId)) {
      return sendError(res, 400, "Invalid class id");
    }

    const user = req.user;
    if (!user || !user._id || !user.role) {
      return sendError(res, 401, "Unauthorized");
    }

    const classDoc = await Class.findOne({
      _id: classId,
      isActive: true,
    }).populate("teacher", "_id email displayName photoURL role");

    if (!classDoc) {
      return sendError(res, 404, "Class not found");
    }

    const teacherId =
      classDoc.teacher && classDoc.teacher._id
        ? classDoc.teacher._id
        : classDoc.teacher;

    if (user.role === "teacher") {
      if (String(teacherId) !== String(user._id)) {
        return sendError(res, 403, "Forbidden");
      }
    } else {
      const membership = await Membership.findOne({
        class: classDoc._id,
        student: user._id,
        status: "active",
      });

      if (!membership) {
        return sendError(res, 403, "Forbidden");
      }
    }

    const studentsCount = await Membership.countDocuments({
      class: classDoc._id,
      status: "active",
    });

    const assignmentsCount = await Assignment.countDocuments({
      class: classDoc._id,
      isActive: true,
    });

    const activeAssignments = await Assignment.find({
      class: classDoc._id,
      isActive: true,
    }).select('_id class resourceType').lean();
    const activeAssignmentIds = activeAssignments.map(item => item._id);

    // Count submissions from ALL three submission types in parallel.
    // - Submission         → essay/file-upload assignments  (has a `class` field)
    // - FlashcardSubmission → flashcard assignments          (only has `assignmentId`, no `class`)
    // - WorksheetSubmission → worksheet assignments          (only has `assignmentId`, no `class`)
    const { countsByAssignment } = await currentRosterAssignmentCounts(activeAssignments, [
      { type: 'essay', model: Submission, assignmentField: 'assignment', studentField: 'student' },
      // Speaking work is a Submission too (sourceKind 'audio').
      { type: 'speaking', model: Submission, assignmentField: 'assignment', studentField: 'student' },
      { type: 'flashcard', model: FlashcardSubmission, assignmentField: 'assignmentId', studentField: 'userId' },
      { type: 'worksheet', model: WorksheetSubmission, assignmentField: 'assignmentId', studentField: 'studentId' }
    ]);
    const submissionsCount = [...countsByAssignment.values()].reduce((sum, count) => sum + count, 0);

    // Get the latest timestamp from class, assignments, and ALL submission types.
    const classUpdatedAt = classDoc.updatedAt || classDoc.createdAt;

    const latestAssignment = await Assignment.findOne({
      class: classDoc._id,
      isActive: true,
    })
      .sort({ updatedAt: -1 })
      .select("updatedAt");

    // Find the most-recent submission across all three models.
    const [latestEssay, latestFlashcard, latestWorksheet] =
      activeAssignmentIds.length
        ? await Promise.all([
            Submission.findOne({ assignment: { $in: activeAssignmentIds } })
              .sort({ updatedAt: -1 })
              .select("updatedAt"),
            FlashcardSubmission.findOne({
              assignmentId: { $in: activeAssignmentIds },
            })
              .sort({ submittedAt: -1 })
              .select("submittedAt"),
            WorksheetSubmission.findOne({
              assignmentId: { $in: activeAssignmentIds },
            })
              .sort({ updatedAt: -1 })
              .select("updatedAt"),
          ])
        : [null, null, null];

    const assignmentUpdatedAt = latestAssignment?.updatedAt || classUpdatedAt;
    const submissionUpdatedAt = new Date(
      Math.max(
        new Date(classUpdatedAt).getTime(),
        latestEssay?.updatedAt ? new Date(latestEssay.updatedAt).getTime() : 0,
        latestFlashcard?.submittedAt
          ? new Date(latestFlashcard.submittedAt).getTime()
          : 0,
        latestWorksheet?.updatedAt
          ? new Date(latestWorksheet.updatedAt).getTime()
          : 0,
      ),
    );

    const lastEdited = new Date(
      Math.max(
        new Date(classUpdatedAt).getTime(),
        new Date(assignmentUpdatedAt).getTime(),
        new Date(submissionUpdatedAt).getTime(),
      ),
    );

    const teacher = classDoc.teacher;
    const teacherEmail = teacher && teacher.email ? teacher.email : "";
    const teacherName =
      (teacher && (teacher.displayName || teacher.email)) || "";

    return sendSuccess(res, {
      id: String(classDoc._id),
      name: classDoc.name,
      description: classDoc.description || "",
      subjectLevel: classDoc.subjectLevel || "",
      startDate: classDoc.startDate
        ? new Date(classDoc.startDate).toISOString()
        : null,
      endDate: classDoc.endDate
        ? new Date(classDoc.endDate).toISOString()
        : null,
      bannerUrl: classDoc.bannerUrl || "",
      joinCode: classDoc.joinCode,
      status: classDoc.status || 'active',
      archivedAt: classDoc.archivedAt || null,
      gradingScale: classDoc.gradingScale,
      // Students get a display name only.
      ...(user.role === "student" ? { teacherDisplayName: require("../services/studentTeacherIdentity.service").teacherDisplayName(teacher) } : { teacher: {
        id: teacher && teacher._id ? String(teacher._id) : String(teacherId),
        name: teacherName,
        email: teacherEmail,
      } }),
      studentsCount,
      assignmentsCount,
      submissionsCount,
      lastEdited: lastEdited.toISOString(),
    });
  } catch (err) {
    return sendError(res, 500, "Failed to fetch class summary");
  }
}

async function uploadClassBanner(req, res) {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      tryDeleteUploadedFile(req.file);
      return sendError(res, 400, "Invalid class id");
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      tryDeleteUploadedFile(req.file);
      return sendError(res, 401, "Unauthorized");
    }

    const classDoc = await Class.findOne(withActiveStatus({
      _id: id,
      teacher: teacherId,
      isActive: true,
    }));

    if (!classDoc) {
      tryDeleteUploadedFile(req.file);
      return sendError(res, 404, "Class not found");
    }

    if (!req.file || !req.file.filename) {
      return sendError(res, 400, "No file provided");
    }

    const fileUrl = `/uploads/class-banners/${req.file.filename}`;

    classDoc.bannerUrl = fileUrl;
    await classDoc.save();

    const size = req.uploadSizeMB;
    if (typeof size === "number" && Number.isFinite(size) && size > 0) {
      await incrementUsage(teacherId, { storageMB: size });
    }

    return res.json({
      success: true,
      fileUrl,
      fileName: req.file.filename,
    });
  } catch (err) {
    tryDeleteUploadedFile(req.file);
    return sendError(res, 500, "Failed to upload banner");
  }
}

async function inviteStudents(req, res) {
  try {
    const { classId } = req.params;
    const { emails } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(classId)) {
      return sendError(res, 400, "Invalid class id");
    }

    if (!Array.isArray(emails) || emails.length === 0 || emails.length > 25) {
      return sendError(res, 400, "emails array is required");
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const invalidEmails = emails.filter((email) => typeof email !== 'string' || email.length > 254 || !emailRegex.test(email.trim()));
    if (invalidEmails.length > 0) {
      return sendError(
        res,
        400,
        `Invalid email format: ${invalidEmails.join(", ")}`,
      );
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, "Unauthorized");
    }

    const classDoc = await Class.findOne(withActiveStatus({
      _id: classId,
      teacher: teacherId,
      isActive: true,
    }));

    if (!classDoc) {
      return sendError(res, 404, "Class not found");
    }

    const normalizedEmails = [...new Set(emails.map(email => email.trim().toLowerCase()))];
    const results = [];
    const joinUrl = buildJoinUrl(req, classDoc.joinCode);

    for (const trimmedEmail of normalizedEmails) {

      try {
        // Check if user already exists
        const existingUser = await User.findOne({ email: trimmedEmail });

        // Check if student is already a member
        if (existingUser) {
          const existingMembership = await Membership.findOne({
            class: classDoc._id,
            student: existingUser._id,
            status: "active",
          });

          if (existingMembership) {
            results.push({
              email: trimmedEmail,
              status: "already_joined",
              message: "Student is already a member of this class",
            });
            continue;
          }
        }

        // Check if invitation already exists and is valid
        const existingInvitation = await Invitation.findValidInvitation(
          classDoc._id,
          trimmedEmail,
        );
        if (existingInvitation && !existingInvitation.deliveryStatus) {
          results.push({ email: trimmedEmail, status: 'error', message: 'Earlier invitation delivery cannot be verified. Contact support before resending.' });
          continue;
        }
        if (existingInvitation && ['sent', 'sending'].includes(existingInvitation.deliveryStatus)) {
          results.push({
            email: trimmedEmail,
            status: "already_invited",
            message: "Invitation already sent",
            invitationId: existingInvitation._id,
          });
          continue;
        }

        // Create new invitation
        let invitation = existingInvitation;
        if (!invitation) {
          try {
            invitation = await Invitation.create({ class: classDoc._id, teacher: teacherId, email: trimmedEmail, deliveryStatus: 'pending' });
          } catch (error) {
            if (error.code !== 11000) throw error;
            results.push({ email: trimmedEmail, status: 'error', message: 'An earlier invitation exists and requires review before resending.' });
            continue;
          }
        }
        const claimed = await Invitation.findOneAndUpdate({ _id: invitation._id, deliveryStatus: { $in: ['pending', 'failed'] } },
          { $set: { deliveryStatus: 'sending', deliveryAttemptedAt: new Date() } }, { returnDocument: 'after' });
        if (!claimed) {
          results.push({ email: trimmedEmail, status: 'already_invited', message: 'Invitation delivery is already in progress or completed' });
          continue;
        }

        // Send email invitation
        const emailResult = await sendInvitationEmail({
          to: trimmedEmail,
          className: classDoc.name,
          classCode: classDoc.joinCode,
          joinUrl,
          teacherName: req.user?.displayName || req.user?.email,
        });

        if (emailResult.success) {
          await Invitation.updateOne({ _id: invitation._id, deliveryStatus: 'sending' }, { $set: { deliveryStatus: 'sent' } });
          results.push({
            email: trimmedEmail,
            status: "invited",
            message: "Invitation sent successfully",
            invitationId: invitation._id,
            joinUrl,
            joinCode: classDoc.joinCode,
            expiresAt: invitation.expiresAt,
          });
        } else {
          await Invitation.updateOne({ _id: invitation._id, deliveryStatus: 'sending' }, { $set: { deliveryStatus: 'failed' } });
          results.push({
            email: trimmedEmail,
            status: "error",
            message: 'Invitation created, but email delivery failed. Retry safely later.',
          });
        }
      } catch (err) {
        results.push({
          email: trimmedEmail,
          status: "error",
          message: "Invitation could not be completed. Please try again or contact support.",
        });
      }
    }

    return sendSuccess(res, {
      classId: classDoc._id,
      className: classDoc.name,
      results,
      summary: {
        total: normalizedEmails.length,
        invited: results.filter((r) => r.status === "invited").length,
        already_joined: results.filter((r) => r.status === "already_joined")
          .length,
        already_invited: results.filter((r) => r.status === "already_invited")
          .length,
        errors: results.filter((r) => r.status === "error").length,
      },
    });
  } catch (err) {
    return sendError(res, 500, "Failed to send invitations");
  }
}

async function getClassInvitations(req, res) {
  try {
    const { classId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(classId)) {
      return sendError(res, 400, "Invalid class id");
    }

    const teacherId = req.user && req.user._id;
    if (!teacherId) {
      return sendError(res, 401, "Unauthorized");
    }

    const classDoc = await Class.findOne(withActiveStatus({
      _id: classId,
      teacher: teacherId,
      isActive: true,
    }));

    if (!classDoc) {
      return sendError(res, 404, "Class not found");
    }

    const invitations = await Invitation.find({ class: classDoc._id })
      .sort({ invitedAt: -1 })
      .select("email status invitedAt expiresAt acceptedAt token");

    return sendSuccess(res, invitations);
  } catch (err) {
    return sendError(res, 500, "Failed to fetch invitations");
  }
}

module.exports = {
  createClass,
  getClassSubmissionActivity,
  getCopyableClasses,
  getSemesterCopyPreview,
  copySemester,
  getMyClasses,
  updateClass,
  deleteClass,
  archiveOwnedClass,
  unarchiveOwnedClass,
  joinByCode,
  getClassSummary,
  getClassStudents,
  getStudentProgress,
  removeStudentFromClass,
  inviteStudents,
  getClassInvitations,
  uploadClassBanner,
};
