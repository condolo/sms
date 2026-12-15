/**
 * scopeEngine.js — Data Access Scope helpers for route handlers
 *
 * After scopeMiddleware runs, every handler can call:
 *
 *   ScopeEngine.applyToFilter(req, 'students', filter)
 *
 * to enforce data scope without duplicating logic across routes.
 *
 * The filter is mutated in place and also returned for chaining.
 */
'use strict';

const mongoose = require('mongoose');
const { tenantModel, tenantContext } = require('./tenant-model');
const { resolveTeacher } = require('./resolveTeacher');
const { _loadAssigned } = require('../middleware/scopeMiddleware');
const { hasExplicitSubGrant } = require('../middleware/rbac');

/* ── Module → MongoDB field mapping ────────────────────────── */
// Maps each module to the field used to restrict records and which scope
// array to source the allowed IDs from.
//
// `streamAware: true` marks a module whose underlying records carry a real
// `streamId` field that can be trusted for scope narrowing. A teacher's
// compulsory-subject teaching assignment is now stream-scoped whenever the
// class actually has streams (see teaching-assignments.js) — e.g. 7i's Maths
// teacher is a different person from 7ii's — so a plain classId grant is too
// broad for that assignment; streamMiddleware.js computes `scope.streamIds`
// alongside `scope.classIds` for exactly this. Only mark a module
// streamAware once its own write path actually stamps streamId onto every
// record (students already does, natively) — turning this on for a module
// whose records have no streamId yet doesn't leak anything (a stream-scoped
// teacher just sees nothing there until it's wired up), but it's cleaner to
// leave it off until that's true.
// Milestone 1: students (students natively carry streamId).
// Milestone 2: attendance/grades/assessment/report_cards/growth_profile/
// growth_records now stamp streamId at write time too (resolved from the
// referenced student's own record — see each route's create/update path).
// Milestone 3 (2026-09): `lessons`. Unlike the modules above, a
// `lesson_coverage` record isn't resolved from a student — it's an
// independent per-class-subject-topic log, so its streamId is resolved
// from the submitting teacher's OWN teaching-assignment for that class-
// subject (see lessons.js's POST /coverage), and is OPTIONAL on the
// record itself: a whole-class assignment (no streamId) still shares one
// coverage record across the class exactly as before; only a genuinely
// stream-scoped assignment (a subject taught separately per stream — the
// same teaching-assignments.js shape every other Milestone-2 module
// already narrows by) gets its own, separate coverage per stream. Before
// this, `lessons` wasn't just imprecise for a stream-only teacher — it
// was completely inaccessible: `isClassInScope(req,'lessons',classId)`
// unconditionally denied anyone with `scope.classIds` empty, which is
// every stream-only-scoped teacher, regardless of streamCount (confirmed
// live: a real teacher with 4 valid stream-scoped assignments got a 403
// "not in your teaching assignments" opening their own class's coverage
// view). And "My Classes" showed duplicate, indistinguishable cards for
// two different streams of the same class-subject, both silently reading/
// writing the SAME shared (unscoped) coverage record.
//
// `classes` is deliberately NOT streamAware, unlike every module above —
// this is a category error those modules don't have. A student/attendance/
// grade/etc. record genuinely IS one specific stream's record and carries
// its own streamId field; a `classes` document is the PARENT of its
// streams and has no streamId field at all (streams reference their class
// via `classId`, never the reverse). Marking it streamAware anyway (fixed
// 2026-09) made applyToFilter's stream branch OR in `{ streamId: { $in }}`
// against a collection that can never have that field — a teacher whose
// ONLY assignments were stream-scoped (the common case whenever a
// compulsory subject has a separate teacher per stream — see
// teaching-assignments.js) matched neither half of the OR and saw zero
// classes in AttendancePage.jsx's class picker despite having real
// assignments, without even a "no assignments" flag to explain why (their
// streamCount was non-zero, so hasNoAssignments correctly said "this
// isn't nothing" while applyToFilter's own filter matched nothing anyway).
// classes.js's GET / resolves the fix itself, at the route level: before
// calling into this engine, it resolves the caller's scope.streamIds to
// their PARENT classIds (via the `streams` collection) and folds those
// into a request-local copy of classIds — the one attribute a `classes`
// document can actually be matched on.
const MODULE_SCOPE = {
  students:        { field: 'classId',   source: 'classIds', streamAware: true },
  classes:         { field: 'id',        source: 'classIds' },
  'class-subjects':{ field: 'classId',   source: 'classIds'   },
  attendance:      { field: 'classId',   source: 'classIds', streamAware: true },
  grades:          { field: 'classId',   source: 'classIds', streamAware: true },
  assessment:      { field: 'classId',   source: 'classIds', streamAware: true },
  report_cards:    { field: 'classId',   source: 'classIds', streamAware: true },
  growth_profile:  { field: 'classId',   source: 'classIds', streamAware: true },
  growth_records:  { field: 'classId',   source: 'classIds', streamAware: true },
  lessons:         { field: 'classId',   source: 'classIds', streamAware: true },
  // classId, NOT subjectId — an exam belongs to one class, and (unlike
  // grades/assessment/report_cards) exam_results carries no streamId at
  // all, so this is deliberately not streamAware (see this map's own
  // comment above: "turning this on for a module whose records have no
  // streamId yet doesn't leak anything... but it's cleaner to leave it
  // off until that's true"). Previously subjectId-only, which was both
  // unused (exams.js never called applyToFilter/scopeMiddleware at all,
  // confirmed by grep) and wrong in shape — a teacher assigned Math in
  // ONE class would have matched every Math exam in the whole school,
  // not just their own class's. exams.js additionally narrows by
  // subjectId itself (see its own _applySubjectScope) since this engine
  // only supports one scoped field per module.
  exams:           { field: 'classId',   source: 'classIds' },
  timetable:       { field: 'teacherId', source: 'userId'     },
};

