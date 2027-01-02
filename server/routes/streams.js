/* ============================================================
   Msingi — /api/streams
   Streams are teaching groups within a year-group class.
   Section is inherited (denormalized) from the parent class.
   Plan gate: shares 'classes' gate.
   ============================================================ */
const express  = require('express');
const { z }    = require('zod');
const { patchOf } = require('../utils/zod-patch');
const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { rbac, hasExplicitSubGrant } = require('../middleware/rbac');
const { planGate }       = require('../middleware/plan');
const { scopeMiddleware, invalidateScopeCache } = require('../middleware/scopeMiddleware');
const ScopeEngine         = require('../utils/scopeEngine');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { ok, created, paginate, parsePagination, E } = require('../utils/response');
const { saveEdit, clashReply } = require('../utils/edit-clash');
const { leftoversOrNone } = require('../utils/whole-class-leftovers');
const { fail } = require('../utils/response');
const StreamMove = require('../utils/stream-class-move');
const { expandTeacherIds } = require('../utils/teacher-keys');
const { resolveCurrentPeriod } = require('./academic-config');
const AuditService = require('../services/audit');

const router = express.Router();
const PLAN   = planGate('classes');

/* ── Validation ─────────────────────────────────────────────── */
const StreamSchema = z.object({
  classId:       z.string().min(1),
  name:          z.string().min(1).max(50).trim(),  // "A", "B", "East", "Red", etc.
  formTeacherId: z.string().optional(),
  // Co-homeroom / assistant teacher (2026-10-29, direct request): same
  // homeroom rights as formTeacherId everywhere — see scopeEngine.js's
  // resolveHomeroomStreamIds, comment-scope.js's canWriteClassRemark,
  // report-view-scope.js's canViewFullReport, and report-cards.js's
  // class-teacher resolution, all widened to check this field too.
  assistantFormTeacherId: z.string().optional(),
  room:          z.string().max(50).optional(),
  capacity:      z.number().int().min(1).max(500).optional(),
  status:        z.enum(['active', 'inactive']).default('active'),
});

// classId is immutable after creation
const StreamUpdateSchema = patchOf(StreamSchema.omit({ classId: true })).extend({
  capacity: StreamSchema.shape.capacity.unwrap().nullable().optional(), // null clears it
  // What the changed fields held when the form was opened. Compared, never stored.
  _base: z.record(z.string(), z.unknown()).optional(),
});

function _validate(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) return { error: r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) };
  return { data: r.data };
}

