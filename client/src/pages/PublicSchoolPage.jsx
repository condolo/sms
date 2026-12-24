/* ============================================================
   Public school landing page — /schools/:slug

   The school's own mini-website: shared school-site nav + footer
   (client/src/components/school/SchoolSiteChrome.jsx), a branded hero
   with the "School at a glance" card, then About / Classes / Careers
   preview / Contact + Enquire sections. Deliberately standalone (no
   AppShell) like EnquiryPage, because visitors here are prospective
   parents, not signed-in staff.

   Every active school resolves by default (Settings → Public School
   Page is on unless the school opts out); everything else is the same
   generic 404, so the page never reveals whether a slug exists but is
   merely hidden. The careers preview is fetched separately so a careers
   outage never takes the school page down.
   ============================================================ */
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Helmet } from 'react-helmet-async';
import {
  AlertCircle, ArrowLeft, ArrowRight, Globe, Info, MapPin, Phone,
} from 'lucide-react';
import { publicApi } from '@/api/client.js';
import { curriculumLabel } from '@/utils/curriculum.js';
import {
  SchoolSiteNav, SchoolSiteFooter, SchoolJobCard,
  normaliseSiteSchool, schoolInitials, safeHttpUrl, telHref,
  useSchoolHashScroll,
} from '@/components/school/SchoolSiteChrome.jsx';

const FOCUS = 'focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600';

function typeLabel(type) {
  if (!type) return '';
  const words = String(type).replace(/[_-]+/g, ' ').trim();
  if (!words) return '';
  const label = words.charAt(0).toUpperCase() + words.slice(1);
  return /school/i.test(label) ? label : `${label} school`;
}