/**
 * Enforce the current user's data scope on a MongoDB filter object.
 *
 * Mutates `filter` in place. Returns `filter` for chaining.
 *
 * Behaviour:
 * - No scope (school-level role)  → filter unchanged
 * - Module in unrestrictedModules → filter unchanged
 * - Assigned IDs = 0 (no assignments) → sets an impossible filter so the
 *   result is always empty. The frontend should check `meta.noAssignments`.
 * - Filter already has the scope field set to a string (caller passed ?classId=x):
 *     → validates that the requested ID is within scope; replaces with __no_match__
 *       if it is not. This prevents scope escalation via query params.
 * - Filter does not have the scope field:
 *     → adds { field: { $in: allowedIds } }
 *
 * Stream narrowing (streamAware modules only): a teacher can hold a
 * whole-class grant (`scope.classIds`, e.g. an elective, or a compulsory
 * subject in a class with no streams) AND/OR a stream-scoped grant
 * (`scope.streamIds`, a compulsory subject in a specific stream). Whichever
 * of the two shapes below `filter[field]` already has, stream-scoped access
 * is folded in as an additional way to match — never as a way to see LESS
 * than a plain classId grant already would.
 *
 * @param {import('express').Request} req
 * @param {string} module   — key from MODULE_SCOPE above
 * @param {object} filter   — the MongoDB filter being built
 * @returns {object}        — the same filter object, mutated
 */
function applyToFilter(req, module, filter) {
  _applyToFilterRaw(req, module, filter);
  if (module === 'classes') _widenClassIdForms(filter);
  return filter;
}

/* A class can be referenced by its `id` field OR by String(_id). A school
   whose class documents have no `id` at all (Mascit Lab Academy — see
   DEVELOPER_GUIDE v5.227.0) stores String(_id) in
   teaching_assignments.classId / streams.classId, so that is what scope
   classIds hold. The 'classes' mapping filters on `id`, so
   { id: { $in: [String(_id)] } } matched NOTHING for those classes: every
   scoped class picker (Attendance, Lessons, Markbook, assignedOnly) came
   back with only "Select class...", while Exams — which lists the
   teacher's assignments directly — showed the class fine (reported
   2026-11-12). Widen an { id: { $in } } restriction to also match _id for
   values that are valid ObjectIds. Still only matches the allowed
   classes; an empty $in stays empty (no widening at all). */
function _widenClassIdForms(filter) {
  const cond = filter.id;
  if (!cond || typeof cond !== 'object' || !Array.isArray(cond.$in) || !cond.$in.length) return;
  const oids = cond.$in
    .filter(v => typeof v === 'string' && /^[a-f\d]{24}$/i.test(v))
    .map(v => new mongoose.Types.ObjectId(v));
  if (!oids.length) return;
  delete filter.id;
  const clause = { $or: [{ id: { $in: cond.$in } }, { _id: { $in: oids } }] };
  filter.$and = [...(Array.isArray(filter.$and) ? filter.$and : []), clause];
}

