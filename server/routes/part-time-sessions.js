/* ============================================================
   Msingi — /api/part-time-sessions  (v5.338.0)

   Part-timers' own sessions (utils/part-time-sessions.js): one teacher,
   one subject, one or more part-time learners, at any time on any day —
   evenings and weekends included, not tied to the bell schedule.
   Only for schools with Regular and part-time learners switched on.

     GET    /                     every session (scheduling admins)
     GET    /my?date=YYYY-MM-DD   the signed-in teacher's own sessions (that day's, if a date is given)
     GET    /student/:studentId   one learner's sessions (anyone who can view students)
     POST   /                     add  (scheduling admins)
     PUT    /:id                  edit (scheduling admins)
     DELETE /:id                  remove (soft: isActive false, so later attendance and billing keep their history)

   Who manages: TIMETABLE_FLOOR_ROLES, or the strict "Manage Whole-School
   Timetable" grant — the same people who manage the timetable.
   ============================================================ */
'use strict';

const express = require('express');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { rbac, hasExplicitSubGrant } = require('../middleware/rbac');
const { planGate } = require('../middleware/plan');
const { moduleGate } = require('../middleware/module-gate');
const { _model } = require('../utils/model');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { ok, created, fail, E } = require('../utils/response');
const ScopeEngine = require('../utils/scopeEngine');
const { learnerTypesEnabled } = require('../utils/learner-type');
const { HAS_LEFT } = require('../utils/student-status');
const { resolveAcademicPeriod } = require('../utils/academic-period');
const { teacherLessonClause } = require('../utils/lesson-audience');
const PTS = require('../utils/part-time-sessions');

const router = express.Router();
const MODGATE = moduleGate('timetable');
const ISO = /^\d{4}-\d{2}-\d{2}$/;

const Sessions = req => tenantModel('part_time_sessions', tenantContext(req));

/* Off unless the school switched on Regular and part-time learners. */
function partTimeOn() {
  return async (req, res, next) => {
    const school = await _model('schools').findOne({ id: req.jwtUser.schoolId }).select('admissionConfig').lean();
    if (!learnerTypesEnabled(school?.admissionConfig)) {
      return E.forbidden(res, 'Part-time sessions are for schools with Regular and part-time learners switched on (Settings → School).');
    }
    return next();
  };
}

function manageAccess(action) {
  return async (req, res, next) => {
    if (ScopeEngine.TIMETABLE_FLOOR_ROLES.has(req.jwtUser?.role)) return next();
    if (await hasExplicitSubGrant(req, 'timetable', 'manage', action)) return next();
    return E.forbidden(res, 'Only the people who manage the timetable can manage part-time sessions.');
  };
}

const teacherForms = t => [t.id, t.userId, t._id && String(t._id)].filter(Boolean).map(String);

async function findTeacher(ctx, schoolId, value) {
  const or = [{ id: value }, { userId: value }];
  if (/^[a-f\d]{24}$/i.test(value || '')) or.push({ _id: value });
  return tenantModel('teachers', ctx).findOne({ schoolId, $or: or }).lean();
}

const nameOf = s => [s.firstName, s.lastName].filter(Boolean).join(' ');

/* Learner names for display (only those in this school). */
async function withNames(ctx, schoolId, sessions) {
  const ids = [...new Set(sessions.flatMap(s => s.studentIds || []))];
  const students = ids.length
    ? await tenantModel('students', ctx).find({ schoolId, id: { $in: ids } }).select('id firstName lastName').lean()
    : [];
  const byId = Object.fromEntries(students.map(s => [s.id, nameOf(s)]));
  return sessions.map(({ _id, ...s }) => ({ ...s, learners: (s.studentIds || []).map(id => ({ id, name: byId[id] || 'Unknown learner' })) }));
}

