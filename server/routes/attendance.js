/* ============================================================
   Msingi — /api/attendance  (Resource Route)
   Server-side RBAC + plan gating + Zod validation
   Paginated with class/date/student/period filters.
   ============================================================ */
const express = require('express');
const { z }   = require('zod');
const { patchOf } = require('../utils/zod-patch');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware }  = require('../middleware/auth');
const { moduleGate }     = require('../middleware/module-gate');
const { rbac, hasExplicitSubGrant } = require('../middleware/rbac');
const { planGate }        = require('../middleware/plan');
const { scopeMiddleware } = require('../middleware/scopeMiddleware');
const ScopeEngine         = require('../utils/scopeEngine');
const { includeUnstamped } = require('../utils/unstamped-records');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { hideLeavers } = require('../utils/student-status');
const { learnerTypesEnabled, isDayOff } = require('../utils/learner-type');
const { isElective, enrolledStudentIds, canTeachElective } = require('../utils/elective-scope');
const { ok, created, paginate, parsePagination, E } = require('../utils/response');
const { _model } = require('../utils/model');
const { notifyGuardiansForStudents } = require('../utils/notify-students');
const email = require('../utils/email');
const { resolvePrimaryContact } = require('../utils/guardian-contact');
const { getWorkflowConfig, saveWorkflowConfig, resolveStep } = require('../utils/workflow-config');
const { dispatchNotification } = require('../utils/notify-dispatch');
const { attendanceRate, COUNTING_STATUSES } = require('../services/student-insights');

const CONFLICT_OFFICER_WORKFLOW_KEY  = 'attendance_conflict_officer';
const ABSENTEE_OFFICER_WORKFLOW_KEY  = 'attendance_absentee_officer';

/* First route migrated to tenantModel() (C4 · ADR-0001). attendance is
   entirely self-contained (one tenant-owned collection; every filter
   already carried schoolId), so this is behavior-identical — but the
   scoping is now structural: a future edit that forgets schoolId can no
   longer leak across schools, because tenantModel injects it and rejects
   any conflicting one. Tenant isolation here is enforced at the data
   accessor, not assumed in the handler. */

const { movedAway } = require('../utils/stream-class-move');

const router = express.Router();
const PLAN   = planGate('attendance');
const MODGATE = moduleGate('attendance');

/* Reported directly 2026-10-26: Mascit Lab Academy's whole-school
   attendance report showed "Unknown class" for every row. Root cause —
   confirmed live: all 15 of that school's class documents have no `id`
   string field at all (they predate the id-field migration and were
   never created through POST /classes or the CSV importer, both of
   which always set one); every student's own `classId` reference uses
   the Mongo `_id` string instead. Every classNameById map in this file
   was built keyed ONLY by `c.id` — for Mascit that key is `undefined`
   on every entry, so the whole map collapses to one bogus key and every
   real classId lookup misses. Dual ID Forms Constraint violation (see
   memory/the same pattern students.js/report-cards.js/teaching-
   assignments.js already apply via their own _entityIdForms) — this
   builds the map keyed by BOTH forms so a lookup works whichever form
   the caller's classId happens to be in, for any school, not just ones
   with a complete `id` field. */
function _classNameMap(classDocs) {
  const map = {};
  for (const c of classDocs) {
    if (c.id) map[c.id] = c.name;
    if (c._id) map[String(c._id)] = c.name;
  }
  return map;
}

/* Is this user the currently-assigned Attendance Conflict Resolver? Reuses
   the same {assigneeType:'role'|'user', assigneeValue} + resolveStep()
   primitive behaviour.js's Behaviour Officer already uses (workflow-config.js)
   — a school picks who resolves a present/absent mismatch (most naturally
   Admissions, since they're the ones who actually call parents) without it
   being hardcoded to any one role key. */
async function _isAttendanceConflictOfficer(schoolId, ctx, userId) {
  if (!userId) return false;
  const cfg = await getWorkflowConfig(ctx, schoolId, CONFLICT_OFFICER_WORKFLOW_KEY);
  const steps = cfg?.steps ?? [];
  for (const step of steps) {
    const candidates = await resolveStep(ctx, schoolId, step);
    if (candidates.some(u => u.id === userId)) return true;
  }
  return false;
}

/* Gate for the conflicts queue and its resolution: the usual Attendance
   floor roles (admin/superadmin/principal/deputy_principal/deputy) always
   pass; the configured Conflict Resolver passes unconditionally, same as
   behaviourAccess() does for the Behaviour Officer; everyone else needs the
   explicit 'attendance__conflicts' grant (hasExplicitSubGrant, no coarse-
   grant fallback) — this reveals cross-class data quality issues school-wide,
   not just a caller's own register, so it stays off by default like 'report'. */
async function _hasAttendanceConflictAccess(req, action = 'read') {
  try {
    const { schoolId, userId, role } = req.jwtUser || {};
    if (ScopeEngine.ATTENDANCE_FLOOR_ROLES.has(role)) return true;
    if (schoolId && userId && await _isAttendanceConflictOfficer(schoolId, tenantContext(req), userId)) {
      return true;
    }
  } catch (err) {
    console.error('[attendance] conflict-officer check failed, falling back to explicit grant check:', err.message);
  }
  return hasExplicitSubGrant(req, 'attendance', 'conflicts', action);
}

function attendanceConflictAccess(action) {
  return async (req, res, next) => {
    if (await _hasAttendanceConflictAccess(req, action)) return next();
    return E.forbidden(res, 'Only admins, principals, deputies, the assigned Attendance Conflict Resolver, or an explicitly granted role can access attendance conflicts.');
  };
}

/* ── Validation ─────────────────────────────────────────────── */
const AttendanceRecordSchema = z.object({
  studentId:  z.string().min(1),
  classId:    z.string().min(1),
  date:       z.string().min(1),          // ISO date string e.g. "2026-05-01"
  period:     z.string().optional(),      // "AM", "PM", "Period 1", etc.
  status:     z.enum(['present', 'absent', 'late', 'authorised_absence', 'excluded', 'holiday']),
  note:       z.string().max(500).optional(),
  markedBy:   z.string().optional(),      // userId of teacher (overridden by JWT)
});

const BulkAttendanceSchema = z.object({
  classId:    z.string().min(1),
  // Narrows this register to one specific stream within the class — a
  // teacher teaching, say, both 3A and 3B has two separate lessons at two
  // separate times and must mark two separate registers, not one merged
  // list. Optional and fully backward-compatible: omitted (a class with no
  // streams, or a caller who intentionally wants the whole merged class)
  // behaves exactly as before this field existed.
  streamId:   z.string().optional(),
  date:       z.string().min(1),
  period:     z.string().optional(),
  // Set for an elective group register (French across streams). Omitted = the class/stream register.
  subjectId:  z.string().optional(),
  // Deliberate office correction of an already-filed register. The mobile app
  // never sends this: once a class's register is filed for a day, the app
  // refuses to file it again and the server refuses too unless this flag says
  // the caller is amending on purpose.
  amend:      z.boolean().optional(),
  records:    z.array(z.object({
    studentId: z.string().min(1),
    status:    z.enum(['present', 'absent', 'late', 'authorised_absence', 'excluded', 'holiday']),
    note:      z.string().max(500).optional(),
  })).min(1).max(200),
});

