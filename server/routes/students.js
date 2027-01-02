/* ============================================================
   Msingi — /api/students  (Resource Route)
   Server-side RBAC + plan gating + Zod validation
   Paginated, scoped to schoolId from JWT.
   Server generates admission numbers via atomic counter.
   ============================================================ */
const express  = require('express');
const { z }    = require('zod');
const { patchOf } = require('../utils/zod-patch');
const { v4: uuidv4 } = require('uuid');
const bcrypt   = require('bcryptjs');

const { authMiddleware }        = require('../middleware/auth');
const { moduleGate }     = require('../middleware/module-gate');
const { rbac, hasExplicitSubGrant } = require('../middleware/rbac');
const { planGate }              = require('../middleware/plan');
const { scopeMiddleware }       = require('../middleware/scopeMiddleware');
const ScopeEngine               = require('../utils/scopeEngine');
const { _model }                = require('../utils/model');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { isFullFinance } = require('../utils/full-finance');
const { HAS_LEFT, stillHere } = require('../utils/student-status');
const { nextFreeAdmissionNumber, reserveFreeAdmissionNumbers } = require('../utils/counters');
const { mergeStudentData } = require('../utils/student-merge');
const { ok, created, fail, paginate, parsePagination, E, strParam } = require('../utils/response');
const { applyOptimisticLock } = require('../utils/optimistic-lock');
const { checkEdit, same, clashReply } = require('../utils/edit-clash');
const AuditService            = require('../services/audit');
const shareService            = require('../services/shareService');
const { linkExistingGuardians, resolveGuardianEmailChange, relinkByEmail } = require('../utils/guardian-linking');
const { LEARNER_SHAPE, LEARNER_FIELDS, applyLearnerFields, learnerTypesEnabled } = require('../utils/learner-type');
const { rateFromBody, saveRate, getRate } = require('../utils/learner-rates');
const { canMedical, studentFor } = require('../utils/medical-access');
const { forbiddenForSelfServiceRole } = require('../utils/self-service-scope');
const { provisionIdentityForUser } = require('../utils/provision-identities');
const { revokeUserTokens, revokeIdentityTokens } = require('../utils/token-version');
const { enqueueBatch } = require('../utils/email-queue');
const { recordClassHistory, yearForClass, yearIdOf } = require('../utils/class-history');
const { resolveCurrentPeriod } = require('./academic-config');

const { staleStreamChoice } = require('../utils/stream-class-move');
const { moveMarksToNewStream } = require('../utils/marks-follow-stream');
const { notOffered } = require('../utils/enrolment-fit');

const router = express.Router();
const PLAN   = planGate('students');
const MODGATE = moduleGate('students');

/* Floor for the 4 sensitive students__* sub-permissions below (promote,
   portal_accounts, duplicates, purge) — matches each capability's
   PRE-EXISTING real access exactly (zero regression), so the only actual
   change for any of these roles is that OTHER roles can now be
   explicitly granted the same capability via Settings, where previously
   no amount of configuration could do that at all.
   - PORTAL_ACCOUNTS_FLOOR matches the hardcoded allowlist all 3 portal-
     account routes already enforced before this change.
   - SENSITIVE_FLOOR (promote/duplicates/purge) matches what the client's
     old `role === 'admin' || 'superadmin'` check already allowed through
     in practice — those two routes had no server-side floor of their own
     before this, relying entirely on the client hiding the button. */
const SENSITIVE_FLOOR = new Set(['admin', 'superadmin']);
const PORTAL_ACCOUNTS_FLOOR = new Set(['admin', 'superadmin', 'principal', 'deputy_principal']);

/* Medical Centre milestone 1 — the Student Profile's "Medical" tab
   (client/src/pages/students/StudentProfile.jsx, MedicalTab) has always
   posted this shape via PUT /students/:id { medical: {...} }, but this
   schema never declared a `medical` field — Zod silently strips unknown
   keys, so every "Edit medical info" save was a no-op. This is the fix,
   not a new field addition. Deliberately a plain sub-object (not its own
   collection) to match the storage shape the existing UI already reads/
   writes — see the dependency audit's "fix in place" decision. */
const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-', 'Unknown'];
const MedicalInfoSchema = z.object({
  bloodGroup:        z.enum(BLOOD_GROUPS).or(z.literal('')).optional(),
  allergies:         z.string().max(1000).optional(),
  conditions:        z.string().max(1000).optional(),
  disabilities:      z.string().max(1000).optional(),
  // Supersedes the legacy top-level `medicalNotes` (still accepted at
  // creation for a fast enrollment-time note; see the mirroring logic in
  // POST / below). This is the field the Medical tab shows/edits going
  // forward.
  notes:             z.string().max(2000).optional(),
  emergencyName:     z.string().max(200).optional(),
  emergencyPhone:    z.string().max(30).optional(),
  emergencyRelation: z.string().max(100).optional(),
  doctorName:        z.string().max(200).optional(),
  doctorPhone:       z.string().max(30).optional(),
  vaccinations:      z.string().max(1000).optional(),
  // Parent Medical Consent — recordedAt/recordedBy are deliberately NOT
  // part of this client-facing schema; PUT /:id stamps them itself only
  // when parentConsentGiven actually changes, same "server owns the
  // audit-trail metadata" posture as createdBy/updatedBy elsewhere.
  parentConsentGiven: z.boolean().optional(),
  parentConsentNotes: z.string().max(500).optional(),
  // Medical Centre milestone 4 — critical-condition flags that surface as
  // teacher-visible Alerts (GET /api/medical/alerts), distinct from and far
  // narrower than the full profile above. The three named examples from
  // the module spec get their own checkbox; anything else critical goes in
  // the free-text catch-all rather than an ever-growing boolean list.
  severeAllergy:      z.boolean().optional(),
  hasAsthma:          z.boolean().optional(),
  hasEpilepsy:        z.boolean().optional(),
  otherCriticalAlert: z.string().max(300).optional(),
});

/* ── Validation schemas ─────────────────────────────────────── */
const GENDERS = ['male', 'female', 'other', 'prefer_not_to_say'];
const StudentCreateSchema = z.object({
  admissionNumber: z.string().max(50).trim().optional(), // manual override; server auto-generates if omitted
  firstName:      z.string().min(1).max(100).trim(),
  lastName:       z.string().min(1).max(100).trim(),
  middleName:     z.string().max(100).trim().optional(),
  dateOfBirth:    z.string().optional(),
  // The form's blank choice arrives as '': the same as not giving one.
  gender:         z.preprocess(v => (v === '' ? undefined : v), z.enum(GENDERS).optional()),
  nationality:    z.string().max(100).trim().optional(),
  religion:       z.string().max(100).trim().optional(),
  email:          z.string().trim().email().optional().or(z.literal('')), // the student's own address; schoolEmail is the school's
  phone:          z.string().max(30).trim().optional(),
  // Association fields — nullable so they can be explicitly cleared (e.g. removing from a stream)
  classId:        z.string().nullish(),
  className:      z.string().nullish(),
  streamId:       z.string().nullish(),
  streamName:     z.string().nullish(),
  sectionId:      z.string().nullish(),
  houseId:        z.string().nullish(),
  keyStageId:     z.string().nullish(),
  // Intake year/term — which academic year/term this student was enrolled in.
  // Defaulted client-side from the live-resolved current period (see
  // client/src/hooks/useCurrentAcademicPeriod.js) but always overridable.
  enrollmentAcademicYearId: z.string().nullish(),
  enrollmentTermId:         z.string().nullish(),
  parentName:     z.string().max(200).trim().optional(),
  // .trim() before .email() — a copy-pasted address with stray leading/
  // trailing whitespace used to fail validation outright instead of being
  // silently cleaned up first, same class of friction as the trailing-
  // comma import bug these 3 fields hit in practice (fixed at the import
  // source in import-export.js; this is the equivalent hygiene for direct
  // edits through this route).
  parentEmail:    z.string().trim().email().optional().or(z.literal('')),
  parentPhone:    z.string().max(30).optional(),
  parentRelationship: z.string().max(50).optional(),
  // Mother / Father — 2026-09 field update. Declared here (not just
  // accepted implicitly) so bulk import's per-parent detail survives any
  // future edit through this same schema instead of being silently
  // stripped — zod drops unknown keys by default. See
  // server/utils/guardian-contact.js for the parentName/Email/Phone
  // derivation these feed; this schema itself does not derive anything,
  // it only accepts the raw values (import-export.js's _importStudents
  // does the derivation before these documents are ever built).
  motherName:      z.string().max(200).trim().optional(),
  motherEmail:     z.string().trim().email().optional().or(z.literal('')),
  motherPhone:     z.string().max(30).optional(),
  motherIdNumber:  z.string().max(50).trim().optional(),
  fatherName:      z.string().max(200).trim().optional(),
  fatherEmail:     z.string().trim().email().optional().or(z.literal('')),
  fatherPhone:     z.string().max(30).optional(),
  fatherIdNumber:  z.string().max(50).trim().optional(),
  primaryContact:  z.enum(['mother', 'father']).optional(),
  address:        z.string().max(500).optional(),
  medicalNotes:   z.string().max(2000).optional(), // legacy free-text field — see MedicalInfoSchema above for the Medical tab's actual shape
  medical:        MedicalInfoSchema.optional(),
  photo:          z.string().optional(),
  schoolEmail:    z.string().email().optional().or(z.literal('')),
  enrollmentDate: z.string().optional(),
  status:         z.enum(['active', 'inactive', 'suspended', 'graduated', 'transferred', 'withdrawn']).default('active'),
  // 2026-09 — flat-rate discount eligibility flags, resolved by
  // finance.js's _resolveAutoDiscounts() at invoice-generation time
  // against any active 'director'/'referral' discount_policies (the same
  // mechanism enrollmentDate feeds for sibling discounts).
  isDirectorFamily: z.boolean().optional(),
  isReferralFamily: z.boolean().optional(),
  // Regular / part-time, where they learn, days and hours (v5.322.0).
  // Dropped unless the school has switched this on: see utils/learner-type.js.
  ...LEARNER_SHAPE,
  customFields:   z.record(z.unknown()).optional(),
});

const StudentUpdateSchema = patchOf(StudentCreateSchema).omit({ status: true }).extend({
  status: z.enum(['active', 'inactive', 'suspended', 'graduated', 'transferred', 'withdrawn']).optional(),
  // On an edit, '' means "clear it", so it is saved as empty (null). A student
  // with no gender on file can then still have anything else edited.
  gender: z.enum(GENDERS).nullable().or(z.literal('').transform(() => null)).optional(),
  // What the changed fields held when the form was opened. Compared, never stored.
  _base: z.record(z.string(), z.unknown()).optional(),
  /* ── Sharing consent (report sharing, Phase 1) ──────────────────
     Two independent switches, both optional (absent = unchanged):
       name  — the child's first name + surname initial may appear on a
               shared report card / achievement / Wrapped card;
       photo — the child's photo may appear on it. A photo identifies a
               child outright, so it is only ever rendered when this is
               explicitly true, re-checked at render time (shareService
               _photoConsentActive), never cached on the share.
     recordedAt/recordedBy are deliberately NOT accepted from the client:
     PUT /:id stamps them itself, only when a boolean actually changes —
     the same "server owns the audit-trail metadata" posture as
     medical.parentConsent* below. Withdrawing either one instantly
     revokes every active share for this child (QA MUST-FIX), so a link
     minted a minute ago stops resolving the moment consent is pulled. */
  sharingConsent: z.object({
    name:  z.boolean().optional(),
    photo: z.boolean().optional(),
  }).optional(),
});

function _validate(schema, data) {
  const result = schema.safeParse(data);
  if (!result.success) {
    return { error: result.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) };
  }
  return { data: result.data };
}

const _editClash = (res, fields) => clashReply(res, fields, 'student');

async function _getAdmConfig(schoolId) {
  const doc = await _model('schools').findOne({ id: schoolId }, { admissionConfig: 1 }).lean();
  return doc?.admissionConfig || {};
}

/* The rate sent with a student, ignored entirely while the school's
   Regular / part-time switch is off. */
const _payFor = (req, admCfg) => (learnerTypesEnabled(admCfg) ? rateFromBody(req) : { rate: undefined });

/* ── Identifier-form resolver ───────────────────────────────────
   Student docs reference classes/streams by whichever identifier was
   current when they were written: UUID `id` (post-migration) or Mongo
   `_id` string (pre-migration / imports). A filter that compares one
   form misses docs written under the other. Given one form, return
   EVERY form the entity is known by so filters can $in-match all. */
async function _entityIdForms(col, schoolId, value) {
  const mongoose = require('mongoose');
  const or = [{ id: value }];
  if (mongoose.Types.ObjectId.isValid(value) && String(value).length === 24) {
    or.push({ _id: value });
  }
  let doc = null;
  // Helper has schoolId (not req), so build the tenant context inline.
  try { doc = await tenantModel(col, { schoolId }).findOne({ schoolId, $or: or }).select('id').lean(); } catch (_) {}
  const forms = new Set([value]);
  if (doc?.id)  forms.add(doc.id);
  if (doc?._id) forms.add(String(doc._id));
  return [...forms];
}

/* ── Display-name resolver (list pages) ─────────────────────────
   `className` is a denormalised DISPLAY copy of the class a student is
   in. Records written by imports, the demo seeder, or before that field
   existed carry a perfectly valid classId with no name, which rendered
   as a dash in the students list. GET /:id already resolves this live
   (see its own comment); this is the same fix batched for a whole page -
   one query, never one per row, so a page of 100 students still costs a
   single lookup. Display-only: a failed lookup must never block a list. */
async function _resolveClassNames(req, docs) {
  const ids = [...new Set(
    docs.filter(d => d.classId && !d.className).map(d => String(d.classId))
  )];
  if (!ids.length) return docs;

  const mongoose = require('mongoose');
  const or = [{ id: { $in: ids } }];
  const oids = ids.filter(v => mongoose.Types.ObjectId.isValid(v) && v.length === 24);
  if (oids.length) or.push({ _id: { $in: oids } });

  let classes = [];
  try {
    // tenantModel injects schoolId; $or only widens the identifier form.
    classes = await tenantModel('classes', tenantContext(req))
      .find({ $or: or })
      .select('id name')
      .lean();
  } catch (_) { /* display-only */ }

  const nameById = {};
  for (const c of classes) {
    if (c.id)  nameById[String(c.id)]  = c.name;
    if (c._id) nameById[String(c._id)] = c.name;
  }
  for (const d of docs) {
    if (!d.className && d.classId && nameById[String(d.classId)]) {
      d.className = nameById[String(d.classId)];
    }
  }
  return docs;
}

