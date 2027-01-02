'use strict';
/* ============================================================
   Msingi — families and the staff Finance module (v5.329.0)

   The Parent (and sometimes Student) role is saved with "view finance"
   ticked, meaning their own fees. Those come from the parent and student
   portals, which check the child. The staff Finance routes list the WHOLE
   school, so a family role never carries a finance right there, on its own
   or combined with a staff role on the same account.

   Used by the server check (middleware/rbac.js) and by the permissions sent
   to the browser (routes/auth.js), so the two cannot disagree.
   ============================================================ */
/* Staff Performance & Development (v5.357.0) is about colleagues: never for a family account either. */
const STAFF_ONLY = ['finance', 'staff_performance'];
const FAMILY_ROLES = new Set(['parent', 'guardian', 'student']);

const _strip = perms => Object.fromEntries(
  Object.entries(perms).filter(([k]) => !STAFF_ONLY.includes(k.split('__')[0])));

/** One role's permissions, without finance when it is a family role. */
const roleFinance = (role, perms) => (perms && FAMILY_ROLES.has(role) ? _strip(perms) : perms);

/** An account that is only a family account stays out, whatever is ticked for that person. */
const accountFinance = (roles, perms) =>
  (perms && roles.length && roles.every(r => FAMILY_ROLES.has(r)) ? _strip(perms) : perms);

module.exports = { FAMILY_ROLES, roleFinance, accountFinance };
