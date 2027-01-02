/* ============================================================
   Msingi — /api/timetable  (Institutional Scheduling Engine)

   Architecture:
     - Each slot: class + day + period + subject + teacher + room
     - startTime/endTime denormalised onto every slot at create time,
       resolved from the class's section bell schedule. This enables
       cross-section conflict detection (a teacher can't teach Primary
       P3 07:30–08:30 AND Secondary P2 07:45–09:00 simultaneously).
     - Global conflict prevention: teacher double-booking, room double-booking
     - Multi-view: class schedule, teacher schedule, institution overview
     - Teacher workload tracking
     - Plan: standard | RBAC: timetable:{read,create,update,delete}

   Routes (order matters — specific before /:id wildcard):
     GET    /                        Filtered list
     GET    /workload                Teacher workload summary
     GET    /conflicts               Institution-wide conflict scan
     GET    /overview                All-class master grid data
     GET    /class/:classId          Full class timetable (array)
     GET    /student/:studentId      One student's own weekly schedule
     GET    /teacher/:teacherId      Teacher weekly schedule (array)
     GET    /settings                Working days (PUT to change)
     GET    /student-days            Each student's lessons and free lessons a day, on the draft
     GET    /placement               Lessons to place: needed per week vs on the draft
     GET    /availability            Teacher unavailable times (PUT /availability/:teacherId)
     GET    /:id                     Single slot
     POST   /                        Create slot (with conflict checks); withClasses = one lesson for several classes
     POST   /bulk                    Bulk create / replace (clash-checked, all or nothing)
     PUT    /:id                     Update slot (with conflict checks; a shared lesson changes in every class)
     DELETE /:id                     Delete slot (?scope=all: a shared lesson, from every class)
   ============================================================ */
const express = require('express');
const { z }   = require('zod');
const { patchOf } = require('../utils/zod-patch');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { moduleGate }     = require('../middleware/module-gate');
const { rbac, hasPermission, hasExplicitSubGrant } = require('../middleware/rbac');
const { planGate }       = require('../middleware/plan');
const { _model }         = require('../utils/model');
const { getPublishState, markTimetableChanged, publishedReader, timetableReaderFor } = require('../utils/timetable-publish');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { notifyTimetableChange } = require('../utils/change-alerts');
const { ok, created, fail, paginate, parsePagination, E } = require('../utils/response');
const { resolveBellSchedule } = require('./bell-schedule');
const { sanitisePdfStr }      = require('../utils/sanitisePdf');
const { resolveAcademicPeriod } = require('../utils/academic-period');
const { isYearArchived } = require('../utils/archival');
const ScopeEngine = require('../utils/scopeEngine');
const { timesOverlap, checkConflicts, batchConflicts } = require('../utils/timetable-conflicts');
const { loadElectiveInfo, mergeElectiveForms, canShareSlot } = require('../utils/elective-groups');
const { optionPairs } = require('../utils/option-pairs');
const { draftReport, draftWarning, withoutNames, withPrivateStudy } = require('../utils/student-free-lessons');
const { studentStreamOr, teacherLessonClause, lessonTeacherIds, audiencesOverlap, lessonStreams, filterElectivesForStudent } = require('../utils/lesson-audience');
const { loadTeacherKeyOf } = require('../utils/teacher-keys');
const shared = require('../utils/shared-lessons');
const { getTimetableSettings, setWorkingDays, setRules, notWorkingDayMsg, ALL_DAYS } = require('../utils/timetable-settings');
const teacherAvailability = require('../utils/teacher-availability');
const { computePlacement } = require('../utils/timetable-placement');
const ttVersions = require('../utils/timetable-versions');
const { computeAllocation } = require('../utils/allocation');
const { loadTeachingCheck } = require('../utils/teaching-staff');
const { loadCurriculum } = require('../utils/curriculum-guard');

const router = express.Router();

// Every successful change to the draft marks it as changed, so Publish becomes available.
// Publishing, substitution cover, the days/rules settings and teacher availability are not timetable changes.
router.use((req, res, next) => {
  if (['POST', 'PUT', 'DELETE'].includes(req.method) && !/^\/(publish|unpublish|substitutions|settings|availability)/.test(req.path)) {
    res.on('finish', () => {
      if (res.statusCode < 300 && req.jwtUser?.schoolId) {
        markTimetableChanged(req.jwtUser.schoolId).catch(err => console.error('[timetable] change mark failed:', err.message));
      }
    });
  }
  next();
});
const PLAN   = planGate('timetable');

/* ── Teacher identifier-form resolver ──────────────────────────
   A timetable slot's teacherId may have been stamped with any of
   three forms depending on the teacher's linkage state AT THE TIME
   the slot was written: their own staff `id`, their linked login's
   `userId` (every write path — AddSlotSlideOver, the compulsory-
   subject autofill, CSV import's _buildTeacherMap, TeacherAssignments-
   Tab — prefers this form when present), or a raw Mongo `_id` for
   legacy records. A teacher whose login gets linked (or self-heal-
   backfilled — see GET /my below) AFTER some of their lessons were
   already scheduled ends up with old slots under one form and new
   ones under another. A literal single-value match silently misses
   whichever form isn't current, so every teacherId filter in this
   file matches against every known form instead. */
function _teacherSlotForms(teacher) {
  return [teacher.id, teacher.userId, teacher._id && String(teacher._id)].filter(Boolean);
}
async function _resolveTeacherByAnyId(schoolId, tenantCtx, value) {
  const isOid = /^[a-f\d]{24}$/i.test(value || '');
  const or = [{ id: value }, { userId: value }];
  if (isOid) or.push({ _id: value });
  return tenantModel('teachers', tenantCtx).findOne({ schoolId, $or: or }).lean();
}
const MODGATE = moduleGate('timetable');

/* Raised directly: a plain teacher (only the "View Timetable" row ticked
   in Settings) could see the ENTIRE school's Scheduling Engine — every
   class, every teacher, the whole Institution overview — because every
   route below only ever checked the COARSE `timetable` action array via
   plain rbac(). That array is a union of every sub-key row's own grant
   (see settings.js's _deriveApiPerms), so a single row with ALL THREE
   V/E/D boxes ticked — even one as innocuously-labelled as "View
   Timetable" — silently hands full create/update/delete on the coarse
   array too, and nothing here ever distinguished "has some timetable
   permission" from "should see the whole-school admin console."
   timetableManageAccess replaces rbac('timetable', action) on every
   admin-console route (everything except GET /my and /my-children,
   which are deliberately self-scoped and open to any authenticated user
   regardless of this module's permissions at all): the real scheduling-
   admin floor passes unconditionally; everyone else needs the explicit
   `timetable__manage` sub-grant (hasExplicitSubGrant — no coarse-grant
   fallback, so no amount of coarse-array over-permissioning on any OTHER
   sub-key can reach this). A non-floor, non-granted caller — a teacher,
   section_head, parent, student — never gets past this; they use the
   separate, already-correctly-scoped Portal (GET /my, /my-children)
   instead, exactly as TimetablePage.jsx's own client-side routing
   already intends. */
function timetableManageAccess(action) {
  return async (req, res, next) => {
    const { role } = req.jwtUser || {};
    if (ScopeEngine.TIMETABLE_FLOOR_ROLES.has(role)) return next();
    if (await hasExplicitSubGrant(req, 'timetable', 'manage', action)) return next();
    return E.forbidden(res, 'Only scheduling administrators, or a role explicitly granted "Manage Whole-School Timetable," can access this.');
  };
}

/* Same reasoning as teaching-assignments.js's own _roomQuery (preferredRoomId):
   a room document always has a Mongo _id, so an id-shaped value must also be
   tried against _id, or a room whose real `id` field is missing for any
   unaudited reason would incorrectly 404. */
function _roomQuery(schoolId, roomId) {
  const isOid = /^[a-f\d]{24}$/i.test(roomId);
  return isOid
    ? { schoolId, isActive: { $ne: false }, $or: [{ id: roomId }, { _id: roomId }] }
    : { schoolId, isActive: { $ne: false }, id: roomId };
}

/* Resolves data.roomId (when present in the request) against the real rooms
   registry and denormalises data.room from it — the room name a slot displays
   can then never drift out of sync with a rename, and conflict-checking can
   match on a stable id instead of free-text that a school might spell two
   different ways for the same physical room. Mutates `data` in place; returns
   an error string, or null on success/no-op.
     - key absent (data.roomId === undefined): no room change requested —
       existing free-text `room` (create) or the existing stored value (update,
       since `data.room` would also be absent) is left exactly as-is.
     - key present but falsy (''): explicit unlink — `data.room`, if also sent
       in the same request, is kept as genuine free text for an unregistered
       room; roomId is cleared.
     - key present and truthy: must resolve to a real, active room, or this
       returns 'Room not found' for the caller to surface as a 404. */
/* Taught together (v5.270.0): validate and normalise coTeacherIds / streamIds
   on a lesson being written. streamIds must be ≥ 2 streams of the lesson's
   class (one stream → plain streamId); coTeacherIds are this school's
   users, never the main teacher, with their display names stored in
   coTeacherNames. `current` is the saved lesson on an edit. Returns an
   error message or null. */
async function _applyTogether(schoolId, ctx, data, current = null) {
  const classId = data.classId ?? current?.classId;
  if (data.streamIds !== undefined) {
    const ids = [...new Set((data.streamIds || []).map(String))].sort();
    if (ids.length <= 1) {
      data.streamIds = [];
      if (ids.length === 1) data.streamId = ids[0];
    } else {
      if (data.streamId) return 'Choose one stream, or several streams taught together — not both.';
      const cls = await tenantModel('classes', ctx).findOne({ schoolId, $or: [{ id: classId }, ...(/^[a-f\d]{24}$/i.test(classId) ? [{ _id: classId }] : [])] }).select('id').lean();
      const forms = [classId, cls?.id, cls?._id && String(cls._id)].filter(Boolean).map(String);
      const found = await tenantModel('streams', ctx).find({ schoolId, id: { $in: ids } }).select('id classId').lean();
      if (found.length !== ids.length || found.some(s => !forms.includes(String(s.classId)))) return 'Streams taught together must all be streams of this class.';
      data.streamIds = ids;
      data.streamId = null;
    }
  }
  if (data.coTeacherIds !== undefined) {
    const main = data.teacherId ?? current?.teacherId;
    const ids = [...new Set((data.coTeacherIds || []).map(String))].filter(id => id !== String(main));
    if (ids.length && !main) return 'Choose the main teacher before adding co-teachers.';
    const users = ids.length
      ? await tenantModel('users', ctx).find({ schoolId, $or: [{ id: { $in: ids } }, { _id: { $in: ids.filter(i => /^[a-f\d]{24}$/i.test(i)) } }] }).select('id name').lean()
      : [];
    const nameOf = new Map(users.map(u => [u.id || String(u._id), u.name]));
    if (ids.some(id => !nameOf.has(id))) return 'A co-teacher is not a member of staff at this school.';
    data.coTeacherIds = ids;
    data.coTeacherNames = ids.map(id => nameOf.get(id) || '');
  }
  return null;
}

async function _applyRoomLink(schoolId, tenantCtx, data) {
  if (data.roomId === undefined) return null;
  if (!data.roomId) { data.roomId = null; return null; }
  const room = await tenantModel('rooms', tenantCtx).findOne(_roomQuery(schoolId, data.roomId)).lean();
  if (!room) return 'Room not found';
  data.roomId = room.id || String(room._id);
  data.room   = room.name;
  return null;
}

/* ── Constants ───────────────────────────────────────────────── */
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

/* ── Section inference (mirrors frontend inferSection) ────────── */
function _inferSection(className = '') {
  const n = (className || '').toLowerCase();
  if (/kinder|^kg|^pp\s?[12]|nursery|playgroup/i.test(n)) return 'kg';
  if (/grade\s*[1-6]|std\s*[1-6]|class\s*[1-6]|primary|year\s*[1-6]/i.test(n)) return 'primary';
  if (/form\s*[1-4]|grade\s*[7-9]|year\s*[7-9]|junior\s*sec/i.test(n)) return 'secondary';
  if (/form\s*[5-6]|year\s*1[0-3]|a.?level|sixth/i.test(n)) return 'alevel';
  return 'all';
}

/* ── Validation ─────────────────────────────────────────────── */
const SlotSchema = z.object({
  classId:        z.string().min(1),
  // Set only when this slot is for one specific stream, not the whole
  // class — e.g. 7i's Maths and 7ii's Maths are two separate slots with
  // different teachers, same classId, different streamId. See
  // teaching-assignments.js for the same class↔stream rule this mirrors.
  streamId:       z.string().optional(),
  day:            z.enum(DAYS),
  period:         z.string().min(1).max(20),          // "1", "2", "Break", etc.
  periodNumber:   z.number().int().min(0).optional(),
  subject:        z.string().max(100).optional(),
  subjectId:      z.string().optional(),
  teacherId:      z.string().optional(),
  teacherName:    z.string().max(100).optional(),
  // Optional second teacher shown alongside the primary one (e.g. a
  // teaching assistant or co-teacher for that lesson). Display/scheduling
  // only — deliberately NOT part of conflict detection (_checkConflicts
  // only ever reads teacherId) or workload totals (GET /workload), and
  // grants no attendance/grading access; that stays governed entirely by
  // teaching_assignments, same as before this field existed.
  assistantTeacherId:   z.string().optional(),
  assistantTeacherName: z.string().max(100).optional(),
  // Taught together (v5.270.0). Unlike the assistant above, these ARE
  // scheduling: every co-teacher is in the lesson and is clash-checked like
  // the main teacher; streamIds are streams of this class taught together
  // (use instead of streamId). Names are filled in server-side.
  coTeacherIds:   z.array(z.string().min(1).max(100)).max(5).optional(),
  streamIds:      z.array(z.string().min(1).max(100)).max(10).optional(),
  room:           z.string().max(100).optional(),
  // FK into the rooms registry (server/routes/rooms.js). When set, `room`
  // (the display name) is always overwritten server-side from the live
  // registry — see _applyRoomLink — so the two fields can never disagree.
  // Left unset, `room` remains genuine free text for a school that hasn't
  // registered its physical rooms, or for a one-off/ad-hoc space.
  roomId:         z.string().optional(),
  startTime:      z.string().optional(),               // "HH:MM" — auto-filled from bell schedule
  endTime:        z.string().optional(),               // "HH:MM" — auto-filled from bell schedule
  academicYearId: z.string().optional(),
  termId:         z.string().optional(),
  type:           z.enum(['lesson', 'break', 'lunch', 'assembly', 'registration', 'free']).default('lesson'),
  notes:          z.string().max(500).optional(),
  isActive:       z.boolean().default(true),
  // Pinned by the timetabler (v5.265.0): can't be edited, moved or removed until unlocked, and a
  // bulk "replace this class" keeps it. The future timetable generator will plan around it.
  locked:         z.boolean().optional(),
});

/* One lesson for several classes (v5.321.0, utils/shared-lessons.js): the
   OTHER classes in the lesson, each with its own stream(s) or the whole
   class. On an edit this is the complete list: [] leaves only this class. */
const SlotWithClassesSchema = SlotSchema.extend({
  withClasses: z.array(z.object({
    classId:   z.string().min(1).max(100),
    streamId:  z.string().max(100).nullable().optional(),
    streamIds: z.array(z.string().min(1).max(100)).max(10).optional(),
  }).strict()).max(shared.MAX_CLASSES - 1).optional(),
});