function _applyToFilterRaw(req, module, filter) {
  const scope = req.scope;
  if (!scope) return filter;                                   // school-level: unrestricted
  if (scope.unrestrictedModules?.includes(module)) return filter; // module exempt

  const mapping = MODULE_SCOPE[module];
  if (!mapping) return filter;                                 // unknown module: no filter

  const { field, source, streamAware } = mapping;

  // timetable: scope by the teacher's own userId, not a list of IDs
  if (source === 'userId') {
    filter[field] = scope.userId;
    return filter;
  }

  const allowed   = scope[source] ?? [];
  const streamIds = streamAware ? (scope.streamIds ?? []) : [];

  if (allowed.length === 0 && streamIds.length === 0) {
    // Strict deny: teacher has no assignments at all (whole-class or
    // stream-scoped) → guaranteed empty result set
    filter[field] = { $in: [] };
    return filter;
  }

  const existing = filter[field];

  if (existing === undefined) {
    // No caller-provided filter on this field: apply full scope
    if (streamIds.length) {
      filter.$or = [{ [field]: { $in: allowed } }, { streamId: { $in: streamIds } }];
    } else {
      filter[field] = { $in: allowed };
    }

  } else if (typeof existing === 'string') {
    // Caller requested a specific ID (e.g. ?classId=cls_4a)
    if (allowed.includes(existing)) {
      // Whole-class grant covers it — unchanged, full access to this class
    } else if (streamIds.length) {
      // No whole-class grant, but this user does have stream-level access
      // somewhere — keep the requested class filter AND further narrow to
      // the user's own streams. Resolves correctly to zero results if none
      // of their streams belong to this particular class, since streamIds
      // are globally unique per class (see streams.js) — no separate
      // class↔stream cross-check needed here.
      _narrowToOwnStreams(filter, streamIds);
    } else {
      filter[field] = '__no_match__';
    }

  } else if (existing?.$in) {
    // Caller already restricted to a list (e.g. multiple equivalent id-forms
    // for one class): a whole-class grant on ANY form covers the whole
    // class, since they all denote the same class.
    const wholeClassGrant = existing.$in.some(id => allowed.includes(id));
    if (wholeClassGrant) {
      // unchanged — full access
    } else if (streamIds.length) {
      _narrowToOwnStreams(filter, streamIds);
    } else {
      filter[field] = { $in: [] };
    }
  }
  // Any other shape (e.g. { $ne: ... }) is left unchanged — caller's intent

  return filter;
}

/* Narrow an already-classId-filtered query to the caller's own streams,
   intersecting with any streamId filter the caller already supplied rather
   than silently overwriting it. */
function _narrowToOwnStreams(filter, streamIds) {
  const existingStream = filter.streamId;
  if (existingStream === undefined) {
    filter.streamId = { $in: streamIds };
  } else if (typeof existingStream === 'string') {
    filter.streamId = streamIds.includes(existingStream) ? existingStream : '__no_match__';
  } else if (existingStream?.$in) {
    filter.streamId = { $in: existingStream.$in.filter(id => streamIds.includes(id)) };
  }
}

/**
 * Returns true if the user has an 'assigned' or 'section' scope with zero
 * classIds. Route handlers can use this to return a structured "no assignments"
 * response instead of a silent empty array.
 *
 * @param {import('express').Request} req
 * @param {string} module
 */
function hasNoAssignments(req, module) {
  const scope = req.scope;
  if (!scope) return false;
  if (scope.unrestrictedModules?.includes(module)) return false;
  const mapping = MODULE_SCOPE[module];
  if (!mapping || mapping.source === 'userId') return false;
  const allowed = scope[mapping.source] ?? [];
  // A stream-only assignment (compulsory subject, a specific stream) is a
  // real assignment even though it never contributes to `classIds` — a
  // teacher in that position has something to see, just narrower than a
  // whole class, so this must not report them as having no assignments.
  const streamCount = mapping.streamAware ? (scope.streamIds ?? []).length : 0;
  return (scope.level === 'assigned' || scope.level === 'section') && allowed.length === 0 && streamCount === 0;
}

/**
 * Returns true if this user's scope places no restrictions on the module.
 * Shorthand for "is this user a school-level or exempt role for this module?".
 *
 * @param {import('express').Request} req
 * @param {string} module
 */