function _validate(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) return { error: r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) };
  return { data: r.data };
}

/* ── GET /api/attendance ─ Paginated list ───────────────────── */
router.get('/', authMiddleware, PLAN, MODGATE, rbac('attendance', 'read'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };
    if (req.query.classId)    filter.classId   = req.query.classId;
    // A caller narrowing to one specific stream within a multi-stream class
    // (AttendancePage.jsx's stream picker) — ScopeEngine.applyToFilter below
    // already validates this against the caller's own scope.streamIds via
    // its existing streamAware handling (attendance IS streamAware — each
    // record carries its own streamId, stamped from the student at write
    // time), the same mechanism that already narrows classId for a
    // stream-scoped teacher even without this param.
    if (req.query.streamId)   filter.streamId  = req.query.streamId;
    if (req.query.studentId)  filter.studentId = req.query.studentId;
    if (req.query.status)     filter.status    = req.query.status;
    if (req.query.period)     filter.period    = req.query.period;
    // An elective group's register is stored with its subject. The class register
    // (no subjectId) never includes elective records, and an elective register only
    // returns its own records.
    if (req.query.subjectId)  filter.subjectId = req.query.subjectId;
    else                      filter.subjectId = null;

    // Date range support: ?dateFrom=2026-04-01&dateTo=2026-04-30
    if (req.query.date)       filter.date = req.query.date;
    if (req.query.dateFrom || req.query.dateTo) {
      filter.date = {};
      if (req.query.dateFrom) filter.date.$gte = req.query.dateFrom;
      if (req.query.dateTo)   filter.date.$lte = req.query.dateTo;
    }

    // Attendance uses its OWN, narrower floor (resolveAttendanceScope) —
    // not the generic req.scope scopeMiddleware just populated. Several
    // roles (exams_officer, admissions_officer, finance, hr, timetabler,
    // discipline_committee) are 'school'-level for their own module's
    // purposes but have no business seeing every class's daily register
    // just because of that. Never written back onto req.scope, which
    // scopeMiddleware caches per userId::schoolId for every other
    // module's own next call to read as-is.
    const originalScope = req.scope;
    req.scope = await ScopeEngine.resolveAttendanceScope(req);
    ScopeEngine.applyToFilter(req, 'attendance', filter);
    await includeUnstamped(req, filter);   // registers saved before the class had streams
    req.scope = originalScope;

    const Attendance = tenantModel('attendance', tenantContext(req));
    const [docs, total] = await Promise.all([
      Attendance.find(filter)
        .sort({ date: -1, classId: 1 })
        .skip(skip).limit(limit)
        .select('-__v')
        .lean(),
      Attendance.countDocuments(filter)
    ]);

    return ok(res, docs, paginate(page, limit, total));
  } catch (err) {
    console.error('[attendance GET]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/attendance/summary ─ Attendance stats per student ─ */
router.get('/summary', authMiddleware, PLAN, MODGATE, rbac('attendance', 'read'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;

    // Class-register records only: an elective group register is not a day register for the student.
    const filter = { schoolId, subjectId: null };
    if (req.query.classId)   filter.classId   = req.query.classId;
    if (req.query.studentId) filter.studentId = req.query.studentId;
    if (req.query.dateFrom || req.query.dateTo) {
      filter.date = {};
      if (req.query.dateFrom) filter.date.$gte = req.query.dateFrom;
      if (req.query.dateTo)   filter.date.$lte = req.query.dateTo;
    }

    // Attendance's own narrower floor — see GET /'s own comment above.
    const originalScope = req.scope;
    req.scope = await ScopeEngine.resolveAttendanceScope(req);
    ScopeEngine.applyToFilter(req, 'attendance', filter);
    await includeUnstamped(req, filter);   // registers saved before the class had streams
    req.scope = originalScope;

    // No classId/studentId -> one school-wide aggregate (a single object,
    // not an array) for dashboard-style summaries. With either given, keep
    // the existing per-student breakdown (an array, one row per student)
    // used by class/student-scoped consumers (e.g. StudentProfile.jsx).
    // Previously this route 400'd with neither given — the exact shape the
    // Dashboard's own call has always sent, so that widget never resolved.
    const schoolWide = !req.query.classId && !req.query.studentId;
    await hideLeavers(tenantContext(req), schoolId, filter, { dateTo: req.query.dateTo });

    const Attendance = tenantModel('attendance', tenantContext(req));

    if (schoolWide) {
      // ReportsPage.jsx's Attendance tab reads avgRate/daysRecorded/
      // chronicAbsent/byClass — none of which this route ever computed.
      // It has shown "Attendance summary not yet available" for every
      // school regardless of how much real data existed, since this was
      // a genuine field-name/shape mismatch, not a data problem. Fixed
      // additively: the pre-existing {total,present,absent,late,
      // authorised,attendanceRate} shape (relied on by Dashboard.jsx's
      // own attendance widget) is untouched below; these are new fields
      // alongside it, computed in the same $facet pass over the same
      // already-scoped `filter` so this stays one query, not several.
      const [classDocs, facetResult] = await Promise.all([
        tenantModel('classes', tenantContext(req)).find({ schoolId }).select('id name').lean(),
        Attendance.aggregate([
          { $match: filter },
          {
            $facet: {
              overall: [
                {
                  $group: {
                    _id:        null,
                    total:      { $sum: 1 },
                    present:    { $sum: { $cond: [{ $eq: ['$status', 'present'] }, 1, 0] } },
                    absent:     { $sum: { $cond: [{ $eq: ['$status', 'absent'] }, 1, 0] } },
                    late:       { $sum: { $cond: [{ $eq: ['$status', 'late'] }, 1, 0] } },
                    authorised: { $sum: { $cond: [{ $eq: ['$status', 'authorised_absence'] }, 1, 0] } },
                    marked:     { $sum: { $cond: [{ $in: ['$status', COUNTING_STATUSES] }, 1, 0] } },
                  }
                },
              ],
              byClass: [
                {
                  $group: {
                    _id:     '$classId',
                    total:   { $sum: 1 },
                    present: { $sum: { $cond: [{ $eq: ['$status', 'present'] }, 1, 0] } },
                    marked:  { $sum: { $cond: [{ $in: ['$status', COUNTING_STATUSES] }, 1, 0] } },
                  }
                },
              ],
              byStudent: [
                {
                  $group: {
                    _id:     '$studentId',
                    total:   { $sum: 1 },
                    present: { $sum: { $cond: [{ $eq: ['$status', 'present'] }, 1, 0] } },
                    marked:  { $sum: { $cond: [{ $in: ['$status', COUNTING_STATUSES] }, 1, 0] } },
                  }
                },
              ],
              days: [
                { $group: { _id: '$date' } },
              ],
            }
          },
        ]),
      ]);

      const classNameById = _classNameMap(classDocs);
      const facet   = facetResult[0] ?? { overall: [], byClass: [], byStudent: [], days: [] };
      const overall = facet.overall[0] ?? { total: 0, marked: 0, present: 0, absent: 0, late: 0, authorised: 0 };
      /* Rates divide by MARKED statuses (present/late/absent/authorised_absence),
         never by the raw record count: a holiday is not an absence, and a school
         with no register taken has no attendance to report — null, not 0%.
         `total` stays the raw record count for Dashboard.jsx. */
      const marked = Number(overall.marked) || 0;
      // Local name differs from the imported helper on purpose: sharing a
      // name in one module is a footgun waiting for a scope change.
      const ratePct = marked > 0 ? Math.round((overall.present / marked) * 1000) / 10 : null;

      const byClass = Object.fromEntries(
        facet.byClass
          .filter(c => c._id && (Number(c.marked) || 0) > 0) // a record with no classId, or no marked attendance, has no rate to plot
          .map(c => [classNameById[c._id] ?? 'Unknown class', c.present / c.marked])
      );

      // Chronic absence is a per-STUDENT rate over the window, not a
      // per-record count — a student attending 3 days out of 4 (75%) is
      // chronically absent even if the school overall is at 95%.
      const chronicAbsent = facet.byStudent.filter(s => (Number(s.marked) || 0) > 0 && (s.present / s.marked) < 0.8).length;

      return ok(res, {
        ...overall,
        attendanceRate: ratePct,
        avgRate:      marked > 0 ? overall.present / marked : null,
        daysRecorded: facet.days.length,
        chronicAbsent,
        byClass,
      });
    }

    const summary = await Attendance.aggregate([
      { $match: filter },
      {
        $group: {
          _id:        '$studentId',
          total:      { $sum: 1 },
          present:    { $sum: { $cond: [{ $eq: ['$status', 'present'] }, 1, 0] } },
          absent:     { $sum: { $cond: [{ $eq: ['$status', 'absent'] }, 1, 0] } },
          late:       { $sum: { $cond: [{ $eq: ['$status', 'late'] }, 1, 0] } },
          authorised: { $sum: { $cond: [{ $eq: ['$status', 'authorised_absence'] }, 1, 0] } },
          marked:     { $sum: { $cond: [{ $in: ['$status', COUNTING_STATUSES] }, 1, 0] } },
        }
      },
      {
        $addFields: {
          // No marked attendance (e.g. only holidays) => null, never 0%.
          attendanceRate: {
            $cond: [
              { $gt: ['$marked', 0] },
              { $round: [{ $multiply: [{ $divide: ['$present', '$marked'] }, 100] }, 1] },
              null,
            ]
          }
        }
      },
      { $sort: { attendanceRate: 1 } }
    ]);
    return ok(res, summary);
  } catch (err) {
    console.error('[attendance GET /summary]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/attendance/school-report ─ Whole-school, per-class/stream ──
   A distinct, deliberately MORE restrictive view than plain 'attendance:
   read' — a class teacher or subject teacher with ordinary attendance
   access should not automatically see every other class's registers in
   one place. Uses hasExplicitSubGrant (no coarse-grant fallback), same
   reasoning as report-card publishing and mark-submissions review: falling
   back to plain attendance:read would hand this to every teacher the
   moment the 'attendance__report' sub exists, via the SAME role most
   teachers already hold read/create on for their own register-taking. */
router.get('/school-report', authMiddleware, PLAN, MODGATE, rbac('attendance', 'read'), async (req, res) => {
  try {
    const { schoolId, role } = req.jwtUser;
    // Reuses the same floor as every other Attendance route's
    // resolveAttendanceScope (ScopeEngine.ATTENDANCE_FLOOR_ROLES) rather
    // than a second, independently-drifting list — includes 'superadmin'
    // too, though that role already bypasses the outer rbac() gate entirely.
    if (!ScopeEngine.ATTENDANCE_FLOOR_ROLES.has(role) && !(await hasExplicitSubGrant(req, 'attendance', 'report', 'read'))) {
      return E.forbidden(res, 'Only admins, principals, deputies, or explicitly granted roles can view the school-wide attendance report.');
    }

    const date = req.query.date || new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return E.badRequest(res, 'date must be in YYYY-MM-DD format');

    const Students    = tenantModel('students', tenantContext(req));
    const Streams     = tenantModel('streams', tenantContext(req));
    const Classes     = tenantModel('classes', tenantContext(req));
    const Attendance  = tenantModel('attendance', tenantContext(req));

    const [classDocs, streamDocs, rosterAgg, dayAgg] = await Promise.all([
      Classes.find({ schoolId }).select('id name').lean(),
      Streams.find({ schoolId }).select('id name classId').lean(),
      Students.aggregate([
        { $match: { schoolId, status: 'active' } },
        { $group: { _id: { classId: '$classId', streamId: '$streamId' }, roster: { $sum: 1 } } },
      ]),
      Attendance.aggregate([
        { $match: { schoolId, date, subjectId: null } },
        { $group: { _id: { classId: '$classId', streamId: '$streamId', status: '$status' }, count: { $sum: 1 } } },
      ]),
    ]);

    /* Part-timers whose own days do not include this date (v5.322.0) are not
       "unmarked": nobody expected them. One who came anyway and was marked is
       already counted in the day's records, so is left out here. Schools that
       have not switched Regular / part-time on skip this entirely. */
    const schoolDoc = await _model('schools').findOne({ id: schoolId }, { admissionConfig: 1 }).lean();
    const tracksPartTime = learnerTypesEnabled(schoolDoc?.admissionConfig);
    let dayOff = [];
    if (tracksPartTime) {
      const partTimers = await Students.find({ schoolId, status: 'active', learnerType: 'part_time' })
        .select('id classId streamId learnerType partTimeSchedule').lean();
      dayOff = partTimers.filter(s => isDayOff(s, date));
      if (dayOff.length) {
        const seen = new Set(await Attendance.distinct('studentId', { schoolId, date, subjectId: null,
          studentId: { $in: dayOff.map(s => s.id ?? String(s._id)) } }));
        dayOff = dayOff.filter(s => !seen.has(s.id ?? String(s._id)));
      }
    }

    const bucketKey = (classId, streamId) => `${classId}::${streamId ?? ''}`;

    // Seed a bucket for every real (classId, streamId) pair, plus one for
    // any class that has students with no streamId at all (a class never
    // split into streams) — never for a (classId, streamId) pair that has
    // neither a roster nor any attendance recorded, so an empty class
    // doesn't clutter the report.
    const buckets = new Map();
    function bucketFor(classId, streamId) {
      const key = bucketKey(classId, streamId);
      if (!buckets.has(key)) {
        buckets.set(key, {
          classId, streamId: streamId ?? null,
          roster: 0, present: 0, absent: 0, late: 0, authorised_absence: 0, excluded: 0, holiday: 0, notExpected: 0,
        });
      }
      return buckets.get(key);
    }

    for (const row of rosterAgg) {
      const b = bucketFor(row._id.classId, row._id.streamId);
      b.roster += row.roster;
    }
    for (const row of dayAgg) {
      const b = bucketFor(row._id.classId, row._id.streamId);
      if (b[row._id.status] !== undefined) b[row._id.status] += row.count;
    }
    for (const s of dayOff) bucketFor(s.classId, s.streamId).notExpected += 1;

    const classNameById  = _classNameMap(classDocs);
    const streamNameById = Object.fromEntries(streamDocs.map(s => [s.id, s.name]));

    function finalizeRow(b, streamName) {
      /* Two different populations, deliberately:
         - filed  = every student with ANY status (so "unmarked" means "no
                    record at all", not "holiday" or "excluded")
         - marked = the statuses attendance is actually measured on
         The rate divides by marked, never by the roster: a register that
         hasn't been taken is "not recorded", not "everyone absent". */
      const filed   = b.present + b.absent + b.late + b.authorised_absence + b.excluded + b.holiday;
      const unmarked = Math.max(b.roster - filed - b.notExpected, 0);
      const value = attendanceRate({
        present: b.present, late: b.late, absent: b.absent,
        authorisedAbsence: b.authorised_absence,
      });
      return {
        streamId: b.streamId, streamName: streamName ?? null,
        roster: b.roster, present: b.present, absent: b.absent, late: b.late,
        authorisedAbsence: b.authorised_absence,
        marked: value.denominator, filed, unmarked,
        ...(tracksPartTime ? { notExpected: b.notExpected } : {}),
        // Round the ratio once, from the counts — never the helper's
        // already-rounded 1-dp rate (on the 0-100 scale), which would round
        // twice (82.45 -> 82.5 -> 83 instead of 82).
        rate: value.denominator > 0 ? Math.round((value.present / value.denominator) * 100) : null,
      };
    }

    const byClass = new Map();
    for (const b of buckets.values()) {
      if (!byClass.has(b.classId)) byClass.set(b.classId, []);
      const streamName = b.streamId ? (streamNameById[b.streamId] ?? 'Unknown stream') : 'Unassigned to a stream';
      byClass.get(b.classId).push(finalizeRow(b, streamName));
    }

    const classes = [...byClass.entries()].map(([classId, streams]) => {
      const roster  = streams.reduce((s, r) => s + r.roster, 0);
      const present = streams.reduce((s, r) => s + r.present, 0);
      const marked  = streams.reduce((s, r) => s + r.marked, 0);
      const rate    = marked > 0 ? Math.round((present / marked) * 100) : null;
      return {
        classId, className: classNameById[classId] ?? 'Unknown class',
        roster, present, marked,
        filed: streams.reduce((s, r) => s + r.filed, 0), rate,
        ...(tracksPartTime ? { notExpected: streams.reduce((s, r) => s + r.notExpected, 0) } : {}),
        streams: streams.sort((a, b) => (a.streamName ?? '').localeCompare(b.streamName ?? '')),
      };
    }).sort((a, b) => a.className.localeCompare(b.className));

    const schoolRoster  = classes.reduce((s, c) => s + c.roster, 0);
    const schoolPresent = classes.reduce((s, c) => s + c.present, 0);
    const schoolMarked  = classes.reduce((s, c) => s + c.marked, 0);
    const schoolWide = {
      roster: schoolRoster,
      present: schoolPresent,
      marked: schoolMarked,
      filed: classes.reduce((s, c) => s + c.filed, 0),
      ...(tracksPartTime ? { notExpected: classes.reduce((s, c) => s + c.notExpected, 0) } : {}),
      rate: schoolMarked > 0 ? Math.round((schoolPresent / schoolMarked) * 100) : null,
    };

    return ok(res, { date, schoolWide, classes });
  } catch (err) {
    console.error('[attendance GET /school-report]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/attendance/absentees ─ Real per-student absentee list ──
   Distinct from /school-report above: that route is deliberately
   aggregate-only (counts per class/stream, never a studentId). Raised
   directly — Admissions (and anyone else with access) could only ever
   see "N absent in this stream," never WHO, even though Admissions is
   who's actually expected to call the parent. This returns real
   identities plus each student's resolved guardian contact (the same
   primaryContact-derivation guardian-contact.js already uses for
   birthday emails and the legacy parent-portal path), so the person
   reading this can act on it immediately instead of going to look the
   student up separately. Same restrictive floor as /school-report —
   hasExplicitSubGrant, no coarse-grant fallback — since this is more
   sensitive than the aggregate view, not less. */
router.get('/absentees', authMiddleware, PLAN, MODGATE, rbac('attendance', 'read'), async (req, res) => {
  try {
    const { schoolId, role } = req.jwtUser;
    if (!ScopeEngine.ATTENDANCE_FLOOR_ROLES.has(role) && !(await hasExplicitSubGrant(req, 'attendance', 'absentees', 'read'))) {
      return E.forbidden(res, 'Only admins, principals, deputies, or explicitly granted roles can view absent students\' contact details.');
    }

    const date = req.query.date || new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return E.badRequest(res, 'date must be in YYYY-MM-DD format');

    const ctx = tenantContext(req);
    const filter = { schoolId, date, status: 'absent', subjectId: null };
    if (req.query.classId)  filter.classId  = req.query.classId;
    if (req.query.streamId) filter.streamId = req.query.streamId;
    await hideLeavers(ctx, schoolId, filter, { dateTo: date });   // a list of families to call

    const records = await tenantModel('attendance', ctx).find(filter).sort({ classId: 1 }).limit(1000).lean();
    if (!records.length) return ok(res, { date, count: 0, absentees: [] });

    const studentIds = [...new Set(records.map(r => r.studentId))];
    const [students, classDocs, streamDocs] = await Promise.all([
      tenantModel('students', ctx).find({ schoolId, id: { $in: studentIds } })
        .select('id firstName lastName admissionNumber classId streamId primaryContact motherName motherEmail motherPhone fatherName fatherEmail fatherPhone')
        .lean(),
      tenantModel('classes', ctx).find({ schoolId }).select('id name').lean(),
      tenantModel('streams', ctx).find({ schoolId }).select('id name').lean(),
    ]);
    const studentById    = Object.fromEntries(students.map(s => [s.id, s]));
    const classNameById  = _classNameMap(classDocs);
    const streamNameById = Object.fromEntries(streamDocs.map(s => [s.id, s.name]));

    const absentees = records.map(r => {
      const s = studentById[r.studentId];
      const streamId = r.streamId ?? s?.streamId ?? null;
      return {
        studentId: r.studentId,
        studentName: s ? `${s.firstName} ${s.lastName}` : r.studentId,
        admissionNumber: s?.admissionNumber ?? null,
        classId: r.classId, className: classNameById[r.classId] ?? r.classId,
        streamId, streamName: streamId ? (streamNameById[streamId] ?? null) : null,
        period: r.period ?? null,
        note: r.note ?? '',
        guardian: s ? resolvePrimaryContact(s) : null,
      };
    }).sort((a, b) => a.studentName.localeCompare(b.studentName));

    return ok(res, { date, count: absentees.length, absentees });
  } catch (err) {
    console.error('[attendance GET /absentees]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   ATTENDANCE CONFLICTS — a student marked ABSENT in one class and
   PRESENT in another, same day. Raised directly: "I need the system to
   alert them if one student has been marked absent in one class, and
   present in one class, it has to flag the admission officer who will
   resolve by giving a reason for records." Detection runs after every
   write (see _checkAttendanceConflict, called from POST / and POST
   /bulk below) rather than as an on-demand scan, so the flag/notify is
   immediate, not something someone has to think to go check for.
   ══════════════════════════════════════════════════════════════ */

/* ── GET /api/attendance/conflicts ─ Open (or resolved) conflict queue ── */
router.get('/conflicts', authMiddleware, PLAN, MODGATE, attendanceConflictAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const status = ['open', 'resolved'].includes(req.query.status) ? req.query.status : 'open';
    const docs = await tenantModel('attendance_conflicts', tenantContext(req))
      .find(status === 'open' ? await hideLeavers(tenantContext(req), schoolId, { schoolId, status }) : { schoolId, status })
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();
    return ok(res, docs);
  } catch (err) {
    console.error('[attendance GET /conflicts]', err);
    return E.serverError(res);
  }
});

/* ── PUT /api/attendance/conflicts/:id/resolve ─ Resolve with a reason ── */
router.put('/conflicts/:id/resolve', authMiddleware, PLAN, MODGATE, attendanceConflictAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const reason = (req.body?.reason || '').trim();
    if (!reason) return E.badRequest(res, 'A reason is required to resolve an attendance conflict.');

    const doc = await tenantModel('attendance_conflicts', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId, status: 'open' },
      { status: 'resolved', reason, resolvedBy: userId, resolvedAt: new Date().toISOString() },
      { new: true }
    ).lean();
    if (!doc) return E.notFound(res, 'Open attendance conflict not found');
    return ok(res, doc);
  } catch (err) {
    console.error('[attendance PUT /conflicts/:id/resolve]', err);
    return E.serverError(res);
  }
});

/* ── GET/PUT /api/attendance/conflict-officer-config — who resolves ──
   Mirrors behaviour.js's officer-config exactly: read is open to anyone
   with conflicts access (just to display who's assigned); write is
   admin/superadmin only — deliberately NOT gated by attendanceConflict
   Access(), since reassigning who resolves this is a governance action,
   not an ordinary attendance:update, and an already-assigned resolver
   reassigning themself (or someone else) without admin oversight would
   be a privilege-escalation path this guards against. */
/* GET /conflict-officer-config/probe — one boolean for the UI.
   AttendancePage needs to know whether to show the Conflicts tab for a
   teacher who is not a floor role. It used to call the real config
   endpoint and treat the expected 403 as "no access", which put ~100
   authorization probes into the 4xx error table every day. This endpoint
   returns the same decision as 200 { allowed } and exposes no config. */
router.get('/conflict-officer-config/probe', authMiddleware, PLAN, MODGATE, async (req, res) => {
  // rbac: intentionally ungated — any authenticated caller gets { allowed };
  // the real decision is _hasAttendanceConflictAccess. A 403 here would
  // restore the daily 4xx noise this probe exists to prevent.
  try {
    const allowed = await _hasAttendanceConflictAccess(req, 'read');
    return ok(res, { allowed });
  } catch (err) {
    console.error('[attendance/conflict-officer-config probe]', err);
    return E.serverError(res);
  }
});

router.get('/conflict-officer-config', authMiddleware, PLAN, MODGATE, attendanceConflictAccess('read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const cfg = await getWorkflowConfig(tenantContext(req), schoolId, CONFLICT_OFFICER_WORKFLOW_KEY);
    return ok(res, { steps: cfg?.steps ?? [] });
  } catch (err) {
    console.error('[attendance/conflict-officer-config GET]', err);
    return E.serverError(res);
  }
});

router.put('/conflict-officer-config', authMiddleware, PLAN, MODGATE, async (req, res) => { // rbac: manual admin/superadmin check below, not attendanceConflictAccess() — see comment above
  try {
    const { schoolId, userId, role } = req.jwtUser;
    if (!['superadmin', 'admin'].includes(role)) {
      return E.forbidden(res, 'Admin access required to assign the Attendance Conflict Resolver');
    }
    const steps = Array.isArray(req.body?.steps) ? req.body.steps : [];
    const doc = await saveWorkflowConfig(tenantContext(req), schoolId, CONFLICT_OFFICER_WORKFLOW_KEY, { steps }, userId, 0);
    return ok(res, { steps: doc.steps });
  } catch (err) {
    if (err.statusCode === 400) return E.badRequest(res, err.message);
    console.error('[attendance/conflict-officer-config PUT]', err);
    return E.serverError(res);
  }
});

/* ── GET/PUT /api/attendance/absentee-officer-config — who gets the
   real-time "student marked absent" staff alert. Same shape and same
   admin-only-write reasoning as conflict-officer-config just above —
   read is open to anyone who could plausibly need to see who's assigned
   (floor roles or the explicit absentees grant); write is admin/
   superadmin only, since reassigning it is a governance action. */
router.get('/absentee-officer-config', authMiddleware, PLAN, MODGATE, async (req, res) => {
  try {
    const { schoolId, role } = req.jwtUser;
    if (!ScopeEngine.ATTENDANCE_FLOOR_ROLES.has(role) && !(await hasExplicitSubGrant(req, 'attendance', 'absentees', 'read'))) {
      return E.forbidden(res, 'Only admins, principals, deputies, or explicitly granted roles can view this assignment.');
    }
    const cfg = await getWorkflowConfig(tenantContext(req), schoolId, ABSENTEE_OFFICER_WORKFLOW_KEY);
    return ok(res, { steps: cfg?.steps ?? [] });
  } catch (err) {
    console.error('[attendance/absentee-officer-config GET]', err);
    return E.serverError(res);
  }
});

router.put('/absentee-officer-config', authMiddleware, PLAN, MODGATE, async (req, res) => { // rbac: manual admin/superadmin check, same reasoning as conflict-officer-config
  try {
    const { schoolId, userId, role } = req.jwtUser;
    if (!['superadmin', 'admin'].includes(role)) {
      return E.forbidden(res, 'Admin access required to assign the Absentee Alert Recipient');
    }
    const steps = Array.isArray(req.body?.steps) ? req.body.steps : [];
    const doc = await saveWorkflowConfig(tenantContext(req), schoolId, ABSENTEE_OFFICER_WORKFLOW_KEY, { steps }, userId, 0);
    return ok(res, { steps: doc.steps });
  } catch (err) {
    if (err.statusCode === 400) return E.badRequest(res, err.message);
    console.error('[attendance/absentee-officer-config PUT]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/attendance/:id ─────────────────────────────────── */
router.get('/:id', authMiddleware, PLAN, MODGATE, rbac('attendance', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const Attendance = tenantModel('attendance', tenantContext(req));
    const doc = await Attendance.findOne({ id: req.params.id, schoolId }).select('-__v').lean();
    if (!doc) return E.notFound(res, 'Attendance record not found');

    // Previously had no scope check at all — unlike GET / and GET /summary,
    // a caller who obtained a valid record id for a class/stream outside
    // their own scope could fetch it directly.
    const originalScope = req.scope;
    req.scope = await ScopeEngine.resolveAttendanceScope(req);
    const inScope = ScopeEngine.isClassInScope(req, 'attendance', doc.classId, doc.streamId);
    req.scope = originalScope;
    if (!inScope) {
      return E.forbidden(res, 'This record is not in your assigned scope.');
    }

    return ok(res, doc);
  } catch (err) {
    console.error('[attendance GET/:id]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/attendance ─ Single record ───────────────────── */
router.post('/', authMiddleware, PLAN, MODGATE, rbac('attendance', 'create'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(AttendanceRecordSchema, req.body);
    if (error) return E.validation(res, error);

    // Resolve the student once — needed both to stream-scope the write
    // (a teacher whose only grant here is a compulsory subject in ONE
    // stream — see teaching-assignments.js — never appears in classIds at
    // all, so the classId-only check below would wrongly deny them their
    // own stream's attendance) and to denormalize streamId onto the
    // record itself, the same way classId already is, so later reads can
    // be scoped the same way (see scopeEngine.js's streamAware modules).
    const student = await tenantModel('students', tenantContext(req))
      .findOne({ schoolId, id: data.studentId }).select('streamId').lean();

    const gone = await movedAway(tenantContext(req), [data]);
    if (gone) return E.conflict(res, gone);

    // Scope was previously only enforced on the GET list — a scoped
    // ('assigned') account could mark attendance for any class in the
    // school via this route regardless of what teaching_assignments says,
    // since the classes dropdown that feeds this form isn't scoped either.
    // This is the authoritative check; the dropdown itself is unchanged.
    // Uses Attendance's own narrower floor (resolveAttendanceScope) —
    // never written back onto req.scope.
    const originalScope = req.scope;
    req.scope = await ScopeEngine.resolveAttendanceScope(req);
    const inScope = ScopeEngine.isClassInScope(req, 'attendance', data.classId, student?.streamId);
    req.scope = originalScope;
    if (!inScope) {
      return E.forbidden(res, 'This class is not in your assigned scope.');
    }

    const Attendance = tenantModel('attendance', tenantContext(req));

    // Upsert: replace if same student/date/CLASS/period already exists.
    // classId was missing here (present in the bulk route's own filter
    // below) — a student marked absent for one class then, later the same
    // day, marked present for a DIFFERENT class via this single-record
    // route (both calls omitting period, the common case) collapsed onto
    // the SAME document: the second write silently overwrote the first
    // instead of creating its own record, which also erased the very
    // cross-class inconsistency this route's own conflict check below
    // exists to catch. Found while building that check.
    const filter = {
      schoolId,
      studentId: data.studentId,
      date:      data.date,
      classId:   data.classId,
      ...(data.period ? { period: data.period } : {})
    };

    const doc = await Attendance.findOneAndUpdate(
      filter,
      { ...data, streamId: student?.streamId ?? null, schoolId, markedBy: userId, updatedBy: userId, $setOnInsert: { id: uuidv4(), createdBy: userId } },
      { upsert: true, new: true, runValidators: false }
    ).lean();

    if (doc.status === 'absent') {
      _notifyAbsences(req, [{ studentId: doc.studentId, date: doc.date }]).catch(err => console.error('[attendance/absence notify]', err));
      _notifyAbsenteeOfficer(req, [{ studentId: doc.studentId, date: doc.date }]).catch(err => console.error('[attendance/absentee-officer notify]', err));
    }
    if (doc.status === 'absent' || doc.status === 'present') {
      _checkAttendanceConflict(req, doc.studentId, doc.date).catch(err => console.error('[attendance/conflict-check]', err));
    }

    return created(res, doc);
  } catch (err) {
    console.error('[attendance POST]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/attendance/bulk ─ Mark whole class at once ───── */
router.post('/bulk', authMiddleware, PLAN, MODGATE, rbac('attendance', 'create'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(BulkAttendanceSchema, req.body);
    if (error) return E.validation(res, error);

    const { classId, streamId, date, period, records, subjectId } = data;

    // A register opened before this stream became its own class.
    const gone = await movedAway(tenantContext(req), records.map(r => ({ studentId: r.studentId, classId, date })));
    if (gone) return E.conflict(res, gone);

    if (subjectId) {
      // Elective group register: one roster across streams, enrolled students only, and the
      // caller must teach this elective. There is no stream to check against.
      if (!(await isElective(req, classId, subjectId))) {
        return E.badRequest(res, 'This subject is not an elective for this class — take its register by class or stream.');
      }
      if (streamId) return E.badRequest(res, 'An elective register has no stream.');
      if (!(await canTeachElective(req, classId, subjectId))) {
        return E.forbidden(res, 'You are not assigned to teach this elective in this class.');
      }
      const enrolled = await enrolledStudentIds(req, subjectId);
      const outsiders = records.filter(r => !enrolled.has(r.studentId));
      if (outsiders.length) {
        return E.badRequest(res, `${outsiders.length} student(s) in this register are not enrolled in this elective.`);
      }
      const electiveOps = records.map(r => ({
        updateOne: {
          filter: { schoolId, studentId: r.studentId, date, classId, subjectId, ...(period ? { period } : {}) },
          update: {
            $set:         { status: r.status, note: r.note || '', streamId: null, subjectId, markedBy: userId, updatedBy: userId, classId, date, ...(period ? { period } : {}), schoolId },
            $setOnInsert: { id: uuidv4(), createdBy: userId },
          },
          upsert: true,
        },
      }));
      const electiveResult = await tenantModel('attendance', tenantContext(req)).bulkWrite(electiveOps, { ordered: false });
      // Guardians hear about an elective absence exactly as they do a class absence.
      const electiveAbsentees = records.filter(r => r.status === 'absent').map(r => ({ studentId: r.studentId, date }));
      if (electiveAbsentees.length) {
        _notifyAbsences(req, electiveAbsentees).catch(err => console.error('[attendance/elective absence notify]', err));
        _notifyAbsenteeOfficer(req, electiveAbsentees).catch(err => console.error('[attendance/elective absentee-officer notify]', err));
      }
      return ok(res, { upserted: electiveResult.upsertedCount, modified: electiveResult.modifiedCount, total: records.length, skipped: 0 }, null, 201);
    }

    // Attendance's own narrower floor (resolveAttendanceScope) for every
    // scope check in this route only — restored immediately after, never
    // written back onto req.scope.
    const originalScope = req.scope;
    req.scope = await ScopeEngine.resolveAttendanceScope(req);

    const wholeClassGrant = ScopeEngine.isClassInScope(req, 'attendance', classId);

    // The request targets one specific stream — validate the caller may
    // act on it at all (either via the whole-class grant above, or their
    // own scope.streamIds) before even looking at the submitted records.
    if (streamId && !wholeClassGrant) {
      const myStreamIds = req.scope?.streamIds ?? [];
      if (!myStreamIds.includes(streamId)) {
        req.scope = originalScope;
        return E.forbidden(res, 'This stream is not in your assigned scope.');
      }
    }

    // Resolve each submitted student's stream — needed to denormalize
    // streamId onto every record (same as classId already is) and, for a
    // teacher whose only grant here is one specific stream (a compulsory
    // subject — see teaching-assignments.js), to verify server-side which
    // of the submitted students they're actually allowed to mark, rather
    // than trusting the client's list wholesale. In normal use the
    // roster this form is built from is already scoped correctly (see
    // Milestone 1), so this is a defense-in-depth check, not the
    // primary UX gate.
    const studentDocs = await tenantModel('students', tenantContext(req))
      .find({ schoolId, id: { $in: records.map(r => r.studentId) } })
      .select('id streamId').lean();
    const streamByStudent = Object.fromEntries(studentDocs.map(s => [s.id, s.streamId ?? null]));

    let allowedRecords = records;
    if (streamId) {
      // A stream-targeted register: every submitted student must actually
      // belong to it — the roster this form is built from (streams.js's
      // GET /:id/students) is already scoped to exactly this stream, so a
      // mismatch here means the client and reality have diverged. Fail
      // loudly (400) rather than silently dropping the offending student,
      // since that would save an incomplete register without saying so.
      const mismatched = records.filter(r => streamByStudent[r.studentId] !== streamId);
      if (mismatched.length) {
        req.scope = originalScope;
        return E.badRequest(res, `${mismatched.length} student(s) in this submission do not belong to the requested stream.`);
      }
    } else if (!wholeClassGrant) {
      const myStreamIds = req.scope?.streamIds ?? [];
      allowedRecords = records.filter(r => myStreamIds.includes(streamByStudent[r.studentId]));
      if (allowedRecords.length === 0) {
        req.scope = originalScope;
        return E.forbidden(res, 'This class is not in your assigned scope.');
      }
    }
    req.scope = originalScope; // scope checks done — restore before the write below

    const Attendance = tenantModel('attendance', tenantContext(req));

    // ── A register is filed once a day ──────────────────────────────
    // Before this guard the bulk write was a plain upsert, so opening the
    // same day again and tapping Save silently replaced the register the
    // office had already read (and the guardian absence alerts already sent).
    // If ANY submitted student already has a record for this class on this
    // date, the register exists: refuse a second filing unless the caller
    // explicitly says it is amending (the office's correction path).
    // Elective registers (subjectId) return above and are unaffected — they
    // are per-lesson registers, not the class day register.
    if (!data.amend) {
      const filed = await Attendance.findOne({
        schoolId,
        classId,
        date,
        studentId: { $in: allowedRecords.map(r => r.studentId) },
      }).select('id').lean()
        .catch(() => null);
      if (filed) {
        return E.conflict(
          res,
          `Attendance for ${date} is already filed for this class. A register can only be filed once a day — the office can amend it if something is wrong.`
        );
      }
    }

    // Build bulk upsert operations
    const ops = allowedRecords.map(r => ({
      updateOne: {
        filter: { schoolId, studentId: r.studentId, date, classId, ...(period ? { period } : {}) },
        update: {
          $set:        { status: r.status, note: r.note || '', streamId: streamByStudent[r.studentId] ?? null, markedBy: userId, updatedBy: userId, classId, date, ...(period ? { period } : {}), schoolId },
          $setOnInsert: { id: uuidv4(), createdBy: userId }
        },
        upsert: true
      }
    }));

    const result = await Attendance.bulkWrite(ops, { ordered: false });

    const absentees = allowedRecords.filter(r => r.status === 'absent').map(r => ({ studentId: r.studentId, date }));
    if (absentees.length) {
      _notifyAbsences(req, absentees).catch(err => console.error('[attendance/bulk absence notify]', err));
      _notifyAbsenteeOfficer(req, absentees).catch(err => console.error('[attendance/bulk absentee-officer notify]', err));
    }
    const conflictCandidates = [...new Set(
      allowedRecords.filter(r => r.status === 'absent' || r.status === 'present').map(r => r.studentId)
    )];
    conflictCandidates.forEach(studentId => {
      _checkAttendanceConflict(req, studentId, date).catch(err => console.error('[attendance/bulk conflict-check]', err));
    });

    return ok(res, {
      upserted: result.upsertedCount,
      modified: result.modifiedCount,
      total:    allowedRecords.length,
      skipped:  records.length - allowedRecords.length
    }, null, 201);
  } catch (err) {
    console.error('[attendance POST /bulk]', err);
    return E.serverError(res);
  }
});

/* ── PUT /api/attendance/:id ─ Update record ─────────────────── */
router.put('/:id', authMiddleware, PLAN, MODGATE, rbac('attendance', 'update'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(patchOf(AttendanceRecordSchema), req.body);
    if (error) return E.validation(res, error);

    delete data.schoolId; delete data.id;

    const Attendance = tenantModel('attendance', tenantContext(req));

    // Fetch first — need the record's OWN classId (and streamId, already
    // denormalized at create time) to scope-check, since a partial update
    // may not include one, and a caller could otherwise try to reassign an
    // in-scope record onto an out-of-scope class via `data.classId`.
    const existing = await Attendance.findOne({ id: req.params.id, schoolId }).select('classId streamId studentId date').lean();
    if (!existing) return E.notFound(res, 'Attendance record not found');
    if (data.classId && data.classId !== existing.classId) {
      const gone = await movedAway(tenantContext(req), [{ studentId: existing.studentId, classId: data.classId, date: data.date || existing.date }]);
      if (gone) return E.conflict(res, gone);
    }
    const originalScope = req.scope;
    req.scope = await ScopeEngine.resolveAttendanceScope(req);
    const inScope = ScopeEngine.isClassInScope(req, 'attendance', existing.classId, existing.streamId) &&
      ScopeEngine.isClassInScope(req, 'attendance', data.classId, existing.streamId);
    req.scope = originalScope;
    if (!inScope) {
      return E.forbidden(res, 'This class is not in your assigned scope.');
    }

    const doc = await Attendance.findOneAndUpdate(
      { id: req.params.id, schoolId },
      { ...data, updatedBy: userId },
      { new: true, runValidators: false }
    ).lean();

    if (!doc) return E.notFound(res, 'Attendance record not found');
    return ok(res, doc);
  } catch (err) {
    console.error('[attendance PUT/:id]', err);
    return E.serverError(res);
  }
});

/* ── DELETE /api/attendance/:id ──────────────────────────────── */
router.delete('/:id', authMiddleware, PLAN, MODGATE, rbac('attendance', 'delete'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const Attendance = tenantModel('attendance', tenantContext(req));

    const existing = await Attendance.findOne({ id: req.params.id, schoolId }).select('classId streamId').lean();
    if (!existing) return E.notFound(res, 'Attendance record not found');
    const originalScope = req.scope;
    req.scope = await ScopeEngine.resolveAttendanceScope(req);
    const inScope = ScopeEngine.isClassInScope(req, 'attendance', existing.classId, existing.streamId);
    req.scope = originalScope;
    if (!inScope) {
      return E.forbidden(res, 'This class is not in your assigned scope.');
    }

    const doc = await Attendance.findOneAndDelete({ id: req.params.id, schoolId });
    if (!doc) return E.notFound(res, 'Attendance record not found');
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) {
    console.error('[attendance DELETE/:id]', err);
    return E.serverError(res);
  }
});

/* ── Notification trigger (attendance) ───────────────────────── */
async function _notifyAbsences(req, records) {
  if (!records.length) return;
  const { schoolId } = req.jwtUser;
  const ctx = tenantContext(req);

  const studentIds = [...new Set(records.map(r => r.studentId))];
  const [students, school] = await Promise.all([
    tenantModel('students', ctx).find({ id: { $in: studentIds } }).select('id firstName lastName').lean(),
    _model('schools').findOne({ id: schoolId }).select('name systemEmail').lean(),
  ]);
  const nameById = Object.fromEntries(students.map(s => [s.id, `${s.firstName} ${s.lastName}`]));
  const schoolName  = school?.name || '';
  const schoolEmail = school?.systemEmail || '';

  await notifyGuardiansForStudents({
    ctx, schoolId, eventKey: 'absence_alert',
    items: records.map(r => {
      const studentName = nameById[r.studentId] || r.studentId;
      return {
        studentId: r.studentId,
        inAppSubject: `${studentName} marked absent`,
        inAppBody:    `${studentName} was marked absent on ${r.date}.`,
        emailDigestSubject: `Absence alert — ${studentName}`,
        emailDigestBody:    `${studentName} was marked absent on ${r.date}.`,
        sendEmail: (recipient) => email.sendAbsenceAlert({
          recipientName: recipient.name, recipientEmail: recipient.email,
          studentName, date: r.date,
          schoolName, schoolEmail, schoolId,
        }),
      };
    }),
  });
}

router._notifyAbsences = _notifyAbsences;

/* ── Absentee staff alert (attendance) ─────────────────────────
   Raised directly: an in-app message when a student is marked absent,
   with email as a channel the school can turn on/off itself under
   Settings → Notifications (the standard dispatchNotification/notif-
   settings.js contract — no separate on/off switch needed here). WHO
   receives it is configured separately, under Attendance → Settings
   (see ABSENTEE_OFFICER_WORKFLOW_KEY) — reuses the exact same {role|
   user} assignment primitive as the Attendance Conflict Resolver and
   Behaviour Officer, not hardcoded to admissions_officer. One notification
   per marking action (not per student) so a whole-class bulk mark doesn't
   flood the recipient with individual emails. */
async function _notifyAbsenteeOfficer(req, records) {
  if (!records.length) return;
  const { schoolId, userId } = req.jwtUser;
  const ctx = tenantContext(req);

  const cfg = await getWorkflowConfig(ctx, schoolId, ABSENTEE_OFFICER_WORKFLOW_KEY);
  const seen = new Set();
  const recipients = [];
  for (const step of (cfg?.steps ?? [])) {
    for (const candidate of await resolveStep(ctx, schoolId, step)) {
      if (!seen.has(candidate.id)) { seen.add(candidate.id); recipients.push({ userId: candidate.id, name: candidate.name, email: candidate.email }); }
    }
  }
  if (!recipients.length) return; // nobody assigned yet — same "flag, don't stall" posture as the conflict notifier

  const studentIds = [...new Set(records.map(r => r.studentId))];
  const [students, school] = await Promise.all([
    tenantModel('students', ctx).find({ id: { $in: studentIds } }).select('id firstName lastName').lean(),
    _model('schools').findOne({ id: schoolId }).select('name systemEmail').lean(),
  ]);
  const nameById = Object.fromEntries(students.map(s => [s.id, `${s.firstName} ${s.lastName}`]));
  const schoolName  = school?.name || '';
  const schoolEmail = school?.systemEmail || '';
  const date = records[0].date;
  const names = records.map(r => nameById[r.studentId] ?? r.studentId);
  const subject = names.length === 1 ? `${names[0]} marked absent` : `${names.length} students marked absent`;

  await dispatchNotification({
    ctx, schoolId, eventKey: 'attendance_absentee_alert', actorUserId: userId,
    recipients,
    inAppSubject: subject,
    inAppBody:    `${names.join(', ')} — marked absent on ${date}.`,
    emailDigestSubject: subject,
    emailDigestBody:    `${names.join(', ')} — marked absent on ${date}.`,
    sendEmail: (recipient) => email.sendAbsenteeStaffAlert({
      recipientName: recipient.name, recipientEmail: recipient.email,
      studentNames: names, date, schoolName, schoolEmail, schoolId,
    }),
  });
}

router._notifyAbsenteeOfficer = _notifyAbsenteeOfficer;

/* ── Conflict detection (attendance) ──────────────────────────
   Fired after every write (see POST / and POST /bulk) for whichever
   student(s) that write affected. Fetches ALL of that student's records
   for the date — not just the one just written — since a conflict is a
   property of the whole day, not of a single record. A student flagged
   once stays "open" until someone resolves it (see PUT /conflicts/:id/
   resolve); a further write that day just refreshes the snapshot rather
   than raising a second, duplicate flag. */
async function _checkAttendanceConflict(req, studentId, date) {
  const { schoolId, userId } = req.jwtUser;
  const ctx = tenantContext(req);
  const Attendance = tenantModel('attendance', ctx);

  const records = await Attendance.find({ schoolId, studentId, date }).lean();
  const hasAbsent  = records.some(r => r.status === 'absent');
  const hasPresent = records.some(r => r.status === 'present');
  if (!hasAbsent || !hasPresent) return;

  const Conflicts = tenantModel('attendance_conflicts', ctx);
  const [classDocs, student, existingOpen] = await Promise.all([
    tenantModel('classes', ctx).find({ schoolId }).select('id name').lean(),
    tenantModel('students', ctx).findOne({ schoolId, id: studentId }).select('id firstName lastName admissionNumber').lean(),
    Conflicts.findOne({ schoolId, studentId, date, status: 'open' }).lean(),
  ]);
  const classNameById = _classNameMap(classDocs);
  const entries = records
    .filter(r => r.status === 'absent' || r.status === 'present')
    .map(r => ({
      classId: r.classId, className: classNameById[r.classId] ?? r.classId,
      period: r.period ?? null, status: r.status, markedBy: r.markedBy ?? null,
    }));
  const studentName = student ? `${student.firstName} ${student.lastName}` : studentId;

  if (existingOpen) {
    // Already flagged and still unresolved — refresh the snapshot (e.g. a
    // third class's record was added since) without re-notifying for a
    // conflict the resolver already knows about.
    await Conflicts.updateOne({ id: existingOpen.id, schoolId }, { $set: { entries, studentName } });
    return;
  }

  await Conflicts.create({
    id: uuidv4(), schoolId, studentId, studentName,
    admissionNumber: student?.admissionNumber ?? null,
    date, entries, status: 'open', createdAt: new Date().toISOString(),
  });

  const cfg = await getWorkflowConfig(ctx, schoolId, CONFLICT_OFFICER_WORKFLOW_KEY);
  const seen = new Set();
  const recipients = [];
  for (const step of (cfg?.steps ?? [])) {
    for (const candidate of await resolveStep(ctx, schoolId, step)) {
      if (!seen.has(candidate.id)) { seen.add(candidate.id); recipients.push({ userId: candidate.id, name: candidate.name, email: candidate.email }); }
    }
  }
  if (!recipients.length) return; // no resolver configured yet — the open queue itself is still the flag; see resolveStep's own "flag for attention, don't stall" contract

  const classSummary = entries.map(e => `${e.className} — ${e.status}`).join('; ');
  await dispatchNotification({
    ctx, schoolId, eventKey: 'attendance_conflict', actorUserId: userId,
    recipients,
    inAppSubject: `${studentName} marked both present and absent on ${date}`,
    inAppBody:    `${studentName} has conflicting attendance records for ${date}: ${classSummary}. Please review and resolve.`,
  });
}

router._checkAttendanceConflict = _checkAttendanceConflict;

module.exports = router;