/* ── GET /api/streams ─ List (filter by classId / status) ────── */
// Deliberately UNSCOPED by default, same reasoning as classes.js's GET / —
// most callers (Curriculum, Timetable builder, Classes admin) need every
// stream in a class regardless of the caller's own teaching scope.
//
// `?attendanceScope=true` (requires `classId`) is the narrow, opt-in
// exception — AttendancePage.jsx's stream picker uses it so a scoped
// teacher isn't shown a stream they'd be 403'd for picking (see GET
// /:id/students below, which already enforces this authoritatively).
// Named distinctly from classes.js's own `assignedOnly` (a genuinely
// different, broader exception used by Exams/Growth Profile): several
// roles that are 'school'-level for their OWN module (exams_officer,
// admissions_officer, finance, hr, timetabler, discipline_committee)
// have no legitimate reason to see every stream's daily register just
// because of that — Attendance tracks real teaching/homeroom duty, not
// a specialist administrative remit. Uses resolveAttendanceScope's own
// narrower floor (see scopeEngine.js), not the generic scopeMiddleware
// scope this route would otherwise treat those roles as unrestricted
// under. A caller with whole-class access to this classId sees every
// stream, same as the default; a stream-scoped teacher (teaching-
// assignments.js's per-stream grant) sees only the streams they're
// actually assigned to within this one class — folded together with
// any stream they're the form/homeroom teacher of (streams.js's own
// formTeacherId), so a homeroom teacher with no subject assignment
// there at all can still find their own class to take attendance for.
// `?lessonsScope=true` is the identical exception for LessonsPage.jsx's
// own stream picker (Lesson Plans) — same roles, same reasoning, sourced
// from resolveLessonsScope instead (no homeroom fold — see that
// function's own comment for why a lesson plan's scope shouldn't inherit
// homeroom duty the way Attendance's does).
router.get(
  '/', authMiddleware, PLAN, rbac('classes', 'read'),
  (req, res, next) => (req.query.attendanceScope === 'true' || req.query.lessonsScope === 'true' || req.query.assessmentScope === 'true' ? scopeMiddleware(req, res, next) : next()),
  async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };
    if (req.query.classId) filter.classId = req.query.classId;
    if (req.query.status)  filter.status  = req.query.status;

    if (req.query.attendanceScope === 'true' && req.query.classId) {
      const originalScope = req.scope;
      req.scope = await ScopeEngine.resolveAttendanceScope(req);
      const inWholeClassScope = ScopeEngine.isClassInScope(req, 'students', req.query.classId);
      if (!inWholeClassScope) {
        const myStreamIds = req.scope?.streamIds ?? [];
        filter.id = { $in: myStreamIds };
      }
      req.scope = originalScope;
    } else if (req.query.assessmentScope === 'true' && req.query.classId) {
      // Markbook's stream picker: only the streams this teacher is assigned to teach.
      const originalScope = req.scope;
      req.scope = await ScopeEngine.resolveAssessmentScope(req);
      const inWholeClassScope = ScopeEngine.isClassInScope(req, 'assessment', req.query.classId);
      if (!inWholeClassScope) {
        filter.id = { $in: req.scope?.streamIds ?? [] };
      }
      req.scope = originalScope;
    } else if (req.query.lessonsScope === 'true' && req.query.classId) {
      const originalScope = req.scope;
      req.scope = await ScopeEngine.resolveLessonsScope(req);
      const inWholeClassScope = ScopeEngine.isClassInScope(req, 'lessons', req.query.classId);
      if (!inWholeClassScope) {
        const myStreamIds = req.scope?.streamIds ?? [];
        filter.id = { $in: myStreamIds };
      }
      req.scope = originalScope;
    }

    const Streams = tenantModel('streams', tenantContext(req));
    const [docs, total] = await Promise.all([
      Streams.find(filter).sort({ name: 1 }).skip(skip).limit(limit).select('-__v').lean(),
      Streams.countDocuments(filter),
    ]);

    // Enrich with teacher names (both form teacher and assistant)
    const teacherIds = [...new Set(docs.flatMap(d => [d.formTeacherId, d.assistantFormTeacherId]).filter(Boolean))];
    let teacherMap = {};
    if (teacherIds.length) {
      const Teachers = tenantModel('teachers', tenantContext(req));
      const ts = await Teachers.find({ id: { $in: teacherIds }, schoolId })
        .select('id firstName lastName title').lean();
      for (const t of ts) {
        teacherMap[t.id] = `${t.title ? t.title + ' ' : ''}${t.firstName} ${t.lastName}`.trim();
      }
    }

    // Student counts per stream — active only, matching this exact
    // meaning both this field's own name/comment always claimed AND
    // what DELETE /streams/:id itself actually enforces below. Reported
    // directly: a stream with zero ACTIVE students (safely deletable,
    // confirmed server-side) still had its Delete button silently
    // disabled client-side (ClassDetail.jsx gates on this studentCount),
    // with no error or explanation, because a real student status this
    // app uses ('inactive', 'transferred' — confirmed live) was never
    // excluded by the old $nin:['withdrawn','graduated'] filter here,
    // while the delete route's own guard was always the narrower,
    // correct `status: 'active'`. Same inflated-count bug also leaked
    // into every stream's capacity-fill display (ClassDetail.jsx reads
    // this same field for that bar) — not just the delete gate.
    const streamIds = docs.map(d => d.id || d._id?.toString()).filter(Boolean);
    const Students  = tenantModel('students', tenantContext(req));
    const counts = await Students.aggregate([
      { $match: { schoolId, streamId: { $in: streamIds }, status: 'active' } },
      { $group: { _id: '$streamId', count: { $sum: 1 } } },
    ]);
    const countMap = {};
    for (const c of counts) countMap[c._id] = c.count;

    const enriched = docs.map(d => {
      const sid = d.id || d._id?.toString();
      return {
        ...d,
        id:           sid,
        teacherName:          teacherMap[d.formTeacherId] ?? null,
        assistantTeacherName: teacherMap[d.assistantFormTeacherId] ?? null,
        studentCount:         countMap[sid] ?? 0,
      };
    });

    return ok(res, enriched, paginate(page, limit, total));
  } catch (err) {
    console.error('[streams GET]', err);
    return E.serverError(res);
  }
});

