/* ============================================================
   Msingi — HR & Staff
   /api/hr — Leave requests, payroll, staff documents

   Plan:  premium | Auth: authMiddleware + planGate('hr')
   RBAC:  HR_ROLES guard (superadmin / admin / hr)
          Leave submission open to all authenticated staff.

   Payroll lifecycle:  draft → confirmed → paid
   ============================================================ */
const express        = require('express');
const { z }          = require('zod');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { rbac, hasExplicitSubGrant } = require('../middleware/rbac');
const { planGate }       = require('../middleware/plan');
const { moduleGate }     = require('../middleware/module-gate');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { _model } = require('../utils/model');
const { ok, created, paginate, parsePagination, E } = require('../utils/response');
const AuditService = require('../services/audit');
const { dispatchNotification, createSystemMessage } = require('../utils/notify-dispatch');
const email = require('../utils/email');
const { computePayrollForPeriod } = require('../utils/payroll-engine');
const { getStatutoryCalculator, supportedCountries } = require('../utils/statutory');
const { METHODS, isPaidAt, storedPaidAt } = require('../utils/payment-rules');
const { usableAccount } = require('../utils/money-accounts');
const { isFullFinance } = require('../utils/full-finance');
const { standIns } = require('../utils/expense-approval');
const { teacherIdForms } = require('../utils/teacher-id-forms');
const { _buildPayslipPDF } = require('../utils/payslip-engine');
const {
  getWorkflowConfig, saveWorkflowConfig, resolveStep, resolveAssigneeLabel,
} = require('../utils/workflow-config');

const LEAVE_WORKFLOW_KEY = 'leave_approval';
const LEAVE_MIN_STEPS    = 2; // platform floor: >=2 steps before HR's own final step

// Payroll Phase 1, Step 6 — reuses the exact same workflow-config engine
// leave approval uses (no new engine code, per the architectural review's
// §8 finding). No equivalent ">=2 steps" platform floor for payroll —
// that was a leave-specific business rule, not a generic requirement.
const PAYROLL_WORKFLOW_KEY = 'payroll_approval';
const PAYROLL_MIN_STEPS    = 1;

const router = express.Router();
const PLAN   = planGate('hr');

/* All HR routes require auth + plan gate + module-off gate */
router.use(authMiddleware, PLAN, moduleGate('hr'));

/* ── Role helpers ────────────────────────────────────────────── */
const HR_ROLES    = new Set(['superadmin', 'admin', 'hr']);
const ADMIN_ROLES = new Set(['superadmin', 'admin']);

/* Settings' HR & Payroll table computes the COARSE 'hr' array (the one
   a bare rbac('hr', action) with no subKey reads) as the UNION of every
   action ticked across ALL 6 sub-rows (server/routes/settings.js's
   _deriveApiPerms) — e.g. ticking ONLY 'Approve / Reject Leave''s Edit
   box contributes create+update to that same shared array a completely
   unrelated route might read. A bare rbac('hr', action) call is
   therefore never actually scoped to what its own Settings row
   controls; it's scoped to "was ANY box anywhere in this module ticked
   with this action." Found 2026-09-29 auditing why a role granted only
   read-only 'View Leave Requests' could also reach GET /summary, and
   why ticking a different row's Edit box would silently reach payroll
   write routes with no corresponding checkbox ever shown for it.
   These two helpers give the affected routes a real, specific floor:
   hrFloorOnly for capabilities with no dedicated sub-permission of
   their own (never delegable via a checkbox — same posture as the
   'workflow' sub's own literal-string special case above it), and
   payrollManageAccess for payroll's write/config routes, tied to the
   SAME 'payroll_view' sub-key its own read routes already use (V/E/D
   on 'View Payroll' governs payroll read AND write — mirrors how
   'documents' already correctly gates its own create/update/delete
   via rbac('hr', action, 'documents')). Both are additive to the
   HR_ROLES floor, never a replacement — identical shape to the
   hr__leave_view fix above. */
/* v5.279.0: the HR floor, or an explicit "Staff Tab & HR Overview" tick
   (hr__staff_overview). Strict, so a general HR grant never implies it. */
async function hrFloorOnly(req, res, next) {
  try {
    if (HR_ROLES.has(req.jwtUser?.role)) return next();
    if (await hasExplicitSubGrant(req, 'hr', 'staff_overview', 'read')) return next();
  } catch (err) { console.error('[hr] staff-overview check failed:', err.message); }
  return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: "Your role does not have the 'Staff Tab & HR Overview' permission under HR." } });
}
/* v5.279.0: releasing payroll (mark paid; edit or delete once confirmed) —
   Admin by role, or an explicit "Release Payroll" tick (hr__payroll_release). */
async function _canReleasePayroll(req, action) {
  if (ADMIN_ROLES.has(req.jwtUser?.role)) return true;
  return hasExplicitSubGrant(req, 'hr', 'payroll_release', action);
}
/* When, how and from which account a salary was paid (v5.330.0). Cleared when the
   record is no longer paid; the payroll_history copy keeps what it said. */
const NOT_PAID = { paidAt: null, paidMethod: null, paidAccountId: null, paidReference: null, paidBy: null };

/* A confirmed or paid record is copied here before it is changed back or removed. */
function _keepPayrollCopy(req, doc, reason) {
  const now = new Date().toISOString();
  return tenantModel('payroll_history', tenantContext(req)).create({
    id: `payh_${uuidv4().slice(0, 8)}`, schoolId: req.jwtUser.schoolId, payrollId: doc.id, staffId: doc.staffId, payPeriod: doc.payPeriod,
    snapshot: { ...doc }, supersededAt: now, supersededBy: req.jwtUser.userId, reason, createdAt: now,
  });
}

/* Nobody approves their own salary, or a record they entered. When that leaves
   nobody at the step, an Admin who is neither may (v5.330.0). */
async function _payrollApprovers(ctx, schoolId, step, record) {
  const barred = new Set([record.staffId, record.createdBy]);
  const named = (await resolveStep(ctx, schoolId, step)).filter(u => !barred.has(u.id));
  return named.length ? named : standIns(ctx, barred);
}
function payrollManageAccess(action) {
  return async (req, res, next) => {
    const allowed = HR_ROLES.has(req.jwtUser?.role) || await hasExplicitSubGrant(req, 'hr', 'payroll_view', action);
    if (!allowed) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: `Your role does not have '${action}' permission on 'hr' (payroll_view)` } });
    }
    next();
  };
}

/* ── Validation schemas ──────────────────────────────────────── */
const LeaveSchema = z.object({
  type:          z.enum(['annual','sick','emergency','maternity','paternity','unpaid']),
  startDate:     z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format (YYYY-MM-DD)'),
  endDate:       z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format (YYYY-MM-DD)'),
  reason:        z.string().max(500).trim().optional(),
  handoverNotes: z.string().max(1000).trim().optional(),
});

/* ── Payroll configuration (Payroll Phase 1, Step 4) ─────────────
   School-level policy: allowance/deduction TYPE catalogues (for
   itemizing a payroll record's allowances/deductions, instead of a
   single opaque number) and payroll-wide defaults. Deliberately does
   NOT let a school override government statutory rates — those stay
   entirely inside server/utils/statutory/kenya.js, per explicit
   instruction. Mirrors academic-config.js's exact shape: one doc per
   school, merged over hardcoded defaults, upsert-on-save. */
const DEFAULT_ALLOWANCE_TYPES = [
  { key: 'housing',   label: 'Housing Allowance' },
  { key: 'transport', label: 'Transport Allowance' },
  { key: 'medical',   label: 'Medical Allowance' },
  { key: 'other',     label: 'Other Allowance' },
];
const DEFAULT_DEDUCTION_TYPES = [
  { key: 'loan',     label: 'Loan Repayment' },
  { key: 'advance',  label: 'Salary Advance' },
  { key: 'uniform',  label: 'Uniform / Equipment' },
  { key: 'other',    label: 'Other Deduction' },
];

const PayrollTypeSchema = z.object({
  key:   z.string().min(1).max(50).regex(/^[a-z][a-z0-9_]*$/, 'key must be lowercase, start with a letter'),
  label: z.string().min(1).max(100),
});

const PayrollConfigSchema = z.object({
  allowanceTypes: z.array(PayrollTypeSchema).max(30).optional(),
  deductionTypes: z.array(PayrollTypeSchema).max(30).optional(),
  // School-wide default for new payroll records' applyStatutory flag —
  // e.g. a school running payroll through an external bureau might set
  // this false so PAYE/NSSF/SHIF/Housing-Levy aren't double-applied.
  // A specific record's own applyStatutory (PayrollSchema) always wins
  // when explicitly given.
  defaultApplyStatutory: z.boolean().optional(),
});

