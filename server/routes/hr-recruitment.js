/* ============================================================
   Msingi — HR Recruitment (vacancies, applications, interviews, hire)
   /api/hr/recruitment

   Plan:  premium | Auth: authMiddleware + planGate('hr') + moduleGate('hr')
   RBAC:  hr:read   + hr__recruitment_view    (view vacancies/applicants)
          hr:update + hr__recruitment_manage  (create/edit vacancies,
                                              override status, interviews,
                                              hire / hire-and-create staff)

   The sub-keys are checked STRICTLY (hasExplicitSubGrant, no coarse-grant
   fallback) behind the normal rbac() guard: applicant PII and hiring are
   not something a role that merely holds the blanket HR grant (e.g. a
   leave approver) should inherit. The built-in HR/Admin floor keeps
   access by role, the same shape hr.js uses for payroll.

   Data (tenant-owned, always via tenantModel):
     job_vacancies          the vacancy + its public application token
     job_applications       one candidate submission, with an answers
                            snapshot and its interview rounds
     job_application_files  resume bytes, kept out of the application doc
                            so applicant lists stay light

   Automatic shortlisting is deliberately simple and explainable:
   every MANDATORY requirement answered "yes" → shortlisted, otherwise
   not_shortlisted. matchScore is the share of ALL requirements met, so
   a candidate can score 60% and still be shortlisted when the two
   missed ones were optional.
   ============================================================ */
'use strict';

const express    = require('express');
const crypto     = require('crypto');
const { z }      = require('zod');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { rbac, hasExplicitSubGrant } = require('../middleware/rbac');
const { planGate }       = require('../middleware/plan');
const { moduleGate }     = require('../middleware/module-gate');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { _model }         = require('../utils/model');
const { ok, created, fail, E } = require('../utils/response');
const { escapeRegex }    = require('../utils/escape-regex');
const { TeacherCreateSchema, createStaffRecord } = require('../utils/staff-record');
const mailer             = require('../utils/email');

const router = express.Router();

router.use(authMiddleware, planGate('hr'), moduleGate('hr'));

/* ── Constants ──────────────────────────────────────────────── */
const HR_ROLES = new Set(['superadmin', 'admin', 'hr']);
const CONTRACT_TYPES = ['full_time', 'part_time', 'supply', 'volunteer'];
const INTERVIEW_MODES = ['in_person', 'video', 'phone'];
const INTERVIEW_OUTCOMES = ['pending', 'passed', 'failed', 'no_show'];
const OVERRIDE_STATUSES = ['shortlisted', 'not_shortlisted', 'rejected'];
const MAX_INTERVIEW_ROUNDS = 10;
const NON_STAFF_ROLES = ['parent', 'guardian', 'student'];
const INTERVIEW_SCHEDULE_KEYS = ['title', 'scheduledAt', 'durationMinutes', 'mode', 'location', 'notes'];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SCHEDULED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

function _now() { return new Date().toISOString(); }
function _shortId() { return crypto.randomBytes(4).toString('hex'); }
function _token() { return crypto.randomBytes(12).toString('hex'); } // 24 hex chars

function _validationIssues(error) {
  return error.issues.map(i => ({ field: i.path.join('.'), message: i.message }));
}

/* A regex alone accepts 2026-99-99 or 2026-02-30. Round-trip through Date
   so only real calendar days pass. */
function _isRealDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
function _isRealDateTime(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!m) return false;
  return _isRealDate(`${m[1]}-${m[2]}-${m[3]}`) && +m[4] <= 23 && +m[5] <= 59;
}

const RealDate = z.string().regex(DATE_RE, 'Use YYYY-MM-DD')
  .refine(_isRealDate, 'Use a real calendar date (YYYY-MM-DD)');
const RealDateTime = z.string().regex(SCHEDULED_AT_RE, 'Use YYYY-MM-DDTHH:mm')
  .refine(_isRealDateTime, 'Use a real date and time (YYYY-MM-DDTHH:mm)');
/* A closing date may be cleared from the edit form: '' and null both
   mean "no closing date", not a validation failure. */
const NullableDate = z.union([RealDate, z.literal(''), z.null()]);

