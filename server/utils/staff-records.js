'use strict';
/* ============================================================
   Msingi — Records by role (v5.359.0): what the school's own records already show
   about one person's work in one term.

   Worked out when opened; nothing is stored and nothing is scored.
   Rules every record follows:
     - only the records named in the person's published role expectations
     - dated records count from the day the school says they can be relied on. No day, no figure.
     - nothing found is "not recorded", never zero and never late
     - each says what it does not show, and where to put a mistake right
   ============================================================ */
const { tenantModel } = require('./tenant-model');
const { _model } = require('./model');
const { isModuleEnabled } = require('../middleware/module-gate');
const { buildCoverageReport } = require('./coverage-report');
const { publishedReader } = require('./timetable-publish');
const { uniqueLessons } = require('./shared-lessons');
const { assessmentNames } = require('./assessment-names');
const { findStaffLogin } = require('./staff-removal');
const { staffKey } = require('./staff-performance');
const { fits, published } = require('./staff-growth');

const DAY_MS = 864e5;
const TZ = 'Africa/Nairobi';
const dayIn = v => (v ? new Date(v).toLocaleDateString('en-CA', { timeZone: TZ }) : null);
const today = () => dayIn(Date.now());
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Saved moments that fall on the days from..to, school time (+03:00 all year). */
const moments = ({ from, to }) => ({ $gte: new Date(`${from}T00:00:00+03:00`), $lte: new Date(`${to}T23:59:59.999+03:00`) });
const countLine = (n, one, many) => (n ? [plural(n, one, many)] : []);