const BulkSlotSchema = z.object({
  slots:        z.array(SlotSchema).min(1).max(500),
  replaceClass: z.string().optional(),
  replaceDay:   z.enum(DAYS).optional(),
});

function _validate(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) return { error: r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) };
  return { data: r.data };
}

/* ── Time helpers ────────────────────────────────────────────── */

// Clash checks live in utils/timetable-conflicts.js, shared with spreadsheet import (v5.265.0).
const _timesOverlap = timesOverlap;

/**
 * Resolve the actual start/end times for a period key in a given section.
 * Returns { startTime, endTime } or null if the period key isn't in the schedule.
 */
// A lesson needs its times: the overlap check, the teacher and room views and attendance all read them.
function _periodNotInScheduleMsg(period) {
  return `Period ${period} is not in this class's bell schedule. Add it to the schedule, or choose another period.`;
}

async function _resolveSlotTimes(schoolId, section, periodKey, classId) {
  try {
    const { periods, id } = await resolveBellSchedule(schoolId, section, classId);
    const entry = periods.find(p => String(p.p) === String(periodKey));
    if (!entry || entry.isBreak) return null;
    return { startTime: entry.start, endTime: entry.end, bellScheduleId: id ?? null };
  } catch {
    return null;
  }
}

/**
 * Given a classId, look up the class name and infer its section.
 */
async function _sectionForClass(schoolId, classId) {
  try {
    const Classes = tenantModel('classes', { schoolId });
    const cls = await Classes.findOne({
      schoolId,
      // _id only for a real ObjectId: asking for { _id: '<uuid>' } throws, and the catch below then
      // answered 'all' for every class, so a section's own bell schedule was skipped (fixed v5.321.0).
      $or: [{ id: classId }, ...(/^[a-f\d]{24}$/i.test(String(classId)) ? [{ _id: classId }] : [])],
    }).lean();
    // The stored sectionKey is authoritative. The name is a guess, used only for classes saved before sectionKey existed.
    return cls ? (cls.sectionKey || _inferSection(cls.name)) : 'all';
  } catch {
    return 'all';
  }
}

/* ── One lesson for several classes (v5.321.0, utils/shared-lessons.js) ── */
// The same on every class's row. Class, stream(s), period key and bell schedule are each class's own.
const SHARED_FIELDS = [
  'day', 'subject', 'subjectId', 'teacherId', 'teacherName', 'assistantTeacherId', 'assistantTeacherName',
  'coTeacherIds', 'coTeacherNames', 'room', 'roomId', 'startTime', 'endTime', 'academicYearId', 'termId',
  'type', 'notes', 'isActive', 'locked',
];
const _pickDefined = (o, fields) => Object.fromEntries(fields.filter(f => o[f] !== undefined).map(f => [f, o[f]]));

/** Any id form of a class → one key, for the ids given. */
async function _classKeyFn(schoolId, ctx, ids) {
  const list = [...new Set(ids.filter(Boolean).map(String))];
  const oids = list.filter(id => /^[a-f\d]{24}$/i.test(id));
  const docs = await tenantModel('classes', ctx).find({ schoolId, $or: [{ id: { $in: list } }, ...(oids.length ? [{ _id: { $in: oids } }] : [])] }).select('id').lean();
  const map = new Map();
  for (const c of docs) for (const f of [c.id, c._id && String(c._id)].filter(Boolean)) map.set(String(f), c.id || String(c._id));
  return id => map.get(String(id)) || String(id);
}

/**
 * Another class's row of the lesson `base` (its shared fields, times included).
 * The class must run a lesson period at exactly the same clock time: a shared
 * lesson is one lesson, so nothing is rounded or moved to fit.
 * Returns { row, name } or { error }.
 */
async function _rowForClass(schoolId, ctx, base, target) {
  const oid = /^[a-f\d]{24}$/i.test(target.classId) ? [{ _id: target.classId }] : [];
  const cls = await tenantModel('classes', ctx).findOne({ schoolId, $or: [{ id: target.classId }, ...oid] }).select('id name sectionKey status').lean();
  if (!cls || cls.status === 'inactive') return { error: 'One of the other classes is not an active class at this school.' };
  const classId = cls.id || String(cls._id);
  const forms = [...new Set([cls.id, cls._id && String(cls._id)].filter(Boolean).map(String))];
  if (base.subjectId) {
    const link = await tenantModel('class_subjects', ctx)
      .findOne({ schoolId, classId: { $in: forms }, subjectId: base.subjectId, isActive: { $ne: false } }).select('subjectId').lean();
    if (!link) return { error: `${base.subject || 'This subject'} is not in ${cls.name}'s curriculum. Add it under Subjects → Curriculum first.` };
  }
  const row = { classId, streamId: target.streamId || undefined, streamIds: target.streamIds || [] };
  const streamErr = await _applyTogether(schoolId, ctx, row);
  if (streamErr) return { error: `${cls.name}: ${streamErr}` };
  row.streamId = row.streamId || null;
  if (row.streamId) {
    const st = await tenantModel('streams', ctx).findOne({ schoolId, id: row.streamId, classId: { $in: forms } }).select('id').lean();
    if (!st) return { error: `That stream is not in ${cls.name}.` };
  }
  const section = cls.sectionKey || _inferSection(cls.name);
  const bell = await resolveBellSchedule(schoolId, section, classId);
  const at = (bell.periods || []).find(p => !p.isBreak && p.start === base.startTime && p.end === base.endTime);
  if (!at) {
    return { error: `${cls.name} has no lesson period at ${base.startTime}–${base.endTime} in its bell schedule, so it can't share this lesson. Choose a time both classes have, or give ${cls.name} a period at that time.` };
  }
  return {
    name: cls.name,
    row: { ..._pickDefined(base, SHARED_FIELDS), ...row, period: String(at.p), section, bellScheduleId: bell.id ?? null, scheduleStale: false },
  };
}

/* ── Conflict checks: see utils/timetable-conflicts.js ────────── */
const _checkConflicts = checkConflicts;

/* ══════════════════════════════════════════════════════════════
   LIST ROUTES (before /:id wildcard)
   ══════════════════════════════════════════════════════════════ */

