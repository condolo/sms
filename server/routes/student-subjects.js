/* ============================================================
   Msingi — /api/student-subjects
   Student ↔ Subject enrollment registry.
   Tracks which subjects each student is enrolled in.
   Feeds timetable (enrolled-only view) and grade entry filters.
   ============================================================ */
const express        = require('express');

const { authMiddleware } = require('../middleware/auth');
const { rbac }           = require('../middleware/rbac');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { HAS_LEFT, stillHere } = require('../utils/student-status');
const { idOf } = require('../utils/subject-takers');
const { ok, created, fail, E } = require('../utils/response');
const AuditService       = require('../services/audit');
const ScopeEngine        = require('../utils/scopeEngine');
const { scopeMiddleware } = require('../middleware/scopeMiddleware');
const { notOffered, refuseNotOffered } = require('../utils/enrolment-fit');
const {
  marksOfEnrolment, summariseByTerm, setAside, keepMarks, enrolStudents, removeEnrolment,
} = require('../utils/subject-enrolment');

const router = express.Router();

/* GET /api/student-subjects/counts
   Returns { [subjectId]: number } — how many ACTIVE students take each
   subject, counted the way every roster in the system is built (v5.276.4):
     • a class where the subject is compulsory → every active student in it;
     • a class where it is an elective → that class's active students
       enrolled in it (student_subjects);
     • any other active student enrolled in it directly, even where it is
       not on their class's curriculum (v5.278.1).
   Reported (2026-11-18): "if enrollment for maths is 309, it should be the
   same for any compulsory subject". This used to count raw student_subjects
   rows: students who left still counted, and students in a class where the
   subject is compulsory but who never got an enrolment row did not, so two
   subjects compulsory in the same classes showed different totals. A
   student counts once per subject, whatever happened to their rows.
   Used by SubjectsPage to show enrollment badges per subject. */
router.get('/counts', authMiddleware, async (req, res) => { // rbac: intentionally open to every authenticated user — reference/count data
  try {
    const { schoolId } = req.jwtUser;
    const [links, students, rows, classes] = await Promise.all([
      tenantModel('class_subjects', tenantContext(req)).find({ schoolId, isActive: { $ne: false } }).select('classId subjectId isCompulsoryForClass').lean(),
      tenantModel('students', tenantContext(req)).find({ schoolId, status: 'active' }).select('id _id classId').lean(),
      tenantModel('student_subjects', tenantContext(req)).find({ schoolId }).select('studentId subjectId').lean(),
      tenantModel('classes', tenantContext(req)).find({ schoolId }).select('id _id').lean(),
    ]);
    // Every id form (v5.278.2): records onboarded through irregular paths can
    // lack the `id` field (the Mongo _id is then their id), and a class may be
    // referenced by either form. Both forms map to one key, so such learners
    // and classes are counted instead of silently skipped.
    const classKey = new Map();
    for (const c of classes) {
      const key = c.id || (c._id != null ? String(c._id) : null);
      if (!key) continue;
      if (c.id) classKey.set(c.id, key);
      if (c._id != null) classKey.set(String(c._id), key);
    }
    const toClass = (v) => (v == null || v === '' ? null : (classKey.get(String(v)) || String(v)));
    const studentKey = new Map();
    for (const st of students) {
      const key = st.id || (st._id != null ? String(st._id) : null);
      if (!key) continue;
      if (st.id) studentKey.set(st.id, key);
      if (st._id != null) studentKey.set(String(st._id), key);
    }
    const toStudent = (v) => (v == null ? null : studentKey.get(String(v)) || null);   // null = not an active learner

    const byClass = new Map();
    for (const st of students) {
      const sid = toStudent(st.id || st._id);
      const cid = toClass(st.classId);
      if (!cid || !sid) continue;
      if (!byClass.has(cid)) byClass.set(cid, []);
      byClass.get(cid).push(sid);
    }
    const enrolled = new Set();
    for (const r of rows) {
      const sid = toStudent(r.studentId);
      if (sid && r.subjectId) enrolled.add(`${r.subjectId}|${sid}`);
    }
    const takers = new Map();   // subjectId -> Set(student key)
    for (const l of links) {
      const roster = byClass.get(toClass(l.classId)) || [];
      if (!roster.length || !l.subjectId) continue;
      if (!takers.has(l.subjectId)) takers.set(l.subjectId, new Set());
      const set = takers.get(l.subjectId);
      for (const sid of roster) {
        if (l.isCompulsoryForClass || enrolled.has(`${l.subjectId}|${sid}`)) set.add(sid);
      }
    }
    // Learners enrolled directly (Subjects → Enroll Class / Enroll individual)
    // count too, even where the subject is not on their class's curriculum
    // (v5.278.1). Reported 2026-11-23 (Trinity): "Personal development" had
    // 23 KG1 learners enrolled but showed 0, because only curriculum-linked
    // classes were counted. Active learners only, each once.
    for (const key of enrolled) {
      const [subjectId, sid] = key.split('|');
      if (!takers.has(subjectId)) takers.set(subjectId, new Set());
      takers.get(subjectId).add(sid);
    }
    const map = {};
    for (const [subjectId, set] of takers) map[subjectId] = set.size;
    return ok(res, map);
  } catch (err) { console.error('[student-subjects GET /counts]', err); return E.serverError(res); }
});

