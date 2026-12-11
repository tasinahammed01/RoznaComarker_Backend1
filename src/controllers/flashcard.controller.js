const mongoose = require("mongoose");
const debugLog = (...args) => { if (process.env.NODE_ENV !== 'production') console.log(...args); };
const { v4: uuidv4 } = require("uuid");
const FlashcardSet = require("../models/FlashcardSet");
const FlashcardSubmission = require("../models/FlashcardSubmission");
const Class = require("../models/class.model");
const Membership = require("../models/membership.model");
const Assignment = require("../models/assignment.model");
const FlashcardAnswerCheck = require("../models/FlashcardAnswerCheck");
const { createNotification } = require("../services/notification.service");
const logger = require("../utils/logger");
const {
  generateFeatureJson,
  validateFlashcardOutput,
  featureErrorHttp,
} = require("../services/featureGemini.service");
const { gradeFlashcardAnswer } = require("../services/flashcardAnswerGrading.service");

function sendSuccess(res, data, statusCode = 200) {
  return res.status(statusCode).json({ success: true, data });
}

function sendError(res, statusCode, message, code) {
  return res.status(statusCode).json({ success: false, message, ...(code ? { code } : {}) });
}

function normalizeGeneratedJsonText(value) {
  return String(value || "")
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .replace(/^\uFEFF/, "")
    .trim();
}

function sanitizeJsonLikeText(value) {
  const source = String(value || "");
  let result = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];

    if (inString) {
      if (escaped) {
        result += ch;
        escaped = false;
        continue;
      }

      if (ch === "\\") {
        result += ch;
        escaped = true;
        continue;
      }

      if (ch === '"') {
        result += ch;
        inString = false;
        continue;
      }

      if (ch === "\r") {
        continue;
      }

      if (ch === "\n") {
        result += "\\n";
        continue;
      }

      if (ch === "\t") {
        result += " ";
        continue;
      }

      result += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
    }

    result += ch;
  }

  return result;
}

function unwrapGeneratedCards(parsed) {
  if (Array.isArray(parsed)) {
    return parsed;
  }

  if (parsed && Array.isArray(parsed.flashcards)) {
    return parsed.flashcards;
  }

  if (parsed && Array.isArray(parsed.cards)) {
    return parsed.cards;
  }

  return null;
}

function tryParseGeneratedCards(rawText) {
  const sanitized = sanitizeJsonLikeText(rawText).trim();
  if (!sanitized) {
    return null;
  }

  const candidates = [sanitized];

  if (sanitized.startsWith("[") && !sanitized.endsWith("]")) {
    candidates.push(`${sanitized}]`);
  }

  if (sanitized.startsWith("[")) {
    candidates.push(sanitized.replace(/,\s*]$/, "]"));
  }

  const seen = new Set();
  for (const candidate of candidates) {
    const normalizedCandidate = candidate.trim();
    if (!normalizedCandidate || seen.has(normalizedCandidate)) {
      continue;
    }
    seen.add(normalizedCandidate);

    try {
      const parsed = JSON.parse(normalizedCandidate);
      const cards = unwrapGeneratedCards(parsed);
      if (cards) {
        return cards;
      }
    } catch {
      continue;
    }
  }

  return null;
}

function recoverGeneratedCards(rawText) {
  const sanitized = sanitizeJsonLikeText(rawText);
  const firstBracketIndex = sanitized.indexOf("[");
  const source =
    firstBracketIndex >= 0 ? sanitized.slice(firstBracketIndex + 1) : sanitized;
  const recovered = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];

    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }

      if (ch === "\\") {
        escaped = true;
        continue;
      }

      if (ch === '"') {
        inString = false;
      }

      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === "{") {
      if (depth === 0) {
        start = i;
      }
      depth += 1;
      continue;
    }

    if (ch === "}" && depth > 0) {
      depth -= 1;

      if (depth === 0 && start >= 0) {
        const snippet = source.slice(start, i + 1);
        try {
          const parsed = JSON.parse(snippet);
          recovered.push(parsed);
        } catch {
          start = -1;
          continue;
        }
        start = -1;
      }
    }
  }

  return recovered;
}

