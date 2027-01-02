/* ============================================================
   Msingi — /api/teachers  (Resource Route)
   Server-side RBAC + plan gating + Zod validation
   Server generates staff IDs via atomic counter.
   ============================================================ */
const express  = require('express');
const { z }    = require('zod');
const { patchOf } = require('../utils/zod-patch');
const mongoose = require('mongoose');

const { authMiddleware }  = require('../middleware/auth');
const { moduleGate }     = require('../middleware/module-gate');
const { rbac, hasPermission } = require('../middleware/rbac');
const { planGate }        = require('../middleware/plan');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { _model } = require('../utils/model');
const { ok, created, fail, paginate, parsePagination, E } = require('../utils/response');
const { saveEdit, clashReply, checkEdit } = require('../utils/edit-clash');
const { revokeUserTokens } = require('../utils/token-version');
const { TeacherCreateSchema, GENDERS, validateExtraRoles, createStaffRecord } = require('../utils/staff-record');
const AuditService = require('../services/audit');
const { teacherName, findStaffLogin, removalProblem, endStaffLogin } = require('../utils/staff-removal');
const { loadTeachingCheck } = require('../utils/teaching-staff');
const { noteStaffChange, hasPerformanceRecords } = require('../utils/staff-performance');

const router = express.Router();
const PLAN   = planGate('teachers');
const MODGATE = moduleGate('teachers');

/* ── Validation schemas ─────────────────────────────────────── */
/* TeacherCreateSchema lives in utils/staff-record.js so the recruitment
   hire flow validates staff with the exact same contract as this route. */
const TeacherUpdateSchema = patchOf(TeacherCreateSchema).omit({ email: true }).extend({
  email: z.string().email().optional(),
  // On an edit a blank choice means "clear it".
  gender: z.enum(GENDERS).nullable().or(z.literal('').transform(() => null)).optional(),
  // What the changed fields held when the form was opened. Compared, never stored.
  _base: z.record(z.string(), z.unknown()).optional(),
});

function _validate(schema, data) {
  const result = schema.safeParse(data);
  if (!result.success) {
    return { error: result.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) };
  }
  return { data: result.data };
}

/* Fields a staff member can update on their own record (no HR gate) */
const SELF_EDITABLE = ['phone', 'address', 'qualifications', 'specialization', 'dateOfBirth', 'nextOfKin',
  'zoomPMILink', 'zoomPasscode', 'meetLink',  // online meeting links — self-managed by teacher
];

/* Sensitive fields — never returned to the staff member themselves */
function _stripSensitive(doc) {
  if (!doc) return doc;
  const { nationalId, nssfNo, shaNo, kraPinNo, ...safe } = doc;
  return safe;
}

/* Reported directly (2026-10-15): "each time we edit a teacher's
   profile, we have to re-add the email and gender otherwise the
   changes will not save." Root cause: full staff data (contact
   details, DOB, HR fields) was gated by a HARDCODED role list here,
   completely independent of the real `teachers:update` RBAC
   permission a school actually grants via Roles & Permissions. A
   role like `deputy_principal` — treated as management-tier
   everywhere else in this codebase (subject-scope.js, elective-
   scope.js, messages.js's broadcast roles) and perfectly able to
   pass the `rbac('teachers','update')` middleware on this very file —
   was never in this list, so GET / and GET /:id silently stripped
   email/gender/phone/etc. before the edit form ever saw them. The
   edit screen then asked the user to re-type fields it should already
   have known, and failed validation (gender's enum rejects '', the
   form's email is HTML-required) unless they did.

   Fixed: tied to the actual permission instead of a hardcoded role
   set — anyone who can edit a teacher can see what they're editing,
   for any role a school grants `teachers:update` to (custom roles
   included), with no second list to keep in sync. */
async function _canViewFullData(req) { return hasPermission(req, 'teachers', 'update'); }

