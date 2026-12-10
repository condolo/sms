/* A class with three streams, shaped like a real Kindergarten part-way
   through being split by hand (stream-class-move): the numbers of children,
   registers, marks and indicators match; every name is invented.

   Ruby 7 children, Pearl 10 (+2 already moved by hand), Emerald 17 (+1).
   Three new classes exist; Emerald's and Pearl's hold an empty copy of the
   stream, Ruby's has none. */
'use strict';

const S = 'sch_kg', YEAR = 'yr_now', LAST = 'yr_last';
const KG = 'cls_kg', C = { RUBY: 'cls_ruby', PEARL: 'cls_pearl', EMERALD: 'cls_emerald' };
const ST = { RUBY: 'str_ruby', PEARL: 'str_pearl', EMERALD: 'str_emerald' };
const DUP = { PEARL: 'dup_pearl', EMERALD: 'dup_emerald' };
const T = { RUBY: 'u_ann', PEARL: 'u_maria', EMERALD: 'u_beth' };
const SIZE = { RUBY: [7, 0], PEARL: [10, 2], EMERALD: [17, 1] };
const SUBJECTS = Array.from({ length: 6 }, (_, i) => `sub_${i + 1}`);
const DAYS = Array.from({ length: 27 }, (_, i) => new Date(Date.UTC(2026, 9, 19 + i)).toISOString().slice(0, 10));
const at = (d) => new Date(`${d}T08:00:00Z`);

function build() {
  const d = { academic_years: [
    { id: LAST, name: '2025-2026', startDate: '2025-09-01', endDate: '2026-07-10' },
    { id: YEAR, name: '2026-2027', startDate: '2026-09-02', endDate: '2027-07-09', isCurrent: true },
  ] };
  const put = (c, ...rows) => (d[c] = d[c] || []).push(...rows);
  put('classes', { id: KG, name: 'KG', sectionKey: 'kg', status: 'active', order: 1 },
    ...Object.entries(C).map(([n, id]) => ({ id, name: n[0] + n.slice(1).toLowerCase(), sectionKey: 'kg', status: 'active', order: 1 })),
    { id: 'cls_y1', name: 'Year 1', sectionKey: 'primary', status: 'active' });
  for (const n of Object.keys(ST)) {
    put('streams', { id: ST[n], name: n, classId: KG, className: 'KG', sectionKey: 'kg', formTeacherId: `staff_${T[n]}`, room: n[0], status: 'active', _v: 1 });
    put('teachers', { id: `staff_${T[n]}`, userId: T[n], firstName: n, lastName: 'Teacher', formClassId: KG });
    put('rooms', { id: `room_${n}`, name: n, homeFor: [{ classId: KG, streamId: ST[n] }] });
  }
  put('teachers', { id: 'staff_cat', userId: 'u_cat', firstName: 'Cat', lastName: 'Head' });
  put('streams', { id: DUP.PEARL, name: 'PEARL', classId: C.PEARL, formTeacherId: `staff_${T.PEARL}`, status: 'active' },
    { id: DUP.EMERALD, name: 'EMERALD', classId: C.EMERALD, formTeacherId: `staff_${T.EMERALD}`, assistantFormTeacherId: 'staff_cat', status: 'active' });

  put('class_subjects', ...SUBJECTS.map(subjectId => ({ id: `cs_${subjectId}`, classId: KG, subjectId, isCompulsoryForClass: true })));
  put('bell_schedules', { id: 'bell', name: 'KG day', classIds: [KG] });
  put('rc_templates', { id: 'tpl', name: 'KG Report', classIds: [KG], status: 'active' });

  /* 8 indicators per subject: 0–1 no marks, 2–3 Ruby only, 4–5 Pearl only, 6 Emerald only, 7 all three */
  const uses = { RUBY: [2, 3, 7], PEARL: [4, 5, 7], EMERALD: [6, 7] };
  for (const s of SUBJECTS) for (let i = 0; i < 8; i++) {
    put('indicator_definitions', { id: `ind_${s}_${i}`, classId: KG, subjectId: s, termNumber: 1, academicYearId: YEAR, text: `Indicator ${i}`, order: i,
      createdBy: i === 0 ? T.RUBY : i === 1 ? 'u_cat' : i < 4 ? T.RUBY : i < 6 ? T.PEARL : T.EMERALD, createdAt: at('2026-10-20') });
  }
  put('syllabus_topics', { id: 'topic_beth', classId: KG, subjectId: SUBJECTS[0], title: 'Numbers', createdBy: T.EMERALD, academicYear: '2026-2027', createdAt: at('2026-10-01') });

  for (const [n, [inside, outside]] of Object.entries(SIZE)) {
    for (let i = 0; i < inside + outside; i++) {
      const sid = `${n.toLowerCase()}_${i + 1}`, out = i >= inside;
      put('students', { id: sid, firstName: n, lastName: String(i + 1), status: 'active', _v: 1, classId: out ? C[n] : KG, className: out ? C[n] : 'KG',
        streamId: out ? (n === 'EMERALD' ? DUP.EMERALD : null) : ST[n], streamName: out && n !== 'EMERALD' ? null : n });
      const row = { studentId: sid, classId: KG, streamId: ST[n] };
      for (const date of DAYS) put('attendance', { id: `att_${sid}_${date}`, ...row, className: 'KG', date, period: null, status: 'present', academicYearId: YEAR, createdAt: at(date) });
      put('attendance', { id: `old_${sid}`, ...row, className: 'KG', date: '2026-03-02', period: null, status: 'present', academicYearId: LAST, createdAt: at('2026-03-02') });
      for (const s of SUBJECTS) {
        put('student_subjects', { id: `ss_${sid}_${s}`, studentId: sid, classId: KG, subjectId: s, academicYearId: YEAR });
        for (const k of uses[n]) put('indicator_marks', { id: `im_${sid}_${s}_${k}`, ...row, subjectId: s, indicatorId: `ind_${s}_${k}`, termNumber: 1, cycle: 'endterm', band: 'E', academicYearId: YEAR, createdAt: at('2026-11-20') });
      }
      put('report_card_draft_comments', { id: `rc_${sid}`, ...row, termNumber: 1, academicYearId: YEAR, comments: { classTeacher: `About ${sid}` }, createdAt: at('2026-11-25') });
      put('weekly_snapshots', { id: `wk_${sid}`, ...row, weekStart: '2026-11-02', createdAt: at('2026-11-06') });
    }
  }
  SUBJECTS.forEach((s, i) => {
    for (const n of Object.keys(ST)) put('teaching_assignments', { id: `ta_${n}_${s}`, teacherId: T[n], subjectId: s, classId: KG, className: 'KG', streamId: ST[n], streamName: n });
    if (i < 2) put('teaching_assignments', { id: `ta_whole_${s}`, teacherId: i ? 'u_cat' : T.RUBY, teacherName: i ? 'Cat Head' : 'Ann', subjectId: s, subjectName: s, classId: KG, className: 'KG', streamId: null });
  });
  put('admissions', { id: 'adm_1', stage: 'assessment', applyingForClass: KG, applyingForClassName: 'KG', applyingForStream: ST.PEARL, applyingForStreamName: 'PEARL' });
  for (const rows of Object.values(d)) for (const r of rows) r.schoolId = S;
  return d;
}

module.exports = { build, S, YEAR, LAST, KG, C, ST, DUP, T, SUBJECTS, DAYS };