/* ── GET /api/timetable ─ Filtered list ─────────────────────── */
router.get('/', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };
    if (req.query.classId)        filter.classId        = req.query.classId;
    if (req.query.streamId)       filter.streamId       = req.query.streamId;
    if (req.query.teacherId)      filter.teacherId      = req.query.teacherId;
    if (req.query.subjectId)      filter.subjectId      = req.query.subjectId;
    if (req.query.day)            filter.day            = req.query.day;
    if (req.query.room)           filter.room           = req.query.room;
    if (req.query.roomId)         filter.roomId         = req.query.roomId;
    if (req.query.academicYearId) filter.academicYearId = req.query.academicYearId;
    if (req.query.termId)         filter.termId         = req.query.termId;
    if (req.query.isActive)       filter.isActive       = req.query.isActive === 'true';
    if (req.query.type)           filter.type           = req.query.type;

    const Timetable = tenantModel('timetable', tenantContext(req));
    const [docs, total] = await Promise.all([
      Timetable.find(filter)
        .sort({ day: 1, periodNumber: 1, period: 1 })
        .skip(skip).limit(limit)
        .select('-__v').lean(),
      Timetable.countDocuments(filter),
    ]);

    return ok(res, await shared.attachShared(tenantContext(req), schoolId, Timetable, docs), paginate(page, limit, total));
  } catch (err) { console.error('[timetable GET /]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/workload ─ Teacher workload summary ─── */
router.get('/workload', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const filter = { schoolId, isActive: true, type: 'lesson' };
    if (req.query.academicYearId) filter.academicYearId = req.query.academicYearId;
    if (req.query.termId)         filter.termId         = req.query.termId;

    const slots = await tenantModel('timetable', tenantContext(req))
      .find(filter)
      .select('teacherId teacherName coTeacherIds coTeacherNames day classId section sharedLessonId startTime endTime period')
      .limit(10000)
      .lean();

    const wMap = {};
    // Every teacher of a lesson counts it — co-teachers too (v5.270.0).
    const teacherEntries = s => [
      ...(s.teacherId ? [{ id: s.teacherId, name: s.teacherName || '' }] : []),
      ...(s.coTeacherIds || []).map((id, i) => ({ id, name: (s.coTeacherNames || [])[i] || '' })),
    ];
    // One lesson for several classes is one lesson of work; every class still shows in the class count (v5.321.0).
    const once = new Set(shared.uniqueLessons(slots));
    slots.forEach(slot => teacherEntries(slot).forEach(t => { const s = { ...slot, teacherId: t.id, teacherName: t.name };
      if (!wMap[s.teacherId]) {
        wMap[s.teacherId] = {
          teacherId:   s.teacherId,
          teacherName: s.teacherName || '',
          total:       0,
          byDay:       { monday: 0, tuesday: 0, wednesday: 0, thursday: 0, friday: 0, saturday: 0, sunday: 0 },
          sections:    new Set(),
          classes:     new Set(),
        };
      }
      if (once.has(slot)) {
        wMap[s.teacherId].total++;
        const d = (s.day || '').toLowerCase();
        if (wMap[s.teacherId].byDay[d] !== undefined) wMap[s.teacherId].byDay[d]++;
      }
      if (s.classId) wMap[s.teacherId].classes.add(s.classId);
      if (s.section) wMap[s.teacherId].sections.add(s.section);
    }));

    const result = Object.values(wMap)
      .map(w => ({
        ...w,
        classCount:   w.classes.size,
        sectionCount: w.sections.size,
        sections:     [...w.sections],
        classes:      undefined,
      }))
      .sort((a, b) => b.total - a.total);

    return ok(res, result);
  } catch (err) { console.error('[timetable GET /workload]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/conflicts ─ Institution-wide scan ────── */
router.get('/conflicts', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const filter = { schoolId, isActive: true };
    if (req.query.academicYearId) filter.academicYearId = req.query.academicYearId;
    if (req.query.termId)         filter.termId         = req.query.termId;

    const slots = await tenantModel('timetable', tenantContext(req))
      .find(filter)
      .select('id classId teacherId teacherName coTeacherIds coTeacherNames room roomId day period subject startTime endTime section sharedLessonId')
      .limit(10000)
      .lean();

    // Build a quick id→slot lookup so we can resolve classIds per conflict later
    const slotById = {};
    slots.forEach(s => { slotById[s.id || String(s._id)] = s; });

    const conflicts = [];

    // Group by teacher+day and room+day — then check pairwise for overlap.
    // A teacher is grouped by one key whatever id the lesson stores (staff
    // record or login, v5.305.0), so a clash across the two forms is found.
    const keyOf = await loadTeacherKeyOf(tenantContext(req), schoolId);
    const teacherDay = {};
    const roomDay    = {};

    slots.forEach(slot => {
      const id = slot.id || String(slot._id);

      // Each teacher of the lesson, co-teachers included (v5.270.0).
      const seenKeys = new Set();   // one entry per person per lesson, even if both forms are listed
      lessonTeacherIds(slot).forEach((tid, i) => {
        const tKey = keyOf(tid);
        if (seenKeys.has(tKey)) return;
        seenKeys.add(tKey);
        const k = `${tKey}|${slot.day}`;
        if (!teacherDay[k]) teacherDay[k] = [];
        teacherDay[k].push({ ...slot, teacherId: tid, teacherName: i === 0 ? slot.teacherName : ((slot.coTeacherNames || [])[i - 1] || ''), _slotId: id });
      });
      // Grouped by roomId when linked — a rename can never split what's
      // really the same physical room into two groups this scan misses.
      // An unlinked/free-text room still groups by its normalised name.
      if (slot.roomId || (slot.room && slot.room.trim())) {
        const k = slot.roomId ? `id:${slot.roomId}|${slot.day}` : `name:${slot.room.toLowerCase().trim()}|${slot.day}`;
        if (!roomDay[k]) roomDay[k] = [];
        roomDay[k].push({ ...slot, _slotId: id });
      }
    });

    // Teacher conflicts — time-overlap or exact period match (for legacy slots)
    Object.values(teacherDay).forEach(daySlots => {
      for (let i = 0; i < daySlots.length; i++) {
        for (let j = i + 1; j < daySlots.length; j++) {
          const a = daySlots[i], b = daySlots[j];
          if (shared.sameSharedLesson(a, b)) continue;   // one lesson for several classes (v5.321.0)
          const conflict = (a.startTime && b.startTime)
            ? _timesOverlap(a.startTime, a.endTime, b.startTime, b.endTime)
            : a.period === b.period;
          if (conflict) {
            conflicts.push({
              type:        'teacher_double_booked',
              teacherId:   a.teacherId,
              teacherName: a.teacherName || a.teacherId,   // resolved below
              day:         a.day,
              // Show times if available, else period keys
              period:      (a.startTime && b.startTime)
                ? `${a.startTime}–${a.endTime} / ${b.startTime}–${b.endTime}`
                : a.period,
              sectionsInvolved: [...new Set([a.section, b.section].filter(Boolean))],
              slotIds:     [a._slotId, b._slotId],
              classIds:    [a.classId, b.classId].filter(Boolean),
            });
          }
        }
      }
    });

    // Room conflicts — same approach
    Object.values(roomDay).forEach(daySlots => {
      for (let i = 0; i < daySlots.length; i++) {
        for (let j = i + 1; j < daySlots.length; j++) {
          const a = daySlots[i], b = daySlots[j];
          if (shared.sameSharedLesson(a, b)) continue;   // one lesson for several classes (v5.321.0)
          const conflict = (a.startTime && b.startTime)
            ? _timesOverlap(a.startTime, a.endTime, b.startTime, b.endTime)
            : a.period === b.period;
          if (conflict) {
            conflicts.push({
              type:    'room_double_booked',
              room:    a.room,          // resolved to the live registry name below when roomId is set
              roomId:  a.roomId || null,
              day:     a.day,
              period:  (a.startTime && b.startTime)
                ? `${a.startTime}–${a.endTime} / ${b.startTime}–${b.endTime}`
                : a.period,
              sectionsInvolved: [...new Set([a.section, b.section].filter(Boolean))],
              slotIds: [a._slotId, b._slotId],
              classIds: [a.classId, b.classId].filter(Boolean),
            });
          }
        }
      }
    });

    // ── Enrich: resolve real teacher names + class names ──────────
    // 1. Teacher names — look up any teacherId that was used as a fallback name
    const unresolvedTeacherIds = [...new Set(
      conflicts
        .filter(c => c.type === 'teacher_double_booked' && c.teacherName === c.teacherId)
        .map(c => c.teacherId),
    )];
    const teacherNameMap = {};
    if (unresolvedTeacherIds.length) {
      const teachers = await tenantModel('teachers', tenantContext(req)).find({
        schoolId,
        $or: [{ userId: { $in: unresolvedTeacherIds } }, { id: { $in: unresolvedTeacherIds } }],
      }).select('userId id firstName lastName title').lean();
      teachers.forEach(t => {
        const name = [t.title, t.firstName, t.lastName].filter(Boolean).join(' ');
        if (t.userId) teacherNameMap[t.userId] = name;
        if (t.id)     teacherNameMap[t.id]     = name;
      });
    }

    // 2. Room names — resolve every linked room to its CURRENT registry name,
    // not whatever was denormalised onto the slot at write time, so a rename
    // made after these slots were scheduled still displays correctly here.
    const allRoomIds = [...new Set(conflicts.filter(c => c.type === 'room_double_booked' && c.roomId).map(c => c.roomId))];
    const roomNameMap = {};
    if (allRoomIds.length) {
      const rooms = await tenantModel('rooms', tenantContext(req)).find({
        schoolId, id: { $in: allRoomIds }, isActive: { $ne: false },
      }).select('id name').lean();
      rooms.forEach(r => { roomNameMap[r.id] = r.name; });
    }

    // 3. Class names — batch look up from classes collection.
    // Pre-existing bug, found live while verifying this change: classId is
    // always the custom string `id` in practice (e.g. "cls_demo_f1a"), never
    // a real Mongo _id, but the `_id: { $in: allClassIds } }` clause below
    // used to run unconditionally — Mongoose's typed ObjectId cast throws a
    // CastError (not a graceful no-match) the first time $in gets handed a
    // non-ObjectId string, which crashed this ENTIRE endpoint (500) the
    // moment any real conflict existed to enrich. Never triggered before
    // because no conflict had apparently ever been detected against this
    // demo data. Same fix as _classQuery/_roomQuery elsewhere in this file:
    // only include the `_id` clause for ids that are actually ObjectId-shaped.
    const allClassIds = [...new Set(conflicts.flatMap(c => c.classIds ?? []))];
    const classNameMap = {};
    if (allClassIds.length) {
      const oidClassIds = allClassIds.filter(id => /^[a-f\d]{24}$/i.test(id));
      const classQuery = oidClassIds.length
        ? { schoolId, $or: [{ id: { $in: allClassIds } }, { _id: { $in: oidClassIds } }] }
        : { schoolId, id: { $in: allClassIds } };
      const classes = await tenantModel('classes', tenantContext(req)).find(classQuery).select('id name').lean();
      classes.forEach(c => {
        if (c.id)  classNameMap[c.id]          = c.name;
        classNameMap[String(c._id)]             = c.name;
      });
    }

    // 4. Apply enrichment to each conflict
    conflicts.forEach(c => {
      if (c.type === 'teacher_double_booked' && teacherNameMap[c.teacherId]) {
        c.teacherName = teacherNameMap[c.teacherId];
      }
      if (c.type === 'room_double_booked' && c.roomId && roomNameMap[c.roomId]) {
        c.room = roomNameMap[c.roomId];
      }
      c.classNames = (c.classIds ?? [])
        .map(cid => classNameMap[cid] ?? cid)
        .filter(Boolean);
      delete c.classIds;  // classNames supersedes this
    });

    return ok(res, { conflicts, count: conflicts.length });
  } catch (err) { console.error('[timetable GET /conflicts]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/overview ─ Institution master grid ───── */
router.get('/overview', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const filter = { schoolId, isActive: true };
    if (req.query.academicYearId) filter.academicYearId = req.query.academicYearId;
    if (req.query.termId)         filter.termId         = req.query.termId;

    const slots = await tenantModel('timetable', tenantContext(req))
      .find(filter)
      .select('classId day period subject teacherName teacherId room type section')
      .limit(5000)
      .lean();

    const byClass = {};
    slots.forEach(s => {
      if (!byClass[s.classId]) {
        byClass[s.classId] = {
          classId: s.classId,
          section: s.section || 'all',
          total:   0,
          byDay:   { monday: 0, tuesday: 0, wednesday: 0, thursday: 0, friday: 0, saturday: 0, sunday: 0 },
        };
      }
      byClass[s.classId].total++;
      const d = (s.day || '').toLowerCase();
      if (byClass[s.classId].byDay[d] !== undefined) byClass[s.classId].byDay[d]++;
    });

    return ok(res, {
      classes:    Object.values(byClass),
      totalSlots: slots.length,
    });
  } catch (err) { console.error('[timetable GET /overview]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/class/:classId ─ Class timetable ─────── */
router.get('/class/:classId', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const filter = { schoolId, classId: req.params.classId, isActive: true };
    if (req.query.academicYearId) filter.academicYearId = req.query.academicYearId;
    if (req.query.termId)         filter.termId         = req.query.termId;

    const docs = await tenantModel('timetable', tenantContext(req))
      .find(filter)
      .sort({ day: 1, periodNumber: 1, period: 1 })
      .limit(200)
      .select('-__v')
      .lean();

    return ok(res, await shared.attachShared(tenantContext(req), schoolId, tenantModel('timetable', tenantContext(req)), docs));
  } catch (err) { console.error('[timetable GET /class/:classId]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/student/:studentId ─ One student's own weekly
   schedule, for the Student Profile's Timetable tab.

   Deliberately gated by rbac('students','read') — the SAME floor that
   gates viewing the profile itself (see students.js's GET /:id) — not
   timetableManageAccess. A student's schedule is "whatever their
   class+stream's timetable is" (there is no per-student/elective slot
   granularity anywhere in this schema); it is information the profile
   already implies, not a new scheduling-admin surface. A staffer who
   can open this profile at all can already see the student's class and
   stream right there in Overview — this tab just resolves what that
   class+stream's lessons are. Returns the real (possibly unpublished)
   timetable, same posture as /class/:classId above — this is an admin-
   console view, not the Parent/Student Portal (which gate on
   isTimetablePublished instead; see parent-portal.js's own version of
   this same query). */
router.get('/student/:studentId', authMiddleware, PLAN, MODGATE, rbac('students', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const student = await tenantModel('students', tenantContext(req))
      .findOne({ id: req.params.studentId, schoolId })
      .select('id classId className streamId streamName').lean();
    if (!student) return E.notFound(res, 'Student not found');
    if (!student.classId) return ok(res, { classId: null, className: null, streamId: null, streamName: null, slots: [] });

    // Same "this stream's own slots, union any genuine whole-class slot"
    // rule as every other student-facing timetable read in this codebase
    // (see parent-portal.js's dashboard route) — without it, every
    // stream's lessons for the class would merge onto this one student.
    const streamOr = studentStreamOr(student.streamId);

    const docs = await tenantModel('timetable', tenantContext(req))
      .find({ schoolId, classId: student.classId, isActive: true, $or: streamOr })
      .sort({ day: 1, periodNumber: 1, period: 1 })
      .limit(200)
      .select('-__v')
      .lean();
    const slots = await shared.attachShared(tenantContext(req), schoolId, tenantModel('timetable', tenantContext(req)),
      await withPrivateStudy(tenantContext(req), schoolId, student, await filterElectivesForStudent(tenantContext(req), schoolId, student, docs), docs));

    return ok(res, {
      classId: student.classId, className: student.className ?? null,
      streamId: student.streamId ?? null, streamName: student.streamName ?? null,
      slots,
    });
  } catch (err) { console.error('[timetable GET /student/:studentId]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/teacher/:teacherId ─ Teacher schedule ── */
router.get('/teacher/:teacherId', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const teacherDoc = await _resolveTeacherByAnyId(schoolId, tenantContext(req), req.params.teacherId);
    // teacherDoc not found (e.g. a stale id) — fall back to the literal
    // param rather than silently returning everything.
    const forms  = teacherDoc ? _teacherSlotForms(teacherDoc) : [req.params.teacherId];
    // Lessons they teach as main teacher or co-teacher (v5.270.0).
    const filter = { schoolId, ...teacherLessonClause(forms), isActive: true };
    if (req.query.academicYearId) filter.academicYearId = req.query.academicYearId;
    if (req.query.termId)         filter.termId         = req.query.termId;

    const docs = await tenantModel('timetable', tenantContext(req))
      .find(filter)
      .sort({ day: 1, startTime: 1, periodNumber: 1, period: 1 })
      .limit(200)
      .select('-__v')
      .lean();

    return ok(res, await shared.attachShared(tenantContext(req), schoolId, tenantModel('timetable', tenantContext(req)),
      await shared.attachClassLabels(tenantContext(req), schoolId, docs)));
  } catch (err) { console.error('[timetable GET /teacher/:teacherId]', err); return E.serverError(res); }
});

/* ── Helper: can caller edit/manage the timetable? ──────────── */
function _canEdit(req) {
  const { role, roles = [] } = req.jwtUser || {};
  const ed = new Set(['superadmin', 'admin', 'deputy', 'timetabler']);
  return ed.has(role) || roles.some(r => ed.has(r));
}

// Two lessons that overlap in time and share a teacher, a room, or a class and stream.
// Each pair is one warning. Publishing still goes ahead; the timetabler is told what to check.
// electives: two options no student takes both of may run together (v5.356.0), as in the save checks.
function _overlapWarnings(slots, keyOf = (id) => id, electives = null) {
  // keyOf: staff id and login id of one person → one key (v5.305.0).
  const tKeys = (s) => lessonTeacherIds(s).map(keyOf);
  const byDay = {};
  for (const sl of slots) (byDay[(sl.day || '').toLowerCase()] = byDay[(sl.day || '').toLowerCase()] || []).push(sl);
  const room = sl => (sl.room || '').trim().toLowerCase();
  const sameStream = (a, b) => audiencesOverlap(a, b);   // streams taught together count (v5.270.0)
  const out = [];
  for (const day of Object.keys(byDay)) {
    const list = byDay[day];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (!(a.startTime < b.endTime && b.startTime < a.endTime)) continue;
        let why = null;
        const tb = tKeys(b);
        const one = shared.sameSharedLesson(a, b);   // one lesson for several classes (v5.321.0)
        if (!one && tKeys(a).some(t => tb.includes(t))) why = 'the same teacher';
        else if (!one && room(a) && room(a) === room(b)) why = 'the same room';
        else if (a.classId === b.classId && sameStream(a, b)
          && !(electives && canShareSlot(electives, a.classId, a.subjectId, b.subjectId, lessonStreams(a), lessonStreams(b)))) why = 'the same class';
        if (why) out.push(`${day} ${a.startTime}–${a.endTime}: ${why} is in two lessons (${a.subject || 'lesson'} and ${b.subject || 'lesson'})`);
      }
    }
  }
  return out;
}

/* Options and who takes them, for every class, found under either id a lesson may store. */
async function _electivesOf(ctx, schoolId) {
  const classes = await tenantModel('classes', ctx).find({ schoolId }).select('id name').lean();
  const info = mergeElectiveForms(await loadElectiveInfo(ctx, schoolId, classes.flatMap(c => [c.id, c._id && String(c._id)])), classes);
  for (const c of classes) if (c.id && c._id) info.classes.set(String(c._id), info.classes.get(c.id));
  return info;
}

// What is wrong with the draft. Untimed lessons block publish. Double bookings and stale lessons are reported.
async function _draftProblems(req) {
  const { schoolId } = req.jwtUser;
  const ctx = tenantContext(req);
  const all = await tenantModel('timetable', ctx)
    .find({ schoolId, isActive: true })
    .select('day period startTime endTime teacherId teacherName coTeacherIds coTeacherNames classId streamId streamIds room subject subjectId type scheduleStale academicYearId sharedLessonId')
    .lean();
  const untimed = all.filter(sl => !sl.startTime || !sl.endTime);
  const timed = all.filter(sl => sl.startTime && sl.endTime);
  const keyOf = await loadTeacherKeyOf(ctx, schoolId);
  let warnings = _overlapWarnings(timed, keyOf);
  // Enrolment is read only when two lessons of one class meet.
  if (warnings.some(w => w.includes('the same class is in two'))) warnings = _overlapWarnings(timed, keyOf, await _electivesOf(ctx, schoolId));

  // Rule warnings (v5.268.0): lessons in a time the teacher marked unavailable, and teachers
  // over the school's lessons-a-day limit. This academic year's lessons only. Never block.
  let ruleWarnings = [];
  try {
    const period = await resolveAcademicPeriod(schoolId, ctx, {});
    const yearId = period.error ? null : (period.academicYearId ?? null);
    const thisYear = all.filter(sl => (sl.academicYearId ?? null) === yearId);
    const [{ rules }, availability, teachers] = await Promise.all([
      getTimetableSettings(schoolId),
      tenantModel('teacher_availability', ctx).find({ schoolId }).select('teacherId blocks').lean(),
      tenantModel('teachers', ctx).find({ schoolId }).select('id userId title firstName lastName').lean(),
    ]);
    // Subject time rules (v5.270.0): a lesson's position = its period's place
    // among the lesson periods (breaks not counted) of its class's bell.
    let positionOf = () => null;
    let subjectNames = new Map();
    if (rules.subjectTimes?.on && (rules.subjectTimes.items || []).length) {
      const ruled = new Set(rules.subjectTimes.items.map(i => i.subjectId));
      const classIds = [...new Set(thisYear.filter(sl => ruled.has(sl.subjectId)).map(sl => sl.classId))];
      const order = new Map();
      for (const cid of classIds) {
        const bell = await resolveBellSchedule(schoolId, await _sectionForClass(schoolId, cid), cid).catch(() => null);
        order.set(cid, (bell?.periods || []).filter(p => !p.isBreak).map(p => String(p.p)));
      }
      positionOf = sl => { const i = (order.get(sl.classId) || []).indexOf(String(sl.period)); return i === -1 ? null : i + 1; };
      const subs = await tenantModel('subjects', ctx).find({ schoolId, id: { $in: [...ruled] } }).select('id name').lean();
      subjectNames = new Map(subs.map(x => [x.id, x.name]));
    }
    const studentDays = await draftWarning(ctx, schoolId, rules);   // v5.356.0, only when the school uses the rule
    ruleWarnings = [
      ...(studentDays ? [studentDays] : []),
      ...shared.driftWarnings(thisYear, (await shared.loadNames(ctx, schoolId, thisYear.filter(sl => sl.sharedLessonId))).className),
      // A lesson shared by several classes is warned about once (v5.321.0).
      ...teacherAvailability.unavailableWarnings(shared.uniqueLessons(thisYear), availability, teachers),
      ...(rules.maxTeacherLessonsPerDay.on ? teacherAvailability.overloadWarnings(shared.uniqueLessons(thisYear), teachers, rules.maxTeacherLessonsPerDay.value) : []),
      ...teacherAvailability.subjectTimeWarnings(thisYear.filter(sl => !sl.sharedLessonId), rules, positionOf, subjectNames),
      ...new Set(teacherAvailability.subjectTimeWarnings(thisYear.filter(sl => sl.sharedLessonId), rules, positionOf, subjectNames)),
    ];
  } catch (err) {
    console.error('[timetable] rule warnings failed (non-fatal):', err.message);
  }

  return {
    untimedLessons: untimed.length,
    staleLessons: all.filter(sl => sl.scheduleStale).length,
    doubleBookings: warnings.length,
    warnings: warnings.slice(0, 20),
    ruleWarningCount: ruleWarnings.length,
    ruleWarnings: ruleWarnings.slice(0, 20),
  };
}

/* ── GET/PUT /api/timetable/settings ─ Working days (utils/timetable-settings.js) ── */
router.get('/settings', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    return ok(res, await getTimetableSettings(req.jwtUser.schoolId));
  } catch (err) { console.error('[timetable GET /settings]', err); return E.serverError(res); }
});

const RuleOnOff = z.object({ on: z.boolean().optional() }).strict();
const RuleValue = z.object({ on: z.boolean().optional(), value: z.number().int().min(1).max(20).optional() }).strict();
const SettingsSchema = z.object({
  workingDays: z.array(z.enum(ALL_DAYS)).min(1).max(7).optional(),
  // Partial: only the rules sent are changed (utils/timetable-settings.js DEFAULT_RULES).
  rules: z.object({
    maxTeacherLessonsPerDay: RuleValue.optional(),
    maxSubjectPerDay:        RuleValue.optional(),
    maxStudentFreePerDay:    RuleValue.optional(),
    avoidTeacherGaps:        RuleOnOff.optional(),
    spreadAcrossWeek:        RuleOnOff.optional(),
    coreSubjectsMorning:     z.object({ on: z.boolean().optional(), subjectIds: z.array(z.string().max(100)).max(50).optional() }).strict().optional(),
    usePreferredRooms:       RuleOnOff.optional(),
    subjectTimes:            z.object({
      on: z.boolean().optional(),
      items: z.array(z.object({
        subjectId:    z.string().min(1).max(100),
        notPositions: z.array(z.number().int().min(1).max(15)).max(15).optional(),
        notDays:      z.array(z.enum(ALL_DAYS)).max(7).optional(),
      }).strict()).max(100).optional(),
    }).strict().optional(),
  }).strict().optional(),
}).refine(d => d.workingDays || d.rules, { message: 'Send workingDays or rules.' });

router.put('/settings', authMiddleware, PLAN, MODGATE, timetableManageAccess('update'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { data, error } = _validate(SettingsSchema, req.body);
    if (error) return E.validation(res, error);
    let stranded = 0;
    if (data.workingDays) {
      // Removing a day leaves its lessons in place (they still show, and can be moved or removed);
      // it only stops new lessons going on that day. Say how many are affected.
      const saved = await setWorkingDays(schoolId, data.workingDays);
      const dropped = ALL_DAYS.filter(d => !saved.workingDays.includes(d));
      stranded = dropped.length
        ? await tenantModel('timetable', tenantContext(req)).countDocuments({ schoolId, isActive: true, day: { $in: dropped } })
        : 0;
    }
    if (data.rules) {
      // Core subjects must be this school's own subjects.
      const ids = data.rules.coreSubjectsMorning?.subjectIds;
      if (ids?.length) {
        const found = await tenantModel('subjects', tenantContext(req)).find({ schoolId, id: { $in: ids } }).select('id').lean();
        data.rules.coreSubjectsMorning.subjectIds = found.map(x => x.id);
      }
      // Subject time rules: likewise only this school's subjects.
      const stItems = data.rules.subjectTimes?.items;
      if (stItems?.length) {
        const found = await tenantModel('subjects', tenantContext(req)).find({ schoolId, id: { $in: stItems.map(i => i.subjectId) } }).select('id').lean();
        const ok2 = new Set(found.map(x => x.id));
        data.rules.subjectTimes.items = stItems.filter(i => ok2.has(i.subjectId));
      }
      await setRules(schoolId, data.rules);
    }
    return ok(res, { ...(await getTimetableSettings(schoolId)), lessonsOnRemovedDays: stranded });
  } catch (err) { console.error('[timetable PUT /settings]', err); return E.serverError(res); }
});

/* ── Teacher availability (utils/teacher-availability.js, v5.268.0) ──────────
   GET /availability            every teacher's unavailable times
   PUT /availability/:teacherId { blocks: [{day,start,end}], note } — replaces that teacher's.
   :teacherId may be any id form of the staff record (its id, userId or _id); it is stored
   under the staff record's own id. */
router.get('/availability', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const docs = await tenantModel('teacher_availability', tenantContext(req)).find({ schoolId })
      .select('teacherId blocks note updatedAt').lean();
    return ok(res, docs.map(({ _id, ...d }) => d));
  } catch (err) { console.error('[timetable GET /availability]', err); return E.serverError(res); }
});

router.put('/availability/:teacherId', authMiddleware, PLAN, MODGATE, timetableManageAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const teacher = await _resolveTeacherByAnyId(schoolId, tenantContext(req), req.params.teacherId);
    if (!teacher) return E.notFound(res, 'Teacher not found');
    const { blocks, error } = teacherAvailability.normaliseBlocks(req.body?.blocks ?? []);
    if (error) return E.badRequest(res, error);
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : '';
    const teacherId = teacher.id || String(teacher._id);
    const now = new Date().toISOString();
    await tenantModel('teacher_availability', tenantContext(req)).updateOne(
      { schoolId, teacherId },
      { $set: { blocks, note, updatedAt: now, updatedBy: userId }, $setOnInsert: { id: uuidv4(), schoolId, teacherId, createdAt: now } },
      { upsert: true },
    );
    return ok(res, { teacherId, blocks, note, updatedAt: now });
  } catch (err) { console.error('[timetable PUT /availability/:teacherId]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/placement ─ Lessons to place (utils/timetable-placement.js) ──
   Lessons per week each class needs (teaching assignments) against what the draft has,
   for the current academic year. */
router.get('/placement', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const ctx = tenantContext(req);
    const period = await resolveAcademicPeriod(schoolId, ctx, {});
    const yearId = period.error ? null : (period.academicYearId ?? null);
    const [assignments, slots, classes, subjects, teachers] = await Promise.all([
      tenantModel('teaching_assignments', ctx).find({ schoolId })
        .select('classId className streamId streamName subjectId subjectName teacherId teacherName periodsPerWeek doubleLessons lessonGroupId').limit(20000).lean(),
      tenantModel('timetable', ctx).find({ schoolId, isActive: true, academicYearId: yearId })
        .select('classId streamId streamIds subject subjectId teacherId teacherName coTeacherIds coTeacherNames type isActive sharedLessonId day startTime endTime period').limit(20000).lean(),
      tenantModel('classes', ctx).find({ schoolId }).select('id name').lean(),
      tenantModel('subjects', ctx).find({ schoolId }).select('id name').lean(),
      tenantModel('teachers', ctx).find({ schoolId }).select('id userId title firstName lastName').lean(),
    ]);
    const curriculum = await loadCurriculum(ctx, schoolId, assignments.map(a => a.classId));
    return ok(res, computePlacement({ assignments: assignments.filter(a => curriculum.has(a.classId, a.subjectId)), slots, classes, subjects, teachers }));
  } catch (err) { console.error('[timetable GET /placement]', err); return E.serverError(res); }
});

/* What the next publish would include (v5.272.0): the draft per academic year, and a
   suggested label from the current term. */
async function _publishScopeInfo(req) {
  try {
    const { schoolId } = req.jwtUser;
    const ctx = tenantContext(req);
    const period = await resolveAcademicPeriod(schoolId, ctx, {});
    const currentYearId = period.error ? null : (period.academicYearId ?? null);
    const scope = await ttVersions.draftScope(ctx, schoolId, currentYearId);
    let suggestedLabel = '';
    if (currentYearId) {
      const year = await tenantModel('academic_years', ctx).findOne({ schoolId, id: currentYearId }).select('name terms').lean();
      const term = (year?.terms || []).find(t => t.id === period.termId);
      suggestedLabel = [term?.name, year?.name].filter(Boolean).join(' ');
    }
    return { publishScope: { ...scope, suggestedLabel } };
  } catch (err) {
    console.error('[timetable publish scope]', err.message);
    return { publishScope: null };
  }
}

/* ── GET /api/timetable/option-pairs ─ Options that can run at the same time (v5.351.0) ──
   View only, by the generator's own rule (utils/option-pairs.js). Student names go only to
   someone who can see students; anyone else gets how many take both. */
router.get('/option-pairs', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const ctx = tenantContext(req);
    const classes = await tenantModel('classes', ctx).find({ schoolId, status: { $ne: 'inactive' } }).select('id name sectionKey order').sort({ order: 1, name: 1 }).lean();
    const keyOf = new Map();
    for (const c of classes) for (const f of [c.id, c._id && String(c._id)].filter(Boolean)) keyOf.set(String(f), c.id || String(c._id));
    const forms = [...keyOf.keys()];
    const [raw, curriculum, subjects, assignments, teacherKeyOf, seesStudents] = await Promise.all([
      loadElectiveInfo(ctx, schoolId, forms),
      loadCurriculum(ctx, schoolId, classes.map(c => c.id || String(c._id))),
      tenantModel('subjects', ctx).find({ schoolId, isActive: { $ne: false } }).select('id name').lean(),
      tenantModel('teaching_assignments', ctx).find({ schoolId, classId: { $in: forms } }).select('classId streamId streamName subjectId teacherId teacherName periodsPerWeek lessonGroupId').limit(20000).lean(),
      loadTeacherKeyOf(ctx, schoolId),
      hasPermission(req, 'students', 'read'),
    ]);
    const info = mergeElectiveForms(raw, classes);
    let studentName = null;
    if (seesStudents) {
      const ids = [...new Set([...info.classes.values()].flatMap(c => [...c.enrolled.values()].flatMap(s => [...s])))];
      const rows = ids.length ? await tenantModel('students', ctx).find({ schoolId, status: 'active', classId: { $in: forms } }).select('id firstName lastName').lean() : [];
      studentName = new Map(rows.map(s => [s.id || String(s._id), [s.firstName, s.lastName].filter(Boolean).join(' ')]));
    }
    return ok(res, optionPairs({
      classes: classes.map(c => ({ key: c.id || String(c._id), name: c.name, sectionKey: c.sectionKey })),
      info,
      subjects: new Map(subjects.map(s => [String(s.id), s])),
      offered: (k, subjectId) => curriculum.has(k, subjectId),
      assignments: assignments.map(a => ({ ...a, classKey: keyOf.get(String(a.classId)) })),
      teacherKeyOf, studentName,
    }));
  } catch (err) { console.error('[timetable GET /option-pairs]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/student-days ─ each student's free lessons (utils/student-free-lessons.js, v5.356.0) ──
   On this year's draft. Names only for someone who may see student records. */
router.get('/student-days', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const report = await draftReport(tenantContext(req), req.jwtUser.schoolId);
    return ok(res, await hasPermission(req, 'students', 'read') ? report : withoutNames(report));
  } catch (err) { console.error('[timetable GET /student-days]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/allocation ─ Subject allocation (utils/allocation.js, v5.273.0) ──
   Every class × subject in the curriculum with its teachers, lessons per week and lessons
   placed; every active teacher, including those with no classes. Read-only; changes go
   through /api/teaching-assignments so every existing rule still applies. */
router.get('/allocation', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const ctx = tenantContext(req);
    const period = await resolveAcademicPeriod(schoolId, ctx, {});
    const yearId = period.error ? null : (period.academicYearId ?? null);
    const [classes, streams, classSubjects, subjects, teachers, assignments, slots, departments] = await Promise.all([
      tenantModel('classes', ctx).find({ schoolId, status: { $ne: 'inactive' } }).select('id name sectionKey section order').lean(),
      tenantModel('streams', ctx).find({ schoolId, status: 'active' }).select('id classId name status').lean(),
      tenantModel('class_subjects', ctx).find({ schoolId, isActive: { $ne: false } }).select('classId subjectId isCompulsoryForClass isActive').limit(20000).lean(),
      tenantModel('subjects', ctx).find({ schoolId }).select('id name departmentId isActive').lean(),   // switched-off ones too, for their names
      tenantModel('teachers', ctx).find({ schoolId }).select('id userId title firstName lastName status departmentId subjects staffType extraRoles').lean(),
      tenantModel('teaching_assignments', ctx).find({ schoolId })
        .select('id classId className streamId streamName subjectId subjectName teacherId teacherName periodsPerWeek doubleLessons lessonGroupId preferredRoomName').limit(20000).lean(),
      tenantModel('timetable', ctx).find({ schoolId, isActive: true, academicYearId: yearId })
        .select('classId streamId streamIds subject subjectId teacherId teacherName coTeacherIds coTeacherNames type isActive sharedLessonId day startTime endTime period').limit(20000).lean(),
      tenantModel('departments', ctx).find({ schoolId }).select('id name').lean(),
    ]);
    const electives = mergeElectiveForms(await loadElectiveInfo(ctx, schoolId, classes.flatMap(c => [c.id, c._id && String(c._id)])), classes);
    const result = computeAllocation({ classes, streams, classSubjects, subjects, teachers, assignments, slots, electives,
      isTeaching: await loadTeachingCheck(ctx, schoolId, teachers) });
    // A stream teacher sees only that stream's students, so say how many of the class
    // are in no active stream before its whole-class teachers are moved (v5.282.0).
    const leftovers = result.rows.filter(r => r.moveTo);
    if (leftovers.length) {
      const keyOf = new Map();
      for (const c of classes) for (const f of [c.id, c._id && String(c._id)].filter(Boolean)) keyOf.set(String(f), c.id || String(c._id));
      const want = new Set(leftovers.map(r => r.classId));
      const activeStreams = new Set(streams.map(s => s.id || String(s._id)));
      const pupils = await tenantModel('students', ctx)
        .find({ schoolId, status: 'active', classId: { $in: [...keyOf].filter(([, k]) => want.has(k)).map(([f]) => f) } }).select('classId streamId').lean();
      const none = new Map();
      for (const p of pupils) {
        if (p.streamId && activeStreams.has(String(p.streamId))) continue;
        const k = keyOf.get(String(p.classId));
        none.set(k, (none.get(k) || 0) + 1);
      }
      for (const r of leftovers) r.studentsWithoutStream = none.get(r.classId) || 0;
    }
    return ok(res, { ...result, departments: departments.map(d => ({ id: d.id, name: d.name })) });
  } catch (err) { console.error('[timetable GET /allocation]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/status ─ Publish state (utils/timetable-publish.js) ── */
router.get('/status', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    return ok(res, { ...(await getPublishState(req.jwtUser.schoolId)), ...(await _draftProblems(req)), ...(await _publishScopeInfo(req)) });
  } catch (err) { console.error('[timetable GET /status]', err); return E.serverError(res); }
});

/* ── POST /api/timetable/publish ─ publish the draft as a new version ── */
// The draft is copied in full to timetable_published under a new versionId. Everyone reads that
// version from then on. Only after the copy is complete does the school point at it.
router.post('/publish', authMiddleware, PLAN, MODGATE, timetableManageAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const termLabel = String(req.body?.termLabel ?? '').trim().slice(0, 60);
    // Which lessons to publish (v5.272.0): 'all' (the whole draft, the
    // default and the old behaviour) or 'current_year' (this academic
    // year's lessons plus untagged ones). The term label never selects lessons.
    const scope = req.body?.scope === 'current_year' ? 'current_year' : 'all';
    const before = await getPublishState(schoolId);
    if (before.published && !before.hasChanges) {
      return E.badRequest(res, 'Nothing has changed since the last publish.');
    }
    const problems = await _draftProblems(req);
    // The revision is read before the draft, so an edit made during publishing still shows as unpublished.
    const draftRevision = before.draftRevision;
    const period = await resolveAcademicPeriod(schoolId, tenantContext(req), {});
    const currentYearId = period.error ? null : (period.academicYearId ?? null);
    if (scope === 'current_year' && !currentYearId) {
      return E.badRequest(res, 'No current academic year is set, so the draft cannot be limited to it. Publish the whole draft, or set the current year first.');
    }
    const drafts = await tenantModel('timetable', tenantContext(req)).find(ttVersions.publishFilter(schoolId, scope, currentYearId)).lean();
    if (!drafts.length) return E.badRequest(res, 'There are no lessons to publish in that scope.');
    // Lessons with no time block publishing — only those being published (v5.272.0):
    // an untimed lesson from another academic year that is left out doesn't block.
    const untimed = drafts.filter(sl => !sl.startTime || !sl.endTime).length;
    if (untimed > 0) {
      return E.badRequest(res, `${untimed} lesson${untimed === 1 ? ' has' : 's have'} no time. Fix ${untimed === 1 ? 'it' : 'them'} before publishing.`);
    }
    const versionId = uuidv4();
    const now = new Date().toISOString();
    const copies = drafts.map(({ _id, __v, ...slot }) => ({ ...slot, versionId, schoolId }));
    const Published = tenantModel('timetable_published', tenantContext(req));
    if (copies.length) await Published.insertMany(copies, { ordered: false });

    await _model('schools').updateOne({ id: schoolId }, {
      $set: {
        'timetableStatus.published':          true,
        'timetableStatus.publishedAt':        now,
        'timetableStatus.publishedBy':        userId,
        'timetableStatus.termLabel':          termLabel,
        'timetableStatus.publishedVersionId': versionId,
        'timetableStatus.publishedRevision':  draftRevision,
        'timetableStatus.publishedScope':     scope,
        'timetableStatus.publishedYearId':    scope === 'current_year' ? currentYearId : null,
      },
    });
    await tenantModel('timetable_versions', tenantContext(req)).create({
      id: versionId, schoolId, termLabel, publishedAt: now, publishedBy: userId,
      slotCount: copies.length, draftRevision, kind: 'published', scope, academicYearId: scope === 'current_year' ? currentYearId : null,
    });
    // Keep the copies of the last few versions so any of them can be restored
    // (v5.272.0); older copies go, their history rows stay (copyKept: false).
    await ttVersions.pruneCopies(tenantContext(req), schoolId, versionId);

    return ok(res, { published: true, publishedAt: now, termLabel, versionId, scope, slotCount: copies.length, warnings: problems.warnings });
  } catch (err) { console.error('[timetable POST /publish]', err); return E.serverError(res); }
});

/* ── POST /api/timetable/unpublish ─ take the live version down for everyone ── */
// The copy is kept, so publishing again is quick. Editors still see the draft.
router.post('/unpublish', authMiddleware, PLAN, MODGATE, timetableManageAccess('update'), async (req, res) => {
  try {
    await _model('schools').updateOne({ id: req.jwtUser.schoolId }, {
      $set: { 'timetableStatus.published': false },
    });
    return ok(res, await getPublishState(req.jwtUser.schoolId));
  } catch (err) { console.error('[timetable POST /unpublish]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/my ─ Teacher or section-head portal ── */
router.get('/my', authMiddleware, async (req, res) => {
  try {
    const { schoolId, role, roles = [], email, userId } = req.jwtUser;
    const allRoles  = [role, ...roles];
    const isTeacher = allRoles.includes('teacher');
    const isSectionHead = allRoles.includes('section_head');

    // Raised directly: an exams_officer (or any other administrative role)
    // who ALSO genuinely teaches — a real linked `teachers` record, the
    // exact "the baseline is a teacher, the title is additional" pattern
    // ScopeEngine's own resolveAttendanceScope already respects for
    // Attendance — was 403'd here purely because 'teacher' wasn't literally
    // in their role/roles array, despite having real timetable slots to
    // see. Worse, the CLIENT's blanket `isError → NotPublished` fallback
    // rendered that 403 as "Timetable not yet published," which reads as a
    // publish-status bug when it was actually a pure access bug. Eligibility
    // is now "role says teacher/section_head, OR resolves to a real linked
    // teacher record regardless of role" — this lookup used to run only
    // AFTER the role check passed, so it never got a chance to admit this
    // case. An account with neither (finance, a parent, a student, an
    // exams_officer who genuinely never teaches) still 403s exactly as
    // before; a `teacher`-role account with no linked record yet still gets
    // the existing friendly "not linked" message below, not a 403.
    //
    // Resolve via the authoritative userId FK first (set at teacher-creation
    // time, or meant to be set by "Create Login Account" — see the backfill
    // added to POST /users/invite). Fall back to email match only for a
    // record that link hasn't reached yet, and self-heal it right here so
    // every later lookup for this person can skip the fallback (mirrors
    // provisionIdentityForUser's own self-heal comment in settings.js).
    // Matching by email alone — the previous behaviour — silently resolves
    // to a DIFFERENT teacher record whenever this login's email doesn't
    // textually equal that record's stored email, which is exactly what
    // happens for any account whose display name was edited without also
    // updating the underlying teacher profile.
    const Teachers = tenantModel('teachers', tenantContext(req));
    let teacher = null;
    if (!isSectionHead) {
      teacher = await Teachers.findOne({ schoolId, userId }).lean();
      if (!teacher) {
        teacher = await Teachers.findOne({ schoolId, email: (email || '').toLowerCase() }).lean();
        if (teacher && !teacher.userId) {
          Teachers.updateOne({ schoolId, id: teacher.id }, { $set: { userId } }).catch(() => {});
          // Any teaching_assignments created before this login existed were
          // keyed by teacher.id (the only identifier available at the time —
          // see teaching-assignments.js's own canonicalTeacherId comment).
          // Every scope check (Attendance/Markbook/Lessons) matches
          // teacherId against this person's OWN userId from here on, so an
          // un-rekeyed row stays invisible to them forever otherwise.
          // Confirmed live: exactly this gap, 181 rows across 4 schools.
          tenantModel('teaching_assignments', tenantContext(req))
            .updateMany({ schoolId, teacherId: teacher.id }, { $set: { teacherId: userId } })
            .catch(() => {});
          teacher.userId = userId;
        }
      }
    }

    if (!isSectionHead && !isTeacher && !teacher) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Endpoint is for teachers and section heads' } });
    }

    // Published gate (admins/editors bypass)
    if (!_canEdit(req)) {
      const school = await _model('schools').findOne({ id: schoolId }).lean();
      if (!school?.timetableStatus?.published) {
        return ok(res, { slots: [], teacher: null, message: 'Timetable has not been published yet.' });
      }
    }

    if (isSectionHead) {
      const user    = await tenantModel('users', tenantContext(req)).findOne({ id: userId, schoolId }).lean();
      const section = user?.sectionAssigned ?? null;
      const filter  = { schoolId, isActive: true };
      if (section) filter.section = section;
      const slots = await (await timetableReaderFor(req)).find(filter)
        .sort({ day: 1, startTime: 1, period: 1 }).limit(5000).lean();
      return ok(res, { slots: await shared.attachClassLabels(tenantContext(req), schoolId, slots), section: section ?? 'all', role: 'section_head' });
    }

    if (!teacher) {
      return ok(res, { slots: [], teacher: null, message: 'No teacher record is linked to this account.' });
    }

    const reader = await timetableReaderFor(req);
    const rows = await reader
      .find({ schoolId, ...teacherLessonClause(_teacherSlotForms(teacher)), isActive: true })
      .sort({ day: 1, startTime: 1, periodNumber: 1, period: 1 })
      .limit(500).lean();
    // Lessons store only the class id: name it (with its stream), and the other
    // classes of a shared lesson (v5.321.0).
    const labelled = await shared.attachClassLabels(tenantContext(req), schoolId, rows);
    const slots = await shared.attachShared(tenantContext(req), schoolId, reader,
      labelled.map(s => ({ ...s, className: s.className || s.classLabel })));
    return ok(res, {
      slots,
      teacher: { id: teacher.id, firstName: teacher.firstName, lastName: teacher.lastName },
      role: 'teacher',
    });
  } catch (err) { console.error('[timetable GET /my]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/my-children ─ Parent/guardian portal ── */
router.get('/my-children', authMiddleware, async (req, res) => {
  try {
    const { schoolId, guardianOf = [] } = req.jwtUser;

    if (!guardianOf.length) {
      return ok(res, { children: [], message: 'No children linked to this account.' });
    }

    const school = await _model('schools').findOne({ id: schoolId }).lean();
    if (!school?.timetableStatus?.published) {
      return ok(res, { children: [], notPublished: true, message: 'Timetable has not been published yet.' });
    }

    const students = await tenantModel('students', tenantContext(req))
      .find({ id: { $in: guardianOf }, schoolId }).lean();

    const children = await Promise.all(students.map(async student => {
      // This child's own stream's slots, unioned with any genuine whole-
      // class slot (no streamId — e.g. Assembly). Without this, a child in
      // one stream saw EVERY stream's lessons for their class merged
      // together — the same class of bug fixed in student-portal.js's and
      // parent-portal.js's own "Today's Timetable" widgets.
      const streamOr = studentStreamOr(student.streamId);
      const slots = student.classId
        ? await (await timetableReaderFor(req))
          .find({ schoolId, classId: student.classId, isActive: true, $or: streamOr })
          .sort({ day: 1, startTime: 1, period: 1 }).limit(300).lean()
          .then(async rows => withPrivateStudy(tenantContext(req), schoolId, student, await filterElectivesForStudent(tenantContext(req), schoolId, student, rows), rows))
        : [];
      return {
        student: {
          id:        student.id,
          firstName: student.firstName,
          lastName:  student.lastName,
          classId:   student.classId,
          className: student.className,
        },
        slots,
      };
    }));

    return ok(res, { children, termLabel: school.timetableStatus?.termLabel ?? '' });
  } catch (err) { console.error('[timetable GET /my-children]', err); return E.serverError(res); }
});

/* ══════════════════════════════════════════════════════════════
   SUBSTITUTION ROUTES
   Date-specific overrides of the master timetable.
   Substitutions NEVER modify the `timetable` collection — they are always
   date-specific records stored separately.
   ══════════════════════════════════════════════════════════════ */

/* GET /api/timetable/substitutions?date=YYYY-MM-DD */
router.get('/substitutions', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { date, from, to } = req.query;
    const filter = { schoolId };
    if (date) {
      filter.date = date;
    } else if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = from;
      if (to)   filter.date.$lte = to;
    }
    const substitutions = await tenantModel('substitutions', tenantContext(req))
      .find(filter).sort({ date: 1, period: 1 }).limit(500).lean();
    return ok(res, { substitutions });
  } catch (err) { console.error('[substitutions GET]', err); return E.serverError(res); }
});

/* GET /api/timetable/substitutions/cover-pdf?date=YYYY-MM-DD
   Generates a printable A4 landscape PDF cover sheet for the given date.
   Columns: Absent · Lesson · Reason · Subject · Class · Type · Substitutes · Signature */
router.get('/substitutions/cover-pdf', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { date } = req.query;
    if (!date) return res.status(400).json({ error: { code: 'MISSING_PARAMS', message: 'date is required' } });

    const [subs, school] = await Promise.all([
      tenantModel('substitutions', tenantContext(req)).find({ schoolId, date }).sort({ originalTeacherId: 1, period: 1 }).lean(),
      _model('schools').findOne({ id: schoolId }).lean(),
    ]);

    let PDFDocument;
    try { PDFDocument = require('pdfkit'); }
    catch { return res.status(501).json({ error: 'pdfkit not installed. Run: npm install pdfkit' }); }

    const schoolName    = sanitisePdfStr(school?.name ?? 'School');
    const schoolAddress = sanitisePdfStr([school?.address, school?.town ?? school?.city, school?.country].filter(Boolean).join(' · '));

    const dateLabel = (() => {
      try {
        return new Date(date + 'T12:00:00').toLocaleDateString('en-GB', {
          weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
        }).toUpperCase();
      } catch { return date; }
    })();

    // Absent teacher intro line: "Ms Ruth (1, 2, 3), Mr Kamau (4, 5)"
    const teacherPeriods = {};
    subs.forEach(s => {
      if (!teacherPeriods[s.originalTeacherId]) teacherPeriods[s.originalTeacherId] = { name: s.originalTeacherName, periods: new Set() };
      teacherPeriods[s.originalTeacherId].periods.add(String(s.period));
    });
    const absentLine = Object.values(teacherPeriods)
      .map(({ name, periods }) => `${name} (${[...periods].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join(', ')})`)
      .join(', ');

    const REASON_LABELS = {
      sick: 'Sick', urgent_issue: 'Urgent issue', emergency: 'Emergency',
      professional_development: 'PD', personal: 'Personal',
      bereavement: 'Bereavement', other: 'Other',
    };
    const TYPE_LABELS = { teaching: 'Teaching', supervision: 'Supervision', cover: 'Cover' };

    // A4 landscape
    const doc     = new PDFDocument({ margin: 40, size: 'A4', layout: 'landscape' });
    const buffers = [];
    doc.on('data', chunk => buffers.push(chunk));
    doc.on('end', () => {
      const pdf = Buffer.concat(buffers);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="cover-sheet-${date}.pdf"`);
      res.setHeader('Content-Length', pdf.length);
      res.send(pdf);
    });

    const pageW    = doc.page.width;   // ~841pt for A4 landscape
    const pageH    = doc.page.height;  // ~595pt
    const margin   = 40;
    const contentW = pageW - margin * 2;

    // ── Header ─────────────────────────────────────────────────────
    let y = margin;
    doc.font('Helvetica-Bold').fontSize(15).fillColor('#000')
      .text(schoolName, margin, y, { width: contentW, align: 'center' });
    y = doc.y;
    if (schoolAddress) {
      doc.font('Helvetica').fontSize(8.5).fillColor('#555')
        .text(schoolAddress, margin, y, { width: contentW, align: 'center' });
      y = doc.y;
    }
    y += 5;
    doc.moveTo(margin, y).lineTo(pageW - margin, y).strokeColor('#cccccc').lineWidth(0.5).stroke();
    y += 8;

    // ── Title ──────────────────────────────────────────────────────
    doc.font('Helvetica-Bold').fontSize(13).fillColor('#000')
      .text('TEACHING LESSON SUBSTITUTIONS', margin, y, { width: contentW, align: 'center' });
    y = doc.y + 1;
    doc.font('Helvetica').fontSize(9.5).fillColor('#333')
      .text(dateLabel, margin, y, { width: contentW, align: 'center' });
    y = doc.y + 5;

    if (absentLine) {
      doc.font('Helvetica').fontSize(8.5).fillColor('#444')
        .text(`Unfortunately, the following teachers will not teach today: ${absentLine}`, margin, y, { width: contentW });
      y = doc.y + 6;
    } else {
      y += 4;
    }

    // ── Table ──────────────────────────────────────────────────────
    const ROW_H  = 24;
    const HEAD_H = 26;

    // Column widths sum to ~762pt to fill contentW (~762pt at A4 landscape)
    const cols = [
      { label: 'ABSENT',      w: 118 },
      { label: 'LESSON',      w: 50  },
      { label: 'REASON',      w: 80  },
      { label: 'SUBJECT',     w: 80  },
      { label: 'CLASS',       w: 72  },
      { label: 'TYPE',        w: 72  },
      { label: 'SUBSTITUTES', w: 128 },
      { label: 'SIGNATURE',   w: 162 },
    ];
    let cx = margin;
    cols.forEach(c => { c.x = cx; cx += c.w; });

    const tableTop = y;

    // Header row
    doc.rect(margin, tableTop, contentW, HEAD_H).fillColor('#1e293b').fill();
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7.5);
    cols.forEach(c => {
      doc.text(c.label, c.x + 5, tableTop + 9, { width: c.w - 10, lineBreak: false });
    });

    if (subs.length === 0) {
      doc.rect(margin, tableTop + HEAD_H, contentW, 40).fillColor('#f9fafb').fill();
      doc.font('Helvetica').fontSize(9).fillColor('#9ca3af')
        .text('No substitution records for this date.', margin, tableTop + HEAD_H + 14, { width: contentW, align: 'center' });
    } else {
      // Group rows by teacher so the Absent cell can visually span the group
      const groups = [];
      const groupIdx = {};
      subs.forEach(s => {
        const key = s.originalTeacherId;
        if (groupIdx[key] === undefined) { groupIdx[key] = groups.length; groups.push({ name: s.originalTeacherName, rows: [] }); }
        groups[groupIdx[key]].rows.push(s);
      });

      let ry = tableTop + HEAD_H;

      groups.forEach((group, gi) => {
        const groupStartY = ry;

        group.rows.forEach((s, ri) => {
          const bg = (gi + ri) % 2 === 0 ? '#f8fafc' : '#ffffff';
          // Row background (cols 1–7; col 0 overdrawn per-group below)
          doc.rect(cols[1].x, ry, contentW - cols[0].w, ROW_H).fillColor(bg).fill();

          // Lesson
          doc.font('Helvetica-Bold').fontSize(9).fillColor('#1e293b')
            .text(String(s.period), cols[1].x + 5, ry + 6, { width: cols[1].w - 10, lineBreak: false });
          if (s.startTime) {
            doc.font('Helvetica').fontSize(7).fillColor('#6b7280')
              .text(s.startTime, cols[1].x + 5, ry + 15, { width: cols[1].w - 10, lineBreak: false });
          }
          // Reason
          doc.font('Helvetica').fontSize(8.5).fillColor('#374151')
            .text(REASON_LABELS[s.reason] ?? s.reason ?? '—', cols[2].x + 5, ry + 8, { width: cols[2].w - 10, lineBreak: false });
          // Subject
          doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#1e293b')
            .text(s.subject || '—', cols[3].x + 5, ry + 8, { width: cols[3].w - 10, lineBreak: false });
          // Class
          doc.font('Helvetica').fontSize(8.5).fillColor('#374151')
            .text(s.className || s.classId || '—', cols[4].x + 5, ry + 8, { width: cols[4].w - 10, lineBreak: false });
          // Type
          const typeRaw = s.type;
          const typeLabel = TYPE_LABELS[typeRaw] ?? (typeRaw ? typeRaw.charAt(0).toUpperCase() + typeRaw.slice(1) : 'Supervision');
          doc.font('Helvetica').fontSize(8.5).fillColor('#374151')
            .text(typeLabel, cols[5].x + 5, ry + 8, { width: cols[5].w - 10, lineBreak: false });
          // Substitutes
          const hasSub = !!s.substituteTeacherName;
          doc.font('Helvetica-Bold').fontSize(8.5).fillColor(hasSub ? '#059669' : '#b45309')
            .text(s.substituteTeacherName || 'UNCOVERED', cols[6].x + 5, ry + 8, { width: cols[6].w - 10, lineBreak: false });
          // Signature line
          doc.moveTo(cols[7].x + 10, ry + ROW_H - 6)
            .lineTo(cols[7].x + cols[7].w - 10, ry + ROW_H - 6)
            .strokeColor('#d1d5db').lineWidth(0.5).stroke();

          ry += ROW_H;
        });

        // Absent cell — spans the full group height (drawn after rows so it sits on top)
        const spanH = group.rows.length * ROW_H;
        doc.rect(cols[0].x, groupStartY, cols[0].w, spanH).fillColor('#fef2f2').fill();
        const nameY = groupStartY + Math.max(7, (spanH - 10) / 2);
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#7f1d1d')
          .text(group.name, cols[0].x + 5, nameY, { width: cols[0].w - 10, lineBreak: false });
      });

      // Grid lines
      const tableH = HEAD_H + subs.length * ROW_H;
      doc.strokeColor('#e2e8f0').lineWidth(0.5);
      doc.rect(margin, tableTop, contentW, tableH).stroke();
      cols.slice(1).forEach(c => {
        doc.moveTo(c.x, tableTop).lineTo(c.x, tableTop + tableH).stroke();
      });
      for (let r = 0; r <= subs.length; r++) {
        const ly = tableTop + HEAD_H + r * ROW_H;
        doc.moveTo(margin, ly).lineTo(pageW - margin, ly).stroke();
      }
    }

    // ── Footer ─────────────────────────────────────────────────────
    const printedAt = new Date().toLocaleDateString('en-GB') + ' ' + new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    doc.font('Helvetica').fontSize(7).fillColor('#aaaaaa')
      .text(`${schoolName}  ·  Printed: ${printedAt}  ·  Msingi Platform`, margin, pageH - margin - 10, { width: contentW, align: 'center' });

    doc.end();
  } catch (err) {
    console.error('[substitutions GET /cover-pdf]', err);
    return E.serverError(res);
  }
});

/* POST /api/timetable/substitutions/absent
   Given a teacherId + date, fetches all their slots for that day
   and creates substitution records (status: uncovered) for each.
   Idempotent — skips periods that already have records.           */
router.post('/substitutions/absent', authMiddleware, PLAN, MODGATE, timetableManageAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { teacherId, date, reason = 'sick', notes = '' } = req.body;

    if (!teacherId || !date) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION', message: 'teacherId and date are required' } });
    }

    const DAY_NAMES = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const dayOfWeek = DAY_NAMES[new Date(date + 'T00:00:00').getDay()];
    // The school's own working days (Days & rules), not a fixed Mon–Fri (v5.270.0).
    const { workingDays } = await getTimetableSettings(schoolId);
    if (!workingDays.includes(dayOfWeek)) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION', message: `Substitutions only apply on the school's working days (${workingDays.map(d => d.slice(0, 3)).join(', ')}).` } });
    }

    // Resolve teacher profile — accept either teacher profile id (tch_demo_2) OR user id (u_demo_t2)
    const teacher = await tenantModel('teachers', tenantContext(req)).findOne({
      schoolId,
      $or: [{ id: teacherId }, { userId: teacherId }],
    }).lean();

    // Timetable slots may store teacher by userId OR by profile id — search both
    const slotIds = [...new Set([teacherId, teacher?.userId, teacher?.id].filter(Boolean))];

    // All slots this teacher teaches that weekday — as main teacher or co-teacher (v5.270.0).
    // A co-taught lesson still has another teacher in the room, so it needs no cover;
    // only lessons where this teacher is the only teacher do.
    const slots = (await (await publishedReader(schoolId, tenantContext(req))).find({
      schoolId, ...teacherLessonClause(slotIds), day: dayOfWeek, isActive: true,
      type: { $in: ['lesson', 'assembly', 'registration'] },
    }).lean()).filter(s => lessonTeacherIds(s).every(t => slotIds.includes(t)));

    if (!slots.length) {
      return ok(res, { substitutions: [], message: 'No lessons found for this teacher on that day.' });
    }

    // Use userId as the canonical originalTeacherId so it matches slot format
    const canonicalTeacherId = teacher?.userId ?? teacherId;
    const teacherName = teacher
      ? `${teacher.title ?? ''} ${teacher.firstName} ${teacher.lastName}`.trim()
      : teacherId;

    // Skip periods already recorded for this teacher + date (check all possible ID formats)
    const existing = await tenantModel('substitutions', tenantContext(req))
      .find({ schoolId, originalTeacherId: { $in: slotIds }, date }).lean();
    const existingPeriods = new Set(existing.map(s => s.period));

    // One lesson for several classes needs one cover, naming them all (v5.321.0).
    // The first class by id stands for the lesson, so repeating this finds the same one.
    const names = await shared.loadNames(tenantContext(req), schoolId, slots);
    const ordered = [...slots].sort((a, b) => String(a.classId).localeCompare(String(b.classId)));
    const classesOf = s => (s.sharedLessonId ? ordered.filter(o => shared.sameSharedLesson(o, s)) : [s]);
    const coveredShared = new Set(existing.map(s => s.sharedLessonId).filter(Boolean));
    const toCreate = shared.uniqueLessons(ordered)
      .filter(s => !existingPeriods.has(s.period) && !coveredShared.has(s.sharedLessonId))
      .sort((a, b) => String(a.period).localeCompare(String(b.period), undefined, { numeric: true }))
      .map(s => ({
        id:                    uuidv4(),
        schoolId,
        date,
        dayOfWeek,
        period:                s.period,
        startTime:             s.startTime ?? null,
        endTime:               s.endTime   ?? null,
        classId:               s.classId,
        className:             classesOf(s).map(o => o.className || shared.rowLabel(o, names)).join(' + '),
        ...(classesOf(s).length > 1 ? {
          sharedLessonId: s.sharedLessonId,
          classIds:       classesOf(s).map(o => o.classId),
          classPeriods:   classesOf(s).map(o => ({ classId: o.classId, period: o.period })),   // each class's own period key
        } : {}),
        subject:               s.subject   ?? '',
        room:                  s.room      ?? '',
        originalTeacherId:     canonicalTeacherId,
        originalTeacherName:   teacherName,
        substituteTeacherId:   null,
        substituteTeacherName: null,
        reason,
        notes,
        status:    'uncovered',
        createdBy: userId,
        createdAt: new Date().toISOString(),
      }));

    const created = toCreate.length
      ? await tenantModel('substitutions', tenantContext(req)).insertMany(toCreate)
      : [];

    const all = [
      ...existing,
      ...created.map(d => d.toObject ? d.toObject() : d),
    ].sort((a, b) => String(a.period).localeCompare(String(b.period)));

    return ok(res, { substitutions: all, created: created.length, alreadyExisted: existing.length });
  } catch (err) { console.error('[substitutions POST /absent]', err); return E.serverError(res); }
});

/* POST /api/timetable/substitutions/auto-assign
   For every uncovered substitution record on a given date, finds the best
   available teacher (same dept → fewest lessons) and assigns them.
   Tracks assignments within this call to avoid double-booking at same period. */
router.post('/substitutions/auto-assign', authMiddleware, PLAN, MODGATE, timetableManageAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { date } = req.body;
    if (!date) return res.status(400).json({ error: { code: 'MISSING_PARAMS', message: 'date is required' } });

    const DOW = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const day = DOW[new Date(date + 'T12:00:00').getDay()];

    const Sub = tenantModel('substitutions', tenantContext(req));

    const [uncovered, allTeachers, weeklySlots] = await Promise.all([
      Sub.find({ schoolId, date, status: 'uncovered' }).lean(),
      tenantModel('teachers', tenantContext(req)).find({ schoolId, status: 'active' }).lean(),
      (await publishedReader(schoolId, tenantContext(req))).find({ schoolId, isActive: true }).select('teacherId coTeacherIds sharedLessonId day startTime endTime period').lean(),
    ]);

    if (!uncovered.length) return ok(res, { assigned: 0, message: 'No uncovered lessons to assign.' });
    // Never hand a lesson to HR, a driver or a cook (v5.353.0).
    const isTeaching = await loadTeachingCheck(tenantContext(req), schoolId, allTeachers);

    const weeklyLoad = {};
    shared.uniqueLessons(weeklySlots).forEach(s => {
      for (const k of lessonTeacherIds(s)) weeklyLoad[k] = (weeklyLoad[k] || 0) + 1;
    });

    // All absent teacher IDs — they cannot be assigned as substitutes
    const absentIds = new Set(uncovered.map(s => String(s.originalTeacherId)));

    let assigned = 0;
    // Track per-period assignments made THIS call so we don't double-book
    const thisRunByPeriod = {}; // period -> Set<teacherId>

    // Process in period order so earlier periods get first pick
    const sorted = uncovered.slice().sort((a, b) => String(a.period).localeCompare(String(b.period)));

    for (const record of sorted) {
      const p = String(record.period);
      if (!thisRunByPeriod[p]) thisRunByPeriod[p] = new Set();

      // Teachers already teaching at this period on this weekday
      const busySlots = await (await publishedReader(schoolId, tenantContext(req)))
        .find({ schoolId, day, period: p, isActive: true })
        .select('teacherId').lean();
      const busyIds = new Set(busySlots.map(s => String(s.teacherId)).filter(Boolean));

      // Substitutes already covering this period today (DB + this run)
      const dbCovered = await Sub.find({
        schoolId, date, period: p, substituteTeacherId: { $exists: true, $ne: null },
      }).select('substituteTeacherId').lean();
      const coveredIds = new Set([
        ...dbCovered.map(s => String(s.substituteTeacherId)).filter(Boolean),
        ...thisRunByPeriod[p],
      ]);

      const subjLower = (record.subject || '').toLowerCase().trim();

      const candidate = allTeachers
        .filter(isTeaching)
        .map(t => {
          // Use userId as canonical id to match slot teacherId format
          const uid  = String(t.userId ?? '');
          const pid  = String(t.id ?? t._id ?? '');
          const tid  = uid || pid;
          const dept = (t.department || '').toLowerCase();
          const sameDept = !!(subjLower && dept && (
            dept.includes(subjLower.substring(0, 3)) ||
            subjLower.includes(dept.substring(0, 3))
          ));
          const load = (weeklyLoad[uid] ?? 0) + (uid !== pid ? (weeklyLoad[pid] ?? 0) : 0);
          return { id: tid, uid, pid, t, load, sameDept };
        })
        .filter(({ uid, pid }) => {
          const isBusy    = (uid && busyIds.has(uid))    || (pid && busyIds.has(pid));
          const isAbsent  = (uid && absentIds.has(uid))  || (pid && absentIds.has(pid));
          const isCovered = (uid && coveredIds.has(uid)) || (pid && coveredIds.has(pid));
          return (uid || pid) && !isBusy && !isAbsent && !isCovered;
        })
        .sort((a, b) => {
          if (a.sameDept && !b.sameDept) return -1;
          if (!a.sameDept && b.sameDept) return  1;
          return a.load - b.load;
        })[0];

      if (candidate) {
        const t       = candidate.t;
        const subName = [t.title, t.firstName, t.lastName].filter(Boolean).join(' ');
        await Sub.findOneAndUpdate(
          { id: record.id, schoolId },
          { $set: {
            substituteTeacherId:   candidate.id,
            substituteTeacherName: subName,
            status:                'covered',
            updatedBy:             userId,
            updatedAt:             new Date().toISOString(),
          }},
        );
        thisRunByPeriod[p].add(candidate.id);
        assigned++;
      }
    }

    return ok(res, { assigned, total: uncovered.length });
  } catch (err) {
    console.error('[substitutions POST /auto-assign]', err);
    return E.serverError(res);
  }
});

/* PUT /api/timetable/substitutions/:id — assign substitute or update status */
router.put('/substitutions/:id', authMiddleware, PLAN, MODGATE, timetableManageAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { substituteTeacherId, notes, status, type } = req.body;

    const update = { updatedBy: userId, updatedAt: new Date().toISOString() };

    if (substituteTeacherId !== undefined) {
      if (substituteTeacherId) {
        // GET /available-teachers (the dropdown this id comes from) returns
        // each candidate's userId as `id` specifically so it matches
        // the `timetable` collection's own teacherId format — but a lookup here that
        // only matched the literal `id` FIELD on the teachers collection
        // (the staff record's own id, a different value from userId) never
        // found the teacher, silently fell back to storing the raw id
        // string as the "name", and printed exactly that on the cover
        // sheet (e.g. "u_demo_t6") instead of a real name. Same dual-form
        // lookup convention used everywhere else a caller might send
        // either identifier (e.g. teaching-assignments.js's POST /).
        const sub = await tenantModel('teachers', tenantContext(req))
          .findOne({ schoolId, $or: [{ userId: substituteTeacherId }, { id: substituteTeacherId }] }).lean();
        update.substituteTeacherId   = substituteTeacherId;
        update.substituteTeacherName = sub
          ? `${sub.title ?? ''} ${sub.firstName} ${sub.lastName}`.trim()
          : substituteTeacherId;
        update.status = 'covered';
      } else {
        update.substituteTeacherId   = null;
        update.substituteTeacherName = null;
        update.status = 'uncovered';
      }
    }
    if (notes  !== undefined) update.notes  = notes;
    if (type   !== undefined) update.type   = type;
    if (status !== undefined && substituteTeacherId === undefined) update.status = status;

    const doc = await tenantModel('substitutions', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { $set: update },
      { new: true }
    ).lean();

    if (!doc) return E.notFound(res, 'Substitution record not found');
    return ok(res, doc);
  } catch (err) { console.error('[substitutions PUT /:id]', err); return E.serverError(res); }
});

/* DELETE /api/timetable/substitutions/:id */
router.delete('/substitutions/:id', authMiddleware, PLAN, MODGATE, timetableManageAccess('delete'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const doc = await tenantModel('substitutions', tenantContext(req)).findOneAndDelete({ id: req.params.id, schoolId });
    if (!doc) return E.notFound(res, 'Substitution record not found');
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) { console.error('[substitutions DELETE /:id]', err); return E.serverError(res); }
});

/* ── GET /api/timetable/versions — publish history ─────────── */
router.get('/versions', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const [versions, state] = await Promise.all([
      tenantModel('timetable_versions', tenantContext(req)).find({ schoolId }).sort({ publishedAt: -1 }).limit(30).lean(),
      getPublishState(schoolId),
    ]);
    // liveVersionId: the version people see now (not simply the newest row —
    // a saved draft backup is newer but never live). canRestore checks that
    // the version's lessons are really still stored, not just the copyKept
    // flag, so the button is never offered for a restore that would fail.
    const stored = new Set(await tenantModel('timetable_published', tenantContext(req))
      .distinct('versionId', { schoolId, versionId: { $in: versions.map(v => v.id) } }));
    return ok(res, {
      versions: versions.map(v => ({
        ...v, kind: v.kind || 'published',
        canRestore: v.copyKept !== false && (stored.has(v.id) || (v.slotCount || 0) === 0),
      })),
      liveVersionId: state.published ? state.publishedVersionId : null,
      keepCopies: ttVersions.KEEP_COPIES,
    });
  } catch (err) { console.error('[timetable GET /versions]', err); return E.serverError(res); }
});

/* ── POST /api/timetable/versions/:id/restore — copy a kept version into the draft (v5.272.0) ──
   Replaces the draft with that version (for a "this year only" version, only that year's
   lessons — other years stay). The whole current draft is saved first as its own
   history entry, so this can be reversed by restoring that entry. Nothing goes live until
   the draft is published. */
router.post('/versions/:id/restore', authMiddleware, PLAN, MODGATE, timetableManageAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const ctx = tenantContext(req);
    const result = await ttVersions.restoreVersion(ctx, schoolId, String(req.params.id), userId);
    if (result.error) return fail(res, result.status === 404 ? 'NOT_FOUND' : 'RESTORE_FAILED', result.error, result.status);
    await markTimetableChanged(schoolId);
    await ttVersions.pruneCopies(ctx, schoolId, (await getPublishState(schoolId)).publishedVersionId);
    return ok(res, result);
  } catch (err) { console.error('[timetable POST /versions/:id/restore]', err); return E.serverError(res); }
});

