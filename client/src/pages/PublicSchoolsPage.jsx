/* ============================================================
   Public schools directory — /schools

   The marketing-site index of active schools. Schools appear by
   default (Settings → Public School Page is on unless a school opts
   out), and demo schools are never listed. The server never exposes
   more than the card fields, and this page never asks it to. Each
   card leads to the school's own branded landing page, which carries
   the enquiry CTA.

   Search and page live in the URL (?q=&page=) so a result is
   shareable; the text input is debounced and every request is
   sequence-checked so a slow, stale response can never overwrite a
   newer search's results.

   Hero photo: /images/schools-directory-hero.jpg
   Photo: Pexels #8500353 (free to use, no attribution required)
   ============================================================ */
import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Helmet } from 'react-helmet-async';
import {
  AlertCircle, ArrowRight, Check, ChevronLeft, ChevronRight, MapPin,
  Search, SearchX, School as SchoolIcon, X,
} from 'lucide-react';
import { publicApi } from '@/api/client.js';
import { curriculumLabel } from '@/utils/curriculum.js';
import PublicNav from '@/components/landing/PublicNav';
import PublicFooter from '@/components/landing/PublicFooter';

const PAGE_SIZE = 12;
const MAX_Q = 80;

function schoolInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'S';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function locationLabel(school) {
  return [school.city, school.country].filter((v) => typeof v === 'string' && v).join(', ');
}

function stringList(value, max = 50) {
  return (Array.isArray(value) ? value : [])
    .filter((v) => typeof v === 'string' && v.trim())
    .slice(0, max);
}

function typeLabel(type) {
  if (!type) return '';
  const words = String(type).replace(/[_-]+/g, ' ').trim();
  if (!words) return '';
  const label = words.charAt(0).toUpperCase() + words.slice(1);
  return /school/i.test(label) ? label : `${label} school`;
}

/* Logo (or the uploaded favicon when there is no logo) with a graceful
   initials fallback: a broken/expired image URL must never leave a torn
   image icon in the card. */
