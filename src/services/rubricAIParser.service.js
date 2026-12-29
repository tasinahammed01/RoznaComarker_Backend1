const { completeRubric } = require('./rubricCompletion.service');

function safeString(v) {
  return typeof v === 'string' ? v : (v == null ? '' : String(v));
}

function stripMarkdownCodeFences(text) {
  const raw = safeString(text).trim();
  if (!raw) return '';
  return raw
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/i, '')
    .trim();
}

function extractFirstJsonObject(text) {
  const s = safeString(text);
  const start = s.indexOf('{');
  if (start < 0) return null;

  let depth = 0;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '{') depth += 1;
    if (ch === '}') depth -= 1;
    if (depth === 0) {
      const candidate = s.slice(start, i + 1);
      try {
        return JSON.parse(candidate);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function safeJsonParse(text) {
  const raw = safeString(text).trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const cleaned = stripMarkdownCodeFences(raw);
    try {
      return JSON.parse(cleaned);
    } catch {
      return extractFirstJsonObject(cleaned);
    }
  }
}

function defaultFourLevels() {
  return [
    { name: 'Below Expectation', score: 10 },
    { name: 'Meets Expectation', score: 20 },
    { name: 'Exceeds Expectation', score: 30 },
    { name: 'Outstanding', score: 40 }
  ];
}

function normalizeRubricJson(obj) {
  const o = obj && typeof obj === 'object' ? obj : null;
  if (!o) return null;

  const title = safeString(o.title).trim() || 'Rubric';

  const levelsRaw = Array.isArray(o.levels) ? o.levels : [];
  let levels = levelsRaw
    .map((l) => ({
      name: safeString(l && (l.name || l.title)).trim(),
      score: Number(l && (l.score ?? l.maxPoints))
    }))
    .filter((l) => l.name.length);

  if (!levels.length) {
    levels = defaultFourLevels();
  }

  const criteriaRaw = Array.isArray(o.criteria) ? o.criteria : [];
  const criteria = criteriaRaw
    .map((c) => {
      const cTitle = safeString(c && c.title).trim() || safeString(c && c.name).trim();
      const descRaw = Array.isArray(c && c.descriptions)
        ? c.descriptions
        : (Array.isArray(c && c.cells) ? c.cells : []);
      const descriptions = Array.from({ length: levels.length }).map((_, i) => safeString(descRaw[i]).trim());
      return cTitle ? { title: cTitle, weight: c.weight, descriptions } : null;
    })
    .filter(Boolean);

  if (!criteria.length) {
    return null;
  }

  return {
    title,
    totalPoints: o.totalPoints,
    levels: levels.map((l, idx) => ({
      name: safeString(l.name).trim() || `Level ${idx + 1}`,
      score: Number.isFinite(Number(l.score)) ? Math.max(0, Math.floor(Number(l.score))) : 0
    })),
    criteria
  };
}

function buildSystemPrompt() {
  return `You are an academic rubric parser.

Extract rubric grading structure from the document.

Return ONLY valid JSON.

Required structure:
{
  "title": "Rubric Title",
  "totalPoints": 100,
  "levels": [
    { "title": "level name from the document", "maxPoints": 5 }
  ],
  "criteria": [
    {
      "title": "criterion name from the document",
      "weight": 0,
      "cells": ["description for level 1", "description for level 2"]
    }
  ]
}

Rules:
- Output MUST be a single JSON object.
- Do not include markdown, code fences, or commentary.
- The document may list criteria as rows and levels as columns, or levels as rows and criteria as columns. Its text is given cell by cell.
- Copy every criterion name, level name and description word for word. Never shorten or reword them.
- maxPoints is the mark the document gives that level (for example 5, 4, 3, 2, 1). Never convert it to a percentage or another scale.
- Keep the levels in the order of the document. If a level has no name, use its mark as the title (for example "5").
- If a level's mark is a range (for example "4-5"), copy the range into its title.
- totalPoints is always 100. It is not the total of the document.
- weight is the criterion's percentage in the document. Use 0 when the document gives none.
- Each criteria.cells length MUST equal levels.length, in the same order.
- If levels are missing, infer a standard 4-level rubric.
- If numeric scores are missing, infer increasing integer scores.
`;
}

async function parseRubricTextToJson({ text }) {
  const extractedText = safeString(text).trim();
  if (!extractedText) {
    const err = new Error('No text provided to AI parser');
    err.statusCode = 400;
    throw err;
  }

  let rubric;
  try {
    rubric = await completeRubric({ imported: true, systemInstruction: buildSystemPrompt(),
      userPrompt: extractedText.length > 25000 ? extractedText.slice(0, 25000) : extractedText });
  } catch (error) {
    error.statusCode = error.statusCode || 502;
    throw error;
  }
  const normalized = normalizeRubricJson(rubric);
  if (!normalized) {
    const err = new Error('Invalid JSON response from AI');
    err.statusCode = 422;
    throw err;
  }

  return normalized;
}

module.exports = {
  parseRubricTextToJson
};
