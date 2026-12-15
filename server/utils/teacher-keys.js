/* ============================================================
   One key per teacher, whatever id a lesson stores (v5.305.0).

   A lesson's teacherId / coTeacherIds may hold the staff record's id
   (teachers.id — what the generator writes for an assignment made before
   the login was linked), the login id (teachers.userId — what a lesson
   added by hand stores), or a staff record's _id string. Clash checks
   that compare raw ids treat those as two people and miss a
   double-booking. Live case: Harriet Chebet (Trinitas) — all 18 of her
   lessons are stored under her staff id, so a lesson added for her by
   hand under her login would not have been checked against them.

   The timetable generator (timetable-generator/prepare.js) already maps
   every form to the staff record's key; this is the same rule, shared by
   the clash checks outside it. An id that matches no staff record stays
   as it is, so nothing is ever merged that the records don't link.
   ============================================================ */
'use strict';

const { tenantModel } = require('./tenant-model');

/** Map every id form of every staff record to that record's key. */
function keyMapFromTeachers(teachers) {
  const map = new Map();
  for (const t of teachers || []) {
    const key = t.id || (t._id && String(t._id));
    if (!key) continue;
    for (const f of [t.id, t.userId, t._id && String(t._id)].filter(Boolean)) map.set(String(f), key);
  }
  return (id) => (id == null || id === '' ? null : map.get(String(id)) || String(id));
}

/** The whole school's key function (one query). */
async function loadTeacherKeyOf(ctx, schoolId) {
  try {
    const teachers = await tenantModel('teachers', ctx).find({ schoolId }).select('id userId').lean();
    return keyMapFromTeachers(teachers);
  } catch (err) {
    console.error('[teacher-keys] lookup failed (falling back to exact ids):', err.message);
    return (id) => (id == null || id === '' ? null : String(id));
  }
}

/**
 * Every id form belonging to the same people as `ids` — for a database
 * query that must find a teacher's lessons under any id. Only forms the
 * staff records link are added; on a lookup failure the ids come back as
 * given.
 */
async function expandTeacherIds(ctx, schoolId, ids) {
  const given = [...new Set((ids || []).filter(Boolean).map(String))];
  if (!given.length) return given;
  try {
    const teachers = await tenantModel('teachers', ctx)
      .find({ schoolId, $or: [{ id: { $in: given } }, { userId: { $in: given } }] })
      .select('id userId').lean();
    const out = new Set(given);
    for (const t of teachers || []) {
      for (const f of [t.id, t.userId, t._id && String(t._id)].filter(Boolean)) out.add(String(f));
    }
    return [...out];
  } catch (err) {
    console.error('[teacher-keys] expand failed (falling back to exact ids):', err.message);
    return given;
  }
}

module.exports = { keyMapFromTeachers, loadTeacherKeyOf, expandTeacherIds };
