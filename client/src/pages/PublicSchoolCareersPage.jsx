/* ============================================================
   Public school careers index — /schools/:slug/careers

   The Careers section of a school's public website. Standalone
   (no AppShell), wrapped in the shared SchoolSiteNav / footer so it
   reads as part of the same site as /schools/:slug and
   /careers/:schoolSlug/:token.

   Data: GET /api/public/schools/:slug (profile + enquiry flag) and
   GET /api/public/schools/:slug/careers (branding + open vacancies).
   Both use the same generic 404 for unknown/hidden/demo schools. If
   the school has HR switched off the endpoint still succeeds with
   careersEnabled:false and this page shows an empty state.
   ============================================================ */
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Helmet } from 'react-helmet-async';
import {
  AlertCircle, ArrowLeft, ArrowRight, Briefcase,
} from 'lucide-react';
import { publicApi } from '@/api/client.js';
import { normalisePublicBanner } from '@/utils/publicBanner.js';
import {
  SchoolSiteNav, SchoolSiteFooter, SchoolJobCard, normaliseSiteSchool,
} from '@/components/school/SchoolSiteChrome.jsx';
import { SchoolBannerBackground } from '@/components/school/SchoolPageBanner.jsx';

const FOCUS = 'focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600';
const FOCUS_DARK = 'focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-white';
const BTN_PRIMARY = `inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-indigo-600 px-5 py-3 text-sm font-semibold text-white transition hover:bg-indigo-700 ${FOCUS}`;
const BTN_SECONDARY = `inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-5 py-3 text-sm font-semibold text-slate-800 transition hover:border-slate-400 hover:bg-slate-50 ${FOCUS}`;

function LoadingState() {
  return (
    <div role="status" aria-live="polite" className="mx-auto max-w-6xl px-5 py-12 sm:px-6 lg:px-8">
      <span className="sr-only">Loading school careers</span>
      <div aria-hidden="true" className="animate-pulse space-y-8">
        <div className="h-3 w-32 rounded bg-slate-100" />
        <div className="space-y-3">
          <div className="h-10 w-2/3 rounded bg-slate-200" />
          <div className="h-4 w-1/2 rounded bg-slate-100" />
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="h-44 rounded-2xl border border-slate-200 bg-white" />
          <div className="h-44 rounded-2xl border border-slate-200 bg-white" />
        </div>
      </div>
    </div>
  );
}