function _mergePayrollConfig(saved) {
  return {
    allowanceTypes:         saved?.allowanceTypes         ?? DEFAULT_ALLOWANCE_TYPES,
    deductionTypes:         saved?.deductionTypes         ?? DEFAULT_DEDUCTION_TYPES,
    defaultApplyStatutory:  saved?.defaultApplyStatutory  ?? true,
  };
}

const PayrollItemSchema = z.object({
  type:   z.string().min(1).max(50),
  amount: z.coerce.number().min(0),
});

const PayrollSchema = z.object({
  staffId:     z.string().min(1),
  staffName:   z.string().max(200).trim().optional().default(''),
  payPeriod:   z.string().regex(/^\d{4}-\d{2}$/, 'Pay period must be YYYY-MM'),
  // Optional — Payroll Phase 1 Step 5: when omitted, defaults from this
  // staff member's most recent existing payroll record (any period),
  // so a new month doesn't require re-entering an unchanged salary. See
  // the Step 5 note below the schema for why this — not a new "Employee
  // Payroll Profile" collection — is the evidence-scoped fix.
  basicSalary: z.coerce.number().min(0).optional(),
  allowances:  z.coerce.number().min(0).default(0),
  // Itemized breakdown, validated against the school's own allowanceTypes
  // catalogue (Step 4) — when present, its sum OVERRIDES `allowances`
  // above rather than needing both kept in sync by the caller.
  allowanceItems: z.array(PayrollItemSchema).max(20).optional(),
  deductions:  z.coerce.number().min(0).default(0), // non-statutory (e.g. loan repayments) — statutory deductions are computed separately, see applyStatutory below
  deductionItems: z.array(PayrollItemSchema).max(20).optional(),
  // Whether to auto-compute statutory deductions (PAYE/NSSF/SHIF/Housing
  // Levy for a Kenyan school) for this record. Omit to fall back to the
  // school's own payroll_config.defaultApplyStatutory (Step 4), which
  // itself defaults to true — "the standard payroll flow."
  applyStatutory: z.coerce.boolean().optional(),
  notes:       z.string().max(500).trim().optional().default(''),
});

/* ── Payroll Phase 1, Step 5 — "Employee Payroll Profiles" ────────
   Evaluated against the actual codebase before building anything (per
   explicit instruction, not assumption): does payroll's calculation
   need a new Employee Profile abstraction bridging `users` and
   `teachers`? No — computeStatutoryDeductions() (statutory/kenya.js)
   computes PAYE/NSSF/SHIF/Housing-Levy purely from gross pay; it never
   reads nationalId/nssfNo/shaNo/kraPinNo. Those sensitive fields exist
   only on `teachers.js` (a teaching-staff-only collection), while
   payroll's own `staffId` already correctly spans the broader `users`
   population (confirmed: GET /payroll/mine filters {staffId: userId}).
   That's real, demonstrated friction — a non-teaching staff member has
   nowhere today to hold a KRA PIN — but it does NOT block Payroll
   Phase 1's correctness, because nothing in this phase's calculation
   reads those fields. Building a new profile collection now to hold
   fields nothing consumes yet would repeat exactly the mistake the
   Report Card audit flagged in rc_templates: a complete-looking system
   nothing reads. Deliberately not built here. Revisit when statutory
   FILING/reporting is actually implemented — that's the point those
   fields become load-bearing, not before.

   What Step 5 DOES fix, because it's a real gap already inside this
   phase's own flow: `basicSalary` had no "current baseline" — every
   new period required re-entering it from scratch (POST /payroll/copy
   only helps when copying a whole period at once). Below, an omitted
   basicSalary defaults from the staff member's own most recent payroll
   record — no new collection, reusing `payroll` itself as history. */

const DocSchema = z.object({
  staffId:    z.string().min(1),
  staffName:  z.string().max(200).trim().optional().default(''),
  name:       z.string().min(1).max(200).trim(),
  type:       z.enum(['contract','appraisal','certificate','id_copy','other']),
  issuedDate: z.string().optional().nullable(),
  expiryDate: z.string().optional().nullable(),
  notes:      z.string().max(1000).trim().optional().default(''),
  fileUrl:    z.union([z.string().url(), z.literal('')]).optional().default(''),
  status:     z.enum(['active','expired','archived']).default('active'),
});

function _validate(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) return { error: r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) };
  return { data: r.data };
}

/* ══════════════════════════════════════════════════════════════
   LEAVE REQUESTS
   ══════════════════════════════════════════════════════════════ */

/* GET /api/hr/leave — list leave requests */
router.get('/leave', async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const { status, staffId, page: _page, limit: _limit } = req.query;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };
    // 'View Leave Requests' (hr__leave_view) used to be a Settings checkbox
    // with nothing behind it — this route only ever checked the hardcoded
    // HR_ROLES set, so granting it to any other role (e.g. a Deputy
    // Principal) had zero effect, and there was no way to narrow it away
    // from the built-in 'hr' role either. hasExplicitSubGrant is additive
    // to the HR_ROLES floor below, never a replacement for it.
    const canViewAllLeave = HR_ROLES.has(role) || await hasExplicitSubGrant(req, 'hr', 'leave_view', 'read');
    /* Non-HR staff (and anyone without the explicit grant above) see their
       own requests, plus (if a leave chain is configured) any pending
       request currently awaiting a step they're eligible to act on —
       otherwise a HOD/Principal step approver could never see the
       requests they need to advance. */
    if (!canViewAllLeave) {
      const ctx = tenantContext(req);
      const config = await getWorkflowConfig(ctx, schoolId, LEAVE_WORKFLOW_KEY);
      const eligibleStepOrders = [];
      if (config) {
        for (const step of config.steps) {
          const eligible = await resolveStep(ctx, schoolId, step);
          if (eligible.some(u => u.id === userId)) eligibleStepOrders.push(step.order);
        }
      }
      filter.$or = eligibleStepOrders.length
        ? [{ staffId: userId }, { currentStepOrder: { $in: eligibleStepOrders } }]
        : [{ staffId: userId }];
    } else {
      if (staffId) filter.staffId = staffId;
    }
    if (status) filter.status = status;

    const [docs, total] = await Promise.all([
      tenantModel('leave_requests', tenantContext(req)).find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).select('-__v').lean(),
      tenantModel('leave_requests', tenantContext(req)).countDocuments(filter),
    ]);

    // Self-heal existing records written before the POST /leave fix above:
    // every request submitted while req.jwtUser.name was (always) undefined
    // got staffName permanently baked in as ''. Resolve those in-memory for
    // display rather than leaving the request blank forever — read-only,
    // nothing is written back here, so this can't race with anything.
    const blank = docs.filter(d => !d.staffName && d.staffId);
    if (blank.length) {
      const ids = [...new Set(blank.map(d => d.staffId))];
      const users = await tenantModel('users', tenantContext(req))
        .find({ id: { $in: ids }, schoolId }).select('id name').lean();
      const nameById = Object.fromEntries(users.map(u => [u.id, u.name]));
      for (const d of blank) {
        if (nameById[d.staffId]) d.staffName = nameById[d.staffId];
      }
    }

    return ok(res, docs, paginate(page, limit, total));
  } catch (err) {
    console.error('[hr/leave GET]', err);
    return E.serverError(res);
  }
});

/* ── Leave workflow helpers ──────────────────────────────────── */

async function _sendSystemMessage(req, recipientUserId, subject, body, { eventKey = 'hr_leave_workflow', coalesceKey = null } = {}) {
  const { schoolId, userId: senderId } = req.jwtUser;
  await createSystemMessage({
    ctx: tenantContext(req), schoolId, eventKey, senderId,
    recipientUserId, subject, body,
    coalesceKey: coalesceKey ?? `${eventKey}:${recipientUserId}:${subject}`,
  });
}

async function _notifyStep(req, step, leaveDoc, text) {
  try {
    const { schoolId } = req.jwtUser;
    const eligible = await resolveStep(tenantContext(req), schoolId, step);
    for (const u of eligible) await _sendSystemMessage(req, u.id, 'Leave request pending your review', text);
  } catch (err) { console.error('[hr/leave notify step]', err); }
}

async function _notifyHr(req, text) {
  try {
    const { schoolId } = req.jwtUser;
    const hrUsers = await tenantModel('users', tenantContext(req))
      .find({ schoolId, role: 'hr', isActive: { $ne: false } }).select('id').lean();
    for (const u of hrUsers) await _sendSystemMessage(req, u.id, 'Leave request ready for HR confirmation', text);
  } catch (err) { console.error('[hr/leave notify hr]', err); }
}

