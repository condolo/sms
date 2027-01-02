/* ============================================================
   Msingi — Enrolments in a subject the student's class doesn't offer (v5.350.0)

   How they arose (Mascit, 2027-01): a student was enrolled in an optional
   subject, then moved to a class without it. The enrolment stayed and nobody
   was told. Subjects → Catalog also let anyone enrol a class in a subject it
   does not offer. Such a subject can't be marked or timetabled for them.

   Three places use this file:
     - enrolling refuses it (refuseNotOffered);
     - changing a student's class, or promoting, reports it (notOffered) and
       leaves the enrolment alone: removing it is the school's decision;
     - Subjects → Warnings lists every one (notOffered).
   ============================================================ */
'use strict';

const { tenantModel } = require('./tenant-model');
const { loadCurriculum } = require('./curriculum-guard');
const { idOf } = require('./subject-takers');

const nameOf = (s) => [s?.firstName, s?.lastName].filter(Boolean).join(' ') || 'This student';

/**
 * Enrolments these students hold in subjects the given class doesn't offer.
 * @param students [{ id, _id, classId, firstName, … }]  classId: the class to
 *        judge against, which for a move not yet saved is the NEW class
 * @returns [{ enrolmentId, studentId, studentName, admissionNumber, classId,
 *        className, subjectId, subjectName, subjectActive, fromClassName }]
 *        fromClassName: the class they were enrolled in, when it was another
 */
async function notOffered(ctx, schoolId, students) {
  const placed = students.filter(s => s.classId && idOf(s));
  if (!placed.length) return [];
  const byForm = new Map(placed.flatMap(s => [s.id, s._id != null ? String(s._id) : null].filter(Boolean).map(f => [f, s])));
  const rows = await tenantModel('student_subjects', ctx)
    .find({ schoolId, studentId: { $in: [...byForm.keys()] } }).select('id studentId subjectId classId').lean();
  if (!rows.length) return [];

  const curriculum = await loadCurriculum(ctx, schoolId, [...placed.map(s => s.classId), ...rows.map(r => r.classId)]);
  const odd = rows.filter(r => !curriculum.has(byForm.get(r.studentId).classId, r.subjectId));
  if (!odd.length) return [];
  const subjects = await tenantModel('subjects', ctx)
    .find({ schoolId, id: { $in: [...new Set(odd.map(r => r.subjectId))] } }).select('id name isActive').lean();
  const subject = new Map(subjects.map(s => [s.id, s]));
  return odd.map(r => {
    const s = byForm.get(r.studentId);
    const moved = r.classId && !curriculum.sameClass(r.classId, s.classId);
    return {
      enrolmentId: r.id, studentId: idOf(s), studentName: nameOf(s), admissionNumber: s.admissionNumber ?? null,
      classId: curriculum.classKey(s.classId), className: curriculum.className(s.classId),
      subjectId: r.subjectId, subjectName: subject.get(r.subjectId)?.name ?? 'A deleted subject',
      subjectActive: !!subject.get(r.subjectId) && subject.get(r.subjectId).isActive !== false,
      fromClassName: moved ? curriculum.className(r.classId) : null,
    };
  }).sort((a, b) => a.subjectName.localeCompare(b.subjectName) || a.studentName.localeCompare(b.studentName));
}

/** Why this class's students can't be enrolled in the subject, or null. A student with no class yet can be. */
async function refuseNotOffered(ctx, schoolId, { classId, subjectId, subjectName }) {
  if (!classId) return null;
  const curriculum = await loadCurriculum(ctx, schoolId, [classId]);
  return curriculum.has(classId, subjectId) ? null : curriculum.refusal({ classId, subject: subjectName });
}

module.exports = { notOffered, refuseNotOffered };
