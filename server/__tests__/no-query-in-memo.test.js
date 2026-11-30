/* ============================================================
   Guard: never store a bare Mongoose Query in a cache (v5.293.0).

   A Mongoose Query runs once; awaiting it a second time throws
   "Query was already executed". On 2026-11-30 a per-request cache stored
   `tenantModel(...).findOne(...).lean()` (a Query) and every teacher got
   "Internal server error" in the Indicator markbook. Route tests use
   stand-ins that can be awaited many times, so they could not see it.

   This scans server code for a cache write — `req._x = …`, `map.set(k, …)`,
   `obj[k] = …` — whose value is a query chain with no `await`, `.exec()`,
   `Promise.resolve(…)` or async wrapper. Store one of those instead.
   If this flags code that is genuinely safe, add `// query-memo-ok` on the
   statement's first line with the reason.
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

const SERVER = path.join(__dirname, '..');
const QUERY = /\.(find|findOne|findById|aggregate|countDocuments|distinct)\(/;
const SAFE  = /await|\.exec\(\)|Promise\.resolve|async\s*\(|=>\s*\{|query-memo-ok/;
const WRITE = /(req\.\w+\s*=(?!=)|\.set\(\s*[^,]+,|\w+\[[^\]]+\]\s*=(?!=))([\s\S]{0,400}?);/g;

function walk(dir, out = []) {
  for (const f of fs.readdirSync(dir)) {
    if (f === 'node_modules' || f === '__tests__') continue;
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.js')) out.push(p);
  }
  return out;
}

function findQueryMemos(src) {
  const hits = [];
  let m;
  WRITE.lastIndex = 0;
  while ((m = WRITE.exec(src))) {
    if (QUERY.test(m[0]) && !SAFE.test(m[0])) hits.push(src.slice(0, m.index).split('\n').length);
  }
  return hits;
}

test('no server file stores a bare query in a cache', () => {
  const offenders = [];
  for (const file of walk(SERVER)) {
    for (const line of findQueryMemos(fs.readFileSync(file, 'utf8'))) {
      offenders.push(`${path.relative(SERVER, file)}:${line}`);
    }
  }
  expect(offenders).toEqual([]);
});

describe('the scan itself', () => {
  test('catches the 2026-11-30 bug shape', () => {
    const bad = `req._rows.set(key, tenantModel('class_subjects', ctx)
      .findOne({ schoolId, classId }).select('id').lean());`;
    expect(findQueryMemos(bad)).toEqual([1]);
    expect(findQueryMemos(`req._doc = Model.findOne({ id }).lean();`)).toEqual([1]);
  });

  test('allows the safe forms', () => {
    expect(findQueryMemos(`req._rows.set(key, Promise.resolve(Model.findOne({ a }).lean()));`)).toEqual([]);
    expect(findQueryMemos(`req._doc = Model.findOne({ id }).lean().exec();`)).toEqual([]);
    expect(findQueryMemos(`req._doc = await Model.findOne({ id }).lean();`)).toEqual([]);
    expect(findQueryMemos(`req._p = (async () => { return Model.find({}).lean(); })();`)).toEqual([]);
  });
});