/* ── Move a stream to its own class (v5.307.0) ─────────────────
   Admins, or a person ticked for "Move a Stream to Its Own Class"
   (classes__move_stream). Strict: holding Edit Class is not enough, since
   this moves a whole stream's registers and marks at once. */
const MOVE_FLOOR = new Set(['admin', 'superadmin']);
async function _canMoveStream(req) {
  return MOVE_FLOOR.has(req.jwtUser?.role) || hasExplicitSubGrant(req, 'classes', 'move_stream', 'update');
}
const MOVE_DENIED = 'Needs Admin, or Edit on Classes & Streams → Move a Stream to Its Own Class.';

const MoveSchema = z.object({
  targetClassId: z.string().min(1).max(100).optional(),
  newClassName:  z.string().trim().min(1).max(100).optional(),
  choices: z.object({
    assignments: z.record(z.string(), z.enum(['move', 'copy', 'leave'])).optional(),
    formTeacher: z.enum(['stream', 'class']).optional(),
    assistant:   z.enum(['stream', 'class']).optional(),
  }).optional(),
  token: z.string().max(100).optional(),
});
const _moveParams = (req, data) => ({
  streamId: req.params.id, targetClassId: data.targetClassId, newClassName: data.targetClassId ? undefined : data.newClassName,
  choices: data.choices || {}, currentPeriod: resolveCurrentPeriod,
});
const _refused = (res, r) => fail(res, 'MOVE_REFUSED', r.message, r.status);
async function _actor(req) {
  const u = await tenantModel('users', tenantContext(req)).findOne({ id: req.jwtUser.userId }).select('name').lean().catch(() => null);
  return { userId: req.jwtUser.userId, userName: u?.name || '' };
}
/* Teachers see the new class at once, not when their cached classes expire. */
async function _refreshTeachers(req, teacherIds) {
  const { schoolId } = req.jwtUser;
  for (const id of await expandTeacherIds(tenantContext(req), schoolId, teacherIds)) invalidateScopeCache(id, schoolId);
}

/* GET /api/streams/moves?classId= — moves from or to a class, newest first */
router.get('/moves', authMiddleware, PLAN, rbac('classes', 'read'), async (req, res) => {
  try {
    if (!(await _canMoveStream(req))) return E.forbidden(res, MOVE_DENIED);
    const classId = typeof req.query.classId === 'string' ? req.query.classId : null;
    const rows = await tenantModel('stream_moves', tenantContext(req))
      .find({ status: { $in: ['done', 'undone'] }, ...(classId ? { $or: [{ fromClassForms: classId }, { toClassForms: classId }] } : {}) })
      .sort({ startedAt: -1 }).limit(20)
      .select('id status streamName fromClassId fromClassName toClassId toClassName studentCount doneAt startedByName undoneAt undoneByName').lean();
    return ok(res, rows);
  } catch (err) { console.error('[streams GET /moves]', err); return E.serverError(res); }
});

