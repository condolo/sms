/* ============================================================
   Msingi — each student's free lessons (v5.356.0)

   "A student should only be free one lesson a day." The generator and the
   clash checks look at classes, teachers and rooms; this looks at a
   student's own day: the lesson periods of their class's bell schedule
   against the lessons they attend (their stream's, the whole class's and,
   for options, only those they are enrolled in — the portals' rule,
   utils/lesson-audience.js).

     loadStudentBase(ctx, schoolId, { classIds })  what the count needs
     studentReport(base, lessons, limit)           pure: one row per student
     draftReport(ctx, schoolId, { classIds })      on this year's draft
     withPrivateStudy(...)                         free periods as "Private study"

   The rule (timetableSettings.rules.maxStudentFreePerDay) is OFF unless a
   school turns it on. Off, the counts can still be looked at, but nothing
   is warned about and no portal changes.

   Counted: active students. Not counted: part-time students and those at
   home (learningMode virtual / homeschool), where the school uses learner
   types. They are reported as left out, never silently dropped.
   ============================================================ */
'use strict';

const { tenantModel } = require('./tenant-model');
const { _model } = require('./model');
const { lessonStreams } = require('./lesson-audience');
const { learnerTypesEnabled, leftOutOfDay } = require('./learner-type');
const { getTimetableSettings } = require('./timetable-settings');
const { resolveAcademicPeriod } = require('./academic-period');

const NOT_TAUGHT = new Set(['break', 'lunch', 'free']);   // entries that don't occupy a lesson
const overlaps = (s1, e1, s2, e2) => s1 < e2 && e1 > s2;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function _learnerTypesOn(schoolId) {
  const school = await _model('schools').findOne({ id: schoolId }).select('admissionConfig.learnerTypes').lean();
  return learnerTypesEnabled(school?.admissionConfig);
}

/** Lesson periods of one class on one day, in order: [{ period, start, end }]. */
async function _lessonPeriods(schoolId, cls) {
  const { resolveBellSchedule } = require('../routes/bell-schedule');
  const { inferSection } = require('./timetable-generator/prepare');
  const bell = await resolveBellSchedule(schoolId, cls.sectionKey || inferSection(cls.name), cls.id || String(cls._id));
  return (bell?.periods || []).filter(p => !p.isBreak).map(p => ({ period: String(p.p), start: p.start, end: p.end }));
}

const _covers = (lesson, slot) => (lesson.startTime && lesson.endTime
  ? overlaps(lesson.startTime, lesson.endTime, slot.start, slot.end)
  : String(lesson.period) === slot.period);