/* MongoDB projection for limited view — sensitive fields never leave the DB.
   Includes only what a colleague needs to identify who someone is and what
   they teach: name, photo, role, status, subjects, classes. Reported
   directly: teachers could see a colleague's qualifications/specialization
   in this same "limited" view — those are HR profile content, not public
   teaching info, and stayed in this projection by oversight (a school's own
   public-profile intent, not a deliberate decision to expose them to
   colleagues). Removed; `departmentId` stays (just a department label, not
   personal HR data). Personal contact details, HR data, and IDs are excluded
   at query time so they are never loaded into Node.js memory. */
// Inclusive projection — MongoDB only returns the listed fields, so __v is
// already excluded without needing -__v (mixing inclusive+exclusive is invalid).
const LIMITED_PROJECTION =
  'id firstName lastName title middleName photo role staffType status extraRoles ' +
  'subjects classes departmentId';

const FULL_PROJECTION = '-__v';

/* The shape every staff read and save returns: `subjects` as names to display,
   `subjectIds` as stored (the edit forms must use these). Subjects stored as
   free text are returned as they are. */
async function _withSubjectNames(req, docs) {
  const ids  = [...new Set(docs.flatMap(d => d.subjects ?? []).filter(Boolean))];
  const subs = ids.length
    ? await tenantModel('subjects', tenantContext(req)).find({ id: { $in: ids }, schoolId: req.jwtUser.schoolId }).select('id name').lean()
    : [];
  const name = Object.fromEntries(subs.map(s => [s.id, s.name]));
  return docs.map(d => ({
    ...d,
    id:         d.id || d._id?.toString(),
    subjectIds: d.subjects ?? [],
    subjects:   (d.subjects ?? []).map(sid => name[sid] ?? sid),
  }));
}

/* Build user filter that handles both custom id and ObjectId-only users */
function _userFilter(userId, schoolId) {
  const isOid = /^[a-f\d]{24}$/i.test(userId);
  const idQ   = isOid
    ? { $or: [{ id: userId }, { _id: new mongoose.Types.ObjectId(userId) }] }
    : { id: userId };
  return schoolId ? { ...idQ, schoolId } : idQ;
}

/* ── GET /api/teachers/me — own staff record (no RBAC/plan gate) ─ */
router.get('/me', authMiddleware, async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const user = await tenantModel('users', tenantContext(req)).findOne(_userFilter(userId, schoolId)).lean();
    if (!user) return E.notFound(res, 'User not found');
    const doc = await tenantModel('teachers', tenantContext(req)).findOne({ schoolId, email: user.email }).lean();
    if (!doc) return res.json({ success: true, data: null }); // no staff record — that's OK
    return ok(res, _stripSensitive(doc));
  } catch (err) {
    console.error('[teachers/me GET]', err);
    return E.serverError(res);
  }
});