/* Each: module it comes from, and read({ ctx, schoolId, ids, person, from, to, year, school }) → lines of text. */
const SOURCES = {
  topics: {
    title: 'Topics covered', module: 'lessons', dated: true,
    shows: 'Topics ticked as taught this academic year, up to the end of the period. The same figures as Lesson Plan → Overview.',
    not: 'How well they were taught or learned.', fix: 'Lesson Plan → Coverage',
    async read({ ctx, schoolId, ids, to, year, school }) {
      const academicYear = year.current && school.academicYear ? school.academicYear : year.name;
      const { rows } = await buildCoverageReport(ctx, schoolId, { teacherId: { $in: ids }, academicYear, until: to });
      return rows.map(r => `${r.className}${r.streamName ? ` ${r.streamName}` : ''}, ${r.subjectName}: ${r.totalItems ? `${r.coveredItems} of ${r.totalItems} (${r.pct}%)` : 'no topics added yet'}`);
    },
  },
  plans: {
    title: 'Lesson plans', module: 'lessons', dated: true,
    shows: 'Lesson plans written for lessons in this period.',
    not: 'Teaching quality, or how many plans were due: Msingi does not keep each past week’s timetable.', fix: 'Lesson Plan',
    read: async ({ ctx, ids, from, to }) => countLine(await tenantModel('lesson_plans', ctx).countDocuments({ teacherId: { $in: ids }, date: { $gte: from, $lte: to } }), 'lesson plan'),
  },
  marks: {
    title: 'Marks entered', module: 'grades', dated: true,
    shows: 'Assessments that closed in this period, for the classes and subjects assigned now, and whether the first marks were saved by the closing date.',
    not: 'Assessment quality, whether every student has a mark, or whether a class was meant to sit it.', fix: 'Exams → Markbook',
    read: readMarks,
  },
  workload: {
    title: 'Teaching load', module: 'timetable', now: true,
    shows: 'Lessons a week in the timetable that is published now. Shared lessons count once.',
    not: 'Preparation, marking or other duties.', fix: 'Timetable',
    async read({ ctx, schoolId, ids }) {
      const Published = await publishedReader(schoolId, ctx);
      const rows = uniqueLessons(await Published.find({ isActive: true, type: 'lesson', $or: [{ teacherId: { $in: ids } }, { coTeacherIds: { $in: ids } }] }).select('sharedLessonId day startTime endTime period classId').lean());
      return countLine(rows.length, 'lesson a week', 'lessons a week');
    },
  },
  registers: {
    title: 'Class registers', module: 'attendance', dated: true,
    shows: 'Daily class registers this person took, and how many were saved on the day itself.',
    not: 'Registers that were due, care for students, or why one was saved later.', fix: 'Attendance',
    async read({ ctx, ids, from, to }) {
      const rows = await tenantModel('attendance', ctx).aggregate([
        { $match: { createdBy: { $in: ids }, subjectId: null, date: { $gte: from, $lte: to } } },
        { $group: { _id: { c: '$classId', s: '$streamId', d: '$date' }, at: { $min: '$createdAt' } } },
      ]);
      if (!rows.length) return [];
      return [plural(rows.length, 'register'), `${rows.filter(r => dayIn(r.at) === r._id.d).length} saved on the same day`];
    },
  },
  cover: {
    title: 'Cover for colleagues', module: 'timetable', dated: true,
    shows: 'Lessons this person was given to cover.',
    not: 'Lessons this person missed. Msingi does not keep a reliable reason for those.', fix: 'Timetable → Substitutions',
    read: async ({ ctx, ids, from, to }) => countLine(await tenantModel('substitutions', ctx).countDocuments({ substituteTeacherId: { $in: ids }, status: 'covered', date: { $gte: from, $lte: to } }), 'lesson covered', 'lessons covered'),
  },
  duties: {
    title: 'Responsibilities', module: null, now: true,
    shows: 'What this person is responsible for now.', not: 'How much time it takes, or how it is done.', fix: 'Classes, Departments and Sections',
    async read({ ctx, ids }) {
      const at = { $in: ids };
      const [streams, departments, sections] = await Promise.all([
        tenantModel('streams', ctx).find({ status: { $ne: 'inactive' }, $or: [{ formTeacherId: at }, { assistantFormTeacherId: at }] }).select('name classId formTeacherId').lean(),
        tenantModel('departments', ctx).find({ hodId: at }).select('name').lean(), tenantModel('sections', ctx).find({ sectionHeadId: at }).select('name').lean(),
      ]);
      const classes = new Map((await tenantModel('classes', ctx).find({ id: { $in: streams.map(s => s.classId) } }).select('id name').lean()).map(c => [c.id, c.name]));
      return [
        ...streams.map(s => `${ids.includes(s.formTeacherId) ? 'Class teacher' : 'Assistant class teacher'}: ${[classes.get(s.classId), s.name].filter(Boolean).join(' ')}`),
        ...departments.map(d => `Head of department: ${d.name}`), ...sections.map(s => `Head of section: ${s.name}`),
      ];
    },
  },
  leave: {
    title: 'Approved leave', module: 'hr', dated: true,
    shows: 'Days of approved leave in this period, for context. The kind of leave is not shown here.',
    not: 'Anything about performance. Approved leave never counts against anyone.', fix: 'HR → Leave',
    async read({ ctx, ids, from, to }) {
      const rows = await tenantModel('leave_requests', ctx).find({ staffId: { $in: ids }, status: 'approved', startDate: { $lte: to }, endDate: { $gte: from } }).select('startDate endDate').lean();
      const days = new Set(); // two requests over the same day are one day away
      for (const r of rows) for (let t = Date.parse(r.startDate > from ? r.startDate : from); t <= Date.parse(r.endDate < to ? r.endDate : to); t += DAY_MS) days.add(t);
      return countLine(days.size, 'day');
    },
  },
  certificates: {
    title: 'Qualifications and certificates', module: 'hr', now: true,
    shows: 'What is on the staff file now.', not: 'Skills nobody has recorded yet.', fix: 'HR → Documents',
    async read({ ctx, ids, person }) {
      const docs = await tenantModel('staff_documents', ctx).find({ staffId: { $in: ids }, type: 'certificate', status: { $ne: 'archived' } }).sort({ issuedDate: -1 }).limit(50).select('name expiryDate').lean();
      const text = Array.isArray(person.qualifications) ? person.qualifications.join(', ') : person.qualifications;
      return [...(text ? [String(text)] : []), ...docs.map(d => `${d.name}${d.expiryDate ? `, valid until ${String(d.expiryDate).slice(0, 10)}` : ''}`)];
    },
  },
  transport: {
    title: 'Routes and licence', module: 'transport', now: true,
    shows: 'Routes this driver has now, and the licence date on file.', not: 'Safe driving, punctuality or care for passengers.', fix: 'Transport → Drivers',
    async read({ ctx, person }) {
      const driver = await tenantModel('transport_drivers', ctx).findOne({ staffId: staffKey(person) }).lean();
      if (!driver) return [];
      const routes = await tenantModel('transport_routes', ctx).find({ driverId: driver.id, status: { $ne: 'inactive' } }).select('name').sort({ name: 1 }).lean();
      return [...routes.map(r => `Route: ${r.name}`), `Licence: ${driver.licenceExpiry ? `valid until ${driver.licenceExpiry}` : 'no date on file'}`];
    },
  },
  admissions: {
    title: 'Admission enquiries', module: 'admissions', dated: true,
    shows: 'Enquiries from this period assigned to this person.', not: 'How families were helped, or how hard each case was.', fix: 'Admissions',
    read: async ({ ctx, ids, from, to }) => countLine(await tenantModel('admissions', ctx).countDocuments({ assignedTo: { $in: ids }, enquiryDate: { $gte: from, $lte: `${to}T99` } }), 'enquiry', 'enquiries'),
  },
  inventory: {
    title: 'Store requests', module: 'inventory', dated: true,
    shows: 'Requests this person gave out from the store.', not: 'Requests still waiting, or how the store is kept.', fix: 'Inventory → Requisitions',
    read: async ({ ctx, ids, from, to }) => countLine((await tenantModel('inventory_requisitions', ctx).find({ fulfilledBy: { $in: ids }, status: 'fulfilled' }).select('fulfilledAt').lean()).filter(r => { const d = dayIn(r.fulfilledAt); return d >= from && d <= to; }).length, 'request given out', 'requests given out'),
  },
  payments: {
    title: 'Payments recorded', module: 'finance', dated: true,
    shows: 'Payments this person entered, for context.', not: 'Speed or accuracy. It must never be used as a target.', fix: 'Finance → Payments',
    read: async ({ ctx, ids, from, to }) => countLine(await tenantModel('payments', ctx).countDocuments({ recordedBy: { $in: ids }, createdAt: moments({ from, to }) }), 'payment'),
  },
  medical: {
    title: 'Clinic visits', module: 'medical', dated: true,
    shows: 'Clinic visits this person recorded. No student or health details are shown.', not: 'Quality of care.', fix: 'Medical',
    read: async ({ ctx, ids, from, to }) => countLine(await tenantModel('medical_visits', ctx).countDocuments({ recordedBy: { $in: ids }, deletedAt: { $exists: false }, date: { $gte: from, $lte: `${to}T99` } }), 'visit'),
  },
};
const KEYS = Object.keys(SOURCES);

