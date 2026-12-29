'use strict';

const { REQUIRED: CATEGORY_SYMBOLS } = require('./correctionLegendResolver.service');

const CORRECTION_CATEGORIES = Object.freeze(['CONTENT', 'ORGANIZATION', 'VOCABULARY', 'GRAMMAR', 'MECHANICS']);
const CORRECTION_KINDS = Object.freeze(['localized', 'global']);
const CORRECTION_SEVERITIES = Object.freeze(['low', 'medium', 'high']);
const CORRECTION_FIELDS = Object.freeze(['category', 'symbol', 'correctionKind', 'quotedText', 'occurrence',
  'message', 'suggestedText', 'confidence', 'severity', 'stylePreference']);
const string = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const closedObject = (properties, required = Object.keys(properties)) => ({
  type: 'object', additionalProperties: false, properties, required
});

const RUBRIC_SCHEMA = closedObject({
  title: string(240, { minLength: 1 }),
  totalPoints: { type: 'integer', const: 100 },
  levels: { type: 'array', minItems: 3, maxItems: 5, items: closedObject({
    title: string(120, { minLength: 1 }), maxPoints: { type: 'integer', minimum: 0, maximum: 100 }
  }) },
  criteria: { type: 'array', minItems: 3, maxItems: 10, items: closedObject({
    title: string(240, { minLength: 1 }),
    weight: { type: 'integer', minimum: 1, maximum: 100 },
    cells: { type: 'array', minItems: 3, maxItems: 5, items: string(1200, { minLength: 1 }) }
  }) }
});

// A rubric read from a teacher's document: the document's own marks and size, not the 100-point scale of a generated rubric.
// weight 0 means the document gives none.
const IMPORTED_RUBRIC_SCHEMA = closedObject({
  title: string(240, { minLength: 1 }),
  totalPoints: { type: 'integer', const: 100 },
  levels: { type: 'array', minItems: 2, maxItems: 10, items: closedObject({
    title: string(120, { minLength: 1 }), maxPoints: { type: 'integer', minimum: 0, maximum: 1000 }
  }) },
  criteria: { type: 'array', minItems: 1, maxItems: 30, items: closedObject({
    title: string(240, { minLength: 1 }),
    weight: { type: 'integer', minimum: 0, maximum: 100 },
    cells: { type: 'array', minItems: 2, maxItems: 10, items: string(4000, { minLength: 1 }) }
  }) }
});

function categoryCorrectionItem(category, categorySymbols = CATEGORY_SYMBOLS) {
  const canonicalSymbols = [...new Set(Object.values(categorySymbols).flat())];
  return closedObject({
      // The response category is diagnostic; the backend derives the canonical
      // category from this legend-backed symbol after parsing.
      symbol: { type: 'string', enum: canonicalSymbols },
      correctionKind: { type: 'string', enum: ['CONTENT', 'ORGANIZATION'].includes(category) ? CORRECTION_KINDS : ['localized'] },
      quotedText: string(500, { minLength: 1 }),
      occurrence: { type: 'integer', minimum: 0 },
      message: string(240, { minLength: 1 }),
      suggestedText: string(300),
      confidence: { type: 'number', minimum: 0, maximum: 1 },
      severity: { type: 'string', enum: CORRECTION_SEVERITIES },
      stylePreference: { type: 'boolean', const: false }
    });
}

function semanticCorrectionsSchema(transcriptHash, categories = CORRECTION_CATEGORIES, categorySymbols = CATEGORY_SYMBOLS) {
  const selected = categories.filter((category) => CORRECTION_CATEGORIES.includes(category));
  return closedObject({ transcriptHash: { type: 'string', const: String(transcriptHash) },
    categories: closedObject(Object.fromEntries(selected.map((category) => [category, closedObject({
      reviewed: { type: 'boolean', const: true },
      reviewedSymbols: { type: 'array', minItems: categorySymbols[category].length,
        maxItems: categorySymbols[category].length,
        items: { type: 'string', enum: categorySymbols[category] } },
      noFindingReason: string(320),
      corrections: { type: 'array', items: categoryCorrectionItem(category, categorySymbols) }
    })])))
  });
}

const MAX_RUBRIC_EVIDENCE_IDS = 512;
const NO_TRANSCRIPT_EVIDENCE_SENTINEL = '__NO_TRANSCRIPT_EVIDENCE_AVAILABLE__';
const uniqueIds = (values) => {
  const normalized = (Array.isArray(values) ? values : [])
    .map((value) => String(value || '').trim()).filter(Boolean);
  if (normalized.includes(NO_TRANSCRIPT_EVIDENCE_SENTINEL)) {
    throw new Error('Rubric evidence catalog contains a reserved identifier.');
  }
  return Object.freeze([...new Set(normalized)].slice(0, MAX_RUBRIC_EVIDENCE_IDS));
};