/* Who in this class takes this subject (v5.349.2), as Subjects → Enrollment
   lists it. Compulsory for the class: every student in it, each marked
   `automatic` and with no enrolment to remove. Optional: those enrolled. The
   class is the student's own, never the one saved on the enrolment row, so a
   student who moved is not listed in the class they left. */
async function _takersInClass(ctx, { schoolId, subjectId, classId }) {
  const cls = await tenantModel('classes', ctx)
    .findOne({ schoolId, $or: [{ id: classId }, ...(/^[a-f\d]{24}$/i.test(classId) ? [{ _id: classId }] : [])] }).select('id name').lean();
  const forms = [...new Set([classId, cls?.id, cls?._id && String(cls._id)].filter(Boolean))];
  const [link, students] = await Promise.all([
    tenantModel('class_subjects', ctx).findOne({ schoolId, subjectId, classId: { $in: forms }, isActive: { $ne: false } }).select('isCompulsoryForClass').lean(),
    tenantModel('students', ctx).find({ schoolId, classId: { $in: forms }, status: stillHere() })
      .select('id firstName lastName admissionNumber classId status').lean(),
  ]);
  const byForm = new Map(students.flatMap(s => [s.id, s._id && String(s._id)].filter(Boolean).map(f => [f, s])));
  const entry = (s, row) => ({ ...row, studentId: idOf(s), student: { ...s, id: idOf(s) }, className: cls?.name ?? null });
  const byName = (a, b) => `${a.student.firstName} ${a.student.lastName}`.localeCompare(`${b.student.firstName} ${b.student.lastName}`);
  if (link && link.isCompulsoryForClass !== false) {
    return students.map(s => entry(s, { id: null, schoolId, subjectId, automatic: true })).sort(byName);
  }
  const rows = students.length
    ? await tenantModel('student_subjects', ctx).find({ schoolId, subjectId, studentId: { $in: [...byForm.keys()] } }).lean()
    : [];
  return rows.map(r => entry(byForm.get(r.studentId), r)).sort(byName);
}

/* GET /api/student-subjects
   ?subjectId=X&classId=Y — who in that class takes the subject (see above)
   ?subjectId=X  — list enrollments for a subject (includes student + class name)
   ?studentId=X  — list subjects a student is enrolled in */
