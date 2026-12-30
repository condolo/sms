/* ============================================================
   Sidebar — Collapsible Enterprise Navigation
   Expanded : 256 px (icons + labels)
   Collapsed: 64 px  (icons only, native tooltips on hover)

   Collapse / expand UX
   ────────────────────
   • Expanded  → X button in the school header collapses (desktop)
   • Collapsed → hamburger in the TopBar expands (desktop)
   • Mobile    → standard overlay drawer with ✕ in header

   Module visibility
   ─────────────────
   • Admin can toggle / reorder modules in Settings → Modules tab
   • Config saved as school.moduleConfig in MongoDB
   • Sidebar reads from auth session (reactive via patchSchool)
   • Default: all 17 configurable modules shown, original order
   ============================================================ */
import { useEffect, useState } from 'react';
import { NavLink, useNavigate, useLocation } from 'react-router-dom';
import {
  LayoutDashboard, Settings, LogOut, Tag, HelpCircle,
  X, MonitorPlay, ChevronDown, Video, ClipboardList,
} from 'lucide-react';
import clsx from 'clsx';
import useAuthStore from '@/store/auth.js';
import { auth as authApi } from '@/api/client.js';
import { financeSections } from '@/config/financeSections.js';
import { useApprovals, useFullFinance } from '@/hooks/useFullFinance.js';
import { deriveNavModules, buildModuleConfigMap } from '@/config/moduleNav.js';

const SECTION_ORDER = ['Academic Management', 'Student Services', 'Operations', 'Communication', 'Analytics'];

/* Build nav sections from saved moduleConfig (or defaults if unset).
 * userRole and userPermissions come from the auth session.
 * Rules:
 *   admin / superadmin  → see all enabled modules (no permission check)
 *   all other staff     → see enabled modules where their role has ≥ 1 permission
 *                         (if a module has no entry in permissions, it defaults to visible)
 *   student / parent    → never reach Sidebar (ProtectedRoute redirects them first)
 */
function computeNav(configurableModules, moduleConfig, userRole, userPermissions) {
  const isAdminLevel = userRole === 'admin' || userRole === 'superadmin';

  const cfgMap = buildModuleConfigMap(moduleConfig);

  const visible = configurableModules
    .filter(m => (cfgMap[m.key]?.enabled ?? true))
    .filter(m => {
      if (isAdminLevel) return true;
      // 'hr' is a special case: EVERY staff member gets a self-service view
      // (submit leave, view own payslip) regardless of what's granted in
      // Settings → Roles & Permissions → HR & Payroll — HRPage.jsx itself
      // already branches into "HR & Staff" (admin view) vs "My HR"
      // (self-service) internally, and always offers the self-service tabs.
      // Filtering the nav entry by the SAME permission matrix defeated that
      // design: a role with nothing ticked under HR & Payroll (or one never
      // re-saved since sub-permissions existed, leaving the key absent
      // entirely) got the coarse 'hr' grant as an empty/missing array and
      // lost the nav link — found 2026-09-29 checking the real role
      // documents in production: 102 of 135 real role docs across live
      // schools were in exactly this state, meaning most staff at most
      // schools could reach "My HR" only by typing /hr directly, never via
      // navigation. The route itself was never permission-gated — only
      // discoverability was broken.
      if (m.key === 'hr') return true;
      // No permissions loaded yet (e.g. cached session from before this fix) → show all
      if (!userPermissions) return true;
      // Module explicitly listed in permissions — must have at least one allowed action
      if (m.key in userPermissions) {
        const perms = userPermissions[m.key];
        return Array.isArray(perms) && perms.length > 0;
      }
      // Module not in permissions map → hidden by default (fail-closed)
      return false;
    })
    .sort((a, b) => (cfgMap[a.key]?.order ?? 999) - (cfgMap[b.key]?.order ?? 999));

  const grouped = {};
  for (const m of visible) {
    if (!grouped[m.section]) grouped[m.section] = [];
    grouped[m.section].push(m);
  }

  // Any section present in the data but missing from SECTION_ORDER (a
  // renamed/typo'd section value that fell out of sync) still gets its
  // own heading here instead of silently disappearing — a real instance
  // of exactly that mismatch shipped once already (see moduleNav.js's
  // FALLBACK_NAV_MODULES comment). Degrading to an unexpected heading is
  // recoverable; modules vanishing with no error is not.
  const knownSections  = new Set(SECTION_ORDER);
  const unknownSections = Object.keys(grouped).filter(sec => !knownSections.has(sec));

  return [
    { label: null, items: [{ key: 'dashboard', to: '/dashboard', Icon: LayoutDashboard, label: 'Dashboard' }] },
    ...SECTION_ORDER
      .filter(sec => grouped[sec]?.length)
      .map(sec => ({ label: sec, items: grouped[sec] })),
    ...unknownSections.map(sec => ({ label: sec, items: grouped[sec] })),
    {
      label: 'Administration',
      items: [
        { to: '/settings',  Icon: Settings,   label: 'Settings'    },
        { to: '/changelog', Icon: Tag,        label: 'Changelog'   },
        { to: '/help',      Icon: HelpCircle, label: 'Help Centre' },
      ].filter(item => {
        if (item.to === '/settings') {
          return isAdminLevel || (userPermissions && Array.isArray(userPermissions.settings) && userPermissions.settings.length > 0);
        }
        return true;
      }),
    },
  ];
}

