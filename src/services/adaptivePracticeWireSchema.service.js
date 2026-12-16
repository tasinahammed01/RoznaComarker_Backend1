'use strict';

const { GEMINI_RUBRIC_MODEL } = require('./aiGateway.service');

const VERSION = 'adaptive-practice-wire-v1';
const BOUNDS = ['minLength', 'maxLength', 'minItems', 'maxItems'];

// Generation-only projection for Gemini (Google AI Studio), which refuses the full adaptive schema with 400 "too many
// states for serving": each length and item-count bound inside the nested arrays multiplies the constraint states. The
// structure, required fields, closed objects and the short enums stay; the bounds become descriptions. Never use this
// as an acceptor: validateAiResponse enforces every bound of the full schema on every response.
function describe(schema) {
  const { minLength, maxLength, minItems, maxItems } = schema;
  if (maxLength !== undefined) return `${minLength ? 'Not empty; at most' : 'At most'} ${maxLength} characters.`;
  if (maxItems === undefined) return undefined;
  if (minItems === maxItems) return `Exactly ${maxItems} items.`;
  return minItems ? `Between ${minItems} and ${maxItems} items.` : `At most ${maxItems} items.`;
}

function generationSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const result = {};
  for (const [key, value] of Object.entries(schema)) {
    if (BOUNDS.includes(key)) continue;
    if (key === 'properties') {
      result.properties = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, generationSchema(child)]));
    } else if (key === 'items') result.items = generationSchema(value);
    else result[key] = Array.isArray(value) ? [...value] : value;
  }
  const description = describe(schema);
  if (description) result.description = description;
  return result;
}

/** The schema to send to `model`: the projection for Gemini, the full schema (unchanged) for any other model. */
function forModel(model, schema) {
  return model === GEMINI_RUBRIC_MODEL ? generationSchema(schema) : schema;
}

module.exports = { VERSION, generationSchema, forModel };
