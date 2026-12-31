'use strict';
/* ============================================================
   Msingi — part-time subject handover (v5.340.0)

   Asked for by a tuition centre: a part-timer in Year 11 takes Biology in
   a session with Ms. Joyce, though Year 11 Biology is Mr. Raila's. Then
   Ms. Joyce — not Mr. Raila — enters that learner's Biology marks and
   report comment. The session IS the handover; nothing else to set up.

   Rules (agreed with the school, 31 Dec 2026):
   1. One session teacher per learner per subject (enforced when a
      session is saved, routes/part-time-sessions.js).
   2. The handover lasts for the term: any session for that learner and
      subject whose dates fall in the current term counts, so sessions
      that stop mid-term (an end date, or the session removed during the
      term) still leave the term's marks with the session teacher.
   3. The class's subject teacher still SEES the learner's marks, read-only.
   Management, and anyone with the school-wide mark grant, can still edit
   everything, exactly as before.

   Only for schools with Regular and part-time learners switched on.
   ============================================================ */
const { _model } = require('./model');
const { tenantModel, tenantContext } = require('./tenant-model');
const { resolveAcademicPeriod } = require('./academic-period');
const { learnerTypesEnabled } = require('./learner-type');
const { teacherIdForms } = require('./teacher-id-forms');
const { canWriteAnySubject } = require('./subject-scope');

const key = (studentId, subjectId) => `${studentId}|${subjectId}`;

/** The current term's first and last day, or the year's, or null (no academic years set up). */
async function termRange(ctx, schoolId) {
  const period = await resolveAcademicPeriod(schoolId, ctx, {});
  if (period.error || !period.academicYearId) return null;
  const years = await tenantModel('academic_years', ctx).find({ schoolId }).lean();
  const year = years.find(y => (y.id || String(y._id)) === period.academicYearId);
  if (!year) return null;
  const term = period.termId ? (year.terms || []).find(t => t.id === period.termId) : null;
  const from = term?.startDate || year.startDate || null;
  const to = term?.endDate || year.endDate || null;
  return from && to ? { from: String(from).slice(0, 10), to: String(to).slice(0, 10) } : null;
}

/* Does this session's run of dates touch the term? Removed sessions count up to the day they were removed. */
function _inTerm(s, range) {
  if (!range) return s.isActive !== false;
  const first = s.repeat === 'once' ? s.date : s.startDate;
  let last = s.repeat === 'once' ? s.date : (s.endDate || '9999-12-31');
  if (s.isActive === false) {
    const removed = String(s.removedAt || '').slice(0, 10);
    if (!removed) return false;
    if (removed < last) last = removed;
  }
  return first <= range.to && last >= range.from;
}

async function _enabled(schoolId) {
  const school = await _model('schools').findOne({ id: schoolId }).select('admissionConfig').lean();
  return learnerTypesEnabled(school?.admissionConfig);
}

/**
 * Handovers in force this term: Map key(studentId, subjectId) → { studentId, subjectId, teacherId, teacherName, sessionId }.
 * Optional filters narrow the query: studentIds, subjectIds.
 */
async function handovers(ctx, schoolId, { studentIds = null, subjectIds = null } = {}) {
  const out = new Map();
  const filter = { schoolId };
  if (studentIds) filter.studentIds = { $in: [...new Set(studentIds)] };
  if (subjectIds) filter.subjectId = { $in: [...new Set(subjectIds)] };
  // Sessions first: most schools have none, and then nothing else is looked up.
  // A lookup that fails leaves the usual teaching rules in force (no handover).
  let sessions, range;
  try {
    sessions = await tenantModel('part_time_sessions', ctx).find(filter)
      .select('id subjectId teacherId teacherName studentIds repeat date startDate endDate isActive removedAt updatedAt').lean();
    if (!Array.isArray(sessions) || !sessions.length) return out;
    if (!(await _enabled(schoolId))) return out;
    range = await termRange(ctx, schoolId);
  } catch (err) {
    console.error('[session-handover] (ignored):', err.message);
    return new Map();
  }
  // Most recently changed first, so if old data ever holds two teachers for one pair, the newest wins.
  sessions.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  for (const s of sessions) {
    if (!_inTerm(s, range)) continue;
    for (const st of s.studentIds || []) {
      if (studentIds && !studentIds.includes(st)) continue;
      const k = key(st, s.subjectId);
      if (!out.has(k)) out.set(k, { studentId: st, subjectId: s.subjectId, teacherId: s.teacherId, teacherName: s.teacherName, sessionId: s.id });
    }
  }
  return out;
}

