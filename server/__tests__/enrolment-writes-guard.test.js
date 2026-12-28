/* Guard (v5.319.0): enrolments change only through utils/subject-enrolment.js.
   A student's marks must move with their enrolment. In December 2026 a route
   that deleted only the student_subjects row left marks printing on report
   cards for subjects the student did not take. */
'use strict';

const fs = require('fs');
const path = require('path');

const SERVER = path.join(__dirname, '..');
const WRITE = /'student_subjects'[^;]{0,60}?\)\s*\.(create|insertMany|updateOne|updateMany|deleteOne|deleteMany|bulkWrite|findOneAndUpdate|findOneAndDelete)\(/;

function files(dir, out = []) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '__tests__', 'scripts'].includes(f.name)) continue;
    const p = path.join(dir, f.name);
    if (f.isDirectory()) files(p, out); else if (f.name.endsWith('.js')) out.push(p);
  }
  return out;
}

test('no other server file writes student_subjects', () => {
  const offenders = files(SERVER)
    .filter(p => !p.endsWith('subject-enrolment.js') && WRITE.test(fs.readFileSync(p, 'utf8')))
    .map(p => path.relative(SERVER, p));
  expect(offenders).toEqual([]);
});

test('the scan catches the old code', () => {
  expect(WRITE.test("await tenantModel('student_subjects', tenantContext(req)).deleteOne({ id, schoolId });")).toBe(true);
  expect(WRITE.test("await tenantModel('student_subjects', ctx).find({ schoolId }).lean();")).toBe(false);
});