/* A schedule entry is for the whole school, so a class with no marks may simply not have sat it:
   that is said as "none yet", never as late. */
async function readMarks({ ctx, schoolId, ids, from, to, year }) {
  const mine = (await tenantModel('teaching_assignments', ctx).find({ teacherId: { $in: ids } }).select('classId streamId subjectId').lean()).filter(a => a.classId && a.subjectId);
  if (!mine.length) return [];
  const sameYear = v => !v || v === year.id;
  const closed = (await assessmentNames(ctx, schoolId)).rows(await tenantModel('assessment_schedule', ctx).find({ dateTo: { $gte: from, $lte: to, $lt: today() } }).lean()).filter(s => sameYear(s.academicYearId));
  if (!closed.length) return [];
  const pairs = [...new Map(mine.map(a => [`${a.classId}|${a.subjectId}`, { classId: a.classId, subjectId: a.subjectId }])).values()];
  const marks = (await tenantModel('assessment_marks', ctx).find({ $and: [{ $or: pairs }, { $or: closed.map(s => ({ termNumber: s.termNumber, assessmentType: s.assessmentType, instance: s.instance })) }] })
    .select('termNumber assessmentType instance academicYearId classId subjectId streamId studentId createdAt').lean()).filter(m => sameYear(m.academicYearId));
  // Older marks carry no stream: the student's own stream says whose sheet it was.
  const unknown = [...new Set(marks.filter(m => !m.streamId).map(m => m.studentId))];
  const streamOf = new Map(unknown.length ? (await tenantModel('students', ctx).find({ id: { $in: unknown } }).select('id streamId').lean()).map(s => [s.id, s.streamId]) : []);
  let onTime = 0, later = 0, none = 0;
  const sheets = new Map(mine.map(a => [`${a.classId}|${a.subjectId}|${a.streamId || ''}`, a]));
  for (const s of closed) for (const a of sheets.values()) {
    const days = marks.filter(m => m.termNumber === s.termNumber && m.assessmentType === s.assessmentType && m.instance === s.instance && m.classId === a.classId && m.subjectId === a.subjectId
      && (!a.streamId || (m.streamId || streamOf.get(m.studentId)) === a.streamId)).map(m => dayIn(m.createdAt)).filter(Boolean).sort();
    if (!days.length) none += 1; else if (days[0] <= s.dateTo) onTime += 1; else later += 1;
  }
  const sheet = n => plural(n, 'mark sheet');
  return [...(onTime ? [`${sheet(onTime)} started by the closing date`] : []), ...(later ? [`${sheet(later)} started after it`] : []), ...(none ? [`${sheet(none)} with no marks, which may not have been needed`] : [])];
}

