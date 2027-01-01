/* ============================================================
   Msingi — What an assessment type is called in a given term (v5.347.0)

   A type's `key` (CA, HW, …) is the link between marks, schedules,
   submissions and report cards, so it never changes. What people SEE is
   separate:

     { key: 'HW', code: 'PR', label: 'Presentation', weight, … ,
       formerNames: [{ code: 'HW', label: 'Homework / Assignment',
                       before: { academicYearId, termNumber, yearStart } }] }

   `code`/`label` are the newest name. A `formerNames` entry is the name
   used in every term before `before`. A type with neither field is called
   by its key and label, as always — nothing changes for a school that
   never renames.

   Names always come from the school-wide config (academicYearId: null),
   the one the Configuration screen edits.
   ============================================================ */
'use strict';

const { tenantModel } = require('./tenant-model');

const codeOf  = (t) => t?.code || t?.key;
const yearId  = (y) => y?.id || (y?._id ? String(y._id) : null);
const _day    = (d) => (d instanceof Date ? d.toISOString() : String(d || '')).slice(0, 10);
const _custom = (t) => !!(t && ((t.code && t.code !== t.key) || t.formerNames?.length));

/* -1, 0 or 1. Terms are ordered by the year's start date, then the term. */
function _cmp(a, b) {
  if (a.start !== b.start) return a.start < b.start ? -1 : 1;
  return a.term === b.term ? 0 : a.term < b.term ? -1 : 1;
}

function _position(years, academicYearId, termNumber, fallbackStart) {
  // No year on a record means the current one, as everywhere else in the app.
  const y = academicYearId ? years.find(x => yearId(x) === academicYearId) : require('../routes/academic-config').resolveCurrentPeriod(years).year;
  const start = y ? _day(y.startDate) : fallbackStart;
  return start ? { start, term: Number(termNumber) } : null;
}

/* The name of one type in one term. No term given → the newest name. */
function nameIn(type, years, { academicYearId, termNumber } = {}) {
  const now = { code: codeOf(type), label: type.label || codeOf(type) };
  if (!type.formerNames?.length || termNumber == null || termNumber === '') return now;
  const at = _position(years, academicYearId, termNumber);
  if (!at) return now;
  const former = type.formerNames
    .map(f => ({ f, pos: _position(years, f.before?.academicYearId || ' ', f.before?.termNumber, f.before?.yearStart) }))
    .filter(x => x.pos && _cmp(at, x.pos) < 0)
    .sort((a, b) => _cmp(a.pos, b.pos))[0]?.f;
  return former ? { code: former.code, label: former.label } : now;
}

/* Every code a type uses or has used: no other type may take one. */
function codesOf(type) {
  return new Set([type.key, codeOf(type), ...(type.formerNames || []).map(f => f.code)]);
}

/* Two types sharing a code → a message; otherwise null. */
function codeClash(types) {
  const owner = new Map();
  for (const t of types) for (const c of codesOf(t)) {
    const other = owner.get(c);
    if (other && other !== t) return `"${c}" is already used by ${codeOf(other)} – ${other.label}${codeOf(other) === c ? '' : ', for its earlier marks'}. Choose another code.`;
    owner.set(c, t);
  }
  return null;
}

/* Put a new name in force from `before` on. Names that started there or later are replaced. */
function withFormerName(type, years, before, earlier) {
  const pos = _position(years, before.academicYearId, before.termNumber);
  const kept = (type.formerNames || []).filter(f => {
    const p = _position(years, f.before?.academicYearId || ' ', f.before?.termNumber, f.before?.yearStart);
    return p && _cmp(p, pos) < 0;
  });
  return [...kept, { code: earlier.code, label: earlier.label, before: { academicYearId: before.academicYearId, termNumber: Number(before.termNumber), yearStart: pos.start } }];
}

/**
 * The naming helper for one school.
 *   types(list, when)  the same types, `code` and `label` as used that term
 *   label(row)         a schedule entry's or mark's own label, renamed when it is just the type's name
 *   code(row)          the code to show for a row that has assessmentType + term
 *   rows(list)         rows with `typeCode` added and `label` corrected
 */
async function assessmentNames(ctx, schoolId) {
  const cfg = await tenantModel('assessment_config', ctx).findOne({ schoolId, academicYearId: null }).lean();
  const byKey = new Map((cfg?.customTypes || []).filter(_custom).map(t => [t.key, t]));
  const years = [...byKey.values()].some(t => t.formerNames?.length)
    ? (await tenantModel('academic_years', ctx).find({ schoolId }).lean()) || []
    : [];

  const find = (key, when) => { const t = byKey.get(key); return t ? nameIn(t, years, when) : null; };

  const types = (list, when) => (list || []).map(t => {
    const { formerNames, ...rest } = t; // eslint-disable-line no-unused-vars
    const n = find(t.key, when);
    return n ? { ...rest, code: n.code, label: n.label } : rest;
  });

  const code = (row) => find(row.assessmentType, row)?.code || row.assessmentType;

  const label = (row) => {
    const t = byKey.get(row.assessmentType);
    if (!t || !row.label) return row.label;
    const names = [{ code: t.key, label: t.label }, { code: codeOf(t), label: t.label }, ...(t.formerNames || [])];
    const [, base, suffix = ''] = /^(.*?)( \d+)?$/.exec(row.label);
    const n = nameIn(t, years, row);
    if (names.some(x => x.code === base)) return n.code + suffix;
    if (names.some(x => x.label === base)) return n.label + suffix;
    return row.label;   // the school's own wording
  };

  const rows = (list) => (list || []).map(r => (byKey.has(r.assessmentType) ? { ...r, typeCode: code(r), label: label(r) } : r));

  return { types, code, label, rows };
}

module.exports = { assessmentNames, nameIn, codeOf, codesOf, codeClash, withFormerName, yearId };

/* The names on one published report card: { HW: { code, label }, … }. */
async function snapshotNames(ctx, schoolId, snapshotId) {
  const snap = snapshotId && await tenantModel('report_card_snapshots', ctx).findOne({ schoolId, id: snapshotId }).select('assessmentWeights').lean();
  return Object.fromEntries((snap?.assessmentWeights || []).map(w => [w.assessmentType, { code: w.code || w.assessmentType, label: w.label || w.assessmentType }]));
}
module.exports.snapshotNames = snapshotNames;