function buildFlashcardPrompt(topic, template, count, language) {
  const base = `Generate exactly ${count} unique flashcards grounded only in this source content: "${topic}".
Write every card in ${language}.
Return JSON only in exactly this top-level shape: {"flashcards":[{"front":"string","back":"string"}]}.
Do not include markdown fences, comments, headings, or text outside the JSON object.
Every item must contain non-empty "front" and "back" strings. Do not invent facts unsupported by the source.`;

  const templateInstructions = {
    "term-def": `
Template: TERM AND DEFINITION
- front: A single vocabulary term or key concept (2-5 words max)
- back: A clear, concise definition (1-2 sentences max)
- Example: front="Photosynthesis", back="The process by which plants use sunlight, water, and CO2 to produce glucose and oxygen."
- Do NOT include the term name in the back text.`,

    qa: `
Template: QUESTION AND ANSWER
- front: A specific, answerable question about the topic
- back: The exact correct answer (concise, 1 sentence)
- Example: front="What gas do plants release during photosynthesis?", back="Oxygen (O2)"
- Questions should have ONE clear correct answer, not open-ended essays.
- Vary question types: what, why, how, which, when.`,

    concept: `
Template: CONCEPT EXPLANATION
- front: A concept name or "How does X work?" style prompt
- back: A rich explanation with: (1) what it is, (2) how it works, (3) a real-world example. Use 3-5 sentences.
- Example: front="Natural selection", back="Natural selection is the mechanism by which organisms with favorable traits survive and reproduce more. Over time, these traits become more common in the population. For example, darker moths survived better in industrial England because they were harder for birds to spot on soot-covered trees."`,
  };

  const instruction =
    templateInstructions[template] || templateInstructions["term-def"];
  return `${base}\n${instruction}\nReturn exactly ${count} items in the flashcards array.`;
}

const FLASHCARD_RESPONSE_SCHEMA = Object.freeze({
  type: "object",
  properties: { flashcards: { type: "array", items: { type: "object",
    properties: { front: { type: "string" }, back: { type: "string" } },
    required: ["front", "back"], additionalProperties: false } } },
  required: ["flashcards"],
  additionalProperties: false,
});

function normalizeGeneratedCards(cards, requestedCount) {
  const unique = [];
  const seen = new Set();

  for (const card of Array.isArray(cards) ? cards : []) {
    const front =
      typeof card?.front === "string"
        ? card.front.replace(/\s+/g, " ").trim()
        : "";
    const back =
      typeof card?.back === "string"
        ? card.back.replace(/\s+/g, " ").trim()
        : "";

    if (!front || !back) {
      continue;
    }

    const key = `${front}__${back}`;
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    unique.push({ front, back });
  }

  if (Number.isFinite(requestedCount) && requestedCount > 0) {
    return unique.slice(0, requestedCount);
  }

  return unique;
}

/**
 * Search Unsplash for images based on a query
 * Returns an array of image URLs
 */
async function searchUnsplashImages(query, perPage = 1) {
  try {
    const unsplashAccessKey = process.env.UNSPLASH_ACCESS_KEY;
    if (!unsplashAccessKey) {
      console.warn("[UNSPLASH] UNSPLASH_ACCESS_KEY not configured");
      return [];
    }

    // Add 10-second timeout to prevent hanging on slow networks
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
      const response = await fetch(
        `https://api.unsplash.com/search/photos?query=${encodeURIComponent(query)}&per_page=${perPage}`,
        {
          headers: {
            Authorization: `Client-ID ${unsplashAccessKey}`,
          },
          signal: controller.signal,
        },
      );

      clearTimeout(timeoutId);

      if (!response.ok) {
        console.warn(
          "[UNSPLASH] Search failed:",
          response.status,
          response.statusText,
        );
        return [];
      }

      const data = await response.json();
      return data.results?.map((result) => result.urls?.regular) || [];
    } catch (fetchError) {
      clearTimeout(timeoutId);
      if (fetchError.name === "AbortError") {
        console.warn("[UNSPLASH] Search timeout after 10 seconds for query:", query);
      } else {
        console.error("[UNSPLASH] Search error:", fetchError.message);
      }
      return [];
    }
  } catch (error) {
    console.error("[UNSPLASH] Outer search error:", error.message);
    return [];
  }
}

/**
 * Add images to flashcard cards using Unsplash
 * Searches for images based on the card's front text (term/concept)
 */
async function addImagesToCards(cards, content) {
  const cardsWithImages = await Promise.all(
    cards.map(async (card, index) => {
      // Use the card's front text as search query
      const searchQuery = card.front || card.question || content || "education";
      const images = await searchUnsplashImages(searchQuery, 1);

      return {
        ...card,
        frontImage: images[0] || null,
        backImage: null, // Could add back images if needed
      };
    }),
  );

  return cardsWithImages;
}

