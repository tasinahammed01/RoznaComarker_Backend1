'use strict';
// "Import file" with a PDF: the reader and the AI rubric conversion of "Use as rubric", without storing the file. Free, like "Use as rubric".
// Only the messages differ, because here there is no reference file to fall back on. Nothing is saved.
const logger = require('../../utils/logger');
const { ReferenceFileError } = require('./policy');
const { runExtraction } = require('./extractRunner');
const { convertTextToRubric, RubricConversionError } = require('./rubricConvert');

const QUEUE_TIMEOUT_MS = 20000;   // the teacher is waiting
const UNREADABLE = 'This PDF could not be read. It may be damaged. Try another copy, or a Word or Excel file.';
const MESSAGES = Object.freeze({
  REFERENCE_FILE_NO_TEXT_PDF: 'No readable text was found. This PDF looks like a scan. Use a PDF with selectable text, or a Word or Excel file.',
  REFERENCE_FILE_PASSWORD: 'This PDF is password protected. Please import an unlocked copy.',
  REFERENCE_FILE_MISMATCH: 'This file is not a real PDF. Please import the original PDF file.',
  REFERENCE_FILE_CORRUPT: UNREADABLE,
  REFERENCE_FILE_EXTRACTION_FAILED: UNREADABLE,
  REFERENCE_FILE_BUSY: 'Other files are being read right now. Please try again in a minute.',
  RUBRIC_MARK_UNCLEAR: 'A mark in this PDF is a range or has more than one number (for example "4-5"). Give each level one whole number, for example "5", and import it again.',
  REFERENCE_RUBRIC_AI_UNAVAILABLE: 'Rubric import is unavailable right now. Please try again in a few minutes.',
  REFERENCE_RUBRIC_CONVERSION_FAILED: "We couldn't find a rubric in this PDF. Use a table with criteria, marks and a description for each, or a Word or Excel file."
});
const STATUS = { REFERENCE_FILE_TOO_LARGE: 413, REFERENCE_FILE_BUSY: 503, REFERENCE_RUBRIC_AI_UNAVAILABLE: 503 };

/** The rubric in the format the Word and Excel imports answer with. Throws an error with statusCode, code and a teacher-facing message. */
async function importPdfRubric(buffer) {
  try {
    const { text } = await runExtraction(buffer, 'pdf', { queueTimeoutMs: QUEUE_TIMEOUT_MS });
    const { rubricDesigner } = await convertTextToRubric(text);
    logger.info({ message: 'PDF rubric imported', code: 'RUBRIC_PDF_IMPORTED', criteria: rubricDesigner.criteria.length, levels: rubricDesigner.levels.length });
    return { title: rubricDesigner.title, totalPoints: rubricDesigner.totalPoints,
      levels: rubricDesigner.levels.map(level => ({ name: level.title, score: level.maxPoints })),
      criteria: rubricDesigner.criteria.map(row => ({ title: row.title, weight: row.weight, descriptions: row.cells })) };
  } catch (error) {
    if (!(error instanceof ReferenceFileError) && !(error instanceof RubricConversionError)) throw error;
    logger.warn({ message: 'PDF rubric import failed', code: error.code });
    const message = error.issues?.includes('RUBRIC_MARK_UNCLEAR') ? MESSAGES.RUBRIC_MARK_UNCLEAR : MESSAGES[error.code] || error.message;
    throw Object.assign(new Error(message), { code: error.code, statusCode: STATUS[error.code] || 422 });
  }
}

module.exports = { importPdfRubric };