/** Everything studentReport() needs. classIds: any id form; omitted = every class. */
async function loadStudentBase(ctx, schoolId, { classIds = null } = {}) {
  const [settings, typesOn, allClasses] = await Promise.all([
    getTimetableSettings(schoolId), _learnerTypesOn(schoolId),
    tenantModel('classes', ctx).find({ schoolId, status: { $ne: 'inactive' } }).select('id name sectionKey order').sort({ order: 1, name: 1 }).lean(),
  ]);
  const want = classIds ? new Set(classIds.map(String)) : null;
  const classes = allClasses.filter(c => !want || want.has(String(c.id)) || want.has(String(c._id)));
  const keyOf = new Map();
  for (const c of classes) for (const f of [c.id, c._id && String(c._id)].filter(Boolean)) keyOf.set(String(f), c.id || String(c._id));
  const forms = [...keyOf.keys()];
  const [students, links, streams, subjects, assignments] = await Promise.all([
    tenantModel('students', ctx).find({ schoolId, status: 'active', classId: { $in: forms } })
      .select('id firstName lastName classId streamId learnerType learningMode').sort({ firstName: 1, lastName: 1 }).lean(),
    tenantModel('class_subjects', ctx).find({ schoolId, classId: { $in: forms } }).select('classId subjectId isCompulsoryForClass isActive').lean(),
    tenantModel('streams', ctx).find({ schoolId, classId: { $in: forms } }).select('id name classId status').lean(),
    tenantModel('subjects', ctx).find({ schoolId }).select('id name').lean(),
    tenantModel('teaching_assignments', ctx).find({ schoolId, classId: { $in: forms } }).select('classId streamId subjectId teacherId periodsPerWeek lessonGroupId').lean(),
  ]);
  const idOf = s => s.id || String(s._id);
  const enrol = students.length
    ? await tenantModel('student_subjects', ctx).find({ schoolId, studentId: { $in: students.map(idOf) } }).select('studentId subjectId').lean()
    : [];
  const enrolled = new Map();
  for (const e of enrol) {
    if (!enrolled.has(String(e.studentId))) enrolled.set(String(e.studentId), new Set());
    enrolled.get(String(e.studentId)).add(String(e.subjectId));
  }

  const byClass = new Map();
  for (const c of classes) {
    byClass.set(c.id || String(c._id), {
      key: c.id || String(c._id), name: c.name, sectionKey: c.sectionKey || null,
      slots: await _lessonPeriods(schoolId, c),
      electives: new Set(), compulsory: new Set(), offered: new Set(), hasStreams: false, assignments: [],
    });
  }
  for (const l of links) {
    const c = byClass.get(keyOf.get(String(l.classId)));
    const sid = String(l.subjectId);
    if (l.isCompulsoryForClass === false) c.electives.add(sid);   // as the portals decide who sees an option
    if (l.isActive === false) continue;
    c.offered.add(sid);
    if (l.isCompulsoryForClass !== false) c.compulsory.add(sid);
  }
  for (const s of streams) if (s.status !== 'inactive') byClass.get(keyOf.get(String(s.classId))).hasStreams = true;
  for (const a of assignments) byClass.get(keyOf.get(String(a.classId))).assignments.push(a);

  return {
    days: settings.workingDays, rule: settings.rules.maxStudentFreePerDay, keyOf, byClass,
    streamName: new Map(streams.map(s => [idOf(s), s.name])),
    subjectName: new Map(subjects.map(s => [idOf(s), s.name])),
    students: students.map(s => ({
      id: idOf(s), name: [s.firstName, s.lastName].filter(Boolean).join(' '),
      classKey: keyOf.get(String(s.classId)), streamId: s.streamId || null,
      enrolled: enrolled.get(idOf(s)) || new Set(),
      leftOut: typesOn ? leftOutOfDay(s) : null,
    })),
  };
}

/** Does this student attend this lesson of their class? */
function attends(cls, student, lesson) {
  if (NOT_TAUGHT.has(lesson.type)) return false;
  const st = lessonStreams(lesson);
  if (st && !st.includes(String(student.streamId))) return false;
  const sid = lesson.subjectId ? String(lesson.subjectId) : null;
  return !sid || !cls.electives.has(sid) || student.enrolled.has(sid);
}

/** Lessons a week Subject allocation gives this student in a subject: { rows, periods }. */
function _planned(cls, student, subjectId) {
  const rows = cls.assignments.filter(a => String(a.subjectId) === subjectId && (!a.streamId || String(a.streamId) === String(student.streamId)));
  // Linked rows are one set of lessons; so are two rows of one teacher.
  const sets = new Map();
  for (const a of rows) {
    const k = a.lessonGroupId || `t:${a.teacherId}`;
    sets.set(k, Math.max(sets.get(k) || 0, a.periodsPerWeek || 0));
  }
  return { rows: rows.length, periods: [...sets.values()].reduce((s, n) => s + n, 0) };
}

/**
 * One row per counted student of a class that has lessons.
 * lessons: timetable rows (any class id form). limit: free lessons allowed a day.
 */
