/* ============================================================
   Msingi — Subject enrolment and the marks that belong to it (v5.319.0)

   One rule, kept everywhere an enrolment changes:
     a student who takes a subject has their marks in the Markbook store;
     a student who does not take it has none there.

   Before this, removing a student from an optional subject deleted only the
   enrolment row. The marks stayed active, so the report card printed a
   subject the Markbook no longer listed the student under (Mascit,
   2026-12-28: Physics on a report for a student who does not take Physics).

   Set-aside marks move to their own collection, `marks_set_aside`, instead
   of being flagged in place: about twenty readers (reports, analytics,
   portals, digests…) then leave them out without each having to remember a
   filter. Each row is the ORIGINAL mark, same _id and fields, plus
   `setAside: { from, at, by, reason }`. Nothing is deleted, and enrolling
   the student again moves the row back unchanged.

   Only THIS academic year's marks (or marks with no year) are ever touched.
   Enrolment has no year, so last year's results say nothing about today's.
   A mark in a class where the subject is compulsory is never touched.
   ============================================================ */
'use strict';

const { v4: uuidv4 } = require('uuid');
const { tenantModel } = require('./tenant-model');
const { HAS_LEFT } = require('./student-status');
const { resolveCurrentPeriod } = require('../routes/academic-config');
const AuditService = require('../services/audit');

/* What makes two marks "the same mark" in each store. */
const SOURCES = Object.freeze({
  assessment_marks: ['classId', 'subjectId', 'termNumber', 'assessmentType', 'instance', 'academicYearId'],
  indicator_marks:  ['classId', 'subjectId', 'termNumber', 'indicatorId', 'cycle', 'academicYearId'],
});

const marksIn = (source, ctx) => (source === 'indicator_marks'
  ? tenantModel('indicator_marks', ctx)
  : tenantModel('assessment_marks', ctx));
const setAsideMarks = (ctx) => tenantModel('marks_set_aside', ctx);

const isOid = (v) => /^[a-f\d]{24}$/i.test(String(v));
const formsOf = (doc) => [doc?.id, doc?._id != null ? String(doc._id) : null].filter(Boolean);
/** Matches records by either id form (some older records have only _id). */
const byAnyId = (ids) => ({ $or: [{ id: { $in: ids } }, { _id: { $in: ids.filter(isOid) } }] });
const yearPart = (yearId) => (yearId
  ? { $or: [{ academicYearId: yearId }, { academicYearId: null }, { academicYearId: { $exists: false } }] }
  : {});

async function currentYearId(ctx, schoolId) {
  const years = await tenantModel('academic_years', ctx).find({ schoolId }).lean();
  const { year } = resolveCurrentPeriod(years || []);
  return year ? (year.id || String(year._id)) : null;
}

async function studentForms(ctx, schoolId, studentIds) {
  const docs = await tenantModel('students', ctx).find({ schoolId, ...byAnyId(studentIds) })
    .select('id firstName lastName classId streamId status').lean();
  return docs || [];
}

/** {classId → compulsory?} for one subject, under every id form of the class. */
async function compulsoryClasses(ctx, schoolId, subjectId, classIds) {
  const ids = [...new Set(classIds.filter(Boolean))];
  if (!ids.length) return new Set();
  const classes = await tenantModel('classes', ctx).find({ schoolId, ...byAnyId(ids) }).select('id').lean();
  const groups = ids.map(id => (classes.map(formsOf).find(f => f.includes(id)) || [id]));
  const links = await tenantModel('class_subjects', ctx)
    .find({ schoolId, subjectId, classId: { $in: [...new Set(groups.flat())] } })
    .select('classId isCompulsoryForClass isActive').lean();
  const out = new Set();
  ids.forEach((id, i) => {
    const link = links.find(l => groups[i].includes(l.classId));
    if (link && link.isCompulsoryForClass !== false) out.add(id);
  });
  return out;
}

/**
 * This year's marks that depend on the student being enrolled in the subject.
 * @returns {Promise<{source:string, doc:object}[]>}
 */