async function _notifyOnlyParties(req, config, text) {
  if (!config?.notifyOnly?.length) return;
  try {
    const { schoolId } = req.jwtUser;
    const Users = tenantModel('users', tenantContext(req));
    for (const party of config.notifyOnly) {
      const users = party.assigneeType === 'user'
        ? await Users.find({ id: party.assigneeValue, schoolId }).select('id').lean()
        : await Users.find({ schoolId, $or: [{ role: party.assigneeValue }, { roles: party.assigneeValue }, { extraRoles: party.assigneeValue }] }).select('id').lean();
      for (const u of users) await _sendSystemMessage(req, u.id, 'Leave request update', text);
    }
  } catch (err) { console.error('[hr/leave notifyOnly]', err); }
}

function _leaveSummary(doc) {
  return `${doc.staffName || 'A staff member'} — ${doc.type} leave, ${doc.startDate} to ${doc.endDate}.`;
}

/* GET/PUT /api/hr/leave/workflow-config — school-configured approval chain (Governance Spec §0/§1) */
router.get('/leave/workflow-config', rbac('hr', 'manage_workflow'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const config = await getWorkflowConfig(tenantContext(req), schoolId, LEAVE_WORKFLOW_KEY);
    return ok(res, config || { schoolId, workflowKey: LEAVE_WORKFLOW_KEY, steps: [], notifyOnly: [] });
  } catch (err) {
    console.error('[hr/leave/workflow-config GET]', err);
    return E.serverError(res);
  }
});

router.put('/leave/workflow-config', rbac('hr', 'manage_workflow'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { steps, notifyOnly } = req.body;
    const doc = await saveWorkflowConfig(tenantContext(req), schoolId, LEAVE_WORKFLOW_KEY, { steps, notifyOnly }, userId, LEAVE_MIN_STEPS);
    return ok(res, doc);
  } catch (err) {
    if (err.statusCode === 400) return E.badRequest(res, err.message);
    console.error('[hr/leave/workflow-config PUT]', err);
    return E.serverError(res);
  }
});

/* POST /api/hr/leave — submit a leave request */
router.post('/leave', async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(LeaveSchema, req.body);
    if (error) return E.validation(res, error);

    if (new Date(data.endDate) < new Date(data.startDate)) {
      return E.badRequest(res, 'End date must be on or after start date');
    }

    const days = Math.max(1, Math.round(
      (new Date(data.endDate) - new Date(data.startDate)) / 86400000
    ) + 1);

    const config = await getWorkflowConfig(tenantContext(req), schoolId, LEAVE_WORKFLOW_KEY);

    // The JWT never carries a `name` field (see auth.js's _buildTokenPayload —
    // userId/schoolId/email/role/roles/tv only), so `req.jwtUser.name` was
    // always undefined and every leave request ever submitted got a blank
    // staffName baked in permanently. Resolve the real display name from
    // the users collection instead.
    const submitter = await tenantModel('users', tenantContext(req))
      .findOne({ id: userId, schoolId }).select('name').lean();

    const doc = await tenantModel('leave_requests', tenantContext(req)).create({
      id:            `lr_${uuidv4().slice(0, 8)}`,
      schoolId,
      staffId:       userId,
      staffName:     submitter?.name || '',
      type:          data.type,
      startDate:     data.startDate,
      endDate:       data.endDate,
      days,
      reason:        data.reason ?? '',
      handoverNotes: data.handoverNotes ?? '',
      status:        'pending',
      currentStepOrder: config ? 1 : null,
      createdBy:     userId,
      createdAt:     new Date().toISOString(),
    });
    const plain = doc.toObject ? doc.toObject() : doc;

    if (config) await _notifyStep(req, config.steps[0], plain, _leaveSummary(plain));

    return created(res, plain);
  } catch (err) {
    console.error('[hr/leave POST]', err);
    return E.serverError(res);
  }
});

/* PATCH /api/hr/leave/:id/advance — approve/reject a school-configured chain step
   (schools with no workflow_configs doc never reach a state where this applies —
   currentStepOrder stays null and /resolve alone handles them, unchanged). */
router.patch('/leave/:id/advance', authMiddleware, async (req, res) => { // rbac: workflow-step approver check below — see comment above
  try {
    const { schoolId, userId, name, role, email } = req.jwtUser;
    const { status, notes } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      return E.badRequest(res, 'status must be "approved" or "rejected"');
    }
    if (status === 'rejected' && !notes?.trim()) {
      return E.badRequest(res, 'A reason is required to reject a leave request');
    }

    const ctx   = tenantContext(req);
    const Leave = tenantModel('leave_requests', ctx);
    const existing = await Leave.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Leave request not found');
    if (existing.status !== 'pending') return E.badRequest(res, 'This request has already been resolved');

    const config = await getWorkflowConfig(ctx, schoolId, LEAVE_WORKFLOW_KEY);
    if (!config) return E.badRequest(res, 'No approval chain is configured for this school');

    const stepOrder = existing.currentStepOrder;
    if (!stepOrder || stepOrder > config.steps.length) {
      return E.badRequest(res, 'This request is not at a configurable chain step');
    }
    const step = config.steps.find(s => s.order === stepOrder);
    if (!step) return E.serverError(res);

    const eligible = await resolveStep(ctx, schoolId, step);
    if (!eligible.some(u => u.id === userId)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You are not an approver at this step' } });
    }

    const resolvedRoleLabel = await resolveAssigneeLabel(ctx, schoolId, step.assigneeType, step.assigneeValue);
    const actor = { userId, role, email };

    if (status === 'rejected') {
      const doc = await Leave.findOneAndUpdate(
        { id: req.params.id, schoolId },
        { $set: { status: 'rejected', resolvedBy: name ?? '', resolvedById: userId, resolvedAt: new Date().toISOString(), notes: notes ?? '' } },
        { new: true }
      ).lean();
      await AuditService.log({
        action: 'leave.step_rejected', actor, schoolId,
        target: { type: 'leave_request', id: doc.id },
        details: { comment: notes ?? '', stepOrder, resolvedRoleLabel },
        req,
      });
      await _notifyOnlyParties(req, config, `${_leaveSummary(doc)} Rejected at step ${stepOrder}: ${notes}`);
      return ok(res, doc);
    }

    const nextStepOrder = stepOrder + 1;
    const doc = await Leave.findOneAndUpdate(
      { id: req.params.id, schoolId },
      { $set: { currentStepOrder: nextStepOrder } },
      { new: true }
    ).lean();

    await AuditService.log({
      action: 'leave.step_approved', actor, schoolId,
      target: { type: 'leave_request', id: doc.id },
      details: { comment: notes ?? '', stepOrder, resolvedRoleLabel },
      req,
    });

    if (nextStepOrder <= config.steps.length) {
      const nextStep = config.steps.find(s => s.order === nextStepOrder);
      if (nextStep) await _notifyStep(req, nextStep, doc, _leaveSummary(doc));
    } else {
      await _notifyHr(req, `${_leaveSummary(doc)} Cleared the full approval chain — needs HR confirmation.`);
    }
    await _notifyOnlyParties(req, config, `${_leaveSummary(doc)} Approved at step ${stepOrder}.`);

    return ok(res, doc);
  } catch (err) {
    console.error('[hr/leave PATCH advance]', err);
    return E.serverError(res);
  }
});

/* PATCH /api/hr/leave/:id/resolve — HR's final confirmation (or, for schools with
   no configured chain, the single-step legacy resolution — unchanged behavior). */