router.get('/', authMiddleware, rbac('subjects', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { subjectId, studentId, classId } = req.query;

    if (!subjectId && !studentId) return E.badRequest(res, 'subjectId or studentId required');
    if ([subjectId, studentId, classId].some(v => v !== undefined && typeof v !== 'string')) return E.badRequest(res, 'subjectId, studentId and classId must be text');
    if (subjectId && classId) return ok(res, await _takersInClass(tenantContext(req), { schoolId, subjectId, classId }));

    const filter = { schoolId };
    if (subjectId) filter.subjectId = subjectId;
    if (studentId) filter.studentId = studentId;

    const enrollments = await tenantModel('student_subjects', tenantContext(req))
      .find(filter)
      .sort({ enrolledAt: -1 })
      .lean();

    // Populate student details when listing by subject
    if (subjectId && enrollments.length > 0) {
      const studentIds = enrollments.map(e => e.studentId);
      const [students, classes] = await Promise.all([
        tenantModel('students', tenantContext(req))
          .find({ schoolId, id: { $in: studentIds } })
          .select('id firstName lastName admissionNumber classId status')
          .lean(),
        (async () => {
          const classIds = [...new Set(
            (await tenantModel('students', tenantContext(req)).find({ schoolId, id: { $in: studentIds } }).select('classId').lean())
              .map(s => s.classId).filter(Boolean)
          )];
          return classIds.length
            ? tenantModel('classes', tenantContext(req)).find({ schoolId, id: { $in: classIds } }).select('id name').lean()
            : [];
        })(),
      ]);

      const stuMap = Object.fromEntries(students.map(s => [s.id, s]));
      const clsMap = Object.fromEntries(classes.map(c => [c.id, c]));

      // Their enrolment stays on record; the list shows who takes it now.
      const here = enrollments.filter(e => !HAS_LEFT.includes(stuMap[e.studentId]?.status));
      return ok(res, here.map(e => ({
        ...e,
        student:   stuMap[e.studentId]  ?? null,
        className: clsMap[stuMap[e.studentId]?.classId]?.name ?? null,
      })));
    }

    return ok(res, enrollments);
  } catch (err) { console.error('[student-subjects GET /]', err); return E.serverError(res); }
});

/* GET /api/student-subjects/not-offered[?classId=X] (v5.350.0)
   Current students enrolled in a subject their class doesn't offer, for
   Subjects → Warnings. Reads only. A teacher gets their own classes, as in
   /api/class-subjects/enrollment-analytics. */
router.get('/not-offered', authMiddleware, rbac('subjects', 'read'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { classId } = req.query;
    if (classId !== undefined && typeof classId !== 'string') return E.badRequest(res, 'classId must be text');
    const ctx = tenantContext(req);
    const pageScope = req.scope;
    req.scope = await ScopeEngine.resolveClassPickerScope(req);
    const mine = ScopeEngine.applyToFilter(req, 'classes', { schoolId, status: { $ne: 'inactive' } });
    req.scope = pageScope;
    const classes = (await tenantModel('classes', ctx).find(mine).select('id').lean())
      .map(c => [c.id, String(c._id)].filter(Boolean)).filter(forms => !classId || forms.includes(classId));
    if (!classes.length) return ok(res, []);
    const students = await tenantModel('students', ctx)
      .find({ schoolId, classId: { $in: classes.flat() }, status: stillHere() }).select('id firstName lastName admissionNumber classId').lean();
    return ok(res, await notOffered(ctx, schoolId, students));
  } catch (err) { console.error('[student-subjects GET /not-offered]', err); return E.serverError(res); }
});

/* POST /api/student-subjects — enroll a single student
   Body: { studentId, subjectId }
   Refused when the student's class doesn't offer the subject (v5.350.0). */
router.post('/', authMiddleware, rbac('subjects', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { studentId, subjectId } = req.body;

    if (!studentId || !subjectId) return E.badRequest(res, 'studentId and subjectId required');

    const [student, subject] = await Promise.all([
      tenantModel('students', tenantContext(req)).findOne({ schoolId, id: studentId }).lean(),
      tenantModel('subjects', tenantContext(req)).findOne({ schoolId, id: subjectId, isActive: { $ne: false } }).lean(),
    ]);
    if (!student) return E.notFound(res, 'Student not found');
    if (!subject) return E.notFound(res, 'Subject not found');

    const existing = await tenantModel('student_subjects', tenantContext(req)).findOne({ schoolId, studentId, subjectId }).lean();
    if (existing) return E.conflict(res, 'Student is already enrolled in this subject');
    const refusal = await refuseNotOffered(tenantContext(req), schoolId, { classId: student.classId, subjectId, subjectName: subject.name });
    if (refusal) return E.badRequest(res, refusal);

    const r = await enrolStudents(req, tenantContext(req), { schoolId, subjectId, students: [student], subjectName: subject.name });
    return created(res, { ...r.docs[0], marksRestored: r.restored, marksNotRestored: r.notRestored });
  } catch (err) { console.error('[student-subjects POST /]', err); return E.serverError(res); }
});