function isUnrestricted(req, module) {
  if (!req.scope) return true;
  return req.scope.unrestrictedModules?.includes(module) ?? false;
}

/**
 * Straight allow/deny check for a single classId — the write-route
 * counterpart to applyToFilter's read-side filtering. Extracted once
 * attendance.js and grades.js needed the identical check lessons.js's
 * /coverage route already had inline on their write routes (POST/PUT/
 * DELETE previously ran scopeMiddleware nowhere — scope was only ever
 * enforced on the GET list, so a caller who could pick any class from an
 * unrelated, unscoped dropdown could write to a class outside their own
 * assigned scope regardless of what the list endpoint would have shown
 * them).
 *
 * Deliberately does NOT reuse applyToFilter's mutate-an-object trick the
 * original inline version did: applyToFilter's `allowed.length === 0`
 * branch (a scoped user with literally zero assigned classIds) returns
 * early with `filter[field] = { $in: [] }` — an object, not the string
 * '__no_match__' — before ever reaching the string-comparison branch that
 * check relies on. A zero-assignment user is the clearest possible
 * out-of-scope case, and that early-return meant the old pattern silently
 * ALLOWED them through instead of denying (caught by direct unit tests on
 * this function — see scope-engine.test.js — before it shipped anywhere).
 * This reimplements the check independently against `req.scope` so both
 * "zero assignments" and "assigned to different classes" deny correctly.
 *
 * `classId` may legitimately be absent (e.g. grades.js's GradeSchema makes
 * it optional) — with nothing to check, this allows by default rather than
 * denying a request that was never scoped by class in the first place.
 *
 * `streamId` (optional, 4th param): for a streamAware module, a teacher with
 * ONLY a stream-scoped grant (a compulsory subject in one specific stream —
 * see teaching-assignments.js) never appears in `classIds` at all, so the
 * classId check alone would wrongly deny them writing to their own stream's
 * records. Existing call sites that don't pass this are completely
 * unaffected — the stream branch simply never triggers.
 *
 * @param {import('express').Request} req
 * @param {string} module
 * @param {string} [classId]
 * @param {string} [streamId]
 * @returns {boolean} true if this classId (or, for a streamAware module,
 *   this streamId) is within scope, or there's nothing to check, or the
 *   module is unrestricted for this user
 */
function isClassInScope(req, module, classId, streamId) {
  if (!classId) return true;
  const scope = req.scope;
  if (!scope) return true; // school-level: unrestricted
  if (scope.unrestrictedModules?.includes(module)) return true;

  const mapping = MODULE_SCOPE[module];
  if (!mapping || mapping.source === 'userId') return true; // not class-scoped

  const allowed = scope[mapping.source] ?? [];
  if (allowed.includes(classId)) return true;

  if (mapping.streamAware && streamId) {
    return (scope.streamIds ?? []).includes(streamId);
  }
  return false;
}

/**
 * Resolve the streams where this caller is the designated form/homeroom
 * teacher (`streams.js`'s `formTeacherId`) — OR the assistant/co-homeroom
 * teacher (`assistantFormTeacherId`, same rights, 2026-10-29 direct
 * request: "main teacher of that particular stream and assistant"). An
 * administrative/pastoral responsibility assigned independently of any
 * subject-teaching assignment in `teaching_assignments`. Returns `[]` for
 * anyone without a linked teacher record or with no homeroom streams —
 * never throws.
 *
 * Deliberately NOT folded into scopeMiddleware.js's generic per-request
 * scope, which every stream-aware module (grades, assessment,
 * report_cards, growth_profile, growth_records, lessons) reads from
 * identically. Being someone's form teacher is real access to THAT
 * stream's roster and daily attendance — it is not academic authority to
 * enter grades, mark curriculum coverage, or write growth records for a
 * stream they don't actually teach. Only Attendance's own routes/pickers
 * (and the roster endpoint that feeds them) fold this in, each via
 * `foldHomeroomScope` below — a deliberate, narrow exception, not a
 * generic architecture change.
 *
 * @param {import('express').Request} req
 * @returns {Promise<string[]>}
 */