/* GET /api/timetable/available-teachers?date=YYYY-MM-DD&period=5&subject=MAT
   Returns active teachers who are free at the given period on the date's weekday.
   Excludes: teachers scheduled in master timetable at that period, teachers
   marked absent today, substitutes already covering another slot at that period.
   Sorted: same-department first, then fewest weekly lessons (most available). */
router.get('/available-teachers', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { date, period, subject = '' } = req.query;
    if (!date || !period) {
      return res.status(400).json({ error: { code: 'MISSING_PARAMS', message: 'date and period are required' } });
    }

    const DOW = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const day = DOW[new Date(date + 'T12:00:00').getDay()];

    // Run all lookups in parallel
    const [busySlots, absentSubs, coveredSubs, allTeachers, weeklySlots] = await Promise.all([
      // Teachers scheduled at this period on this weekday (master timetable)
      (await publishedReader(schoolId, tenantContext(req))).find({ schoolId, day, period: String(period), isActive: true })
        .select('teacherId coTeacherIds').lean(),
      // Teachers already marked absent today
      tenantModel('substitutions', tenantContext(req)).find({ schoolId, date })
        .select('originalTeacherId').lean(),
      // Substitutes already covering another slot at this exact period today
      tenantModel('substitutions', tenantContext(req)).find({
        schoolId, date, period: String(period),
        substituteTeacherId: { $exists: true, $ne: null },
      }).select('substituteTeacherId').lean(),
      // All active teachers for this school
      tenantModel('teachers', tenantContext(req)).find({ schoolId, status: 'active' }).lean(),
      // All slots (for weekly load count)
      (await publishedReader(schoolId, tenantContext(req))).find({ schoolId, isActive: true }).select('teacherId sharedLessonId day startTime endTime period').lean(),
    ]);

    // Co-teachers are busy too (v5.270.0).
    const busyIds    = new Set(busySlots.flatMap(s => lessonTeacherIds(s)));
    const absentIds  = new Set(absentSubs.map(s => String(s.originalTeacherId)).filter(Boolean));
    const coveredIds = new Set(coveredSubs.map(s => String(s.substituteTeacherId)).filter(Boolean));

    const weeklyLoad = {};
    shared.uniqueLessons(weeklySlots).forEach(s => {
      if (s.teacherId) {
        const k = String(s.teacherId);
        weeklyLoad[k] = (weeklyLoad[k] || 0) + 1;
      }
    });

    const subjLower = subject.toLowerCase().trim();
    const isTeaching = await loadTeachingCheck(tenantContext(req), schoolId, allTeachers);

    const available = allTeachers
      .filter(t => {
        // Timetable slots store teacherId as userId (u_demo_t2); profiles store userId separately.
        // Check both profile id and userId so exclusions work regardless of which format the slot uses.
        const uid  = String(t.userId ?? '');
        const pid  = String(t.id ?? t._id ?? '');
        const isBusy    = (uid && busyIds.has(uid))    || (pid && busyIds.has(pid));
        const isAbsent  = (uid && absentIds.has(uid))  || (pid && absentIds.has(pid));
        const isCovered = (uid && coveredIds.has(uid)) || (pid && coveredIds.has(pid));
        return (uid || pid) && !isBusy && !isAbsent && !isCovered;
      })
      .map(t => {
        // Use userId as the canonical tid so it matches slot teacherId format for weeklyLoad lookup
        const uid  = String(t.userId ?? '');
        const pid  = String(t.id ?? t._id ?? '');
        const tid  = uid || pid;
        const dept = (t.department || '').toLowerCase();
        // Subject similarity: compare subject against department name
        const sameDepartment = !!(subjLower && dept && (
          dept.includes(subjLower.substring(0, 3)) ||
          subjLower.includes(dept.substring(0, 3))
        ));
        // Weekly load: check both userId and profileId keys
        const load = (weeklyLoad[uid] ?? 0) + (uid !== pid ? (weeklyLoad[pid] ?? 0) : 0);
        return {
          id:             tid,
          firstName:      t.firstName ?? '',
          lastName:       t.lastName  ?? '',
          name:           [t.title, t.firstName, t.lastName].filter(Boolean).join(' '),
          department:     t.department ?? null,
          weeklyLoad:     load,
          sameDepartment,
          teaching:       isTeaching(t),
          suggested:      false,
        };
      })
      .sort((a, b) => {
        // Teachers before other staff, then same dept, then ascending weekly load (most free at top)
        if (a.teaching !== b.teaching) return a.teaching ? -1 : 1;
        if (a.sameDepartment && !b.sameDepartment) return -1;
        if (!a.sameDepartment && b.sameDepartment) return  1;
        return a.weeklyLoad - b.weeklyLoad;
      });

    if (available[0]?.teaching) available[0].suggested = true;

    return ok(res, { available, period, day, date });
  } catch (err) {
    console.error('[timetable GET /available-teachers]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/timetable/:id ───────────────────────────────────── */
router.get('/:id', authMiddleware, PLAN, MODGATE, timetableManageAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const doc = await tenantModel('timetable', tenantContext(req)).findOne({ id: req.params.id, schoolId }).select('-__v').lean();
    if (!doc) return E.notFound(res, 'Timetable slot not found');
    const [out] = await shared.attachShared(tenantContext(req), schoolId, tenantModel('timetable', tenantContext(req)), [doc]);
    return ok(res, out);
  } catch (err) { console.error('[timetable GET /:id]', err); return E.serverError(res); }
});

