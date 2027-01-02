/* ============================================================
   refreshCurriculumViews — after any change to a class curriculum
   (class_subjects), refresh every screen that shows it.

   v5.297.0 (2026-12-01): asked to confirm that a Curriculum change
   reaches the markbook and Timetable → Subject allocation. Both read
   class_subjects, but the Curriculum and Catalog tabs only refreshed
   their own list. The markbook keeps ['class-subjects', classId] for
   5 minutes, so an admin returning to it in the same session kept
   the old subject list until then. Invalidating by prefix covers
   every query keyed under these names: the markbook, attendance,
   the add-lesson form, the assignment editor, assessment analytics
   (['class-subjects', …]) and the allocation view (['timetable', …]).
   ============================================================ */
const CURRICULUM_QUERY_PREFIXES = [
  ['class-subjects'],
  ['class-curriculum-subjects'],   // Enrollment tab
  ['subjects-with-curriculum'],
  ['student-subjects-counts'],
  ['timetable'],
];

export function refreshCurriculumViews(qc) {
  for (const queryKey of CURRICULUM_QUERY_PREFIXES) qc.invalidateQueries({ queryKey });
  refreshEnrolmentViews(qc);
}

/* After an enrolment changes (v5.319.0): the Markbook and register student
   lists (['classes', …]), marks set aside or brought back (['assessment', …])
   and report previews. Only the counts used to refresh, so the Markbook kept
   the old list for up to 5 minutes. */
const ENROLMENT_QUERY_PREFIXES = [
  ['student-subjects-counts'],
  ['subject-enrollments-class'],
  ['enrollment-warnings'],
  ['enrolments-not-offered'],
  ['class-subjects', 'enrollment-analytics'],
  ['classes'],
  ['assessment'],
  ['reportCards'],
];

export function refreshEnrolmentViews(qc) {
  return Promise.all(ENROLMENT_QUERY_PREFIXES.map(queryKey => qc.invalidateQueries({ queryKey })));
}
