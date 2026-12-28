/* ============================================================
   Students who have left get no new report card (v5.319.0).

   Reports are built from saved marks. Until this, nobody checked whether
   the student was still at the school, so a transferred student kept
   getting a report, and a place in the ranking, every time their class was
   published (Mascit, 2026-12). Kindergarten reports already list active
   students only.

   Left = inactive, withdrawn, graduated or transferred: the same list the
   Students page hides. A suspended student still gets a report.
   Their marks and the reports already published stay as they are. A past
   year is not judged by today's status.
   ============================================================ */
'use strict';

const { tenantModel } = require('./tenant-model');
const { currentYearId } = require('./subject-enrolment');
const { HAS_LEFT } = require('./student-status');

/**
 * Removes students who have left from aggregated marks, in place.
 * @param {object} marksByStudent { [studentId]: … } from aggregateAssessmentMarks
 * @returns {Promise<{studentId, studentName, status}[]>} who was left out, for the screen
 */
async function leaveOutLeavers(ctx, { schoolId, academicYearId, marksByStudent }) {
  const ids = Object.keys(marksByStudent);
  if (!ids.length) return [];
  const thisYear = await currentYearId(ctx, schoolId);
  if (academicYearId && thisYear && academicYearId !== thisYear) return [];

  const gone = await tenantModel('students', ctx).find({
    schoolId, status: { $in: HAS_LEFT },
    $or: [{ id: { $in: ids } }, { _id: { $in: ids.filter(s => /^[0-9a-f]{24}$/i.test(s)) } }],
  }).select('id firstName lastName status').lean();

  const out = [];
  for (const st of gone || []) {
    const forms = [st.id, String(st._id)].filter(f => f && marksByStudent[f]);
    if (!forms.length) continue;
    for (const f of forms) delete marksByStudent[f];
    out.push({ studentId: forms[0], studentName: [st.firstName, st.lastName].filter(Boolean).join(' ') || forms[0], status: st.status });
  }
  return out.sort((a, b) => a.studentName.localeCompare(b.studentName));
}

module.exports = { leaveOutLeavers };