const RequirementSchema = z.object({
  /* Optional on purpose: the client omits it for a brand-new row, and an
     older client may send null. _normalizeRequirements() assigns a stable
     short id to anything missing/blank/duplicated before it is stored. */
  id:        z.union([z.string().max(60), z.null()]).optional(),
  label:     z.string().trim().min(1, 'A requirement needs a label').max(300),
  mandatory: z.boolean().optional().default(false),
});

/* Base shape WITHOUT defaults. VacancyUpdateSchema is .partial() of this,
   and zod v4 does not suppress inner defaults under .partial() — a default
   here would silently wipe the stored value on every partial PATCH. */
const vacancyShape = {
  title:          z.string().trim().min(1, 'Title is required').max(120),
  departmentId:   z.string().max(80).nullable(),
  staffType:      z.string().max(60).nullable(),
  contractType:   z.enum(CONTRACT_TYPES).nullable(),
  location:       z.string().trim().max(120).nullable(),
  positions:      z.coerce.number().int().min(1).max(100),
  closingDate:    NullableDate,
  description:    z.string().max(5000),
  responsibilities: z.string().max(5000),
  requirements:   z.array(RequirementSchema).min(1, 'Add at least one requirement').max(20, 'At most 20 requirements'),
  status:         z.enum(['open', 'closed']),
};

const VacancyCreateSchema = z.object(vacancyShape).extend({
  // Defaults belong to CREATE only.
  positions:        vacancyShape.positions.default(1),
  description:      vacancyShape.description.default(''),
  responsibilities: vacancyShape.responsibilities.default(''),
  departmentId:     vacancyShape.departmentId.optional(),
  staffType:        vacancyShape.staffType.optional(),
  contractType:     vacancyShape.contractType.optional(),
  location:         vacancyShape.location.optional(),
  closingDate:      vacancyShape.closingDate.optional(),
  status:           vacancyShape.status.optional(),
});

const VacancyUpdateSchema = z.object(vacancyShape).partial();

const StatusOverrideSchema = z.object({
  status: z.enum(OVERRIDE_STATUSES),
});

const RemindUserIdsSchema = z.array(
  z.string().trim().min(1).max(80)
).max(20, 'Select at most 20 people to remind');

const InterviewCreateSchema = z.object({
  title:           z.string().trim().max(120).optional(),
  scheduledAt:     RealDateTime,
  durationMinutes: z.coerce.number().int().min(5).max(480).optional().nullable(),
  mode:            z.enum(INTERVIEW_MODES),
  location:        z.string().trim().min(1, 'Location or meeting link is required').max(300),
  notes:           z.string().max(2000).optional().default(''),
  remindUserIds:   RemindUserIdsSchema.optional(),
});

const InterviewUpdateSchema = z.object({
  title:           z.string().trim().max(120).optional(),
  scheduledAt:     RealDateTime.optional(),
  durationMinutes: z.coerce.number().int().min(5).max(480).optional().nullable(),
  mode:            z.enum(INTERVIEW_MODES).optional(),
  location:        z.string().trim().min(1).max(300).optional(),
  notes:           z.string().max(2000).optional(),
  remindUserIds:   RemindUserIdsSchema.optional(),
  outcome:         z.enum(INTERVIEW_OUTCOMES).optional(),
  feedback:        z.string().max(3000).optional(),
});

const HireSchema = z.object({
  staffId: z.string().trim().min(1).max(100),
});

/* ── Strict access ─────────────────────────────────────────── */
/* rbac() keeps the route recognised by the coverage scanner and handles
   roles that DO have an explicit sub-key grant configured. This second
   gate removes the coarse-grant fallback: only the built-in HR floor or an
   explicit hr__<sub> grant passes. */