router.patch('/leave/:id/resolve', rbac('hr', 'update', 'leave_approve'), async (req, res) => {
  try {
    const { schoolId, userId, name, role, email } = req.jwtUser;

    const { status, notes } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      return E.badRequest(res, 'status must be "approved" or "rejected"');
    }
    if (status === 'rejected' && !notes?.trim()) {
      return E.badRequest(res, 'A reason is required to reject a leave request');
    }

    const ctx   = tenantContext(req);
    const Leave = tenantModel('leave_requests', ctx);
    const existing = await Leave.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Leave request not found');
    if (existing.status !== 'pending') return E.badRequest(res, 'This request has already been resolved');

    const config = await getWorkflowConfig(ctx, schoolId, LEAVE_WORKFLOW_KEY);
    if (config && (existing.currentStepOrder ?? 0) <= config.steps.length) {
      return E.badRequest(res, 'An earlier step in the approval chain is still pending');
    }

    const doc = await Leave.findOneAndUpdate(
      { id: req.params.id, schoolId },
      { $set: {
          status,
          resolvedBy:   name ?? '',
          resolvedById: userId,
          resolvedAt:   new Date().toISOString(),
          notes:        notes ?? '',
        }
      },
      { new: true }
    ).lean();

    await AuditService.log({
      action: status === 'approved' ? 'leave.hr_confirmed' : 'leave.hr_rejected',
      actor: { userId, role, email }, schoolId,
      target: { type: 'leave_request', id: doc.id },
      details: { comment: notes ?? '', stepOrder: config ? config.steps.length + 1 : 1, resolvedRoleLabel: 'HR' },
      req,
    });
    if (config) await _notifyOnlyParties(req, config, `${_leaveSummary(doc)} HR ${status === 'approved' ? 'confirmed' : 'rejected'} this request.`);

    return ok(res, doc);
  } catch (err) {
    console.error('[hr/leave PATCH]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   PAYROLL
   Lifecycle: draft → [configured approval chain] → confirmed → paid
   Only HR_ROLES can create/edit. Only ADMIN_ROLES can delete or mark
   paid. Once confirmed/paid, only ADMIN_ROLES can edit at all — an
   edit past that point resets the record to draft (Step 6 "lock").
   ══════════════════════════════════════════════════════════════ */

/* ── Payroll approval-chain helpers (Payroll Phase 1, Step 6) ────
   Deliberately mirrors the leave-approval helpers above almost
   verbatim — same engine, same notification shape, different
   collection/summary text. Payroll's chain only gates draft→confirmed;
   confirmed→paid stays the existing ADMIN_ROLES-only gate regardless
   of whether a chain is configured (a deliberate, separate "who
   actually releases money" control, not another chain step). */
function _payrollSummary(doc) {
  return `${doc.staffName || 'A staff member'} — payroll for ${doc.payPeriod}, net ${doc.currency || 'KES'} ${Number(doc.netSalary || 0).toLocaleString()}.`;
}

async function _notifyPayrollStep(req, step, text, record) {
  try {
    const { schoolId } = req.jwtUser;
    const eligible = await _payrollApprovers(tenantContext(req), schoolId, step, record);
    for (const u of eligible) await _sendSystemMessage(req, u.id, 'Payroll record pending your review', text);
  } catch (err) { console.error('[hr/payroll notify step]', err); }
}

async function _notifyHrPayroll(req, text) {
  try {
    const { schoolId } = req.jwtUser;
    const hrUsers = await tenantModel('users', tenantContext(req))
      .find({ schoolId, role: 'hr', isActive: { $ne: false } }).select('id').lean();
    for (const u of hrUsers) await _sendSystemMessage(req, u.id, 'Payroll record ready for confirmation', text);
  } catch (err) { console.error('[hr/payroll notify hr]', err); }
}

/* GET/PUT /api/hr/payroll/workflow-config — school-configured approval chain */
router.get('/payroll/workflow-config', rbac('hr', 'manage_workflow'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const config = await getWorkflowConfig(tenantContext(req), schoolId, PAYROLL_WORKFLOW_KEY);
    return ok(res, config || { schoolId, workflowKey: PAYROLL_WORKFLOW_KEY, steps: [], notifyOnly: [] });
  } catch (err) {
    console.error('[hr/payroll/workflow-config GET]', err);
    return E.serverError(res);
  }
});

router.put('/payroll/workflow-config', rbac('hr', 'manage_workflow'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { steps, notifyOnly } = req.body;
    const doc = await saveWorkflowConfig(tenantContext(req), schoolId, PAYROLL_WORKFLOW_KEY, { steps, notifyOnly }, userId, PAYROLL_MIN_STEPS);
    return ok(res, doc);
  } catch (err) {
    if (err.statusCode === 400) return E.badRequest(res, err.message);
    console.error('[hr/payroll/workflow-config PUT]', err);
    return E.serverError(res);
  }
});

/* Read-only view of the statutory calculator actually in effect for this
   school's country — per docs/audits/HR_PAYROLL_ARCHITECTURAL_REVIEW.md
   §3/§9, PAYE/NSSF/SHIF/Housing-Levy rates are platform/country-level
   truth, never a per-school setting, so this is deliberately NOT part of
   PayrollConfigSchema/PUT below — nothing here is ever saved by a school.
   It exists so Payroll Settings can show admins what's actually being
   applied (live from statutory/kenya.js, the single file real rate
   corrections touch) instead of leaving "statutory deductions" as an
   opaque on/off toggle with no visibility into the numbers behind it. */
async function _resolveStatutoryInfo(schoolId) {
  const school  = await _model('schools').findOne({ id: schoolId }).select('country').lean();
  const country = school?.country || null;
  const calculator = country ? getStatutoryCalculator(country) : null;
  if (!calculator) {
    return { supported: false, country, supportedCountries: supportedCountries() };
  }
  return { supported: true, country, ...calculator.RATES };
}

/* GET /api/hr/payroll-config — fetch this school's payroll policy (with defaults) */
router.get('/payroll-config', rbac('hr', 'read', 'payroll_view'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const [saved, statutory] = await Promise.all([
      tenantModel('payroll_config', tenantContext(req)).findOne({ schoolId }).lean(),
      _resolveStatutoryInfo(schoolId),
    ]);
    return ok(res, { ..._mergePayrollConfig(saved), statutory });
  } catch (err) {
    console.error('[hr/payroll-config GET]', err);
    return E.serverError(res);
  }
});

/* PUT /api/hr/payroll-config — save/update (upsert) */
router.put('/payroll-config', payrollManageAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(PayrollConfigSchema, req.body);
    if (error) return E.validation(res, error);

    // Type keys must be unique within their own list — a duplicate key
    // would make catalogue-membership validation on a payroll record
    // ambiguous about which label it refers to.
    for (const [field, items] of [['allowanceTypes', data.allowanceTypes], ['deductionTypes', data.deductionTypes]]) {
      if (!items) continue;
      const keys = items.map(i => i.key);
      if (new Set(keys).size !== keys.length) {
        return E.badRequest(res, `${field} contains duplicate keys`);
      }
    }

    // Dependency check: a key being REMOVED from a catalogue (present in
    // the currently-saved config, absent from this save) must not be
    // silently orphaned if a real payroll record still itemizes against
    // it — the record's allowanceItems/deductionItems array is the one
    // place a catalogue key is actually consumed. Renames are safe (key
    // is immutable client-side — see PayrollSettingsModal.jsx — this
    // guard is the server-side backstop for any other caller).
    const existingConfig = await tenantModel('payroll_config', tenantContext(req)).findOne({ schoolId }).lean();
    const Payroll = tenantModel('payroll', tenantContext(req));
    for (const [field, itemField, items] of [
      ['allowanceTypes', 'allowanceItems', data.allowanceTypes],
      ['deductionTypes', 'deductionItems', data.deductionTypes],
    ]) {
      if (!items) continue;
      const oldKeys = new Set((existingConfig?.[field] ?? _mergePayrollConfig(null)[field]).map(t => t.key));
      const newKeys = new Set(items.map(t => t.key));
      const removedKeys = [...oldKeys].filter(k => !newKeys.has(k));
      if (!removedKeys.length) continue;

      const inUseCount = await Payroll.countDocuments({ schoolId, [`${itemField}.type`]: { $in: removedKeys } });
      if (inUseCount > 0) {
        return E.badRequest(res,
          `Cannot remove ${field === 'allowanceTypes' ? 'allowance' : 'deduction'} type(s) [${removedKeys.join(', ')}] — ` +
          `${inUseCount} existing payroll record(s) still itemize against them. Remove or edit those records first.`
        );
      }
    }

    const doc = await tenantModel('payroll_config', tenantContext(req)).findOneAndUpdate(
      { schoolId },
      { $set: { ...data, schoolId, updatedBy: userId, updatedAt: new Date().toISOString() } },
      { new: true, upsert: true, runValidators: false }
    ).lean();

    return ok(res, _mergePayrollConfig(doc));
  } catch (err) {
    console.error('[hr/payroll-config PUT]', err);
    return E.serverError(res);
  }
});

