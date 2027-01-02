'use strict';
/* A staff member's own leave and latest payslip, for their dashboard (v5.356.1).

   Leave and payroll rows are keyed by the LOGIN id. Payroll made before the
   person had a login is keyed by their staff-record id. teacherIdForms() gives
   every id that is provably this person's, and never one linked to another login. */
const { tenantModel } = require('./tenant-model');
const { teacherIdForms } = require('./teacher-id-forms');
const { isModuleEnabled } = require('../middleware/module-gate');

const EMPTY = Object.freeze({ recentLeave: [], pendingLeaveCount: 0, latestPayroll: null });

async function loadMyHr(ctx, schoolId, userId) {
  // HR switched off: /api/hr refuses these figures, so the dashboard does not show them either.
  if (!(await isModuleEnabled(schoolId, 'hr'))) return { ...EMPTY, enabled: false };
  const mine = { schoolId, staffId: { $in: await teacherIdForms(userId, schoolId) } };
  const Leave = tenantModel('leave_requests', ctx);
  const failed = (what, fallback) => (err) => { console.error(`[my-hr] ${what} failed:`, err.message); return fallback; };
  const [recentLeave, pendingLeaveCount, latestPayroll] = await Promise.all([
    Leave.find(mine).sort({ createdAt: -1 }).limit(3)
      .select('id type startDate endDate days status createdAt').lean().catch(failed('leave', [])),
    Leave.countDocuments({ ...mine, status: 'pending' }).catch(failed('pending leave', 0)),
    tenantModel('payroll', ctx).findOne(mine).sort({ payPeriod: -1 })
      .select('payPeriod netSalary basicSalary status').lean().catch(failed('payslip', null)),
  ]);
  return { recentLeave, pendingLeaveCount, latestPayroll: latestPayroll ?? null, enabled: true };
}

module.exports = { loadMyHr };