/* ── GET /api/students/stats ─ Aggregate overview for dashboard ─ */
router.get('/stats', authMiddleware, PLAN, MODGATE, rbac('students', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const Students = tenantModel('students', tenantContext(req));

    const [byStatus, byGender, byClass, partTimeByStatus] = await Promise.all([
      Students.aggregate([
        { $match: { schoolId } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
        { $sort: { count: -1 } }
      ]),
      Students.aggregate([
        { $match: { schoolId, status: 'active' } },
        { $group: { _id: '$gender', count: { $sum: 1 } } },
        { $sort: { count: -1 } }
      ]),
      Students.aggregate([
        { $match: { schoolId, status: 'active' } },
        { $group: { _id: '$classId', className: { $first: '$className' }, count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 10 }
      ]),
      // Part-time learners (utils/learner-type.js), counted apart so the Dashboard can show
      // "120 regular · 15 part-time". A learner with no type is regular, as everywhere else.
      Students.aggregate([
        { $match: { schoolId, learnerType: 'part_time' } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
    ]);

    // Resolve class names for entries that were imported without a denormalised className
    const unresolved = byClass.filter(c => c._id && !c.className);
    if (unresolved.length) {
      const mongoose = require('mongoose');
      const ids      = unresolved.map(c => c._id);
      const Classes  = tenantModel('classes', tenantContext(req));
      const classDocs = await Classes.find({
        schoolId,
        $or: [
          { id:  { $in: ids } },
          ...(ids.some(id => id?.length === 24)
            ? [{ _id: { $in: ids.filter(id => id?.length === 24).map(id => { try { return new mongoose.Types.ObjectId(id); } catch { return null; } }).filter(Boolean) } }]
            : []),
        ],
      }).select('id _id name').lean();

      const nameById = {};
      for (const c of classDocs) nameById[c.id || c._id.toString()] = c.name;
      for (const entry of byClass) {
        if (entry._id && !entry.className) entry.className = nameById[entry._id] ?? entry._id;
      }
    }

    const enrolled = byStatus.reduce((a, s) => a + s.count, 0);
    // "On roll" means the same set the default register shows: soft-deleted,
    // withdrawn, graduated and transferred records are not on the roll. Keep
    // `enrolled` for consumers that need every stored record.
    const total = byStatus
      .filter(s => !HAS_LEFT.includes(s._id))
      .reduce((a, s) => a + s.count, 0);
    const active = byStatus.find(s => s._id === 'active')?.count ?? 0;

    // Same "on roll" and "active" meaning as total/active above, for part-timers only.
    const partTimeTotal  = partTimeByStatus.filter(s => !HAS_LEFT.includes(s._id)).reduce((a, s) => a + s.count, 0);
    const partTimeActive = partTimeByStatus.find(s => s._id === 'active')?.count ?? 0;
    const byLearnerType = {
      regular:  { total: total - partTimeTotal,  active: active - partTimeActive },
      partTime: { total: partTimeTotal,          active: partTimeActive },
    };

    return ok(res, { total, enrolled, active, byStatus, byGender, byClass, byLearnerType });
  } catch (err) { console.error('[students GET /stats]', err); return E.serverError(res); }
});

/* Canonical YYYY-MM-DD for a dateOfBirth stored in either ISO
   ("2020-10-30") or US slash ("10/30/2020") form — confirmed live
   (2026-10-19): the SAME student's own duplicate records carried both
   formats, so a straight string comparison between two genuine
   duplicates never matched. Returns null for anything unparseable —
   never treated as a match signal. */
function _normalizeDob(dob) {
  if (!dob) return null;
  const s = String(dob).trim();
  // ISO: YYYY-MM-DD (date part only, ignoring any time component).
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // US slash: MM/DD/YYYY — confirmed live as the other real format this
  // data uses (the exact pair that originally failed to match: the same
  // duplicate child stored as "2020-10-30" on one record and "10/30/2020"
  // on another). Matched directly by regex rather than new Date(...),
  // which parses a non-ISO string in the LOCAL timezone while an ISO
  // string is parsed as UTC — in any timezone east of UTC that mismatch
  // silently shifts one of the two dates by a day, which is exactly the
  // bug this function exists to avoid.
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}
function _normName(s) { return (s || '').trim().toLowerCase(); }

/* Whether two student docs are plausibly the SAME real child — either
   signal is sufficient on its own:
     - the same (non-blank) admission number, or
     - the same first+middle+last name AND the same date of birth.
   A shared name alone is not enough (two different children can share
   a common name); requiring DOB too keeps false positives effectively
   impossible while still catching a re-import that assigned the
   duplicate a brand-new admission number (2026-10-19, reported
   directly — "a student is appearing so many times... why does the
   system allow?"). */
function _sameStudentIdentity(a, b) {
  if (a.admissionNumber && b.admissionNumber && a.admissionNumber === b.admissionNumber) return true;
  const aDob = _normalizeDob(a.dateOfBirth), bDob = _normalizeDob(b.dateOfBirth);
  if (!aDob || !bDob || aDob !== bDob) return false;
  return _normName(a.firstName) === _normName(b.firstName)
      && _normName(a.lastName)  === _normName(b.lastName)
      && _normName(a.middleName) === _normName(b.middleName);
}

/* ── GET /api/students/duplicates ─ Find students who are plausibly the
   SAME real child entered more than once (2026-09, extended 2026-10-19)
   ──────────────────────────────────────────────────────────────────
   Detection only — never deletes anything on its own. v5.75.0 stopped
   NEW admission-number duplicates from being created, but did nothing
   for ones already sitting in the data, and admission number alone
   misses a re-import that didn't recognise the student already existed
   and handed out a brand-new number instead of reusing the old one —
   confirmed live: the exact same child (same first/middle/last name,
   same date of birth, same stream) with THREE different admission
   numbers, from a bulk import. Two independent passes, merged into one
   list: admission-number groups (unchanged) and name+date-of-birth
   groups (new) — see _sameStudentIdentity above for why DOB is
   required alongside name, not name alone. */
router.get('/duplicates', authMiddleware, PLAN, MODGATE, rbac('students', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const Students = tenantModel('students', tenantContext(req));
    const Invoices = tenantModel('invoices', tenantContext(req));
    const Payments = tenantModel('payments', tenantContext(req));

    const admGroups = await Students.aggregate([
      { $match: { schoolId, admissionNumber: { $nin: [null, ''] } } },
      { $group: { _id: '$admissionNumber', count: { $sum: 1 }, docs: { $push: '$$ROOT' } } },
      { $match: { count: { $gt: 1 } } },
      { $sort: { _id: 1 } },
    ]);
    const admGroupedIdSets = admGroups.map(g => new Set(g.docs.map(d => d.id ?? String(d._id))));

    // Name+DOB pass — pulled unfiltered (schoolId only) rather than via a
    // $group on possibly-missing fields, since dateOfBirth needs the same
    // normalization GET already applies for display; grouping is done in
    // JS on the normalized key instead of in the aggregation pipeline.
    const allActive = await Students.find({ schoolId, firstName: { $nin: [null, ''] }, lastName: { $nin: [null, ''] } })
      .select('id firstName middleName lastName dateOfBirth admissionNumber gender classId className houseId status parentName parentEmail createdAt')
      .lean();

    // Same classId-without-className gap as the list (imports, seed data and
    // pre-backfill records) shows up in each duplicate group's "Class: —"
    // line. Resolved here for both passes at once — one lookup for the whole
    // set, never one per student.
    await _resolveClassNames(req, [...admGroups.flatMap(g => g.docs), ...allActive]);
    const byNameDob = new Map();
    for (const d of allActive) {
      const dob = _normalizeDob(d.dateOfBirth);
      if (!dob) continue; // no DOB on record — not enough to safely group by name alone
      const key = `${_normName(d.firstName)}|${_normName(d.middleName)}|${_normName(d.lastName)}|${dob}`;
      (byNameDob.get(key) ?? byNameDob.set(key, []).get(key)).push(d);
    }
    const nameGroups = [...byNameDob.entries()]
      .filter(([, docs]) => docs.length > 1)
      // Skip a name+DOB group that's an EXACT match (same set of ids) for
      // a group already found by admission number — report it once, not twice.
      .filter(([, docs]) => {
        const ids = new Set(docs.map(d => d.id ?? String(d._id)));
        return !admGroupedIdSets.some(admSet => admSet.size === ids.size && [...ids].every(id => admSet.has(id)));
      });

    if (admGroups.length === 0 && nameGroups.length === 0) {
      return ok(res, { groups: [], totalGroups: 0, totalDuplicateRecords: 0 });
    }

    // One pass to count linked invoices/payments for every student across
    // every group — used only to suggest which record to keep (the one
    // actually in use); the admin always makes the final call, never an
    // automatic deletion.
    const allIds = [
      ...admGroups.flatMap(g => g.docs.map(d => d.id ?? String(d._id))),
      ...nameGroups.flatMap(([, docs]) => docs.map(d => d.id ?? String(d._id))),
    ];
    const [invoiceCounts, paymentCounts] = await Promise.all([
      Invoices.aggregate([{ $match: { schoolId, studentId: { $in: allIds } } }, { $group: { _id: '$studentId', count: { $sum: 1 } } }]),
      Payments.aggregate([{ $match: { schoolId, studentId: { $in: allIds } } }, { $group: { _id: '$studentId', count: { $sum: 1 } } }]),
    ]);
    const invoiceCountById = Object.fromEntries(invoiceCounts.map(c => [c._id, c.count]));
    const paymentCountById = Object.fromEntries(paymentCounts.map(c => [c._id, c.count]));

    function _buildGroup(docs, { groupKey, label, matchType }) {
      const students = docs.map(d => {
        const id            = d.id ?? String(d._id);
        const invoiceCount  = invoiceCountById[id] ?? 0;
        const paymentCount  = paymentCountById[id] ?? 0;
        return {
          id, firstName: d.firstName, middleName: d.middleName, lastName: d.lastName,
          gender: d.gender, dateOfBirth: d.dateOfBirth, admissionNumber: d.admissionNumber,
          classId: d.classId, className: d.className,
          houseId: d.houseId, status: d.status,
          parentName: d.parentName, parentEmail: d.parentEmail,
          createdAt: d.createdAt,
          invoiceCount, paymentCount, linkedRecords: invoiceCount + paymentCount,
        };
      });

      // Suggests whichever record has more linked activity (invoices/
      // payments) — that's the one actually in use day to day. Ties go
      // to whichever was created first, since a later duplicate is more
      // likely to be the accidental re-entry. A suggestion only — never
      // acted on until the admin picks one via POST /duplicates/resolve.
      const recommended = [...students].sort((a, b) =>
        b.linkedRecords - a.linkedRecords ||
        new Date(a.createdAt || 0) - new Date(b.createdAt || 0)
      )[0];
      const recommendedReason = recommended.linkedRecords > 0
        ? `Has ${recommended.linkedRecords} linked invoice/payment record${recommended.linkedRecords === 1 ? '' : 's'} — the others have none or fewer.`
        : 'Created first — none of these have any invoices or payments yet.';

      return {
        groupKey, label, matchType,
        admissionNumber: matchType === 'admissionNumber' ? docs[0].admissionNumber : null,
        count: docs.length,
        students,
        recommendedKeepId: recommended.id,
        recommendedReason,
      };
    }

    const groupList = [
      ...admGroups.map(g => _buildGroup(g.docs, {
        groupKey: `adm:${g._id}`, label: `Admission No. ${g._id}`, matchType: 'admissionNumber',
      })),
      ...nameGroups.map(([key, docs]) => {
        const sample = docs[0];
        const fullName = [sample.firstName, sample.middleName, sample.lastName].filter(Boolean).join(' ');
        return _buildGroup(docs, {
          groupKey: `name:${key}`, label: `${fullName} (same name & date of birth)`, matchType: 'nameAndDateOfBirth',
        });
      }),
    ];

    return ok(res, {
      groups: groupList,
      totalGroups: groupList.length,
      totalDuplicateRecords: groupList.reduce((sum, g) => sum + g.count, 0),
    });
  } catch (err) {
    console.error('[students GET /duplicates]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/students/duplicates/resolve ─ Keep one, merge the rest
   of a duplicate group into it (2026-09, extended 2026-10-19) ───────
   Deliberately narrow: every id in `removeIds` must match `keepId` on
   _sameStudentIdentity (same admission number, OR same first/middle/
   last name AND date of birth) — this can only ever resolve a genuine
   duplicate group from GET /duplicates above, never touch an unrelated
   student by a mistaken or tampered id. Re-derived from the live DB
   documents here, never trusted from the client's request — the exact
   same discipline the admission-number-only version already had.

   MERGES, does not just delete (2026-09 audit — "how do you ensure the
   database is also aligned... no dead code after the delete"): the two
   records are the same real child, so their attendance, exam results,
   behaviour history, invoices/payments, and everything else with a
   studentId reference (see student-merge.js for the full list) is
   re-pointed onto the kept record BEFORE the removed one is deleted —
   never silently orphaned, never silently destroyed. See
   student-merge.js's own header for the one disclosed edge case this
   can't fully resolve on its own (a one-row-per-student collection can
   end up with two rows if both original records already had one). */
router.post('/duplicates/resolve', authMiddleware, PLAN, MODGATE, rbac('students', 'delete'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    // Was gated by plain rbac('students','delete') — the SAME coarse
    // action as deactivate AND purge, meaning any role holding either of
    // those already satisfied this merge-and-remove-a-record operation's
    // RBAC too. hasExplicitSubGrant closes that; admin/superadmin remain
    // an unconditional floor, matching the client's prior gate.
    if (!SENSITIVE_FLOOR.has(role) && !(await hasExplicitSubGrant(req, 'students', 'duplicates', 'delete'))) {
      return E.forbidden(res, 'Only admins, or roles explicitly granted this permission, can resolve duplicate students.');
    }
    const { keepId, removeIds } = req.body;

    if (!keepId || typeof keepId !== 'string') return E.badRequest(res, 'keepId is required');
    if (!Array.isArray(removeIds) || removeIds.length === 0) return E.badRequest(res, 'removeIds array is required');
    if (removeIds.length > 50) return E.badRequest(res, 'Maximum 50 records per resolve. Split into smaller batches.');

    const ctx      = tenantContext(req);
    const Students = tenantModel('students', ctx);

    const keeper = await Students.findOne({ id: keepId, schoolId }).select('id admissionNumber firstName middleName lastName dateOfBirth').lean();
    if (!keeper) return E.notFound(res, 'The student to keep was not found');

    const candidates = await Students.find({ id: { $in: removeIds }, schoolId })
      .select('id _id firstName middleName lastName dateOfBirth admissionNumber').lean();
    const toRemove = candidates.filter(c => _sameStudentIdentity(keeper, c));

    if (toRemove.length === 0) {
      return E.badRequest(res, 'None of removeIds match keepId on admission number or on name + date of birth — nothing was removed');
    }
    if (toRemove.length !== removeIds.length) {
      // Some requested ids didn't match — not part of THIS duplicate
      // group, or don't exist at all. Refuse the whole request rather
      // than silently deleting a subset, since the client's idea of the
      // group no longer matches reality.
      return E.badRequest(res, `${removeIds.length - toRemove.length} of the given record(s) do not match this group — refresh and try again`);
    }

    const mergedCounts = {};
    for (const s of toRemove) {
      const counts = await mergeStudentData(schoolId, ctx, s, keeper.id);
      for (const [col, n] of Object.entries(counts)) mergedCounts[col] = (mergedCounts[col] ?? 0) + n;
    }

    const mongoIds = toRemove.map(s => s._id);
    await Students.deleteMany({ _id: { $in: mongoIds }, schoolId });

    AuditService.log({
      action: 'student.deleted',
      actor:  req.jwtUser,
      schoolId,
      target: { type: 'student', id: 'bulk', label: `${toRemove.length} duplicate student(s) merged into ${keeper.firstName ?? ''} ${keeper.lastName ?? ''} (admission number ${keeper.admissionNumber})`.trim() },
      details: {
        count: toRemove.length,
        kept: { id: keeper.id, name: `${keeper.firstName ?? ''} ${keeper.lastName ?? ''}`.trim() },
        removed: toRemove.map(s => ({ id: s.id ?? String(s._id), name: `${s.firstName ?? ''} ${s.lastName ?? ''}`.trim() })),
        admissionNumber: keeper.admissionNumber,
        mergedRecords: mergedCounts,
      },
      req,
    });

    console.log(`[students/duplicates/resolve] ${userId} kept ${keeper.id}, merged and removed ${toRemove.length} duplicate(s) of admission number ${keeper.admissionNumber} in school ${schoolId}`);
    return ok(res, { kept: keeper.id, removed: toRemove.length, mergedRecords: mergedCounts });
  } catch (err) {
    console.error('[students POST /duplicates/resolve]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/students/duplicates/resolve-bulk ─ Resolve several
   duplicate groups in one request (2026-09, extended 2026-10-19) ────
   Same per-group validation as POST /duplicates/resolve above — every
   removeId is re-checked against its own keepId via _sameStudentIdentity —
   but applied independently per resolution, matching this codebase's
   established bulk-import convention (v5.70.0/v5.71.0/v5.74.0): one
   bad group is reported in `errors` and skipped, it never fails the
   whole batch. Same merge-then-delete treatment as the single-resolve
   route above (see student-merge.js) — every valid group's removed
   record(s) are re-pointed onto that group's own keeper before the
   final combined delete + ONE audit log entry for the whole batch. */
router.post('/duplicates/resolve-bulk', authMiddleware, PLAN, MODGATE, rbac('students', 'delete'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    if (!SENSITIVE_FLOOR.has(role) && !(await hasExplicitSubGrant(req, 'students', 'duplicates', 'delete'))) {
      return E.forbidden(res, 'Only admins, or roles explicitly granted this permission, can resolve duplicate students.');
    }
    const { resolutions } = req.body;

    if (!Array.isArray(resolutions) || resolutions.length === 0) {
      return E.badRequest(res, 'resolutions array is required');
    }
    if (resolutions.length > 50) {
      return E.badRequest(res, 'Maximum 50 groups per request. Split into smaller batches.');
    }

    const ctx      = tenantContext(req);
    const Students = tenantModel('students', ctx);

    const results = { resolved: 0, removed: 0, errors: [] };
    const allMongoIds   = [];
    const auditGroups   = [];
    const mergedCounts  = {};

    for (let i = 0; i < resolutions.length; i++) {
      const row = i + 1;
      const { keepId, removeIds } = resolutions[i] || {};

      if (!keepId || typeof keepId !== 'string') {
        results.errors.push({ row, message: 'keepId is required' }); continue;
      }
      if (!Array.isArray(removeIds) || removeIds.length === 0) {
        results.errors.push({ row, keepId, message: 'removeIds array is required' }); continue;
      }

      const keeper = await Students.findOne({ id: keepId, schoolId }).select('id admissionNumber firstName middleName lastName dateOfBirth').lean();
      if (!keeper) {
        results.errors.push({ row, keepId, message: 'Student to keep was not found' }); continue;
      }

      const candidates = await Students.find({ id: { $in: removeIds }, schoolId })
        .select('id _id firstName middleName lastName dateOfBirth admissionNumber').lean();
      const toRemove = candidates.filter(c => _sameStudentIdentity(keeper, c));

      if (toRemove.length !== removeIds.length) {
        // Same rule as the single-resolve route: refuse THIS group
        // rather than silently deleting a subset of it — every other
        // valid group in the batch still proceeds.
        results.errors.push({ row, keepId, message: `${removeIds.length - toRemove.length} of the given record(s) for this group do not match keepId — group skipped` });
        continue;
      }

      for (const s of toRemove) {
        const counts = await mergeStudentData(schoolId, ctx, s, keeper.id);
        for (const [col, n] of Object.entries(counts)) mergedCounts[col] = (mergedCounts[col] ?? 0) + n;
      }

      allMongoIds.push(...toRemove.map(s => s._id));
      auditGroups.push({
        kept:            { id: keeper.id, name: `${keeper.firstName ?? ''} ${keeper.lastName ?? ''}`.trim() },
        removed:         toRemove.map(s => ({ id: s.id ?? String(s._id), name: `${s.firstName ?? ''} ${s.lastName ?? ''}`.trim() })),
        admissionNumber: keeper.admissionNumber,
      });
      results.resolved++;
      results.removed += toRemove.length;
    }

    if (allMongoIds.length > 0) {
      await Students.deleteMany({ _id: { $in: allMongoIds }, schoolId });

      AuditService.log({
        action: 'student.deleted',
        actor:  req.jwtUser,
        schoolId,
        target: { type: 'student', id: 'bulk', label: `${results.removed} duplicate student(s) merged across ${results.resolved} group(s)` },
        details: { count: results.removed, groups: auditGroups, mergedRecords: mergedCounts },
        req,
      });

      console.log(`[students/duplicates/resolve-bulk] ${userId} resolved ${results.resolved} group(s), removed ${results.removed} duplicate(s) in school ${schoolId}`);
    }

    return ok(res, { ...results, mergedRecords: mergedCounts }, null, results.errors.length > 0 ? 207 : 200);
  } catch (err) {
    console.error('[students POST /duplicates/resolve-bulk]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/students ─ Paginated list ─────────────────────── */
router.get('/', authMiddleware, PLAN, MODGATE, rbac('students', 'read'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };

    // Status filter — default hides withdrawn/graduated/transferred and
    // soft-deleted records; pass ?status=all for everything.
    const statusParam = strParam(req.query.status);
    if (statusParam && statusParam !== 'all') {
      filter.status = statusParam;
    } else if (!statusParam) {
      filter.status = stillHere();
    }
    // (status=all → no status filter added)

    // strParam() guards against NoSQL operator injection (?classId[$ne]=x etc.)
    const classId       = strParam(req.query.classId);
    const streamId      = strParam(req.query.streamId);
    const sectionKey    = strParam(req.query.sectionKey);
    const enrollmentYear = strParam(req.query.enrollmentYear);
    const houseId       = strParam(req.query.houseId);
    const keyStageId    = strParam(req.query.keyStageId);
    const gender        = strParam(req.query.gender);

    // Stream/class references may be stored on student docs as either the UUID
    // `id` or the Mongo `_id` string (pre-migration / imported records), so
    // every filter matches ALL identifier forms of the selected entity.
    if (streamId)   filter.streamId   = { $in: await _entityIdForms('streams', schoolId, streamId) };
    if (houseId)    filter.houseId    = houseId;
    if (keyStageId) filter.keyStageId = keyStageId;
    if (gender)     filter.gender     = gender;
    // Regular / part-time and where they learn (v5.322.0). No type = regular.
    const learnerType  = strParam(req.query.learnerType);
    const learningMode = strParam(req.query.learningMode);
    if (learnerType === 'part_time')    filter.learnerType = 'part_time';
    else if (learnerType === 'regular') filter.learnerType = { $ne: 'part_time' };
    if (learningMode) filter.learningMode = learningMode;

    // Section filter — resolve sectionKey → list of classIds, then filter students
    if (sectionKey) {
      // Include BOTH identifier forms of every class in the section — and note
      // `_id` is always present, so classes without a UUID are not dropped.
      const sectionClassIds = await tenantModel('classes', tenantContext(req))
        .find({ schoolId, sectionKey })
        .select('id').lean()
        .then(docs => docs.flatMap(d => [d.id, String(d._id)].filter(Boolean)));

      if (sectionClassIds.length === 0) {
        // No classes in this section → return empty immediately
        return ok(res, [], paginate(1, limit, 0));
      }
      // If classId is also set, honour it only if it belongs to the section
      if (classId) {
        const classForms = await _entityIdForms('classes', schoolId, classId);
        const within = classForms.filter(f => sectionClassIds.includes(f));
        filter.classId = within.length ? { $in: within } : '__no_match__';
      } else {
        filter.classId = { $in: sectionClassIds };
      }
    } else if (classId) {
      filter.classId = { $in: await _entityIdForms('classes', schoolId, classId) };
    }

    // Enrolment year — ISO date strings sort lexicographically so range works
    if (enrollmentYear && /^\d{4}$/.test(enrollmentYear)) {
      filter.enrollmentDate = {
        $gte: `${enrollmentYear}-01-01`,
        $lte: `${enrollmentYear}-12-31`,
      };
    }

    // Dashboard's "recently added" activity feed — filters by createdAt (a
    // record-creation timestamp), deliberately distinct from enrollmentDate
    // above (a nominal, sometimes-backdated academic date). "Students added
    // in the selected period" should reflect actual system activity, not a
    // manually-entered enrollment date that could predate the record itself.
    if (req.query.dateFrom || req.query.dateTo) {
      filter.createdAt = {};
      if (req.query.dateFrom) filter.createdAt.$gte = new Date(req.query.dateFrom);
      if (req.query.dateTo)   filter.createdAt.$lte = new Date(`${req.query.dateTo}T23:59:59.999Z`);
    }

    // Free-text search on name / admissionNumber / parent email (2026-09
    // fix — reported directly: a newly-enrolled student wasn't found by
    // search even though the school's total count included them).
    // firstName/lastName/middleName are separate fields, but a single
    // regex against "John Doe" can only ever match ONE field at a time —
    // "John Doe" never appears verbatim in a firstName ("John") or a
    // lastName ("Doe") alone, so a full-name search always returned zero
    // results, silently, no matter how exact the name was. Each word of
    // the search is now matched independently and ALL must be found
    // (possibly across different fields) — "John Doe" now requires one
    // field to contain "John" AND one to contain "Doe", which a single
    // name still satisfies trivially (only one word to match).
    if (req.query.search?.trim()) {
      const terms = req.query.search.trim().split(/\s+/)
        .map(t => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
      filter.$and = terms.map(rx => ({
        $or: [
          { firstName: rx }, { lastName: rx }, { middleName: rx },
          { admissionNumber: rx }, { parentEmail: rx },
        ],
      }));
    }

    // Enforce data access scope (teachers see only their assigned classes)
    ScopeEngine.applyToFilter(req, 'students', filter);
    if (ScopeEngine.hasNoAssignments(req, 'students')) {
      return ok(res, [], { ...paginate(page, limit, 0), noAssignments: true });
    }

    const Students = tenantModel('students', tenantContext(req));
    /* `?view=list` is the phone's register: the list row reads at most these
       fields. Without it the route returns the whole document — guardian
       arrays, medical notes, import leftovers — for every row. That is the
       difference between ~1 KB and ~10 KB per student on a 1,000-child roll,
       on the exact screen a bursar scrolls on a weak connection. The web
       console gets the same projection (audit finding 9); `view=list` remains accepted but changes nothing. */
    const LIST_FIELDS = [
      'id', 'firstName', 'lastName', 'middleName', 'admissionNumber',
      'classId', 'className', 'streamId', 'streamName', 'gender',
      'dateOfBirth', 'status', 'parentName', 'parentEmail', 'parentPhone',
      'photo', 'photoUrl', 'enrollmentDate', 'createdAt', // Dashboard Recently-Enrolled feed dates rows by createdAt
      'portalAccountActive', 'parentAccountActive',
      'hasPortalAccount', 'hasParentAccount',
      'houseId',      // the roster's House column and detail view read it (StudentList.jsx houseName(s.houseId))
      'learnerType', 'learningMode', 'partTimeSchedule', // Regular / part-time labels (v5.322.0)
      // medicalNotes intentionally not projected (PR59 review F4): no list
      // consumer reads it (create form starts from EMPTY; detail fetch
      // returns the full doc). studentFor() strips it regardless.
    ].join(' ');
    const [docs, total] = await Promise.all([
      Students.find(filter)
        .sort({ lastName: 1, firstName: 1 })
        .skip(skip).limit(limit)
        .select(LIST_FIELDS)
        .lean(),
      Students.countDocuments(filter)
    ]);

    await _resolveClassNames(req, docs);
    // Medical fields follow Medical Centre's own rows (v5.285.0); this list is already the caller's own students.
    const access = await _medicalAccess(req);
    return ok(res, docs.map(d => studentFor(d, access)), paginate(page, limit, total));
  } catch (err) {
    console.error('[students GET]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/students/:id ─ Single student ─────────────────── */
/* `hasPortalAccount`/`hasParentAccount`/`hasMotherAccount`/
   `hasFatherAccount` only ever mean "an account was created at some
   point" — nothing unsets them, so they kept showing "Active" on a
   student's profile even after the login behind them was disabled
   (deactivation cascade above, or a manual DELETE /:id/portal-account).
   These extra `*AccountActive` fields report the login's REAL, current
   state so the client can tell "Active" from "created but disabled"
   instead of treating both as the same green badge. */
async function _attachPortalAccountStatus(req, doc) {
  const { schoolId } = req.jwtUser;
  const Users = tenantModel('users', tenantContext(req));
  const studentDocId = doc.id || String(doc._id);

  const [studentUser, parentUser, motherUser, fatherUser] = await Promise.all([
    Users.findOne({ schoolId, studentId: studentDocId, role: 'student' }).select('isActive').lean(),
    doc.parentEmail ? Users.findOne({ schoolId, email: doc.parentEmail.toLowerCase().trim(), role: 'parent' }).select('isActive').lean() : null,
    doc.motherEmail ? Users.findOne({ schoolId, email: doc.motherEmail.toLowerCase().trim(), role: 'parent' }).select('isActive').lean() : null,
    doc.fatherEmail ? Users.findOne({ schoolId, email: doc.fatherEmail.toLowerCase().trim(), role: 'parent' }).select('isActive').lean() : null,
  ]);

  return {
    ...doc,
    portalAccountActive: studentUser ? studentUser.isActive !== false : null,
    parentAccountActive: parentUser  ? parentUser.isActive  !== false : null,
    motherAccountActive: motherUser  ? motherUser.isActive  !== false : null,
    fatherAccountActive: fatherUser  ? fatherUser.isActive  !== false : null,
  };
}

/* What this caller may see of a student's medical record (v5.285.0). */
async function _medicalAccess(req) {
  const profile = await canMedical(req, 'profile', 'read');
  return { profile, flags: profile || await canMedical(req, 'alerts', 'read') };
}

/* The condition flags of a student outside the caller's own classes stay
   hidden, as in GET /medical/alerts. */
async function _inStudentScope(req, doc) {
  if (!req.scope) return true;
  const filter = { schoolId: req.jwtUser.schoolId, _id: doc._id };
  ScopeEngine.applyToFilter(req, 'students', filter);
  return !!(await tenantModel('students', tenantContext(req)).findOne(filter).select('id').lean());
}

router.get('/:id', authMiddleware, PLAN, MODGATE, rbac('students', 'read'), scopeMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const Students = tenantModel('students', tenantContext(req));

    // Primary lookup by custom uuid `id` field
    let doc = await Students.findOne({ id: req.params.id, schoolId }).select('-__v').lean();

    // Fallback: some records (pre-migration) may only have MongoDB _id
    if (!doc) {
      try {
        doc = await Students.findOne({ _id: req.params.id, schoolId }).select('-__v').lean();
      } catch (_) { /* invalid ObjectId format — ignore, fall through to 404 */ }
    }

    if (!doc) return E.notFound(res, 'Student not found');
    // A parent or student only ever opens their own (v5.285.0).
    if (forbiddenForSelfServiceRole(req, { id: doc.id ?? String(doc._id) })) return E.forbidden(res);

    // Reported directly: profile Overview showed "Class: —" for a real,
    // active student, while the SAME record's Edit form correctly showed
    // both class and stream. Root cause: className/streamName are
    // denormalized display fields, never derived from classId/streamId
    // at read time — Edit resolves them live against the real class/
    // stream lists, Overview just prints whatever's stored. Confirmed
    // live: some older records have a perfectly valid classId/streamId
    // but blank className/streamName (never backfilled when those
    // fields were introduced). Resolved live here so display can never
    // drift from the real reference, matching what Edit already does —
    // no migration needed, and it self-heals for every such record.
    if (doc.classId) {
      const cls = await tenantModel('classes', tenantContext(req)).findOne({ schoolId, id: doc.classId }).select('name').lean();
      if (cls?.name) doc.className = cls.name;
    }
    if (doc.streamId) {
      const strm = await tenantModel('streams', tenantContext(req)).findOne({ schoolId, id: doc.streamId }).select('name').lean();
      if (strm?.name) doc.streamName = strm.name;
    }

    const access = await _medicalAccess(req);
    if (!access.profile && access.flags) access.flags = await _inStudentScope(req, doc);
    const view = studentFor(await _attachPortalAccountStatus(req, doc), access);
    return ok(res, { ...view, medicalAccess: { view: access.profile, edit: await canMedical(req, 'profile', 'update') } });
  } catch (err) {
    console.error('[students GET/:id]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/students ─ Create student ────────────────────── */
router.post('/', authMiddleware, PLAN, MODGATE, rbac('students', 'create', 'create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const { data, error } = _validate(StudentCreateSchema, req.body);
    if (error) return E.validation(res, error);

    const Students = tenantModel('students', tenantContext(req));

    // Use manually supplied number or auto-generate from school config.
    // Either way, checked against existing students first — nothing at
    // the DB layer stops a duplicate (students_admission is a lookup
    // index, not a unique one), and the counter alone can't be trusted:
    // a manually-supplied number (this field, or an existing student
    // imported with their real-world number) never advances it, so
    // auto-generation can otherwise walk straight into an already-used
    // number. See reserveFreeAdmissionNumbers' own comment for the full
    // story.
    const admCfg      = await _getAdmConfig(schoolId);
    const learnerError = applyLearnerFields(data, admCfg);
    if (learnerError) return E.validation(res, learnerError);
    const pay = await _payFor(req, admCfg);
    if (pay.forbidden) return E.forbidden(res, pay.forbidden);
    if (pay.error)     return E.validation(res, pay.error);
    const manualAdmNo = data.admissionNumber?.trim();
    let admissionNumber;
    if (manualAdmNo) {
      const taken = await Students.exists({ schoolId, admissionNumber: manualAdmNo });
      if (taken) return E.conflict(res, `Admission number '${manualAdmNo}' is already in use by another student.`);
      admissionNumber = manualAdmNo;
    } else {
      admissionNumber = await nextFreeAdmissionNumber(schoolId, admCfg,
        n => Students.exists({ schoolId, admissionNumber: n }));
    }
    delete data.admissionNumber;

    // Enrollment forms (StudentList.jsx's Add Student modal) still capture
    // the legacy top-level medicalNotes as a fast quick-entry field — mirror
    // it into the new medical.notes home so a nurse filling in the full
    // Medical tab later sees it already there, rather than two disconnected
    // "medical notes" fields drifting apart from day one.
    if (data.medicalNotes && !data.medical?.notes) {
      data.medical = { ...data.medical, notes: data.medicalNotes };
    }

    const doc = await Students.create({
      ...data,
      id:              uuidv4(),
      schoolId,
      admissionNumber,
      createdBy:       userId,
      updatedBy:       userId,
    });
    await saveRate(req, { studentId: doc.id }, pay.rate);

    return created(res, studentFor(doc.toObject ? doc.toObject() : doc, await _medicalAccess(req)));
  } catch (err) {
    if (err.code === 11000) return E.conflict(res, 'A student with those details already exists');
    console.error('[students POST]', err);
    return E.serverError(res);
  }
});

/* ── PUT /api/students/:id ─ Update student ─────────────────── */
router.put('/:id', authMiddleware, PLAN, MODGATE, rbac('students', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const { data, error } = _validate(StudentUpdateSchema, req.body);
    if (error) return E.validation(res, error);

    // Immutable server-generated fields — admissionNumber is handled
    // separately below (it's editable, just never silently changed).
    const base = data._base;
    delete data._base;
    delete data.schoolId;
    delete data.id;

    // Resolve the student first so we can target by _id (always present),
    // which handles pre-migration records that have no UUID `id` field.
    const Students = tenantModel('students', tenantContext(req));
    let existing = await Students.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) {
      try { existing = await Students.findOne({ _id: req.params.id, schoolId }).lean(); } catch (_) {}
    }
    if (!existing) return E.notFound(res, 'Student not found');

    // Regular / part-time, days and hours, and what a part-timer pays (v5.322.0).
    // Any other edit skips this, so it never depends on the school's settings.
    let pay = { rate: undefined };
    if (LEARNER_FIELDS.some(k => data[k] !== undefined) || req.body?.partTimeRate !== undefined) {
      const admCfg = await _getAdmConfig(schoolId);
      const learnerError = applyLearnerFields(data, admCfg);
      if (learnerError) return E.validation(res, learnerError);
      pay = await _payFor(req, admCfg);
      if (pay.forbidden) return E.forbidden(res, pay.forbidden);
      if (pay.error)     return E.validation(res, pay.error);
    }

    // The medical profile has its own row (v5.285.0). Someone without it was not
    // sent it either, so an unchanged or empty field is ignored, never saved over it.
    if (['medical', 'medicalNotes'].some(k => data[k] !== undefined) && !(await canMedical(req, 'profile', 'update'))) {
      const notes = (data.medicalNotes || '').trim();
      if (data.medical !== undefined || (notes && notes !== (existing.medicalNotes || '').trim())) {
        return E.forbidden(res, 'Needs Edit on Medical Centre → Student Medical Profile.');
      }
      delete data.medicalNotes;
    }

    // Two people editing at once (v5.323.0). After the medical check above, so a
    // clash can never hint at a medical detail the caller may not see.
    const { clashes, unchanged } = checkEdit(base, data, existing);
    if (pay.rate !== undefined && base && 'partTimeRate' in base) {
      const pick = r => r && { basis: r.basis, amount: r.amount };
      const now = pick(await getRate(tenantContext(req), schoolId, { studentId: existing.id || String(existing._id) }));
      if (!same(now, base.partTimeRate) && !same(now, pay.rate)) clashes.push('partTimeRate');
    }
    if (clashes.length) return _editClash(res, clashes);

    // Class reassignment — reported directly (2026-10-13): a student
    // moved to a different class via this form vanished from that
    // class's Markbook/Attendance for any non-floor teacher, while still
    // showing up fine on the Classes page. Root cause — Markbook/
    // Attendance scope a non-floor teacher to their own assigned STREAM
    // within the class (teaching_assignments requires one whenever the
    // class has streams at all), but nothing here ever re-validated
    // streamId against the NEW class — a stale value from the old class,
    // or simply null, both silently passed through, and an admin/floor
    // role viewing the Classes page never hits that stream filter at
    // all, so the gap was invisible from there. Defense in depth for the
    // client's own validation (StudentProfile.jsx): if the new class has
    // exactly one stream, resolve it automatically rather than block;
    // if it has more than one, a real streamId belonging to that class
    // is required.
    if (data.classId !== undefined && data.classId !== existing.classId) {
      const stale = await staleStreamChoice(tenantContext(req), { classId: data.classId, streamId: data.streamId });
      if (stale) return E.conflict(res, stale);
      const classStreams = await tenantModel('streams', tenantContext(req))
        .find({ schoolId, classId: data.classId }).select('id name').lean();
      if (classStreams.length > 0) {
        // Dual ID forms — a stream pre-dating the UUID `id` field has only
        // Mongo's own _id; the client sends whichever one it was given.
        const match = data.streamId
          ? classStreams.find(s => s.id === data.streamId || String(s._id) === data.streamId)
          : null;
        if (match) {
          data.streamId   = match.id ?? String(match._id); // normalize to the canonical form
          data.streamName = match.name ?? null; // keep the denormalized name in lockstep — never let it point at a different stream than streamId
        } else if (classStreams.length === 1) {
          const only = classStreams[0];
          data.streamId   = only.id ?? String(only._id);
          data.streamName = only.name ?? null;
        } else {
          return E.badRequest(res, 'This class has more than one stream — pick one for the student before saving, or they will be invisible to that stream\'s teacher in the Markbook and Attendance.');
        }
      } else if (data.streamId === undefined) {
        data.streamId   = null; // the new class has no streams — never carry over a stale one from the old class
        data.streamName = null;
      }
    }

    // Same gap, different trigger — reported directly (2026-10-15):
    // a student already correctly assigned to a stream was later found
    // with streamId:null while still in the SAME class, after an
    // unrelated profile edit. The class dropdown's own guard above only
    // fires when classId itself changes; this form's "No stream" option
    // is always selectable regardless, with nothing stopping an explicit
    // clear from silently demoting an already-stream-assigned student.
    // Nothing in this product ever asks an admin to deliberately
    // unassign a student FROM a stream while keeping them in the same
    // (streamed) class, so treat an explicit null here as the same
    // mistake, not a deliberate choice.
    if (data.classId === undefined && data.streamId === null && existing.streamId) {
      const sameClassStreams = await tenantModel('streams', tenantContext(req))
        .find({ schoolId, classId: existing.classId }).select('id').lean();
      if (sameClassStreams.length > 0) {
        return E.badRequest(res, 'This class has streams — a student already assigned to one cannot be cleared to "No stream" here.');
      }
    }

    // Admission number — reported directly (2026-09): "how do you edit
    // admission number of a student, if the system picks automatically."
    // The Student Profile edit form has always HAD this field, but it
    // was silently discarded here on every save with no error at all —
    // a save appeared to succeed while the number never actually
    // changed. Now handled like any other manual override: checked
    // against every OTHER student in the school first (the same
    // collision guard POST / already applies), so an edit can't
    // silently create the exact kind of duplicate v5.75.0 stopped at
    // creation time.
    if (data.admissionNumber !== undefined) {
      const newAdmNo = data.admissionNumber.trim();
      if (!newAdmNo) return E.badRequest(res, 'Admission number cannot be blank');
      if (newAdmNo !== existing.admissionNumber) {
        // Excluded by _id (always present, unlike the UUID `id` field —
        // see the pre-migration-record comment above) so this can never
        // accidentally match the very record being edited.
        const taken = await Students.exists({ schoolId, admissionNumber: newAdmNo, _id: { $ne: existing._id } });
        if (taken) return E.conflict(res, `Admission number '${newAdmNo}' is already in use by another student.`);
        data.admissionNumber = newAdmNo;
      } else {
        delete data.admissionNumber; // unchanged — nothing to write
      }
    }

    // Parent Medical Consent — recordedAt/recordedBy are server-stamped,
    // never trusted from the client, and only refreshed when the consent
    // VALUE actually changes; an unrelated edit (e.g. updating allergies)
    // must not silently overwrite who/when consent was last recorded.
    const prevMedical = existing.medical || {};
    let consentChanged = false;
    if (data.medical && data.medical.parentConsentGiven !== undefined) {
      consentChanged = data.medical.parentConsentGiven !== prevMedical.parentConsentGiven;
      data.medical = {
        ...data.medical,
        parentConsentRecordedAt: consentChanged ? new Date().toISOString() : prevMedical.parentConsentRecordedAt,
        parentConsentRecordedBy: consentChanged ? userId : prevMedical.parentConsentRecordedBy,
      };
    }

    /* ── Sharing consent (report sharing, Phase 1) ────────────────
       Same server-owns-the-audit posture as the medical block above:
       sharingConsentRecordedAt/By are stamped HERE, never trusted from
       the client, and only refreshed when a boolean ACTUALLY changes —
       an unrelated edit (updating allergies, changing class) must not
       silently overwrite who/when consent was last recorded. The stamp
       lives inside the sharingConsent object, mirroring
       medical.parentConsentRecordedAt. */
    const prevSharing = existing.sharingConsent || {};
    const sharingWithdrawn = [];
    if (data.sharingConsent) {
      const nextName  = data.sharingConsent.name;
      const nextPhoto = data.sharingConsent.photo;
      const nameChanged  = nextName  !== undefined && nextName  !== prevSharing.name;
      const photoChanged = nextPhoto !== undefined && nextPhoto !== prevSharing.photo;
      if (nameChanged  && nextName  === false) sharingWithdrawn.push('name');
      if (photoChanged && nextPhoto === false) sharingWithdrawn.push('photo');
      const sharingChanged = nameChanged || photoChanged;
      data.sharingConsent = {
        ...prevSharing,
        ...data.sharingConsent,
        sharingConsentRecordedAt: sharingChanged ? new Date().toISOString() : prevSharing.sharingConsentRecordedAt,
        sharingConsentRecordedBy: sharingChanged ? userId : prevSharing.sharingConsentRecordedBy,
      };
    }

    const { doc } = await applyOptimisticLock(
      Students,
      { ...unchanged, _id: existing._id },
      { ...data, updatedBy: userId }
    );

    // Another save landed between the check above and this one.
    if (!doc && Object.keys(unchanged).length && await Students.exists({ _id: existing._id, schoolId })) return _editClash(res, []);
    if (!doc) return E.notFound(res, 'Student not found');
    await saveRate(req, { studentId: existing.id || String(existing._id) }, pay.rate);

    // v5.320.0 — Status changed on this form: the logins follow, the same as
    // Deactivate and Reactivate. Without this a student marked graduated here
    // could still sign in and be messaged.
    const wasGone = HAS_LEFT.includes(existing.status), isGone = HAS_LEFT.includes(doc.status);
    if (wasGone !== isGone) {
      const cascade = isGone ? _cascadePortalOnDeactivate : _cascadePortalOnReactivate;
      await cascade(req, existing.id || String(existing._id)).catch(err =>
        console.error('[students PUT/:id] portal-login cascade failed:', err.message));
    }

    // v5.315.4 — a new stream in the SAME class: the student's marks for
    // this class follow them (see utils/marks-follow-stream.js). Without
    // this, older marks stayed under the old or empty stream and dropped
    // out of the new stream's teacher and class-teacher views. Non-fatal:
    // the profile edit itself has already been saved.
    if (doc.streamId && doc.streamId !== existing.streamId && String(doc.classId) === String(existing.classId)) {
      try {
        const moved = await moveMarksToNewStream(tenantContext(req), {
          schoolId, studentId: existing.id || String(existing._id), classId: doc.classId,
          oldStreamId: existing.streamId || null, newStreamId: doc.streamId,
        });
        if (moved) console.info(`[students] ${moved} mark(s) moved to stream ${doc.streamId} for student ${existing.id}`);
      } catch (err) {
        console.error('[students] moving marks to the new stream failed (non-fatal):', err.message);
      }
    }

    // Reported directly: an admin corrected a guardian's name here, but
    // the parent's own portal account kept showing the old one — this
    // route only ever wrote the student document. A parent portal
    // account is created once (POST /:id/activate-portal, 'guardian')
    // from whichever of these three name/email pairs it was created
    // for, and nothing has ever re-synced its `users.name` since.
    // Matched by email (lowercased/trimmed the same way activation
    // stores it), not by studentId alone, since one account can be
    // shared across siblings — only the slot whose NAME this edit
    // actually changed is touched, never the login email itself.
    //
    // Real recurrence, 2026-11-04: the v5.176.0 fix below matched ONLY
    // `guardianOf`, but a guardian's link to a student lives on EITHER
    // `studentIds` (primary guardian) or `guardianOf` (co-guardian) —
    // every other consumer of this relationship (parent-portal.js,
    // self-service-scope.js, timetable.js, report-cards.js) already
    // treats "studentIds ∪ guardianOf" as the authoritative set, per
    // parent-portal.js's own comment: "Primary guardians live in
    // studentIds, co-guardians in guardianOf." A primary guardian whose
    // account was never backfilled with a matching `guardianOf` entry
    // (common for accounts created before that field's introduction, or
    // by any path that only ever wrote `studentIds`) silently matched
    // ZERO documents here — updateOne's no-match is not an error, so
    // this swallowed catch never surfaced it — while the live
    // notification pipeline (notify-students.js) still finds that same
    // account by `studentIds` and sends the stale name regardless. Now
    // matches on the same union everyone else already relies on.
    const guardianSlots = [
      { nameField: 'parentName', emailField: 'parentEmail' },
      { nameField: 'motherName', emailField: 'motherEmail' },
      { nameField: 'fatherName', emailField: 'fatherEmail' },
    ];
    const studentDocId = existing.id || String(existing._id);

    // Reported 2026-11-16 (Trinitas): a parent's email was changed here but
    // notifications kept going to the old address. Parent notifications
    // (notify-students.js) go to the parent's LOGIN account (users.email),
    // and this route only ever changed the student record. Now, when a
    // guardian slot's email changes, the parent account linked to this
    // student under the OLD email moves to the new one — the same person,
    // so siblings sharing that account follow too. Skipped (and reported
    // back as guardianAccountSync) if another account already uses the new
    // address, rather than merging two people's accounts. Runs before the
    // name sync below, which looks the account up by the new email.
    //
    // v5.295.0 (2026-11-30): that "same person" assumption is now only made
    // when it is safe — see resolveGuardianEmailChange in
    // utils/guardian-linking.js. When the old email still belongs to the
    // parent of other children, the new email already has its own account,
    // or the email was cleared, this child is UNLINKED from the old account
    // (a correction to a different person) instead of being left on it.
    const guardianAccountSync = [];
    let guardianEmailChanged = false;
    for (const { emailField } of guardianSlots) {
      if (data[emailField] === undefined) continue;
      const oldEmail = (existing[emailField] || '').toLowerCase().trim();
      const newEmail = (doc[emailField] || '').toLowerCase().trim();
      if (!oldEmail || oldEmail === newEmail) continue;
      guardianEmailChanged = true;
      try {
        const Users = tenantModel('users', tenantContext(req));
        const change = await resolveGuardianEmailChange(schoolId, tenantContext(req), {
          studentId: studentDocId, oldEmail, newEmail, studentAfter: doc,
        });
        const account = change.account;
        if (change.action === 'none') continue;
        if (change.action === 'unlink') {
          guardianAccountSync.push({
            field: emailField, status: 'unlinked', from: oldEmail, to: newEmail || null,
            reason: `${account.name || oldEmail} (${oldEmail}) can no longer see this student in the parent portal.`,
          });
          AuditService.log({
            action: 'parent.student_unlinked', actor: req.jwtUser, schoolId,
            target: { type: 'user', id: account.id ?? String(account._id), label: account.name },
            details: { studentId: studentDocId, field: emailField, from: oldEmail, to: newEmail || null, reason: change.reason }, req,
          });
          // Security audit 2026-12 (P0-2b): the parent portal reads
          // studentIds/guardianOf from the JWT claims baked in at login,
          // not from the DB — without a bump this parent keeps seeing the
          // unlinked child until the token expires. Force a re-login so
          // the next token carries the corrected set.
          const unlinkedId = account.id ?? (account._id ? String(account._id) : null);
          if (unlinkedId) {
            await revokeUserTokens(unlinkedId).catch(err =>
              console.error('[guardian-unlink] token revocation failed:', err.message));
          }
          continue;
        }
        // 'move': the same parent changed address.
        await Users.updateOne({ _id: account._id }, { $set: { email: newEmail, updatedAt: new Date().toISOString() } });
        try { await relinkByEmail(schoolId, tenantContext(req), account.id ?? String(account._id), newEmail); } catch (_) { /* best-effort */ }
        guardianAccountSync.push({ field: emailField, status: 'updated', from: oldEmail, to: newEmail });
        AuditService.log({
          action: 'parent.login_email_changed', actor: req.jwtUser, schoolId,
          target: { type: 'user', id: account.id ?? String(account._id), label: account.name },
          details: { from: oldEmail, to: newEmail, via: `student ${studentDocId} ${emailField}` }, req,
        });
        // Tell both addresses: the old one so a wrong edit is noticed, the
        // new one so the parent knows what to sign in with.
        try {
          const emailUtil = require('../utils/email');
          if (typeof emailUtil.sendLoginEmailChanged === 'function') {
            const school = await _model('schools').findOne({ id: schoolId }).select('name systemEmail').lean();
            /* The result is reported, not discarded. A refused send - a
               school's own SMTP failing, or the daily platform allowance
               being used up - is counted as a failure by
               utils/email-queue.js, so the number below is the number of
               addresses that were NOT told. */
            enqueueBatch([oldEmail, newEmail].map(to => () => emailUtil.sendLoginEmailChanged({
              name: account.name, email: to, newEmail, schoolId, schoolName: school?.name, schoolEmail: school?.systemEmail,
            }))).then(summary => {
              if (summary && summary.failed) {
                console.warn(
                  `[students] ${summary.failed}/${summary.total} guardian email-change notices were NOT delivered`
                  + ' (the address change itself was saved).'
                );
              }
            }).catch(() => {});
          }
        } catch (_) { /* notice is best-effort */ }
      } catch (e) {
        guardianAccountSync.push({ field: emailField, status: 'skipped', reason: 'The parent login could not be updated. Update it from Settings → Users.' });
      }
    }

    // A changed or newly added guardian email that already has a parent
    // account: link this child to it (v5.295.0). Without this, an unlinked
    // child (above) would have no guardian account until someone re-ran
    // "activate portals". linkExistingGuardians only links an email that
    // matches exactly one parent account.
    const addedGuardianEmail = guardianSlots.some(({ emailField }) =>
      data[emailField] !== undefined && !existing[emailField] && doc[emailField]);
    if (guardianEmailChanged || addedGuardianEmail) {
      try { await linkExistingGuardians(schoolId, tenantContext(req), doc); }
      catch (e) { console.error('[students PUT/:id] guardian relink failed:', e.message); }
    }

    for (const { nameField, emailField } of guardianSlots) {
      if (data[nameField] === undefined || data[nameField] === existing[nameField]) continue;
      const email = (doc[emailField] || '').toLowerCase().trim();
      if (!email) continue;
      try {
        await tenantModel('users', tenantContext(req)).updateOne(
          { schoolId, role: 'parent', email, $or: [{ guardianOf: studentDocId }, { studentIds: studentDocId }] },
          { $set: { name: data[nameField], updatedAt: new Date().toISOString() } }
        );
      } catch (_) { /* non-fatal — the student edit itself already succeeded */ }
    }

    if (consentChanged) {
      AuditService.log({
        action: 'student.medical_consent_recorded', actor: req.jwtUser, schoolId,
        target: { type: 'student', id: doc.id ?? String(doc._id), label: `${doc.firstName} ${doc.lastName}` },
        details: { given: data.medical.parentConsentGiven }, req,
      });
    }

    if (data.medical) {
      AuditService.log({
        action: 'student.medical_updated', actor: req.jwtUser, schoolId,
        target: { type: 'student', id: doc.id ?? String(doc._id), label: `${doc.firstName} ${doc.lastName}` },
        req,
      });
    }

    /* ── Sharing consent withdrawn → revoke every active share ──────
       A link minted minutes ago must stop resolving the instant consent
       is pulled (QA MUST-FIX). revokeSharesForStudent soft-revokes the
       still-active shares for this child and writes one share.revoked
       audit per revoked link naming the actor who withdrew; the reason
       below additionally records WHICH field was withdrawn, and this
       route writes one family-level share.revoked line for the
       withdrawal itself. Non-fatal by design: a failed revocation must
       never turn the profile save that caused it into a 500 — the
       consent change is already persisted, and the render-time consent
       re-check in shareService (D1) strips a photo independently. */
    if (sharingWithdrawn.length) {
      try {
        const studentCtx = tenantContext(req);
        const result = await shareService.revokeSharesForStudent({
          ctx: studentCtx,
          studentId: studentDocId,
          actorUserId: userId,
          actorRole: req.jwtUser.role,
          reason: `sharing_consent_withdrawn:${sharingWithdrawn.join('+')}`,
        });
        AuditService.log({
          action: 'share.revoked', actor: req.jwtUser, schoolId,
          target: { type: 'student', id: doc.id ?? String(doc._id), label: `${doc.firstName} ${doc.lastName}` },
          details: {
            withdrawn: sharingWithdrawn,
            revokedShares: result.revoked,
            auto: true,
            trigger: 'consent_withdrawn',
          },
          req,
        });
      } catch (e) {
        console.error('[students PUT/:id] share revocation on consent withdrawal failed:', e.message);
      }
    }

    // A new class (v5.350.0): report the subjects they are still enrolled in
    // that it doesn't offer. Nothing is removed: the school decides, here or
    // later under Subjects → Warnings. The move is already saved.
    let subjectsNotOffered = [];
    if (data.classId !== undefined && String(doc.classId ?? '') !== String(existing.classId ?? '')) {
      try { subjectsNotOffered = await notOffered(tenantContext(req), schoolId, [doc]); }
      catch (e) { console.error('[students PUT/:id] checking subjects against the new class failed (non-fatal):', e.message); }
      AuditService.log({
        action: 'student.class_changed', actor: req.jwtUser, schoolId,
        target: { type: 'student', id: studentDocId, label: `${doc.firstName} ${doc.lastName}` },
        details: { from: existing.classId ?? null, fromName: existing.className ?? null, to: doc.classId ?? null, toName: doc.className ?? null, subjectsNotOffered: subjectsNotOffered.map(x => x.subjectName) }, req,
      });
    }

    const view = studentFor(doc, await _medicalAccess(req));
    return ok(res, {
      ...view,
      ...(guardianAccountSync.length ? { guardianAccountSync } : {}),
      ...(subjectsNotOffered.length ? { subjectsNotOffered } : {}),
    });
  } catch (err) {
    console.error('[students PUT/:id]', err);
    return E.serverError(res);
  }
});

/* ── DELETE /api/students/purge ─ Hard-delete ──────────────────────────
   Permanently removes student records and cascades to invoices + payments.
   Route MUST stay above /:id so Express doesn't treat 'purge' as an id.
   Was gated by plain rbac('students','delete') — the SAME coarse action
   as deactivate (DELETE /:id) and duplicate-resolution — meaning any role
   granted "Deactivate Student" already satisfied this route's RBAC check
   too, with only the client's hardcoded admin/superadmin-only button
   visibility standing between that role and a real, irreversible purge
   via direct API call. hasExplicitSubGrant has no coarse-grant fallback,
   closing that gap; admin/superadmin remain an unconditional floor.
   ──────────────────────────────────────────────────────────────────── */
router.delete('/purge', authMiddleware, PLAN, MODGATE, rbac('students', 'delete'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    if (!SENSITIVE_FLOOR.has(role) && !(await hasExplicitSubGrant(req, 'students', 'purge', 'delete'))) {
      return E.forbidden(res, 'Only admins, or roles explicitly granted this permission, can permanently delete students.');
    }

    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return E.badRequest(res, 'ids array is required');
    }
    if (ids.length > 200) {
      return E.badRequest(res, 'Maximum 200 records per purge. Split into smaller batches.');
    }

    const Students = tenantModel('students', tenantContext(req));
    const Invoices = tenantModel('invoices', tenantContext(req));
    const Payments = tenantModel('payments', tenantContext(req));

    // Separate valid ObjectIds from UUID strings so we can do a dual lookup.
    // This handles both records created via the API (custom uuid `id` field) and
    // any records that might only have a MongoDB _id.
    const mongoose = require('mongoose');
    const validObjectIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id) && id.length === 24);

    const found = await Students.find({
      schoolId,
      $or: [
        { id: { $in: ids } },
        ...(validObjectIds.length ? [{ _id: { $in: validObjectIds } }] : []),
      ],
    }).select('id _id firstName lastName').lean();

    if (found.length === 0) {
      console.warn(`[students/purge] No students found. schoolId=${schoolId} requested ids=${JSON.stringify(ids.slice(0, 5))}`);
      return E.notFound(res, 'No matching students found in this school');
    }

    // Use MongoDB _id for deletion (always reliable); custom id for finance cascade
    const mongoIds  = found.map(s => s._id);
    const customIds = found.map(s => s.id).filter(Boolean);

    // v5.334.0: a school that keeps its accounts here would see its balances and
    // past reports change, so learners who paid stay on record.
    if (customIds.length && await isFullFinance(schoolId)) {
      const paid = new Set(await Payments.distinct('studentId', { schoolId, studentId: { $in: customIds } }));
      const names = found.filter(s => paid.has(s.id)).map(s => `${s.firstName ?? ''} ${s.lastName ?? ''}`.trim());
      if (names.length) return E.badRequest(res, `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''} paid school fees, and deleting them would change the school's accounts. Mark them as transferred, graduated or inactive instead. Nothing was deleted.`);
    }

    await Promise.all([
      Students.deleteMany({ _id: { $in: mongoIds }, schoolId }),
      ...(customIds.length ? [
        Invoices.deleteMany({ studentId: { $in: customIds }, schoolId }),
        Payments.deleteMany({ studentId: { $in: customIds }, schoolId }),
        tenantModel('learner_rates', tenantContext(req)).deleteMany({ studentId: { $in: customIds }, schoolId }),
      ] : []),
    ]);

    // Security Baseline Register, AUD-04 — this route deleted students (plus
    // their invoices and payments) permanently and irreversibly with only a
    // console.log, unlike the single-record DELETE /:id above, which calls
    // AuditService.log and is registered in ALERT_ACTIONS (webhook alerting)
    // for exactly this action. The webhook built specifically to catch
    // student deletions never fired for a bulk purge. Reuses the SAME
    // action name ('student.deleted') the single-delete route already uses
    // — not a new action — so the existing ALERT_ACTIONS lookup and any
    // downstream consumer that already filters by that action name picks
    // this up with no separate wiring. One combined entry for the whole
    // batch, not one per student, matching this codebase's existing
    // convention for bulk operations (e.g. finance.js's
    // 'finance.bulk_invoices_generated') rather than firing up to 200
    // separate webhook deliveries for one request.
    AuditService.log({
      action: 'student.deleted',
      actor:  req.jwtUser,
      schoolId,
      target: { type: 'student', id: 'bulk', label: `${found.length} student(s) (bulk purge)` },
      details: {
        count: found.length,
        requested: ids.length,
        students: found.map(s => ({ id: s.id ?? String(s._id), name: `${s.firstName ?? ''} ${s.lastName ?? ''}`.trim() })),
      },
      req,
    });

    console.log(`[students/purge] ${userId} permanently deleted ${found.length} student(s) in school ${schoolId}`);
    return ok(res, { deleted: found.length, requested: ids.length });
  } catch (err) {
    console.error('[students DELETE/purge]', err);
    return E.serverError(res);
  }
});

/* ── Portal-login cascade for single-student deactivate/reactivate ───
   Real gap: deactivating one student (via this route or PATCH
   /:id/deactivate) never touched their portal login at all — only the
   bulk year-end graduation path (POST /promote) ever did. A withdrawn,
   suspended, or expelled student — and their parent — kept full working
   portal access indefinitely. Confirmed live: 2 of 6 currently-inactive
   students, and 1 linked parent, still had `isActive: true` logins.

   Deactivating a parent's login is sibling-aware, per explicit
   instruction: a parent with more than one child at the school must
   never be locked out just because ONE sibling left — their login is
   only deactivated once EVERY one of their linked children (`studentIds`
   on the parent's own `users` document — the same field
   POST /:id/parent-account maintains, sibling-aware, for legacy shared
   and independent Mother/Father accounts alike) is itself inactive.
   Reactivating a student restores their own login and reactivates any
   linked parent login that was left inactive — symmetric with the
   deactivate rule, since a child becoming active again always makes
   "every sibling inactive" false.
   ──────────────────────────────────────────────────────────────────── */
async function _cascadePortalOnDeactivate(req, studentDocId) {
  const { schoolId } = req.jwtUser;
  const Users    = tenantModel('users', tenantContext(req));
  const Students = tenantModel('students', tenantContext(req));

  // Security audit 2026-12 (P0-2b): isActive:false alone stops nothing —
  // the auth middleware never re-reads isActive per request, so every JWT
  // already issued to a deactivated student (or an orphaned parent)
  // kept working. Read the affected logins FIRST, then bump their
  // tokenVersion so those tokens die on the next request;
  // revokeUserTokens also drops the 5-minute version cache entry.
  const studentLogins = await Users
    .find({ schoolId, studentId: studentDocId, role: 'student' })
    .select('id').lean();

  await Users.updateMany(
    { schoolId, studentId: studentDocId, role: 'student' },
    { $set: { isActive: false, updatedAt: new Date().toISOString() } }
  );

  for (const u of studentLogins) {
    const uid = u.id ?? (u._id ? String(u._id) : null);
    if (uid) await revokeUserTokens(uid).catch(err =>
      console.error('[portal-cascade] student token revocation failed:', err.message));
  }

  const parents = await Users.find({ schoolId, role: 'parent', studentIds: studentDocId }).lean();
  for (const parent of parents) {
    const siblingIds = Array.isArray(parent.studentIds) ? parent.studentIds : [];
    if (siblingIds.length === 0) continue;
    const siblings = await Students.find({ schoolId, id: { $in: siblingIds } }).select('status').lean();
    const anyStillActive = siblings.some(s => !HAS_LEFT.includes(s.status));
    if (!anyStillActive) {
      await Users.updateOne({ _id: parent._id }, { $set: { isActive: false, updatedAt: new Date().toISOString() } });
    }
    /* Reviewer reconciliation F11: bump EVERY linked parent, not just the
       orphaned ones. The student just left the roll; a parent with active
       siblings keeps their login, but their tokens die anyway so the next
       request re-resolves portal data instead of riding a JWT issued
       before the change. Symmetric with the reactivate cascade below. */
    const pid = parent.id ?? (parent._id ? String(parent._id) : null);
    if (pid) await revokeUserTokens(pid).catch(err =>
      console.error('[portal-cascade] parent token revocation failed:', err.message));
  }
}

async function _cascadePortalOnReactivate(req, studentDocId) {
  const { schoolId } = req.jwtUser;
  const Users = tenantModel('users', tenantContext(req));

  // P0-2b, symmetric with deactivate: rows deactivated BEFORE the bump
  // existed still hold working tokens (isActive was never checked per
  // request). Capture the restored logins first, then bump — the stale
  // tokens die and a fresh one is issued at the next sign-in.
  const studentLogins = await Users
    .find({ schoolId, studentId: studentDocId, role: 'student' })
    .select('id').lean();
  /* F11: every linked parent is bumped, not just rows deactivated earlier.
     The updateMany below still only flips isActive:false rows; the token
     bump covers parents who were never deactivated too. */
  const parentLogins = await Users
    .find({ schoolId, role: 'parent', studentIds: studentDocId })
    .select('id').lean();

  await Users.updateMany(
    { schoolId, studentId: studentDocId, role: 'student' },
    { $set: { isActive: true, updatedAt: new Date().toISOString() } }
  );
  await Users.updateMany(
    { schoolId, role: 'parent', studentIds: studentDocId, isActive: false },
    { $set: { isActive: true, updatedAt: new Date().toISOString() } }
  );

  for (const u of [...studentLogins, ...parentLogins]) {
    const uid = u.id ?? (u._id ? String(u._id) : null);
    if (uid) await revokeUserTokens(uid).catch(err =>
      console.error('[portal-cascade] token revocation failed:', err.message));
  }
}

/* ── DELETE /api/students/:id ─ Soft-delete (status=inactive) ─ */
router.delete('/:id', authMiddleware, PLAN, MODGATE, rbac('students', 'delete', 'delete'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const Students = tenantModel('students', tenantContext(req));
    const patch = { status: 'inactive', deletedAt: new Date().toISOString(), deletedBy: userId };

    // Primary lookup by custom uuid `id` field
    let doc = await Students.findOneAndUpdate(
      { id: req.params.id, schoolId }, patch, { new: true }
    ).lean();

    // Fallback: some records (pre-migration) may only have MongoDB _id
    if (!doc) {
      try {
        doc = await Students.findOneAndUpdate(
          { _id: req.params.id, schoolId }, patch, { new: true }
        ).lean();
      } catch (_) { /* invalid ObjectId format — ignore */ }
    }

    if (!doc) return E.notFound(res, 'Student not found');
    const deletedDocId = doc.id || String(doc._id);
    await _cascadePortalOnDeactivate(req, deletedDocId).catch(err =>
      console.error('[students DELETE/:id] portal-login cascade failed:', err.message));
    AuditService.log({ action: 'student.deleted', actor: req.jwtUser, schoolId, target: { type: 'student', id: req.params.id, label: `${doc.firstName} ${doc.lastName}` }, req });
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) {
    console.error('[students DELETE/:id]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/students/bulk ─ Bulk create ──────────────────── */
router.post('/bulk', authMiddleware, PLAN, MODGATE, rbac('students', 'create', 'import'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { students } = req.body;

    if (!Array.isArray(students) || students.length === 0) {
      return E.badRequest(res, 'students array is required');
    }
    if (students.length > 500) {
      return E.badRequest(res, 'Maximum 500 students per bulk import');
    }

    const results  = { created: 0, skipped: 0, errors: [] };
    const Students = tenantModel('students', tenantContext(req));
    const toInsert = [];
    const admCfg   = await _getAdmConfig(schoolId);

    // Every admission number handed out here — manual or auto-generated —
    // is checked against this so nothing collides with an existing
    // student. Kept in sync as rows are processed so two rows in the same
    // batch can't collide with each other either. See
    // reserveFreeAdmissionNumbers' comment for why the counter alone
    // can't be trusted to avoid this on its own.
    const existingAdmNos = new Set(
      (await Students.find({ schoolId }).select('admissionNumber').lean())
        .map(s => s.admissionNumber?.trim()).filter(Boolean)
    );

    // Validate all rows first; collect those needing auto-generated numbers
    const validated = [];
    for (let i = 0; i < students.length; i++) {
      const { data, error } = _validate(StudentCreateSchema, students[i]);
      if (error) { results.errors.push({ row: i + 1, issues: error }); results.skipped++; continue; }
      const manualNo = data.admissionNumber?.trim();
      if (manualNo && existingAdmNos.has(manualNo)) {
        results.errors.push({ row: i + 1, field: 'admissionNumber', message: `Admission number '${manualNo}' is already in use by another student.` });
        results.skipped++;
        continue;
      }
      if (manualNo) existingAdmNos.add(manualNo); // claim it so a later row in this same batch can't reuse it
      validated.push({ row: i + 1, data });
    }

    // Reserve a block of numbers for rows that don't supply their own
    const needsAuto  = validated.filter(v => !v.data.admissionNumber?.trim());
    const autoNos    = needsAuto.length
      ? await reserveFreeAdmissionNumbers(schoolId, needsAuto.length, admCfg, n => existingAdmNos.has(n))
      : [];
    let autoIdx = 0;

    for (const { data } of validated) {
      const manualNo        = data.admissionNumber?.trim();
      const admissionNumber = manualNo || autoNos[autoIdx++];
      delete data.admissionNumber;
      toInsert.push({ ...data, id: uuidv4(), schoolId, admissionNumber, createdBy: userId, updatedBy: userId });
    }

    if (toInsert.length > 0) {
      await Students.insertMany(toInsert, { ordered: false });
      results.created = toInsert.length;
    }

    return ok(res, results, null, results.errors.length > 0 ? 207 : 201);
  } catch (err) {
    console.error('[students POST /bulk]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/students/bulk-portal-accounts ────────────────────
   Grant student portal access to multiple students at once.
   Skips withdrawn/graduated and those whose plan doesn't allow it.
   Returns { created, skipped, errors, credentials } — credentials
   is the ONE-TIME plaintext temp password list (admin downloads it
   as a CSV to print and distribute; never stored or shown again).
   ──────────────────────────────────────────────────────────────── */
router.post('/bulk-portal-accounts', authMiddleware, PLAN, MODGATE, rbac('students', 'update'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    // hasExplicitSubGrant — no coarse-grant fallback — so any OTHER role
    // holding plain students:update (routine record editing) does not
    // silently gain portal-account creation, which mints real login
    // credentials. Floor matches the previous hardcoded allowlist exactly.
    if (!PORTAL_ACCOUNTS_FLOOR.has(role) && !(await hasExplicitSubGrant(req, 'students', 'portal_accounts', 'update'))) {
      return E.forbidden(res, 'Only admins, principals, or roles explicitly granted this permission, can grant portal access.');
    }

    const { studentIds, all } = req.body;
    if (!all && (!Array.isArray(studentIds) || studentIds.length === 0)) {
      return E.badRequest(res, 'studentIds array is required (or pass { all: true } for every eligible student).');
    }
    if (Array.isArray(studentIds) && studentIds.length > 200) {
      return E.badRequest(res, 'Maximum 200 students per batch.');
    }

    const Students = tenantModel('students', tenantContext(req));
    const Users    = tenantModel('users', tenantContext(req));
    const Schools  = _model('schools');

    const school = await Schools.findOne({ id: schoolId }).lean();
    if (!_portalAllowed(school, 'student')) {
      return E.badRequest(res, 'Student portal requires the Student or Family tier. Upgrade your subscription to enable student logins.');
    }

    let docs;
    if (all) {
      // "Every eligible student" mode (2026-09) — for onboarding a school
      // whose students were just imported/enrolled: activates a portal
      // account for every one that doesn't already have one, in a single
      // action, instead of an admin manually checking students off page
      // by page. Pre-filtered to the same eligibility this route already
      // enforces per-row below (status, hasPortalAccount, admissionNumber)
      // so "all" never reports hundreds of "no admission number" errors
      // for students who were never eligible in the first place.
      docs = await Students.find({
        schoolId,
        status: stillHere(),
        hasPortalAccount: { $ne: true },
        admissionNumber: { $exists: true, $nin: [null, ''] },
      }).lean();
      if (docs.length > 1000) {
        return E.badRequest(res, `${docs.length} students are eligible — "all" is capped at 1000 per request to keep this reliable. Run it again afterward to pick up any still-missing accounts, or select students in smaller batches instead.`);
      }
    } else {
      // Dual lookup — client may send UUID `id` or Mongo `_id` (pre-migration records)
      const mongoose = require('mongoose');
      const validObjectIds = studentIds.filter(id => mongoose.Types.ObjectId.isValid(id) && String(id).length === 24);
      docs = await Students.find({
        schoolId,
        $or: [
          { id: { $in: studentIds } },
          ...(validObjectIds.length ? [{ _id: { $in: validObjectIds } }] : []),
        ],
      }).lean();
    }
    const now  = new Date().toISOString();

    let created = 0, skipped = 0;
    const errors      = [];
    const credentials = [];  // one-time plaintext list returned to the admin

    await Promise.all(docs.map(async student => {
      const studentDocId = student.id || String(student._id);
      try {
        if (HAS_LEFT.includes(student.status)) {
          skipped++;
          return;
        }
        if (student.hasPortalAccount) {
          skipped++;
          return;
        }
        if (!student.admissionNumber) {
          errors.push({ studentId: studentDocId, message: `${student.firstName} ${student.lastName}: no admission number — assign one first.` });
          return;
        }
        // Student portal default password = admission number — see the
        // single-account route's comment above for why.
        const tempPassword = student.admissionNumber;
        const hash = await bcrypt.hash(tempPassword, 10);
        const username = student.admissionNumber.toLowerCase();
        const name     = `${student.firstName} ${student.lastName}`;

        // Match by studentId OR username — covers accounts orphaned by re-import
        const existing = await Users.findOne({ schoolId, $or: [{ studentId: studentDocId }, { username }] }).lean();
        if (existing) {
          const emailPatch = await _studentEmailBackfillPatch(Users, schoolId, existing, student);
          await Users.updateOne({ _id: existing._id }, {
            $set: { password: hash, mustChangePassword: true, isActive: true, studentId: studentDocId, updatedAt: now, updatedBy: userId, ...emailPatch },
          });
        } else {
          const bulkDoc = {
            id: uuidv4(), schoolId, role: 'student', name, username,
            password: hash, studentId: studentDocId,
            isActive: true, mustChangePassword: true,
            createdAt: now, updatedAt: now, createdBy: userId,
          };
          // Omit email when absent — email: null collides on the unique (schoolId, email) index
          if (student.schoolEmail) bulkDoc.email = student.schoolEmail.toLowerCase();
          const createdUser = await Users.create(bulkDoc);
          // C8/MR-001 Phase 0 (ADR-0003, Shadow) — non-blocking, self-healing.
          // No-op for the common case (no schoolEmail — student accounts log
          // in by username, Identity is meaningless without an email).
          try {
            await provisionIdentityForUser(createdUser);
          } catch (err) {
            console.error('[students] bulk-portal-accounts identity provisioning failed (will self-heal at next restart):', err.message);
          }
        }
        await Students.updateOne({ _id: student._id }, { $set: { hasPortalAccount: true, updatedAt: now } });
        credentials.push({ studentId: studentDocId, name, admissionNumber: student.admissionNumber, username, tempPassword, action: existing ? 'reset' : 'created' });
        created++;
      } catch (e) {
        errors.push({ studentId: studentDocId, message: e.message });
      }
    }));

    // Requested ids not found in DB count as skipped — meaningless in
    // "all" mode, where `docs` already IS the full eligible set.
    if (!all) skipped += Math.max(0, studentIds.length - docs.length);

    // ── Parent portal accounts, same batch (2026-10) ──────────────────
    // "Activate All Portals" only ever created STUDENT accounts — reported
    // directly: "activating all portals just activate the students only,
    // after which you can't activate parents portal." The bug wasn't just
    // a missing feature: `docs` above is filtered to students WITHOUT a
    // student account yet, so a student who already had one (the common
    // case on a re-run) was never even visited by this handler, and no
    // parent-account logic existed anywhere in this route to visit it
    // with. Eligibility is re-derived independently here — active,
    // has a parentEmail on file, no parent account yet — not reused from
    // `docs`, specifically so a student with an existing student account
    // still gets its parent processed.
    let parentsCreated = 0, parentsSkipped = 0;
    const parentErrors = [];
    const parentCredentials = []; // one row per (student, guardian account) — see grouping below
    const parentEmailJobs = []; // welcome-email thunks — sent via enqueueBatch AFTER this loop, not fired inline per entry (see below)
    const parentPortalAllowed = _portalAllowed(school, 'parent');

    if (parentPortalAllowed) {
      // Walks all three guardian slots (legacy parentEmail, motherEmail,
      // fatherEmail) via _eligibleGuardianContacts — see its comment above
      // for why reading parentEmail alone silently missed real accounts.
      const parentDocs = all
        ? await Students.find({
            schoolId,
            status: stillHere(),
            $or: [
              { parentEmail: { $exists: true, $nin: [null, ''] }, hasParentAccount: { $ne: true } },
              { motherEmail: { $exists: true, $nin: [null, ''] }, hasMotherAccount: { $ne: true } },
              { fatherEmail: { $exists: true, $nin: [null, ''] }, hasFatherAccount: { $ne: true } },
            ],
          }).lean()
        : docs.filter(d => !HAS_LEFT.includes(d.status) && _eligibleGuardianContacts(d).length > 0);

      // Group by normalized guardian email first — siblings (or a mother AND
      // father who happen to share one email) share ONE parent account.
      // Processing per-student (like the single-student route does, safely,
      // one call at a time) would reset the SAME account's password once per
      // match within this one batch, leaving every password but the last one
      // handed out invalid.
      const byEmail = new Map();
      for (const stu of parentDocs) {
        for (const contact of _eligibleGuardianContacts(stu)) {
          if (!byEmail.has(contact.email)) byEmail.set(contact.email, []);
          byEmail.get(contact.email).push({ student: stu, ...contact });
        }
      }

      const emailUtil = require('../utils/email');
      await Promise.all([...byEmail.entries()].map(async ([parentEmail, entries]) => {
        try {
          const parentName = entries[0].name;
          const studentIds = entries.map(e => e.student.id || String(e.student._id));
          const tempPassword = _genTempPassword();
          const hash = await bcrypt.hash(tempPassword, 12);

          const existingParent = await Users.findOne({ email: parentEmail, schoolId, role: 'parent' }).lean();
          if (existingParent) {
            await Users.updateOne({ _id: existingParent._id }, {
              $set:      { password: hash, isActive: true, updatedAt: now },
              $addToSet: { studentIds: { $each: studentIds }, guardianOf: { $each: studentIds } },
            });
          } else {
            const createdUser = await Users.create({
              id: uuidv4(), schoolId, role: 'parent', name: parentName, email: parentEmail,
              password: hash, studentIds, guardianOf: studentIds,
              isActive: true, mustChangePassword: false, createdAt: now, updatedAt: now, createdBy: userId,
            });
            try {
              await provisionIdentityForUser(createdUser);
            } catch (err) {
              console.error('[students] bulk parent-account identity provisioning failed (will self-heal at next restart):', err.message);
            }
          }

          // Each entry sets ITS OWN guardian flag on ITS OWN student doc —
          // a student eligible on both mother and father slots gets both
          // flags set independently, never collapsed into one.
          await Promise.all(entries.map(e =>
            Students.updateOne({ _id: e.student._id }, { $set: { [e.flagField]: true, updatedAt: now } })
          ));

          // Queued, not sent inline — a class/"all" batch can be hundreds of
          // guardians; firing sendWelcomeCredentials directly inside this
          // Promise.all (as this route used to) opened as many concurrent
          // SMTP connections as there were guardians, every one of them
          // missing schoolId too (fixed below), so every bulk send landed on
          // the single shared platform mailbox at once — exactly the
          // combination that gets silently throttled by Gmail. enqueueBatch
          // (already used by import-export.js for this same reason) sends
          // these in small throttled batches after the loop below finishes.
          parentEmailJobs.push(() => emailUtil.sendWelcomeCredentials({
            name: parentName, email: parentEmail, tempPassword, schoolId,
            schoolName: school.name, schoolEmail: school.systemEmail || '', role: 'Parent', slug: school.slug,
          }));

          for (const e of entries) {
            parentCredentials.push({
              studentId:          e.student.id || String(e.student._id),
              studentName:        `${e.student.firstName} ${e.student.lastName}`,
              parentName,
              parentEmail,
              parentTempPassword: tempPassword,
              parentAction:       existingParent ? 'reset' : 'created',
            });
          }
          parentsCreated += entries.length;
        } catch (e) {
          parentErrors.push({ parentEmail, message: e.message });
          parentsSkipped += entries.length;
        }
      }));

      if (parentEmailJobs.length) {
        enqueueBatch(parentEmailJobs).catch(err => console.error('[bulk-portal-accounts] parent welcome-email batch error:', err.message));
      }
    }

    // Merge into one row per student — every student in this batch who got
    // EITHER a student account, a parent account, or both, as one CSV-
    // ready row. A student with more than one guardian account processed
    // (e.g. both Mother's and Father's) gets an extra row rather than one
    // guardian's credentials silently overwriting the other's.
    const mergedCredentials = _mergeCredentialRows(credentials, parentCredentials);

    console.log(`[students] Bulk portal accounts: ${created} student created, ${skipped} skipped, ${errors.length} errors; ${parentsCreated} parent accounts created/reset, ${parentErrors.length} parent errors — by ${userId}`);
    return ok(res, {
      created, skipped, errors, eligible: docs.length,
      parentsCreated, parentsSkipped, parentErrors, parentPortalAllowed,
      credentials: mergedCredentials,
    });
  } catch (err) {
    console.error('[students POST/bulk-portal-accounts]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/students/bulk-reset-portal-passwords ──────────────
   Reported directly: "Activate All Portals" (and bulk-portal-accounts
   above) deliberately SKIPS anyone already active, so a school that
   activated accounts over several runs has no way to get a fresh,
   known password for everyone at once — and no way to scope that to
   one class for handout. This is the explicit, opt-in companion for
   exactly that: it resets EVERY active student's (and their parent's)
   password in one class, regardless of current state — never the
   default action, always scoped to a single class by design, to keep
   the blast radius of a deliberately disruptive action (old password
   stops working, session revoked) small and intentional.

   Student passwords default to the admission number (2026-10, same
   convention as portal-account creation above — mustChangePassword
   stays true, so it is only ever the FIRST password after this reset,
   never the one left standing). Parent passwords stay randomly
   generated — there's no parent equivalent of an admission number.
   Both get emailed their new password (to schoolEmail for a student
   who has one; always to parentEmail) and have their existing session
   revoked, same as Settings → Users → Reset Password.
   ──────────────────────────────────────────────────────────────── */
router.post('/bulk-reset-portal-passwords', authMiddleware, PLAN, MODGATE, rbac('students', 'update'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    // Narrower than portal_accounts's floor (admin/superadmin/principal/
    // deputy_principal) — SENSITIVE_FLOOR (admin/superadmin only),
    // matching purge/duplicates/promote's severity rather than ordinary
    // portal-account activation. See moduleRegistry.js's reset_passwords
    // entry for the full reasoning.
    if (!SENSITIVE_FLOOR.has(role) && !(await hasExplicitSubGrant(req, 'students', 'reset_passwords', 'update'))) {
      return E.forbidden(res, 'Only admins, or roles explicitly granted this permission, can bulk-reset portal passwords.');
    }

    const { classId, dryRun } = req.body;
    if (!classId) return E.badRequest(res, 'classId is required — this action is scoped to one class at a time by design.');

    const Students = tenantModel('students', tenantContext(req));
    const Users    = tenantModel('users', tenantContext(req));
    const Schools  = _model('schools');
    const school   = await Schools.findOne({ id: schoolId }).lean();

    const classDocs = await Students.find({
      schoolId, classId,
      status: stillHere(),
    }).lean();
    if (classDocs.length === 0) return E.badRequest(res, 'No active students found in this class.');
    if (classDocs.length > 500) {
      return E.badRequest(res, `${classDocs.length} students in this class — resetting is capped at 500 per request to keep this reliable. Filter by stream, or run it again for the rest.`);
    }

    const now = new Date().toISOString();
    const emailUtil = require('../utils/email');
    const studentPortalAllowed = _portalAllowed(school, 'student');
    const parentPortalAllowed  = _portalAllowed(school, 'parent');

    // ── Dry run: precount + sibling-overlap warning, no writes ──────
    // The admin sees exactly what a real run would affect — including
    // which parents in this class also have a child in a DIFFERENT
    // class, whose password this run would NOT touch but a later run
    // against that other class would, invalidating the one just issued
    // here. Computed from the same eligibility rules as the real run
    // below, not a separate re-derivation, so preview and execution can
    // never silently drift apart.
    if (dryRun) {
      const studentEligible   = classDocs.filter(s => !!s.admissionNumber);
      const studentIneligible = classDocs.filter(s => !s.admissionNumber);

      // Walks all three guardian slots (legacy parentEmail, motherEmail,
      // fatherEmail) via _guardianContacts — see its comment above for why
      // reading parentEmail alone silently missed real guardian accounts.
      // Unconditional (not _eligibleGuardianContacts) because Reset means
      // to touch every guardian on file regardless of current status.
      const parentGroups = new Map(); // email -> [{student, name}] in THIS class
      for (const stu of classDocs) {
        for (const contact of _guardianContacts(stu)) {
          if (!parentGroups.has(contact.email)) parentGroups.set(contact.email, []);
          parentGroups.get(contact.email).push({ student: stu, name: contact.name });
        }
      }

      let siblingOverlap = [];
      if (parentPortalAllowed && parentGroups.size > 0) {
        const emails = [...parentGroups.keys()];
        const otherStudents = await Students.find({
          schoolId,
          classId: { $ne: classId },
          status: stillHere(),
          $or: [
            { parentEmail: { $exists: true, $nin: [null, ''] } },
            { motherEmail: { $exists: true, $nin: [null, ''] } },
            { fatherEmail: { $exists: true, $nin: [null, ''] } },
          ],
        }).select('classId parentEmail motherEmail fatherEmail').lean();
        const otherClassIdsByEmail = new Map();
        for (const stu of otherStudents) {
          for (const contact of _guardianContacts(stu)) {
            if (!emails.includes(contact.email)) continue;
            if (!otherClassIdsByEmail.has(contact.email)) otherClassIdsByEmail.set(contact.email, new Set());
            otherClassIdsByEmail.get(contact.email).add(stu.classId);
          }
        }
        if (otherClassIdsByEmail.size > 0) {
          const otherClassIds = [...new Set([...otherClassIdsByEmail.values()].flatMap(s => [...s]))];
          const otherClassDocs = await tenantModel('classes', tenantContext(req))
            .find({ schoolId, id: { $in: otherClassIds } }).select('id name').lean();
          const classNameById = Object.fromEntries(otherClassDocs.map(c => [c.id, c.name]));
          siblingOverlap = [...otherClassIdsByEmail.entries()].map(([email, classIdSet]) => {
            const siblingsHere = parentGroups.get(email);
            return {
              parentEmail: email,
              parentName:  siblingsHere[0].name,
              otherClasses: [...classIdSet].map(cid => ({ classId: cid, className: classNameById[cid] || cid })),
            };
          });
        }
      }

      return ok(res, {
        dryRun: true,
        studentCount:      studentEligible.length,
        studentIneligible: studentIneligible.map(s => `${s.firstName} ${s.lastName}`),
        parentCount:       parentPortalAllowed ? parentGroups.size : 0,
        siblingOverlap,
        studentPortalAllowed, parentPortalAllowed,
      });
    }

    let studentsReset = 0;
    const studentErrors = [];
    const credentials = [];
    const studentEmailJobs = []; // see parentEmailJobs' comment below — same enqueueBatch fix

    if (studentPortalAllowed) {
      await Promise.all(classDocs.map(async student => {
        const studentDocId = student.id || String(student._id);
        try {
          if (!student.admissionNumber) {
            studentErrors.push({ studentId: studentDocId, message: `${student.firstName} ${student.lastName}: no admission number — assign one first.` });
            return;
          }
          const tempPassword = student.admissionNumber;
          const hash = await bcrypt.hash(tempPassword, 12);
          const username = student.admissionNumber.toLowerCase();
          const name = `${student.firstName} ${student.lastName}`;

          const existing = await Users.findOne({ schoolId, $or: [{ studentId: studentDocId }, { username }] }).lean();
          if (existing) {
            const emailPatch = await _studentEmailBackfillPatch(Users, schoolId, existing, student);
            await Users.updateOne({ _id: existing._id }, {
              $set: { password: hash, mustChangePassword: true, isActive: true, studentId: studentDocId, updatedAt: now, updatedBy: userId, ...emailPatch },
            });
            const existingId = existing.id || String(existing._id);
            revokeUserTokens(existingId).catch(err => console.error('[bulk-reset-portal-passwords] student token revocation failed:', err.message));
            if (existing.identityId) revokeIdentityTokens(existing.identityId).catch(err => console.error('[bulk-reset-portal-passwords] student identity revocation failed:', err.message));
          } else {
            const bulkDoc = {
              id: uuidv4(), schoolId, role: 'student', name, username,
              password: hash, studentId: studentDocId,
              isActive: true, mustChangePassword: true,
              createdAt: now, updatedAt: now, createdBy: userId,
            };
            if (student.schoolEmail) bulkDoc.email = student.schoolEmail.toLowerCase();
            const createdUser = await Users.create(bulkDoc);
            try {
              await provisionIdentityForUser(createdUser);
            } catch (err) {
              console.error('[students] bulk-reset-portal-passwords identity provisioning failed (will self-heal at next restart):', err.message);
            }
          }

          await Students.updateOne({ _id: student._id }, { $set: { hasPortalAccount: true, updatedAt: now } });

          // Students log in by admission number, not email — only send
          // when a schoolEmail happens to be on file (same posture as
          // every other student-portal route in this file). Queued via
          // enqueueBatch below, not fired inline — see parentEmailJobs'
          // comment further down for why.
          if (student.schoolEmail) {
            studentEmailJobs.push(() => emailUtil.sendWelcomeCredentials({
              name, email: student.schoolEmail.toLowerCase(), tempPassword, schoolId,
              schoolName: school.name, schoolEmail: school.systemEmail || '', role: 'Student', slug: school.slug,
            }));
          }

          credentials.push({ studentId: studentDocId, name, admissionNumber: student.admissionNumber, username, tempPassword, action: 'reset' });
          studentsReset++;
        } catch (e) {
          studentErrors.push({ studentId: studentDocId, message: e.message });
        }
      }));

      if (studentEmailJobs.length) {
        enqueueBatch(studentEmailJobs).catch(err => console.error('[bulk-reset-portal-passwords] student welcome-email batch error:', err.message));
      }
    }

    let parentsReset = 0;
    const parentErrors = [];
    const parentCredentials = [];
    const parentEmailJobs = []; // queued, then sent via enqueueBatch once the loop below finishes —
                                 // see the identical fix (and its full reasoning) in bulk-portal-accounts above

    if (parentPortalAllowed) {
      // Unconditional (_guardianContacts, not _eligibleGuardianContacts) —
      // Reset touches every guardian on file regardless of current status,
      // across all three slots. See _guardianContacts' comment above.
      const byEmail = new Map();
      for (const stu of classDocs) {
        for (const contact of _guardianContacts(stu)) {
          if (!byEmail.has(contact.email)) byEmail.set(contact.email, []);
          byEmail.get(contact.email).push({ student: stu, ...contact });
        }
      }

      await Promise.all([...byEmail.entries()].map(async ([parentEmail, entries]) => {
        try {
          const parentName = entries[0].name;
          const studentIds = entries.map(e => e.student.id || String(e.student._id));
          const tempPassword = _genTempPassword();
          const hash = await bcrypt.hash(tempPassword, 12);

          const existingParent = await Users.findOne({ email: parentEmail, schoolId, role: 'parent' }).lean();
          if (existingParent) {
            await Users.updateOne({ _id: existingParent._id }, {
              $set:      { password: hash, isActive: true, updatedAt: now },
              $addToSet: { studentIds: { $each: studentIds }, guardianOf: { $each: studentIds } },
            });
            const existingParentId = existingParent.id || String(existingParent._id);
            revokeUserTokens(existingParentId).catch(err => console.error('[bulk-reset-portal-passwords] parent token revocation failed:', err.message));
            if (existingParent.identityId) revokeIdentityTokens(existingParent.identityId).catch(err => console.error('[bulk-reset-portal-passwords] parent identity revocation failed:', err.message));
          } else {
            const createdUser = await Users.create({
              id: uuidv4(), schoolId, role: 'parent', name: parentName, email: parentEmail,
              password: hash, studentIds, guardianOf: studentIds,
              isActive: true, mustChangePassword: false, createdAt: now, updatedAt: now, createdBy: userId,
            });
            try {
              await provisionIdentityForUser(createdUser);
            } catch (err) {
              console.error('[students] bulk-reset-portal-passwords parent identity provisioning failed (will self-heal at next restart):', err.message);
            }
          }

          // Each entry sets its own guardian flag on its own student doc —
          // never collapses mother/father into the same hasParentAccount flag.
          await Promise.all(entries.map(e =>
            Students.updateOne({ _id: e.student._id }, { $set: { [e.flagField]: true, updatedAt: now } })
          ));

          parentEmailJobs.push(() => emailUtil.sendWelcomeCredentials({
            name: parentName, email: parentEmail, tempPassword, schoolId,
            schoolName: school.name, schoolEmail: school.systemEmail || '', role: 'Parent', slug: school.slug,
          }));

          for (const e of entries) {
            parentCredentials.push({
              studentId:          e.student.id || String(e.student._id),
              studentName:        `${e.student.firstName} ${e.student.lastName}`,
              parentName, parentEmail, parentTempPassword: tempPassword,
            });
          }
          parentsReset += entries.length;
        } catch (e) {
          parentErrors.push({ parentEmail, message: e.message });
        }
      }));

      if (parentEmailJobs.length) {
        enqueueBatch(parentEmailJobs).catch(err => console.error('[bulk-reset-portal-passwords] parent welcome-email batch error:', err.message));
      }
    }

    // Same merge-into-one-row-per-student shape as bulk-portal-accounts —
    // an extra row per student only when more than one guardian account
    // was processed for them this run.
    const mergedCredentials = _mergeCredentialRows(credentials, parentCredentials);

    AuditService.log({
      action: 'student.bulk_password_reset', actor: req.jwtUser, schoolId,
      target: { type: 'class', id: classId, label: `${studentsReset} student(s), ${parentsReset} parent(s)` },
      details: { studentsReset, parentsReset, studentErrorCount: studentErrors.length, parentErrorCount: parentErrors.length },
      req,
    });

    console.log(`[students] Bulk password reset (class ${classId}): ${studentsReset} students, ${parentsReset} parents reset — by ${userId}`);
    return ok(res, {
      studentsReset, parentsReset, studentErrors, parentErrors,
      studentPortalAllowed, parentPortalAllowed,
      credentials: mergedCredentials,
    });
  } catch (err) {
    console.error('[students POST/bulk-reset-portal-passwords]', err);
    return E.serverError(res);
  }
});

/* ── Local temp-password generator (mirrors auth.js) ─────────── */
function _genTempPassword() {
  const crypto = require('crypto');
  const alpha  = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz';
  const nums   = '23456789';
  let chars = '';
  // CSPRNG — crypto.randomInt, never Math.random()
  for (let i = 0; i < 8; i++) chars += alpha[crypto.randomInt(alpha.length)];
  chars += nums[crypto.randomInt(nums.length)] + nums[crypto.randomInt(nums.length)] + '!';
  // Fisher-Yates shuffle with CSPRNG
  const arr = chars.split('');
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.join('');
}

/* ── Portal tier check helper ───────────────────────────────────
   Returns true if the school's plan supports the requested portal tier.
   During bootstrap (enterprise plan) all portals are always allowed. */
function _portalAllowed(school, portalType) {
  const plan = school?.plan || 'enterprise';
  const legacyToTier = { core: 'base', standard: 'student', premium: 'family' };
  const tier = legacyToTier[plan] || plan;
  if (tier === 'enterprise') return true;
  if (portalType === 'student') return ['student', 'family'].includes(tier);
  if (portalType === 'parent')  return tier === 'family';
  return false;
}

/* ── Student-account email backfill, on reset of an EXISTING account ───
   A student account is created without `email` when the student has no
   schoolEmail yet (see the single-account route's own comment on why —
   students log in by admission number, email is just where notifications
   land). But schoolEmail is often added to the student record LATER,
   after the portal account already exists — and every "reset an existing
   account" branch in this file only ever touched password/status fields,
   never backfilled email once it became available. The welcome/reset
   email every one of those branches sends states the recipient's email
   as their login (sendWelcomeCredentials' own template), so a student
   whose schoolEmail was added after account creation got a credentials
   email promising a login method the account was never actually given —
   confirmed live, reported directly 2026-10-27 ("this is student account
   sent by the system, but not working"): one school alone had 264/267
   such students. Call this right alongside every existing-account
   password-reset $set, so the email the recipient is told to use
   actually works. Returns {} (nothing to merge) when email is already
   set, no schoolEmail is on file, or another account already holds that
   email (never silently overwrite or collide). */
async function _studentEmailBackfillPatch(Users, schoolId, existing, student) {
  if (existing.email || !student?.schoolEmail) return {};
  const email = student.schoolEmail.toLowerCase();
  const conflict = await Users.findOne({ schoolId, email, _id: { $ne: existing._id } }).lean();
  return conflict ? {} : { email };
}

/* ── Guardian-contact resolution (shared by every bulk parent action) ──
   Reported directly: bulk "Activate All Portals" / "Grant Portal Access" /
   "Reset Passwords (by Class)" all only ever read student.parentEmail —
   the legacy single-guardian field. The 2026-09 guardian split added
   independent motherEmail/motherName (hasMotherAccount) and
   fatherEmail/fatherName (hasFatherAccount) slots, used by the
   single-student /:id/parent-account route — but every BULK route kept
   reading only the legacy field, so any student whose guardian was only
   entered via Mother/Father (not the legacy field) was silently invisible
   to every bulk action, even though their single-student profile offered
   to create that exact account. Confirmed live at one school: 111 active
   students with a mother/father email on file but no legacy parentEmail.
   Every bulk parent code path must resolve all three slots through here,
   never read student.parentEmail directly. */
function _guardianContacts(student) {
  return [
    { email: student.parentEmail, name: student.parentName, flagField: 'hasParentAccount' },
    { email: student.motherEmail, name: student.motherName, flagField: 'hasMotherAccount' },
    { email: student.fatherEmail, name: student.fatherName, flagField: 'hasFatherAccount' },
  ]
    .filter(g => g.email && g.email.trim())
    .map(g => ({ email: g.email.toLowerCase().trim(), name: g.name || 'Parent', flagField: g.flagField }));
}
// Same, but only the guardian slots that don't already have THEIR OWN
// account — for "activate what's missing" actions. A reset action that
// means to touch every guardian regardless of status uses _guardianContacts
// directly instead.
function _eligibleGuardianContacts(student) {
  return _guardianContacts(student).filter(g => !student[g.flagField]);
}

// One row per student in the common case (one guardian processed) — same
// shape every caller already relied on. A student with MORE than one
// guardian processed in this run (e.g. both Mother's and Father's accounts)
// gets an additional row per extra guardian instead of the second guardian
// silently overwriting the first's columns.
function _mergeCredentialRows(studentCredentials, parentCredentials) {
  const rowsByStudent = new Map(studentCredentials.map(c => [c.studentId, { ...c }]));
  const usedBaseForParent = new Set();
  const extraRows = [];
  for (const p of parentCredentials) {
    const hasBase = rowsByStudent.has(p.studentId);
    if (!usedBaseForParent.has(p.studentId)) {
      const row = hasBase ? rowsByStudent.get(p.studentId) : {
        studentId: p.studentId, name: p.studentName, admissionNumber: '', username: '', tempPassword: '', action: '',
      };
      row.parentName = p.parentName;
      row.parentEmail = p.parentEmail;
      row.parentTempPassword = p.parentTempPassword;
      row.parentAction = p.parentAction;
      rowsByStudent.set(p.studentId, row);
      usedBaseForParent.add(p.studentId);
    } else {
      const base = rowsByStudent.get(p.studentId);
      extraRows.push({
        ...base,
        parentName: p.parentName, parentEmail: p.parentEmail,
        parentTempPassword: p.parentTempPassword, parentAction: p.parentAction,
      });
    }
  }
  return [...rowsByStudent.values(), ...extraRows];
}

/* ── POST /api/students/:id/portal-account ───────────────────────
   Create or reset a student's portal login account.
   Restricted to admin / principal / deputy.
   Returns { username, tempPassword } — shown once, admin gives to student.
   ──────────────────────────────────────────────────────────────── */
router.post('/:id/portal-account', authMiddleware, PLAN, MODGATE, rbac('students', 'update'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    if (!PORTAL_ACCOUNTS_FLOOR.has(role) && !(await hasExplicitSubGrant(req, 'students', 'portal_accounts', 'update'))) {
      return E.forbidden(res, 'Only admins, principals, or roles explicitly granted this permission, can create student portal accounts.');
    }

    const Students = tenantModel('students', tenantContext(req));
    const Users    = tenantModel('users', tenantContext(req));
    const Schools  = _model('schools');

    let student = await Students.findOne({ id: req.params.id, schoolId }).lean();
    if (!student) {
      try { student = await Students.findOne({ _id: req.params.id, schoolId }).lean(); } catch (_) {}
    }
    if (!student) return E.notFound(res, 'Student not found.');
    if (HAS_LEFT.includes(student.status)) {
      return E.badRequest(res, `Cannot create portal account for a ${student.status} student.`);
    }

    const school = await Schools.findOne({ id: schoolId }).lean();
    if (!_portalAllowed(school, 'student')) {
      return E.badRequest(res, 'Student portal requires the Student or Family tier. Upgrade your subscription to enable student logins.');
    }

    if (!student.admissionNumber) {
      return E.badRequest(res, 'This student has no admission number. Assign one before creating a portal account.');
    }

    const studentDocId = student.id || String(student._id);
    // Student portal default password = admission number (2026-10, explicit
    // request) — not a random string, so parents/students don't need a
    // separately-distributed secret on top of the ID already printed on
    // report cards/ID cards. mustChangePassword stays true below either
    // way, so this is only ever the FIRST password, never the one left
    // standing after a real login.
    const tempPassword = student.admissionNumber;
    const hash = await bcrypt.hash(tempPassword, 12);

    const username  = student.admissionNumber.toLowerCase();
    const name      = `${student.firstName} ${student.lastName}`;
    const now       = new Date().toISOString();

    // Broad lookup: covers studentId match, username match, and schoolEmail match.
    // This ensures we never hit a duplicate-key conflict when the account already
    // exists but was created under a different studentId (e.g. after re-import).
    const emailFilter = student.schoolEmail
      ? [{ email: student.schoolEmail.toLowerCase() }]
      : [];
    const existing = await Users.findOne({
      schoolId,
      $or: [{ studentId: studentDocId }, { username }, ...emailFilter],
    }).lean();

    if (existing) {
      // Account already exists — reset password and back-fill studentId
      // (and email, if the student's schoolEmail wasn't on file yet when
      // this account was first created — see _studentEmailBackfillPatch).
      const emailPatch = await _studentEmailBackfillPatch(Users, schoolId, existing, student);
      await Users.updateOne({ _id: existing._id }, {
        $set: {
          password:           hash,
          mustChangePassword: true,
          isActive:           true,
          studentId:          studentDocId,
          updatedAt:          now,
          updatedBy:          userId,
          ...emailPatch,
        },
      });
    } else {
      // Omit `email` entirely when the student has no school email — never
      // store email: null, which collides on the unique (schoolId, email)
      // index for the second email-less account in a school.
      const userDoc = {
        id:                 uuidv4(),
        schoolId,
        role:               'student',
        name,
        username,
        password:           hash,
        studentId:          studentDocId,
        isActive:           true,
        mustChangePassword: true,
        createdAt:          now,
        updatedAt:          now,
        createdBy:          userId,
      };
      if (student.schoolEmail) userDoc.email = student.schoolEmail.toLowerCase();
      try {
        const createdUser = await Users.create(userDoc);
        // C8/MR-001 Phase 0 (ADR-0003, Shadow) — non-blocking, self-healing.
        try {
          await provisionIdentityForUser(createdUser);
        } catch (err) {
          console.error('[students] portal-account identity provisioning failed (will self-heal at next restart):', err.message);
        }
      } catch (createErr) {
        if (createErr.code === 11000) {
          if (createErr.keyPattern?.email && userDoc.email) {
            // Email already in use by another account — retry without email
            // (username login still works).
            const { email, ...noEmailDoc } = userDoc;
            await Users.create({ ...noEmailDoc, id: uuidv4() });
            // No identity hook here — the retry path exists precisely
            // because this account has no usable email (collided), so
            // provisionIdentityForUser would be a permanent no-op anyway.
          } else if (createErr.keyPattern?.username) {
            // Username conflict — another account exists with this username.
            // Find it and reset instead of failing.
            const conflicting = await Users.findOne({ schoolId, username }).lean();
            if (conflicting) {
              await Users.updateOne({ _id: conflicting._id }, {
                $set: { password: hash, mustChangePassword: true, isActive: true, studentId: studentDocId, updatedAt: now, updatedBy: userId },
              });
            } else {
              throw createErr;
            }
          } else {
            throw createErr;
          }
        } else {
          throw createErr;
        }
      }
    }

    // Mark student record as having a portal account
    await Students.updateOne({ _id: student._id }, { $set: { hasPortalAccount: true, updatedAt: now } });

    console.log(`[students] Portal account ${existing ? 'reset' : 'created'} for student ${studentDocId} (${name}) by ${userId}`);
    return ok(res, { username, tempPassword, name, studentId: studentDocId, action: existing ? 'reset' : 'created' });
  } catch (err) {
    console.error('[students POST/:id/portal-account]', err);
    if (err.code === 11000) {
      // Surface duplicate-key conflicts clearly instead of an opaque 500 —
      // tells the admin WHICH constraint blocked the account.
      const field = Object.keys(err.keyPattern || {}).filter(k => k !== 'schoolId').join(', ') || 'account';
      return E.conflict(res, `An account with this ${field} already exists in your school. If this student was re-imported, the old account may still exist — contact support or check Users.`);
    }
    return E.serverError(res, 'Could not create the portal account. Please try again — if it persists, contact support.');
  }
});

/* ── DELETE /api/students/:id/portal-account — deactivate student login ── */
router.delete('/:id/portal-account', authMiddleware, PLAN, MODGATE, rbac('students', 'update'), async (req, res) => {
  try {
    const { schoolId, role } = req.jwtUser;
    if (!PORTAL_ACCOUNTS_FLOOR.has(role) && !(await hasExplicitSubGrant(req, 'students', 'portal_accounts', 'update'))) {
      return E.forbidden(res, 'Only admins, principals, or roles explicitly granted this permission, can manage student portal accounts.');
    }

    const Users = tenantModel('users', tenantContext(req));
    const result = await Users.updateOne(
      { studentId: req.params.id, schoolId, role: 'student' },
      { $set: { isActive: false, updatedAt: new Date().toISOString() } }
    );
    if (result.matchedCount === 0) return E.notFound(res, 'No portal account found for this student.');
    return ok(res, { deactivated: true });
  } catch (err) {
    console.error('[students DELETE/:id/portal-account]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/students/:id/parent-account ───────────────────────
   Create or reset a parent portal login account.
   Sends welcome email with credentials.

   PER-PARENT ACCOUNTS (2026-09) — optional `req.body.guardian:
   'mother' | 'father'` selects WHICH parent's own name/email this
   call acts on:
     - omitted  → legacy behaviour, completely unchanged: uses the
       derived student.parentEmail/parentName (whichever parent is
       primaryContact, or the pre-split legacy fields), sets
       hasParentAccount. This is the path every existing caller and
       the pre-split UI already uses — nothing here breaks it.
     - 'mother' → uses student.motherEmail/motherName, sets
       hasMotherAccount.
     - 'father' → uses student.fatherEmail/fatherName, sets
       hasFatherAccount.
   Each is looked up/created by ITS OWN email, so a school can now
   give each parent their own fully independent login for the same
   child instead of one shared account — the real-world gap this
   whole 2026-09 guardian-email-mandatory change exists to close.

   SIBLING-AWARE either way: if an account already exists for that
   email — e.g. this parent has another child already enrolled — this
   call just $addToSet's the new student onto their existing
   studentIds/guardianOf instead of creating a duplicate account. That
   was already true for the legacy shared account; it now applies
   independently to Mother's and Father's own accounts too, so a
   parent with three children at the school still logs in once and
   sees all three, no matter which of their children's profiles the
   account was created from.
   ──────────────────────────────────────────────────────────────── */
router.post('/:id/parent-account', authMiddleware, PLAN, MODGATE, rbac('students', 'update'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    // Same 'portal_accounts' sub as the student-portal routes above —
    // creating a parent login is the same category of sensitive action
    // (real credentials), not a separate capability.
    if (!PORTAL_ACCOUNTS_FLOOR.has(role) && !(await hasExplicitSubGrant(req, 'students', 'portal_accounts', 'update'))) {
      return E.forbidden(res, 'Only admins, principals, or roles explicitly granted this permission, can create parent portal accounts.');
    }

    const guardian = req.body?.guardian;
    if (guardian !== undefined && guardian !== 'mother' && guardian !== 'father') {
      return E.badRequest(res, "guardian must be 'mother' or 'father' when provided.");
    }

    const Students = tenantModel('students', tenantContext(req));
    const Users    = tenantModel('users', tenantContext(req));
    const Schools  = _model('schools');

    let student = await Students.findOne({ id: req.params.id, schoolId }).lean();
    if (!student) {
      try { student = await Students.findOne({ _id: req.params.id, schoolId }).lean(); } catch (_) {}
    }
    if (!student) return E.notFound(res, 'Student not found.');

    const rawEmail = guardian === 'mother' ? student.motherEmail
                    : guardian === 'father' ? student.fatherEmail
                    : student.parentEmail;
    const rawName  = guardian === 'mother' ? student.motherName
                    : guardian === 'father' ? student.fatherName
                    : student.parentName;
    if (!rawEmail) {
      const who = guardian === 'mother' ? "Mother's" : guardian === 'father' ? "Father's" : 'parent';
      return E.badRequest(res, `Student has no ${who} email on record. Add it first.`);
    }

    const school = await Schools.findOne({ id: schoolId }).lean();
    if (!_portalAllowed(school, 'parent')) {
      return E.badRequest(res, 'Parent portal requires the Family tier. Upgrade your subscription to enable parent logins.');
    }

    const studentDocId = student.id || String(student._id);
    const parentEmail = rawEmail.toLowerCase().trim();
    const parentName  = rawName || 'Parent';
    const now         = new Date().toISOString();
    const tempPassword = _genTempPassword();
    const hash        = await bcrypt.hash(tempPassword, 12);

    // Check if a parent account already exists for THIS email in this
    // school — sibling-aware for whichever guardian this call is for.
    let existing = await Users.findOne({ email: parentEmail, schoolId, role: 'parent' }).lean();

    // Reported directly: "there are teachers who are also parents in the
    // same school." A genuinely common case — a staff member's own child
    // enrolled — that this route had no answer for: the lookup above only
    // ever matches an EXISTING role:'parent' account, so a staff member's
    // email (role teacher/admin/etc.) never matches it, and the code fell
    // through to creating a brand-new user with that same email — which
    // the schoolId+email unique index (users_school_email_str) then
    // rejected, surfacing as an opaque 500 with no indication of why.
    // One login can't hold two roles today (every account is created
    // with exactly one role, everywhere in this codebase — true role-
    // switching on one login is a real feature, not something to add as
    // a side effect of this fix), so this can't be silently merged into
    // their staff account either. Caught here with a clear, actionable
    // message instead of a crash: use a different email for this
    // guardian (a personal address, or the other parent's), since a
    // parent portal login needs one that isn't already someone's staff
    // login at this school.
    if (!existing) {
      const conflicting = await Users.findOne({ email: parentEmail, schoolId, role: { $ne: 'parent' } }).select('role name').lean();
      if (conflicting) {
        return E.badRequest(res, `"${parentEmail}" is already the login for an existing ${conflicting.role} account (${conflicting.name || 'no name on record'}) at this school. A parent portal login needs its own, different email address — use a personal email for this guardian instead of their staff one.`);
      }
    }

    if (existing) {
      // Add this student to their children if not already there
      const currentIds = Array.isArray(existing.studentIds) ? existing.studentIds : [];
      if (!currentIds.includes(studentDocId)) {
        await Users.updateOne({ _id: existing._id }, {
          $addToSet: { studentIds: studentDocId, guardianOf: studentDocId },
          $set: { updatedAt: now },
        });
      }
      // Reset password and send new credentials
      await Users.updateOne({ _id: existing._id }, {
        $set: { password: hash, isActive: true, updatedAt: now },
      });
    } else {
      const createdUser = await Users.create({
        id:         uuidv4(),
        schoolId,
        role:       'parent',
        name:       parentName,
        email:      parentEmail,
        password:   hash,
        studentIds: [studentDocId],
        guardianOf: [studentDocId],
        isActive:   true,
        mustChangePassword: false,
        createdAt:  now,
        updatedAt:  now,
        createdBy:  userId,
      });
      // C8/MR-001 Phase 0 (ADR-0003, Shadow) — non-blocking, self-healing.
      try {
        await provisionIdentityForUser(createdUser);
      } catch (err) {
        console.error('[students] parent-account identity provisioning failed (will self-heal at next restart):', err.message);
      }
    }

    // Mark student as having this guardian's portal account. Legacy
    // hasParentAccount stays untouched by mother/father calls, and
    // vice versa — each flag tracks its own account independently.
    const flagField = guardian === 'mother' ? 'hasMotherAccount'
                     : guardian === 'father' ? 'hasFatherAccount'
                     : 'hasParentAccount';
    await Students.updateOne({ _id: student._id }, { $set: { [flagField]: true, updatedAt: now } });

    // Send welcome email to parent
    const emailUtil = require('../utils/email');
    await emailUtil.sendWelcomeCredentials({
      name:        parentName,
      email:       parentEmail,
      tempPassword,
      schoolId,
      schoolName:  school.name,
      schoolEmail: school.systemEmail || '',
      role:        'Parent',
      slug:        school.slug,
    }).catch(err => console.error('[parent-account] Email send failed:', err.message));

    console.log(`[students] Parent account (${guardian || 'legacy'}) ${existing ? 'updated' : 'created'} for ${parentEmail} (student: ${studentDocId}) by ${userId}`);
    return ok(res, {
      email:     parentEmail,
      name:      parentName,
      studentId: studentDocId,
      guardian:  guardian || null,
      action:    existing ? 'updated' : 'created',
      emailSent: true,
    });
  } catch (err) {
    console.error('[students POST/:id/parent-account]', err);
    return E.serverError(res);
  }
});

/* ── PATCH /api/students/:id/deactivate ─────────────────────────
   Mark a student as withdrawn or graduated.
   Preserves all academic records. Excluded from next billing snapshot.
   Only admin / principal / deputy can deactivate.
   ──────────────────────────────────────────────────────────────── */
const DEACTIVATE_REASONS = ['withdrawn', 'transferred', 'graduated', 'expelled', 'deceased', 'other'];

router.patch('/:id/deactivate', authMiddleware, PLAN, MODGATE, rbac('students', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    // Had an extra hardcoded admin/principal-only floor on top of the
    // coarse RBAC check below — inconsistent with DELETE /:id (the route
    // the current UI's "Deactivate" button actually calls), which has no
    // such extra floor. Removed for consistency; rbac('students','update')
    // is the real, Settings-configurable gate, same as everywhere else.

    const { reason = 'withdrawn', notes = '', effectiveDate, status } = req.body;
    // Determine final status — graduated and transferred keep their own status values
    const finalStatus = (status === 'graduated' || reason === 'graduated')
      ? 'graduated'
      : (status === 'transferred' || reason === 'transferred')
        ? 'transferred'
        : 'withdrawn';

    const Students = tenantModel('students', tenantContext(req));
    let doc = await Students.findOne({ id: req.params.id, schoolId }).lean();
    if (!doc) {
      try { doc = await Students.findOne({ _id: req.params.id, schoolId }).lean(); } catch (_) {}
    }
    if (!doc) return E.notFound(res, 'Student not found');
    // Was only ['withdrawn','graduated','transferred'] — missed 'inactive'
    // (the status DELETE /:id, the OTHER deactivation path in this app,
    // actually sets) and 'suspended'. Symmetric with PATCH /:id/reactivate's
    // own guard just below (`status === 'active'`), rather than maintaining
    // a second, independently-drifting list of "already deactivated" values.
    if (doc.status !== 'active') {
      return E.badRequest(res, `Student is already ${doc.status}.`);
    }

    // Use the stored uuid id field when available; fall back to _id string for pre-migration records
    const studentId = doc.id || String(doc._id);
    const now = new Date().toISOString();
    await Students.updateOne(
      { _id: doc._id },
      {
        $set: {
          status:          finalStatus,
          deactivatedAt:   effectiveDate || now,
          deactivatedBy:   userId,
          deactivationReason: reason,
          deactivationNotes:  notes,
          updatedAt:       now,
          updatedBy:       userId,
        },
      }
    );

    await _cascadePortalOnDeactivate(req, studentId).catch(err =>
      console.error('[students PATCH/:id/deactivate] portal-login cascade failed:', err.message));

    console.log(`[students] Deactivated ${studentId} (${doc.firstName} ${doc.lastName}) → ${finalStatus} by ${userId}`);
    AuditService.log({ action: 'student.deactivated', actor: req.jwtUser, schoolId, target: { type: 'student', id: studentId, label: `${doc.firstName} ${doc.lastName}` }, details: { status: finalStatus, reason }, req });
    return ok(res, { id: studentId, status: finalStatus, reason, deactivatedAt: effectiveDate || now });
  } catch (err) {
    console.error('[students PATCH/:id/deactivate]', err);
    return E.serverError(res);
  }
});

/* ── PATCH /api/students/:id/reactivate ─────────────────────────
   Restore a withdrawn/graduated student to active status.
   ──────────────────────────────────────────────────────────────── */
router.patch('/:id/reactivate', authMiddleware, PLAN, MODGATE, rbac('students', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    // Same consistency fix as PATCH /:id/deactivate above.

    const Students = tenantModel('students', tenantContext(req));
    let doc = await Students.findOne({ id: req.params.id, schoolId }).lean();
    if (!doc) {
      try { doc = await Students.findOne({ _id: req.params.id, schoolId }).lean(); } catch (_) {}
    }
    if (!doc) return E.notFound(res, 'Student not found');
    if (doc.status === 'active') return E.badRequest(res, 'Student is already active.');

    const studentId = doc.id || String(doc._id);
    const now = new Date().toISOString();
    await Students.updateOne(
      { _id: doc._id },
      {
        $set:   { status: 'active', updatedAt: now, updatedBy: userId },
        $unset: { deactivatedAt: '', deactivatedBy: '', deactivationReason: '', deactivationNotes: '' },
      }
    );

    await _cascadePortalOnReactivate(req, studentId).catch(err =>
      console.error('[students PATCH/:id/reactivate] portal-login cascade failed:', err.message));

    console.log(`[students] Reactivated ${studentId} (${doc.firstName} ${doc.lastName}) by ${userId}`);
    return ok(res, { id: studentId, status: 'active' });
  } catch (err) {
    console.error('[students PATCH/:id/reactivate]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/students/promote ──────────────────────────────────
   Bulk year-end promotion. Admin-only.

   Body:
     dryRun: boolean  — true = preview only, no DB writes
     promotions: [
       { fromClassId: string, toClassId: string | null }
       // toClassId null means "graduate this class"
     ]

   Active students in fromClassId are:
     - promoted  → classId + className updated to toClassId
     - graduated → status set to 'graduated', portal deactivated
   Skips: withdrawn, graduated, transferred, suspended.

   Everyone is found BEFORE anyone moves (v5.350.0). Classes used to be read
   one at a time, so with Year 10 → 11 and Year 11 → 12 in one run, the Year
   10 students were picked up again by the next row and ended up graduated.

   Each row also lists the subjects its students are enrolled in that the new
   class doesn't offer. Nothing is removed (utils/enrolment-fit.js).
   ──────────────────────────────────────────────────────────────── */
router.post('/promote', authMiddleware, PLAN, MODGATE, rbac('students', 'update'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    // Was gated by plain rbac('students','update') — the same coarse
    // action as routine "edit one student" record changes, meaning any
    // role with ordinary edit rights already satisfied this bulk,
    // whole-class-advancing operation's RBAC too. hasExplicitSubGrant has
    // no coarse-grant fallback; admin/superadmin remain an unconditional
    // floor, matching what the client's own hardcoded gate already let
    // through in practice.
    if (!SENSITIVE_FLOOR.has(role) && !(await hasExplicitSubGrant(req, 'students', 'promote', 'update'))) {
      return E.forbidden(res, 'Only admins, or roles explicitly granted this permission, can promote students.');
    }

    const { dryRun = false, promotions } = req.body;
    if (!Array.isArray(promotions) || promotions.length === 0) {
      return E.badRequest(res, 'promotions array is required.');
    }

    const SKIP_STATUSES = new Set(['withdrawn', 'graduated', 'transferred', 'suspended']);

    const Students = tenantModel('students', tenantContext(req));
    const Classes  = tenantModel('classes', tenantContext(req));

    // Load all target classes up-front to validate toClassIds and get names
    const toClassIds = promotions.map(p => p.toClassId).filter(Boolean);
    const fromClassIds = promotions.map(p => p.fromClassId).filter(Boolean);
    const allClassIds = [...new Set([...toClassIds, ...fromClassIds])];

    const classDocs = await Classes.find({ schoolId, id: { $in: allClassIds } }, { id: 1, name: 1 }).lean();
    const classMap  = Object.fromEntries(classDocs.map(c => [c.id, c.name]));

    // Validate: every fromClassId must exist
    for (const p of promotions) {
      if (!classMap[p.fromClassId]) {
        return E.badRequest(res, `Class not found: ${p.fromClassId}`);
      }
      if (p.toClassId && !classMap[p.toClassId]) {
        return E.badRequest(res, `Target class not found: ${p.toClassId}`);
      }
    }

    // Class history (v5.278.0): before a student's classId is overwritten,
    // record the class they are leaving for the year they spent in it.
    const historyYears = await tenantModel('academic_years', tenantContext(req)).find({ schoolId }).lean();
    const historyCurrentYearId = yearIdOf(resolveCurrentPeriod(historyYears).year);
    let historyRecorded = 0;

    const now = new Date().toISOString();
    let totalPromoted = 0;
    let totalGraduated = 0;
    let totalSkipped = 0;
    const summary = [];

    // Who moves, decided once: nobody is moved twice in one run.
    const here = await Students.find(
      { schoolId, classId: { $in: fromClassIds }, status: { $nin: [...SKIP_STATUSES] } },
      { id: 1, firstName: 1, lastName: 1, status: 1, classId: 1, streamId: 1 }
    ).lean();
    const started = new Set();

    for (const p of promotions) {
      const { fromClassId, toClassId } = p;
      const fromName = classMap[fromClassId];
      const isGraduate = !toClassId;
      const toName = toClassId ? classMap[toClassId] : null;

      // A class listed twice is handled by its first row only.
      const eligible = started.has(fromClassId) ? [] : here.filter(s => s.classId === fromClassId);
      started.add(fromClassId);

      let subjectsNotOffered = [];
      if (toClassId && eligible.length) {
        try {
          const bySubject = new Map();
          for (const x of await notOffered(tenantContext(req), schoolId, eligible.map(s => ({ ...s, classId: toClassId })))) {
            if (!bySubject.has(x.subjectId)) bySubject.set(x.subjectId, { subjectId: x.subjectId, subjectName: x.subjectName, students: 0 });
            bySubject.get(x.subjectId).students++;
          }
          subjectsNotOffered = [...bySubject.values()];
        } catch (e) { console.error('[students/promote] checking subjects failed (non-fatal):', e.message); }
      }

      const skipped = await Students.countDocuments({
        schoolId, classId: fromClassId, status: { $in: [...SKIP_STATUSES] }
      });
      totalSkipped += skipped;

      if (!dryRun && eligible.length > 0) {
        const eligibleIds = eligible.map(s => s.id);
        const leftYearId = await yearForClass(tenantContext(req), schoolId, fromClassId, historyYears, historyCurrentYearId, eligibleIds);
        if (leftYearId) {
          const streamIds = [...new Set(eligible.map(s => s.streamId).filter(Boolean))];
          const streamNames = streamIds.length
            ? Object.fromEntries((await tenantModel('streams', tenantContext(req)).find({ schoolId, id: { $in: streamIds } }).select('id name').lean()).map(x => [x.id, x.name]))
            : {};
          const hist = await recordClassHistory(tenantContext(req), schoolId, eligible.map(s => ({
            studentId: s.id, academicYearId: leftYearId, classId: fromClassId, className: fromName,
            streamId: s.streamId || null, streamName: streamNames[s.streamId] || null,
          })), { source: 'promotion', userId });
          historyRecorded += hist.created;
        }

        if (isGraduate) {
          // Mark as graduated
          await Students.updateMany(
            { schoolId, id: { $in: eligibleIds } },
            {
              $set: {
                status:             'graduated',
                deactivatedAt:      now,
                deactivatedBy:      userId,
                deactivationReason: 'graduated',
                promotedAt:         now,
                promotedBy:         userId,
                promotedFrom:       fromClassId,
                promotedFromName:   fromName,
                updatedAt:          now,
                updatedBy:          userId,
              }
            }
          );
          // Deactivate portal accounts for graduated students
          await tenantModel('users', tenantContext(req)).updateMany(
            { schoolId, studentId: { $in: eligibleIds }, role: 'student' },
            { $set: { isActive: false, updatedAt: now } }
          );
          totalGraduated += eligible.length;
        } else {
          // Promote to next class; clear stream (re-assigned in new class)
          await Students.updateMany(
            { schoolId, id: { $in: eligibleIds } },
            {
              $set: {
                classId:          toClassId,
                className:        toName,
                streamId:         null,
                streamName:       null,
                promotedAt:       now,
                promotedBy:       userId,
                promotedFrom:     fromClassId,
                promotedFromName: fromName,
                updatedAt:        now,
                updatedBy:        userId,
              }
            }
          );
          totalPromoted += eligible.length;
        }
      } else if (dryRun) {
        if (isGraduate) totalGraduated += eligible.length;
        else totalPromoted += eligible.length;
      }

      summary.push({
        fromClassId,
        fromClassName: fromName,
        toClassId:     toClassId ?? null,
        toClassName:   toName,
        action:        isGraduate ? 'graduate' : 'promote',
        count:         eligible.length,
        skipped,
        subjectsNotOffered,
      });
    }

    if (!dryRun) {
      console.log(`[students/promote] ${userId}: promoted ${totalPromoted}, graduated ${totalGraduated}, skipped ${totalSkipped}`);
    }

    return ok(res, {
      dryRun,
      summary,
      totals: { promoted: totalPromoted, graduated: totalGraduated, skipped: totalSkipped },
      ...(dryRun ? {} : { classHistoryRecorded: historyRecorded }),
      ...(dryRun ? {} : { promotedBy: userId, promotedAt: now }),
    });
  } catch (err) {
    console.error('[students POST /promote]', err);
    return E.serverError(res);
  }
});

module.exports = router;
