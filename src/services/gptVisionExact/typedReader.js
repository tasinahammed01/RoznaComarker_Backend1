'use strict';
// Typed page reader: a second read of a page the handwriting reader found empty (OCR_GPT_SOURCE_EMPTY). The handwriting prompt leaves all
// printed text out, so a typed essay (an image, a scan or a screenshot) reads as empty; this read copies the typed answer instead.
// It runs only after an empty handwriting read, so a page with handwriting is read exactly as before (same prompt, key, cost and text).
// Same reply schema as the verbatim reader, converted to the same canonical evidence, stored under its own key (see preflight.typedBinding).
// An empty typed read too means the page has no readable writing: OCR_GPT_SOURCE_NO_WRITING (refused with a neutral message).
const verbatim=require('./verbatimReader');
const VERSION='typed-page-reader-v1';
const REQUEST_PROFILE='gpt_vision_exact_typed_v1';
const SCHEMA_NAME='typed_page_v1';
const PROMPT=`You copy a student's typed or printed answer from a page image, exactly. You copy; you never grade, edit, proofread or improve.
Read the page image and return only JSON that matches the schema.
1. answer_lines: the student's answer, one entry per line of text as it appears on the page, top to bottom. Copy every word exactly: keep spelling mistakes, wrong word forms, capital letters, punctuation and spacing. Never correct, complete or paraphrase. This page is being marked: an error you fix is an error the teacher never sees.
2. Leave out of answer_lines: page headers and footers, page numbers, the student's name, dates, class details, watermarks, app or phone screen elements (clock, battery, menus, buttons), and teacher marks.
3. question_lines: the assignment question or instructions if they appear on the page, one entry per line. The assignment text in the user message only helps you recognise them; never copy from it, and never put any of it into answer_lines.
4. If the page has no answer (blank, only a question, a template or a heading), return an empty answer_lines.
5. name_present: true if a student's name appears on the page, otherwise false. Never copy the name into any field.
6. struck_through: text with a line through it, each with text = what it says and after_word = the word just before it ("" at the start of a line). Leave it out of answer_lines.
7. uncertain: a word you cannot read confidently: write your best reading in answer_lines and add {line, word}, with line the index in answer_lines counting from 0.
8. Write in the same language and script as the page. Never translate.`;

/** reply text -> canonical evidence (the same shape as every reader). An empty answer is OCR_GPT_SOURCE_NO_WRITING. */
function validate(content,options){
  let converted;
  try{converted=verbatim.convert(content);}
  catch(error){if(error.code==='OCR_GPT_SOURCE_EMPTY')throw require('./contract').fail('OCR_GPT_SOURCE_NO_WRITING');throw error;}
  return require('./contract').validateWire(converted.wire,options);
}

async function read({model,bytes,mimeType,assignmentReference,env,signal,onDiagnostic,onObservation,fetchImpl=global.fetch}){
  const contract=require('./contract');
  return require('../aiGateway.service').providerAttempt({entry:{provider:'openrouter',model},messages:[{role:'system',content:PROMPT},
    {role:'user',content:[{type:'text',text:verbatim.userText(assignmentReference)},{type:'image_url',image_url:{url:`data:${mimeType};base64,${bytes.toString('base64')}`}}]}],
    ...contract.requestPolicy(env),temperature:0,responseFormat:'json',responseSchema:verbatim.SCHEMA,schemaName:SCHEMA_NAME,
    fetchImpl:typeof onObservation==='function'?(url,options)=>{
      try{onObservation({qwenInvoked:false,sourceInvoked:true});}catch{/* Observation only. */}
      return fetchImpl(url,options);
    }:fetchImpl,env,now:Date.now,signal,requestProfile:REQUEST_PROFILE,onDiagnostic});
}

module.exports={VERSION,REQUEST_PROFILE,SCHEMA_NAME,PROMPT,validate,read};
