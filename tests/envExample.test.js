'use strict';
// .env.example must name every setting the application reads directly, so nobody sets up a server with one missing.
// Works with NAMES only: no value is kept, compared or printed.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// Set by Windows itself, not by us.
const SYSTEM = new Set(['PROGRAMFILES']);

function sourceFiles(folder) {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(js|ts|cjs)$/u.test(entry.name) && !/\.test\./u.test(entry.name) ? [full] : [];
  });
}
const exampleLines = () => fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8').split(/\r?\n/u);
const nameOf = line => (line.match(/^\s*#?\s*([A-Z][A-Z0-9_]+)=/u) || [])[1];

test('.env.example names every setting that src reads with process.env.NAME', () => {
  const inExample = new Set(exampleLines().map(nameOf).filter(Boolean));
  const read = new Set(sourceFiles(path.join(ROOT, 'src')).flatMap(file =>
    [...fs.readFileSync(file, 'utf8').matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/gu)].map(match => match[1])));
  expect([...read].filter(name => !inExample.has(name) && !SYSTEM.has(name)).sort()).toEqual([]);
  // Read through a helper, not as process.env.NAME.
  expect(inExample.has('PAYPAL_ALLOW_SANDBOX_IN_PRODUCTION')).toBe(true);
});

test('every setting in the last section of .env.example is explained, and secrets there have no value', () => {
  const lines = exampleLines();
  const section = lines.slice(lines.findIndex(line => line.includes('Other settings the code reads')));
  expect(section.length).toBeGreaterThan(30);
  const problems = [];
  let commentAbove = false;
  for (const line of section) {
    const name = nameOf(line);
    if (!name) { commentAbove = /^#\s*\S/u.test(line); continue; }
    if (!commentAbove) problems.push(`${name}: no comment above it`);
    if (/(SECRET|_KEY|PASSWORD|TOKEN)$/u.test(name) && line.split('=').slice(1).join('=').trim()) problems.push(`${name}: must be empty`);
  }
  expect(problems).toEqual([]);
});
