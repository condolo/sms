/* ============================================================
   Msingi — Which subjects does each student take? (v5.349.2)

   A subject compulsory for a class is taken by everyone in it. No enrolment
   record is needed, and none is created when a student joins. An optional
   subject is taken by the students enrolled in it (student_subjects).

   Every screen that lists or counts who takes a subject must use this rule.
   Counting student_subjects rows alone shows "0 enrolled" for a compulsory
   subject that the whole class takes.

   A student's class is the one on their own record. The classId saved on an
   enrolment row is where they were when enrolled, and is not updated when
   they move.
   ============================================================ */
'use strict';

const idOf = (d) => d?.id || (d?._id != null ? String(d._id) : null);

/**
 * @param students [{ id, classId }]                         who to work it out for
 * @param links    [{ classId, subjectId, isCompulsoryForClass }]  active curriculum
 * @param rows     [{ studentId, subjectId, classId }]       student_subjects
 * @param keyOf    (classId) => one key for every id form of a class
 * @returns Map(student id → Set(subjectId))
 */
function subjectsTaken({ students, links, rows, keyOf = String }) {
  const curriculum = new Map();   // class key → Map(subjectId → compulsory?)
  for (const l of links) {
    const k = keyOf(l.classId);
    if (!curriculum.has(k)) curriculum.set(k, new Map());
    const subs = curriculum.get(k);
    subs.set(l.subjectId, subs.get(l.subjectId) || l.isCompulsoryForClass !== false);
  }
  const taken = new Map();
  const classOf = new Map();
  const byForm = new Map();       // any id form of a student → their id
  for (const s of students) {
    const sid = idOf(s);
    if (!sid) continue;
    for (const f of [s.id, s._id != null ? String(s._id) : null]) if (f) byForm.set(f, sid);
    const k = keyOf(s.classId);
    classOf.set(sid, k);
    taken.set(sid, new Set([...(curriculum.get(k) || [])].filter(([, compulsory]) => compulsory).map(([subjectId]) => subjectId)));
  }
  for (const r of rows) {
    const sid = byForm.get(r.studentId);
    if (!sid) continue;
    // Left over from an earlier class, for a subject this class doesn't offer: not taken now.
    const k = classOf.get(sid);
    if (curriculum.get(k)?.has(r.subjectId) || keyOf(r.classId) === k) taken.get(sid).add(r.subjectId);
  }
  return taken;
}

module.exports = { subjectsTaken, idOf };