function studentReport(base, lessons, limit) {
  const byClass = new Map([...base.byClass.keys()].map(k => [k, []]));
  for (const l of lessons) {
    const k = base.keyOf.get(String(l.classId));
    if (k) byClass.get(k).push({ ...l, day: String(l.day || '').toLowerCase() });
  }
  const rows = [];
  const notCounted = { partTime: 0, atHome: 0 };
  const noLessons = new Set();
  const study = new Map();   // "day|start|end" → students free then
  const nameOf = id => base.subjectName.get(id) || 'a subject';

  for (const s of base.students) {
    const cls = base.byClass.get(s.classKey);
    if (!cls) continue;
    if (s.leftOut) { notCounted[s.leftOut] += 1; continue; }
    const classLessons = byClass.get(s.classKey);
    if (!classLessons.length) { noLessons.add(cls.name); continue; }
    const mine = classLessons.filter(l => attends(cls, s, l));
    const streamName = s.streamId ? base.streamName.get(s.streamId) || null : null;

    const days = {};
    const had = new Map();   // subject → lesson periods attended
    let week = 0, need = 0, worst = 0, over = false;
    for (const day of base.days) {
      const today = mine.filter(l => l.day === day);
      let n = 0;
      for (const slot of cls.slots) {
        const now = today.filter(l => _covers(l, slot));
        if (now.length) {
          n += 1;
          for (const sid of new Set(now.map(l => l.subjectId && String(l.subjectId)).filter(Boolean))) had.set(sid, (had.get(sid) || 0) + 1);
        } else {
          const k = `${day}|${slot.start}|${slot.end}`;
          if (!study.has(k)) study.set(k, { day, start: slot.start, end: slot.end, students: [] });
          study.get(k).students.push({ id: s.id, name: s.name, className: cls.name, streamName });
        }
      }
      const free = cls.slots.length - n;
      days[day] = { lessons: n, free };
      week += n;
      need += Math.max(0, cls.slots.length - limit);
      worst = Math.max(worst, free);
      if (free > limit) over = true;
    }

    const reasons = [];
    if (over) {
      const takes = new Set([...cls.compulsory, ...[...s.enrolled].filter(x => cls.offered.has(x) && cls.electives.has(x))]);
      const notOffered = [...s.enrolled].filter(x => !cls.offered.has(x));
      const noTeacher = [], noNumber = [], notPlaced = [], short = [];
      let planned = 0;
      for (const sid of takes) {
        const p = _planned(cls, s, sid);
        const got = had.get(sid) || 0;
        planned += Math.max(p.periods, got);
        if (!p.rows && !got) noTeacher.push(nameOf(sid));
        else if (!p.periods && !got) noNumber.push(nameOf(sid));
        else if (!got) notPlaced.push(nameOf(sid));
        else if (got < p.periods) short.push(`${nameOf(sid)} ${got} of ${p.periods}`);
      }
      // Lessons of no subject they take (an assembly, a typed activity) fill a period too.
      planned += Math.max(0, week - [...takes].reduce((n, sid) => n + (had.get(sid) || 0), 0));
      if (!takes.size) reasons.push('No subjects recorded for them in this class');
      if (cls.hasStreams && !s.streamId) reasons.push('Not in a stream, so they miss its lessons');
      if (takes.size && planned < need) reasons.push(`Their subjects add up to ${plural(planned, 'lesson')} a week; ${need} are needed`);
      if (noTeacher.length) reasons.push(`No teacher yet: ${noTeacher.join(', ')}`);
      if (noNumber.length) reasons.push(`No lessons per week set: ${noNumber.join(', ')}`);
      if (notOffered.length) reasons.push(`Enrolled, but ${cls.name} does not take it: ${notOffered.map(nameOf).join(', ')}`);
      if (notPlaced.length) reasons.push(`Not on the timetable yet: ${notPlaced.join(', ')}`);
      if (short.length) reasons.push(`Not all placed: ${short.join(', ')}`);
      if (week >= need) reasons.push('Enough lessons, but not spread evenly over the days');
    }
    rows.push({ id: s.id, name: s.name, classKey: s.classKey, className: cls.name, sectionKey: cls.sectionKey, streamName, days, week, need, worst, over, reasons });
  }
  const dayIndex = d => base.days.indexOf(d);
  return {
    limit, ruleOn: !!base.rule?.on, days: base.days,
    students: rows, over: rows.filter(r => r.over).length, notCounted,
    classesWithoutLessons: [...noLessons],
    study: [...study.values()].sort((a, b) => dayIndex(a.day) - dayIndex(b.day) || a.start.localeCompare(b.start)),
  };
}

/** The report without anyone's name or id, for a reader who may not see student records. */
function withoutNames(report) {
  return {
    ...report, namesHidden: true,
    students: report.students.map((r, i) => ({ ...r, id: `s${i + 1}`, name: `Student ${i + 1}` })),
    study: report.study.map(x => ({ ...x, students: x.students.map(({ className, streamName }) => ({ className, streamName })) })),
  };
}