/* POST /api/student-subjects/bulk — enroll all active students in a class
   Body: { subjectId, classId } */
router.post('/bulk', authMiddleware, rbac('subjects', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { subjectId, classId } = req.body;

    if (!subjectId || !classId) return E.badRequest(res, 'subjectId and classId required');

    const subject = await tenantModel('subjects', tenantContext(req)).findOne({ schoolId, id: subjectId, isActive: { $ne: false } }).lean();
    if (!subject) return E.notFound(res, 'Subject not found');
    const refusal = await refuseNotOffered(tenantContext(req), schoolId, { classId, subjectId, subjectName: subject.name });
    if (refusal) return E.badRequest(res, refusal);

    const students = await tenantModel('students', tenantContext(req))
      .find({ schoolId, classId, status: 'active' })
      .select('id classId firstName lastName')
      .lean();

    if (students.length === 0) {
      return ok(res, { enrolled: 0, skipped: 0, message: 'No active students found in this class' });
    }

    const alreadyEnrolled = await tenantModel('student_subjects', tenantContext(req))
      .find({ schoolId, subjectId, studentId: { $in: students.map(s => s.id) } })
      .select('studentId')
      .lean();

    const alreadyIds = new Set(alreadyEnrolled.map(e => e.studentId));

    const toInsert = students.filter(s => !alreadyIds.has(s.id));
    const { restored } = await enrolStudents(req, tenantContext(req), { schoolId, subjectId, students: toInsert, subjectName: subject.name, how: 'class' });

    return ok(res, {
      enrolled: toInsert.length,
      skipped:  alreadyIds.size,
      marksRestored: restored,
      message:  `Enrolled ${toInsert.length} student${toInsert.length !== 1 ? 's' : ''}${alreadyIds.size ? `, ${alreadyIds.size} already enrolled` : ''}${restored ? ` · ${restored} earlier mark${restored !== 1 ? 's' : ''} brought back` : ''}`,
    });
  } catch (err) { console.error('[student-subjects POST /bulk]', err); return E.serverError(res); }
});

/* DELETE /api/student-subjects/:id — unenroll
   With marks this year → 409 HAS_MARKS listing them per term, until the
   client re-sends with ?force=true (v5.205.0). Since v5.319.0 the marks are
   then SET ASIDE with the enrolment (utils/subject-enrolment.js) instead of
   staying active: they used to keep printing on the report card. Nothing is
   deleted; enrolling the student again brings them back.
   ?keepTerms=1,2 — terms the student did take the subject in: those marks
   stay on that term's results. */
router.delete('/:id', authMiddleware, rbac('subjects', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const ctx = tenantContext(req);
    const enrollment = await tenantModel('student_subjects', ctx).findOne({ id: req.params.id, schoolId }).lean();
    if (!enrollment) return E.notFound(res, 'Enrollment not found');

    const keepTerms = String(req.query.keepTerms || '').split(',').filter(Boolean).map(Number);
    if (keepTerms.some(t => !Number.isInteger(t) || t < 1 || t > 3)) return E.badRequest(res, 'keepTerms must list term numbers, e.g. 1,2');

    if (req.query.force !== 'true') {
      const marks = await marksOfEnrolment(ctx, { schoolId, studentId: enrollment.studentId, subjectId: enrollment.subjectId });
      if (marks.length > 0) {
        return fail(res, 'HAS_MARKS', `This student has ${marks.length} recorded mark${marks.length !== 1 ? 's' : ''} for this subject this year. Removing them sets those marks aside: they leave the Markbook and new report cards. Nothing is deleted, and enrolling the student again brings the marks back.`, 409, { markCount: marks.length, terms: summariseByTerm(marks) });
      }
    }

    const { setAside, kept } = await removeEnrolment(req, ctx, { schoolId, enrolment: enrollment, keepTerms });
    return ok(res, {
      message: `Student unenrolled${setAside ? ` · ${setAside} mark${setAside !== 1 ? 's' : ''} set aside` : ''}${kept ? ` · ${kept} kept` : ''}`,
      marksSetAside: setAside, marksKept: kept,
    });
  } catch (err) { console.error('[student-subjects DELETE /:id]', err); return E.serverError(res); }
});