/* POST /api/streams/:id/move-to-class/preview — reads only */
router.post('/:id/move-to-class/preview', authMiddleware, PLAN, rbac('classes', 'update', 'move_stream'), async (req, res) => {
  try {
    if (!(await _canMoveStream(req))) return E.forbidden(res, MOVE_DENIED);
    const { data, error } = _validate(MoveSchema, req.body);
    if (error) return E.validation(res, error);
    const r = await StreamMove.previewMove(tenantContext(req), _moveParams(req, data));
    return r.plan ? ok(res, StreamMove.publicPlan(r.plan)) : _refused(res, r);
  } catch (err) { console.error('[streams POST /move-to-class/preview]', err); return E.serverError(res); }
});

/* POST /api/streams/:id/move-to-class — { …as previewed, token } */
router.post('/:id/move-to-class', authMiddleware, PLAN, rbac('classes', 'update', 'move_stream'), async (req, res) => {
  try {
    if (!(await _canMoveStream(req))) return E.forbidden(res, MOVE_DENIED);
    const { data, error } = _validate(MoveSchema, req.body);
    if (error) return E.validation(res, error);
    if (!data.token) return E.badRequest(res, 'Check the preview first.');
    const { schoolId } = req.jwtUser;
    const r = await StreamMove.runMove(tenantContext(req), _moveParams(req, data), { token: data.token, ...(await _actor(req)) });
    if (!r.move) return _refused(res, r);
    const { move, plan } = r;
    await _refreshTeachers(req, plan.teacherIds);
    await AuditService.log({
      action: 'stream.moved_to_class', actor: req.jwtUser, schoolId, severity: 'critical', req,
      target: { type: 'stream', id: move.streamId, label: `${move.fromClassName} ${move.streamName}` },
      details: { moveId: move.id, fromClassId: move.fromClassId, toClassId: move.toClassId, toClassName: move.toClassName, students: move.studentCount, changes: move.changes },
    });
    return ok(res, { moveId: move.id, classId: move.toClassId, className: move.toClassName, streamName: move.streamName, students: move.studentCount, sections: move.sections, after: plan.after, from: { id: plan.from.id, name: plan.from.name } });
  } catch (err) { console.error('[streams POST /move-to-class]', err); return E.serverError(res); }
});

/* POST /api/streams/moves/:moveId/undo — only while nothing new depends on the move */
router.post('/moves/:moveId/undo', authMiddleware, PLAN, rbac('classes', 'update', 'move_stream'), async (req, res) => {
  try {
    if (!(await _canMoveStream(req))) return E.forbidden(res, MOVE_DENIED);
    const { schoolId } = req.jwtUser, ctx = tenantContext(req);
    const r = await StreamMove.undoMove(ctx, req.params.moveId, await _actor(req));
    if (!r.move) return _refused(res, r);
    const tas = await tenantModel('teaching_assignments', ctx).find({ classId: { $in: r.move.fromClassForms } }).select('teacherId').lean();
    const stream = await tenantModel('streams', ctx).findOne({ id: r.move.streamId }).select('formTeacherId assistantFormTeacherId').lean();
    await _refreshTeachers(req, [...tas.map(a => a.teacherId), stream?.formTeacherId, stream?.assistantFormTeacherId]);
    await AuditService.log({
      action: 'stream.move_undone', actor: req.jwtUser, schoolId, severity: 'critical', req,
      target: { type: 'stream', id: r.move.streamId, label: `${r.move.fromClassName} ${r.move.streamName}` },
      details: { moveId: r.move.id, fromClassId: r.move.fromClassId, toClassId: r.move.toClassId },
    });
    return ok(res, { moveId: r.move.id, classId: r.move.fromClassId, className: r.move.fromClassName });
  } catch (err) { console.error('[streams POST /moves/:moveId/undo]', err); return E.serverError(res); }
});