async function generateFlashcards(req, res) {
  debugLog("[FLASHCARD GENERATION START] Request received");

  try {
    const { content, template, cardCount, language, addImage, includeImages } =
      req.body;
    const count =
      cardCount === "auto" || !cardCount ? 10 : parseInt(cardCount) || 10;
    const resolvedTemplate = ["term-def", "qa", "concept"].includes(template)
      ? template
      : "term-def";
    const resolvedLanguage = language || "English";
    const shouldAddImages = addImage || includeImages;
    const normalizedContent = String(content || "").trim();
    if (normalizedContent.length < 3) {
      return sendError(res, 400, "Add a little more content so Rubrilo can create useful flashcards.", "INSUFFICIENT_FLASHCARD_CONTENT");
    }

    debugLog("[FLASHCARD GENERATION] Parameters:", {
      contentLength: String(content || "").length,
      template: resolvedTemplate,
      count,
      language: resolvedLanguage,
      addImages: shouldAddImages,
    });

    const userPrompt = buildFlashcardPrompt(
      normalizedContent,
      resolvedTemplate,
      count,
      resolvedLanguage,
    );

    const generated = await generateFeatureJson(
      "flashcard",
      [
        {
          role: "system",
          content: `You are a flashcard generation assistant.
You must respond with ONLY one valid JSON object containing a flashcards array.
Do not write any explanation, introduction, or conclusion.
Do not use markdown or code fences.
Your entire response must start with { and end with }.
No text before {. No text after }.`,
        },
        {
          role: "user",
          content: userPrompt,
        },
      ],
      { validateValue: (value) => validateFlashcardOutput(value, count, resolvedTemplate),
        responseSchema: FLASHCARD_RESPONSE_SCHEMA, schemaName: "flashcard_generation" },
    );
    let cards = generated.value;

    // Add images if requested
    if (shouldAddImages) {
      debugLog(
        "[FLASHCARD GENERATION] Adding images to flashcards via Unsplash",
      );
      try {
        cards = await addImagesToCards(cards, content);
        debugLog(
          "[FLASHCARD GENERATION] Successfully added images to",
          cards.length,
          "cards",
        );
      } catch (imageError) {
        console.error(
          "[FLASHCARD GENERATION] Image addition failed, continuing without images:",
          imageError.message,
        );
        // Continue without images rather than failing
      }
    }

    debugLog(
      "[FLASHCARD GENERATION COMPLETE] Successfully generated",
      cards.length,
      "flashcards",
    );
    logger.metric({ event: "flashcard.generation.completed", template: resolvedTemplate,
      requestedCount: count, returnedCount: cards.length, model: generated.metadata?.model || null,
      attempts: generated.metadata?.attemptCount || 1, durationMs: generated.metadata?.durationMs || null });
    return sendSuccess(res, cards);
  } catch (error) {
    logger.error({
      message: "Flashcard generation failed",
      code: error?.code || "INTERNAL_ERROR",
      provider: error?.provider || null,
      model: error?.model || null,
      status: Number(error?.status) || null,
    });
    const mapped = featureErrorHttp(error);
    if (error?.code === "AI_OUTPUT_VALIDATION_FAILED" || error?.code === "FEATURE_OUTPUT_VALIDATION_FAILED") {
      logger.metric({ event: "flashcard.output.validation_failed", template: req.body?.template || null,
        model: error?.model || null, jsonPath: error?.jsonPath || null,
        validationCode: error?.validationCode || error?.code, itemCount: null });
    }
    return sendError(res, mapped.status, mapped.message,
      mapped.status === 502 ? "FLASHCARD_OUTPUT_INVALID" : undefined);
  }
}

async function getAllSets(req, res) {
  try {
    const ownerId = req.user._id;
    const rawSets = await FlashcardSet.find({ ownerId })
      .sort({ updatedAt: -1 })
      .select(
        "title description visibility language updatedAt cards assignedClasses",
      )
      .lean();

    const sets = rawSets.map((set) => {
      const cardCount = Array.isArray(set.cards) ? set.cards.length : 0;
      const { cards, ...rest } = set;
      return { ...rest, cardCount };
    });

    return sendSuccess(res, sets);
  } catch (err) {
    return sendError(res, 500, "Internal server error");
  }
}