async function resolveHomeroomStreamIds(req) {
  const { userId, schoolId, email } = req.jwtUser ?? {};
  if (!userId || !schoolId) return [];
  // Request-local single-flight. Attendance scope and the class roster both
  // need this value in the same request; resolving it twice repeats the
  // teacher + streams reads for no benefit.
  if (req._homeroomStreamIdsPromise) return req._homeroomStreamIdsPromise;
  req._homeroomStreamIdsPromise = (async () => {
    // Wrapped in try/catch, not a `.catch()` on the call — resolveTeacher
    // (or anything it calls) throwing synchronously would otherwise escape
    // uncaught and 500 the whole request. A homeroom-scope lookup failing
    // must degrade to "no homeroom access", never take down the caller's
    // actual attendance request.
    try {
      const teacher = await resolveTeacher(userId, email, schoolId);
      if (!teacher) return [];
      const rows = await tenantModel('streams', { schoolId })
        .find({ schoolId, $or: [{ formTeacherId: teacher.id }, { assistantFormTeacherId: teacher.id }] })
        .select('id').lean();
      return rows.map(r => r.id);
    } catch (err) {
      console.error('[scopeEngine] resolveHomeroomStreamIds failed (non-fatal):', err.message);
      return [];
    }
  })();
  return req._homeroomStreamIdsPromise;
}

/**
 * Returns a NEW scope object with the caller's own homeroom streamIds
 * (see resolveHomeroomStreamIds) folded into `streamIds` — or the
 * original scope completely unchanged when there's nothing to add,
 * including the guaranteed no-op for an unrestricted (`scope === null`)
 * caller. Never mutates `req.scope` in place — scopeMiddleware caches
 * that exact object per `userId::schoolId` for 5 minutes, and every
 * OTHER module's route reads the same cached object on its own next
 * call; a caller of this function uses the RETURNED scope for its own
 * checks only, then restores `req.scope` afterward.
 *
 * @param {import('express').Request} req
 * @returns {Promise<object|null>}
 */
async function foldHomeroomScope(req) {
  if (!req.scope) return req.scope; // unrestricted already — nothing to add
  const homeroomStreamIds = await resolveHomeroomStreamIds(req);
  if (!homeroomStreamIds.length) return req.scope;
  return { ...req.scope, streamIds: [...new Set([...(req.scope.streamIds ?? []), ...homeroomStreamIds])] };
}

/**
 * Resolve a stream-only-scoped caller's `scope.streamIds` — including any
 * homeroom streams folded in by foldHomeroomScope above, since a form
 * teacher should see their own homeroom class in the same pickers a
 * subject-teaching assignment would surface it in — to their PARENT
 * classes' ids: the one thing a `classes` document can actually be
 * matched on, since (see MODULE_SCOPE's own comment on `classes` above)
 * it carries no streamId field of its own. Any route that needs "which
 * classes can this teacher act on" for a picker/dropdown over the
 * `classes` module itself — not a record-level module like
 * `attendance`/`grades`, which stay correctly narrowed by their own
 * streamAware handling — should call this ONCE, use the RETURNED scope
 * for its own applyToFilter/hasNoAssignments calls, and never write the
 * result back onto `req.scope`: scopeMiddleware caches that object per
 * `userId::schoolId` for 5 minutes, and every other module's route reads
 * the SAME cached object on its own next call — this function never
 * mutates it, always returning a new object (or the original unchanged
 * when there's nothing to resolve).
 *
 * @param {import('express').Request} req
 * @returns {object|null} a new scope object (or the original, if no
 *   stream-only assignments exist to resolve) — never `req.scope` mutated
 *   in place
 */
async function _foldStreamsToParentClasses(req, scope) {
  if (!scope?.streamIds?.length) return scope;

  const parents = await tenantModel('streams', tenantContext(req))
    .find({ schoolId: req.jwtUser.schoolId, id: { $in: scope.streamIds } })
    .select('classId').lean();
  const resolvedClassIds = [...new Set(parents.map(s => s.classId).filter(Boolean))];
  if (!resolvedClassIds.length) return scope;

  return { ...scope, classIds: [...new Set([...(scope.classIds ?? []), ...resolvedClassIds])] };
}

async function resolveClassPickerScope(req) {
  const scope = await foldHomeroomScope(req);
  return _foldStreamsToParentClasses(req, scope);
}

