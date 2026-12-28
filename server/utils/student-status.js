/* ============================================================
   Who still belongs to a class list (v5.320.0).

   A student who has left is shown in ONE place: the Students page (and
   Admissions), by choosing their status. Every other list of people leaves
   them out. Nothing is deleted: opening that one student still shows their
   marks, reports, incidents and fees.

   Suspended is not "left".

   - Reading the students collection:  { schoolId, classId, status: stillHere() }
   - Reading records that carry a studentId (marks, attendance, incidents,
     reports):  await hideLeavers(ctx, schoolId, filter, { … })
   A test (leavers-hidden-guard) fails when a new list forgets this.
   ============================================================ */
'use strict';

const { tenantModel } = require('./tenant-model');

/** Statuses of a student who is no longer at the school. Suspended is not one of them. */
const HAS_LEFT = Object.freeze(['inactive', 'withdrawn', 'graduated', 'transferred']);

/** Filter value for students.status, new each time. Older records with no status count as here. */
const stillHere = () => ({ $nin: [...HAS_LEFT] });

/**
 * Is the asked-for period before the current academic year? Those lists keep
 * everyone: the student was in that class then.
 */
async function isPastPeriod(ctx, schoolId, { academicYearId, dateTo }) {
  if (!academicYearId && !dateTo) return false;
  const { resolveCurrentPeriod } = require('../routes/academic-config');   // loaded late: it requires route code
  const years = await tenantModel('academic_years', ctx).find({ schoolId }).lean();
  const { year } = resolveCurrentPeriod(years || []);
  if (!year) return false;
  if (academicYearId) return ![year.id, String(year._id)].includes(String(academicYearId));
  return !!year.startDate && String(dateTo).slice(0, 10) < String(year.startDate).slice(0, 10);
}

/**
 * Ids (both forms) of students to leave out of a list for this period.
 * @param {{academicYearId?: string, dateTo?: string}} [period] empty = now
 * @returns {Promise<string[]>}
 */
async function leaverIds(ctx, schoolId, period = {}) {
  if (await isPastPeriod(ctx, schoolId, period)) return [];
  const gone = await tenantModel('students', ctx).find({ schoolId, status: { $in: [...HAS_LEFT] } }).select('id').lean();
  return [...new Set((gone || []).flatMap(s => [s.id, s._id != null ? String(s._id) : null]).filter(Boolean))];
}

/** The same as a filter to spread into a query: {} when nobody has left. */
async function notLeavers(ctx, schoolId, period) {
  const ids = await leaverIds(ctx, schoolId, period);
  return ids.length ? { studentId: { $nin: ids } } : {};
}

/**
 * Leave students who have left out of a query on records with a studentId.
 * A query for one named student is untouched: that is how their history is opened.
 * Changes and returns `filter`.
 */
async function hideLeavers(ctx, schoolId, filter, period = {}) {
  if (typeof filter.studentId === 'string') return filter;
  const ids = await leaverIds(ctx, schoolId, period);
  if (ids.length) filter.$and = [...(filter.$and || []), { studentId: { $nin: ids } }];
  return filter;
}

module.exports = { HAS_LEFT, stillHere, leaverIds, notLeavers, hideLeavers };
