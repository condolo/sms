/* ============================================================
   Msingi — elective (option) groups on the timetable (v5.269.1)

   An elective is a subject with class_subjects.isCompulsoryForClass ===
   false for a class (see utils/elective-scope.js). Its students come from
   any stream of the class and are recorded in student_subjects. Two
   electives of the same class can be taught AT THE SAME TIME — an "option
   block", e.g. Form 3 Physics | History | Business — but only when no
   student takes both.

   The one rule used by the clash checks (utils/timetable-conflicts.js)
   and the generator (utils/timetable-generator/):

     canShareSlot(info, classId, subjectA, subjectB) is true only when
       - both subjects are electives for that class,
       - they are different subjects,
       - each has at least one student of that class enrolled, and
       - no student of that class is enrolled in both.

   Options taught per stream (v5.352.0): a lesson that names streams is for
   the enrolled students of those streams only, so the last two checks look
   at those students. Two lessons for different streams never share a
   student, whatever the subjects.

   Anything unknown (no subjectId, no enrolment recorded, a subject not in
   the class's curriculum) is NOT shareable: the lessons clash, exactly as
   they did before electives were understood. Never guess in the
   direction that could put a student in two places.
   ============================================================ */
'use strict';

const { tenantModel } = require('./tenant-model');

/**
 * Elective data for some classes.
 * @param {object} ctx       tenant context
 * @param {string} schoolId
 * @param {string[]} classIds  any id forms; rows are keyed by the form given
 * @returns {Promise<{ classes: Map<string, { electives: Set<string>, enrolled: Map<string, Set<string>>, streamOf: Map<string, string|null> }> }>}
 */
async function loadElectiveInfo(ctx, schoolId, classIds) {
  const ids = [...new Set((classIds || []).filter(Boolean).map(String))];
  const classes = new Map();
  if (!ids.length) return { classes };
  for (const id of ids) classes.set(id, { electives: new Set(), enrolled: new Map(), streamOf: new Map() });

  const links = await tenantModel('class_subjects', ctx)
    .find({ schoolId, classId: { $in: ids }, isCompulsoryForClass: false })
    .select('classId subjectId').lean();
  if (!links.length) return { classes };
  for (const l of links) classes.get(String(l.classId))?.electives.add(String(l.subjectId));

  const students = await tenantModel('students', ctx)
    .find({ schoolId, classId: { $in: ids }, status: 'active' })
    .select('id classId streamId').lean();
  const classOfStudent = new Map();
  for (const s of students) {
    const sid = s.id || String(s._id);
    classOfStudent.set(sid, String(s.classId));
    classes.get(String(s.classId))?.streamOf.set(sid, s.streamId || null);
  }
  const subjectIds = [...new Set(links.map(l => String(l.subjectId)))];
  const enrol = students.length
    ? await tenantModel('student_subjects', ctx)
      .find({ schoolId, subjectId: { $in: subjectIds }, studentId: { $in: [...classOfStudent.keys()] } })
      .select('studentId subjectId').lean()
    : [];
  for (const e of enrol) {
    const cls = classes.get(classOfStudent.get(String(e.studentId)));
    // Kept even if this id form of the class has no elective link: the other form may (mergeElectiveForms).
    if (!cls) continue;
    const key = String(e.subjectId);
    if (!cls.enrolled.has(key)) cls.enrolled.set(key, new Set());
    cls.enrolled.get(key).add(String(e.studentId));
  }
  return { classes };
}

/** The info with both id forms of each class merged under one key (id, else _id). */
function mergeElectiveForms(raw, classes) {
  const out = { classes: new Map() };
  for (const c of classes) {
    const merged = { electives: new Set(), enrolled: new Map(), streamOf: new Map() };
    for (const f of [c.id, c._id && String(c._id)].filter(Boolean)) {
      const e = raw.classes.get(String(f));
      if (!e) continue;
      e.electives.forEach(x => merged.electives.add(x));
      for (const [subj, set] of e.enrolled) {
        if (!merged.enrolled.has(subj)) merged.enrolled.set(subj, new Set());
        set.forEach(x => merged.enrolled.get(subj).add(x));
      }
      for (const [stu, st] of e.streamOf) merged.streamOf.set(stu, st);
    }
    out.classes.set(c.id || String(c._id), merged);
  }
  return out;
}

function isElectiveFor(info, classId, subjectId) {
  return !!subjectId && !!info?.classes.get(String(classId))?.electives.has(String(subjectId));
}

/** Enrolled students of this class (or only of these streams) in this elective (empty set if none recorded). */
function enrolledIn(info, classId, subjectId, streams = null) {
  const cls = info?.classes.get(String(classId));
  const all = cls?.enrolled.get(String(subjectId)) || new Set();
  if (!streams || !streams.length) return all;
  const want = new Set(streams.map(String));
  return new Set([...all].filter(s => want.has(String(cls.streamOf.get(s)))));
}

/** See header: may two lessons of these subjects run at once in this class? streamsA/B: the streams each is for, or null for the whole class. */
function canShareSlot(info, classId, subjectA, subjectB, streamsA = null, streamsB = null) {
  if (!subjectA || !subjectB) return false;
  if (!isElectiveFor(info, classId, subjectA) || !isElectiveFor(info, classId, subjectB)) return false;
  if (streamsA?.length && streamsB?.length && !streamsA.some(s => streamsB.map(String).includes(String(s)))) return true;
  if (String(subjectA) === String(subjectB)) return false;
  const a = enrolledIn(info, classId, subjectA, streamsA);
  const b = enrolledIn(info, classId, subjectB, streamsB);
  if (!a.size || !b.size) return false;
  for (const s of a) if (b.has(s)) return false;
  return true;
}

/** Streams the students of an elective are in; null when unknown (no enrolment) or when any student has no stream. */
function streamsOfElective(info, classId, subjectId) {
  const cls = info?.classes.get(String(classId));
  const members = enrolledIn(info, classId, subjectId);
  if (!cls || !members.size) return null;
  const out = new Set();
  for (const s of members) {
    const st = cls.streamOf.get(s);
    if (!st) return null;
    out.add(st);
  }
  return [...out];
}

module.exports = { loadElectiveInfo, mergeElectiveForms, isElectiveFor, enrolledIn, canShareSlot, streamsOfElective };