const TEMPLATE_MAP = {
  "term-def": "term-def",
  term_def: "term-def",
  "Term and definition": "term-def",
  "term and definition": "term-def",
  "term-definition": "term-def",
  qa: "qa",
  "question-answer": "qa",
  "Question and answer": "qa",
  concept: "concept",
  "concept-explanation": "concept",
  "Concept explanation": "concept",
};

async function createSet(req, res) {

  try {
    const ownerId = req.user._id;
    const { template, cards, title, description, ...rest } = req.body;

    if (!title || !String(title).trim()) {
      return sendError(res, 400, "Title is required");
    }
    if (!Array.isArray(cards) || cards.length === 0) {
      return sendError(res, 400, "At least one card is required");
    }

    const resolvedTemplate = TEMPLATE_MAP[template] ?? "term-def";
    const stampedCards = cards.map((c) => ({
      front: typeof c.front === "string" ? c.front.trim() : c.front,
      back: typeof c.back === "string" ? c.back.trim() : c.back,
      frontImage: c.frontImage ?? null,
      backImage: c.backImage ?? null,
      order: typeof c.order === "number" ? c.order : 0,
      template: resolvedTemplate,
    }));

    const set = await FlashcardSet.create({
      ...rest,
      title: String(title).trim(),
      description: description ? String(description).trim() : "",
      template: resolvedTemplate,
      cards: stampedCards,
      ownerId,
    });
    return sendSuccess(res, set, 201);
  } catch (err) {
    console.error("[CREATE FLASHCARD] Error:", err.message);
    console.error(
      "[CREATE FLASHCARD] Full error:",
      JSON.stringify(err, null, 2),
    );
    if (err.name === "ValidationError") {
      console.error("[CREATE FLASHCARD] Validation errors:", err.errors);
      return sendError(
        res,
        400,
        `Validation failed: ${Object.values(err.errors)
          .map((e) => e.message)
          .join(", ")}`,
      );
    }
    if (err.code === 11000) {
      console.error("[CREATE FLASHCARD] Duplicate key error:", err.keyValue);
      return sendError(res, 409, "Duplicate key conflict");
    }
    return sendError(res, 500, "Internal server error");
  }
}

async function getSetById(req, res) {
  try {
    const { id } = req.params;
    const role = req.user.role;

    if (role === "student") {
      const studentId = req.user && req.user._id;
      const set = await FlashcardSet.findById(id).lean();
      if (!set) {
        return sendError(res, 404, "Flashcard set not found");
      }

      // No owner, no share link, no folder: a student gets the cards and the title.
      const forStudent = require("../services/studentTeacherIdentity.service").flashcardSetForStudent;
      if (set.visibility !== "private") {
        return sendSuccess(res, forStudent(set));
      }

      const memberships = await Membership.find({
        student: studentId,
        status: "active",
      })
        .select("class")
        .lean();

      const activeClassIds = (memberships || []).map((m) => String(m.class));
      if (activeClassIds.length === 0) {
        return sendError(res, 403, "Forbidden");
      }

      const assignedClassIds = Array.isArray(set.assignedClasses)
        ? set.assignedClasses.map((clsId) => String(clsId))
        : [];

      const hasAssignedClassAccess = assignedClassIds.some((clsId) =>
        activeClassIds.includes(clsId),
      );

      if (!hasAssignedClassAccess) {
        const assignment = await Assignment.findOne({
          resourceType: "flashcard",
          resourceId: String(id),
          class: { $in: activeClassIds },
          isActive: true,
        })
          .select("_id")
          .lean();

        if (!assignment) {
          return sendError(res, 403, "Forbidden");
        }
      }

      return sendSuccess(res, forStudent(set));
    }

    const set = await FlashcardSet.findOne({ _id: id, ownerId: req.user._id });
    if (!set) {
      return sendError(res, 404, "Flashcard set not found");
    }
    return sendSuccess(res, set);
  } catch (err) {
    return sendError(res, 500, "Internal server error");
  }
}

