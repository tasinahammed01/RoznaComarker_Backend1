'use strict';
// Real .docx rubric tables built in memory, with made-up text. A cell is a string, or an array with one string per paragraph.
const { zipOf, CONTENT_TYPES } = require('./referenceFileFixtures');

const RELS = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
const paragraph = text => `<w:p>${text ? `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>` : ''}</w:p>`;
const cell = value => `<w:tc>${[].concat(value).map(paragraph).join('')}</w:tc>`;
const table = rows => `<w:tbl>${rows.map(row => `<w:tr>${row.map(cell).join('')}</w:tr>`).join('')}</w:tbl><w:p/>`;
/** One table per argument. */
const word = (...tables) => zipOf({ '[Content_Types].xml': CONTENT_TYPES.docx, '_rels/.rels': RELS,
  'word/document.xml': '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + `<w:body>${tables.map(table).join('')}</w:body></w:document>` });

const CRITERIA = ['TASK RESPONSE', 'ORGANIZATION', 'GRAMMAR', 'VOCABULARY'];
const QUALITY = { 5: 'Fully', 4: 'Mostly', 3: 'Partly', 2: 'Rarely', 1: 'Hardly' };
const text = (criterion, mark) => `${QUALITY[mark]} meets the ${criterion.toLowerCase()} aims (with some care); see note ${mark}.`;
/** The client's layout: marks 5 to 1 as rows, four criteria as columns, no weights. */
const levelRows = (labels = ['5 ', '4 ', '3 ', '2 ', '1 '], corner = 'MARK ') => [[corner, ...CRITERIA.map(name => `${name} `)],
  ...labels.map((label, i) => [label, ...CRITERIA.map(name => `${text(name, 5 - i)} `)])];
const designerCriteria = () => CRITERIA.map(title => ({ title, weight: 25, cells: [5, 4, 3, 2, 1].map(mark => text(title, mark)) }));

module.exports = { word, levelRows, designerCriteria, CRITERIA };