function recruitmentAccess(subKey, action) {
  return async (req, res, next) => {
    try {
      // The HR floor applies if ANY of the account's roles is an HR-floor role —
      // an admin/hr role held as a secondary role still counts, the same way
      // rbac's _effectivePerms merges every role.
      const floorRoles = [req.jwtUser?.role, ...(Array.isArray(req.jwtUser?.roles) ? req.jwtUser.roles : [])];
      if (floorRoles.some(r => HR_ROLES.has(r))) return next();
      if (await hasExplicitSubGrant(req, 'hr', subKey, action)) return next();
    } catch (err) {
      console.error('[hr/recruitment] access check failed:', err.message);
    }
    return res.status(403).json({
      success: false,
      error: { code: 'FORBIDDEN', message: `Your role does not have '${action}' permission on 'hr' (${subKey})` },
    });
  };
}
/* ── Small helpers ─────────────────────────────────────────── */
/* One _model('schools') call site (keeps the tenant ratchet flat): every
   caller that needs the slug, the sender name or the school email reads
   the same row through here. */
async function _schoolRow(schoolId) {
  return _model('schools').findOne({ id: schoolId })
    .select('slug name systemEmail timezone')
    .lean();
}
async function _schoolSlug(schoolId) {
  const school = await _schoolRow(schoolId);
  return school?.slug || null;
}

function _isStaffUser(user) {
  return !!user && !NON_STAFF_ROLES.includes(String(user.role || '').toLowerCase());
}

/* Active staff accounts the recruitment panel can pick as reminder
   recipients. Parent/student accounts are excluded (they are not
   interviewers), and the list is tenant-scoped by tenantModel. */
