/* ============================================================
   Recruitment access — the client-side mirror of the server's
   strict recruitment permission rule (server/routes/hr-recruitment.js
   recruitmentAccess()).

   Unlike the generic store.can(feature, action, subKey) helper, this
   does NOT fall back to the coarse `hr` grant:
   • the built-in HR floor (superadmin / admin / hr, in any of the
     account's roles) may always view and manage;
   • anyone else needs an EXPLICIT `hr__recruitment_view` (read) or
     `hr__recruitment_manage` (create/update) sub-key grant.
   A role holding only the blanket HR grant (e.g. a leave viewer or
   approver) therefore sees no Recruitment tab, matching the 403 the
   server returns.
   ============================================================ */

const HR_FLOOR_ROLES = new Set(['superadmin', 'admin', 'hr']);

/**
 * @param {object|null} user  session user: { role, roles, permissions }
 * @param {'read'|'create'|'update'} action
 * @param {'recruitment_view'|'recruitment_manage'} subKey
 */
export function hasRecruitmentAccess(user, action, subKey) {
  if (!user) return false;
  const roles = [user.role, ...(Array.isArray(user.roles) ? user.roles : [])].filter(Boolean);
  if (roles.some(r => HR_FLOOR_ROLES.has(r))) return true;

  const permissions = user.permissions;
  if (!permissions || typeof permissions !== 'object') return false;
  const sub = permissions[`hr__${subKey}`];
  if (Array.isArray(sub)) return sub.includes(action);
  return false;
}

export function canViewRecruitment(user) {
  return hasRecruitmentAccess(user, 'read', 'recruitment_view');
}

export function canManageRecruitment(user) {
  return hasRecruitmentAccess(user, 'update', 'recruitment_manage');
}
