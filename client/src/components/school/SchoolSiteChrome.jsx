/* ============================================================
   SchoolSiteChrome — shared standalone school-website chrome

   Used by the three public school surfaces so they read as one site:
     /schools/:slug                (PublicSchoolPage,        active="home")
     /schools/:slug/careers        (PublicSchoolCareersPage, active="careers")
     /careers/:schoolSlug/:token   (JobApplicationPage,      active="job")

   No AppShell / auth: these pages are for prospective parents and job
   applicants. Brand colours are used decoratively only (the top strip,
   the logo fallback); all text keeps the slate/indigo palette so custom
   school colours can never drop contrast below AA.
   ============================================================ */
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  ArrowRight, Briefcase, CalendarClock, FileText, MapPin, Menu, Users, X,
} from 'lucide-react';

/* ── Shared helpers (also used by the three pages) ─────────── */

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function normaliseSiteSchool(school) {
  const s = school && typeof school === 'object' && !Array.isArray(school) ? school : {};
  const name = cleanText(s.name) || 'School';
  return {
    slug:         cleanText(s.slug),
    name,
    shortName:    cleanText(s.shortName) || name,
    logoUrl:      cleanText(s.logoUrl),
    faviconUrl:   cleanText(s.faviconUrl),
    primaryColor: cleanText(s.primaryColor) || '#4f46e5',
    accentColor:  cleanText(s.accentColor) || '#7c3aed',
    tagline:      cleanText(s.tagline),
    city:         cleanText(s.city),
    country:      cleanText(s.country),
    address:      cleanText(s.address),
    phone:        cleanText(s.phone),
    website:      cleanText(s.website),
  };
}

export function schoolInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'S';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/* Only a real http(s) URL may become a link on a public page. */
export function safeHttpUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

export function telHref(phone) {
  const cleaned = String(phone || '').replace(/[^\d+]/g, '');
  return cleaned ? `tel:${cleaned}` : null;
}

const CONTRACT_LABELS = {
  full_time: 'Full time', part_time: 'Part time', supply: 'Supply / Relief', volunteer: 'Volunteer',
};

export function humaniseLabel(value) {
  return String(value || '')
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function contractTypeLabel(value) {
  if (!value) return '';
  return CONTRACT_LABELS[value] || humaniseLabel(value);
}

export function formatDateLabel(value) {
  if (!value) return '';
  const raw = String(value);
  const d = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T12:00:00`) : new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function positionsLabel(value) {
  const n = Number(value);
  const count = Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
  return `${count} ${count === 1 ? 'position' : 'positions'}`;
}

/* Scroll to a #section once its page content is ready, and on every hash
   navigation (including repeated clicks on the same anchor, via location.key).
   Sections carry scroll-mt-* so the sticky nav never covers their heading. */
export function useSchoolHashScroll(ready) {
  const location = useLocation();
  useEffect(() => {
    if (!ready) return undefined;
    const raw = location.hash ? location.hash.slice(1) : '';
    if (!raw) return undefined;
    let id = raw;
    try { id = decodeURIComponent(raw); } catch { /* keep raw */ }
    const el = document.getElementById(id);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'start' });
    }
    return undefined;
  }, [ready, location.key, location.hash]);
}

/* ── Brand mark ────────────────────────────────────────────── */

function BrandMark({ school, size = 'md', onDark = false }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [school.logoUrl]);
  const dims = size === 'lg' ? 'h-14 w-14 text-lg rounded-2xl' : 'h-9 w-9 text-xs rounded-xl';
  if (school.logoUrl && !broken) {
    return (
      <img
        src={school.logoUrl}
        alt=""
        aria-hidden="true"
        className={`${dims} shrink-0 bg-slate-100 object-cover`}
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`${dims} flex shrink-0 items-center justify-center font-bold ${
        onDark ? 'bg-slate-800 text-white' : 'bg-slate-900 text-white'
      }`}
    >
      {schoolInitials(school.shortName || school.name)}
    </span>
  );
}

const FOCUS_LIGHT =
  'focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600';
const FOCUS_DARK =
  'focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-white';

const ENQUIRE_BTN =
  `inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-indigo-700 ${FOCUS_LIGHT}`;

/* ── Navigation ────────────────────────────────────────────── */

function siteLinks(slug) {
  // Generic chrome fallback (e.g. a job link whose school cannot be resolved)
  // has no school to anchor to, so only the public directory is offered.
  if (!slug) return [{ key: 'home', label: 'All schools', to: '/schools', section: null }];
  const base = `/schools/${encodeURIComponent(slug)}`;
  return [
    { key: 'home',    label: 'Home',    to: base,              section: null },
    { key: 'about',   label: 'About',   to: `${base}#about`,   section: 'about' },
    { key: 'classes', label: 'Classes', to: `${base}#classes`, section: 'classes' },
    { key: 'careers', label: 'Careers', to: `${base}/careers`, section: null },
    { key: 'contact', label: 'Contact', to: `${base}#contact`, section: 'contact' },
  ];
}

