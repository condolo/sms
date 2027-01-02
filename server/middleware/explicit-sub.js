'use strict';

/* ═══════════════════════════════════════════════════════════════
   EXPLICIT FINANCE SUB-PERMISSIONS

   Some finance actions are granted on their own, not through the general
   finance create/update rights:
     finance__term_billing   run term billing (preview = read, generate = create)
     finance__early_payment  confirm early payment (create) and change its
                             deadline or percentage (update)
     finance__activities     manage activities and enrolments (create/update)

   A general finance grant does NOT cover these. The check is
   hasExplicitSubGrant, which has no module-level fallback. The grant ceiling
   in settings.js treats the same keys as explicit (EXPLICIT_SUB_KEYS), so a
   user can't pass on a right they don't hold explicitly.

   Existing roles keep what they had: withFinanceSubGrants() derives the new
   keys from each role's current finance actions. It is used by the one-time
   backfill (utils/finance-permission-backfill.js) and by the default role
   seeds for new schools (onboard.js, platform.js), so neither leaves a school's
   bursar locked out.
   ═══════════════════════════════════════════════════════════════ */

const { hasExplicitSubGrant } = require('./rbac');

/* The finance actions each explicit key is derived from. Only actions the role
   already holds at module level are copied across. */
const FINANCE_SUB_GRANTS = {
  finance__term_billing:  ['read', 'create'],
  finance__early_payment: ['update', 'create'],
  finance__activities:    ['create', 'update'],
};

const EXPLICIT_SUB_KEYS = new Set(Object.keys(FINANCE_SUB_GRANTS));

/**
 * Middleware: refuse unless the caller's role (or their user override) holds
 * the action on this sub-permission explicitly. Fails closed.
 */
function explicitSub(mod, sub, action) {
  return async (req, res, next) => {
    try {
      if (await hasExplicitSubGrant(req, mod, sub, action)) return next();
      return res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: `Your role does not have '${action}' permission on '${mod}' (${sub}). Ask an administrator to grant it under Roles & Permissions.`,
        },
      });
    } catch (err) {
      console.error('[RBAC] explicitSub check failed:', err.message);
      return res.status(500).json({ success: false, error: { code: 'RBAC_ERROR', message: 'Failed to evaluate permissions' } });
    }
  };
}

/** As explicitSub, but a school admin always may (rows in ROLE_FLOOR_SUB_KEYS). */
function adminOrSub(mod, sub, action) {
  const ticked = explicitSub(mod, sub, action);
  return (req, res, next) => {
    const { role, roles = [] } = req.jwtUser || {};
    return [role, ...roles].some(r => r === 'admin' || r === 'superadmin') ? next() : ticked(req, res, next);
  };
}

/**
 * Returns a copy of a role's (or user's) permission map with the explicit
 * finance keys added where the map already holds the matching finance
 * actions. Never overwrites a key that is already set.
 */
function withFinanceSubGrants(permissions) {
  const finance = permissions?.finance;
  if (!Array.isArray(finance) || !finance.length) return permissions;
  const out = { ...permissions };
  for (const [key, wanted] of Object.entries(FINANCE_SUB_GRANTS)) {
    if (Array.isArray(out[key])) continue;
    const actions = wanted.filter(a => finance.includes(a));
    if (actions.length) out[key] = actions;
  }
  return out;
}

/* Rows added in v5.279.0 for capabilities that used to be decided by role
   name only. Each route keeps the roles that had the capability (a floor)
   and ALSO accepts an explicit tick on its row (hasExplicitSubGrant, no
   module-level fallback). ROLE_FLOOR_SUB_KEYS lists those rows so the grant
   ceiling in settings.js treats them as explicit (a general HR grant can't
   hand on "Release Payroll"), while an admin, who holds them all by role,
   can still grant them. */
const ROLE_FLOOR_SUB_KEYS = new Set([
  'hr__staff_overview', 'hr__payroll_release',
  'report_cards__principal_remark', 'report_cards__unlock_comments',
  'behaviour__export', 'lessons__plans_all', 'analytics__group',
  // v5.279.3: report card settings now checked on their own rows.
  'report_cards__workflow', 'report_cards__publication_policy',
  // v5.281.0: no role floor at all (routes/message-oversight.js). Listed so a
  // general Messages grant can't hand it on, while an admin can tick it.
  'messages__oversight',
  // v5.307.0: moves a whole stream's records at once (routes/streams.js).
  'classes__move_stream',
  // v5.329.0: undoing or refunding a fee payment (routes/finance-corrections.js).
  'finance__reverse_payment',
  // v5.329.0: Income and Accounts (routes/finance-income.js).
  'finance__income', 'finance__accounts',
  // v5.330.0: Expenses (routes/finance-expenses.js).
  'finance__expenses', 'finance__pay_expenses',
  // v5.331.0: Budgets and Reports (routes/finance-budgets.js, finance-reports.js).
  'finance__budgets', 'finance__reports',
  // v5.357.0: Staff Performance & Development (routes/staff-performance.js).
  'staff_performance__structure',
  // v5.358.0: Expectations and growth (routes/staff-growth.js).
  'staff_performance__frameworks', 'staff_performance__people', 'staff_performance__recognition',
]);

module.exports = { explicitSub, adminOrSub, withFinanceSubGrants, EXPLICIT_SUB_KEYS, FINANCE_SUB_GRANTS, ROLE_FLOOR_SUB_KEYS };