function HeroLogo({ school }) {
  const [broken, setBroken] = useState(false);
  if (school.logoUrl && !broken) {
    return (
      <img
        src={school.logoUrl}
        alt=""
        aria-hidden="true"
        className="h-20 w-20 shrink-0 rounded-2xl bg-slate-100 object-cover shadow-sm sm:h-24 sm:w-24"
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="flex h-20 w-20 shrink-0 items-center justify-center rounded-2xl bg-slate-900 text-2xl font-bold text-white shadow-sm sm:h-24 sm:w-24"
    >
      {schoolInitials(school.shortName || school.name)}
    </span>
  );
}

function LoadingState() {
  return (
    <div role="status" aria-live="polite" className="mx-auto max-w-6xl px-5 py-12 sm:px-6 lg:px-8">
      <span className="sr-only">Loading school</span>
      <div aria-hidden="true" className="animate-pulse space-y-8">
        <div className="h-3 w-24 rounded bg-slate-100" />
        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="space-y-4">
            <div className="h-20 w-20 rounded-2xl bg-slate-200" />
            <div className="h-10 w-3/4 rounded bg-slate-200" />
            <div className="h-4 w-1/2 rounded bg-slate-100" />
            <div className="h-4 w-1/3 rounded bg-slate-100" />
            <div className="mt-8 h-11 w-40 rounded-xl bg-slate-200" />
          </div>
          <div className="h-64 rounded-2xl border border-slate-200 bg-white" />
        </div>
        <div className="space-y-3">
          <div className="h-4 w-1/3 rounded bg-slate-200" />
          <div className="h-3 w-full rounded bg-slate-100" />
          <div className="h-3 w-5/6 rounded bg-slate-100" />
          <div className="h-3 w-2/3 rounded bg-slate-100" />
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
        <button
          type="button"
          onClick={onRetry}
          className={`mt-6 inline-flex items-center gap-2 rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 ${FOCUS}`}
        >
          Retry
        </button>
      </div>
    </div>
  );
}

export default function PublicSchoolPage() {
  const { slug } = useParams();
  const [data, setData]       = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState(null);
  const [careers, setCareers] = useState(null);
  const [careersSlug, setCareersSlug] = useState(null);
  const [careersError, setCareersError] = useState(false);
  const [careersRetryKey, setCareersRetryKey] = useState(0);
  // Which slug the current data/error belongs to. Without it, changing the
  // URL from /schools/a to /schools/b paints one frame of A's page at B's
  // address (and A's canonical/CTA) before this effect clears it.
  const [loadedSlug, setLoadedSlug] = useState(null);
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setData(null);
    setLoadedSlug(null);

    publicApi.schoolProfile(slug)
      .then((d) => { if (alive) { setData(d); setLoadedSlug(slug); setLoading(false); } })
      .catch((err) => { if (alive) { setError(err); setLoadedSlug(slug); setLoading(false); } });

    return () => { alive = false; };
  }, [slug, retryKey]);

  // Careers preview is fetched independently: a failure shows the friendly
  // unavailable state (with a retry) instead of hiding the school page or
  // looking like it is still loading forever.
  useEffect(() => {
    let alive = true;
    setCareers(null);
    setCareersSlug(null);
    setCareersError(false);

    publicApi.schoolCareers(slug)
      .then((c) => { if (alive) { setCareers(c); setCareersSlug(slug); setCareersError(false); } })
      .catch(() => { if (alive) { setCareers(null); setCareersSlug(slug); setCareersError(true); } });

    return () => { alive = false; };
  }, [slug, retryKey, careersRetryKey]);

  const settled   = loadedSlug === slug;
  const displayLoading = loading || !settled;
  // Anything that is not a plain object is treated as "no school" rather
  // than crashing the render below.
  const rawSchool = settled && data?.school && typeof data.school === 'object' && !Array.isArray(data.school)
    ? data.school
    : null;
  const notFound  = settled && (error?.status === 404 || error?.code === 'NOT_FOUND');

  useSchoolHashScroll(Boolean(rawSchool));

  if (rawSchool) {
    // Every field the render below reads is normalised to the type it
    // expects: a malformed API payload must degrade to a plain page, not
    // an "Objects are not valid as a React child" crash.
    const base = normaliseSiteSchool(rawSchool);
    const school = {
      ...base,
      slug: base.slug || String(slug || ''),
      about: typeof rawSchool.about === 'string' ? rawSchool.about : '',
      schoolType: typeof rawSchool.schoolType === 'string' ? rawSchool.schoolType : '',
      curriculum: Array.isArray(rawSchool.curriculum)
        ? rawSchool.curriculum.filter((c) => typeof c === 'string' && c.trim()).slice(0, 6)
        : [],
    };
    const classes = Array.isArray(data?.classes)
      ? data.classes.filter((c) => c && typeof c === 'object' && !Array.isArray(c)
        && typeof c.name === 'string' && c.name.trim())
      : [];
    const enquiryEnabled = data?.enquiryEnabled === true;

    const careersSettled = careersSlug === slug;
    const careersLoading = !careersSettled;
    const careersFailed = careersSettled && careersError;
    const careersData = careersSettled && !careersError
      && careers && typeof careers === 'object' && !Array.isArray(careers)
      ? careers
      : null;
    const jobs = Array.isArray(careersData?.jobs)
      ? careersData.jobs.filter((j) => j && typeof j === 'object' && !Array.isArray(j)
        && typeof j.token === 'string' && j.token && typeof j.title === 'string' && j.title)
      : [];
    const careersDisabled = careersData?.careersEnabled === false;
    const openJobs = jobs.slice(0, 3);
    const openRolesCount = jobs.length;
    const previewGridCls = openJobs.length >= 3
      ? 'grid gap-4 md:grid-cols-3'
      : openJobs.length === 2
        ? 'grid gap-4 md:grid-cols-2'
        : 'grid max-w-xl gap-4';

    const location  = [school.city, school.country].filter(Boolean).join(', ') || school.address;
    const website   = safeHttpUrl(rawSchool.website);
    const phoneHref = telHref(school.phone);
    const type      = typeLabel(school.schoolType);
    const description = (school.about || school.tagline || `${school.name} on Msingi.`)
      .replace(/\s+/g, ' ')
      .slice(0, 160);
    const hasContact = Boolean(school.address || (school.phone && phoneHref) || website);
    const basePath = `/schools/${encodeURIComponent(school.slug)}`;

    return (
      <div className="flex min-h-screen flex-col bg-white text-slate-900 antialiased">
        <Helmet prioritizeSeoTags>
          <title>{`${school.name} | Msingi`}</title>
          <meta name="description" content={description} />
          <link rel="canonical" href={`${window.location.origin}${basePath}`} />
          <meta property="og:type" content="website" />
          <meta property="og:title" content={`${school.name} | Msingi`} />
          <meta property="og:description" content={description} />
          <meta property="og:url" content={`${window.location.origin}${basePath}`} />
          <meta name="twitter:card" content="summary" />
          <meta name="twitter:title" content={`${school.name} | Msingi`} />
          <meta name="twitter:description" content={description} />
        </Helmet>

        <SchoolSiteNav school={school} enquiryEnabled={enquiryEnabled} active="home" />

        <main className="flex-1">
          {/* ── Hero ─────────────────────────────────────────── */}
          <section className="border-b border-slate-200 bg-slate-50">
            <div className="mx-auto max-w-6xl px-5 py-8 sm:px-6 sm:py-12 lg:px-8">
              <Link
                to="/schools"
                className={`inline-flex min-h-[40px] items-center gap-1.5 rounded text-sm font-medium text-slate-500 transition-colors hover:text-slate-900 ${FOCUS}`}
              >
                <ArrowLeft size={14} aria-hidden="true" /> All schools
              </Link>

              <div className="mt-6 grid items-start gap-10 lg:grid-cols-[minmax(0,1fr)_320px]">
                <div className="min-w-0">
                  <HeroLogo school={school} />

                  <h1 className="mt-4 break-words font-['Crimson_Pro'] text-4xl font-bold leading-[1.08] tracking-tight text-slate-900 sm:text-5xl">
                    {school.name}
                  </h1>
                  {school.tagline && (
                    <p className="mt-3 break-words text-lg text-slate-600">{school.tagline}</p>
                  )}

                  {(location || type || school.curriculum.length > 0) && (
                    <div className="mt-4 flex flex-wrap items-center gap-2 text-sm text-slate-600">
                      {location && (
                        <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700">
                          <MapPin size={13} aria-hidden="true" className="shrink-0 text-slate-500" />
                          <span className="break-words">{location}</span>
                        </span>
                      )}
                      {type && (
                        <span className="rounded-full border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700">
                          {type}
                        </span>
                      )}
                      {school.curriculum.map((code) => (
                        <span
                          key={code}
                          className="rounded-full bg-slate-200/70 px-2.5 py-1 text-xs font-medium text-slate-700"
                        >
                          {curriculumLabel(code)}
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="mt-7 flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-start">
                    {enquiryEnabled ? (
                      <div>
                        <Link
                          to={`/enquire/${encodeURIComponent(school.slug)}`}
                          className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-indigo-600 px-6 py-3 text-sm font-semibold text-white transition hover:bg-indigo-700 ${FOCUS}`}
                        >
                          Enquire now <ArrowRight size={15} aria-hidden="true" />
                        </Link>
                        <p className="mt-2 text-xs text-slate-500">
                          Tell the school about your child and the class you’re interested in.
                        </p>
                      </div>
                    ) : (
                      <p className="inline-flex max-w-md items-start gap-2 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600">
                        <Info size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-slate-500" />
                        Online enquiries aren’t open for this school yet.
                      </p>
                    )}
                    {openRolesCount > 0 && (
                      <div>
                        <Link
                          to={`${basePath}/careers`}
                          className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-slate-300 bg-white px-5 py-3 text-sm font-semibold text-slate-800 transition hover:border-slate-400 hover:bg-slate-50 ${FOCUS}`}
                        >
                          View open careers
                          <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-xs font-bold text-indigo-800">
                            {openRolesCount}
                          </span>
                          <ArrowRight size={15} aria-hidden="true" />
                        </Link>
                        <p className="mt-2 text-xs text-slate-500">
                          {`${openRolesCount} open role${openRolesCount === 1 ? '' : 's'} at this school.`}
                        </p>
                      </div>
                    )}
                  </div>
                </div>

                {/* ── School at a glance ─────────────────────── */}
                <aside
                  aria-labelledby="glance-heading"
                  className="min-w-0 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"
                >
                  <h2 id="glance-heading" className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    School at a glance
                  </h2>
                  <dl className="mt-4 space-y-3 text-sm">
                    {location && (
                      <div className="flex items-start justify-between gap-3">
                        <dt className="shrink-0 text-slate-500">Location</dt>
                        <dd className="min-w-0 break-words text-right font-medium text-slate-800">{location}</dd>
                      </div>
                    )}
                    {type && (
                      <div className="flex items-start justify-between gap-3">
                        <dt className="shrink-0 text-slate-500">School type</dt>
                        <dd className="min-w-0 break-words text-right font-medium text-slate-800">{type}</dd>
                      </div>
                    )}
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-slate-500">Classes</dt>
                      <dd className="font-medium text-slate-800">{classes.length > 0 ? classes.length : 'Not listed'}</dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-slate-500">Open roles</dt>
                      <dd className="font-medium text-slate-800">
                        {careersLoading ? '…' : careersFailed ? '—' : openRolesCount}
                      </dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-slate-500">Enquiries</dt>
                      <dd className={`font-medium ${enquiryEnabled ? 'text-emerald-700' : 'text-slate-700'}`}>
                        {enquiryEnabled ? 'Open online' : 'Not open online'}
                      </dd>
                    </div>
                  </dl>
                  {school.curriculum.length > 0 && (
                    <div className="mt-5 border-t border-slate-100 pt-4">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Curriculum</p>
                      <ul className="mt-2 flex flex-wrap gap-1.5">
                        {school.curriculum.map((code) => (
                          <li
                            key={code}
                            className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-700"
                          >
                            {curriculumLabel(code)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </aside>
              </div>
            </div>
          </section>

          {/* ── Sections ─────────────────────────────────────── */}
          <div className="mx-auto max-w-6xl px-5 py-12 sm:px-6 lg:px-8">
            <div className="space-y-14">
              {/* About */}
              <section id="about" aria-labelledby="about-heading" className="scroll-mt-28">
                <h2 id="about-heading" className="font-['Crimson_Pro'] text-3xl font-bold tracking-tight text-slate-900">
                  About {school.name}
                </h2>
                {school.about ? (
                  <p className="mt-3 max-w-prose whitespace-pre-line break-words text-sm leading-relaxed text-slate-600 sm:text-base">
                    {school.about}
                  </p>
                ) : (
                  <p className="mt-3 max-w-prose text-sm leading-relaxed text-slate-600 sm:text-base">
                    Welcome to {school.name}.
                    {school.tagline ? ` ${school.tagline}` : ''}
                    {location ? ` We are located in ${location}.` : ''}
                    {' '}Contact the school to learn more about admissions, classes and school life.
                  </p>
                )}
              </section>

              {/* Classes */}
              <section id="classes" aria-labelledby="classes-heading" className="scroll-mt-28">
                <h2 id="classes-heading" className="font-['Crimson_Pro'] text-3xl font-bold tracking-tight text-slate-900">
                  Classes
                </h2>
                {classes.length > 0 ? (
                  <>
                    <p className="mt-2 text-sm text-slate-500">Classes offered at this school.</p>
                    <ul className="mt-4 flex flex-wrap gap-2">
                      {classes.map((c) => (
                        <li
                          key={c.id || c.name}
                          className="max-w-full break-words rounded-full border border-slate-200 bg-white px-3.5 py-1.5 text-sm font-medium text-slate-700"
                        >
                          {c.name}
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p className="mt-3 max-w-prose text-sm leading-relaxed text-slate-600">
                    Class listings aren’t published here yet — contact the school to ask which classes are on offer.
                  </p>
                )}
              </section>

              {/* Careers preview */}
              <section id="careers" aria-labelledby="careers-heading" className="scroll-mt-28">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div className="min-w-0">
                    <h2 id="careers-heading" className="font-['Crimson_Pro'] text-3xl font-bold tracking-tight text-slate-900">
                      Careers at {school.name}
                    </h2>
                    <p className="mt-2 text-sm text-slate-500">
                      Join our team — explore open roles and apply online.
                    </p>
                  </div>
                  <Link
                    to={`${basePath}/careers`}
                    className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-lg text-sm font-semibold text-indigo-700 transition hover:text-indigo-900 ${FOCUS}`}
                  >
                    View all careers <ArrowRight size={14} aria-hidden="true" />
                  </Link>
                </div>

                {careersLoading ? (
                  <div role="status" aria-live="polite" className="mt-5 rounded-2xl border border-dashed border-slate-300 bg-slate-50 p-6">
                    <p className="text-sm text-slate-600">Checking open roles…</p>
                  </div>
                ) : careersFailed ? (
                  <div className="mt-5 rounded-2xl border border-dashed border-slate-300 bg-slate-50 p-6">
                    <p className="text-sm text-slate-600">Careers couldn’t load right now — check back soon.</p>
                    <button
                      type="button"
                      onClick={() => setCareersRetryKey((k) => k + 1)}
                      className={`mt-3 inline-flex min-h-[40px] items-center rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-sm font-semibold text-slate-700 transition hover:bg-slate-100 ${FOCUS}`}
                    >
                      Try again
                    </button>
                  </div>
                ) : careersDisabled ? (
                  <div className="mt-5 rounded-2xl border border-slate-200 bg-slate-50 p-6">
                    <p className="text-sm text-slate-600">Careers are not open right now — check back soon.</p>
                  </div>
                ) : openJobs.length > 0 ? (
                  <div className={`mt-5 ${previewGridCls}`}>
                    {openJobs.map((job) => (
                      <SchoolJobCard
                        key={job.token}
                        job={job}
                        schoolSlug={school.slug}
                        ctaLabel="View role"
                      />
                    ))}
                  </div>
                ) : (
                  <div className="mt-5 rounded-2xl border border-dashed border-slate-300 bg-slate-50 p-6">
                    <p className="text-sm text-slate-600">No open roles right now — check back soon.</p>
                  </div>
                )}
              </section>

              {/* Contact + enquiry CTA */}
              <section id="contact" aria-labelledby="contact-heading" className="scroll-mt-28">
                <h2 id="contact-heading" className="font-['Crimson_Pro'] text-3xl font-bold tracking-tight text-slate-900">
                  Contact &amp; enquiries
                </h2>
                <div className="mt-5 grid gap-6 lg:grid-cols-2">
                  <div className="min-w-0 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
                    <h3 className="text-base font-bold text-slate-900">Contact the school</h3>
                    {hasContact ? (
                      <ul className="mt-4 space-y-3 text-sm text-slate-600">
                        {school.address && (
                          <li className="flex items-start gap-2">
                            <MapPin size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-slate-500" />
                            <span className="break-words">{school.address}</span>
                          </li>
                        )}
                        {school.phone && phoneHref && (
                          <li className="flex items-start gap-2">
                            <Phone size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-slate-500" />
                            <a
                              href={phoneHref}
                              className={`break-words rounded hover:text-slate-900 ${FOCUS}`}
                            >
                              {school.phone}
                            </a>
                          </li>
                        )}
                        {website && (
                          <li className="flex items-start gap-2">
                            <Globe size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-slate-500" />
                            <a
                              href={website.href}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={`break-all rounded hover:text-slate-900 ${FOCUS}`}
                            >
                              {website.hostname.replace(/^www\./, '')}
                            </a>
                          </li>
                        )}
                      </ul>
                    ) : (
                      <p className="mt-2 text-sm leading-relaxed text-slate-600">
                        This school hasn’t shared contact details here yet.
                      </p>
                    )}
                  </div>

                  <div className="min-w-0 rounded-2xl border border-indigo-100 bg-indigo-50/50 p-6 shadow-sm">
                    <h3 className="text-base font-bold text-slate-900">Questions about admissions?</h3>
                    {enquiryEnabled ? (
                      <>
                        <p className="mt-2 text-sm leading-relaxed text-slate-600">
                          Tell the school about your child and the class you’re interested in.
                          No account needed — takes about a minute.
                        </p>
                        <Link
                          to={`/enquire/${encodeURIComponent(school.slug)}`}
                          className={`mt-4 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-indigo-600 px-5 py-3 text-sm font-semibold text-white transition hover:bg-indigo-700 ${FOCUS}`}
                        >
                          Enquire now <ArrowRight size={15} aria-hidden="true" />
                        </Link>
                      </>
                    ) : (
                      <>
                        <p className="mt-2 text-sm leading-relaxed text-slate-600">
                          Online enquiries aren’t open for this school yet.
                        </p>
                        {hasContact && (
                          <p className="mt-2 text-sm leading-relaxed text-slate-600">
                            Use the school’s phone or website details to get in touch.
                          </p>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </section>
            </div>
          </div>
        </main>

        <SchoolSiteFooter school={school} enquiryEnabled={enquiryEnabled} />
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-white text-slate-900 antialiased">
      {!notFound && !displayLoading && (
        <Helmet>
          <title>School page | Msingi</title>
          <meta name="robots" content="noindex" />
        </Helmet>
      )}
      <header className="border-b border-slate-200 bg-white">
        <nav aria-label="Msingi schools" className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-5 py-3.5 sm:px-6 lg:px-8">
          <Link
            to="/schools"
            className={`flex items-center gap-2 rounded text-sm font-bold tracking-tight text-slate-900 ${FOCUS}`}
          >
            <span aria-hidden="true" className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-xs font-bold text-white">
              M
            </span>
            Msingi Schools
          </Link>
          <Link
            to="/schools"
            className={`rounded text-sm font-medium text-slate-600 transition-colors hover:text-slate-900 ${FOCUS}`}
          >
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
            message={error?.message || 'We couldn’t load this school’s page. Please try again.'}
            onRetry={() => setRetryKey((k) => k + 1)}
          />
        )}
      </main>
      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-2 px-5 py-6 text-xs text-slate-500 sm:flex-row sm:px-6 lg:px-8">
          <Link to="/schools" className={`rounded font-medium text-slate-600 hover:text-slate-900 ${FOCUS}`}>
            ← All schools
          </Link>
          <p>
            Powered by{' '}
            <Link to="/" className={`rounded font-semibold text-slate-600 hover:text-slate-900 ${FOCUS}`}>
              Msingi
            </Link>
          </p>
        </div>
      </footer>
    </div>
  );
}