/* Validate, resolve names, check clashes. Returns { doc, warnings } or sends an error and returns null. */
async function prepare(req, res, body, existingId = null) {
  const { schoolId } = req.jwtUser;
  const ctx = tenantContext(req);
  const parsed = PTS.SessionSchema.safeParse(body || {});
  if (!parsed.success) { E.validation(res, parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message }))); return null; }
  const s = { ...parsed.data, studentIds: [...new Set(parsed.data.studentIds)] };
  const problem = PTS.sessionProblem(s);
  if (problem) { E.badRequest(res, problem); return null; }

  const [subject, teacher, students, room] = await Promise.all([
    tenantModel('subjects', ctx).findOne({ schoolId, id: s.subjectId }).select('id name').lean(),
    findTeacher(ctx, schoolId, s.teacherId),
    tenantModel('students', ctx).find({ schoolId, id: { $in: s.studentIds } }).select('id firstName lastName learnerType status partTimeSchedule').lean(),
    s.roomId ? tenantModel('rooms', ctx).findOne({ schoolId, id: s.roomId, isActive: { $ne: false } }).select('id name').lean() : null,
  ]);
  if (!subject) { E.badRequest(res, 'Choose a subject from this school.'); return null; }
  if (!teacher) { E.badRequest(res, 'Choose a teacher from this school.'); return null; }
  if (s.roomId && !room) { E.badRequest(res, 'Room not found.'); return null; }
  const found = new Map(students.map(st => [st.id, st]));
  const missing = s.studentIds.filter(id => !found.has(id));
  if (missing.length) { E.badRequest(res, 'One or more learners were not found in this school.'); return null; }
  const notPartTime = students.filter(st => st.learnerType !== 'part_time' || HAS_LEFT.includes(st.status));
  if (notPartTime.length) {
    E.badRequest(res, `Only current part-time learners can be in a session: ${notPartTime.map(nameOf).join(', ')}.`);
    return null;
  }

  const forms = new Set(teacherForms(teacher));
  const period = await resolveAcademicPeriod(schoolId, ctx, {});
  const yearId = period.error ? null : (period.academicYearId ?? null);
  const [others, lessons] = await Promise.all([
    Sessions(req).find({ schoolId, isActive: { $ne: false }, day: s.day }).lean(),
    tenantModel('timetable', ctx).find({
      schoolId, isActive: true, academicYearId: yearId, day: s.day,
      $or: [teacherLessonClause([...forms]), ...(s.roomId ? [{ roomId: s.roomId }] : [])].flatMap(c => c.$or || [c]),
    }).select('day startTime endTime teacherId coTeacherIds roomId room subject className').lean(),
  ]);
  const doc = {
    ...s, id: existingId,
    subjectName: subject.name,
    teacherId: teacher.id || String(teacher._id),
    teacherName: [teacher.title, teacher.firstName, teacher.lastName].filter(Boolean).join(' '),
    roomId: room ? room.id : null, room: room ? room.name : null,
    notes: s.notes || null,
  };
  const names = Object.fromEntries(students.map(st => [st.id, nameOf(st)]));
  const othersWithForms = others.filter(o => o.id !== existingId);
  const clash = PTS.clashes(doc, { sessions: othersWithForms, lessons, teacherForms: forms, roomName: room?.name, names });
  if (clash.length) { fail(res, 'SESSION_CLASH', clash[0], 409, { details: clash }); return null; }
  return { doc, warnings: PTS.outsideHours(doc, students) };
}

/* ── GET / ─────────────────────────────────────────────────── */
router.get('/', authMiddleware, planGate('timetable'), MODGATE, partTimeOn(), manageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const filter = { schoolId, isActive: { $ne: false } };
    if (typeof req.query.studentId === 'string' && req.query.studentId) filter.studentIds = req.query.studentId;
    let list = await Sessions(req).find(filter).sort({ day: 1, startTime: 1 }).limit(2000).lean();
    if (typeof req.query.teacherId === 'string' && req.query.teacherId) {
      const t = await findTeacher(tenantContext(req), schoolId, req.query.teacherId);
      const forms = new Set(t ? teacherForms(t) : [req.query.teacherId]);
      list = list.filter(s => forms.has(String(s.teacherId)));
    }
    return ok(res, await withNames(tenantContext(req), schoolId, list));
  } catch (err) { console.error('[part-time-sessions GET /]', err); return E.serverError(res); }
});