/* ══════════════════════════════════════════════════════════════
   MUTATION ROUTES
   ══════════════════════════════════════════════════════════════ */

/* ── POST /api/timetable ─ Create slot ──────────────────────── */
router.post('/', authMiddleware, PLAN, MODGATE, timetableManageAccess('create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data: parsed, error } = _validate(SlotWithClassesSchema, req.body);
    if (error) return E.validation(res, error);
    const { withClasses = [], ...data } = parsed;

    const { workingDays } = await getTimetableSettings(schoolId);
    if (!workingDays.includes(data.day)) return E.badRequest(res, notWorkingDayMsg(data.day));

    const roomErr = await _applyRoomLink(schoolId, tenantContext(req), data);
    if (roomErr) return E.notFound(res, roomErr);
    const togetherErr = await _applyTogether(schoolId, tenantContext(req), data);
    if (togetherErr) return E.badRequest(res, togetherErr);

    // Only a subject the class takes can be on its timetable (v5.326.0).
    const curriculum = await loadCurriculum(tenantContext(req), schoolId, [data.classId]);
    if (!(await curriculum.allows(data))) return E.badRequest(res, curriculum.refusal(data));

    // Resolve + stamp the real academic year/term — Academic Year & Term
    // Dependency Map, finding #6. No client sends this today, so this
    // always defaults to the live-resolved current period, same pattern
    // as finance.js/behaviour.js. Also blocks creating a slot explicitly
    // targeting an archived year, if one is ever sent.
    const period = await resolveAcademicPeriod(schoolId, tenantContext(req), { academicYearId: data.academicYearId, termId: data.termId });
    if (period.error) return E.badRequest(res, period.error);
    data.academicYearId = period.academicYearId;
    data.termId          = period.termId;

    // Resolve the section for this class, then auto-populate startTime/endTime
    // from that section's bell schedule so cross-section conflicts can be detected.
    const section = await _sectionForClass(schoolId, data.classId);
    data.section  = section;
    if (!data.startTime) {
      const times = await _resolveSlotTimes(schoolId, section, data.period, data.classId);
      if (!times) return E.badRequest(res, _periodNotInScheduleMsg(data.period));
      data.startTime = times.startTime; data.endTime = times.endTime; data.bellScheduleId = times.bellScheduleId;
    }

    if (withClasses.length) data.sharedLessonId = uuidv4();
    const conflictMsg = await _checkConflicts(schoolId, data);
    if (conflictMsg) return E.conflict(res, conflictMsg);

    // One lesson for several classes (v5.321.0): one row per class, all or nothing.
    if (withClasses.length) {
      const ctx = tenantContext(req);
      const keyOf = await _classKeyFn(schoolId, ctx, [data.classId, ...withClasses.map(w => w.classId)]);
      const keys = [data.classId, ...withClasses.map(w => w.classId)].map(keyOf);
      if (new Set(keys).size !== keys.length) return E.badRequest(res, 'Each class can be in a shared lesson only once. For several streams of one class, choose the streams.');
      const rows = [data];
      for (const w of withClasses) {
        const other = await _rowForClass(schoolId, ctx, data, w);
        if (other.error) return E.badRequest(res, other.error);
        const row = { ...other.row, sharedLessonId: data.sharedLessonId };
        const clash = await _checkConflicts(schoolId, row);
        if (clash) return E.conflict(res, `${other.name}: ${clash}`);
        rows.push(row);
      }
      const docs = rows.map(r => ({ ...r, id: uuidv4(), schoolId, createdBy: userId, updatedBy: userId }));
      const Timetable = tenantModel('timetable', ctx);
      try {
        await Timetable.insertMany(docs);
      } catch (err) {
        await Timetable.deleteMany({ schoolId, sharedLessonId: data.sharedLessonId });
        throw err;
      }
      const [out] = await shared.attachShared(ctx, schoolId, Timetable, [docs[0]]);
      return created(res, out);
    }

    const doc = await tenantModel('timetable', tenantContext(req)).create({
      ...data,
      id:        uuidv4(),
      schoolId,
      createdBy: userId,
      updatedBy: userId,
    });
    return created(res, doc.toObject ? doc.toObject() : doc);
  } catch (err) { console.error('[timetable POST /]', err); return E.serverError(res); }
});