async function marksOfEnrolment(ctx, { schoolId, studentId, subjectId, classIds = null }) {
  const [student] = await studentForms(ctx, schoolId, [studentId]);
  const ids = [...new Set([studentId, ...formsOf(student)])];
  const yearId = await currentYearId(ctx, schoolId);
  const found = [];
  for (const source of Object.keys(SOURCES)) {
    const filter = { schoolId, subjectId, studentId: { $in: ids }, ...yearPart(yearId) };
    if (classIds) filter.classId = { $in: classIds };
    const docs = await marksIn(source, ctx).find(filter).lean();
    for (const doc of docs || []) found.push({ source, doc });
  }
  const compulsory = await compulsoryClasses(ctx, schoolId, subjectId, found.map(f => f.doc.classId));
  return found.filter(f => !compulsory.has(f.doc.classId));
}

/** "Term 1: 3 marks, 2 published" — what the person deciding needs to see. */
function summariseByTerm(marks) {
  const terms = new Map();
  for (const { doc } of marks) {
    const t = doc.termNumber ?? null;
    if (!terms.has(t)) terms.set(t, { termNumber: t, marks: 0, locked: 0 });
    const row = terms.get(t);
    row.marks += 1;
    if (doc.isLocked) row.locked += 1;
  }
  return [...terms.values()].sort((a, b) => (a.termNumber ?? 0) - (b.termNumber ?? 0));
}

/* Copy first, then remove, so a failure in between can only leave a mark in
   both places, never in neither. Safe to repeat. */
async function setAside(ctx, marks, { userId, reason }) {
  if (!marks.length) return 0;
  const at = new Date().toISOString();
  await setAsideMarks(ctx).bulkWrite(marks.map(({ source, doc }) => ({
    replaceOne: {
      filter: { _id: doc._id },
      replacement: { ...doc, setAside: { from: source, at, by: userId ?? null, reason } },
      upsert: true, timestamps: false,
    },
  })), { ordered: true });
  for (const source of Object.keys(SOURCES)) {
    const ids = marks.filter(m => m.source === source).map(m => m.doc._id);
    if (ids.length) await marksIn(source, ctx).deleteMany({ _id: { $in: ids } });
  }
  return marks.length;
}

/* These marks stay on that term's report: the student did take the subject
   then. The publish check reads the flag. */
async function keepMarks(ctx, marks, { userId }) {
  for (const source of Object.keys(SOURCES)) {
    const ids = marks.filter(m => m.source === source).map(m => m.doc._id);
    if (!ids.length) continue;
    await marksIn(source, ctx).updateMany(
      { _id: { $in: ids } },
      { $set: { keptWithoutEnrolment: { at: new Date().toISOString(), by: userId ?? null } } },
      { timestamps: false },
    );
  }
  return marks.length;
}

/**
 * Bring this year's set-aside marks back for students who take the subject
 * again. A mark entered since then for the same assessment wins: the older
 * one stays set aside and is counted in `notRestored`.
 */
async function restoreMarks(ctx, { schoolId, studentIds, subjectId, classIds = null }) {
  const out = { restored: 0, notRestored: 0 };
  if (!studentIds.length) return out;
  const students = await studentForms(ctx, schoolId, studentIds);
  const ids = [...new Set([...studentIds, ...students.flatMap(formsOf)])];
  const yearId = await currentYearId(ctx, schoolId);
  const filter = { schoolId, subjectId, studentId: { $in: ids }, ...yearPart(yearId) };
  if (classIds) filter.classId = { $in: classIds };
  const rows = await setAsideMarks(ctx).find(filter).lean();
  if (!rows?.length) return out;

  for (const source of Object.keys(SOURCES)) {
    const mine = rows.filter(r => (r.setAside?.from || 'assessment_marks') === source);
    if (!mine.length) continue;
    const keyOf = (m) => SOURCES[source].map(k => (k === 'instance' ? (m[k] ?? 1) : (m[k] ?? ''))).join('|');
    const live = await marksIn(source, ctx).find({ schoolId, subjectId, studentId: { $in: ids } }).lean();
    const taken = new Map(live.map(m => [`${m.studentId}|${keyOf(m)}`, String(m._id)]));
    const back = mine.filter(m => {
      const there = taken.get(`${m.studentId}|${keyOf(m)}`);
      return !there || there === String(m._id);
    });
    out.notRestored += mine.length - back.length;
    if (!back.length) continue;
    await marksIn(source, ctx).bulkWrite(back.map(({ setAside: _s, ...doc }) => {
      // The student may have changed stream meanwhile: marks follow the
      // stream inside the same class (utils/marks-follow-stream.js).
      const st = students.find(s => formsOf(s).includes(doc.studentId));
      if (st?.streamId && st.classId === doc.classId) doc.streamId = st.streamId;
      return { replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true, timestamps: false } };
    }), { ordered: true });
    await setAsideMarks(ctx).deleteMany({ _id: { $in: back.map(m => m._id) } });
    out.restored += back.length;
  }
  return out;
}