/* ── Terms ──────────────────────────────────────────────────── */
/** Terms that have begun, newest first. `ended` only: the person sees a term as it goes, their manager once it is over. */
async function periods(ctx, { endedOnly } = {}) {
  const now = today(), D = /^\d{4}-\d{2}-\d{2}/;
  const years = await tenantModel('academic_years', ctx).find({}).lean();
  return years.flatMap(y => (y.terms || []).map((t, i) => ({
    key: `${y.id || y._id}:${i}`, name: `${t.name || `Term ${i + 1}`}, ${y.name}`, from: String(t.startDate || '').slice(0, 10), to: String(t.endDate || '').slice(0, 10),
    year: { id: y.id || String(y._id), name: y.name, current: !!y.isCurrent },
  }))).filter(p => D.test(p.from) && D.test(p.to) && p.from <= now && (!endedOnly || p.to < now)).sort((a, b) => b.from.localeCompare(a.from)).slice(0, 9);
}

/** Every id that is this person's, in the forms older records may hold. */
async function idsOf(ctx, schoolId, person) {
  const { user } = await findStaffLogin(ctx, schoolId, person);
  return [...new Set([person.id, person._id && String(person._id), user?.id, user?._id && String(user._id)].filter(Boolean))];
}

/** { periods, period, records, waiting } for one person. */
async function recordsFor(ctx, schoolId, person, { key, endedOnly }) {
  const [list, school, frameworks] = await Promise.all([periods(ctx, { endedOnly }), _model('schools').findOne({ id: schoolId }).select('academicYear staffPerformance').lean(), published(ctx)]);
  const period = key ? list.find(p => p.key === key) : list[0];
  if (key && !period) return null;
  const chosen = new Set(frameworks.filter(f => fits(f, person)).flatMap(f => f.records || []));
  const out = { periods: list.map(({ key: k, name }) => ({ key: k, name })), period: period ? { key: period.key, name: period.name, from: period.from, to: period.to } : null, chosen: chosen.size, records: [], waiting: [] };
  if (!period || !chosen.size) return out;
  const ids = await idsOf(ctx, schoolId, person), starts = school?.staffPerformance?.records || {}, now = today();
  const done = await Promise.all(KEYS.filter(k => chosen.has(k)).map(async k => {
    const s = SOURCES[k];
    if (s.module && !(await isModuleEnabled(schoolId, s.module))) return null;
    if (s.dated && !(starts[k] && starts[k] <= period.to)) return { waiting: s.title };
    const from = s.dated && starts[k] > period.from ? starts[k] : period.from, to = period.to < now ? period.to : now;
    if (from > to) return { waiting: s.title };
    const card = { key: k, title: s.title, shows: s.shows, not: s.not, fix: s.fix, ...(s.now ? { now: true } : { from, to }) };
    try { return { ...card, lines: await s.read({ ctx, schoolId, ids, person, from, to, year: period.year, school: school || {} }) }; }
    catch (err) { console.error(`[staff-records ${k}]`, err); return { ...card, failed: true, lines: [] }; } // one broken source must not look like "nothing done"
  }));
  for (const r of done) if (r?.waiting) out.waiting.push(r.waiting); else if (r) out.records.push(r);
  return out;
}

module.exports = { SOURCES, KEYS, periods, idsOf, recordsFor };