async function _remindableUsers(ctx, limit = 500) {
  const rows = await tenantModel('users', ctx)
    .find({ isActive: { $ne: false }, role: { $nin: NON_STAFF_ROLES } })
    .select('id name email role')
    .limit(limit)
    .lean();
  return (rows || [])
    .filter(_isStaffUser)
    .map(u => ({
      id: u.id,
      name: u.name || u.email || 'Staff member',
      email: u.email || '',
      role: u.role || '',
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/* Every selected id must be an active staff account in THIS school. The
   write routes refuse anything else rather than storing a dangling or
   cross-tenant id the reminder rule would then try to resolve. */
async function _validateRemindUserIds(ctx, raw) {
  const ids = [...new Set((Array.isArray(raw) ? raw : []).map(v => String(v || '').trim()).filter(Boolean))];
  if (!ids.length) return { ok: true, ids: [] };
  const rows = await tenantModel('users', ctx)
    .find({ id: { $in: ids }, isActive: { $ne: false }, role: { $nin: NON_STAFF_ROLES } })
    .select('id role')
    .lean();
  const valid = new Set((rows || []).filter(_isStaffUser).map(u => u.id));
  if (ids.some(id => !valid.has(id))) return { ok: false, ids: [] };
  return { ok: true, ids };
}

/* Best-effort school-branded email to the applicant. Returns true only
   when the mailer reports delivery; a refused send is never an error for
   the API write that already succeeded. */
async function _sendInterviewMail(schoolId, app, interview, isUpdate) {
  if (!app?.email) return false;
  try {
    const school = await _schoolRow(schoolId);
    const name = [app.firstName, app.lastName].filter(Boolean).join(' ').trim() || 'there';
    const sent = await mailer.sendRecruitmentInterview({
      to: app.email,
      name,
      jobTitle: app.vacancyTitle || 'the role',
      reference: app.reference || '',
      interview,
      isUpdate: !!isUpdate,
      schoolName: school?.name || '',
      schoolEmail: school?.systemEmail || null,
      schoolId,
    });
    return sent === true;
  } catch (err) {
    console.error('[hr/recruitment interview email]', err.message || err);
    return false;
  }
}

function _publicPath(slug, token) {
  return slug ? `/careers/${slug}/${token}` : null;
}

/* Give every requirement a unique short id: keep a caller-supplied id when
   it is a non-empty string, otherwise mint `req_<8 hex>`. Duplicate ids are
   replaced too, so answers can never be attributed to the wrong row. */
function _normalizeRequirements(requirements = []) {
  const seen = new Set();
  return requirements.map(r => {
    let id = typeof r.id === 'string' ? r.id.trim() : '';
    if (!id || seen.has(id)) {
      do { id = `req_${_shortId()}`; } while (seen.has(id));
    }
    seen.add(id);
    return { id, label: r.label, mandatory: !!r.mandatory };
  });
}

function _withPublicPath(vacancy, slug) {
  if (!vacancy) return vacancy;
  return { ...vacancy, publicPath: _publicPath(slug, vacancy.publicToken) };
}

/* ── GET /remindable ───────────────────────────────────────── */
/* Active staff accounts the interview scheduling form can select as
   reminder recipients (id + name + email + role only). */
router.get('/remindable', rbac('hr', 'read', 'recruitment_view'), recruitmentAccess('recruitment_view', 'read'), async (req, res) => {
  try {
    const staff = await _remindableUsers(tenantContext(req));
    return ok(res, staff);
  } catch (err) {
    console.error('[hr/recruitment GET /remindable]', err);
    return E.serverError(res);
  }
});

/* ── GET /vacancies ────────────────────────────────────────── */
router.get('/vacancies', rbac('hr', 'read', 'recruitment_view'), recruitmentAccess('recruitment_view', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const ctx = tenantContext(req);
    const Vacancies = tenantModel('job_vacancies', ctx);
    const Applications = tenantModel('job_applications', ctx);

    const [vacancies, slug] = await Promise.all([
      Vacancies.find({}).sort({ createdAt: -1 }).select('-__v').lean(),
      _schoolSlug(schoolId),
    ]);

    const enriched = await Promise.all((vacancies || []).map(async v => {
      const base = { vacancyId: v.id };
      const [applications, shortlisted, interviewing, hired, rejected] = await Promise.all([
        Applications.countDocuments(base),
        Applications.countDocuments({ ...base, status: 'shortlisted' }),
        Applications.countDocuments({ ...base, status: 'interviewing' }),
        Applications.countDocuments({ ...base, status: 'hired' }),
        Applications.countDocuments({ ...base, status: 'rejected' }),
      ]);
      return {
        ...v,
        counts: { applications, shortlisted, interviewing, hired, rejected },
        publicPath: _publicPath(slug, v.publicToken),
      };
    }));

    return ok(res, enriched);
  } catch (err) {
    console.error('[hr/recruitment GET /vacancies]', err);
    return E.serverError(res);
  }
});

/* ── POST /vacancies ──────────────────────────────────────── */
router.post('/vacancies', rbac('hr', 'create', 'recruitment_manage'), recruitmentAccess('recruitment_manage', 'create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const parsed = VacancyCreateSchema.safeParse(req.body || {});
    if (!parsed.success) return E.validation(res, _validationIssues(parsed.error));
    const data = parsed.data;

    const now = _now();
    const doc = {
      id:          uuidv4(),
      publicToken: _token(),
      title:       data.title,
      departmentId: data.departmentId || null,
      staffType:   data.staffType || null,
      contractType: data.contractType || null,
      location:    data.location || null,
      positions:   data.positions,
      closingDate: data.closingDate || null,
      description: data.description,
      responsibilities: data.responsibilities,
      requirements: _normalizeRequirements(data.requirements),
      status:      data.status || 'open',
      createdBy:   userId,
      createdAt:   now,
      updatedAt:   now,
    };

    const saved = await tenantModel('job_vacancies', tenantContext(req)).create(doc);
    const plain = saved.toObject ? saved.toObject() : saved;
    const slug = await _schoolSlug(schoolId);
    return created(res, _withPublicPath(plain, slug));
  } catch (err) {
    console.error('[hr/recruitment POST /vacancies]', err);
    return E.serverError(res);
  }
});

/* ── PATCH /vacancies/:id ─────────────────────────────────── */
router.patch('/vacancies/:id', rbac('hr', 'update', 'recruitment_manage'), recruitmentAccess('recruitment_manage', 'update'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const ctx = tenantContext(req);
    const parsed = VacancyUpdateSchema.safeParse(req.body || {});
    if (!parsed.success) return E.validation(res, _validationIssues(parsed.error));
    const data = parsed.data;

    /* Only fields actually present in the request are written. Explicit
       null/'' clears nullable fields (location, department, closing date);
       anything absent is left untouched by this partial update. */
    const has = key => Object.prototype.hasOwnProperty.call(data, key);
    const set = { updatedAt: _now() };
    if (has('title'))            set.title = data.title;
    if (has('departmentId'))     set.departmentId = data.departmentId || null;
    if (has('staffType'))        set.staffType = data.staffType || null;
    if (has('contractType'))     set.contractType = data.contractType || null;
    if (has('location'))         set.location = data.location || null;
    if (has('positions'))        set.positions = data.positions;
    if (has('closingDate'))      set.closingDate = data.closingDate || null;
    if (has('description'))      set.description = data.description;
    if (has('responsibilities')) set.responsibilities = data.responsibilities;
    if (has('status'))           set.status = data.status;
    if (has('requirements'))     set.requirements = _normalizeRequirements(data.requirements);

    const updated = await tenantModel('job_vacancies', ctx)
      .findOneAndUpdate({ id: req.params.id }, { $set: set }, { new: true })
      .lean();
    if (!updated) return E.notFound(res, 'Vacancy not found.');

    const slug = await _schoolSlug(schoolId);
    return ok(res, _withPublicPath(updated, slug));
  } catch (err) {
    console.error('[hr/recruitment PATCH /vacancies/:id]', err);
    return E.serverError(res);
  }
});

/* ── GET /vacancies/:id/applications ──────────────────────── */
router.get('/vacancies/:id/applications', rbac('hr', 'read', 'recruitment_view'), recruitmentAccess('recruitment_view', 'read'), async (req, res) => {
  try {
    const ctx = tenantContext(req);
    const vacancy = await tenantModel('job_vacancies', ctx)
      .findOne({ id: req.params.id }).select('id title status publicToken').lean();
    if (!vacancy) return E.notFound(res, 'Vacancy not found.');

    const filter = { vacancyId: vacancy.id };
    const { status } = req.query;
    if (typeof status === 'string' && status) filter.status = status;
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
    if (q) {
      const rx = new RegExp(escapeRegex(q), 'i');
      filter.$or = [{ firstName: rx }, { lastName: rx }, { email: rx }];
    }

    const applications = await tenantModel('job_applications', ctx)
      .find(filter)
      .sort({ matchScore: -1, createdAt: -1 })
      .select('-__v')
      .lean();

    return ok(res, { vacancy: { id: vacancy.id, title: vacancy.title, status: vacancy.status }, applications });
  } catch (err) {
    console.error('[hr/recruitment GET /vacancies/:id/applications]', err);
    return E.serverError(res);
  }
});

/* ── GET /applications/:id ────────────────────────────────── */
router.get('/applications/:id', rbac('hr', 'read', 'recruitment_view'), recruitmentAccess('recruitment_view', 'read'), async (req, res) => {
  try {
    const app = await tenantModel('job_applications', tenantContext(req))
      .findOne({ id: req.params.id }).select('-__v').lean();
    if (!app) return E.notFound(res, 'Application not found.');
    return ok(res, app);
  } catch (err) {
    console.error('[hr/recruitment GET /applications/:id]', err);
    return E.serverError(res);
  }
});

/* ── PATCH /applications/:id/status ───────────────────────── */
router.patch('/applications/:id/status', rbac('hr', 'update', 'recruitment_manage'), recruitmentAccess('recruitment_manage', 'update'), async (req, res) => {
  try {
    const ctx = tenantContext(req);
    const parsed = StatusOverrideSchema.safeParse(req.body || {});
    if (!parsed.success) return E.validation(res, _validationIssues(parsed.error));

    const app = await tenantModel('job_applications', ctx).findOne({ id: req.params.id }).lean();
    if (!app) return E.notFound(res, 'Application not found.');
    if (app.status === 'hired') {
      return E.conflict(res, 'This applicant has already been hired. Use the staff record to make further changes.');
    }

    const now = _now();
    // Conditional filter: a concurrent hire must not be overwritten.
    const updated = await tenantModel('job_applications', ctx)
      .findOneAndUpdate(
        { id: req.params.id, status: { $ne: 'hired' } },
        { $set: { status: parsed.data.status, statusUpdatedAt: now, updatedAt: now } },
        { new: true },
      )
      .lean();
    if (!updated) return E.conflict(res, 'This applicant has already been hired.');
    return ok(res, updated);
  } catch (err) {
    console.error('[hr/recruitment PATCH /applications/:id/status]', err);
    return E.serverError(res);
  }
});

/* ── POST /applications/:id/interviews ────────────────────── */
router.post('/applications/:id/interviews', rbac('hr', 'update', 'recruitment_manage'), recruitmentAccess('recruitment_manage', 'update'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const ctx = tenantContext(req);
    const parsed = InterviewCreateSchema.safeParse(req.body || {});
    if (!parsed.success) return E.validation(res, _validationIssues(parsed.error));

    const app = await tenantModel('job_applications', ctx).findOne({ id: req.params.id }).lean();
    if (!app) return E.notFound(res, 'Application not found.');
    if (app.status === 'hired') return E.conflict(res, 'This applicant has already been hired; no further interview rounds can be added.');
    if (app.status === 'rejected') {
      return E.conflict(res, 'This applicant was rejected. Set their status back to Shortlisted before scheduling another interview.');
    }

    const interviews = Array.isArray(app.interviews) ? app.interviews : [];
    if (interviews.length >= MAX_INTERVIEW_ROUNDS) {
      return E.badRequest(res, `At most ${MAX_INTERVIEW_ROUNDS} interview rounds are supported.`);
    }

    const data = parsed.data;
    const remind = await _validateRemindUserIds(ctx, data.remindUserIds || []);
    if (!remind.ok) {
      return E.validation(res, [{ field: 'remindUserIds', message: 'Select active staff accounts to remind.' }]);
    }

    const round = interviews.length + 1;
    const interview = {
      id:              uuidv4(),
      round,
      title:           data.title || `Round ${round}`,
      scheduledAt:     data.scheduledAt,
      durationMinutes: data.durationMinutes ?? null,
      mode:            data.mode,
      location:        data.location,
      notes:           data.notes || '',
      remindUserIds:   remind.ids,
      outcome:         'pending',
      feedback:        '',
      completedAt:     null,
      createdAt:       _now(),
    };

    const now = _now();
    const result = await tenantModel('job_applications', ctx).updateOne(
      { id: req.params.id, status: { $nin: ['hired', 'rejected'] } },
      { $set: { interviews: [...interviews, interview], status: 'interviewing', statusUpdatedAt: now, updatedAt: now } },
    );
    if (!result.matchedCount) {
      return E.conflict(res, 'This applicant was hired or rejected in the meantime. Refresh and try again.');
    }

    const updated = await tenantModel('job_applications', ctx)
      .findOne({ id: req.params.id }).select('-__v').lean();
    const sentRound = (updated.interviews || []).find(i => i.id === interview.id) || interview;
    const emailSent = await _sendInterviewMail(schoolId, updated, sentRound, false);
    return ok(res, { ...updated, emailSent });
  } catch (err) {
    console.error('[hr/recruitment POST /applications/:id/interviews]', err);
    return E.serverError(res);
  }
});

