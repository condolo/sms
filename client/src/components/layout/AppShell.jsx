import { useState, useEffect, useLayoutEffect, useCallback } from 'react';
import { useLocation, Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { AlertTriangle } from 'lucide-react';
import Sidebar from './Sidebar.jsx';
import TopBar  from './TopBar.jsx';
import ModuleGuard from '@/components/guards/ModuleGuard.jsx';
import { seesAll } from '@/config/access.js';
import useAuthStore from '@/store/auth.js';
import { sessionOwnerAction, storedUserId } from '@/utils/sessionOwner.js';
import { auth as authApi } from '@/api/client.js';
import useIdleTimer from '@/hooks/useIdleTimer.js';
import IdleWarningModal from '@/components/session/IdleWarningModal.jsx';
import { ToastProvider } from '@/hooks/useToast.jsx';
import Toaster from '@/components/ui/Toaster.jsx';
import FloatingHelp from '@/components/help/FloatingHelp.jsx';
import { setFavicon, DEFAULT_FAVICON, DEFAULT_TITLE } from '@/utils/favicon.js';

const W_EXPANDED  = 256;  // 16rem
const W_COLLAPSED = 64;   // 4rem

export default function AppShell() {
  const { showWarning, warnCountdown, staySignedIn, forceLogout } = useIdleTimer();

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem('sidebar-collapsed') === 'true'; } catch { return false; }
  });
  const location      = useLocation();
  const school        = useAuthStore(s => s.session?.school);
  const patchUser     = useAuthStore(s => s.patchUser);
  // A primitive (the user's id), not the whole `session.user` object — see
  // below for why that distinction is the entire fix.
  const sessionUserId = useAuthStore(s => s.session?.user?.id);
  const canRenew      = useAuthStore(s => seesAll(s.session?.user));
  const faviconUrl    = school?.faviconUrl ?? null;
  const schoolName    = school?.name ?? null;

  // Refresh role permissions from the server on mount, window focus, and whenever
  // the admin broadcasts a permissions change via BroadcastChannel or custom event.
  //
  // BUG FIXED HERE (found investigating recurring production "Too many
  // requests" reports — see CHANGELOG.md): this used to select the whole
  // `session.user` object and depend on it directly. `patchUser()` (see
  // auth.js) unconditionally builds a brand-new `session`/`session.user`
  // object on every call, even when the incoming `permissions` value is
  // byte-identical to what's already stored — so every successful fetch
  // below produced a new object identity, which changed `sessionUser`,
  // which changed this `useCallback`'s identity, which re-ran the effect
  // below (keyed on this callback), which fetched again — forever, with no
  // exit condition, on every authenticated page, confirmed live at ~4.9
  // requests/second sustained on an idle tab. Four separate rate-limit
  // ceiling increases over this app's history were really just this loop
  // finding a new, later wall to hit. Selecting the user's `id` (a
  // primitive string, unchanged by a permissions-only patch) instead of the
  // whole object gives this callback a stable identity across permission
  // refreshes, while still correctly re-subscribing on a genuine user
  // change (login/logout/school switch).
  const refreshPermissions = useCallback(() => {
    if (!sessionUserId) return;
    authApi.permissions()
      .then(async res => {
        const check = r => sessionOwnerAction(sessionUserId, storedUserId(localStorage.getItem('msingi_session')), r.userId);
        let action = check(res);
        if (action === 'signin') {
          // A school switch changes the cookie a moment before the saved session.
          await new Promise(resolve => setTimeout(resolve, 2000));
          if (useAuthStore.getState().session?.user?.id !== sessionUserId) return;
          res = await authApi.permissions();
          action = check(res);
        }
        if (action === 'reload') { window.location.assign('/dashboard'); return; }
        if (action === 'signin') { useAuthStore.getState().logout(); window.location.assign('/login'); return; }
        patchUser({ permissions: res.permissions ?? undefined, duties: res.duties });
      })
      .catch(() => {}); // silent — stale permissions are acceptable
  }, [sessionUserId, patchUser]);

  useEffect(() => {
    refreshPermissions();

    // Re-fetch on window focus (covers tab-switching)
    window.addEventListener('focus', refreshPermissions);

    // Re-fetch when any tab (including this one) signals a permissions change.
    // The Settings R&P tab dispatches 'permissions:changed' after a successful save.
    window.addEventListener('permissions:changed', refreshPermissions);

    // BroadcastChannel syncs across all open tabs on the same origin.
    let bc;
    try {
      bc = new BroadcastChannel('msingi:permissions');
      bc.onmessage = () => refreshPermissions();
    } catch { /* BroadcastChannel not available in all envs */ }

    // Floor under the focus/mount/broadcast triggers above: none of those fire
    // for a user who stays on one tab, in focus, without reloading — e.g. an
    // admissions officer working through a long admission queue right after
    // an admin changes their role's permissions elsewhere. Without this, that
    // session's sidebar/buttons could lag the role change indefinitely. Same
    // interval as rbac.js's own CACHE_TTL_MS, so the UI is never staler than
    // the server-side permission check it's trying to mirror.
    const interval = setInterval(refreshPermissions, 5 * 60 * 1000);

    return () => {
      window.removeEventListener('focus', refreshPermissions);
      window.removeEventListener('permissions:changed', refreshPermissions);
      bc?.close();
      clearInterval(interval);
    };
  }, [refreshPermissions]);

  // Close mobile overlay on navigation
  useEffect(() => { setSidebarOpen(false); }, [location.pathname]);

  // Apply school favicon + page title dynamically.
  // The <link rel="icon"> element is a single shared DOM node, and SPA route
  // changes don't reload the page — so without a reset on unmount, a school's
  // favicon stays stuck in the tab even after navigating back to the landing
  // page or a different school (this is exactly what happened in production).
  // useLayoutEffect (not useEffect) so this runs before the browser paints —
  // on a hard reload straight into an authenticated page, this is still after
  // the static index.html default has already painted once (unavoidable
  // without SSR), but it closes the *additional* one-frame gap a deferred
  // useEffect would otherwise add on top of that.
  useLayoutEffect(() => {
    setFavicon(faviconUrl || DEFAULT_FAVICON);
    document.title = schoolName || DEFAULT_TITLE;

    return () => {
      setFavicon(DEFAULT_FAVICON);
      document.title = DEFAULT_TITLE;
    };
  }, [faviconUrl, schoolName]);

  function toggleCollapse() {
    setCollapsed(c => {
      const next = !c;
      try { localStorage.setItem('sidebar-collapsed', String(next)); } catch {}
      return next;
    });
  }

  // Session data is cached at login. Prefer the date over the cached boolean:
  // renewing patches planExpiresAt in the session, and a stale `planExpired:
  // true` must not keep the banner up after the school has paid.
  const planExpired = school?.planExpiresAt
    ? new Date(school.planExpiresAt) < new Date()
    : !!school?.planExpired;

  return (
    <ToastProvider>
      <div className="flex h-full">
        {showWarning && (
          <IdleWarningModal
            countdown={warnCountdown}
            onStay={staySignedIn}
            onLogout={() => forceLogout('user_choice')}
          />
        )}

        {/* ── Desktop sidebar — spring-animated width ────────────── */}
        <motion.aside
          className="hidden lg:flex lg:flex-col shrink-0 h-full overflow-hidden"
          animate={{ width: collapsed ? W_COLLAPSED : W_EXPANDED }}
          initial={false}
          transition={{ type: 'spring', damping: 28, stiffness: 220, restDelta: 0.5 }}
        >
          <Sidebar collapsed={collapsed} onToggle={toggleCollapse} />
        </motion.aside>

        {/* ── Mobile sidebar — overlay drawer ───────────────────── */}
        {sidebarOpen && (
          <div className="fixed inset-0 z-40 flex lg:hidden">
            {/* Backdrop */}
            <div
              className="fixed inset-0 bg-black/50 animate-fade-in-bg"
              onClick={() => setSidebarOpen(false)}
              aria-hidden="true"
            />
            {/* Drawer — slides in from the left */}
            <aside className="relative z-50 flex w-64 flex-col animate-drawer-open shadow-xl">
              <Sidebar onClose={() => setSidebarOpen(false)} />
            </aside>
          </div>
        )}

        {/* ── Main content ───────────────────────────────────────── */}
        <div className="flex flex-1 flex-col min-w-0 h-full">
          <TopBar onMenuClick={() => setSidebarOpen(true)} collapsed={collapsed} onExpand={toggleCollapse} />
          {planExpired && (
            <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-[13px] text-amber-900">
              <AlertTriangle size={14} className="shrink-0 text-amber-600" />
              <span>
                Subscription expired
                {school?.planExpiresAt
                  ? ` on ${new Date(school.planExpiresAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}`
                  : ''}.
                Staff features stay available; student and parent portals pause after the grace period.
              </span>
              {canRenew && (
                <Link to="/settings?tab=subscription" className="ml-auto shrink-0 font-semibold underline">
                  Renew
                </Link>
              )}
            </div>
          )}
          <main className="flex-1 overflow-y-auto">
            <ModuleGuard />
          </main>
        </div>

        {/* Toaster lives inside the flex root so it shares the same stacking context */}
        <Toaster />
        {/* Settings tabs carry a sticky Save bar on small screens; lift the
            launcher above it so it cannot cover the primary Save button. */}
        <FloatingHelp raised={location.pathname.startsWith('/settings')} />
      </div>
    </ToastProvider>
  );
}
