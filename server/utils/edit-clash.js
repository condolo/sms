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
const GUARDS = new Set(['classId', 'streamId', 'learnerType', 'partTimeSchedule', 'parentName', 'motherName', 'fatherName']);
/* Display copies that GET fills in live, so they can differ from what is stored. */
const DISPLAY = new Set(['className', 'streamName']);

const _isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
function _norm(v) {
  if (v === undefined || v === null || v === '' || v === false) return null;
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.length ? v.map(_norm) : null;
  if (_isObj(v)) return Object.fromEntries(Object.keys(v).sort().map(k => [k, _norm(v[k])]).filter(([, x]) => x !== null));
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
function checkEdit(base, data, existing) {
  const clashes = [], unchanged = {};
  if (!_isObj(base)) return { clashes, unchanged };
  const compare = (name, theirs, was, mine) => {
    if (!same(theirs, was) && (mine === undefined || !same(theirs, mine))) clashes.push(name);
  };
  for (const k of Object.keys(base)) {
    if (DISPLAY.has(k) || (data[k] === undefined && !GUARDS.has(k))) continue;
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

module.exports = { checkEdit, same };
