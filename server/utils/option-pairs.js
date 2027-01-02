/* ============================================================
   Which options of a class can run at the same time (v5.351.0).

   View only. The answer comes from canShareSlot (utils/elective-groups.js),
   the rule the generator and the clash checks use, so this list can't say
   something the timetable then refuses. One thing is added: two options
   with the same teacher can't run together, whoever takes them.
   ============================================================ */
'use strict';

const { canShareSlot, enrolledIn } = require('./elective-groups');

const byName = (a, b) => String(a.subjectName).localeCompare(String(b.subjectName));

/** Lesson sets of an option: one per teacher, or one for teachers linked as teaching together. */
function teachingSets(rows, teacherKeyOf) {
  const sets = new Map();
  for (const a of rows) {
    const key = a.lessonGroupId ? `L:${a.lessonGroupId}` : `T:${teacherKeyOf(a.teacherId)}`;
    if (!sets.has(key)) sets.set(key, { teachers: new Set(), lessons: 0 });
    const s = sets.get(key);
    const t = teacherKeyOf(a.teacherId);
    if (t) s.teachers.add(t);
    s.lessons = Math.max(s.lessons, a.periodsPerWeek || 0);
  }
  return [...sets.values()];
}

/** An option's lessons: one entry for the whole class, or one per stream when it is taught per stream (v5.352.0). */
function entriesOf(rows) {
  if (!rows.length || rows.some(r => !r.streamId)) return [{ streams: null, rows, label: '' }];
  const by = new Map();
  for (const r of rows) {
    const mates = r.lessonGroupId ? rows.filter(x => x.lessonGroupId === r.lessonGroupId) : [r];
    const streams = [...new Set(mates.map(x => String(x.streamId)))].sort();
    const key = streams.join('+');
    if (!by.has(key)) by.set(key, { streams, rows: [], label: ` ${[...new Set(mates.map(x => x.streamName).filter(Boolean))].sort().join(' + ')}`.trimEnd() });
    by.get(key).rows.push(r);
  }
  return [...by.values()];
}

/** True when every way of pairing the two options needs the same person. */
function needSameTeacher(setsA, setsB) {
  if (!setsA.length || !setsB.length) return false;
  return setsA.every(a => setsB.every(b => [...a.teachers].some(t => b.teachers.has(t))));
}

/**
 * @param {object} p
 *   classes       [{ key, name, sectionKey }] in display order
 *   info          elective info keyed by class key (mergeElectiveForms)
 *   subjects      Map subjectId → { name }  active subjects only
 *   offered       fn(classKey, subjectId) → is it on the class's curriculum
 *   assignments   teaching assignments with `classKey` set
 *   teacherKeyOf  any teacher id form → one key
 *   studentName   Map studentId → name, or null when the viewer can't see students
 * @returns [{ classId, className, sectionKey, pairs, options, notTaken }]
 */
function optionPairs({ classes, info, subjects, offered, assignments, teacherKeyOf, studentName }) {
  const rowsOf = new Map();
  for (const a of assignments) {
    const k = `${a.classKey}|${a.subjectId}`;
    if (!rowsOf.has(k)) rowsOf.set(k, []);
    rowsOf.get(k).push(a);
  }
  const out = [];
  for (const c of classes) {
    const all = [...(info.classes.get(c.key)?.electives || [])]
      .filter(id => subjects.has(id) && offered(c.key, id))
      .flatMap(id => entriesOf(rowsOf.get(`${c.key}|${id}`) || []).map(e => ({ id, ...e })))
      .map(({ id, streams, rows, label }) => {
        const sets = teachingSets(rows, teacherKeyOf);
        return {
          subjectId: id, subjectName: `${subjects.get(id).name}${label}`, sets, streams,
          students: enrolledIn(info, c.key, id, streams).size,
          lessons: sets.reduce((n, s) => n + s.lessons, 0),
          teachers: [...new Set(rows.map(r => r.teacherName).filter(Boolean))],
        };
      })
      .sort(byName);
    const taken = all.filter(o => o.students);
    let pairs = 0;
    const options = taken.map((o, i) => {
      const together = [], sameTeacher = [], apart = [];
      taken.forEach((x, j) => {
        if (i === j) return;
        const ref = { subjectId: x.subjectId, subjectName: x.subjectName };
        if (canShareSlot(info, c.key, o.subjectId, x.subjectId, o.streams, x.streams)) {
          if (needSameTeacher(o.sets, x.sets)) { sameTeacher.push(ref); return; }
          together.push(ref);
          if (i < j) pairs += 1;
          return;
        }
        const mine = enrolledIn(info, c.key, o.subjectId, o.streams);
        const both = [...enrolledIn(info, c.key, x.subjectId, x.streams)].filter(s => mine.has(s));
        apart.push({ ...ref, count: both.length, ...(studentName ? { students: both.map(s => studentName.get(s)).filter(Boolean).sort() } : {}) });
      });
      const { sets, streams, ...rest } = o;
      return { ...rest, together, sameTeacher, apart };
    });
    // Nobody enrolled: kept apart from every lesson. Worth saying only if it has lessons to place.
    const notTaken = all.filter(o => !o.students && o.lessons).map(({ subjectId, subjectName, lessons }) => ({ subjectId, subjectName, lessons }));
    if (options.length || notTaken.length) out.push({ classId: c.key, className: c.name, sectionKey: c.sectionKey || null, pairs, options, notTaken });
  }
  return out;
}

module.exports = { optionPairs };