async function updateSet(req, res) {
  try {
    const { id } = req.params;
    const { title, ...rest } = req.body;

    if (title !== undefined && !String(title).trim()) {
      return sendError(res, 400, "Title cannot be empty");
    }

    const updateData =
      title !== undefined ? { ...rest, title: String(title).trim() } : rest;

    const set = await FlashcardSet.findOneAndUpdate(
      { _id: id, ownerId: req.user._id },
      { $set: updateData },
      { new: true, runValidators: true },
    );
    if (!set) {
      return sendError(res, 404, "Flashcard set not found or not authorised");
    }
    return sendSuccess(res, set);
  } catch (err) {
    return sendError(res, 500, "Internal server error");
  }
}

async function deleteSet(req, res) {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const { id } = req.params;
    const userId = req.user._id;

    // Verify ownership
    const set = await FlashcardSet.findOne({
      _id: id,
      ownerId: userId,
    }).session(session);
    if (!set) {
      await session.abortTransaction();
      session.endSession();
      return sendError(res, 404, "Flashcard set not found or not authorised");
    }

    // Find all active assignments referencing this flashcard set
    const assignments = await Assignment.find({
      resourceType: "flashcard",
      resourceId: String(id),
      isActive: true,
    })
      .select("_id class")
      .session(session);

    const assignmentIds = (assignments || []).map((a) => a._id);
    const affectedClassIds = (assignments || [])
      .map((a) => a.class)
      .filter(Boolean);

    // Cascade 1: Deactivate assignments
    if (assignmentIds.length > 0) {
      await Assignment.updateMany(
        { _id: { $in: assignmentIds } },
        { $set: { isActive: false } },
        { session },
      );
    }

    // Cascade 2: Delete flashcard submissions linked to these assignments
    if (assignmentIds.length > 0) {
      await FlashcardSubmission.deleteMany(
        { assignmentId: { $in: assignmentIds } },
        { session },
      );
    }

    // Cascade 3: Delete all flashcard submissions directly linked to this set
    await FlashcardSubmission.deleteMany({ flashcardSetId: id }, { session });

    // Delete the flashcard set itself (this also removes it from FlashcardSet.assignedClasses arrays)
    await FlashcardSet.deleteOne({ _id: id }, { session });

    await session.commitTransaction();
    session.endSession();

    // Fire-and-forget notifications to affected students
    if (assignmentIds.length > 0) {
      setImmediate(async () => {
        try {
          const memberships = await Membership.find({
            class: { $in: affectedClassIds },
            status: "active",
          })
            .select("student")
            .lean();

          const studentIds = (memberships || [])
            .map((m) => m.student)
            .filter(Boolean);
          const teacherDisplay = String(
            req.user.displayName || req.user.email || "Teacher",
          );

          await Promise.all(
            studentIds.map((sId) =>
              createNotification({
                recipientId: sId,
                actorId: userId,
                type: "assignment_removed",
                title: "Flashcard set removed",
                description: `${teacherDisplay} removed the flashcard set "${set.title}"`,
                data: {
                  resourceType: "flashcard",
                  resourceId: String(id),
                  assignmentIds: assignmentIds.map(String),
                },
              }),
            ),
          );
        } catch (notifyErr) {
          logger.warn("deleteSet: notification error", notifyErr);
        }
      });
    }

    return sendSuccess(res, { message: "Flashcard set deleted successfully" });
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    logger.error("deleteSet failed", err);
    return sendError(res, 500, "Internal server error");
  }
}

async function submitStudySession(req, res) {
  try {
    const { id } = req.params;
    const userId = req.user._id;

    const existing = await FlashcardSubmission.findOne({
      flashcardSetId: id,
      userId,
    });
    if (existing) {
      return res.status(200).json({
        success: true,
        data: existing,
        message: "Previous submission returned (first-only policy)",
      });
    }
    // A suspended or removed teacher's set takes no new work (accountStatus.service.js).
    const set = mongoose.Types.ObjectId.isValid(id) ? await FlashcardSet.findById(id).select("ownerId").lean() : null;
    if (set && !await require("../services/accountStatus.service").teacherAcceptsWork(set.ownerId)) {
      return sendError(res, 403, "This class is not accepting new work right now. Contact your teacher.", "TEACHER_ACCOUNT_INACTIVE");
    }

    const submission = await FlashcardSubmission.create({
      flashcardSetId: id,
      userId,
      results: req.body.results,
      score: req.body.score,
      timeTaken: req.body.timeTaken,
    });

    return res.status(201).json({ success: true, data: submission });
  } catch (err) {
    return sendError(res, 500, "Internal server error");
  }
}