/* ── PATCH /applications/:id/interviews/:interviewId ──────── */
router.patch('/applications/:id/interviews/:interviewId', rbac('hr', 'update', 'recruitment_manage'), recruitmentAccess('recruitment_manage', 'update'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const ctx = tenantContext(req);
    const parsed = InterviewUpdateSchema.safeParse(req.body || {});
    if (!parsed.success) return E.validation(res, _validationIssues(parsed.error));

    const app = await tenantModel('job_applications', ctx).findOne({ id: req.params.id }).lean();
    if (!app) return E.notFound(res, 'Application not found.');
    if (app.status === 'hired') return E.conflict(res, 'This applicant has already been hired; interview rounds are read-only.');

    const interviews = Array.isArray(app.interviews) ? app.interviews.map(i => ({ ...i })) : [];
    const idx = interviews.findIndex(i => i.id === req.params.interviewId);
    if (idx === -1) return E.notFound(res, 'Interview round not found.');

    const data = parsed.data;
    const round = interviews[idx];

    let scheduleChanged = false;
    for (const key of INTERVIEW_SCHEDULE_KEYS) {
      if (data[key] !== undefined && round[key] !== data[key]) {
        scheduleChanged = true;
        round[key] = data[key];
      }
    }
    if (data.outcome !== undefined) round.outcome = data.outcome;
    if (data.feedback !== undefined) round.feedback = data.feedback;
    if (data.remindUserIds !== undefined) {
      const remind = await _validateRemindUserIds(ctx, data.remindUserIds);
      if (!remind.ok) {
        return E.validation(res, [{ field: 'remindUserIds', message: 'Select active staff accounts to remind.' }]);
      }
      round.remindUserIds = remind.ids;
    }

    const now = _now();
    if (data.outcome !== undefined) {
      round.completedAt = data.outcome === 'pending' ? null : now;
    }
    interviews[idx] = round;

    const set = { interviews, updatedAt: now };
    if (data.outcome === 'failed') {
      set.status = 'rejected';
      set.statusUpdatedAt = now;
    }

    const result = await tenantModel('job_applications', ctx).updateOne(
      { id: req.params.id, status: { $ne: 'hired' } },
      { $set: set },
    );
    if (!result.matchedCount) return E.conflict(res, 'This applicant has already been hired.');

    const updated = await tenantModel('job_applications', ctx)
      .findOne({ id: req.params.id }).select('-__v').lean();

    /* Only an actual scheduling/location/notes change emails the applicant;
       recording an outcome or editing internal feedback stays internal, and
       a rejected applicant (including one just marked failed in this same
       request) is never emailed an update. */
    if (scheduleChanged && updated.status !== 'rejected') {
      const sentRound = (updated.interviews || []).find(i => i.id === round.id) || round;
      const emailSent = await _sendInterviewMail(schoolId, updated, sentRound, true);
      return ok(res, { ...updated, emailSent });
    }
    return ok(res, updated);
  } catch (err) {
    console.error('[hr/recruitment PATCH /applications/:id/interviews/:interviewId]', err);
    return E.serverError(res);
  }
});