/* ── Label fade — opacity only (root overflow-hidden clips layout) */
function labelStyle(collapsed) {
  return {
    opacity:    collapsed ? 0 : 1,
    whiteSpace: 'nowrap',
    overflow:   'hidden',
    transition: collapsed
      ? 'opacity 0.1s ease'
      : 'opacity 0.18s ease 0.14s',   // fade in after width expands
  };
}

/* ── eLearning sub-items ─────────────────────────────────────── */
const ELEARNING_ITEMS = [
  {
    to:       '/elearning/assignments',
    label:    'Assignments',
    upcoming: false,
    icon: <ClipboardList className="w-3.5 h-3.5 shrink-0" />,
  },
  {
    to:       '/elearning/sessions',
    label:    'Online Sessions',
    upcoming: false,
    icon: <MonitorPlay className="w-3.5 h-3.5 shrink-0" />,
  },
  {
    to:       '/elearning/classroom',
    label:    'Google Classroom',
    upcoming: true,   // hidden behind "upcoming" badge — backend intact
    icon: (
      <svg viewBox="0 0 48 48" className="w-3.5 h-3.5 shrink-0">
        <path d="M40 6H8a2 2 0 00-2 2v32a2 2 0 002 2h32a2 2 0 002-2V8a2 2 0 00-2-2z" fill="#4CAF50"/>
        <path d="M24 14a5 5 0 100 10 5 5 0 000-10z" fill="white"/>
        <path d="M24 26c-5.33 0-8 2.67-8 4v2h16v-2c0-1.33-2.67-4-8-4z" fill="white"/>
      </svg>
    ),
  },
];

