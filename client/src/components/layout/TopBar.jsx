import { useState, useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { User, LogOut, ChevronDown, Menu, Building2 } from 'lucide-react';
import clsx from 'clsx';
import useAuthStore from '@/store/auth.js';
import { auth as authApi, APIError } from '@/api/client.js';
import { useToast } from '@/hooks/useToast.jsx';
import { canOpen } from '@/config/access.js';
import NotificationBell from './NotificationBell.jsx';

const BREADCRUMB_MAP = {
  '/dashboard':     'Dashboard',
  '/students':      'Students',
  '/teachers':      'Teachers',
  '/classes':       'Classes',
  '/timetable':     'Timetable',
  '/attendance':    'Attendance',
  '/exams':         'Exams',
  '/admissions':    'Admissions',
  '/behaviour':     'Behaviour',
  '/finance':       'Finance',
  '/finance/fees':     'Fees',
  '/finance/income':   'Income',
  '/finance/expenses': 'Expenses',
  '/finance/budget': 'Budget',
  '/finance/reports': 'Finance reports',
  '/finance/accounts': 'Accounts',
  '/finance/settings': 'Finance settings',
  '/settings':      'Settings',
  '/grades':        'Assessment',
  '/subjects':      'Subjects',
  '/lessons':       'Lesson Plan',
  '/messages':      'Messages',
  '/events':        'Events',
  '/reports':       'Reports',
  '/reports/academic': 'Assessment Analytics',
  '/hr':            'HR',
  '/profile':       'My Profile',
};

function useBreadcrumb() {
  const { pathname } = useLocation();
  const segments = pathname.split('/').filter(Boolean);
  if (!segments.length) return 'Dashboard';
  const full = '/' + segments.join('/');
  if (BREADCRUMB_MAP[full]) return BREADCRUMB_MAP[full];
  const root = '/' + segments[0];
  return BREADCRUMB_MAP[root] ?? segments[0].charAt(0).toUpperCase() + segments[0].slice(1);
}

/* ── Avatar — shows photo if available, initials otherwise ─── */
function Avatar({ user, size = 8 }) {
  const [imgErr, setImgErr] = useState(false);
  const initials = (user?.name || 'U').split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();
  const src = user?.id && user?.schoolId ? `/api/users/${user.id}/photo?schoolId=${encodeURIComponent(user.schoolId)}` : null;

  if (src && !imgErr) {
    return (
      <img
        src={src}
        alt={user?.name}
        className={`h-${size} w-${size} rounded-full object-cover`}
        onError={() => setImgErr(true)}
      />
    );
  }
  return (
    <div className={`flex h-${size} w-${size} items-center justify-center rounded-full bg-brand-600 text-white text-xs font-semibold select-none`}>
      {initials}
    </div>
  );
}

export default function TopBar({ onMenuClick, collapsed = false, onExpand }) {
  const title      = useBreadcrumb();
  const navigate   = useNavigate();
  const { toast }  = useToast();
  const user       = useAuthStore((s) => s.session?.user);
  const logout     = useAuthStore((s) => s.logout);
  const setSession = useAuthStore((s) => s.setSession);
  const plan       = useAuthStore((s) => s.session?.school?.plan ?? s.session?.user?.plan ?? 'core');
  // C9 (D-004) — only ever non-empty when this org has multiSchoolEnabled
  // and the user holds 2+ active Memberships in it (never true today).
  const availableSchools = useAuthStore((s) => s.session?.availableSchools ?? []);

  const [open, setOpen] = useState(false);
  const [showSchools, setShowSchools] = useState(false);
  const [switchingTo, setSwitchingTo] = useState(null);
  const dropRef = useRef(null);

  // Close dropdown on outside click
  useEffect(() => {
    function handler(e) {
      if (dropRef.current && !dropRef.current.contains(e.target)) setOpen(false);
    }
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  async function handleLogout() {
    // End the sign-in on the server too, as the sidebar's button does.
    try { await authApi.logout(); } catch { /* ignore */ }
    logout();
    navigate('/login', { replace: true });
  }

  // C9 (D-004) — mints a fresh cookie scoped to the target school via the
  // existing exchange-code mechanism, then hard-reloads so every cached
  // query/component state tied to the previous school is discarded rather
  // than needing to audit each one for a schoolId-aware cache key.
  async function handleSwitchSchool(schoolId) {
    if (switchingTo) return;
    setSwitchingTo(schoolId);
    try {
      const { code } = await authApi.switchSchool(schoolId);
      const res = await authApi.exchange(code);
      if (!res.user) throw new Error('Invalid exchange response');
      setSession({ user: res.user, school: res.school, availableSchools: res.availableSchools, moduleRegistry: res.moduleRegistry });
      window.location.assign('/dashboard');
    } catch (err) {
      toast.error(err instanceof APIError ? err.message : 'Could not switch schools. Please try again.');
      setSwitchingTo(null);
    }
  }

  const PLAN_COLORS = {
    core:       'bg-slate-100 text-slate-600',
    standard:   'bg-blue-100 text-blue-700',
    premium:    'bg-violet-100 text-violet-700',
    enterprise: 'bg-amber-100 text-amber-700',
  };

  const roleLabel = (user?.primaryRole || user?.role || '').replace(/_/g, ' ');

  return (
    <header className="flex h-16 shrink-0 items-center gap-4 bg-white border-b border-surface-border px-4 md:px-6">
      {/* Desktop expand hamburger — only when sidebar is collapsed */}
      {collapsed && onExpand && (
        <button
          onClick={onExpand}
          className="hidden lg:flex items-center justify-center -ml-1 p-2.5 rounded-lg text-slate-500 hover:text-slate-700 hover:bg-slate-100 transition"
          aria-label="Expand navigation"
        >
          <Menu size={20} />
        </button>
      )}

      {/* Mobile hamburger — 44px touch target */}
      <button
        onClick={onMenuClick}
        className="flex items-center justify-center -ml-1 p-2.5 rounded-lg text-slate-500 hover:text-slate-700 hover:bg-slate-100 transition lg:hidden"
        aria-label="Open menu"
      >
        <Menu size={20} />
      </button>

      {/* Title */}
      <h1 className="text-base font-semibold text-slate-800 flex-1 truncate">{title}</h1>

      {/* Right side */}
      <div className="flex items-center gap-3">
        {/* Plan badge */}
        <span className={clsx('hidden sm:inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium capitalize', PLAN_COLORS[plan] ?? PLAN_COLORS.core)}>
          {plan}
        </span>

        {canOpen(user, 'messages') && <NotificationBell myUserId={user?.id} onSelect={() => navigate('/messages')} />}

        {/* User avatar + dropdown */}
        <div className="relative" ref={dropRef}>
          <button
            onClick={() => setOpen(v => !v)}
            className="flex items-center gap-1.5 rounded-full pr-1 hover:bg-slate-100 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
            aria-expanded={open}
            aria-haspopup="true"
          >
            <Avatar user={user} size={8} />
            <ChevronDown className={clsx('h-3 w-3 text-slate-400 transition-transform', open && 'rotate-180')} />
          </button>

          {/* Dropdown */}
          {open && (
            <div className="absolute right-0 top-full mt-2 w-56 rounded-xl bg-white shadow-lg border border-slate-200 py-1 z-50 animate-in fade-in slide-in-from-top-1 duration-100">
              {/* User info header */}
              <div className="px-4 py-3 border-b border-slate-100">
                <div className="flex items-center gap-3">
                  <Avatar user={user} size={9} />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-800 truncate">{user?.name}</p>
                    <p className="text-xs text-slate-500 truncate capitalize">{roleLabel}</p>
                  </div>
                </div>
              </div>

              {/* Actions */}
              <div className="py-1">
                <button
                  onClick={() => { setOpen(false); navigate('/profile'); }}
                  className="flex w-full items-center gap-2.5 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 transition-colors"
                >
                  <User className="h-4 w-4 text-slate-400" />
                  My Profile
                </button>

                {availableSchools.length > 0 && (
                  <>
                    <button
                      onClick={() => setShowSchools(v => !v)}
                      className="flex w-full items-center gap-2.5 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 transition-colors"
                      aria-expanded={showSchools}
                    >
                      <Building2 className="h-4 w-4 text-slate-400" />
                      Switch School
                      <ChevronDown className={clsx('ml-auto h-3 w-3 text-slate-400 transition-transform', showSchools && 'rotate-180')} />
                    </button>
                    {showSchools && (
                      <div className="bg-slate-50">
                        {availableSchools.map((s) => (
                          <button
                            key={s.id}
                            disabled={!!switchingTo}
                            onClick={() => handleSwitchSchool(s.id)}
                            className="flex w-full items-center gap-2.5 pl-9 pr-4 py-2 text-sm text-slate-600 hover:bg-slate-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed truncate"
                          >
                            {switchingTo === s.id ? 'Switching…' : s.name}
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                )}

                <div className="border-t border-slate-100 my-1" />

                <button
                  onClick={handleLogout}
                  className="flex w-full items-center gap-2.5 px-4 py-2 text-sm text-red-600 hover:bg-red-50 transition-colors"
                >
                  <LogOut className="h-4 w-4" />
                  Sign out
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