function categoryAssessment(transcriptEvidenceIds, correctionIds) {
  const transcriptIds = uniqueIds(transcriptEvidenceIds);
  const categoryCorrectionIds = uniqueIds(correctionIds);
  const evidence = closedObject({ evidenceId: { type: 'string',
    enum: transcriptIds.length ? transcriptIds : [NO_TRANSCRIPT_EVIDENCE_SENTINEL] },
    explanation: string(320, { minLength: 1 }) });
  const improvement = closedObject({
    findingScope: { type: 'string', enum: ['holistic', 'localized'] },
    evidenceType: { type: 'string', enum: ['correction', 'transcript'] },
    correctionId: { type: ['string', 'null'], enum: [null, ...categoryCorrectionIds] },
    evidenceId: { type: ['string', 'null'], enum: [null, ...transcriptIds,
      ...categoryCorrectionIds.map(id => `correction:${id}`)] },
    explanation: string(320, { minLength: 1 }),
    suggestion: string(240, { minLength: 1 })
  });
  return closedObject({
    score: { type: 'number', minimum: 0, maximum: 20 }, maxScore: { type: 'number', const: 20 },
    comment: string(320, { minLength: 1 }),
    strengthEvidence: { type: 'array', maxItems: transcriptIds.length ? 20 : 0, items: evidence },
    improvementEvidence: { type: 'array', maxItems: (transcriptIds.length || categoryCorrectionIds.length) ? 20 : 0,
      items: improvement }
  });
}

function semanticRubricAssessmentSchema(sourceHash, { transcriptEvidenceIds = [], correctionIds = {}, customCriteria = [],
  categories = ['CONTENT', 'ORGANIZATION', 'VOCABULARY'] } = {}) {
  const categoryProperties = Object.fromEntries(categories.map((category) => [category,
    categoryAssessment(transcriptEvidenceIds, correctionIds[category])]));
  const properties = { sourceHash: { type: 'string', const: String(sourceHash) },
    categories: closedObject(categoryProperties) };
  if (customCriteria.length) {
    const criterionLevelSchemas = customCriteria.flatMap((criterion) => {
      const levels = Array.isArray(criterion.levels) ? criterion.levels : [];
      return levels.map((level) => closedObject({
        criterionId: { type: 'string', const: criterion.id },
        percentage: { type: 'number', const: Number(level.percentage) },
        levelTitle: { type: 'string', const: String(level.title) },
        comment: string(500, { minLength: 1 }),
        evidenceIds: {
          type: 'array',
          minItems: transcriptEvidenceIds.length && Number(level.percentage) < 100 ? 1 : 0,
          maxItems: transcriptEvidenceIds.length ? 20 : 0,
          items: transcriptEvidenceIds.length
            ? { type: 'string', enum: transcriptEvidenceIds }
            : { type: 'string' }
        }
      }));
    });
    properties.customCriteria = {
      type: 'array', minItems: customCriteria.length, maxItems: customCriteria.length,
      items: { anyOf: criterionLevelSchemas }
    };
  }
  return closedObject(properties);
}

const DETAILED_FEEDBACK_SCHEMA = closedObject({
  grammar: closedObject({ score: { type: 'number', minimum: 0, maximum: 5 }, text: string(1200, { minLength: 1 }) }),
  structure: closedObject({ score: { type: 'number', minimum: 0, maximum: 5 }, text: string(1200, { minLength: 1 }) }),
  content: closedObject({ score: { type: 'number', minimum: 0, maximum: 5 }, text: string(1200, { minLength: 1 }) }),
  overall: closedObject({ score: { type: 'number', minimum: 0, maximum: 5 }, text: string(1200, { minLength: 1 }) })
});

module.exports = { RUBRIC_SCHEMA, IMPORTED_RUBRIC_SCHEMA, DETAILED_FEEDBACK_SCHEMA, CORRECTION_CATEGORIES, CORRECTION_KINDS,
  CORRECTION_SEVERITIES, CORRECTION_FIELDS, MAX_RUBRIC_EVIDENCE_IDS,
  NO_TRANSCRIPT_EVIDENCE_SENTINEL, uniqueIds,
  CATEGORY_SYMBOLS, semanticCorrectionsSchema, semanticRubricAssessmentSchema };