/* ── POST /api/timetable/bulk ─ Bulk replace / populate ─────── */
router.post('/bulk', authMiddleware, PLAN, MODGATE, timetableManageAccess('create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(BulkSlotSchema, req.body);
    if (error) return E.validation(res, error);

    const Timetable = tenantModel('timetable', tenantContext(req));

    const { workingDays } = await getTimetableSettings(schoolId);
    const offDay = data.slots.find(s => !workingDays.includes(s.day));
    if (offDay) return E.badRequest(res, notWorkingDayMsg(offDay.day));

    const curriculum = await loadCurriculum(tenantContext(req), schoolId, data.slots.map(s => s.classId));
    for (const s of data.slots) if (!(await curriculum.allows(s))) return E.badRequest(res, curriculum.refusal(s));

    // Resolve + stamp the real academic year/term on every slot in the
    // batch — Academic Year & Term Dependency Map, finding #6. Resolved
    // once per distinct requested (academicYearId, termId) pair rather
    // than once per slot (bulk payloads run up to 500 slots, and in
    // practice every slot in a batch shares the same period — no client
    // sends per-slot values today).
    const periodCache = new Map();
    async function _resolvedPeriod(academicYearId, termId) {
      const key = `${academicYearId || ''}|${termId || ''}`;
      if (!periodCache.has(key)) {
        periodCache.set(key, await resolveAcademicPeriod(schoolId, tenantContext(req), { academicYearId, termId }));
      }
      return periodCache.get(key);
    }
    for (const s of data.slots) {
      const period = await _resolvedPeriod(s.academicYearId, s.termId);
      if (period.error) return E.badRequest(res, period.error);
      const togetherErr = await _applyTogether(schoolId, tenantContext(req), s);
      if (togetherErr) return E.badRequest(res, togetherErr);
    }

    // Resolve section + times for each slot; cache by classId to avoid N+1
    const sectionCache = {};
    const missingPeriods = [];
    const toInsert = await Promise.all(data.slots.map(async s => {
      if (!sectionCache[s.classId]) {
        sectionCache[s.classId] = await _sectionForClass(schoolId, s.classId);
      }
      const section = sectionCache[s.classId];
      let { startTime, endTime } = s;
      let bellScheduleId = null;
      if (!startTime) {
        const times = await _resolveSlotTimes(schoolId, section, s.period, s.classId);
        if (times) { startTime = times.startTime; endTime = times.endTime; bellScheduleId = times.bellScheduleId; }
        else missingPeriods.push(`Period ${s.period}`);
      }
      const period = await _resolvedPeriod(s.academicYearId, s.termId);
      return {
        ...s, startTime, endTime, bellScheduleId,
        academicYearId: period.academicYearId,
        termId:         period.termId,
        section,
        id:        uuidv4(),
        schoolId,
        createdBy: userId,
        updatedBy: userId,
      };
    }));

    if (missingPeriods.length) {
      return E.badRequest(res, `${[...new Set(missingPeriods)].join(', ')} ${missingPeriods.length > 1 ? 'are' : 'is'} not in the bell schedule of the class being timetabled. Add ${missingPeriods.length > 1 ? 'them' : 'it'} to the schedule, or choose other periods.`);
    }

    // "Replace this class" only ever replaces the class's lessons in the academic year(s) being
    // written — never another year's — and never a locked lesson (v5.265.0). Before, it deleted
    // the class's lessons in every year, including archived ones.
    let replacedIds = [];
    let replaceTargets = [];
    let delFilter = null;
    if (data.replaceClass) {
      const years = [...new Set(toInsert.map(s => s.academicYearId ?? null))];
      delFilter = { schoolId, classId: data.replaceClass, academicYearId: years.length === 1 ? years[0] : { $in: years } };
      if (data.replaceDay) delFilter.day = data.replaceDay;
      const toReplace = await Timetable.find(delFilter).select('id locked sharedLessonId').lean();
      replaceTargets = toReplace.filter(s => !s.locked);
      replacedIds = replaceTargets.map(s => s.id || String(s._id));
    }

    // Clash checks — the same rules as adding a single lesson (v5.265.0; before, a bulk save
    // skipped them). Inside the batch first, then against what is saved, ignoring the lessons
    // this batch replaces. Nothing is written if any lesson clashes.
    // Electives no student takes together may share a period (option blocks, v5.269.1).
    const electiveInfo = await loadElectiveInfo(tenantContext(req), schoolId, [...new Set(toInsert.map(s => s.classId).filter(Boolean))]);
    const clashes = batchConflicts(toInsert, electiveInfo, await loadTeacherKeyOf(tenantContext(req), schoolId)).map(c => ({ index: c.index, message: c.message }));
    for (let i = 0; i < toInsert.length && clashes.length < 20; i++) {
      const msg = await checkConflicts(schoolId, toInsert[i], replacedIds);
      if (msg) clashes.push({ index: i, message: msg });
    }
    if (clashes.length) {
      return fail(res, 'CONFLICT', `${clashes.length} lesson${clashes.length === 1 ? '' : 's'} clash. Nothing was saved.`, 409, { details: clashes.slice(0, 20) });
    }

    // Delete exactly the lessons excluded from the clash check above: by id, or by _id for an
    // old lesson saved without one (otherwise it would stay and sit beside its replacement).
    if (replaceTargets.length) {
      const withId = replaceTargets.filter(s => s.id).map(s => s.id);
      const noId   = replaceTargets.filter(s => !s.id).map(s => s._id);
      await Timetable.deleteMany({ ...delFilter, $or: [{ id: { $in: withId } }, { _id: { $in: noId } }] });
    }
    await Timetable.insertMany(toInsert, { ordered: false });
    // Classes that shared a replaced lesson keep it, as their own lesson (v5.321.0).
    await shared.tidyShared(tenantContext(req), schoolId, replaceTargets.map(s => s.sharedLessonId));
    return ok(res, { created: toInsert.length, replaced: !!data.replaceClass, replacedCount: replacedIds.length }, null, 201);
  } catch (err) { console.error('[timetable POST /bulk]', err); return E.serverError(res); }
});