/* ══════════════════════════════════════════════════════════════ */
export default function Sidebar({ collapsed = false, onToggle, onClose }) {
  const navigate = useNavigate();
  const location = useLocation();
  const logout   = useAuthStore(s => s.logout);
  const user     = useAuthStore(s => s.session?.user);
  const school   = useAuthStore(s => s.session?.school);

  // eLearning accordion — auto-open when on any /elearning/* path
  const [eLearningOpen, setELearningOpen] = useState(
    () => location.pathname.startsWith('/elearning')
  );

  /* Dynamic nav — reacts to patchSchool({ moduleConfig }) and permission changes instantly */
  const moduleConfig   = useAuthStore(s => s.session?.school?.moduleConfig);
  const moduleRegistry = useAuthStore(s => s.session?.moduleRegistry);
  const userRole       = user?.role;
  const userPermissions = user?.permissions;
  const configurableModules = deriveNavModules(moduleRegistry);
  const navSections    = computeNav(configurableModules, moduleConfig, userRole, userPermissions);

  // Finance drop-down — only once the school switched full finance on,
  // and only for someone who can open more than Fees. Otherwise one plain link.
  const seesFinance = navSections.some(s => s.items.some(i => i.key === 'finance'));
  const full        = useFullFinance(seesFinance);
  const { approver, waiting } = useApprovals(full);
  const financeSubs = financeSections(user, full, approver);
  const [financeOpen, setFinanceOpen] = useState(() => location.pathname.startsWith('/finance'));

  // Section accordion — collapsed by default, except whichever section
  // contains the current route (same auto-open precedent as eLearning
  // above), so navigating to a page never hides its own highlighted nav
  // item behind a closed section. This initialiser covers mount /
  // deep-link; the useEffect below re-opens on every in-app route change.
  const [openSections, setOpenSections] = useState(() => {
    const active = navSections.find(s => s.label && s.items.some(
      it => it.to && (location.pathname === it.to || location.pathname.startsWith(it.to + '/'))
    ));
    return new Set(active ? [active.label] : []);
  });
  function toggleSection(label) {
    setOpenSections(prev => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label); else next.add(label);
      return next;
    });
  }

  /* Re-open the section (and the eLearning group) that contains the
     CURRENT route whenever the route changes in-app. The useState
     initialisers above only cover mount / deep-link — without this, an
     in-app navigation (a dashboard Quick Action, a breadcrumb, a
     notification) to a page sitting in a collapsed section left its nav
     item hidden and NOTHING highlighted, so the sidebar gave no
     indication of where you were — the exact case the comment above
     claims to prevent. Additive only: never closes a section the user
     opened themselves. */
  useEffect(() => {
    const active = navSections.find(s => s.label && s.items.some(
      it => it.to && (location.pathname === it.to || location.pathname.startsWith(it.to + '/'))
    ));
    if (active) {
      setOpenSections(prev => (prev.has(active.label) ? prev : new Set([...prev, active.label])));
    }
    if (location.pathname.startsWith('/elearning')) setELearningOpen(true);
    if (location.pathname.startsWith('/finance')) setFinanceOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname]);

  const schoolName     = school?.name ?? user?.schoolName ?? 'My School';
  const schoolInitials = schoolName
    .split(/\s+/).map(w => w[0]).join('').toUpperCase().slice(0, 2);
  const schoolLogo  = school?.logoUrl ?? null;
  const userInitial = (user?.name ?? 'U').charAt(0).toUpperCase();

  async function handleLogout() {
    try { await authApi.logout(); } catch { /* ignore */ }
    logout();
    navigate('/login');
  }

  return (
    <div className="flex h-full flex-col bg-slate-900 text-slate-300 overflow-hidden select-none">

      {/* ── School header ──────────────────────────────────────── */}
      {/*
          Collapsed : [logo badge]  (centred)
          Expanded  : [logo] [school name flex-1] [X collapse or mobile close]
      */}
      <div className={clsx(
        'flex h-16 shrink-0 items-center border-b border-slate-800 overflow-hidden',
        collapsed ? 'justify-center gap-0 px-0' : 'gap-3 px-4',
      )}>

        {/* School logo / initials badge — always visible */}
        {schoolLogo ? (
          <img
            src={schoolLogo}
            alt={schoolName}
            className="h-8 w-8 shrink-0 rounded-lg object-contain bg-white/10 p-0.5"
          />
        ) : (
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-violet-600 text-white font-bold text-sm">
            {schoolInitials}
          </div>
        )}

        {/* School name + role — opacity-fade */}
        <div className="flex-1 min-w-0 leading-none" style={labelStyle(collapsed)}>
          <p className="font-semibold text-white text-sm truncate">{schoolName}</p>
          <p className="text-[11px] text-slate-500 mt-0.5 truncate capitalize">
            {user?.role ?? 'Portal'}
          </p>
        </div>

        {/* Desktop collapse — X button, visible only when expanded */}
        {onToggle && !collapsed && (
          <button
            onClick={onToggle}
            title="Collapse sidebar"
            className="shrink-0 text-slate-500 hover:text-white transition p-1.5 rounded-lg hover:bg-white/10"
            aria-label="Collapse sidebar"
          >
            <X size={16} />
          </button>
        )}

        {/* Mobile drawer close — only when onClose is provided */}
        {onClose && (
          <button
            onClick={onClose}
            className="shrink-0 text-slate-500 hover:text-white transition p-1.5 rounded-lg hover:bg-white/10 lg:hidden"
            aria-label="Close sidebar"
          >
            <X size={16} />
          </button>
        )}
      </div>

      {/* ── Navigation ─────────────────────────────────────────── */}
      <nav
        className={clsx(
          'flex-1 overflow-y-auto overflow-x-hidden py-4 space-y-5',
          collapsed ? 'px-1' : 'px-3',
        )}
      >
        {navSections.map(section => {
          // Section accordion only applies when the sidebar itself is
          // expanded — in the icon-only rail (collapsed) there's no header
          // to click, so every item stays visible regardless of open state,
          // same as eLearning's sub-items already behave when collapsed.
          const sectionOpen = !section.label || collapsed || openSections.has(section.label);
          return (
          <div key={section.label ?? '__top'}>

            {/* Section label — clickable toggle, height + opacity collapse */}
            {section.label && (
              <button
                type="button"
                onClick={() => toggleSection(section.label)}
                className="w-full flex items-center justify-between px-3 text-[11px] font-semibold uppercase tracking-wide text-violet-400 hover:text-violet-300 transition-colors overflow-hidden"
                style={{
                  opacity:    collapsed ? 0 : 1,
                  maxHeight:  collapsed ? 0 : 20,
                  marginBottom: collapsed ? 0 : 6,
                  whiteSpace: 'nowrap',
                  transition: collapsed
                    ? 'opacity 0.1s ease, max-height 0.15s ease, margin 0.12s ease'
                    : 'opacity 0.18s ease 0.12s, max-height 0.15s ease, margin 0.12s ease',
                }}
              >
                <span>{section.label}</span>
                {!collapsed && (
                  <ChevronDown
                    size={11}
                    className={clsx('transition-transform duration-200 shrink-0', sectionOpen ? 'rotate-180' : '')}
                  />
                )}
              </button>
            )}

            {sectionOpen && (
            <ul className="space-y-0.5">
              {section.items.map(({ to, Icon, label, key }) => {

                /* ── eLearning accordion ─────────────────────── */
                if (key === 'elearning') {
                  const isAnyActive = location.pathname.startsWith('/elearning');
                  return (
                    <li key="elearning">
                      {/* Parent trigger */}
                      <button
                        type="button"
                        title={collapsed ? 'eLearning' : undefined}
                        onClick={() => {
                          if (collapsed) { navigate('/elearning/sessions'); return; }
                          setELearningOpen(v => !v);
                        }}
                        className={clsx(
                          'w-full flex items-center rounded-lg transition-colors duration-150',
                          collapsed ? 'justify-center w-10 h-10 mx-auto' : 'gap-3 px-3 py-2',
                          isAnyActive
                            ? 'bg-white/10 text-white font-medium'
                            : 'text-slate-400 hover:bg-white/5 hover:text-white',
                        )}
                      >
                        <MonitorPlay
                          size={16}
                          className={clsx('shrink-0', isAnyActive ? 'text-white' : 'text-slate-500')}
                        />
                        <span style={labelStyle(collapsed)} className="flex-1 text-left text-sm">
                          eLearning
                        </span>
                        {!collapsed && (
                          <ChevronDown
                            size={13}
                            className={clsx(
                              'text-slate-500 transition-transform duration-200 shrink-0',
                              eLearningOpen ? 'rotate-180' : ''
                            )}
                          />
                        )}
                      </button>

                      {/* Sub-items — slide down when open */}
                      {!collapsed && eLearningOpen && (
                        <ul className="mt-0.5 ml-3 pl-4 border-l border-slate-700/60 space-y-0.5">
                          {ELEARNING_ITEMS.map(item => (
                            <li key={item.to}>
                              {item.upcoming ? (
                                /* Upcoming items — not clickable, just a visual placeholder */
                                <div className="flex items-center gap-2.5 px-3 py-1.5 rounded-lg text-[13px] text-slate-600 cursor-default select-none">
                                  {item.icon}
                                  <span className="flex-1">{item.label}</span>
                                  <span className="text-[10px] font-semibold uppercase tracking-wide bg-slate-700 text-slate-400 px-1.5 py-0.5 rounded-full">
                                    Soon
                                  </span>
                                </div>
                              ) : (
                                <NavLink
                                  to={item.to}
                                  onClick={onClose}
                                  className={({ isActive }) =>
                                    clsx(
                                      'flex items-center gap-2.5 px-3 py-1.5 rounded-lg text-[13px] transition-colors duration-150',
                                      isActive
                                        ? 'bg-white/10 text-white font-medium'
                                        : 'text-slate-400 hover:bg-white/5 hover:text-white',
                                    )
                                  }
                                >
                                  {item.icon}
                                  <span>{item.label}</span>
                                </NavLink>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                }

                /* ── Finance drop-down ───────────────────────── */
                if (key === 'finance' && financeSubs.length > 1) {
                  const here = location.pathname.startsWith('/finance');
                  return (
                    <li key="finance">
                      <button
                        type="button"
                        title={collapsed ? label : undefined}
                        aria-expanded={!collapsed && financeOpen}
                        onClick={() => {
                          // The narrow rail has no room for the list: widen it, with Finance open.
                          if (collapsed) { setFinanceOpen(true); if (onToggle) onToggle(); else navigate('/finance'); return; }
                          setFinanceOpen(v => !v);
                        }}
                        className={clsx(
                          'w-full flex items-center rounded-lg transition-colors duration-150',
                          collapsed ? 'justify-center w-10 h-10 mx-auto' : 'gap-3 px-3 py-2',
                          here ? 'bg-white/10 text-white font-medium' : 'text-slate-400 hover:bg-white/5 hover:text-white',
                        )}
                      >
                        <Icon size={16} className={clsx('shrink-0', here ? 'text-white' : 'text-slate-500')} />
                        <span style={labelStyle(collapsed)} className={collapsed ? undefined : 'flex-1 text-left'}>{label}</span>
                        {!collapsed && <ChevronDown size={13} className={clsx('text-slate-500 transition-transform duration-200 shrink-0', financeOpen ? 'rotate-180' : '')} />}
                      </button>
                      {!collapsed && financeOpen && (
                        <ul className="mt-0.5 ml-3 pl-4 border-l border-slate-700/60 space-y-0.5">
                          {financeSubs.map(s => {
                            // Plain /finance opens the first section this person has.
                            const on = location.pathname === `/finance/${s.id}` || (location.pathname === '/finance' && s.id === financeSubs[0].id);
                            return (
                              <li key={s.id}>
                                <NavLink to={`/finance/${s.id}`} onClick={onClose} aria-current={on ? 'page' : undefined}
                                  className={clsx('flex items-center gap-2.5 px-3 py-1.5 rounded-lg text-[13px] transition-colors duration-150', on ? 'bg-white/10 text-white font-medium' : 'text-slate-400 hover:bg-white/5 hover:text-white')}>
                                  <s.Icon className="w-3.5 h-3.5 shrink-0" />
                                  <span className="flex-1">{s.label}</span>
                                  {s.id === 'expenses' && waiting > 0 && <span title={`${waiting} waiting for your approval`} className="rounded-full bg-amber-500 px-1.5 text-[10px] font-semibold text-slate-950">{waiting}</span>}
                                </NavLink>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </li>
                  );
                }

                /* ── Regular nav item ────────────────────────── */
                return (
                  <li key={to}>
                    <NavLink
                      to={to}
                      end={to === '/dashboard'}
                      onClick={onClose}
                      title={collapsed ? label : undefined}
                      className={({ isActive }) =>
                        clsx(
                          'flex items-center rounded-lg transition-colors duration-150',
                          collapsed
                            ? 'justify-center w-10 h-10 mx-auto'
                            : 'gap-3 px-3 py-2',
                          isActive
                            ? 'bg-white/10 text-white font-medium'
                            : 'text-slate-400 hover:bg-white/5 hover:text-white',
                        )
                      }
                    >
                      {({ isActive }) => (
                        <>
                          <Icon
                            size={16}
                            className={clsx('shrink-0', isActive ? 'text-white' : 'text-slate-500')}
                          />
                          <span style={labelStyle(collapsed)}>
                            {label}
                          </span>
                        </>
                      )}
                    </NavLink>
                  </li>
                );
              })}
            </ul>
            )}
          </div>
          );
        })}
      </nav>

      {/* ── User footer ────────────────────────────────────────── */}
      <div
        className={clsx(
          'shrink-0 border-t border-slate-800',
          collapsed ? 'py-3 px-0' : 'py-3 px-4',
        )}
      >
        {collapsed ? (
          /* Collapsed: stacked avatar + logout */
          <div className="flex flex-col items-center gap-2">
            <div
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-violet-700 text-white text-xs font-semibold"
              title={user?.name ?? 'User'}
            >
              {userInitial}
            </div>
            <button
              onClick={handleLogout}
              title="Sign out"
              className="text-slate-500 hover:text-red-400 transition-colors p-1.5 rounded-lg hover:bg-white/5"
            >
              <LogOut size={14} />
            </button>
          </div>
        ) : (
          /* Expanded: avatar + name/role + logout */
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-violet-700 text-white text-xs font-semibold select-none">
              {userInitial}
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-white truncate">{user?.name ?? 'User'}</p>
              <p className="text-[11px] text-slate-500 truncate capitalize mt-0.5">{user?.role ?? ''}</p>
            </div>
            <button
              onClick={handleLogout}
              title="Sign out"
              className="shrink-0 text-slate-500 hover:text-red-400 transition-colors p-1.5 rounded-lg hover:bg-white/5"
            >
              <LogOut size={14} />
            </button>
          </div>
        )}
      </div>

    </div>
  );
}