const DRAFT_FIELDS = 'id classId streamId streamIds day period startTime endTime subjectId subject type';
async function _draft(ctx, schoolId, academicYearId) {
  return tenantModel('timetable', ctx).find({ schoolId, isActive: true, academicYearId: academicYearId ?? null }).select(DRAFT_FIELDS).lean();
}

/** The report on this academic year's draft. */
async function draftReport(ctx, schoolId, { classIds = null } = {}) {
  const period = await resolveAcademicPeriod(schoolId, ctx, {});
  const [base, lessons] = await Promise.all([
    loadStudentBase(ctx, schoolId, { classIds }),
    _draft(ctx, schoolId, period.error ? null : period.academicYearId),
  ]);
  return studentReport(base, lessons, base.rule.value);
}

/** The report on a generated timetable that is not applied yet: its lessons plus the draft lessons it leaves in place. */
async function runReport(ctx, schoolId, run) {
  const [base, draft] = await Promise.all([
    loadStudentBase(ctx, schoolId, { classIds: run.scopeIdForms?.length ? run.scopeIdForms : run.scopeClassKeys }),
    _draft(ctx, schoolId, run.academicYearId),
  ]);
  const replaced = new Set(run.replaceIds || []);
  return studentReport(base, [...draft.filter(l => !replaced.has(l.id || String(l._id))), ...(run.lessons || [])], base.rule.value);
}

/** One line for the publish screen, or null. Only when the school uses the rule. */
async function draftWarning(ctx, schoolId, rules) {
  if (!rules.maxStudentFreePerDay?.on) return null;
  const r = await draftReport(ctx, schoolId);
  return r.over ? `${r.over} of ${plural(r.students.length, 'student')} ${r.over === 1 ? 'has' : 'have'} more than ${plural(r.limit, 'free lesson')} on some days: see Timetable → Student days` : null;
}

/**
 * A student's lessons with their free periods added as "Private study".
 * Returns `mine` unchanged unless the school uses the rule and the student is
 * counted. `classLessons`: their class's (and stream's) lessons before options
 * they don't take were removed; a day the class has no lessons stays empty.
 */
async function withPrivateStudy(ctx, schoolId, student, mine, classLessons) {
  try {
    if (!student?.classId || !classLessons.length) return mine;
    const { rules, workingDays } = await getTimetableSettings(schoolId);
    if (!rules.maxStudentFreePerDay?.on) return mine;
    if (await _learnerTypesOn(schoolId)) {
      const own = await tenantModel('students', ctx).findOne({ schoolId, id: student.id || String(student._id) }).select('learnerType learningMode').lean();
      if (!own || leftOutOfDay(own)) return mine;
    }
    const cid = String(student.classId);
    const cls = await tenantModel('classes', ctx)
      .findOne({ schoolId, $or: [{ id: cid }, ...(/^[a-f\d]{24}$/i.test(cid) ? [{ _id: cid }] : [])] }).select('id name sectionKey').lean();
    if (!cls) return mine;
    const slots = await _lessonPeriods(schoolId, cls);
    const dayOf = l => String(l.day || '').toLowerCase();
    const taught = new Set(classLessons.filter(l => !NOT_TAUGHT.has(l.type)).map(dayOf));
    const extra = [];
    for (const day of workingDays) {
      if (!taught.has(day)) continue;
      const today = mine.filter(l => dayOf(l) === day);
      slots.forEach((slot) => {
        if (today.some(l => _covers(l, slot))) return;
        extra.push({
          id: `study-${day}-${slot.period}`, type: 'free', privateStudy: true, subject: 'Private study', subjectName: 'Private study',
          subjectId: null, teacherId: null, teacherName: '', room: '', day, period: slot.period, startTime: slot.start, endTime: slot.end,
        });
      });
    }
    return extra.length ? [...mine, ...extra].sort((a, b) => String(a.startTime || '').localeCompare(String(b.startTime || ''))) : mine;
  } catch (err) {
    console.error('[student-free-lessons] private study skipped (non-fatal):', err.message);
    return mine;
  }
}

module.exports = { loadStudentBase, studentReport, withoutNames, draftReport, runReport, draftWarning, withPrivateStudy, attends };