/* ── POST /applications/:id/hire ──────────────────────────── */
/* Two shapes:
     { staffId }  link an EXISTING staff record (email must match)
     { ...staff } create the staff record with the same contract/rules as
                  POST /api/teachers, then link it ("hire-new")
   The second shape is what lets the default HR role hire without holding
   teachers:create; it still needs hr__recruitment_manage. */
router.post('/applications/:id/hire', rbac('hr', 'update', 'recruitment_manage'), recruitmentAccess('recruitment_manage', 'update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const ctx = tenantContext(req);
    const app = await tenantModel('job_applications', ctx).findOne({ id: req.params.id }).lean();
    if (!app) return E.notFound(res, 'Application not found.');
    if (app.status === 'hired') return E.conflict(res, 'This applicant has already been hired.');

    const applicationEmail = String(app.email || '').trim().toLowerCase();
    const isLink = typeof req.body?.staffId === 'string' && req.body.staffId.trim().length > 0;

    if (isLink) {
      const parsed = HireSchema.safeParse(req.body);
      if (!parsed.success) return E.validation(res, _validationIssues(parsed.error));

      const staff = await tenantModel('teachers', ctx)
        .findOne({ id: parsed.data.staffId })
        .select('id staffId firstName lastName email staffType')
        .lean();
      if (!staff) return E.notFound(res, 'Staff member not found in this school.');
      // B8: an unrelated staff record must never be linked to this application.
      if (String(staff.email || '').toLowerCase() !== applicationEmail) {
        return E.badRequest(res, 'That staff record’s email does not match the applicant’s email.');
      }
      if (app.hiredStaffId && app.hiredStaffId !== staff.id) {
        return E.conflict(res, 'This application is already linked to a different staff record.');
      }
      const updated = await _markHired(req, app.id, staff.id, staff.staffId);
      if (!updated) return E.conflict(res, 'This applicant has already been hired.');
      return ok(res, { application: updated, staff: _staffSummary(staff) });
    }

    /* Create-and-hire: the application's email is authoritative. */
    const bodyEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (bodyEmail && bodyEmail !== applicationEmail) {
      return E.badRequest(res, 'The staff email must match the applicant’s email.');
    }
    const parsed = TeacherCreateSchema.safeParse({ ...(req.body || {}), email: applicationEmail });
    if (!parsed.success) return E.validation(res, _validationIssues(parsed.error));

    const result = await createStaffRecord({ schoolId, userId, data: parsed.data });
    if (!result.ok) {
      if (result.code === 'EXTRA_ROLES') {
        return E.validation(res, [{ field: 'extraRoles', message: `Unknown responsibility: ${result.invalid.join(', ')}` }]);
      }
      if (result.code === 'DUPLICATE') {
        return fail(res, 'CONFLICT', 'A staff member with this email already exists. Link the existing record instead.', 409, {
          existingStaff: _staffSummary(result.existing),
        });
      }
    }

    const updated = await _markHired(req, app.id, result.doc.id, result.doc.staffId);
    if (!updated) {
      return fail(res, 'CONFLICT',
        'The staff record was created, but the application was already hired by someone else. Open the staff list to review it.',
        409, { staff: _staffSummary(result.doc) });
    }
    return ok(res, { application: updated, staff: _staffSummary(result.doc) });
  } catch (err) {
    if (err.code === 11000) {
      return fail(res, 'CONFLICT', 'A staff member with this email already exists. Link the existing record instead.', 409);
    }
    console.error('[hr/recruitment POST /applications/:id/hire]', err);
    return E.serverError(res);
  }
});