/* ── GET /api/streams/:id ────────────────────────────────────── */
router.get('/:id', authMiddleware, PLAN, rbac('classes', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const Streams  = tenantModel('streams', tenantContext(req));
    const paramId  = req.params.id;
    let doc = await Streams.findOne({ id: paramId, schoolId }).select('-__v').lean();
    if (!doc && /^[a-f\d]{24}$/i.test(paramId)) {
      try { doc = await Streams.findOne({ _id: new mongoose.Types.ObjectId(paramId), schoolId }).select('-__v').lean(); } catch { /* ignore */ }
    }
    if (!doc) return E.notFound(res, 'Stream not found');
    if (!doc.id) doc = { ...doc, id: doc._id?.toString() };
    return ok(res, doc);
  } catch (err) {
    console.error('[streams GET/:id]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/streams/:id/students ─ Students in this stream ─── */
router.get('/:id/students', authMiddleware, PLAN, rbac('students', 'read'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    const Streams  = tenantModel('streams', tenantContext(req));
    const paramId  = req.params.id;
    let stream = await Streams.findOne({ id: paramId, schoolId }).lean();
    if (!stream && /^[a-f\d]{24}$/i.test(paramId)) {
      try { stream = await Streams.findOne({ _id: new mongoose.Types.ObjectId(paramId), schoolId }).lean(); } catch { /* ignore */ }
    }
    if (!stream) return E.notFound(res, 'Stream not found');

    // Security Baseline Register, AUTHZ-28 — identical gap to classes.js's
    // GET /:id/students (AUTHZ-27): no scope check at all. A stream belongs
    // to one parent class (stream.classId), so scope is checked against
    // that, the same field a teacher's assignment scope is actually keyed on.
    //
    // Stream-scoping follow-up: a teacher assigned a compulsory subject in
    // exactly THIS stream (not the whole class) never appears in
    // scope.classIds — that's deliberate, see teaching-assignments.js — so
    // the whole-class check alone would wrongly deny them their own
    // stream's roster. Their own streamId list is checked directly here
    // too, since this route is already stream-specific — folded together
    // with any stream they're the form/homeroom teacher of (this route's
    // own doc comment on formTeacherId elsewhere in this file), since
    // seeing your own homeroom's roster is squarely pastoral access,
    // independent of whether you teach a subject there at all.
    const streamIdForms = [...new Set([stream.id, String(stream._id), req.params.id].filter(Boolean))];
    const inWholeClassScope = ScopeEngine.isClassInScope(req, 'students', stream.classId);
    let inOwnStreamScope = (req.scope?.streamIds ?? []).some(sid => streamIdForms.includes(sid));
    if (!inWholeClassScope && !inOwnStreamScope) {
      const homeroomStreamIds = await ScopeEngine.resolveHomeroomStreamIds(req);
      inOwnStreamScope = homeroomStreamIds.some(sid => streamIdForms.includes(sid));
    }
    if (!inWholeClassScope && !inOwnStreamScope) {
      return E.forbidden(res, 'This class is not in your assigned scope.');
    }

    const Students = tenantModel('students', tenantContext(req));
    const filter   = { schoolId, streamId: { $in: streamIdForms } };
    // Same fix as classes.js's identical GET /:id/students, for the same
    // reason: a deactivated student must not appear in a stream's roster
    // either, and this had no default — everyone regardless of status came
    // back unless the caller remembered `?status=active`. `?status=all`
    // still available on request.
    if (req.query.status === 'all') {
      // no status filter
    } else if (req.query.status) {
      filter.status = req.query.status;
    } else {
      filter.status = 'active';
    }

    const [docs, total] = await Promise.all([
      Students.find(filter).sort({ lastName: 1, firstName: 1 }).skip(skip).limit(limit).select('-__v').lean(),
      Students.countDocuments(filter),
    ]);

    return ok(res, docs, paginate(page, limit, total));
  } catch (err) {
    console.error('[streams/:id/students GET]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/streams ───────────────────────────────────────── */
router.post('/', authMiddleware, PLAN, rbac('classes', 'create', 'section'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(StreamSchema, req.body);
    if (error) return E.validation(res, error);

    // Verify parent class belongs to this school (UUID id field, then _id fallback)
    const Classes = tenantModel('classes', tenantContext(req));
    let cls = await Classes.findOne({ id: data.classId, schoolId }).lean();
    if (!cls && /^[a-f\d]{24}$/i.test(data.classId)) {
      try { cls = await Classes.findOne({ _id: new mongoose.Types.ObjectId(data.classId), schoolId }).lean(); } catch { /* ignore */ }
    }
    if (!cls) return E.notFound(res, 'Parent class not found');

    // Canonical classId: prefer the stored UUID id field; fall back to _id string
    const resolvedClassId = cls.id || cls._id?.toString();

    // Prevent duplicate stream name within the same class
    const Streams = tenantModel('streams', tenantContext(req));
    const dup = await Streams.findOne({ classId: resolvedClassId, schoolId, name: data.name }).lean();
    if (dup) return E.conflict(res, `Stream '${data.name}' already exists in this class`);

    const doc = await Streams.create({
      ...data,
      classId:    resolvedClassId,
      id:         uuidv4(),
      schoolId,
      sectionKey: cls.sectionKey ?? null,  // inherited from parent class
      className:  cls.name,                // denormalized for fast lookups
      createdBy:  userId,
      updatedBy:  userId,
    });

    // Teachers assigned to the whole class for a compulsory subject now need a stream (v5.282.0).
    const needsStream = await leftoversOrNone(tenantContext(req), schoolId, { classIds: [resolvedClassId] });
    return created(res, { ...(doc.toObject ? doc.toObject() : doc), needsStream });
  } catch (err) {
    console.error('[streams POST]', err);
    return E.serverError(res);
  }
});

/* ── PUT /api/streams/:id ────────────────────────────────────── */
router.put('/:id', authMiddleware, PLAN, rbac('classes', 'update', 'section'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(StreamUpdateSchema, req.body);
    if (error) return E.validation(res, error);

    delete data.schoolId; delete data.id;

    const paramId = req.params.id;
    const isOid   = /^[a-f\d]{24}$/i.test(paramId);
    const putFilter = isOid
      ? { $or: [{ id: paramId }, { _id: new mongoose.Types.ObjectId(paramId) }], schoolId }
      : { id: paramId, schoolId };

    const Model    = tenantModel('streams', tenantContext(req));
    const existing = await Model.findOne(putFilter).lean();
    if (!existing) return E.notFound(res, 'Stream not found');
    const { doc, clashes } = await saveEdit(Model, existing, data, userId);
    if (clashes) return clashReply(res, clashes, 'stream');

    if (!doc) return E.notFound(res, 'Stream not found');
    return ok(res, doc);
  } catch (err) {
    console.error('[streams PUT/:id]', err);
    return E.serverError(res);
  }
});

/* ── DELETE /api/streams/:id ─ Soft-delete ───────────────────── */
router.delete('/:id', authMiddleware, PLAN, rbac('classes', 'delete', 'section'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    // Block if stream has active students
    const Students    = tenantModel('students', tenantContext(req));
    const activeCount = await Students.countDocuments({ streamId: req.params.id, schoolId, status: 'active' });
    if (activeCount > 0) {
      return E.conflict(res, `Cannot delete stream with ${activeCount} active student${activeCount !== 1 ? 's' : ''}. Reassign students first.`);
    }

    const Streams  = tenantModel('streams', tenantContext(req));
    const paramId  = req.params.id;
    const isOid    = /^[a-f\d]{24}$/i.test(paramId);
    const delFilter = isOid
      ? { $or: [{ id: paramId }, { _id: new mongoose.Types.ObjectId(paramId) }], schoolId }
      : { id: paramId, schoolId };

    const doc = await Streams.findOneAndUpdate(
      delFilter,
      { status: 'inactive', deletedAt: new Date().toISOString(), deletedBy: userId },
      { new: true }
    ).lean();

    if (!doc) return E.notFound(res, 'Stream not found');
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) {
    console.error('[streams DELETE/:id]', err);
    return E.serverError(res);
  }
});

module.exports = router;