async function assignSet(req, res) {
  try {
    const { id } = req.params;
    const { classId, title, deadline } = req.body;

    if (!classId) {
      return sendError(res, 400, "classId is required");
    }
    if (!mongoose.Types.ObjectId.isValid(classId)) {
      return sendError(
        res,
        400,
        "Invalid classId format — classId must be a valid MongoDB ObjectId (24-character hex string)",
      );
    }

    const teacherId = req.user._id;
    const cls = await Class.findOne({ _id: classId, teacher: teacherId });
    if (!cls) {
      return sendError(res, 404, "Class not found or does not belong to you");
    }

    const set = await FlashcardSet.findOneAndUpdate(
      { _id: id, ownerId: teacherId },
      { $addToSet: { assignedClasses: classId } },
      { new: true },
    );
    if (!set) {
      return sendError(res, 404, "Flashcard set not found");
    }

    /** If caller provides title + deadline, also create an Assignment record so
     *  students see a proper assignment entry in their class detail view. */
    let assignment = null;
    if (title && deadline) {
      const parsedDeadline = new Date(deadline);
      if (
        !isNaN(parsedDeadline.getTime()) &&
        parsedDeadline.getTime() > Date.now()
      ) {
        let qrToken;
        for (let i = 0; i < 5; i++) {
          qrToken = uuidv4();
          try {
            assignment = await Assignment.create({
              title: String(title).trim(),
              writingType: "flashcard",
              resourceType: "flashcard",
              resourceId: String(id),
              deadline: parsedDeadline,
              class: classId,
              teacher: teacherId,
              qrToken,
            });
            break;
          } catch (err) {
            if (
              err &&
              err.code === 11000 &&
              err.keyPattern &&
              err.keyPattern.qrToken
            )
              continue;
            throw err;
          }
        }

        /** Fire-and-forget notifications to enrolled students */
        setImmediate(async () => {
          try {
            const memberships = await Membership.find({
              class: classId,
              status: "active",
            }).select("student");
            const studentIds = (memberships || [])
              .map((m) => m && m.student)
              .filter(Boolean);
            const teacherDisplay = String(
              req.user.displayName || req.user.email || "Teacher",
            );
            const className = cls.name ? String(cls.name) : "Class";
            await Promise.all(
              studentIds.map((sId) =>
                createNotification({
                  recipientId: sId,
                  actorId: teacherId,
                  type: "assignment_uploaded",
                  title: "New flashcard set assigned",
                  description: `${teacherDisplay} assigned a new flashcard set in ${className}: ${title}`,
                  data: {
                    classId: String(classId),
                    assignmentId: assignment ? String(assignment._id) : null,
                    resourceType: "flashcard",
                    resourceId: String(id),
                    route: {
                      path: "/student/my-classes/detail",
                      params: [String(classId)],
                    },
                  },
                }),
              ),
            );
          } catch (e) {
            logger.warn("assignSet: notification error", e);
          }
        });
      }
    }

    return res.json({
      success: true,
      message: "Assigned to class",
      data: { assignment },
    });
  } catch (err) {
    return sendError(res, 500, "Internal server error");
  }
}

/**
 * POST /api/flashcards/grade-answer — AI grades a Q&A student answer.
 * Called by the student flashcard player for every Q&A card submission.
 * Uses the same OpenAI client with temperature 0 so grading is deterministic.
 * @body {{ question: string, correctAnswer: string, studentAnswer: string }}
 * @returns {{ isCorrect: boolean }}
 */