/* GET /api/hr/payroll/mine — current user's own payslips (no HR role needed) */
router.get('/payroll/mine', async (req, res) => { // rbac: self-scoped to caller's own staffId, no HR role needed — see comment above
  try {
    const { schoolId, userId } = req.jwtUser;
    const { period } = req.query;
    const { page, limit, skip } = parsePagination(req.query);

    // v5.356.1: payroll made before this person had a login is under their staff-record id.
    const filter = { schoolId, staffId: { $in: await teacherIdForms(userId, schoolId) } };
    if (period) filter.payPeriod = period;

    const [docs, total] = await Promise.all([
      tenantModel('payroll', tenantContext(req)).find(filter).sort({ payPeriod: -1 }).skip(skip).limit(limit).select('-__v').lean(),
      tenantModel('payroll', tenantContext(req)).countDocuments(filter),
    ]);
    return ok(res, docs, paginate(page, limit, total));
  } catch (err) {
    console.error('[hr/payroll/mine GET]', err);
    return E.serverError(res);
  }
});

/* GET /api/hr/payroll — list records for a period */
router.get('/payroll', rbac('hr', 'read', 'payroll_view'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;

    const { period, staffId } = req.query;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };
    if (period)  filter.payPeriod = period;
    if (staffId) filter.staffId   = staffId;

    const [docs, total] = await Promise.all([
      tenantModel('payroll', tenantContext(req)).find(filter).sort({ payPeriod: -1, staffName: 1 }).skip(skip).limit(limit).select('-__v').lean(),
      tenantModel('payroll', tenantContext(req)).countDocuments(filter),
    ]);
    return ok(res, docs, paginate(page, limit, total));
  } catch (err) {
    console.error('[hr/payroll GET]', err);
    return E.serverError(res);
  }
});

/* POST /api/hr/payroll — create or update a payroll record */
router.post('/payroll', payrollManageAccess('create'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;

    const { data, error } = _validate(PayrollSchema, req.body);
    if (error) return E.validation(res, error);

    // Step 6 "lock" — a confirmed/paid record represents a number
    // someone already signed off on (or actually paid). Editing it
    // silently, with no status change and no re-approval, was a real
    // gap: the record's `status` never moved on edit even though the
    // figures did. Now: only ADMIN_ROLES may edit past that point, and
    // doing so resets status to 'draft' (+ the approval chain, if one
    // is configured) — editing invalidates any prior confirmation, it
    // doesn't quietly coexist with it.
    const existing = await tenantModel('payroll', tenantContext(req))
      .findOne({ schoolId, staffId: data.staffId, payPeriod: data.payPeriod }).lean();
    if (existing && ['confirmed', 'paid'].includes(existing.status) && !(await _canReleasePayroll(req, 'update'))) {
      return E.forbidden(res, 'Only Admin, or a role with "Release Payroll" (HR), can edit a confirmed or paid payroll record');
    }

    // Step 5 — an omitted basicSalary defaults from this staff member's
    // own most recent payroll record (any prior period), so a routine
    // month doesn't require re-entering an unchanged salary. Still
    // required outright if this is genuinely their first-ever record.
    let basicSalary = data.basicSalary;
    if (basicSalary === undefined) {
      const previous = await tenantModel('payroll', tenantContext(req))
        .find({ schoolId, staffId: data.staffId }).sort({ payPeriod: -1 }).limit(1).lean();
      if (!previous.length) {
        return E.badRequest(res, 'basicSalary is required for a staff member\'s first payroll record');
      }
      basicSalary = previous[0].basicSalary;
    }

    const now = new Date().toISOString();

    // Snapshot the school's currency AND country onto the record at
    // creation time — same "stamp it once, never recompute" posture
    // finance.js uses for invoices. Only set on insert, not on later
    // edits, so a mid-year currency/country change never silently
    // reinterprets an already-created payroll record's figures.
    const school = await _model('schools').findOne({ id: schoolId }, { currency: 1, country: 1 }).lean();
    const currency = school?.currency || 'KES';

    const payrollConfig = await tenantModel('payroll_config', tenantContext(req)).findOne({ schoolId }).lean();
    const mergedConfig  = _mergePayrollConfig(payrollConfig);

    // Itemized allowances/deductions (Step 4) — each item's `type` must
    // be a key the school has actually configured, same discipline
    // workflow-config.js uses for assigneeType/assigneeValue: a typo'd
    // or stale type key is rejected, not silently accepted.
    let allowancesTotal = data.allowances;
    if (data.allowanceItems) {
      const validKeys = new Set(mergedConfig.allowanceTypes.map(t => t.key));
      const badItem = data.allowanceItems.find(i => !validKeys.has(i.type));
      if (badItem) return E.badRequest(res, `Unknown allowance type '${badItem.type}' — check Payroll Settings`);
      allowancesTotal = data.allowanceItems.reduce((sum, i) => sum + i.amount, 0);
    }
    let deductionsTotal = data.deductions;
    if (data.deductionItems) {
      const validKeys = new Set(mergedConfig.deductionTypes.map(t => t.key));
      const badItem = data.deductionItems.find(i => !validKeys.has(i.type));
      if (badItem) return E.badRequest(res, `Unknown deduction type '${badItem.type}' — check Payroll Settings`);
      deductionsTotal = data.deductionItems.reduce((sum, i) => sum + i.amount, 0);
    }

    // A record's own applyStatutory always wins when explicitly given;
    // otherwise fall back to the school's configured default.
    const applyStatutory = data.applyStatutory ?? mergedConfig.defaultApplyStatutory;

    // Single source of truth for the calculation — see payroll-engine.js.
    // country is resolved server-side from the school, never client-
    // supplied, so a request can't ask for a different jurisdiction's
    // statutory math than the school it's actually payroll for.
    const { grossPay, statutory, totalDeductions, netPay } = computePayrollForPeriod({
      basicSalary, allowances: allowancesTotal,
      manualDeductions: deductionsTotal,
      applyStatutory, country: school?.country, payPeriod: data.payPeriod,
    });
    const grossSalary = grossPay;
    const netSalary    = netPay;

    const workflowConfig = await getWorkflowConfig(tenantContext(req), schoolId, PAYROLL_WORKFLOW_KEY);
    const initialStepOrder = workflowConfig ? 1 : null;

    // Editing an already-confirmed/paid record (admin-only, gated above)
    // resets it to draft and restarts the approval chain — the edit
    // invalidates whatever was previously signed off.
    const wasLocked = existing && ['confirmed', 'paid'].includes(existing.status);

    // Step 7 — preserve payroll history: an edit past the lock point would
    // otherwise silently lose the pre-edit confirmed/paid figures (Step 6's
    // revert-to-draft changes `status` but the OLD numbers are gone the
    // moment $set below applies). Mirrors report-cards.js's supersede-
    // never-delete discipline, scoped to the one case where data would
    // otherwise be lost — a plain draft edit has no prior "official" state
    // to preserve, so this only fires on the locked-edit path. Snapshot is
    // a shallow copy, not a live reference — `existing` must never be
    // mutated by anything that runs after this point.
    if (wasLocked) {
      await _keepPayrollCopy(req, existing, 'edited_while_locked');
    }

    const doc = await tenantModel('payroll', tenantContext(req)).findOneAndUpdate(
      { schoolId, staffId: data.staffId, payPeriod: data.payPeriod },
      {
        $set: {
          staffName:   data.staffName,
          basicSalary,
          allowances:  allowancesTotal,
          allowanceItems: data.allowanceItems ?? null,
          deductions:  deductionsTotal,
          deductionItems: data.deductionItems ?? null,
          applyStatutory,
          statutoryDeductions: statutory,
          totalDeductions,
          grossSalary,
          netSalary,
          notes:       data.notes,
          updatedBy:   userId,
          updatedAt:   now,
          ...(wasLocked ? { status: 'draft', currentStepOrder: initialStepOrder, ...NOT_PAID } : {}),
        },
        $setOnInsert: {
          id:        `pay_${uuidv4().slice(0, 8)}`,
          schoolId,
          staffId:   data.staffId,
          payPeriod: data.payPeriod,
          currency,
          status:    'draft',
          currentStepOrder: initialStepOrder,
          createdBy: userId,
          createdAt: now,
        },
      },
      { upsert: true, new: true, runValidators: false }
    ).lean();

    await AuditService.log({
      action: 'payroll.record_saved', actor: { userId, role, email: req.jwtUser.email },
      schoolId, target: { type: 'payroll', id: doc.id },
      details: { staffId: doc.staffId, payPeriod: doc.payPeriod, netSalary: doc.netSalary, revertedFromLocked: wasLocked || undefined },
      ...(wasLocked ? { severity: 'warn' } : {}), req,
    });

    return ok(res, doc);
  } catch (err) {
    console.error('[hr/payroll POST]', err);
    return E.serverError(res);
  }
});

/* GET /api/hr/payroll/pay-accounts: names of the school's accounts, for whoever marks
   salaries as paid. They may have no Finance rights at all. */