function SchoolLogo({ school }) {
  const [broken, setBroken] = useState(false);
  const name = typeof school.name === 'string' && school.name ? school.name : 'School';
  const imageUrl = (typeof school.logoUrl === 'string' && school.logoUrl)
    || (typeof school.faviconUrl === 'string' && school.faviconUrl)
    || '';
  if (imageUrl && !broken) {
    return (
      <img
        src={imageUrl}
        alt={`${name} logo`}
        className="h-14 w-14 shrink-0 rounded-full bg-slate-100 object-cover"
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-slate-100 text-sm font-bold text-slate-600"
    >
      {schoolInitials(name)}
    </span>
  );
}

function SchoolCard({ school }) {
  const slug = typeof school.slug === 'string' ? school.slug : '';
  const name = typeof school.name === 'string' && school.name ? school.name : 'School';
  const tagline = typeof school.tagline === 'string' ? school.tagline : '';
  const location = locationLabel(school);
  const type = typeLabel(school.schoolType);
  // The card is a summary: at most three curriculum chips and a one-line
  // class preview. The full class list stays available to screen readers
  // and via the title tooltip.
  const curriculum = stringList(school.curriculum, 3);
  const classes = stringList(school.classes, 50);
  return (
    <Link
      to={slug ? `/schools/${slug}` : '/schools'}
      className="group flex h-full flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm transition duration-200 hover:-translate-y-0.5 hover:border-slate-300 hover:shadow-md focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
    >
      {/* The school's brand colour is a decorative strip only — all text
          and UI stays on the accessible slate/indigo palette. */}
      <span aria-hidden="true" className="h-1 w-full" style={{ backgroundColor: typeof school.primaryColor === 'string' && school.primaryColor ? school.primaryColor : '#4f46e5' }} />
      <div className="flex flex-1 flex-col gap-3 p-5">
        <div className="flex items-start justify-between gap-3">
          <SchoolLogo school={school} />
          {type && (
            <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-slate-600">
              {type}
            </span>
          )}
        </div>
        <div className="min-w-0">
          <h3 className="truncate text-lg font-semibold text-slate-900 transition-colors group-hover:text-indigo-700">
            {name}
          </h3>
          {location && (
            <p className="mt-1 flex items-center gap-1.5 text-sm text-slate-500">
              <MapPin size={13} aria-hidden="true" className="shrink-0" />
              <span className="truncate">{location}</span>
            </p>
          )}
        </div>
        {/* Reserved height keeps every card's footer on the same line,
            whether or not the school wrote a tagline. */}
        <p className="line-clamp-2 min-h-[2.5rem] text-sm leading-relaxed text-slate-500">
          {tagline}
        </p>
        {(curriculum.length > 0 || classes.length > 0) && (
          <div className="space-y-2">
            {curriculum.length > 0 && (
              <ul className="flex flex-wrap gap-1.5" aria-label="Curriculum">
                {curriculum.map((code) => (
                  <li
                    key={code}
                    className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-600"
                  >
                    {curriculumLabel(code)}
                  </li>
                ))}
              </ul>
            )}
            {classes.length > 0 && (
              <p className="line-clamp-1 text-xs text-slate-500">
                <span className="font-medium text-slate-600">Classes:</span>{' '}
                <span aria-hidden="true" title={classes.join(' · ')}>
                  {classes.slice(0, 3).join(' · ')}
                  {classes.length > 3 ? ` +${classes.length - 3} more` : ''}
                </span>
                <span className="sr-only">{classes.join(', ')}</span>
              </p>
            )}
          </div>
        )}
        <div className="mt-auto flex items-center justify-between border-t border-slate-100 pt-3 text-sm font-semibold text-indigo-600 transition-colors group-hover:text-indigo-700">
          View school <ArrowRight size={15} aria-hidden="true" />
        </div>
      </div>
    </Link>
  );
}

function LoadingGrid() {
  return (
    <div role="status" aria-live="polite">
      <span className="sr-only">Loading schools</span>
      <div aria-hidden="true" className="grid grid-cols-1 gap-5 sm:grid-cols-2 md:gap-6 lg:grid-cols-3">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="animate-pulse overflow-hidden rounded-2xl border border-slate-200 bg-white">
            <div className="h-1 bg-slate-200" />
            <div className="p-5">
              <div className="flex items-start justify-between gap-3">
                <div className="h-14 w-14 rounded-full bg-slate-200" />
                <div className="h-5 w-20 rounded-full bg-slate-100" />
              </div>
              <div className="mt-4 space-y-2.5">
                <div className="h-4 w-2/3 rounded bg-slate-200" />
                <div className="h-3 w-1/3 rounded bg-slate-100" />
                <div className="h-3 w-full rounded bg-slate-100" />
                <div className="h-3 w-4/5 rounded bg-slate-100" />
              </div>
              <div className="mt-5 flex items-center justify-between border-t border-slate-100 pt-3">
                <div className="h-3 w-24 rounded bg-slate-100" />
                <div className="h-3 w-4 rounded bg-slate-100" />
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function PublicSchoolsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialQ = (searchParams.get('q') || '').slice(0, MAX_Q);
  const initialPage = Math.max(1, parseInt(searchParams.get('page'), 10) || 1);

  const [input, setInput]   = useState(initialQ);
  const [query, setQuery]   = useState(initialQ);
  const [page, setPage]     = useState(initialPage);
  const [data, setData]     = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]   = useState('');
  const [retryKey, setRetryKey] = useState(0);
  const requestId = useRef(0);

  /* Debounce typing into the active query. A new search always starts
     from page 1 so the visitor never lands on an empty page 4 of 1. */
  useEffect(() => {
    const t = setTimeout(() => {
      const next = input.trim();
      if (next !== query) {
        setQuery(next);
        setPage(1);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [input, query]);

  /* Keep the URL shareable. replace: typing must not fill history. */
  useEffect(() => {
    const next = new URLSearchParams();
    if (query) next.set('q', query);
    if (page > 1) next.set('page', String(page));
    setSearchParams(next, { replace: true });
  }, [query, page, setSearchParams]);

  /* Back/forward re-reads the URL into local state. */
  useEffect(() => {
    function onPop() {
      const sp = new URLSearchParams(window.location.search);
      const q = (sp.get('q') || '').slice(0, MAX_Q);
      setInput(q);
      setQuery(q);
      setPage(Math.max(1, parseInt(sp.get('page'), 10) || 1));
    }
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  /* One fetch per (query, page). The request id makes stale responses
     harmless: a slow page-1 reply cannot overwrite page-2 results. */
  useEffect(() => {
    const id = ++requestId.current;
    setLoading(true);
    setError('');
    publicApi.schoolsDirectory({ q: query || undefined, page, limit: PAGE_SIZE })
      .then((d) => {
        if (id !== requestId.current) return;
        setData(d);
        // Guard an out-of-range ?page= (or a page emptied by a new search).
        const maxPage = Math.max(1, Number.isFinite(d?.pages) ? d.pages : 0);
        if (page > maxPage) setPage(maxPage);
      })
      .catch((err) => {
        if (id !== requestId.current) return;
        setError(err?.message || 'Could not load the schools directory.');
      })
      .finally(() => {
        if (id === requestId.current) setLoading(false);
      });
  }, [query, page, retryKey]);

  // Non-array payloads and malformed rows are both dropped: a `[null]`
  // entry must never reach SchoolCard and throw mid-render.
  const schools = (Array.isArray(data?.schools) ? data.schools : [])
    .filter((s) => s && typeof s === 'object' && !Array.isArray(s));
  const total   = Number.isFinite(data?.total) ? data.total : 0;
  const pages   = Number.isFinite(data?.pages) ? data.pages : 0;

  const countText = error
    ? 'Could not load schools'
    : loading
      ? 'Loading schools…'
      : query
        ? `${total} ${total === 1 ? 'school' : 'schools'} matching “${query}”`
        : `${total} ${total === 1 ? 'school listed' : 'schools listed'}`;

  return (
    <div className="min-h-screen bg-white text-slate-900 antialiased">
      <Helmet prioritizeSeoTags>
        <title>Schools on Msingi — Find a school and enquire</title>
        <meta
          name="description"
          content="Browse schools using Msingi and send an enquiry straight to the school. Find a school by name, town or country."
        />
        <link rel="canonical" href="https://msingi.io/schools" />
        <meta property="og:title" content="Schools on Msingi" />
        <meta property="og:description" content="Browse schools using Msingi and send an enquiry straight to the school." />
        <meta property="og:url" content="https://msingi.io/schools" />
      </Helmet>

      <header>
        <PublicNav />
      </header>

      <main>
        {/* ── Full-bleed hero ──────────────────────────────────── */}
        <section className="relative isolate overflow-hidden bg-slate-950">
          {/* Photo: Pexels #8500353 (free to use, no attribution required) */}
          <img
            src="/images/schools-directory-hero.jpg"
            alt=""
            aria-hidden="true"
            fetchpriority="high"
            loading="eager"
            className="absolute inset-0 h-full w-full object-cover object-[60%_50%] md:object-center"
          />
          {/* Two overlays: the side gradient keeps the left-aligned copy at
              AA contrast, the bottom one protects text on stacked mobile. */}
          <div aria-hidden="true" className="absolute inset-0 bg-gradient-to-r from-slate-950/95 via-slate-950/85 to-slate-950/30" />
          <div aria-hidden="true" className="absolute inset-0 bg-gradient-to-t from-slate-950/80 via-transparent to-transparent" />
          {/* On phones the copy spans nearly the full width, where the side
              gradient has faded out; this extra layer keeps the worst glyph
              above 4.5:1. Desktop already passes without it. */}
          <div aria-hidden="true" className="absolute inset-0 bg-slate-950/70 md:bg-transparent" />

          <div className="relative mx-auto flex min-h-[460px] max-w-6xl items-center px-6 pb-16 pt-28 md:min-h-[520px] md:pb-20 md:pt-32 lg:px-8">
            <div className="w-full max-w-2xl">
              <p className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-200">
                Schools directory
              </p>
              <h1 className="mt-4 font-['Crimson_Pro'] text-4xl font-bold leading-[1.05] tracking-tight text-white sm:text-5xl md:text-6xl">
                Find a school using Msingi
              </h1>
              <p className="mt-5 max-w-xl text-base leading-relaxed text-slate-200 sm:text-lg">
                Browse the schools that have published a page on Msingi and send an enquiry straight to the school.
              </p>

              <div className="mt-8 w-full max-w-xl">
                <label htmlFor="school-search" className="sr-only">Search schools</label>
                <div className="relative">
                  <Search
                    size={18}
                    aria-hidden="true"
                    className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-slate-400"
                  />
                  <input
                    id="school-search"
                    type="search"
                    value={input}
                    maxLength={MAX_Q}
                    onChange={(e) => setInput(e.target.value)}
                    placeholder="Search schools or towns"
                    className="w-full rounded-2xl border border-white/40 bg-white/95 py-3.5 pl-11 pr-12 text-sm text-slate-800 shadow-lg placeholder:text-slate-600 focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-600"
                  />
                  {input && (
                    <button
                      type="button"
                      onClick={() => setInput('')}
                      aria-label="Clear search"
                      className="absolute right-1.5 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-600 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                    >
                      <X size={15} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>

              <p className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs font-medium text-white/80">
                <span className="inline-flex items-center gap-1.5"><Check size={13} aria-hidden="true" /> Free</span>
                <span className="inline-flex items-center gap-1.5"><Check size={13} aria-hidden="true" /> No account needed</span>
                <span className="inline-flex items-center gap-1.5"><Check size={13} aria-hidden="true" /> Enquire directly with the school</span>
              </p>
            </div>
          </div>
        </section>

        {/* ── Results ───────────────────────────────────────────── */}
        <section className="mx-auto max-w-6xl px-6 py-12 md:py-16 lg:px-8" aria-label="School results">
          <div className="mb-6 flex flex-wrap items-end justify-between gap-3 md:mb-8">
            <div>
              <h2 className="font-['Crimson_Pro'] text-2xl font-bold tracking-tight text-slate-900 md:text-3xl">
                Schools on Msingi
              </h2>
              <p className="mt-1 text-sm text-slate-500" aria-live="polite">{countText}</p>
            </div>
            <Link
              to="/onboard"
              className="hidden items-center gap-1 text-sm font-medium text-indigo-600 transition-colors hover:text-indigo-700 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600 sm:inline-flex"
            >
              Are you a school? Get listed <ArrowRight size={14} aria-hidden="true" />
            </Link>
          </div>

          {error ? (
            <div role="alert" className="mx-auto max-w-lg rounded-2xl border border-red-200 bg-red-50 p-8 text-center">
              <AlertCircle size={24} aria-hidden="true" className="mx-auto text-red-500" />
              <p className="mt-3 text-sm font-semibold text-red-800">We couldn’t load the schools directory.</p>
              <p className="mt-1 text-xs text-red-700">{error}</p>
              <button
                type="button"
                onClick={() => setRetryKey((k) => k + 1)}
                className="mt-5 rounded-xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-slate-900"
              >
                Retry
              </button>
            </div>
          ) : loading ? (
            <LoadingGrid />
          ) : schools.length === 0 ? (
            query ? (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-slate-50/60 px-6 py-14 text-center">
                <SearchX size={26} aria-hidden="true" className="mx-auto text-slate-400" />
                <p className="mt-3 text-sm font-semibold text-slate-700">No schools match “{query}”</p>
                <p className="mt-1 text-xs text-slate-500">Try a shorter search, or check the spelling.</p>
                <button
                  type="button"
                  onClick={() => setInput('')}
                  className="mt-5 inline-flex min-h-10 items-center justify-center rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                >
                  Clear search
                </button>
              </div>
            ) : (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-slate-50/60 px-6 py-14 text-center">
                <SchoolIcon size={26} aria-hidden="true" className="mx-auto text-slate-400" />
                <p className="mt-3 text-sm font-semibold text-slate-700">No schools to show yet</p>
                <p className="mt-1 text-xs text-slate-500">Active schools appear here automatically; a school can hide its page in Settings.</p>
                <Link
                  to="/onboard"
                  className="mt-5 inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                >
                  Are you a school? Get started on Msingi <ArrowRight size={14} aria-hidden="true" />
                </Link>
              </div>
            )
          ) : (
            <>
              <ul className="grid grid-cols-1 gap-5 sm:grid-cols-2 md:gap-6 lg:grid-cols-3">
                {schools.map((school) => (
                  <li key={school.slug} className="h-full">
                    <SchoolCard school={school} />
                  </li>
                ))}
              </ul>

              {pages > 1 && (
                <nav aria-label="Schools pagination" className="mt-10 flex items-center justify-center gap-4">
                  <button
                    type="button"
                    aria-label="Previous page"
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    disabled={page <= 1}
                    className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                  >
                    <ChevronLeft size={15} aria-hidden="true" /> Previous
                  </button>
                  <span className="text-sm text-slate-500" aria-live="polite">Page {page} of {pages}</span>
                  <button
                    type="button"
                    aria-label="Next page"
                    onClick={() => setPage((p) => Math.min(pages, p + 1))}
                    disabled={page >= pages}
                    className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                  >
                    Next <ChevronRight size={15} aria-hidden="true" />
                  </button>
                </nav>
              )}
            </>
          )}

          {/* ── Bottom CTA band ──────────────────────────────── */}
          <div className="mt-14 overflow-hidden rounded-3xl bg-gradient-to-br from-slate-950 via-slate-900 to-indigo-950 px-6 py-10 sm:px-10 md:mt-16 md:py-12">
            <div className="flex flex-col items-start justify-between gap-6 md:flex-row md:items-center">
              <div className="max-w-xl">
                <h2 className="font-['Crimson_Pro'] text-2xl font-bold tracking-tight text-white md:text-3xl">
                  Run a school? Give parents a page they can find.
                </h2>
                <p className="mt-2 text-sm leading-relaxed text-slate-300">
                  Publish your school’s page on Msingi, take enquiries online, and keep every
                  family conversation in one place.
                </p>
              </div>
              <div className="flex w-full flex-wrap gap-3 sm:w-auto">
                <Link
                  to="/onboard"
                  className="inline-flex flex-1 items-center justify-center rounded-xl bg-white px-5 py-2.5 text-sm font-semibold text-slate-900 transition hover:bg-slate-100 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-white sm:flex-none"
                >
                  Get started
                </Link>
                <Link
                  to="/contact"
                  className="inline-flex flex-1 items-center justify-center rounded-xl border border-white/30 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-white/10 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-white sm:flex-none"
                >
                  Book a demo
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>

      <PublicFooter />
    </div>
  );
}