/* Save an edit of a lesson that is, was, or becomes shared by several classes
   (v5.321.0). Everything is checked before anything is written; if a write
   fails part-way every row is put back as it was. `withClasses` undefined =
   the classes stay the same. Returns { doc } or { error, conflict? }. */
async function _saveSharedEdit(req, { current, others, data, merged, withClasses, schedulingChanged, setIds }) {
  const { schoolId, userId } = req.jwtUser;
  const ctx = tenantContext(req);
  const Timetable = tenantModel('timetable', ctx);
  const targets = withClasses || others.map(o => ({ classId: o.classId, streamId: o.streamId || null, streamIds: o.streamIds || [] }));
  const keyOf = await _classKeyFn(schoolId, ctx, [current.classId, ...targets.map(t => t.classId), ...others.map(o => o.classId)]);
  const keys = [current.classId, ...targets.map(t => t.classId)].map(keyOf);
  if (new Set(keys).size !== keys.length) return { error: 'Each class can be in a shared lesson only once. For several streams of one class, choose the streams.' };

  const subjectChanged = data.subjectId !== undefined && String(data.subjectId || '') !== String(current.subjectId || '');
  const streamKey = x => [...((x.streamIds || []).length ? x.streamIds : [x.streamId].filter(Boolean))].map(String).sort().join('+');
  const updates = [];   // { before, set }
  const inserts = [];
  for (const t of targets) {
    const before = others.find(o => keyOf(o.classId) === keyOf(t.classId)) || null;
    const streamsChanged = !before || streamKey(before) !== streamKey(t);
    const apart = !before || before.day !== merged.day || before.startTime !== merged.startTime || before.endTime !== merged.endTime;
    if (before && !schedulingChanged && !subjectChanged && !streamsChanged && !apart) {
      updates.push({ before, set: _pickDefined(data, SHARED_FIELDS) });
      continue;
    }
    const other = await _rowForClass(schoolId, ctx, merged, t);
    if (other.error) return { error: other.error };
    const row = { ...other.row, sharedLessonId: merged.sharedLessonId };
    if (schedulingChanged || streamsChanged || apart) {
      const clash = await _checkConflicts(schoolId, row, setIds);
      if (clash) return { error: `${other.name}: ${clash}`, conflict: true };
    }
    if (before) updates.push({ before, set: { ...row, classId: before.classId } });
    else inserts.push({ ...row, id: uuidv4(), schoolId, createdBy: userId, updatedBy: userId });
  }
  const kept = new Set(updates.map(u => u.before.id));
  const removed = others.filter(o => !kept.has(o.id));
  const mainSet = { ...data, sharedLessonId: targets.length ? merged.sharedLessonId : null, updatedBy: userId };

  let doc;
  const saved = [];
  try {
    doc = await Timetable.findOneAndUpdate({ id: current.id, schoolId }, mainSet, { new: true, runValidators: false }).lean();
    for (const u of updates) {
      saved.push({ before: u.before, after: await Timetable.findOneAndUpdate({ id: u.before.id, schoolId }, { ...u.set, updatedBy: userId }, { new: true, runValidators: false }).lean() });
    }
    if (inserts.length) await Timetable.insertMany(inserts);
    if (removed.length) await Timetable.deleteMany({ schoolId, id: { $in: removed.map(r => r.id) } });
  } catch (err) {
    console.error('[timetable shared edit] write failed, putting the lesson back:', err.message);
    if (inserts.length) await Timetable.deleteMany({ schoolId, id: { $in: inserts.map(i => i.id) } });
    await Timetable.bulkWrite([current, ...others].map(({ _id, ...was }) => ({ replaceOne: { filter: { schoolId, id: was.id }, replacement: was, upsert: true } })));
    throw err;
  }

  // Each class's families hear about their own lesson; a new teacher hears once, for all the classes.
  const names = await shared.loadNames(ctx, schoolId, [doc, ...saved.map(s => s.after)]);
  const allClasses = [doc, ...saved.map(s => s.after)].map(r => names.className(r.classId)).join(' + ');
  notifyTimetableChange({ ctx, schoolId, before: current, after: doc, teacherClassLabel: allClasses })
    .catch(err => console.error('[timetable] change alert failed:', err.message));
  for (const s of saved) {
    notifyTimetableChange({ ctx, schoolId, before: s.before, after: s.after, familiesOnly: true })
      .catch(err => console.error('[timetable] change alert failed:', err.message));
  }
  const [out] = await shared.attachShared(ctx, schoolId, Timetable, [doc]);
  return { doc: out };
}