/* ── GET /my — the signed-in teacher's own sessions ─────────── */
router.get('/my', authMiddleware, planGate('timetable'), MODGATE, partTimeOn(), async (req, res) => { // rbac: self-scoped — only sessions this login teaches
  try {
    const { schoolId, userId, email } = req.jwtUser;
    const Teachers = tenantModel('teachers', tenantContext(req));
    const teacher = await Teachers.findOne({ schoolId, userId }).lean()
      || (email ? await Teachers.findOne({ schoolId, email: String(email).toLowerCase() }).lean() : null);
    if (!teacher) return ok(res, []);
    const forms = new Set(teacherForms(teacher));
    let list = (await Sessions(req).find({ schoolId, isActive: { $ne: false } }).sort({ day: 1, startTime: 1 }).limit(2000).lean())
      .filter(s => forms.has(String(s.teacherId)));
    const date = typeof req.query.date === 'string' && ISO.test(req.query.date) ? req.query.date : null;
    if (date) list = PTS.onDate(list, date);
    return ok(res, await withNames(tenantContext(req), schoolId, list));
  } catch (err) { console.error('[part-time-sessions GET /my]', err); return E.serverError(res); }
});

/* ── GET /student/:studentId ───────────────────────────────── */
router.get('/student/:studentId', authMiddleware, planGate('timetable'), MODGATE, partTimeOn(), rbac('students', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const list = await Sessions(req).find({ schoolId, isActive: { $ne: false }, studentIds: req.params.studentId })
      .sort({ day: 1, startTime: 1 }).limit(500).lean();
    return ok(res, await withNames(tenantContext(req), schoolId, list));
  } catch (err) { console.error('[part-time-sessions GET /student/:studentId]', err); return E.serverError(res); }
});

/* ── POST / ────────────────────────────────────────────────── */
router.post('/', authMiddleware, planGate('timetable'), MODGATE, partTimeOn(), manageAccess('create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const id = uuidv4();
    const p = await prepare(req, res, req.body, id);
    if (!p) return;
    const now = new Date().toISOString();
    const doc = { ...p.doc, id, schoolId, isActive: true, createdBy: userId, createdAt: now, updatedBy: userId, updatedAt: now };
    await Sessions(req).create(doc);
    const [out] = await withNames(tenantContext(req), schoolId, [doc]);
    return created(res, { session: out, warnings: p.warnings });
  } catch (err) { console.error('[part-time-sessions POST /]', err); return E.serverError(res); }
});

/* ── PUT /:id ──────────────────────────────────────────────── */
router.put('/:id', authMiddleware, planGate('timetable'), MODGATE, partTimeOn(), manageAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const existing = await Sessions(req).findOne({ schoolId, id: req.params.id, isActive: { $ne: false } }).lean();
    if (!existing) return E.notFound(res, 'Session not found');
    const p = await prepare(req, res, req.body, existing.id);
    if (!p) return;
    const { id, ...fields } = p.doc;
    const set = { ...fields, updatedBy: userId, updatedAt: new Date().toISOString() };
    await Sessions(req).updateOne({ schoolId, id: existing.id }, { $set: set });
    const [out] = await withNames(tenantContext(req), schoolId, [{ ...existing, ...set }]);
    return ok(res, { session: out, warnings: p.warnings });
  } catch (err) { console.error('[part-time-sessions PUT /:id]', err); return E.serverError(res); }
});

/* ── DELETE /:id (soft) ────────────────────────────────────── */
router.delete('/:id', authMiddleware, planGate('timetable'), MODGATE, partTimeOn(), manageAccess('delete'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const r = await Sessions(req).updateOne(
      { schoolId, id: req.params.id, isActive: { $ne: false } },
      { $set: { isActive: false, removedBy: userId, removedAt: new Date().toISOString() } },
    );
    if (!(r.matchedCount ?? r.n)) return E.notFound(res, 'Session not found');
    return ok(res, { id: req.params.id, removed: true });
  } catch (err) { console.error('[part-time-sessions DELETE /:id]', err); return E.serverError(res); }
});

module.exports = router;