router.get('/payroll/pay-accounts', payrollManageAccess('update'), async (req, res) => {
  try {
    if (!(await _canReleasePayroll(req, 'update'))) return E.forbidden(res, 'Only Admin, or a role with "Release Payroll" (HR), can mark payroll as paid');
    const { schoolId } = req.jwtUser;
    if (!await isFullFinance(schoolId)) return ok(res, []);
    return ok(res, await tenantModel('finance_accounts', tenantContext(req)).find({ schoolId, active: { $ne: false } }).select('id name type -_id').sort({ name: 1 }).lean());
  } catch (err) {
    console.error('[hr/payroll/pay-accounts]', err);
    return E.serverError(res);
  }
});

/* PATCH /api/hr/payroll/:id/status — advance payroll lifecycle */
router.patch('/payroll/:id/status', payrollManageAccess('update'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;

    const { status } = req.body;
    const VALID_STATUSES = ['draft', 'confirmed', 'paid'];
    if (!VALID_STATUSES.includes(status)) {
      return E.badRequest(res, `status must be one of: ${VALID_STATUSES.join(', ')}`);
    }

    /* Only admins can mark as "paid" — a separate, deliberately simpler
       gate from the approval chain below (Step 6): "who actually
       releases money" is not another configurable chain step. */
    if (status === 'paid' && !(await _canReleasePayroll(req, 'update'))) {
      return E.forbidden(res, 'Only Admin, or a role with "Release Payroll" (HR), can mark payroll as paid');
    }

    const Payroll  = tenantModel('payroll', tenantContext(req));
    const existing = await Payroll.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Payroll record not found');
    if (status === 'paid' && existing.status === 'paid') return E.badRequest(res, 'This salary is already marked as paid');
    const unpaying = existing.status === 'paid';
    if (unpaying && !(await _canReleasePayroll(req, 'update'))) {
      return E.forbidden(res, 'Only Admin, or a role with "Release Payroll" (HR), can change a salary that was paid');
    }

    let payment = {};
    if (status === 'paid') {
      const { paidAt, method, accountId, reference } = req.body;
      if (paidAt && !(typeof paidAt === 'string' && isPaidAt(paidAt))) return E.badRequest(res, 'Enter the day it was paid, not in the future');
      if (method && !METHODS.includes(method)) return E.badRequest(res, 'Choose how it was paid');
      if (accountId && !(typeof accountId === 'string' && await usableAccount(tenantContext(req), accountId))) return E.badRequest(res, 'Choose one of the accounts in use');
      payment = { paidAt: storedPaidAt(paidAt), paidMethod: method || null, paidAccountId: accountId || null, paidReference: typeof reference === 'string' ? reference.trim().slice(0, 100) || null : null, paidBy: userId };
    } else if (unpaying) payment = NOT_PAID;

    // Step 6 — if a payroll approval chain is configured, draft→confirmed
    // requires it to be fully walked first (mirrors leave's /resolve
    // guard exactly: currentStepOrder must have advanced past the last
    // configured step via PATCH /payroll/:id/advance). Schools with no
    // chain configured keep today's direct-confirm behavior, unchanged.
    // v5.330.0: going straight from draft to paid does not skip the chain either.
    if (status !== 'draft' && !['confirmed', 'paid'].includes(existing.status)) {
      const workflowConfig = await getWorkflowConfig(tenantContext(req), schoolId, PAYROLL_WORKFLOW_KEY);
      if (workflowConfig && (existing.currentStepOrder ?? 0) <= workflowConfig.steps.length) {
        return E.badRequest(res, 'The configured approval chain has not been fully cleared yet');
      }
    }

    // Snapshot the school's current name onto the record the moment it
    // becomes official (confirmed) — mirrors report-cards.js's exact
    // publish-time schoolName capture (see payslip-engine.js's header
    // comment). Fetched once here and reused below for the notification
    // email, rather than re-fetched live at payslip-render time — a
    // school rename after confirmation must never silently rewrite an
    // already-official payslip.
    let school = null;
    if (status === 'confirmed' || status === 'paid') {
      school = await _model('schools').findOne({ id: schoolId }, { name: 1, systemEmail: 1 }).lean();
    }

    if (unpaying) await _keepPayrollCopy(req, existing, 'marked_not_paid');
    const doc = await Payroll.findOneAndUpdate(
      // Only over the status and pay that were read: two people cannot both pay it, nor pay changed figures.
      { id: req.params.id, schoolId, ...(existing.status ? { status: existing.status } : {}), ...(existing.netSalary != null ? { netSalary: existing.netSalary } : {}) },
      {
        $set: {
          status, ...payment, updatedBy: userId, updatedAt: new Date().toISOString(),
          ...(status === 'confirmed' ? { schoolName: school?.name || '' } : {}),
          // Reverting to draft restarts the chain from step 1, same as a
          // locked-record edit does in POST /payroll.
          ...(status === 'draft' ? { currentStepOrder: existing.currentStepOrder != null ? 1 : null } : {}),
        },
      },
      { new: true }
    ).lean();

    if (!doc) return E.conflict(res, 'Someone else changed this payroll record at the same moment. Nothing was changed. Check it, then try again');

    // 'paid' is the highest-stakes transition (money has actually moved,
    // per the admin's own attestation) — same 'critical' treatment
    // report_card.publish gets; everything else stays at the catalogue's
    // 'warn' default.
    await AuditService.log({
      action: 'payroll.status_changed', actor: { userId, role, email: req.jwtUser.email },
      schoolId, target: { type: 'payroll', id: doc.id },
      details: { staffId: doc.staffId, payPeriod: doc.payPeriod, status, ...(status === 'paid' ? { paidAt: doc.paidAt, method: doc.paidMethod } : unpaying ? { wasPaid: true } : {}) },
      ...(status === 'paid' || unpaying ? { severity: 'critical' } : {}), req,
    });

    // Notify the staff member their payroll moved — only for the two
    // states an employee actually cares about ("it's confirmed" / "you've
    // been paid"). Reverting to 'draft' isn't a notify-worthy event and
    // could read as alarming without context, so it's deliberately excluded.
    if (status === 'confirmed' || status === 'paid') {
      try {
        const staffUser = await tenantModel('users', tenantContext(req))
          .findOne({ id: doc.staffId, schoolId }).select('name email').lean();
        if (staffUser?.email) {
          const subject = `Payroll ${status === 'paid' ? 'payment processed' : 'confirmed'} — ${doc.payPeriod}`;
          const body    = `Your payroll record for ${doc.payPeriod} has been marked as ${status}. Net pay: ${doc.currency || 'KES'} ${Number(doc.netSalary || 0).toLocaleString()}.`;
          await dispatchNotification({
            ctx: tenantContext(req), schoolId, eventKey: 'payroll_status_changed', actorUserId: userId,
            recipients: [{ userId: doc.staffId, name: staffUser.name, email: staffUser.email }],
            inAppSubject: subject, inAppBody: body,
            emailDigestSubject: subject, emailDigestBody: body,
            sendEmail: (recipient) => email.sendPayrollStatusEmail({
              recipientName: recipient.name, recipientEmail: recipient.email,
              payPeriod: doc.payPeriod, status, netSalary: doc.netSalary, currency: doc.currency,
              schoolName: school?.name || '', schoolEmail: school?.systemEmail || '', schoolId,
            }),
          });
        }
      } catch (err) {
        // Notification failure must never block the status change itself.
        console.error('[hr/payroll PATCH status] notify failed:', err.message);
      }
    }

    return ok(res, doc);
  } catch (err) {
    console.error('[hr/payroll PATCH status]', err);
    return E.serverError(res);
  }
});

/* PATCH /api/hr/payroll/:id/advance — approve/reject a school-configured
   approval-chain step (draft → confirmed only; schools with no
   workflow_configs doc never reach a state where this applies —
   currentStepOrder stays null and PATCH /status alone handles them,
   unchanged — exactly mirroring leave's /advance). */