/* ── PUT /api/timetable/:id ─ Update slot ───────────────────── */
router.put('/:id', authMiddleware, PLAN, MODGATE, timetableManageAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data: parsed, error } = _validate(patchOf(SlotWithClassesSchema), req.body);
    if (error) return E.validation(res, error);
    const { withClasses, ...data } = parsed;
    delete data.schoolId; delete data.id;

    const roomErr = await _applyRoomLink(schoolId, tenantContext(req), data);
    if (roomErr) return E.notFound(res, roomErr);

    const current = await tenantModel('timetable', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!current) return E.notFound(res, 'Timetable slot not found');

    // Academic Year & Term Dependency Map, finding #6 — unconditional (not
    // just when the request touches academicYearId/termId), matching
    // finance.js's/behaviour.js's fix for the identical gap: an edit that
    // leaves the period untouched must still be blocked if the slot
    // already belongs to an archived year.
    if (await isYearArchived(schoolId, current.academicYearId)) {
      return E.badRequest(res, `Academic year is locked — this timetable slot cannot be edited.`);
    }
    // One lesson for several classes (v5.321.0): the other classes' rows. A change to the
    // lesson (day, time, teacher, room, subject, lock…) is a change for all of them.
    const Timetable = tenantModel('timetable', tenantContext(req));
    const others = current.sharedLessonId
      ? await Timetable.find({ schoolId, sharedLessonId: current.sharedLessonId, id: { $ne: current.id } }).lean()
      : [];
    if (others.length && data.classId !== undefined && data.classId !== current.classId) {
      return E.badRequest(res, 'This lesson is shared by several classes. Add or remove a class instead of changing it to another.');
    }
    // A locked lesson stays where it is until someone unlocks it (v5.265.0). The request that
    // unlocks it may carry other changes too, so the editor can unlock and move in one save.
    if ((current.locked || others.some(o => o.locked)) && data.locked !== false) {
      return E.badRequest(res, 'This lesson is locked. Unlock it first to change it.');
    }
    const togetherErr = await _applyTogether(schoolId, tenantContext(req), data, current);
    if (togetherErr) return E.badRequest(res, togetherErr);
    if (data.day !== undefined && data.day !== current.day) {
      const { workingDays } = await getTimetableSettings(schoolId);
      if (!workingDays.includes(data.day)) return E.badRequest(res, notWorkingDayMsg(data.day));
    }
    if (data.academicYearId !== undefined || data.termId !== undefined) {
      const period = await resolveAcademicPeriod(schoolId, tenantContext(req), {
        academicYearId: data.academicYearId !== undefined ? data.academicYearId : current.academicYearId,
        termId:         data.termId         !== undefined ? data.termId         : current.termId,
      });
      if (period.error) return E.badRequest(res, period.error);
      data.academicYearId = period.academicYearId;
      data.termId          = period.termId;
    }

    const merged = { ...current, ...data };

    // Checked only when the subject or class changes, so an older lesson can still be moved or edited.
    if (['subjectId', 'subject', 'classId'].some(f => data[f] !== undefined && String(data[f] || '') !== String(current[f] || ''))) {
      const curriculum = await loadCurriculum(tenantContext(req), schoolId, [merged.classId]);
      if (!(await curriculum.allows(merged))) return E.badRequest(res, curriculum.refusal(merged));
    }

    // Re-resolve section + times if period or classId changed
    const scheduleChanged = ['classId', 'streamId', 'day', 'period'].some(f => data[f] !== undefined)
      || (!!withClasses?.length && !current.startTime);   // an old lesson saved without times: other classes are matched by time
    if (scheduleChanged) {
      const section = await _sectionForClass(schoolId, merged.classId);
      merged.section = section;
      if (!data.startTime) {
        const times = await _resolveSlotTimes(schoolId, section, merged.period, merged.classId);
        if (times) { merged.startTime = times.startTime; merged.endTime = times.endTime; merged.bellScheduleId = times.bellScheduleId; }
        else if (!merged.startTime) return E.badRequest(res, _periodNotInScheduleMsg(merged.period));
      }
      data.section   = merged.section;
      data.startTime = merged.startTime;
      data.endTime   = merged.endTime;
      if (merged.bellScheduleId !== undefined) data.bellScheduleId = merged.bellScheduleId;
    }

    // Re-check clashes only when something that decides a clash actually changes. The editor
    // re-sends every field on save, so "sent" isn't "changed": before v5.265.0, locking a lesson
    // (or editing its notes) that already sat in an old clash was refused with that clash.
    const _norm = v => (v === undefined || v === null ? '' : String(v));
    const _normList = v => (Array.isArray(v) ? [...v].map(String).sort().join(',') : _norm(v));
    const schedulingChanged = ['classId', 'streamId', 'day', 'period', 'teacherId', 'room', 'roomId']
      .some(f => data[f] !== undefined && _norm(data[f]) !== _norm(current[f]))
      || ['coTeacherIds', 'streamIds'].some(f => data[f] !== undefined && _normList(data[f]) !== _normList(current[f]));
    const sharing = others.length > 0 || (withClasses || []).length > 0;
    if (sharing) merged.sharedLessonId = current.sharedLessonId || uuidv4();
    const setIds = [req.params.id, ...others.map(o => o.id)];
    if (schedulingChanged) {
      const conflictMsg = await _checkConflicts(schoolId, merged, setIds);
      if (conflictMsg) return E.conflict(res, conflictMsg);
    }

    if (sharing) {
      const result = await _saveSharedEdit(req, { current, others, data, merged, withClasses, schedulingChanged, setIds });
      if (result.error) return result.conflict ? E.conflict(res, result.error) : E.badRequest(res, result.error);
      return ok(res, result.doc);
    }

    const doc = await tenantModel('timetable', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { ...data, updatedBy: userId },
      { new: true, runValidators: false },
    ).lean();

    // Families find out about a moved lesson from their child, days later.
    // Fire-and-forget: the slot is already saved, and a notification failure
    // must not turn a successful edit into an error screen.
    notifyTimetableChange({ ctx: tenantContext(req), schoolId, before: current, after: doc })
      .catch(err => console.error('[timetable] change alert failed:', err.message));

    return ok(res, doc);
  } catch (err) { console.error('[timetable PUT /:id]', err); return E.serverError(res); }
});

/* ── DELETE /api/timetable/:id ───────────────────────────────── */
router.delete('/:id', authMiddleware, PLAN, MODGATE, timetableManageAccess('delete'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const Timetable = tenantModel('timetable', tenantContext(req));

    // Academic Year & Term Dependency Map, finding #6 — looked up before
    // deleting (not findOneAndDelete directly) so archival can be checked
    // first, same pattern as finance.js's fee-structure delete.
    const existing = await Timetable.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Timetable slot not found');
    if (await isYearArchived(schoolId, existing.academicYearId)) {
      return E.badRequest(res, `Academic year is locked — this timetable slot cannot be deleted.`);
    }
    if (existing.locked) return E.badRequest(res, 'This lesson is locked. Unlock it first to remove it.');

    // A lesson shared by several classes (v5.321.0): by default only this class
    // leaves it; ?scope=all removes the lesson from every class.
    if (existing.sharedLessonId && req.query.scope === 'all') {
      const set = await Timetable.find({ schoolId, sharedLessonId: existing.sharedLessonId }).select('id locked').lean();
      if (set.some(l => l.locked)) return E.badRequest(res, 'This lesson is locked. Unlock it first to remove it.');
      await Timetable.deleteMany({ schoolId, sharedLessonId: existing.sharedLessonId });
      return ok(res, { id: req.params.id, deleted: true, removed: set.length });
    }

    const doc = await Timetable.findOneAndDelete({ id: req.params.id, schoolId });
    if (!doc) return E.notFound(res, 'Timetable slot not found');
    if (doc.sharedLessonId) await shared.tidyShared(tenantContext(req), schoolId, [doc.sharedLessonId]);
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) { console.error('[timetable DELETE /:id]', err); return E.serverError(res); }
});

module.exports = router;