/**
 * A dedicated, Attendance-only floor — deliberately narrower than the
 * generic ROLE_SCOPE_LEVEL 'school' classification several roles
 * legitimately hold for THEIR OWN module (exams_officer sees every
 * class's exams; admissions_officer/finance/hr/timetabler/
 * discipline_committee similarly, each for their own real duty). None
 * of that implies whole-school visibility into DAILY ATTENDANCE, which
 * tracks real teaching/homeroom duty, not a specialist administrative
 * remit. Prompted directly: an Exams Officer who is ALSO a homeroom
 * teacher for one stream saw every class in the Attendance picker,
 * purely because their ROLE is 'school'-level for scopeMiddleware's
 * generic (correct, for Exams) purposes.
 *
 * Only genuine whole-school administrative roles stay unrestricted for
 * Attendance specifically — everyone else (including roles that ARE
 * 'school'-level for their own module) is scoped here to their REAL
 * teaching_assignments + homeroom streams, resolved fresh every call.
 * Deliberately does NOT use scopeMiddleware's own cache: that cache is
 * keyed by userId::schoolId only (no module dimension), so writing a
 * different scope value under the same key would silently corrupt
 * every OTHER module's cached scope for this same user on their very
 * next request. Same reasoning as resolveHomeroomStreamIds/
 * foldHomeroomScope's own choice not to cache.
 *
 * @param {import('express').Request} req
 * @returns {Promise<null|{classIds:string[], subjectIds:string[], streamIds:string[]}>}
 *   null = unrestricted (floor role)
 */
async function _assignedFor(req) {
  const { userId, schoolId } = req.jwtUser ?? {};
  if (!req._scopeAssignedPromise) {
    req._scopeAssignedPromise = _loadAssigned(userId, schoolId);
  }
  return req._scopeAssignedPromise;
}

const ATTENDANCE_FLOOR_ROLES = new Set(['admin', 'superadmin', 'principal', 'deputy_principal', 'deputy']);

async function resolveAttendanceScope(req) {
  const { userId, schoolId, role, roles = [] } = req.jwtUser ?? {};
  const effectiveRole = role || roles[0] || '';
  if (ATTENDANCE_FLOOR_ROLES.has(effectiveRole)) return null;
  // Settings → Roles & Permissions → Attendance → "All Classes (not just
  // assigned)". Reported directly (2026-11-12): "if a user is assigned full
  // access of attendance role and permission in the setting, how can they
  // still not take attendance?" — the coarse attendance grant only ever
  // answered "may this person use Attendance at all", never "which
  // classes", and nothing in Settings could widen the class scope. This is
  // the explicit, opt-in way to do that for any role or person. Strict
  // (hasExplicitSubGrant, no coarse-grant fallback) so ordinary teachers,
  // whose role already holds the coarse grant, stay limited to their own
  // classes. View (read) or Edit (create) on this sub both widen scope;
  // actually saving still needs the coarse attendance:create grant.
  if (await hasExplicitSubGrant(req, 'attendance', 'all_classes', 'read')
      || await hasExplicitSubGrant(req, 'attendance', 'all_classes', 'create')) {
    return null;
  }
  // level: 'assigned' — not because this role's own ROLE_SCOPE_LEVEL is
  // 'assigned' (several, like exams_officer, are 'school'), but because
  // hasNoAssignments()'s "does this caller have nothing at all" check
  // reads scope.level and only recognizes 'assigned'/'section'. From
  // Attendance's own point of view every non-floor role IS being treated
  // as assigned-level, so this is accurate, not a workaround.
  if (!userId || !schoolId) return { level: 'assigned', classIds: [], subjectIds: [], streamIds: [] };

  const assigned = await _assignedFor(req);
  const homeroomStreamIds = await resolveHomeroomStreamIds(req);
  return {
    level:      'assigned',
    classIds:   assigned.classIds,
    subjectIds: assigned.subjectIds,
    streamIds:  [...new Set([...assigned.streamIds, ...homeroomStreamIds])],
  };
}

/* Attendance-only counterpart to resolveClassPickerScope above — same
   stream-to-parent-class fold, sourced from resolveAttendanceScope
   instead of the generic req.scope, so a class/stream PICKER for
   Attendance specifically shows only what this narrower floor allows. */
async function resolveAttendanceClassPickerScope(req) {
  const scope = await resolveAttendanceScope(req);
  return _foldStreamsToParentClasses(req, scope);
}

