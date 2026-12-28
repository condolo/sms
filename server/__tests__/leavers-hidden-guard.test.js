/* A list of a class's or stream's students must say which statuses it wants
   (v5.320.0). Leaving it out is how transferred and graduated students kept
   turning up in rosters and pickers. Use `status: stillHere()`. */
'use strict';
const fs = require('fs');
const path = require('path');

/* Reviewed: these need everyone. */
const ALLOWED = {
  'routes/behaviour.js':          'incidents of a stream; hideLeavers() runs on the result',
  'utils/stream-class-move.js':   'moving a class moves every record in it',
  'utils/unstamped-records.js':   'repairs which stream an old record belongs to',
};
const ROOT = path.join(__dirname, '..');
const files = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(f => {
  if (['__tests__', 'node_modules', 'scripts', 'seeds', 'seed', 'migrations'].includes(f.name)) return [];
  const p = path.join(d, f.name);
  return f.isDirectory() ? files(p) : p.endsWith('.js') ? [p] : [];
});
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const CALL = /(?:Model\('students',[^)]*(?:\([^)]*\))?\)|\bStudents)\s*\.(?:find|countDocuments|distinct)\(/g;

/** The first {…} of the call, brackets matched. Null when the filter is a variable. */
function filterAt(src, from) {
  const start = src.slice(from).match(/^\s*(?:'\w+', *)?\{/);
  if (!start) return null;
  let depth = 0;
  for (let i = from + start[0].length - 1; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(from, i + 1);
  }
  return null;
}
const offenders = (src) => [...src.matchAll(CALL)].map(m => filterAt(src, m.index + m[0].length)).filter(Boolean)
  .filter(f => /\b(classId|streamId)\b\s*[:,}]/.test(f) && !/\bstatus\b/.test(f) && !/\bid: *\{ *\$in/.test(f));

test('every class or stream roster states its statuses', () => {
  const bad = files(ROOT).flatMap(p => {
    const rel = path.relative(ROOT, p).replace(/\\/g, '/');
    return ALLOWED[rel] ? [] : offenders(read(p)).map(f => `${rel}: ${f.replace(/\s+/g, ' ')}`);
  });
  expect(bad).toEqual([]);
});

test('the check does catch one', () => {
  expect(offenders("tenantModel('students', tenantContext(req))\n .find({ schoolId, classId })")).toHaveLength(1);
  expect(offenders("Students.find({ schoolId, classId, status: stillHere() })")).toHaveLength(0);
});

test('no student list leaves out only "inactive"', () => {
  const bad = files(ROOT).filter(p => /(student\w*Filter = |Model\('students'[^\n]*\n?[^\n]*find\()\{[^}]*status: \{ \$ne: 'inactive' \}/i.test(read(p)));
  expect(bad).toEqual([]);
});
