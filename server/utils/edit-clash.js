'use strict';
/* ============================================================
   Msingi — two people editing the same record (v5.323.0)

   The edit form sends only the fields its user changed, and in `_base` the
   values those fields had when the form was opened. Different fields: both
   people's work is kept. The same field: nothing is written and the second
   person is told which fields to look at.

   Compares values, not a version number, because imports, promotions and other
   screens also write students without counting a version.

   `_base` is only ever compared, never stored. Field NAMES are returned, never
   values: the caller re-reads the record through the normal, access-checked GET.
   No `_base` (an older open page, a single-purpose button) = no check.
   ============================================================ */

/* Compared even when the user did not change them, because what they did change
   depends on them: a stream belongs to a class, hours to a part-timer, a phone
   number to the parent named beside it. Nothing else may be probed this way. */
const GUARDS = new Set(['classId', 'streamId', 'learnerType', 'partTimeSchedule', 'parentName', 'motherName', 'fatherName',
  'departmentId', 'extraRoles']); // "Head of Department" is of the department beside it
/* Display copies that GET fills in live, so they can differ from what is stored. */
const DISPLAY = new Set(['className', 'streamName']);

const { fail } = require('./response');
const { applyOptimisticLock } = require('./optimistic-lock');

const _isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
function _norm(v) {
  if (v === undefined || v === null || v === '' || v === false) return null;
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.length ? v.map(_norm) : null;
  if (_isObj(v)) {
    const set = Object.keys(v).sort().map(k => [k, _norm(v[k])]).filter(([, x]) => x !== null);
    return set.length ? Object.fromEntries(set) : null; // all blank is the same as none
  }
  return v;
}
/** Empty, missing and unticked count as the same. */
const same = (a, b) => JSON.stringify(_norm(a)) === JSON.stringify(_norm(b));

/**
 * @returns {{ clashes: string[], unchanged: object }}
 *   clashes   — fields someone else changed since the form was opened
 *   unchanged — add to the update filter, so a save landing in between is caught too
 * A partial `medical` is completed from the stored one. Mutates `data.medical`.
 */
function checkEdit(base, data, existing, { guards = true } = {}) {
  const clashes = [], unchanged = {};
  if (!_isObj(base)) return { clashes, unchanged };
  const compare = (name, theirs, was, mine) => {
    if (!same(theirs, was) && (mine === undefined || !same(theirs, mine))) clashes.push(name);
  };
  for (const k of Object.keys(base)) {
    if (DISPLAY.has(k) || ((!Object.hasOwn(data, k) || data[k] === undefined) && !(guards && GUARDS.has(k)))) continue;
    unchanged[k] = existing[k] ?? null; // null also matches a missing field
    if (k === 'medical' && _isObj(base.medical)) {
      const stored = existing.medical || {};
      for (const sub of Object.keys(base.medical)) {
        if (data.medical[sub] !== undefined) compare(`medical.${sub}`, stored[sub], base.medical[sub], data.medical[sub]);
      }
      data.medical = { ...stored, ...data.medical };
    } else {
      compare(k, existing[k], base[k], data[k]);
    }
  }
  return { clashes, unchanged };
}

const clashReply = (res, fields, what) => fail(res, 'EDIT_CLASH', fields.length
  ? 'Someone else changed the same details while you were editing. Nothing was saved yet: choose which to keep.'
  : `Someone else saved this ${what} at the same moment. Your changes are not saved yet: please save again.`, 409, { fields });

/**
 * Checks and saves an edit in one go: { doc } or { clashes: [field names] }.
 * `existing` is the record as just read; the write applies only if the fields
 * being changed still hold what was read. Mutates `data` (drops `_base`).
 */
async function saveEdit(Model, existing, data, userId) {
  const base = data._base;
  delete data._base;
  const { clashes, unchanged } = checkEdit(base, data, existing);
  if (clashes.length) return { clashes };
  const record = { _id: existing._id, schoolId: existing.schoolId };
  const { doc } = await applyOptimisticLock(Model, { ...unchanged, ...record }, { ...data, updatedBy: userId });
  if (!doc && Object.keys(unchanged).length && await Model.exists(record)) return { clashes: [] };
  return { doc };
}

module.exports = { checkEdit, same, clashReply, saveEdit };
