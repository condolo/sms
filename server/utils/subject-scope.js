/* ============================================================
   Msingi — Subject-Teacher Scope Enforcement (RC6)

   A teacher may only write marks or the Subject Teacher Comment for a
   {classId, subjectId} pair they hold a teaching_assignments record
   for. Management-tier roles are never restricted by this rule — the
   same bypass set teaching-assignments.js's own canManage() uses for
   who may CREATE an assignment is reused here for who is EXEMPT from
   needing one.

   Deliberately does NOT reuse scopeMiddleware/scopeEngine.js: that
   system scopes by two independent flat lists (classIds, subjectIds)
   — a teacher assigned Math-in-4A and English-in-4B would pass a
   flat-list check for English-in-4A too, which is exactly the wrong
   pairing. This enforces the exact {classId, subjectId} tuple.

   Unconditional as of 2026-09 (Exams/Report Cards security pass).
   This used to run only `if academic_config.subjectAssignmentEnforced`
   — an opt-in flag with no Settings UI control anywhere in the app
   (confirmed by search: no client file ever reads or sets it), so it
   was permanently OFF for every real school. Any teacher with
   `grades:create`/`grades:delete` RBAC could enter or delete marks
   for any class/subject in the school, and the identical gap applied
   to exam results (see exams.js) and report-card subject comments.
   Prompted directly: "a teacher should only see their streams and
   subjects they've been assigned to — no assumptions." `isSubjectAssignmentEnforced`
   is kept exported (and the schema field left in place) only so a
   caller checking it doesn't break; nothing in this file honors it as
   a gate anymore.
   ============================================================ */
'use strict';

const { tenantModel, tenantContext } = require('./tenant-model');
const { hasExplicitSubGrant } = require('../middleware/rbac');
const { teacherIdForms } = require('./teacher-id-forms');

/* Same bypass set as teaching-assignments.js's canManage() FULL_MANAGE,
   plus 'hod' — a HOD may only *create* assignments within their own
   department there, but is never restricted from entering marks/comments
   here (mirrors admin/principal/deputy — a management-tier role, not a
   subject teacher whose marks another department manages). */
const MANAGEMENT_ROLES = new Set(['admin', 'superadmin', 'deputy_principal', 'deputy', 'principal', 'hod']);

function _effectiveRoles(req) {
  const role  = req.jwtUser?.role  ?? '';
  const roles = req.jwtUser?.roles ?? [];
  return new Set([role, ...roles]);
}

function _isManagement(req) {
  const eff = _effectiveRoles(req);
  return [...MANAGEMENT_ROLES].some(r => eff.has(r));
}

/* Raised directly: an exams_officer granted EVERY box this app has for
   Exams/Assessment/Report Cards — including reports__mark_list_school_wide
   with update/create/delete, not just read — still couldn't write a mark
   for any class outside their own teaching_assignments, because this
   file's write gate only ever bypassed for MANAGEMENT_ROLES. The grant
   that already widens MarkList (assessment.js) and full report-card
   visibility (report-view-scope.js) to "every subject, school-wide" is
   reused here for WRITE too, checked on its own 'update' action — a
   school that ticked update (not just read) on this one Settings row has
   already made the call that this role may enter/correct marks anywhere,
   not just see that they're missing. */
async function _hasSchoolWideMarkGrant(req) {
  return hasExplicitSubGrant(req, 'reports', 'mark_list_school_wide', 'update');
}

/** Whether this school has opted into subject-teacher scoping. */
async function isSubjectAssignmentEnforced(req) {
  const { schoolId } = req.jwtUser;
  const cfg = await tenantModel('academic_config', tenantContext(req))
    .findOne({ schoolId }).select('subjectAssignmentEnforced').lean();
  return cfg?.subjectAssignmentEnforced === true;
}

/* A teaching_assignments row with no streamId is a whole-class grant and
   covers every stream of that class; one WITH a streamId only covers that
   exact stream (a compulsory subject in a class that has streams — see
   teaching-assignments.js, e.g. 7i's Maths teacher isn't 7ii's). Matches
   either shape so a whole-class grant still passes when the caller doesn't
   know or pass a streamId (existing callers, unaffected). */
function _streamOr(streamId) {
  const or = [{ streamId: null }, { streamId: { $exists: false } }];
  if (streamId) or.push({ streamId });
  return or;
}

/* A published timetable slot is the school's other statement that this
   teacher teaches this subject to this class — the seed mirrors timetable
   slots into teaching_assignments for exactly that reason ("The timetable IS
   the assignment"), but an admin who reassigns a slot in the Scheduling
   Engine does not also edit Teaching Assignments. Live case: Demo Teacher's
   Form 1A Period 2 English slot was moved to them, yet roster/marks still
   403'd because no assignment row existed. Same stream narrowing as
   assignments: a slot with no stream covers every stream, one with a
   streamId covers only that stream. */