function isLinkCurrent(link, { active, location, base }) {
  if (link.key === 'careers') return active === 'careers' || active === 'job';
  if (link.key === 'home') {
    if (active !== 'home' || location.pathname !== base) return false;
    const sectionKeys = ['about', 'classes', 'contact'];
    return !sectionKeys.some((key) => location.hash === `#${key}`);
  }
  return link.section != null
    && location.pathname === base
    && location.hash === `#${link.section}`;
}

export function SchoolSiteNav({ school: rawSchool, enquiryEnabled = false, active = 'home' }) {
  const school = normaliseSiteSchool(rawSchool);
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const headerRef = useRef(null);
  const menuBtnRef = useRef(null);

  const base = school.slug ? `/schools/${encodeURIComponent(school.slug)}` : '/schools';
  const enquireTo = `/enquire/${encodeURIComponent(school.slug)}`;
  const links = siteLinks(school.slug);

  // Close the mobile panel on any navigation.
  useEffect(() => { setOpen(false); }, [location.key, location.pathname, location.hash]);

  // Escape closes the panel and returns focus to the hamburger; a click
  // outside the header closes it too.
  useEffect(() => {
    if (!open) return undefined;
    function onKeyDown(e) {
      if (e.key === 'Escape') {
        setOpen(false);
        menuBtnRef.current?.focus();
      }
    }
    function onPointerDown(e) {
      if (headerRef.current && !headerRef.current.contains(e.target)) setOpen(false);
    }
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open]);

  return (
    <header ref={headerRef} className="sticky top-0 z-40 border-b border-slate-200 bg-white/95 backdrop-blur">
      {/* Decorative brand strip; text never sits on the school colour. */}
      <div aria-hidden="true" className="h-1 w-full" style={{ backgroundColor: school.primaryColor }} />

      <nav aria-label="School website" className="mx-auto flex max-w-6xl items-center gap-3 px-5 py-2.5 sm:px-6 lg:px-8">
        <Link
          to={base}
          className={`flex min-h-[44px] min-w-0 flex-1 items-center gap-2.5 rounded-lg md:flex-none ${FOCUS_LIGHT}`}
        >
          <BrandMark school={school} />
          <span className="min-w-0 truncate text-sm font-bold tracking-tight text-slate-900 sm:text-base md:max-w-[11rem] lg:max-w-[16rem]">
            {school.name}
          </span>
        </Link>

        <div className="ml-auto hidden items-center gap-1 md:flex">
          {links.map((link) => {
            const current = isLinkCurrent(link, { active, location, base });
            return (
              <Link
                key={link.key}
                to={link.to}
                aria-current={current ? 'page' : undefined}
                className={`relative inline-flex min-h-[40px] items-center rounded-md px-2.5 text-sm font-medium transition-colors ${FOCUS_LIGHT} ${
                  current
                    ? 'text-slate-900 after:absolute after:inset-x-2.5 after:bottom-0 after:h-0.5 after:rounded-full after:bg-indigo-600'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {link.label}
              </Link>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {enquiryEnabled && school.slug && (
            <Link to={enquireTo} className={`${ENQUIRE_BTN} px-3 sm:px-4`}>
              <span className="sm:hidden">Enquire</span>
              <span className="hidden sm:inline">Enquire now</span>
              <ArrowRight size={14} aria-hidden="true" className="hidden sm:block" />
            </Link>
          )}
          <button
            type="button"
            ref={menuBtnRef}
            aria-expanded={open}
            aria-controls={panelId}
            aria-label={open ? 'Close menu' : 'Open menu'}
            onClick={() => setOpen((v) => !v)}
            className={`inline-flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-700 transition hover:bg-slate-50 md:hidden ${FOCUS_LIGHT}`}
          >
            {open ? <X size={20} aria-hidden="true" /> : <Menu size={20} aria-hidden="true" />}
          </button>
        </div>
      </nav>

      <div id={panelId} hidden={!open} className="border-t border-slate-200 bg-white md:hidden">
        <nav aria-label="School website mobile" className="mx-auto max-w-6xl px-5 py-3 sm:px-6">
          <ul className="space-y-1">
            {links.map((link) => {
              const current = isLinkCurrent(link, { active, location, base });
              return (
                <li key={link.key}>
                  <Link
                    to={link.to}
                    onClick={() => setOpen(false)}
                    aria-current={current ? 'page' : undefined}
                    className={`flex min-h-[44px] items-center rounded-xl px-3 py-2.5 text-sm font-medium transition-colors ${FOCUS_LIGHT} ${
                      current ? 'bg-indigo-50 text-indigo-800' : 'text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {link.label}
                  </Link>
                </li>
              );
            })}
          </ul>
          {enquiryEnabled && school.slug ? (
            <Link to={enquireTo} onClick={() => setOpen(false)} className={`${ENQUIRE_BTN} mt-3 w-full`}>
              Enquire now <ArrowRight size={14} aria-hidden="true" />
            </Link>
          ) : school.slug ? (
            <p className="mt-3 rounded-xl bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600">
              Online enquiries aren’t open yet — use the contact details on this page.
            </p>
          ) : null}
        </nav>
      </div>
    </header>
  );
}

/* ── Footer ────────────────────────────────────────────────── */

export function SchoolSiteFooter({ school: rawSchool, enquiryEnabled = false }) {
  const school = normaliseSiteSchool(rawSchool);
  const base = school.slug ? `/schools/${encodeURIComponent(school.slug)}` : '/schools';
  const year = new Date().getFullYear();
  const location = [school.city, school.country].filter(Boolean).join(', ');

  const quickLinks = school.slug ? [
    { label: 'Home', to: base },
    { label: 'About', to: `${base}#about` },
    { label: 'Classes', to: `${base}#classes` },
    { label: 'Careers', to: `${base}/careers` },
    { label: 'Contact', to: `${base}#contact` },
  ] : [{ label: 'All schools', to: '/schools' }];
  if (enquiryEnabled && school.slug) {
    quickLinks.push({ label: 'Enquire now', to: `/enquire/${encodeURIComponent(school.slug)}` });
  }

  const tagline = school.tagline
    || (school.slug
      ? `Visit ${school.name}${location ? ` in ${location}` : ''} on Msingi.`
      : 'Careers and job applications on Msingi.');

  return (
    <footer className="border-t border-slate-800 bg-slate-900 text-slate-300">
      <div className="mx-auto grid max-w-6xl gap-10 px-5 py-12 sm:grid-cols-2 sm:px-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)] lg:px-8">
        <div className="min-w-0">
          <Link to={base} className={`inline-flex max-w-full items-center gap-2.5 rounded-lg ${FOCUS_DARK}`}>
            <BrandMark school={school} size="lg" onDark />
            <span className="min-w-0 break-words text-base font-bold tracking-tight text-white">{school.name}</span>
          </Link>
          <p className="mt-3 max-w-sm text-sm leading-relaxed text-slate-300">{tagline}</p>
        </div>

        <div className="min-w-0">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-100">Explore</h2>
          <ul className="mt-3 space-y-1 text-sm">
            {quickLinks.map((link) => (
              <li key={link.label}>
                <Link
                  to={link.to}
                  className={`inline-flex min-h-[40px] items-center break-words rounded text-slate-300 transition-colors hover:text-white ${FOCUS_DARK}`}
                >
                  {link.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>

        <div className="min-w-0">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-100">Msingi</h2>
          <ul className="mt-3 space-y-1 text-sm">
            <li>
              <Link
                to="/schools"
                className={`inline-flex min-h-[40px] items-center break-words rounded text-slate-300 transition-colors hover:text-white ${FOCUS_DARK}`}
              >
                Browse all schools on Msingi
              </Link>
            </li>
            <li>
              <Link
                to="/"
                className={`inline-flex min-h-[40px] items-center break-words rounded text-slate-300 transition-colors hover:text-white ${FOCUS_DARK}`}
              >
                Powered by Msingi
              </Link>
            </li>
          </ul>
        </div>
      </div>

      <div className="border-t border-slate-800">
        <div className="mx-auto flex max-w-6xl flex-col gap-1 px-5 py-5 text-xs text-slate-400 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
          <p>© {year} {school.name}. All rights reserved.</p>
          <p>School website hosted on Msingi.</p>
        </div>
      </div>
    </footer>
  );
}

/* ── Vacancy card (careers index + school home preview) ────── */

export function SchoolJobCard({ job, schoolSlug, ctaLabel = 'View role' }) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return null;
  const token = cleanText(job.token);
  if (!token) return null;

  const title = cleanText(job.title) || 'Open role';
  const department = cleanText(job.departmentName);
  const staffType = humaniseLabel(job.staffType);
  const contractType = contractTypeLabel(job.contractType);
  const location = cleanText(job.location);
  const closing = formatDateLabel(job.closingDate);
  const to = `/careers/${encodeURIComponent(schoolSlug)}/${encodeURIComponent(token)}`;

  const chips = [];
  if (department) chips.push({ key: 'dept', icon: Briefcase, label: department });
  if (contractType) chips.push({ key: 'contract', icon: FileText, label: contractType });
  if (staffType) chips.push({ key: 'staff', icon: Users, label: staffType });
  if (location) chips.push({ key: 'location', icon: MapPin, label: location });
  if (closing) chips.push({ key: 'closing', icon: CalendarClock, label: `Closes ${closing}` });

  return (
    <article className="flex h-full min-w-0 flex-col rounded-2xl border border-slate-200 bg-white p-5 shadow-sm transition hover:border-slate-300 hover:shadow-md">
      <div className="min-w-0 flex-1">
        <h3 className="break-words text-lg font-bold leading-snug text-slate-900">{title}</h3>
        <ul className="mt-3 flex flex-wrap gap-1.5">
          {chips.map(({ key, icon: Icon, label }) => (
            <li
              key={key}
              className="inline-flex max-w-full items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-600"
            >
              <Icon size={12} aria-hidden="true" className="shrink-0 text-slate-500" />
              <span className="break-words">{label}</span>
            </li>
          ))}
          <li className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-600">
            <Users size={12} aria-hidden="true" className="shrink-0 text-slate-500" />
            <span>{positionsLabel(job.positions)}</span>
          </li>
        </ul>
      </div>
      <div className="mt-5 border-t border-slate-100 pt-3">
        <Link
          to={to}
          className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-lg text-sm font-semibold text-indigo-700 transition hover:text-indigo-900 ${FOCUS_LIGHT}`}
        >
          {ctaLabel} <ArrowRight size={14} aria-hidden="true" />
        </Link>
      </div>
    </article>
  );
}