/* POST /api/student-subjects/settle — answer one mismatch a report card
   check found: marks for an optional subject the student is not enrolled in.
   Body: { studentId, subjectId, classId, termNumber, action }
     enrol     — the student takes the subject
     set_aside — the marks are not theirs, or were entered by mistake
     keep      — they took it that term and have stopped since */
router.post('/settle', authMiddleware, rbac('subjects', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { studentId, subjectId, classId, termNumber, action } = req.body || {};
    if (![studentId, subjectId, classId].every(v => typeof v === 'string' && v)) return E.badRequest(res, 'studentId, subjectId and classId required');
    if (!['enrol', 'set_aside', 'keep'].includes(action)) return E.badRequest(res, 'action must be enrol, set_aside or keep');
    if (action !== 'enrol' && ![1, 2, 3].includes(termNumber)) return E.badRequest(res, 'termNumber required');
    const ctx = tenantContext(req);

    const [student, subject, existing] = await Promise.all([
      tenantModel('students', ctx).findOne({ schoolId, id: studentId }).lean(),
      tenantModel('subjects', ctx).findOne({ schoolId, id: subjectId }).lean(),
      tenantModel('student_subjects', ctx).findOne({ schoolId, studentId, subjectId }).lean(),
    ]);
    if (!student) return E.notFound(res, 'Student not found');
    if (!subject) return E.notFound(res, 'Subject not found');
    if (existing) return E.conflict(res, 'This student is now enrolled in the subject. Refresh the page.');

    const label = `${[student.firstName, student.lastName].filter(Boolean).join(' ')} · ${subject.name}`;
    if (action === 'enrol') {
      if (subject.isActive === false) return E.badRequest(res, 'This subject is no longer active, so nobody can be enrolled in it.');
      const refusal = await refuseNotOffered(ctx, schoolId, { classId: student.classId, subjectId, subjectName: subject.name });
      if (refusal) return E.badRequest(res, refusal);
      const r = await enrolStudents(req, ctx, { schoolId, subjectId, students: [student], subjectName: subject.name, how: 'report_check' });
      return ok(res, { message: `${label}: enrolled`, marksRestored: r.restored });
    }
    const marks = (await marksOfEnrolment(ctx, { schoolId, studentId, subjectId, classIds: [classId] })).filter(m => m.doc.termNumber === termNumber);
    if (!marks.length) return E.conflict(res, 'There are no marks left to settle here. Refresh the page.');
    const n = action === 'keep'
      ? await keepMarks(ctx, marks, { userId })
      : await setAside(ctx, marks, { userId, reason: 'not_enrolled' });
    AuditService.log({
      action: action === 'keep' ? 'enrolment.marks_kept' : 'enrolment.marks_set_aside', actor: req.jwtUser, schoolId, req,
      target: { type: 'student', id: studentId, label },
      details: { subjectId, subjectName: subject.name, classId, termNumber, marks: n },
    });
    return ok(res, { message: `${label}: ${n} mark${n !== 1 ? 's' : ''} ${action === 'keep' ? 'kept' : 'set aside'}`, marks: n });
  } catch (err) { console.error('[student-subjects POST /settle]', err); return E.serverError(res); }
});

module.exports = router;