async function gradeAnswer(req, res) {
  const startedAt = Date.now();
  const { id: setId, cardId } = req.params;
  const studentAnswer = String(req.body?.answer ?? '').trim();
  const assignmentId = req.body?.assignmentId || null;
  if (!studentAnswer) return sendError(res, 400, 'Answer is required.');
  try {
    const set = await FlashcardSet.findById(setId).select('template cards visibility').lean();
    const card = set?.cards?.find((item) => String(item._id) === String(cardId));
    if (!set || set.template !== 'qa' || !card) return sendError(res, 404, 'Question not found.');
    if (assignmentId) {
      const assignment = await Assignment.findOne({ _id: assignmentId, resourceType: 'flashcard', resourceId: String(setId), isActive: true }).select('class').lean();
      if (!assignment) return sendError(res, 404, 'Flashcard assignment not found.');
      const member = await Membership.exists({ class: assignment.class, student: req.user._id, status: 'active' });
      if (!member) return sendError(res, 403, 'Not enrolled in this class.');
    } else if (set.visibility === 'private') return sendError(res, 403, 'Forbidden.');
    const graded = await gradeFlashcardAnswer({ question: card.front, expectedAnswer: card.back, studentAnswer });
    const persisted = await FlashcardAnswerCheck.findOneAndUpdate(
      { flashcardSetId: setId, cardId, userId: req.user._id, assignmentId },
      { $setOnInsert: { studentAnswer, correctAnswer: card.back, isCorrect: graded.correct,
        gradingMethod: graded.gradingMethod, confidence: graded.confidence,
        explanation: graded.reason, checkedAt: new Date() } },
      { new: true, upsert: true, runValidators: true }
    );
    logger.metric({ event: 'flashcard.answer_check.completed', flashcardId: String(cardId),
      gradingMethod: persisted.gradingMethod, correct: persisted.isCorrect,
      model: graded.model || null, durationMs: Date.now() - startedAt });
    return sendSuccess(res, { correct: persisted.isCorrect, isCorrect: persisted.isCorrect,
      correctAnswer: persisted.correctAnswer, studentAnswer: persisted.studentAnswer,
      explanation: persisted.explanation, gradingMethod: persisted.gradingMethod,
      confidence: persisted.confidence, checkedAt: persisted.checkedAt });
  } catch (error) {
    logger.metric({ event: 'flashcard.answer_check.failed', flashcardId: String(cardId || ''),
      gradingMethod: null, correct: null, model: error?.model || null, durationMs: Date.now() - startedAt });
    return sendError(res, 503, "We couldn't check this answer right now. Please try again.", 'FLASHCARD_ANSWER_CHECK_FAILED');
  }
}

/**
 * POST /api/flashcards/:id/share — teacher generates a public share link.
 * @param {string} req.params.id — flashcard set id
 * @returns {{ shareUrl: string, shareToken: string }}
 */
async function shareFlashcardSet(req, res) {
  try {
    const { id } = req.params;
    const ownerId = req.user._id;

    const set = await FlashcardSet.findOne({ _id: id, ownerId });
    if (!set) return sendError(res, 404, "Flashcard set not found");

    const shareToken = set.shareToken || uuidv4();
    set.shareToken = shareToken;
    set.isPublic = true;
    await set.save();

    const frontendUrl = (
      process.env.FRONTEND_URL || "http://localhost:4200"
    ).replace(/\/$/, "");
    const shareUrl = `${frontendUrl}/shared/flashcards/${shareToken}`;

    return sendSuccess(res, { shareUrl, shareToken });
  } catch (err) {
    return sendError(res, 500, "Internal server error");
  }
}

/**
 * DELETE /api/flashcards/:id/share — teacher revokes the public share link.
 * @param {string} req.params.id — flashcard set id
 * @returns {{ message: string }}
 */
async function revokeShare(req, res) {
  try {
    const { id } = req.params;
    const ownerId = req.user._id;

    const set = await FlashcardSet.findOne({ _id: id, ownerId });
    if (!set) return sendError(res, 404, "Flashcard set not found");

    set.shareToken = null;
    set.isPublic = false;
    await set.save();

    return sendSuccess(res, { message: "Share link revoked" });
  } catch (err) {
    return sendError(res, 500, "Internal server error");
  }
}

/**
 * POST /api/flashcards/upload/flashcard-image — upload a flashcard image.
 * Accepts multipart/form-data with field name 'file'.
 * Returns { imageUrl: "/uploads/flashcards/abc123.png" }
 */
async function uploadFlashcardImage(req, res) {
  try {
    if (!req.file) {
      return sendError(res, 400, "No file uploaded");
    }

    const filePath = req.file.path;
    const fileName = req.file.filename;

    // Build the public URL
    const imageUrl = `/uploads/flashcards/${fileName}`;

    debugLog("[UPLOAD FLASHCARD IMAGE] File uploaded:", imageUrl);
    return sendSuccess(res, { imageUrl });
  } catch (err) {
    console.error("[UPLOAD FLASHCARD IMAGE] Error:", err);
    return sendError(res, 500, "Image upload failed");
  }
}

module.exports = {
  generateFlashcards,
  getAllSets,
  createSet,
  getSetById,
  updateSet,
  deleteSet,
  submitStudySession,
  assignSet,
  gradeAnswer,
  shareFlashcardSet,
  revokeShare,
  uploadFlashcardImage,
};