/**
 * A dedicated, Lessons-only floor — same reasoning as
 * resolveAttendanceScope above, same gap: exams_officer/admissions_officer/
 * finance/hr/timetabler/discipline_committee are all ROLE_SCOPE_LEVEL
 * 'school' for their OWN module's purposes, which (before this) also made
 * them unrestricted for Lesson Plans' class[-stream] scope check purely as
 * a side effect of scopeMiddleware computing one scope per request, not
 * per module — the exact same architectural gap Attendance had. A Finance
 * officer granted plain lessons:create (e.g. bundled into some coarse
 * grant) could otherwise create or view a lesson plan for any class in
 * the school, despite teaching none of them.
 *
 * Deliberately does NOT fold in homeroom streams the way
 * resolveAttendanceScope does — a homeroom/form teacher takes attendance
 * for their form class regardless of subject, but a lesson plan is always
 * tied to a specific subject via teaching_assignments, so homeroom duty
 * alone implies nothing plannable here.
 *
 * @param {import('express').Request} req
 * @returns {Promise<null|{level:string, classIds:string[], subjectIds:string[], streamIds:string[]}>}
 *   null = unrestricted (floor role)
 */
const LESSONS_FLOOR_ROLES = new Set(['admin', 'superadmin', 'principal', 'deputy_principal', 'deputy']);

async function resolveLessonsScope(req) {
  const { userId, schoolId, role, roles = [] } = req.jwtUser ?? {};
  const effectiveRole = role || roles[0] || '';
  if (LESSONS_FLOOR_ROLES.has(effectiveRole)) return null;
  if (!userId || !schoolId) return { level: 'assigned', classIds: [], subjectIds: [], streamIds: [] };

  const assigned = await _assignedFor(req);
  return { level: 'assigned', classIds: assigned.classIds, subjectIds: assigned.subjectIds, streamIds: assigned.streamIds };
}

/* Lessons-only counterpart to resolveClassPickerScope above — same
   stream-to-parent-class fold, sourced from resolveLessonsScope instead of
   the generic req.scope, so a class/stream PICKER for Lesson Plans
   specifically shows only what this narrower floor allows. */
async function resolveLessonsClassPickerScope(req) {
  const scope = await resolveLessonsScope(req);
  return _foldStreamsToParentClasses(req, scope);
}

/**
 * A dedicated, Markbook/Assessment-only floor — same reasoning as
 * resolveAttendanceScope/resolveLessonsScope above, same gap: a role that's
 * ROLE_SCOPE_LEVEL 'school' for its OWN module (exams_officer/
 * admissions_officer/finance/hr/timetabler/discipline_committee) is also
 * fully unrestricted for Grades/Assessment purely as a side effect of
 * scopeMiddleware computing one scope per request, not per module — the
 * same architectural gap already closed for Attendance and Lessons.
 * Prompted directly: "ensure the markbook allows class select and streams
 * filter for each teacher... a teacher is assigned stream(s) per class" —
 * the ordinary-teacher picker/roster path already worked correctly
 * (MarkbookTab's own needsStreamSelection + classes.js's assignedOnly
 * fold), but a person holding one of the above roles AND a real, narrow
 * teaching assignment in a stream would see/write the WHOLE class's marks
 * instead of just their stream, via classes.js's GET /:id/students falling
 * back to the generic (null = unrestricted) scope. This gives that route
 * an opt-in `assessmentScope=true` floor to use instead, mirroring
 * `attendanceScope`/`lessonsScope` exactly.
 *
 * Raised directly: an exams_officer granted every box this app has for
 * Exams/Assessment/Report Cards — including reports__mark_list_school_wide
 * with every action ticked, not just read — still saw only their own
 * assigned classes in the Markbook roster, because this floor only ever
 * bypassed for ASSESSMENT_FLOOR_ROLES, with no grant-based override at
 * all (unlike Attendance/Timetable's own scope functions). The SAME grant
 * MarkList (assessment.js) and full report-card visibility
 * (report-view-scope.js) already honor for school-wide READ is reused
 * here — a school that ticked this row has already made that call.
 *
 * @param {import('express').Request} req
 * @returns {Promise<null|{level:string, classIds:string[], subjectIds:string[], streamIds:string[]}>}
 *   null = unrestricted (floor role, or the explicit school-wide grant)
 */
const ASSESSMENT_FLOOR_ROLES = new Set(['admin', 'superadmin', 'principal', 'deputy_principal', 'deputy']);