function _staffSummary(staff) {
  if (!staff) return null;
  return {
    id: staff.id,
    staffId: staff.staffId ?? null,
    name: [staff.firstName, staff.lastName].filter(Boolean).join(' ') || staff.email || '',
    email: staff.email ?? null,
    staffType: staff.staffType ?? null,
  };
}

async function _markHired(req, applicationId, staffId, staffNumber = null) {
  const now = _now();
  return tenantModel('job_applications', tenantContext(req))
    .findOneAndUpdate(
      { id: applicationId, status: { $ne: 'hired' } },
      { $set: {
        status: 'hired', hiredStaffId: staffId, hiredStaffNumber: staffNumber || null,
        hiredAt: now, statusUpdatedAt: now, updatedAt: now,
      } },
      { new: true },
    )
    .lean();
}

/* ── GET /applications/:id/resume ─────────────────────────── */
router.get('/applications/:id/resume', rbac('hr', 'read', 'recruitment_view'), recruitmentAccess('recruitment_view', 'read'), async (req, res) => {
  try {
    const ctx = tenantContext(req);
    const app = await tenantModel('job_applications', ctx)
      .findOne({ id: req.params.id }).select('id resume').lean();
    if (!app) return E.notFound(res, 'Application not found.');

    const file = await tenantModel('job_application_files', ctx)
      .findOne({ applicationId: app.id }).lean();
    if (!file || !file.data) return E.notFound(res, 'No resume was uploaded for this application.');

    const filename = _safeFilename(file.filename);
    /* Mongoose keeps a Mixed field as BSON Binary on a lean read, not a
       Node Buffer, so normalise before sending. */
    const bytes = _toBuffer(file.data);
    if (!bytes) return E.notFound(res, 'No resume was uploaded for this application.');

    // RFC 5987: filename* carries the UTF-8 name; filename is a plain ASCII
    // fallback every client understands. Neither may throw on odd input.
    const ascii = Array.from(filename)
      .filter(c => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) < 0x7f && c !== '"' && c !== '\\')
      .join('') || 'resume';
    res.set('Content-Type', file.mimeType || 'application/octet-stream');
    res.set('Content-Length', String(bytes.length));
    res.set('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${_rfc5987(filename)}`);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, no-store');
    return res.send(bytes);
  } catch (err) {
    console.error('[hr/recruitment GET resume]', err);
    return E.serverError(res);
  }
});

/* Truncate by CODEPOINTS, not UTF-16 units, so a 120-char cap can never
   split an emoji into a lone surrogate. */
function _safeFilename(name) {
  const base = String(name || 'resume')
    .split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f"]/g, '')
    .trim();
  return Array.from(base).slice(0, 120).join('') || 'resume';
}

function _rfc5987(value) {
  try {
    return encodeURIComponent(value).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  } catch {
    return 'resume';
  }
}

/* Mixed-field bytes can arrive as a Node Buffer, a BSON Binary (lean
   reads of a Mixed field) or a Uint8Array. Return the raw payload. */
function _toBuffer(value) {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value._bsontype === 'Binary' || value.buffer instanceof Uint8Array) {
    return Buffer.from(value.buffer);
  }
  try { return Buffer.from(value); } catch { return null; }
}

module.exports = router;