/* ── PUT /api/teachers/me — self-service update (no RBAC/plan gate) ─ */
router.put('/me', authMiddleware, async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const user = await tenantModel('users', tenantContext(req)).findOne(_userFilter(userId, schoolId)).lean();
    if (!user) return E.notFound(res, 'User not found');

    // Only allow the approved self-editable subset
    const update = {};
    for (const key of SELF_EDITABLE) {
      if (req.body[key] !== undefined) update[key] = req.body[key];
    }
    if (!Object.keys(update).length) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'No updatable fields provided.' } });
    }
    // HR may have changed the same details while this page was open (v5.325.0).
    let unchanged = {};
    const Teachers = tenantModel('teachers', tenantContext(req));
    if (req.body._base) {
      const existing = await Teachers.findOne({ schoolId, email: user.email }).lean();
      if (existing) {
        const check = checkEdit(req.body._base, update, existing, { guards: false });
        if (check.clashes.length) return clashReply(res, check.clashes, 'record');
        unchanged = check.unchanged;
      }
    }
    update.updatedAt = new Date().toISOString();
    update.updatedBy = userId;

    const doc = await Teachers.findOneAndUpdate(
      { ...unchanged, schoolId, email: user.email },
      { $set: update },
      { new: true }
    ).lean();

    if (!doc && Object.keys(unchanged).length && await Teachers.exists({ schoolId, email: user.email })) return clashReply(res, [], 'record');
    if (!doc) return E.notFound(res, 'No staff directory entry found for your account. Contact your administrator to link your profile.');
    return ok(res, _stripSensitive(doc));
  } catch (err) {
    console.error('[teachers/me PUT]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/teachers ─ Paginated list ─────────────────────── */
router.get('/', authMiddleware, PLAN, MODGATE, rbac('teachers', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };

    // Privileged roles (anyone holding teachers:update) may filter by any
    // status. All other roles are forced to active-only — ignoring any
    // ?status= they send so inactive, terminated, or on-leave staff are
    // never exposed via the API.
    if (await _canViewFullData(req)) {
      if (req.query.status) filter.status = req.query.status;
    } else {
      filter.status = 'active';
    }

    if (req.query.houseId)      filter.houseId      = req.query.houseId;
    if (req.query.staffType)    filter.staffType    = req.query.staffType;
    if (req.query.contractType) filter.contractType = req.query.contractType;
    if (req.query.departmentId) filter.departmentId = req.query.departmentId;

    // classId filter: resolve via teaching_assignments (teachers.classes[] is not reliably populated)
    if (req.query.classId) {
      const Assignments = tenantModel('teaching_assignments', tenantContext(req));
      const teacherIds  = await Assignments.distinct('teacherId', { classId: req.query.classId, schoolId });
      // teacherId may be stored as teacher.id or teacher.userId — match both
      const Teachers2   = tenantModel('teachers', tenantContext(req));
      const matched     = await Teachers2.find({ schoolId, $or: [{ id: { $in: teacherIds } }, { userId: { $in: teacherIds } }] }).select('id').lean();
      filter.id = { $in: matched.map(t => t.id) };
    }

    // The Teachers MODULE's own list (as opposed to HR's general Staff
    // directory, which deliberately shows every staffType) only wants
    // people actually functioning as a teacher. This collection holds
    // every staff type (HR's "Add Staff" writes here too, with staffType
    // covering admin/hr/finance/admissions_officer/etc.), and many real
    // records — a school onboarding rarely bothers to set staffType for
    // its majority-teacher headcount — have staffType entirely unset.
    // Found live: two accounts with NEITHER a teaching staffType NOR any
    // subjects/assignments (no signal of teaching at all) were showing up
    // in the Teachers list purely because they exist in this shared
    // collection. Filtering on staffType==='teacher' ALONE would have
    // wrongly hidden every genuinely-teaching record that just never had
    // staffType set (the majority, in practice) — so this instead requires
    // ANY positive teaching signal: the explicit staffType, a non-empty
    // subjects list, or at least one real teaching_assignments record.
    // Opt-in via ?teachingOnly=true so HRPage.jsx's Staff tab (which wants
    // every staff type) is completely unaffected.
    if (req.query.teachingOnly === 'true') {
      const Assignments3 = tenantModel('teaching_assignments', tenantContext(req));
      const assignedTeacherIds = await Assignments3.distinct('teacherId', { schoolId });
      filter.$or = [
        { staffType: 'teacher' },
        { subjects: { $exists: true, $ne: [] } },
        { id:     { $in: assignedTeacherIds } },
        { userId: { $in: assignedTeacherIds } },
      ];
    }

    // Each word matched independently, ALL required (2026-09 fix — see
    // the identical bug/fix in students.js GET /): firstName and
    // lastName are separate fields, so a single regex built from "John
    // Doe" could never match either one alone — a full-name search
    // silently returned zero staff no matter how exactly the name was
    // typed.
    if (req.query.search?.trim()) {
      const terms = req.query.search.trim().split(/\s+/)
        .map(t => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
      filter.$and = terms.map(rx => ({
        $or: [
          { firstName: rx }, { lastName: rx }, { email: rx },
          { staffId: rx }, { phone: rx },
        ],
      }));
    }

    const viewFull   = await _canViewFullData(req);
    const projection = viewFull ? FULL_PROJECTION : LIMITED_PROJECTION;

    const Teachers = tenantModel('teachers', tenantContext(req));
    const [docs, total] = await Promise.all([
      Teachers.find(filter)
        .sort({ lastName: 1, firstName: 1 })
        .skip(skip).limit(limit)
        .select(projection)
        .lean(),
      Teachers.countDocuments(filter)
    ]);

    let out = await _withSubjectNames(req, docs);
    // ?withTeaching=true adds `teaching` so pickers can list teachers first (utils/teaching-staff.js).
    if (req.query.withTeaching === 'true') {
      const isTeaching = await loadTeachingCheck(tenantContext(req), schoolId, docs);
      out = out.map((t, i) => ({ ...t, teaching: isTeaching(docs[i]) }));
    }
    return ok(res, out, paginate(page, limit, total));
  } catch (err) {
    console.error('[teachers GET]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/teachers/unlinked-accounts ─────────────────────────
   Real gap this closes: a login account for a staff-type role (invited
   via Settings, or granted superadmin via the platform console) has
   never been required to have a matching HR staff profile — the two
   systems (users/settings vs. teachers/HR) are entirely independent,
   and there was previously no way to find "who has a login but no HR
   record" short of a manual database query. Confirmed live: a school's
   own superadmin, added as the very first account when the school was
   provisioned, had zero HR presence at all.

   Returns active, non-parent/student/guardian users at this school who
   have no `teachers` document linking back to them — candidates HR can
   "activate" (give a real staff profile) without re-typing their name/
   email from scratch or risking a duplicate login. Placed BEFORE
   GET /:id in this file specifically so Express never matches this path
   as an :id param. */
const _NON_STAFF_ROLES = ['parent', 'guardian', 'student'];
router.get('/unlinked-accounts', authMiddleware, PLAN, MODGATE, rbac('teachers', 'create', 'create'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const [users, linkedTeachers] = await Promise.all([
      tenantModel('users', tenantContext(req))
        .find({ schoolId, isActive: { $ne: false }, role: { $nin: _NON_STAFF_ROLES } })
        .select('id name email role')
        .sort({ name: 1 })
        .limit(500)
        .lean(),
      tenantModel('teachers', tenantContext(req))
        .find({ schoolId, userId: { $ne: null } })
        .select('userId')
        .lean(),
    ]);
    const linkedIds = new Set(linkedTeachers.map(t => t.userId).filter(Boolean));
    const unlinked = users.filter(u => !linkedIds.has(u.id));
    return ok(res, unlinked);
  } catch (err) {
    console.error('[teachers GET/unlinked-accounts]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/teachers/:id ───────────────────────────────────── */
router.get('/:id', authMiddleware, PLAN, MODGATE, rbac('teachers', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const projection = (await _canViewFullData(req)) ? FULL_PROJECTION : LIMITED_PROJECTION;
    const Teachers = tenantModel('teachers', tenantContext(req));
    const paramId  = req.params.id;
    let doc = await Teachers.findOne({ id: paramId, schoolId }).select(projection).lean();
    if (!doc && /^[a-f\d]{24}$/i.test(paramId)) {
      try { doc = await Teachers.findOne({ _id: new mongoose.Types.ObjectId(paramId), schoolId }).select(projection).lean(); } catch { /* ignore */ }
    }
    if (!doc) return E.notFound(res, 'Teacher not found');
    return ok(res, (await _withSubjectNames(req, [doc]))[0]);
  } catch (err) {
    console.error('[teachers GET/:id]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/teachers ─ Create teacher ────────────────────── */
router.post('/', authMiddleware, PLAN, MODGATE, rbac('teachers', 'create', 'create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const { data, error } = _validate(TeacherCreateSchema, req.body);
    if (error) return E.validation(res, error);

    /* Shared with HR recruitment's create-and-hire path so the two can
       never produce different staff documents (see utils/staff-record.js).
       'staff member', not 'teacher' in the duplicate message: this
       collection is the whole-staff directory. */
    const result = await createStaffRecord({ schoolId, userId, data });
    if (!result.ok) {
      if (result.code === 'EXTRA_ROLES') {
        return E.validation(res, [{ field: 'extraRoles', message: `Unknown responsibility: ${result.invalid.join(', ')}` }]);
      }
      if (result.code === 'DUPLICATE') {
        return E.conflict(res, `A staff member with email '${data.email}' already exists`);
      }
    }

    // staffType/role separation audit (2026-08): no implicit
    // staffType-as-role-key cascade here (see PUT /:id's comment).
    return created(res, result.doc);
  } catch (err) {
    if (err.code === 11000) return E.conflict(res, 'A staff member with those details already exists');
    console.error('[teachers POST]', err);
    return E.serverError(res);
  }
});

/* ── PUT /api/teachers/:id ───────────────────────────────────── */
router.put('/:id', authMiddleware, PLAN, MODGATE, rbac('teachers', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const { data, error } = _validate(TeacherUpdateSchema, req.body);
    if (error) return E.validation(res, error);

    const extraRolesCheck = await validateExtraRoles(schoolId, data.extraRoles);
    if (!extraRolesCheck.ok) {
      return E.validation(res, [{ field: 'extraRoles', message: `Unknown responsibility: ${extraRolesCheck.invalid.join(', ')}` }]);
    }

    // Immutable fields
    delete data.staffId;
    delete data.schoolId;
    delete data.id;

    // Resolve the record being edited FIRST, dual-id-safe — mirrors GET
    // /:id exactly. Staff records created before the UUID `id` migration
    // (or imported without one) are only findable by Mongo _id, and GET /'s
    // own response normalizes `id: d.id || d._id?.toString()` for the
    // client, so req.params.id may in fact BE the _id string, not a real
    // UUID. Every downstream check below must resolve and target this SAME
    // document unambiguously (by _id, which always exists) — filtering by
    // `id` alone, as this route used to, silently matched nothing for such
    // a record on the actual update, and WORSE, on the duplicate-email
    // check's exclusion below: `{id: {$ne: req.params.id}}` compares
    // against a field that's undefined on the very record being edited, so
    // `undefined !== req.params.id` is trivially true — the record matched
    // ITSELF as a "duplicate" on every save that included its own
    // unchanged email. Confirmed live: an admin editing "Ms. Ann Wanjiku"
    // (no UUID id, resolvable only by _id) got "Email ... already used by
    // another staff member" attempting to save any change at all.
    const Teachers = tenantModel('teachers', tenantContext(req));
    const paramId = req.params.id;
    let existingDoc = await Teachers.findOne({ id: paramId, schoolId }).lean();
    if (!existingDoc && /^[a-f\d]{24}$/i.test(paramId)) {
      try { existingDoc = await Teachers.findOne({ _id: new mongoose.Types.ObjectId(paramId), schoolId }).lean(); } catch { /* ignore */ }
    }
    if (!existingDoc) return E.notFound(res, 'Teacher not found');

    // An older open page re-submits the whole record, so this can also
    // re-detect a standing conflict the edit itself did not introduce.
    if (data.email) {
      const emailConflict = await Teachers.findOne({ schoolId, email: data.email, _id: { $ne: existingDoc._id } }).lean();
      // 'staff member', not 'teacher' — see the POST route's identical note above.
      if (emailConflict) return E.conflict(res, `Email '${data.email}' is already used by another staff member`);
    }

    // Snapshot the PRIOR extraRoles/departmentId — already have them on
    // existingDoc from the resolve above, no separate fetch needed. Both
    // now ride on the JWT (see auth.js's _buildTokenPayload) so a change
    // here must revoke the linked user's existing sessions immediately —
    // the same policy already applied to a role change via settings.js's
    // PUT /users/:id — otherwise an HOD grant, removal, or department
    // reassignment would silently not take effect until their session
    // naturally expires (up to 8h).
    const priorExtraRoles   = data.extraRoles   !== undefined ? (existingDoc.extraRoles ?? [])    : undefined;
    const priorDepartmentId = data.departmentId !== undefined ? (existingDoc.departmentId ?? null) : undefined;

    // Two people editing at once (v5.325.0): see utils/edit-clash.js.
    const { doc, clashes } = await saveEdit(Teachers, existingDoc, data, userId);
    if (clashes) return clashReply(res, clashes, 'staff member');
    if (!doc) return E.notFound(res, 'Teacher not found');

    await noteStaffChange(tenantContext(req), existingDoc, doc, { by: userId, source: 'staff_form' });

    // staffType/role separation audit (2026-08): this route used to sync
    // `data.staffType` straight onto the linked user's `role` on every
    // save that included it — which, since the HR edit form resubmits
    // the whole record, meant on essentially every save. staffType is an
    // HR job-title field ("Marketing", "Front Office Assistant", ...),
    // not a controlled RBAC vocabulary — an admin fixing someone's phone
    // number could silently change their system role the moment staffType
    // happened not to already equal their real role, with zero
    // confirmation, zero audit log entry (unlike an intentional role
    // change), and zero indication anything RBAC-relevant had happened.
    // Role assignment now happens ONLY through the explicit, validated,
    // audited path: Settings -> Users (settings.js's PUT /users/:id,
    // which validates against the same role-validation.js allowlist and
    // — deliberately kept, since it's an explicit RBAC-triggered action,
    // not an accidental HR-edit side effect — cascades the new role back
    // onto teachers.staffType as a courtesy label sync). If a school
    // genuinely wants "changing someone's job title should also change
    // their system role" as a real workflow, that needs to be its own
    // explicit, confirmed action — not an implicit side effect of saving
    // an unrelated field on the HR profile form.

    if (doc.userId) {
      let jwtRelevantChange = false;

      if (priorExtraRoles !== undefined) {
        const before = new Set(priorExtraRoles);
        const after  = new Set(doc.extraRoles ?? []);
        if (before.size !== after.size || [...before].some(r => !after.has(r))) jwtRelevantChange = true;
      }
      if (priorDepartmentId !== undefined && priorDepartmentId !== (doc.departmentId ?? null)) {
        jwtRelevantChange = true;
      }

      if (jwtRelevantChange) {
        revokeUserTokens(doc.userId).catch(err =>
          console.warn('[teachers] token revocation on extraRoles/departmentId change (non-fatal):', err.message)
        );
      }
    }

    return ok(res, (await _withSubjectNames(req, [doc]))[0]);
  } catch (err) {
    console.error('[teachers PUT/:id]', err);
    return E.serverError(res);
  }
});

/* ── DELETE /api/teachers/bulk — HR "Delete Selected" ─────────────────────
   Deletes each staff record and ends its login (v5.289.0, see
   utils/staff-removal.js). A record that still teaches something, the
   actor's own record, or an administrator's record (for a non-admin) is
   skipped with the reason; the rest go ahead. Someone with role history or a
   line manager is kept as inactive, like DELETE /:id, so that history keeps
   its owner (v5.357.0). */
router.delete('/bulk', authMiddleware, PLAN, MODGATE, rbac('teachers', 'delete', 'delete'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0)
      return E.badRequest(res, 'ids array is required');
    if (ids.length > 200)
      return E.badRequest(res, 'Maximum 200 teachers per batch');
    if (!ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 100))
      return E.badRequest(res, 'ids must be strings');

    const ctx      = tenantContext(req);
    const Teachers = tenantModel('teachers', ctx);

    // Build a filter that handles both UUID id and legacy ObjectId-only records
    const isOid = id => /^[a-f\d]{24}$/i.test(id);
    const oidList = ids.filter(isOid).map(id => { try { return new mongoose.Types.ObjectId(id); } catch { return null; } }).filter(Boolean);
    const findFilter = {
      schoolId,
      $or: [
        { id: { $in: ids } },
        ...(oidList.length ? [{ _id: { $in: oidList } }] : []),
      ],
    };

    const found = await Teachers.find(findFilter).lean();
    if (found.length === 0) return E.notFound(res, 'No matching teachers found');

    let deleted = 0, archived = 0;
    const logins = { deactivated: 0, parent_kept: 0, already_inactive: 0, none: 0 };
    const skipped = [];
    for (const teacher of found) {
      const name = teacherName(teacher);
      const { user: login, ambiguous } = await findStaffLogin(ctx, schoolId, teacher);
      const problem = ambiguous
        ? 'shares an email with more than one login. Remove the right login in Settings → Users first.'
        : await removalProblem(req, ctx, teacher, login);
      if (problem) { skipped.push({ id: teacher.id || String(teacher._id), name, reason: `${name} ${problem}` }); continue; }

      const keep = await hasPerformanceRecords(ctx, teacher);
      const loginOutcome = await endStaffLogin(ctx, schoolId, login);
      if (keep) {
        await Teachers.updateOne({ schoolId, _id: teacher._id },
          { $set: { status: 'inactive', deletedAt: new Date().toISOString(), deletedBy: req.jwtUser.userId } });
        archived += 1;
      } else {
        const r = await Teachers.deleteOne({ schoolId, _id: teacher._id });
        if (!r.deletedCount) continue;
        deleted += 1;
      }
      logins[loginOutcome] += 1;
      AuditService.log({
        action: keep ? 'staff.deactivated' : 'staff.deleted', actor: req.jwtUser, schoolId,
        target: { type: 'teacher', id: teacher.id || String(teacher._id), label: name },
        details: { email: teacher.email || null, staffId: teacher.staffId || null, loginId: login?.id || null, login: loginOutcome },
        req,
      });
    }

    console.log(`[teachers] Bulk delete: ${deleted} deleted, ${skipped.length} skipped — school ${schoolId}`);
    return ok(res, {
      deleted,
      archived,
      // Logins whose staff access ended (kept for the existing banner).
      usersDeleted: logins.deactivated + logins.parent_kept,
      logins,
      skipped,
    });
  } catch (err) {
    console.error('[teachers DELETE/bulk]', err);
    return E.serverError(res);
  }
});

/* ── DELETE /api/teachers/:id ─ Soft-delete + end the login ──────────────
   Same rules as /bulk (utils/staff-removal.js); the record is kept,
   marked inactive. */
router.delete('/:id', authMiddleware, PLAN, MODGATE, rbac('teachers', 'delete', 'delete'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const paramId = req.params.id;
    const isOid   = /^[a-f\d]{24}$/i.test(paramId);
    const delFilter = isOid
      ? { $or: [{ id: paramId }, { _id: { $in: [new mongoose.Types.ObjectId(paramId)] } }], schoolId }
      : { id: paramId, schoolId };

    const ctx      = tenantContext(req);
    const Teachers = tenantModel('teachers', ctx);
    const teacher  = await Teachers.findOne(delFilter).lean();
    if (!teacher) return E.notFound(res, 'Teacher not found');

    const name = teacherName(teacher);
    const { user: login, ambiguous } = await findStaffLogin(ctx, schoolId, teacher);
    const problem = ambiguous
      ? 'shares an email with more than one login. Remove the right login in Settings → Users first.'
      : await removalProblem(req, ctx, teacher, login);
    if (problem) return fail(res, 'STAFF_IN_USE', `${name} ${problem}`, 409);

    const loginOutcome = await endStaffLogin(ctx, schoolId, login);
    await Teachers.updateOne(
      { schoolId, _id: teacher._id },
      { $set: { status: 'inactive', deletedAt: new Date().toISOString(), deletedBy: userId } },
    );
    AuditService.log({
      action: 'staff.deactivated', actor: req.jwtUser, schoolId,
      target: { type: 'teacher', id: teacher.id || String(teacher._id), label: name },
      details: { email: teacher.email || null, staffId: teacher.staffId || null, loginId: login?.id || null, login: loginOutcome },
      req,
    });
    return ok(res, { id: paramId, deleted: true, login: loginOutcome });
  } catch (err) {
    console.error('[teachers DELETE/:id]', err);
    return E.serverError(res);
  }
});

module.exports = router;
