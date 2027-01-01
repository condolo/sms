import { create } from 'zustand';

const SESSION_KEY = 'msingi_session';

/**
 * What we persist to localStorage:
 *   (token is NEVER persisted — it lives in an HttpOnly cookie, inaccessible to JS)
 *   user (slim)  — id, name, role, schoolId, studentId, guardianOf, permissions
 *                  NO email (PII) — stays in memory only
 *   school (slim)— id, name, slug, plan, logoUrl, faviconUrl, moduleConfig, primaryColor
 *                  NO tagline, address, mpesa keys, etc.
 *   moduleRegistry — the server's MODULE_REGISTRY (key/label/section/icon/
 *                  navRoute/subs for every module), no PII, no per-school
 *                  data. Persisted so Sidebar can render the nav from it
 *                  after a page refresh with no extra request — same
 *                  reasoning as permissions below. See client/src/config/
 *                  moduleNav.js's deriveNavModules().
 *
 * permissions IS persisted (not PII — just module access flags) so the
 * sidebar stays correctly filtered after a page refresh without a re-fetch.
 * XSS can still steal the token, but cannot read email from storage.
 */
function _slimUser(user) {
  if (!user) return null;
  return {
    id:          user.id,
    name:        user.name,
    role:        user.role,
    roles:       user.roles,
    primaryRole: user.primaryRole,
    schoolId:    user.schoolId,
    studentId:   user.studentId   ?? undefined,
    guardianOf:  user.guardianOf  ?? undefined,
    studentIds:  user.studentIds  ?? undefined,
    photoUrl:    user.photoUrl    ?? undefined,
    permissions: user.permissions ?? undefined,
    duties:      user.duties      ?? undefined,
    // Staff responsibility tags (e.g. 'hod', 'acting_deputy') from the
    // linked teachers record — not PII, same broad-access role checks
    // this drives server-side (see server/routes/auth.js's
    // _attachExtraRoleFields). Without persisting these, a page refresh
    // silently dropped them even after the server started sending them.
    extraRoles:   user.extraRoles   ?? undefined,
    departmentId: user.departmentId ?? undefined,
  };
}

function _slimSchool(school) {
  if (!school) return null;
  return {
    id:           school.id,
    name:         school.name,
    shortName:    school.shortName,
    slug:         school.slug,
    plan:         school.plan,
    // Subscription state must survive a refresh, otherwise the expiry banner
    // disappears on reload and a lapsed school looks active again.
    planExpiresAt: school.planExpiresAt ?? null,
    planExpired:   school.planExpired   ?? undefined,
    logoUrl:      school.logoUrl     ?? undefined,
    faviconUrl:   school.faviconUrl  ?? undefined,
    primaryColor: school.primaryColor ?? undefined,
    accentColor:  school.accentColor  ?? undefined,
    moduleConfig: school.moduleConfig ?? undefined,
    modulePermissions: school.modulePermissions ?? undefined,
    isActive:     school.isActive,
    // Persisted so academic year labels survive a page refresh.
    // Updated via patchSchool() after a year transition in Settings.
    academicYear:          school.academicYear          ?? undefined,
    // Persisted so timetable can read emergency mode on page refresh.
    emergencyOnlineMode:   school.emergencyOnlineMode   ?? undefined,
  };
}

function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveSession(session) {
  if (!session) {
    localStorage.removeItem(SESSION_KEY);
    return;
  }
  // token is NOT persisted — it lives in an HttpOnly cookie (inaccessible to JS/XSS)
  const slim = {
    user:            _slimUser(session.user),
    school:          _slimSchool(session.school),
    absoluteExpiry:  session.absoluteExpiry ?? undefined,
    // Present only on responses issued after the registry-unification change
    // (login/verify-otp/force-change/exchange/org-login). Absent on sessions
    // persisted before that deploy — Sidebar/SettingsPage fall back to their
    // own FALLBACK_NAV_MODULES until the user's next login re-establishes it.
    moduleRegistry:  session.moduleRegistry ?? undefined,
    // availableSchools (just {id,name} pairs — no PII) — switching schools
    // (TopBar.jsx's handleSwitchSchool) deliberately hard-reloads the page
    // to discard school-scoped cache/component state, which wipes anything
    // not persisted here. Without this, the School Switcher worked exactly
    // once per login (only while the in-memory session from that /login
    // response was still alive) and silently vanished the moment it was
    // actually used, on both schools, every time.
    availableSchools: session.availableSchools ?? undefined,
  };
  localStorage.setItem(SESSION_KEY, JSON.stringify(slim));
}