router.patch('/payroll/:id/advance', authMiddleware, async (req, res) => { // rbac: workflow-step approver check below — see comment above
  try {
    const { schoolId, userId, role, email } = req.jwtUser;
    const { status: action, notes } = req.body;
    if (!['approved', 'rejected'].includes(action)) {
      return E.badRequest(res, 'status must be "approved" or "rejected"');
    }
    if (action === 'rejected' && !notes?.trim()) {
      return E.badRequest(res, 'A reason is required to send a payroll record back for revision');
    }

    const ctx     = tenantContext(req);
    const Payroll = tenantModel('payroll', ctx);
    const existing = await Payroll.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Payroll record not found');
    if (existing.status !== 'draft') return E.badRequest(res, 'This record is not awaiting chain approval');

    const config = await getWorkflowConfig(ctx, schoolId, PAYROLL_WORKFLOW_KEY);
    if (!config) return E.badRequest(res, 'No approval chain is configured for this school');

    const stepOrder = existing.currentStepOrder;
    if (!stepOrder || stepOrder > config.steps.length) {
      return E.badRequest(res, 'This record is not at a configurable chain step');
    }
    const step = config.steps.find(s => s.order === stepOrder);
    if (!step) return E.serverError(res);

    const eligible = await _payrollApprovers(ctx, schoolId, step, existing);
    if (!eligible.some(u => u.id === userId)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: [existing.staffId, existing.createdBy].includes(userId) ? 'This is your own salary, or a record you entered, so someone else has to approve it' : 'You are not an approver at this step' } });
    }

    const resolvedRoleLabel = await resolveAssigneeLabel(ctx, schoolId, step.assigneeType, step.assigneeValue);
    const actor = { userId, role, email };

    if (action === 'rejected') {
      // No separate terminal "rejected" state for payroll (unlike leave)
      // — sent back to draft for revision, chain restarted from step 1.
      const doc = await Payroll.findOneAndUpdate(
        { id: req.params.id, schoolId },
        { $set: { currentStepOrder: 1, updatedBy: userId, updatedAt: new Date().toISOString() } },
        { new: true }
      ).lean();
      await AuditService.log({
        action: 'payroll.status_changed', actor, schoolId,
        target: { type: 'payroll', id: doc.id },
        details: { staffId: doc.staffId, payPeriod: doc.payPeriod, sentBackAtStep: stepOrder, comment: notes, resolvedRoleLabel },
        req,
      });
      await _notifyHrPayroll(req, `${_payrollSummary(doc)} Sent back for revision at step ${stepOrder}: ${notes}`);
      return ok(res, doc);
    }

    const nextStepOrder = stepOrder + 1;
    const doc = await Payroll.findOneAndUpdate(
      { id: req.params.id, schoolId },
      { $set: { currentStepOrder: nextStepOrder, updatedBy: userId, updatedAt: new Date().toISOString() } },
      { new: true }
    ).lean();

    await AuditService.log({
      action: 'payroll.status_changed', actor, schoolId,
      target: { type: 'payroll', id: doc.id },
      details: { staffId: doc.staffId, payPeriod: doc.payPeriod, approvedAtStep: stepOrder, resolvedRoleLabel },
      req,
    });

    if (nextStepOrder <= config.steps.length) {
      const nextStep = config.steps.find(s => s.order === nextStepOrder);
      if (nextStep) await _notifyPayrollStep(req, nextStep, _payrollSummary(doc), doc);
    } else {
      await _notifyHrPayroll(req, `${_payrollSummary(doc)} Cleared the full approval chain — ready to confirm.`);
    }

    return ok(res, doc);
  } catch (err) {
    console.error('[hr/payroll PATCH advance]', err);
    return E.serverError(res);
  }
});

/* POST /api/hr/payroll/copy — copy records from one period to another */
router.post('/payroll/copy', payrollManageAccess('create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const { sourcePeriod, targetPeriod } = req.body;
    if (!sourcePeriod || !targetPeriod)  return E.badRequest(res, 'sourcePeriod and targetPeriod are required');
    if (sourcePeriod === targetPeriod)    return E.badRequest(res, 'sourcePeriod and targetPeriod must differ');
    if (!/^\d{4}-\d{2}$/.test(sourcePeriod) || !/^\d{4}-\d{2}$/.test(targetPeriod)) {
      return E.badRequest(res, 'Periods must be in YYYY-MM format');
    }

    const Payroll = tenantModel('payroll', tenantContext(req));
    const source  = await Payroll.find({ schoolId, payPeriod: sourcePeriod }).lean();
    if (!source.length) {
      return ok(res, { copied: 0, message: `No payroll records found for ${sourcePeriod}` });
    }

    const school = await _model('schools').findOne({ id: schoolId }, { country: 1 }).lean();
    const now = new Date().toISOString();
    let copied = 0;

    await Promise.all(source.map(async p => {
      const exists = await Payroll.findOne({ schoolId, staffId: p.staffId, payPeriod: targetPeriod }).lean();
      if (exists) return;

      // Recomputed via the engine for the target period, not copied
      // verbatim — same inputs (basic/allowances/deductions/country)
      // produce the same statutory result today, but recomputing (rather
      // than carrying the source record's stored breakdown forward)
      // means a future statutory-rate change takes effect automatically
      // for any period computed after it, without this route needing to
      // know that happened.
      const applyStatutory = p.applyStatutory !== false;
      const { grossPay, statutory, totalDeductions, netPay } = computePayrollForPeriod({
        basicSalary: p.basicSalary || 0, allowances: p.allowances || 0,
        manualDeductions: p.deductions || 0,
        applyStatutory, country: school?.country, payPeriod: targetPeriod,
      });

      await Payroll.create({
        id:          `pay_${uuidv4().slice(0, 8)}`,
        schoolId,
        staffId:     p.staffId,
        staffName:   p.staffName ?? '',
        payPeriod:   targetPeriod,
        basicSalary: p.basicSalary || 0,
        allowances:  p.allowances  || 0,
        deductions:  p.deductions  || 0,
        applyStatutory,
        statutoryDeductions: statutory,
        totalDeductions,
        grossSalary: grossPay,
        netSalary:   netPay,
        currency:    p.currency || 'KES',
        notes:       p.notes ?? '',
        status:      'draft',
        createdBy:   userId,
        createdAt:   now,
        updatedAt:   now,
      });
      copied++;
    }));

    await AuditService.log({
      action: 'payroll.copied', actor: { userId, role: req.jwtUser.role, email: req.jwtUser.email },
      schoolId, target: { type: 'payroll', id: null },
      details: { sourcePeriod, targetPeriod, copied }, req,
    });

    return ok(res, { copied, message: `${copied} record${copied !== 1 ? 's' : ''} copied to ${targetPeriod}` });
  } catch (err) {
    console.error('[hr/payroll/copy POST]', err);
    return E.serverError(res);
  }
});

/* DELETE /api/hr/payroll/:id — remove a payroll record by its ID */
router.delete('/payroll/:id', payrollManageAccess('delete'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;

    const doc = await tenantModel('payroll', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!doc) return E.notFound(res, 'Payroll record not found');

    /* Only admins can delete confirmed/paid records */
    const isLocked = ['confirmed', 'paid'].includes(doc.status);
    if (isLocked && !(await _canReleasePayroll(req, 'delete'))) {
      return E.forbidden(res, 'Only Admin, or a role with "Release Payroll" (HR), can delete confirmed or paid payroll records');
    }

    // Money left the school: take the payment back first, so it is never lost without a trace (v5.330.0).
    if (doc.status === 'paid') return E.badRequest(res, 'This salary was paid, so it cannot be deleted. Mark it as not paid first');
    if (isLocked) await _keepPayrollCopy(req, doc, 'deleted_while_confirmed');

    const gone = await tenantModel('payroll', tenantContext(req)).findOneAndDelete({ id: req.params.id, schoolId, ...(doc.status ? { status: doc.status } : {}) }).lean();
    if (!gone) return E.conflict(res, 'Someone else changed this payroll record at the same moment. Nothing was deleted');

    // Deleting a confirmed/paid record removes a financial record an admin
    // already attested was real money — same 'critical' bar as marking one
    // 'paid' in the first place. A still-draft record is routine cleanup.
    await AuditService.log({
      action: 'payroll.deleted', actor: { userId, role, email: req.jwtUser.email },
      schoolId, target: { type: 'payroll', id: doc.id },
      details: { staffId: doc.staffId, payPeriod: doc.payPeriod, status: doc.status, netSalary: doc.netSalary },
      ...(isLocked ? { severity: 'critical' } : {}), req,
    });

    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) {
    console.error('[hr/payroll DELETE]', err);
    return E.serverError(res);
  }
});

/* GET /api/hr/payroll/:id/pdf — download a payslip PDF (Payroll Phase 1,
   Step 7). Self-service for the staff member's own record (no HR role
   needed, mirrors GET /payroll/mine's access model); HR_ROLES may
   download any record. payslip-engine.js applies the DRAFT watermark
   automatically whenever status isn't confirmed/paid — no branch needed
   here for that. */