/**
 * Split marks/comments being written by who now owns them.
 * items: [{ studentId, subjectId, ... }]
 * Returns { mine, others, rest }:
 *   mine   — handed to the caller: allowed, skip the class's teaching checks
 *   others — handed to someone else: refuse (message via othersMessage)
 *   rest   — not handed over: the existing checks decide, unchanged
 * Management / school-wide mark grant: everything is `rest` (they may write anything).
 */
async function splitByHandover(req, items) {
  const { schoolId, userId } = req.jwtUser;
  if (!items.length || await canWriteAnySubject(req)) return { mine: [], others: [], rest: items };
  const map = await handovers(tenantContext(req), schoolId, {
    studentIds: items.map(i => i.studentId), subjectIds: items.map(i => i.subjectId),
  });
  if (!map.size) return { mine: [], others: [], rest: items };
  const forms = new Set((await teacherIdForms(userId, schoolId)).map(String));
  const mine = [], others = [], rest = [];
  for (const it of items) {
    const h = map.get(key(it.studentId, it.subjectId));
    if (!h) rest.push(it);
    else if (forms.has(String(h.teacherId))) mine.push(it);
    else others.push({ ...it, handedTo: h.teacherName });
  }
  return { mine, others, rest };
}

function othersMessage(others) {
  const names = [...new Set(others.map(o => o.handedTo).filter(Boolean))];
  return `${others.length === 1 ? 'This learner\'s' : `${others.length} of these`} marks for this subject are entered by ${names.join(', ') || 'their part-time session teacher'} (part-time session).`;
}

/** The caller's own handovers this term, with learner and class names (for the Markbook). */
async function myHandovers(req) {
  const { schoolId, userId } = req.jwtUser;
  const ctx = tenantContext(req);
  const map = await handovers(ctx, schoolId);
  if (!map.size) return [];
  const forms = new Set((await teacherIdForms(userId, schoolId)).map(String));
  const mine = [...map.values()].filter(h => forms.has(String(h.teacherId)));
  if (!mine.length) return [];
  const [students, subjects] = await Promise.all([
    tenantModel('students', ctx).find({ schoolId, id: { $in: mine.map(h => h.studentId) } }).select('id firstName lastName admissionNumber classId streamId status').lean(),
    tenantModel('subjects', ctx).find({ schoolId, id: { $in: mine.map(h => h.subjectId) } }).select('id name').lean(),
  ]);
  const stu = new Map(students.map(s => [s.id, s]));
  const classIds = [...new Set(students.map(s => s.classId).filter(Boolean))];
  const classes = classIds.length ? await tenantModel('classes', ctx).find({ schoolId, id: { $in: classIds } }).select('id name').lean() : [];
  const cls = new Map(classes.map(c => [c.id, c.name]));
  const subj = new Map(subjects.map(s => [s.id, s.name]));
  return mine
    .filter(h => stu.has(h.studentId))
    .map(h => {
      const s = stu.get(h.studentId);
      return {
        studentId: h.studentId, name: [s.firstName, s.lastName].filter(Boolean).join(' '), admissionNumber: s.admissionNumber || '',
        classId: s.classId || null, className: cls.get(s.classId) || null, streamId: s.streamId || null,
        subjectId: h.subjectId, subjectName: subj.get(h.subjectId) || '', sessionId: h.sessionId,
      };
    })
    .sort((a, b) => (a.className || '').localeCompare(b.className || '') || a.subjectName.localeCompare(b.subjectName) || a.name.localeCompare(b.name));
}

/** Learners handed to the caller for this subject (or any subject when none given). */
async function myStudentIds(req, subjectId = null) {
  const { schoolId, userId } = req.jwtUser;
  const map = await handovers(tenantContext(req), schoolId, subjectId ? { subjectIds: [subjectId] } : {});
  if (!map.size) return [];
  const forms = new Set((await teacherIdForms(userId, schoolId)).map(String));
  return [...new Set([...map.values()].filter(h => forms.has(String(h.teacherId))).map(h => h.studentId))];
}

module.exports = { termRange, handovers, splitByHandover, othersMessage, myHandovers, myStudentIds, key };
