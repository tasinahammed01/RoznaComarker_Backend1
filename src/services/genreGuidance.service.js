'use strict';
// What the AI is told about a genre when it makes a rubric and when it marks an essay. Only the genres listed here have guidance. For every other
// genre (the older ones, free text, none) each function returns nothing, so prompts, stored hashes and results stay byte-identical to before.
// The genre is stored as the label the assignment form shows. The guidance text is ours; teacher text is never copied into it.
const GENRE_GUIDANCE_VERSION = 'genre-guidance-v1';

const GENRES = Object.freeze([
  { genre: 'Future Plan', guidance: 'The writer explains what they intend to do in the future. Look for clear goals, reasons for them, realistic steps '
    + 'or stages, and a sense of time or order. Organization usually moves from the goal to the steps to the expected result. Future forms such as '
    + '"going to", "will", "plan to" and "hope to" fit this genre. A personal voice is appropriate; outside evidence and counter-arguments are not expected.' },
  { genre: 'Cause and Effect', guidance: 'The writer explains why something happens, what results from it, or both. Look for causes and effects that are '
    + 'clearly identified, logically connected and explained, not only listed or placed one after the other in time. Organization may group causes and '
    + 'then effects, or follow a chain. Linking language such as "because", "as a result" and "leads to" fits this genre. Focusing mainly on causes or '
    + 'mainly on effects is acceptable when the task allows it; persuading the reader is not expected.' },
  { genre: 'Compare and Contrast', guidance: 'The writer shows how two or more subjects are similar and different. Look for clear points of comparison '
    + 'applied to each subject, specific details for each, and a purpose or conclusion drawn from the comparison. Organization may take one subject at a '
    + 'time or go point by point. Language such as "both", "similarly", "whereas" and "unlike" fits this genre. Separate descriptions that are never '
    + 'related to each other are a weakness; choosing a winner is not expected unless the task asks for it.' },
  { genre: 'Persuasive', guidance: 'The writer tries to convince a particular reader to agree or to act. Look for one clear position held throughout, '
    + 'convincing reasons with examples, awareness of the audience, and usually a strong ending or call to action. Emotional appeal, direct address and '
    + 'rhetorical questions are appropriate when they support the message. This is not an argumentative essay: a balanced discussion, formal evidence '
    + 'or a developed counter-argument is not required, so do not treat their absence as a weakness unless the task asks for them.' },
  { genre: 'Classification', guidance: 'The writer sorts a subject into groups or types. Look for one clear principle of classification, categories that '
    + 'are distinct and cover the subject reasonably well, and an explanation with examples of what belongs in each. Organization usually introduces the '
    + 'subject and the categories, then treats each category in turn with similar depth. Language such as "one type", "can be divided into" and "belongs '
    + 'to" fits this genre. Overlapping or unexplained categories are a weakness; ranking the categories is not expected unless the task asks for it.' }
].map(item => Object.freeze(item)));

const keyOf = value => (typeof value === 'string' ? value : '').replace(/\s+/gu, ' ').trim().toLowerCase();
const BY_KEY = new Map(GENRES.map(item => [keyOf(item.genre), item]));
const find = writingType => BY_KEY.get(keyOf(writingType)) || null;

// Part of the marking prompt's wording (tested).
const GENRE_CONTEXT_RULE = 'GENRE_CONTEXT_RULE: genreContext says what kind of text the assignment asks for. Use it to understand the task when judging '
  + 'CONTENT and ORGANIZATION and any custom criterion about the task or genre. The assignment instructions, the rubric and teacherEvaluationPolicy always '
  + 'take priority over it. It adds no requirement, criterion, score or output field of its own; every deduction still needs evidence from the transcript.';

/** Extra text for a rubric-making prompt, straight after the assignment details ('' for a genre without guidance). */
function rubricPromptText(writingType) {
  const item = find(writingType);
  return item ? `\n\nGenre guidance (${item.genre}): ${item.guidance}\nUse this guidance to choose relevant criteria. `
    + 'The teacher\'s request and the assignment instructions take priority over it.' : '';
}

/** Extra lines for the marking prompt ([] for a genre without guidance). */
function markingPromptLines(assignment) {
  const item = find(assignment?.writingType);
  return item ? [`genreContext=${JSON.stringify({ version: GENRE_GUIDANCE_VERSION, genre: item.genre, guidance: item.guidance })}`, GENRE_CONTEXT_RULE] : [];
}

/**
 * The genre as part of the assignment context the marking pipelines pass on and hash: { writingType } only when it changes the marking prompt,
 * otherwise {} (so the context and its hashes are unchanged and no existing result becomes outdated).
 */
function genreContext(assignment) {
  const item = find(assignment?.writingType);
  return item ? { writingType: item.genre } : {};
}

module.exports = { GENRE_GUIDANCE_VERSION, GENRES, GENRE_CONTEXT_RULE, rubricPromptText, markingPromptLines, genreContext };