const labelOf = (s, fallback) => [s?.firstName, s?.lastName].filter(Boolean).join(' ') || fallback;

/**
 * Enrol students in a subject, bring their set-aside marks back, and record it.
 * Every route that creates enrolments goes through here.
 * @param {{id:string, classId?:string|null}[]} students  not yet enrolled
 */
async function enrolStudents(req, ctx, { schoolId, subjectId, students, subjectName = null, how = 'single' }) {
  if (!students.length) return { enrolled: 0, restored: 0, notRestored: 0, docs: [] };
  const userId = req.jwtUser.userId;
  const docs = students.map(s => ({
    id: uuidv4(), schoolId, studentId: s.id, subjectId,
    classId: s.classId ?? null, enrolledAt: new Date(), enrolledBy: userId,
  }));
  await tenantModel('student_subjects', ctx).insertMany(docs);
  const marks = await restoreMarks(ctx, { schoolId, studentIds: students.map(s => s.id), subjectId });
  AuditService.log({
    action: 'enrolment.added', actor: req.jwtUser, schoolId, req,
    target: students.length === 1
      ? { type: 'student', id: students[0].id, label: `${labelOf(students[0], students[0].id)} · ${subjectName || subjectId}` }
      : { type: 'subject', id: subjectId, label: `${subjectName || subjectId} · ${students.length} students` },
    details: { how, subjectId, subjectName, studentIds: students.map(s => s.id), marksBroughtBack: marks.restored, marksNotBroughtBack: marks.notRestored },
  });
  return { enrolled: docs.length, ...marks, docs };
}

/**
 * Remove one enrolment. Its marks are set aside, except in `keepTerms`, the
 * terms the student really took the subject in.
 */
async function removeEnrolment(req, ctx, { schoolId, enrolment, keepTerms = [] }) {
  const { studentId, subjectId } = enrolment;
  const userId = req.jwtUser.userId;
  const [student] = await studentForms(ctx, schoolId, [studentId]);
  const subject = await tenantModel('subjects', ctx).findOne({ schoolId, id: subjectId }).select('id name').lean();
  const Enrolments = tenantModel('student_subjects', ctx);
  // The row goes first: from here no new mark can be saved for the student.
  await Enrolments.deleteOne({ id: enrolment.id, schoolId });
  let aside = 0, kept = 0;
  try {
    const marks = await marksOfEnrolment(ctx, { schoolId, studentId, subjectId });
    const keep = marks.filter(m => keepTerms.includes(m.doc.termNumber));
    kept = await keepMarks(ctx, keep, { userId });
    aside = await setAside(ctx, marks.filter(m => !keep.includes(m)), { userId, reason: 'unenrolled' });
  } catch (err) {
    // Never leave a student removed with their marks half handled.
    const { _id, __v, ...row } = enrolment;
    await Enrolments.create(row);
    await restoreMarks(ctx, { schoolId, studentIds: [studentId], subjectId });
    throw err;
  }
  AuditService.log({
    action: 'enrolment.removed', actor: req.jwtUser, schoolId, req,
    target: { type: 'student', id: studentId, label: `${labelOf(student, studentId)} · ${subject?.name || subjectId}` },
    details: { subjectId, subjectName: subject?.name ?? null, enrolledAt: enrolment.enrolledAt ?? null, enrolledBy: enrolment.enrolledBy ?? null, marksSetAside: aside, marksKept: kept, keptTerms: keepTerms },
  });
  return { setAside: aside, kept };
}