function _slotTeacherOr(forms) {
  return { $or: [{ teacherId: { $in: forms } }, { coTeacherIds: { $in: forms } }] };
}

function _slotAssigned(slots, { classId, subjectId, streamId }) {
  return slots.some(s =>
    s.classId === classId && s.subjectId === subjectId &&
    (!s.streamId || (streamId && s.streamId === streamId))
  );
}

async function _timetableGrants(req, pairs, knownForms) {
  const { schoolId, userId } = req.jwtUser;
  if (!schoolId || !userId || pairs.length === 0) return [];
  const forms = knownForms || await teacherIdForms(userId, schoolId);
  return tenantModel('timetable', tenantContext(req))
    .find({
      schoolId,
      isActive: { $ne: false },
      $and: [
        _slotTeacherOr(forms),
        { $or: pairs.map(({ classId, subjectId, streamId }) => ({
          classId, subjectId, $or: _streamOr(streamId),
        })) },
      ],
    })
    .select('classId subjectId streamId').lean();
}

/**
 * Single {classId, subjectId[, streamId]} check for one write. Returns true
 * when the write may proceed — the caller is a management-tier role, or a
 * matching teaching_assignments record exists (a whole-class grant, or one
 * scoped to this exact stream).
 *
 * `streamId` is optional and backward compatible: omitting it (as every
 * pre-Milestone-2 caller does) only ever matches whole-class assignments,
 * same as before — it never widens what an existing caller could already do.
 */
/** Whether the caller may write marks/comments for ANY subject, not just their
 *  own assignments — the exact bypass canWriteSubject applies first. The
 *  Markbook asks this (GET /teaching-assignments?mine=true) instead of
 *  checking the role's name, so a custom teaching role (Co-Teacher, Intern,
 *  Coach) is narrowed to its own subjects like a teacher (v5.302.0). */
async function canWriteAnySubject(req) {
  return _isManagement(req) || (await _hasSchoolWideMarkGrant(req));
}

async function canWriteSubject(req, classId, subjectId, streamId) {
  if (_isManagement(req)) return true;
  if (await _hasSchoolWideMarkGrant(req)) return true;

  const { schoolId, userId } = req.jwtUser;
  // Login id AND staff-record id (v5.304.0): a row made before the login
  // was linked is keyed by teachers.id. Resolved once, reused for the
  // timetable fallback below.
  const forms = await teacherIdForms(userId, schoolId);
  const doc = await tenantModel('teaching_assignments', tenantContext(req))
    .findOne({ schoolId, teacherId: { $in: forms }, classId, subjectId, $or: _streamOr(streamId) }).select('id').lean();
  if (doc) return true;
  const slot = { classId, subjectId, streamId };
  return _slotAssigned(await _timetableGrants(req, [slot], forms), slot);
}

/**
 * Bulk variant — checks every distinct {classId, subjectId[, streamId]}
 * triple in one query instead of one round-trip per mark. Returns the
 * subset of `pairs` the caller is NOT permitted to write (empty when the
 * caller is management-tier, or every pair is assigned to them). Each
 * pair's `streamId` is optional, same backward-compatibility contract as
 * canWriteSubject above.
 */
async function unassignedPairs(req, pairs) {
  if (pairs.length === 0) return [];
  if (_isManagement(req)) return [];
  if (await _hasSchoolWideMarkGrant(req)) return [];

  const { schoolId, userId } = req.jwtUser;
  const forms = await teacherIdForms(userId, schoolId); // both id forms, see canWriteSubject
  const assigned = await tenantModel('teaching_assignments', tenantContext(req))
    .find({
      schoolId, teacherId: { $in: forms },
      $or: pairs.map(({ classId, subjectId, streamId }) => ({
        classId, subjectId, $or: _streamOr(streamId),
      })),
    })
    .select('classId subjectId streamId').lean();

  // A pair with a streamId is satisfied by either a whole-class assignment
  // row (streamId null/absent) or one matching that exact stream; a pair
  // with no streamId (unknown / not resolved) only matches a whole-class row.
  function isAssigned({ classId, subjectId, streamId }) {
    return assigned.some(a =>
      a.classId === classId && a.subjectId === subjectId &&
      (!a.streamId || (streamId && a.streamId === streamId))
    );
  }
  const missing = pairs.filter(p => !isAssigned(p));
  if (missing.length === 0) return [];

  /* Same timetable-is-the-assignment rule as canWriteSubject, batched:
     one query for every still-uncovered pair. */
  const slots = await _timetableGrants(req, missing, forms);
  return missing.filter(p => !_slotAssigned(slots, p));
}

module.exports = { isSubjectAssignmentEnforced, canWriteSubject, canWriteAnySubject, unassignedPairs, isManagement: _isManagement };
