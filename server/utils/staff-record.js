/* ============================================================
   Msingi — Staff record creation (shared)

   One place that turns validated staff input into a `teachers` row, so
   POST /api/teachers and the recruitment hire flow cannot drift apart:

   • TeacherCreateSchema is the single staff contract (moved here from
     teachers.js unchanged);
   • extraRoles are checked against the built-in list plus the school's
     own custom responsibilities;
   • email is unique per school (the route-level friendly check, with the
     collection's unique index as the race backstop);
   • an ACTIVE login with the same email is linked by userId;
   • the human-readable staffId comes from the atomic counter.

   Callers own their RBAC/permission checks; this helper only shapes the
   record.
   ============================================================ */
'use strict';

const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');

const { tenantModel } = require('./tenant-model');
const { _model } = require('./model');
const { nextStaffId } = require('./counters');
const { escapeRegex } = require('./escape-regex');
const { BUILTIN_EXTRA_ROLE_VALUES } = require('../config/staffResponsibilities');

/* ── Validation schema ─────────────────────────────────────── */
const GENDERS = ['male', 'female', 'other', 'prefer_not_to_say'];
const TeacherCreateSchema = z.object({
  firstName:      z.string().min(1).max(100).trim(),
  lastName:       z.string().min(1).max(100).trim(),
  middleName:     z.string().max(100).trim().optional(),
  email:          z.string().email(),
  phone:          z.string().max(30).optional(),
  dateOfBirth:    z.string().optional(),
  // The form's blank choice arrives as '': the same as not giving one.
  gender:         z.preprocess(v => (v === '' ? undefined : v), z.enum(GENDERS).optional()),
  title:          z.string().max(20).optional(),           // Mr, Mrs, Dr, etc.
  qualifications: z.string().max(500).optional(),
  specialization: z.string().max(200).optional(),
  subjects:       z.array(z.string()).optional(),          // subject IDs
  classes:        z.array(z.string()).optional(),          // class IDs assigned
  houseId:        z.string().optional(),                   // house tutor
  address:        z.string().max(500).optional(),
  photo:          z.string().optional(),
  joinDate:       z.string().optional(),
  contractType:   z.enum(['full_time', 'part_time', 'supply', 'volunteer']).optional(),
  status:         z.enum(['active', 'inactive', 'on_leave', 'terminated']).default('active'),
  customFields:   z.record(z.unknown()).optional(),
  // Employment / HR classification — matches system role keys (built-in or custom)
  staffType:    z.string().max(60).optional(),
  departmentId: z.string().optional(),
  formClassId:  z.string().optional(),
  // Shape-only here — the 6 built-ins are always valid, but a school can
  // also define its own custom responsibilities (Settings → Staff Roles &
  // Responsibilities, school.staffResponsibilities), so a hardcoded enum
  // would reject those outright. validateExtraRoles() below does the real
  // check, live against that school's own list.
  extraRoles:   z.array(z.string().min(1).max(60)).optional(),
  // Sensitive HR fields (stored on profile, visible to HR/Admin only)
  nationalId:   z.string().max(50).optional(),
  nssfNo:       z.string().max(50).optional(),
  shaNo:        z.string().max(50).optional(),
  kraPinNo:     z.string().max(50).optional(),
  nextOfKin: z.object({
    name:         z.string().max(100).optional(),
    phone:        z.string().max(30).optional(),
    relationship: z.string().max(50).optional(),
  }).optional(),
});

/* ── Extra roles ──────────────────────────────────────────── */
/**
 * Validates extraRoles values against the built-in 6 PLUS whatever custom
 * responsibilities this school has defined (Settings → Staff Roles &
 * Responsibilities, school.staffResponsibilities). Returns { ok: true } or
 * { ok: false, invalid: [...] }.
 */
async function validateExtraRoles(schoolId, extraRoles) {
  if (!extraRoles || extraRoles.length === 0) return { ok: true };
  const unknown = extraRoles.filter(r => !BUILTIN_EXTRA_ROLE_VALUES.has(r));
  if (unknown.length === 0) return { ok: true };

  const school = await _model('schools').findOne({ id: schoolId }).select('staffResponsibilities').lean();
  const customValues = new Set((school?.staffResponsibilities ?? []).map(r => r.value));
  const invalid = unknown.filter(r => !customValues.has(r));
  return invalid.length ? { ok: false, invalid } : { ok: true };
}

/* ── Creation ─────────────────────────────────────────────── */
/**
 * createStaffRecord({ schoolId, userId, data })
 * `data` must already satisfy TeacherCreateSchema.
 * Returns { ok: true, doc, staffId, linkedUserId }
 *      or { ok: false, code: 'EXTRA_ROLES', invalid }
 *      or { ok: false, code: 'DUPLICATE', existing }.
 */
async function createStaffRecord({ schoolId, userId, data }) {
  const extraRolesCheck = await validateExtraRoles(schoolId, data.extraRoles);
  if (!extraRolesCheck.ok) {
    return { ok: false, code: 'EXTRA_ROLES', invalid: extraRolesCheck.invalid };
  }

  const Teachers = tenantModel('teachers', { schoolId });

  // Friendly duplicate check first; the unique {schoolId,email} index is
  // the race backstop and is reported by the caller as a 409 too.
  // Exact match first (indexed, the common case), then a case-insensitive
  // match so "John@School.com" and "john@school.com" are the same person
  // here exactly as they are in the hire/link path.
  let existing = await Teachers.findOne({ schoolId, email: data.email }).lean();
  if (!existing) {
    const emailPattern = new RegExp(`^${escapeRegex(data.email)}$`, 'i');
    existing = await Teachers.findOne({ schoolId, email: emailPattern }).lean();
  }
  if (existing) return { ok: false, code: 'DUPLICATE', existing };

  const staffId = await nextStaffId(schoolId);

  // Bind userId from the linked user account (if an ACTIVE user with this
  // email already exists). isActive is deliberately checked: a soft-deleted
  // account's email is never purged, so an unfiltered match would bind a
  // brand-new staff record to a dead login.
  let linkedUserId = null;
  if (data.email) {
    const userDoc = await tenantModel('users', { schoolId })
      .findOne({ schoolId, email: data.email, isActive: { $ne: false } }).select('id').lean();
    if (userDoc) linkedUserId = userDoc.id;
  }

  const doc = await Teachers.create({
    ...data,
    id:         uuidv4(),
    schoolId,
    staffId,
    userId:     linkedUserId,
    createdBy:  userId,
    updatedBy:  userId,
  });

  return { ok: true, doc: doc.toObject ? doc.toObject() : doc, staffId, linkedUserId };
}

module.exports = { GENDERS, TeacherCreateSchema, validateExtraRoles, createStaffRecord };