function NotAvailable() {
  return (
    <div className="mx-auto max-w-md px-6 py-20 text-center">
      <Helmet>
        <title>School page not available | Msingi</title>
        <meta name="robots" content="noindex" />
      </Helmet>
      <div className="rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
        <AlertCircle size={30} aria-hidden="true" className="mx-auto text-amber-500" />
        <h1 className="mt-3 text-xl font-bold text-slate-900">School page not available</h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-500">
          This school hasn’t published a public page, or the link is out of date.
        </p>
        <Link
          to="/schools"
          className={`mt-6 inline-flex items-center gap-2 rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 ${FOCUS}`}
        >
          Browse all schools <ArrowRight size={15} aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}

function ErrorState({ message, onRetry }) {
  return (
    <div role="alert" className="mx-auto max-w-md px-6 py-20 text-center">
      <div className="rounded-2xl border border-red-200 bg-red-50 p-8">
        <AlertCircle size={30} aria-hidden="true" className="mx-auto text-red-500" />
        <h1 className="mt-3 text-xl font-bold text-slate-900">Something went wrong</h1>
        <p className="mt-2 text-sm leading-relaxed text-red-700">{message}</p>
        <button type="button" onClick={onRetry} className={`mt-6 inline-flex items-center gap-2 rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 ${FOCUS}`}>
          Retry
        </button>
      </div>
    </div>
  );
}

export default function PublicSchoolCareersPage() {
  const { slug } = useParams();
  const [data, setData]             = useState(null);
  const [loading, setLoading]       = useState(true);
  const [error, setError]           = useState(null);
  const [loadedSlug, setLoadedSlug] = useState(null);
  const [retryKey, setRetryKey]     = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setData(null);
    setLoadedSlug(null);

    Promise.all([publicApi.schoolProfile(slug), publicApi.schoolCareers(slug)])
      .then(([profile, careers]) => {
        if (alive) { setData({ profile, careers }); setLoadedSlug(slug); setLoading(false); }
      })
      .catch((err) => {
        if (alive) { setError(err); setLoadedSlug(slug); setLoading(false); }
      });
    return () => { alive = false; };
  }, [slug, retryKey]);

  const settled = loadedSlug === slug;
  const displayLoading = loading || !settled;
  const profile = settled && data?.profile && typeof data.profile === 'object' ? data.profile : null;
  const careers = settled && data?.careers && typeof data.careers === 'object' ? data.careers : null;
  const rawSchool = settled && profile?.school && typeof profile.school === 'object' && !Array.isArray(profile.school)
    ? { ...(careers?.school && typeof careers.school === 'object' ? careers.school : {}), ...profile.school }
    : null;
  const notFound = settled && (error?.status === 404 || error?.code === 'NOT_FOUND');

  if (rawSchool) {
    const baseSchool = normaliseSiteSchool(rawSchool);
    const school = { ...baseSchool, slug: baseSchool.slug || String(slug || '') };
    const banner = normalisePublicBanner(rawSchool.banner);
    const basePath = `/schools/${encodeURIComponent(school.slug)}`;

    const enquiryEnabled = typeof careers?.enquiryEnabled === 'boolean'
      ? careers.enquiryEnabled
      : profile?.enquiryEnabled === true;
    const careersEnabled = careers?.careersEnabled !== false;
    const jobs = careersEnabled && Array.isArray(careers?.jobs)
      ? careers.jobs.filter((j) => j && typeof j === 'object' && !Array.isArray(j)
        && typeof j.token === 'string' && j.token
        && typeof j.title === 'string' && j.title)
      : [];

    const location = [school.city, school.country].filter(Boolean).join(', ');
    const title = `${school.name} Careers | Msingi`;
    const description = (
      jobs.length > 0
        ? `${jobs.length} open role${jobs.length === 1 ? '' : 's'} at ${school.name}${location ? ` in ${location}` : ''}. View vacancies and apply online.`
        : `Careers at ${school.name}${location ? ` in ${location}` : ''}. View open vacancies and apply online through Msingi.`
    ).slice(0, 160);
    const canonical = `${window.location.origin}${basePath}/careers`;

    return (
      <div className="flex min-h-screen flex-col bg-white text-slate-900 antialiased">
        <Helmet prioritizeSeoTags>
          <title>{title}</title>
          <meta name="description" content={description} />
          <link rel="canonical" href={canonical} />
          <meta name="theme-color" content={school.primaryColor} />
          <meta property="og:type" content="website" />
          <meta property="og:title" content={title} />
          <meta property="og:description" content={description} />
          <meta property="og:url" content={canonical} />
          <meta name="twitter:card" content="summary" />
          <meta name="twitter:title" content={title} />
          <meta name="twitter:description" content={description} />
        </Helmet>

        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-lg focus:bg-white focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-slate-900 focus:shadow-lg focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-indigo-600"
        >
          Skip to main content
        </a>

        <SchoolSiteNav school={school} enquiryEnabled={enquiryEnabled} active="careers" />

        <main id="main-content" className="flex-1">
          <section aria-labelledby="careers-hero-heading" className="relative isolate overflow-hidden">
            <SchoolBannerBackground banner={banner} school={school} />
            <div className="relative z-10 mx-auto max-w-6xl px-5 py-8 sm:px-6 sm:py-12 lg:px-8">
              <Link
                to={basePath}
                className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-full border border-white/25 bg-slate-950/35 px-3.5 py-1.5 text-sm font-medium text-white backdrop-blur-sm transition-colors hover:border-white/45 hover:bg-slate-950/55 ${FOCUS_DARK}`}
              >
                <ArrowLeft size={14} aria-hidden="true" /> Back to {school.name}
              </Link>
              <div className="mt-5 max-w-2xl">
                <h1 id="careers-hero-heading" className="break-words text-balance font-['Crimson_Pro'] text-4xl font-bold leading-[1.08] tracking-tight text-white sm:text-5xl">
                  Careers at {school.name}
                </h1>
                <p className="mt-3 text-pretty text-base leading-relaxed text-slate-100">
                  Find out about working at {school.name} and how to apply online.
                </p>
              </div>
            </div>
          </section>

          <div className="mx-auto max-w-6xl px-5 py-10 sm:px-6 lg:px-8">
            {!careersEnabled || jobs.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 bg-slate-50 p-8 text-center">
                <Briefcase size={30} aria-hidden="true" className="mx-auto text-slate-400" />
                <h2 className="mt-3 text-lg font-bold text-slate-900">
                  {careersEnabled ? 'No open roles right now' : 'Careers are not open right now'}
                </h2>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                  <Link to={basePath} className={BTN_SECONDARY}>
                    <ArrowLeft size={15} aria-hidden="true" /> Back to {school.name}
                  </Link>
                  {enquiryEnabled && (
                    <Link to={`/enquire/${encodeURIComponent(school.slug)}`} className={BTN_PRIMARY}>
                      Enquire now <ArrowRight size={15} aria-hidden="true" />
                    </Link>
                  )}
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="font-['Crimson_Pro'] text-2xl font-bold tracking-tight text-slate-900">
                    Open vacancies
                  </h2>
                  <p className="text-sm text-slate-500">
                    {jobs.length} open role{jobs.length === 1 ? '' : 's'}
                  </p>
                </div>
                <div className={jobs.length === 1 ? 'mt-5 grid max-w-xl gap-4' : 'mt-5 grid gap-4 md:grid-cols-2'}>
                  {jobs.map((job) => (
                    <SchoolJobCard
                      key={job.token}
                      job={job}
                      schoolSlug={school.slug}
                      ctaLabel="View role & apply"
                    />
                  ))}
                </div>
                <p className="mt-6 text-xs leading-relaxed text-slate-500">
                  Applications go directly to {school.name}’s hiring team through Msingi.
                  No account is needed to apply.
                </p>
              </>
            )}
          </div>
        </main>

        <SchoolSiteFooter school={school} enquiryEnabled={enquiryEnabled} />
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-white text-slate-900 antialiased">
      {displayLoading ? (
        <Helmet>
          <title>Loading school careers | Msingi</title>
          <meta name="robots" content="noindex" />
        </Helmet>
      ) : !notFound && (
        <Helmet>
          <title>School careers | Msingi</title>
          <meta name="robots" content="noindex" />
        </Helmet>
      )}
      <header className="border-b border-slate-200 bg-white">
        <nav aria-label="Msingi schools" className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-5 py-3.5 sm:px-6 lg:px-8">
          <Link to="/schools" className={`flex items-center gap-2 rounded text-sm font-bold tracking-tight text-slate-900 ${FOCUS}`}>
            <span aria-hidden="true" className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-xs font-bold text-white">M</span>
            Msingi Schools
          </Link>
          <Link to="/schools" className={`rounded text-sm font-medium text-slate-600 transition-colors hover:text-slate-900 ${FOCUS}`}>
            All schools
          </Link>
        </nav>
      </header>
      <main className="flex-1">
        {displayLoading ? (
          <LoadingState />
        ) : notFound ? (
          <NotAvailable />
        ) : (
          <ErrorState
            message={error?.status ? error.message : 'We couldn’t load this school’s careers page. Please try again.'}
            onRetry={() => setRetryKey((k) => k + 1)}
          />
        )}
      </main>
      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-2 px-5 py-6 text-xs text-slate-500 sm:flex-row sm:px-6 lg:px-8">
          <Link to="/schools" className={`rounded font-medium text-slate-600 hover:text-slate-900 ${FOCUS}`}>← All schools</Link>
          <p>
            Powered by{' '}
            <Link to="/" className={`rounded font-semibold text-slate-600 hover:text-slate-900 ${FOCUS}`}>Msingi</Link>
          </p>
        </div>
      </footer>
    </div>
  );
}