/**
 * Marks a report would print for an optional subject the student is not
 * enrolled in. Empty for a past year: enrolment only describes today.
 * @returns {Promise<{studentId, studentName, studentStatus, subjectId, subjectName, marks}[]>}
 */
async function enrolmentIssues(ctx, { schoolId, classId, termNumber, academicYearId, include = null, source = 'assessment_marks', cycle }) {
  const cls = (await tenantModel('classes', ctx).find({ schoolId, ...byAnyId([classId]) }).select('id').lean())[0];
  const classForms = [...new Set([classId, ...formsOf(cls)])];
  const links = await tenantModel('class_subjects', ctx)
    .find({ schoolId, classId: { $in: classForms }, isCompulsoryForClass: false }).select('subjectId').lean();
  const optional = [...new Set((links || []).map(l => l.subjectId).filter(Boolean))];
  if (!optional.length) return [];
  const thisYear = await currentYearId(ctx, schoolId);
  if (academicYearId && thisYear && academicYearId !== thisYear) return [];

  const filter = { schoolId, classId, subjectId: { $in: optional }, ...yearPart(academicYearId) };
  if (termNumber != null) filter.termNumber = termNumber;
  if (source === 'assessment_marks') filter.isPublished = true;
  else filter.cycle = cycle || null;
  const marks = (await marksIn(source, ctx).find(filter).lean())
    .filter(m => !m.keptWithoutEnrolment)
    .filter(m => !include || include.has(`${m.assessmentType}|${m.instance || 1}`));
  if (!marks.length) return [];

  const [students, rows, subjects] = await Promise.all([
    studentForms(ctx, schoolId, [...new Set(marks.map(m => m.studentId))]),
    tenantModel('student_subjects', ctx).find({ schoolId, subjectId: { $in: optional } }).select('studentId subjectId').lean(),
    tenantModel('subjects', ctx).find({ schoolId, id: { $in: optional } }).select('id name').lean(),
  ]);
  const enrolled = new Set(rows.map(r => `${r.studentId}|${r.subjectId}`));
  const subjectNames = Object.fromEntries(subjects.map(s => [s.id, s.name]));
  const issues = new Map();
  for (const m of marks) {
    const st = students.find(s => formsOf(s).includes(m.studentId));
    if (HAS_LEFT.includes(st?.status)) continue;   // no new report for them (report-leavers.js)
    const forms = [m.studentId, ...formsOf(st)];
    if (forms.some(f => enrolled.has(`${f}|${m.subjectId}`))) continue;
    const key = `${forms[1] || forms[0]}|${m.subjectId}`;
    if (!issues.has(key)) {
      issues.set(key, {
        studentId: st ? (st.id || String(st._id)) : m.studentId,
        studentName: labelOf(st, m.studentId), studentStatus: st?.status ?? null,
        subjectId: m.subjectId, subjectName: subjectNames[m.subjectId] || m.subjectId,
        marks: 0,
      });
    }
    issues.get(key).marks += 1;
  }
  return [...issues.values()].sort((a, b) => a.studentName.localeCompare(b.studentName) || a.subjectName.localeCompare(b.subjectName));
}

/** False only when the subject is optional in this class and the student is not enrolled. */
async function takesSubject(ctx, { schoolId, classId, subjectId, student }) {
  const cls = (await tenantModel('classes', ctx).find({ schoolId, ...byAnyId([classId]) }).select('id').lean())[0];
  const link = await tenantModel('class_subjects', ctx)
    .findOne({ schoolId, subjectId, classId: { $in: [...new Set([classId, ...formsOf(cls)])] } })
    .select('isCompulsoryForClass').lean();
  if (!link || link.isCompulsoryForClass !== false) return true;
  return !!(await tenantModel('student_subjects', ctx)
    .findOne({ schoolId, subjectId, studentId: { $in: formsOf(student) } }).select('id').lean());
}

module.exports = {
  SOURCES, currentYearId, marksOfEnrolment, summariseByTerm, setAside, keepMarks, restoreMarks,
  enrolStudents, removeEnrolment, enrolmentIssues, takesSubject,
};