router.get('/payroll/:id/pdf', async (req, res) => { // rbac: self-scoped to own staffId, or HR_ROLES for any record — see comment above
  try {
    const { schoolId, userId, role } = req.jwtUser;

    const doc = await tenantModel('payroll', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!doc) return E.notFound(res, 'Payroll record not found');

    // v5.279.0: anyone with View Payroll ticked may open others' payslips too, as they can list them.
    const own = doc.staffId === userId || (await teacherIdForms(userId, schoolId)).includes(doc.staffId);
    if (!own && !HR_ROLES.has(role) && !(await hasExplicitSubGrant(req, 'hr', 'payroll_view', 'read'))) {
      return E.forbidden(res, 'You are not authorised to download this payslip');
    }

    let PDFDocument;
    try { PDFDocument = require('pdfkit'); }
    catch { return res.status(501).json({ error: 'pdfkit not installed. Run: npm install pdfkit' }); }

    const pdfDoc  = new PDFDocument({ margin: 40, size: 'A4' });
    const buffers = [];
    pdfDoc.on('data', chunk => buffers.push(chunk));
    pdfDoc.on('end', () => {
      const pdf = Buffer.concat(buffers);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="payslip-${doc.staffId}-${doc.payPeriod}.pdf"`);
      res.setHeader('Content-Length', pdf.length);
      res.send(pdf);
    });

    _buildPayslipPDF(pdfDoc, doc);
    pdfDoc.end();
  } catch (err) {
    console.error('[hr/payroll/:id/pdf GET]', err);
    return E.serverError(res);
  }
});

/* GET /api/hr/payroll-history — list preserved pre-edit snapshots
   (Step 7). Written only when an admin edits a locked confirmed/paid
   record (see POST /payroll's wasLocked branch) — this is an audit
   trail of overwritten "official" figures, not a general history feed. */
router.get('/payroll-history', rbac('hr', 'read', 'payroll_view'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { staffId, payrollId } = req.query;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };
    if (staffId)   filter.staffId   = staffId;
    if (payrollId) filter.payrollId = payrollId;

    const [docs, total] = await Promise.all([
      tenantModel('payroll_history', tenantContext(req)).find(filter).sort({ supersededAt: -1 }).skip(skip).limit(limit).select('-__v -snapshot').lean(),
      tenantModel('payroll_history', tenantContext(req)).countDocuments(filter),
    ]);
    return ok(res, docs, paginate(page, limit, total));
  } catch (err) {
    console.error('[hr/payroll-history GET]', err);
    return E.serverError(res);
  }
});

/* GET /api/hr/payroll-history/:id/pdf — regenerate a payslip from a
   PRESERVED snapshot, never the current (possibly since-re-edited)
   payroll record — this is the concrete mechanism behind "do not rely
   on current employee data when regenerating historical payslips."
   Rendered with a distinct HISTORICAL watermark (not DRAFT) since the
   snapshot WAS official at the moment it was superseded. */
router.get('/payroll-history/:id/pdf', rbac('hr', 'read', 'payroll_view'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;

    const histDoc = await tenantModel('payroll_history', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!histDoc) return E.notFound(res, 'Payroll history record not found');

    let PDFDocument;
    try { PDFDocument = require('pdfkit'); }
    catch { return res.status(501).json({ error: 'pdfkit not installed. Run: npm install pdfkit' }); }

    const pdfDoc  = new PDFDocument({ margin: 40, size: 'A4' });
    const buffers = [];
    pdfDoc.on('data', chunk => buffers.push(chunk));
    pdfDoc.on('end', () => {
      const pdf = Buffer.concat(buffers);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="payslip-history-${histDoc.staffId}-${histDoc.payPeriod}.pdf"`);
      res.setHeader('Content-Length', pdf.length);
      res.send(pdf);
    });

    _buildPayslipPDF(pdfDoc, { ...histDoc.snapshot, historical: true });
    pdfDoc.end();
  } catch (err) {
    console.error('[hr/payroll-history/:id/pdf GET]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   STAFF DOCUMENTS
   ══════════════════════════════════════════════════════════════ */

/* GET /api/hr/documents */
router.get('/documents', async (req, res) => { // rbac: self-scoped to own staffId, or HR_ROLES for any record — see filter logic below
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const { staffId } = req.query;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };
    // v5.279.0: Edit on "Manage Staff Documents" = every staff member's documents,
    // the same ones that role can already change. Edit, not View: a school may
    // have ticked View meaning "their own", and staff files are sensitive.
    if (HR_ROLES.has(role) || await hasExplicitSubGrant(req, 'hr', 'documents', 'update')) {
      if (staffId) filter.staffId = staffId;
    } else {
      /* Non-HR staff can only see their own documents */
      filter.staffId = userId;
    }

    const [docs, total] = await Promise.all([
      tenantModel('staff_documents', tenantContext(req)).find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).select('-__v').lean(),
      tenantModel('staff_documents', tenantContext(req)).countDocuments(filter),
    ]);
    return ok(res, docs, paginate(page, limit, total));
  } catch (err) {
    console.error('[hr/documents GET]', err);
    return E.serverError(res);
  }
});

/* POST /api/hr/documents */
router.post('/documents', rbac('hr', 'create', 'documents'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const { data, error } = _validate(DocSchema, req.body);
    if (error) return E.validation(res, error);

    const doc = await tenantModel('staff_documents', tenantContext(req)).create({
      id:         `doc_${uuidv4().slice(0, 8)}`,
      schoolId,
      staffId:    data.staffId,
      staffName:  data.staffName,
      name:       data.name,
      type:       data.type,
      issuedDate: data.issuedDate ?? null,
      expiryDate: data.expiryDate ?? null,
      notes:      data.notes,
      fileUrl:    data.fileUrl,
      status:     data.status,
      createdBy:  userId,
      createdAt:  new Date().toISOString(),
    });
    return created(res, doc.toObject ? doc.toObject() : doc);
  } catch (err) {
    console.error('[hr/documents POST]', err);
    return E.serverError(res);
  }
});

/* PUT /api/hr/documents/:id */
router.put('/documents/:id', rbac('hr', 'update', 'documents'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const doc = await tenantModel('staff_documents', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { $set: { ...req.body, updatedBy: userId, updatedAt: new Date().toISOString() } },
      { new: true }
    ).lean();
    if (!doc) return E.notFound(res, 'Document not found');
    return ok(res, doc);
  } catch (err) {
    console.error('[hr/documents PUT]', err);
    return E.serverError(res);
  }
});

/* DELETE /api/hr/documents/:id */
router.delete('/documents/:id', rbac('hr', 'delete', 'documents'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;

    const doc = await tenantModel('staff_documents', tenantContext(req)).findOneAndDelete({ id: req.params.id, schoolId }).lean();
    if (!doc) return E.notFound(res, 'Document not found');
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) {
    console.error('[hr/documents DELETE]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   SUMMARY — headcount + current-month payroll totals
   Uses aggregation instead of full JS-side filtering.
   ══════════════════════════════════════════════════════════════ */
router.get('/summary', hrFloorOnly, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;

    const now = new Date().toISOString().slice(0, 7); // YYYY-MM

    const [teacherStats, pendingLeaves, payrollAgg] = await Promise.all([
      tenantModel('teachers', tenantContext(req)).aggregate([
        { $match: { schoolId } },
        { $group: {
            _id:      null,
            total:    { $sum: 1 },
            active:   { $sum: { $cond: [{ $eq: ['$status', 'active'] },   1, 0] } },
            onLeave:  { $sum: { $cond: [{ $eq: ['$status', 'on_leave'] }, 1, 0] } },
        }},
      ]),
      tenantModel('leave_requests', tenantContext(req)).countDocuments({ schoolId, status: 'pending' }),
      tenantModel('payroll', tenantContext(req)).aggregate([
        { $match: { schoolId, payPeriod: now } },
        { $group: {
            _id:            null,
            totalNetPayroll: { $sum: '$netSalary' },
            count:           { $sum: 1 },
        }},
      ]),
    ]);

    const ts = teacherStats[0] ?? { total: 0, active: 0, onLeave: 0 };
    const pa = payrollAgg[0]   ?? { totalNetPayroll: 0, count: 0 };
    // The pay total goes only to those who may view payroll (v5.345.0).
    const seesPay = HR_ROLES.has(req.jwtUser?.role) || await hasExplicitSubGrant(req, 'hr', 'payroll_view', 'read');

    return ok(res, {
      totalStaff:      ts.total,
      activeStaff:     ts.active,
      onLeave:         ts.onLeave,
      pendingLeaves,
      ...(seesPay ? { totalNetPayroll: pa.totalNetPayroll, payrollCount: pa.count } : {}),
    });
  } catch (err) {
    console.error('[hr/summary GET]', err);
    return E.serverError(res);
  }
});

module.exports = router;