async function resolveAssessmentScope(req) {
  const { userId, schoolId, role, roles = [] } = req.jwtUser ?? {};
  const effectiveRole = role || roles[0] || '';
  if (ASSESSMENT_FLOOR_ROLES.has(effectiveRole)) return null;
  if (await hasExplicitSubGrant(req, 'reports', 'mark_list_school_wide', 'read')) return null;
  if (!userId || !schoolId) return { level: 'assigned', classIds: [], subjectIds: [], streamIds: [] };

  // Teaching assignments only. A form tutor's homeroom stream is not marks authority
  // (see resolveHomeroomStreamIds); their class remark is governed by comment-scope.js.
  const assigned = await _assignedFor(req);
  return {
    level:      'assigned',
    classIds:   assigned.classIds,
    subjectIds: assigned.subjectIds,
    streamIds:  assigned.streamIds,
  };
}

/* The Markbook's class picker (classes.js GET /?assessmentScope=true): the
   classes the caller teaches, like the register, with each stream folded
   to its parent class.

   View-only school-wide grant (v5.300.0): reports__mark_list_school_wide
   'read' makes resolveAssessmentScope unrestricted (0580f48, so an exams
   officer can see every class's roster). A school that ticks that view box
   for the TEACHER role (Trinitas, 23 Nov) then gave every teacher every
   class in the picker, though they can enter marks only for their own
   (writing needs 'update', subject-scope.js), undoing e05f06a's "class list
   follows your teaching assignments". So in the picker only: a caller with
   the view grant but not 'update', who has teaching assignments of their
   own, gets their own classes. The floor roles, the 'update' grant, and a
   view-only caller with no assignments (e.g. an exams officer who only
   reviews) still see every class. The roster/stream scope is unchanged. */
async function resolveAssessmentClassPickerScope(req) {
  let scope = await resolveAssessmentScope(req);
  if (scope === null) {
    const { role, roles = [] } = req.jwtUser ?? {};
    const effectiveRole = role || roles[0] || '';
    if (!ASSESSMENT_FLOOR_ROLES.has(effectiveRole)
        && !(await hasExplicitSubGrant(req, 'reports', 'mark_list_school_wide', 'update'))) {
      const assigned = await _assignedFor(req);
      if (assigned.classIds.length || assigned.streamIds.length) {
        scope = { level: 'assigned', classIds: assigned.classIds, subjectIds: assigned.subjectIds, streamIds: assigned.streamIds };
      }
    }
  }
  return _foldStreamsToParentClasses(req, scope);
}

/* Timetable's own floor — deliberately NOT a resolveXScope() function like
   Attendance/Lessons above. Those narrow a QUERY down to a caller's own
   assigned classIds; Timetable's admin console (Class Grid/Teacher View/
   Institution/Rooms/Cover-Subs, and every write route) isn't something a
   non-floor role gets a narrowed VERSION of — they get the entirely
   separate, already-correctly-self-scoped Portal instead (GET /timetable/
   my, /my-children — see timetable.js). So this is a floor SET only, used
   by timetable.js's timetableManageAccess() the same way ATTENDANCE_FLOOR_
   ROLES gates attendance.js's school-report/absentees/conflicts: floor
   role passes, everyone else needs the explicit `timetable__manage` grant
   (hasExplicitSubGrant, no coarse-grant fallback) — closing the exact gap
   a misconfigured coarse `timetable` array (e.g. all three V/E/D boxes
   accidentally ticked on the "View Timetable" row, unioning into full
   create/update/delete for the whole module) would otherwise fall through.
   `timetabler` is included here but deliberately absent from ATTENDANCE_/
   LESSONS_FLOOR_ROLES — running the whole-school schedule is that role's
   entire purpose, unlike attendance/lesson-planning which are homeroom/
   subject-teaching concerns even for a role that's 'school'-level scope
   for its OWN module. */
const TIMETABLE_FLOOR_ROLES = new Set(['admin', 'superadmin', 'principal', 'deputy_principal', 'deputy', 'timetabler']);

module.exports = {
  applyToFilter, hasNoAssignments, isUnrestricted, isClassInScope,
  resolveClassPickerScope, resolveHomeroomStreamIds, foldHomeroomScope,
  resolveAttendanceScope, resolveAttendanceClassPickerScope, ATTENDANCE_FLOOR_ROLES,
  resolveLessonsScope, resolveLessonsClassPickerScope, LESSONS_FLOOR_ROLES,
  resolveAssessmentScope, resolveAssessmentClassPickerScope, ASSESSMENT_FLOOR_ROLES,
  TIMETABLE_FLOOR_ROLES,
};