const useAuthStore = create((set, get) => ({
  // ─── State ──────────────────────────────────────────────────────────────────
  session:      loadSession(),
  isLoading:    false,
  error:        null,

  // ─── Derived getters ────────────────────────────────────────────────────────
  get isAuthenticated() { return !!get().session?.user; },
  get user()            { return get().session?.user ?? null; },
  get token()           { return null; }, // token lives in HttpOnly cookie — not accessible to JS
  get schoolId()        { return get().session?.user?.schoolId ?? null; },
  get role()            { return get().session?.user?.role ?? null; },
  get plan()            { return get().session?.school?.plan ?? get().session?.user?.plan ?? 'core'; },
  // C9 (D-004) — other schools this user can switch to. Populated from a
  // login/exchange response that included it and persisted by saveSession
  // (Login.jsx must forward res.availableSchools into setSession), so a
  // hard reload after switching keeps the switcher populated.
  get availableSchools(){ return get().session?.availableSchools ?? []; },

  // ─── Actions ────────────────────────────────────────────────────────────────

  /**
   * Call after successful /api/auth/login response.
   * Full session object (with email, permissions etc.) lives in memory.
   * Only slim version is persisted to localStorage.
   * @param {{ token: string, user: object, school: object }} session
   */
  setSession(session) {
    saveSession(session);          // persists slim version
    set({ session, error: null }); // keeps full object in memory
  },

  /** Clear session and redirect to /login */
  logout() {
    saveSession(null);
    set({ session: null, error: null });
  },

  /** Update user profile fields in the stored session (e.g. after settings save) */
  patchUser(updates) {
    const { session } = get();
    if (!session) return;
    const next = { ...session, user: { ...session.user, ...updates } };
    saveSession(next);
    set({ session: next });
  },

  /** Update school fields in the stored session (e.g. after module config save) */
  patchSchool(updates) {
    const { session } = get();
    if (!session) return;
    const next = { ...session, school: { ...session.school, ...updates } };
    saveSession(next);
    set({ session: next });
  },

  setLoading(isLoading) { set({ isLoading }); },
  setError(error)       { set({ error }); },
  clearError()          { set({ error: null }); },

  /** Permission check helper.
   *  can(feature)                  — true if role is admin/superadmin or has ≥1 action for feature
   *  can(feature, action)          — true only if that SPECIFIC action ('read'/'create'/'update'/'delete')
   *                                  is granted, e.g. distinguishing "can view" from "can manage" when a
   *                                  module (like library) grants broad read access by default but reserves
   *                                  write actions for specific roles.
   *  can(feature, action, subKey)  — checks the sub-permission `${feature}__${subKey}` (e.g.
   *                                  'hr__payroll_view') instead of the coarse feature grant. Mirrors
   *                                  rbac.js's own subKey-falls-back-to-coarse rule server-side: since
   *                                  Settings always writes an explicit (possibly empty) array for every
   *                                  sub-key once a role has been saved, this only actually falls back
   *                                  to the coarse grant for a role never re-saved since sub-keys existed.
   *                                  Added 2026-09-29 — HRPage.jsx used to gate its Staff/Payroll/
   *                                  Documents tabs off the coarse 'hr' grant alone, which a single
   *                                  narrow sub-permission (e.g. just 'View Leave Requests') silently
   *                                  satisfies too (settings.js's _deriveApiPerms unions every sub-row's
   *                                  actions into the coarse key) — this lets a feature ask for its OWN
   *                                  sub-permission specifically instead. */
  can(feature, action, subKey) {
    const { session } = get();
    if (!session) return false;
    const { role, permissions = {} } = session.user ?? {};
    if (role === 'superadmin' || session.user?.roles?.includes?.('superadmin')) return true;
    // null permissions means full access (superadmin path above handles this,
    // but guard here too in case permissions arrives as null from the server)
    if (permissions === null) return true;
    if (subKey) {
      const subFullKey = `${feature}__${subKey}`;
      const sp = permissions[subFullKey];
      if (Array.isArray(sp)) return action ? sp.includes(action) : sp.length > 0;
    }
    const p = permissions[feature];
    if (Array.isArray(p)) return action ? p.includes(action) : p.length > 0;
    return action ? false : !!p;
  },
}));

// ─── Listen for server-side 401 broadcasts ────────────────────────────────────
window.addEventListener('api:unauthorized', () => {
  useAuthStore.getState().logout();
});

export default useAuthStore;
