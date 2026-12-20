/* ============================================================
   Public school landing page — /schools/:slug

   One school's own branded page: a two-column hero (identity + a
   "School at a glance" card), then About/Classes beside a sticky
   Enquire + Contact card. Deliberately standalone (no AppShell) like
   EnquiryPage, because visitors here are prospective parents, not
   signed-in staff.

   Every active school resolves by default (Settings → Public School
   Page is on unless the school opts out); everything else is the same
   generic 404, so the page never reveals whether a slug exists but is
   merely hidden.
   ============================================================ */
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Helmet } from 'react-helmet-async';
import {
  AlertCircle, ArrowLeft, ArrowRight, Globe, Info, MapPin, Phone,
} from 'lucide-react';
import { publicApi } from '@/api/client.js';
import { curriculumLabel } from '@/utils/curriculum.js';

function schoolInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'S';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function typeLabel(type) {
  if (!type) return '';
  const words = String(type).replace(/[_-]+/g, ' ').trim();
  if (!words) return '';
  const label = words.charAt(0).toUpperCase() + words.slice(1);
  return /school/i.test(label) ? label : `${label} school`;
}

/* Only a real http(s) URL may become a link (or href) on this page. */
function safeHttpUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function telHref(phone) {
  const cleaned = String(phone || '').replace(/[^\d+]/g, '');
  return cleaned ? `tel:${cleaned}` : null;
}

/* Logo with initials fallback on a broken image URL. */
function SchoolLogo({ school, className = 'h-24 w-24 text-2xl' }) {
  const [broken, setBroken] = useState(false);
  if (school.logoUrl && !broken) {
    return (
      <img
        src={school.logoUrl}
        alt={`${school.name} logo`}
        className={`${className} shrink-0 rounded-2xl bg-slate-100 object-cover`}
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`${className} flex shrink-0 items-center justify-center rounded-2xl bg-slate-100 font-bold text-slate-600`}
    >
      {schoolInitials(school.name)}
    </span>
  );
}

function TopBar() {
  return (
    <header className="border-b border-slate-200 bg-white/90 backdrop-blur">
      <nav aria-label="School page" className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-6 py-3.5 lg:px-8">
        <Link
          to="/schools"
          className="flex items-center gap-2 text-sm font-bold tracking-tight text-slate-900 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
        >
          <span aria-hidden="true" className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-xs font-bold text-white">
            M
          </span>
          Msingi Schools
        </Link>
        <Link
          to="/schools"
          className="text-sm font-medium text-slate-600 transition-colors hover:text-slate-900 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
        >
          All schools
        </Link>
      </nav>
    </header>
  );
}

function Footer() {
  return (
    <footer className="border-t border-slate-200 bg-white">
      <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-2 px-6 py-6 text-xs text-slate-500 sm:flex-row lg:px-8">
        <Link
          to="/schools"
          className="font-medium text-slate-600 hover:text-slate-900 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
        >
          ← All schools
        </Link>
        <p>
          Powered by{' '}
          <Link
            to="/"
            className="font-semibold text-slate-600 hover:text-slate-900 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
          >
            Msingi
          </Link>
        </p>
      </div>
    </footer>
  );
}

function LoadingState() {
  return (
    <div role="status" aria-live="polite" className="mx-auto max-w-6xl px-6 py-12 lg:px-8">
      <span className="sr-only">Loading school</span>
      <div aria-hidden="true" className="animate-pulse space-y-8">
        <div className="h-3 w-24 rounded bg-slate-100" />
        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="space-y-4">
            <div className="h-10 w-3/4 rounded bg-slate-200" />
            <div className="h-4 w-1/2 rounded bg-slate-100" />
            <div className="h-4 w-1/3 rounded bg-slate-100" />
            <div className="mt-8 h-11 w-40 rounded-xl bg-slate-200" />
          </div>
          <div className="h-56 rounded-2xl border border-slate-200 bg-white" />
        </div>
        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_360px]">
          <div className="space-y-3">
            <div className="h-4 w-1/3 rounded bg-slate-200" />
            <div className="h-3 w-full rounded bg-slate-100" />
            <div className="h-3 w-5/6 rounded bg-slate-100" />
            <div className="h-3 w-2/3 rounded bg-slate-100" />
          </div>
          <div className="h-40 rounded-2xl border border-slate-200 bg-white" />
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
          className="mt-6 inline-flex items-center gap-2 rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-slate-900"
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
          className="mt-6 inline-flex items-center gap-2 rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-slate-900"
        >
          Retry
        </button>
      </div>
    </div>
  );
}

export default function PublicSchoolPage() {
  const { slug } = useParams();
  const [data, setData]     = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]   = useState(null);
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

  const settled   = loadedSlug === slug;
  const displayLoading = loading || !settled;
  // Anything that is not a plain object is treated as "no school" rather
  // than crashing the render below.
  const rawSchool = settled && data?.school && typeof data.school === 'object' && !Array.isArray(data.school)
    ? data.school
    : null;
  const notFound  = settled && (error?.status === 404 || error?.code === 'NOT_FOUND');

  if (rawSchool) {
    // Every field the render below reads is normalised to the type it
    // expects: a malformed API payload must degrade to a plain page, not
    // an "Objects are not valid as a React child" crash.
    const asText = (v) => (typeof v === 'string' ? v : '');
    const school = {
      ...rawSchool,
      slug:       asText(rawSchool.slug) || String(slug || ''),
      name:       asText(rawSchool.name).trim() || 'School',
      shortName:  asText(rawSchool.shortName),
      tagline:    asText(rawSchool.tagline),
      about:      asText(rawSchool.about),
      address:    asText(rawSchool.address),
      phone:      asText(rawSchool.phone),
      logoUrl:    asText(rawSchool.logoUrl),
      faviconUrl: asText(rawSchool.faviconUrl),
      primaryColor: asText(rawSchool.primaryColor) || '#4f46e5',
      accentColor:  asText(rawSchool.accentColor) || '#7c3aed',
      city:       asText(rawSchool.city),
      country:    asText(rawSchool.country),
      schoolType: asText(rawSchool.schoolType),
    };
    const classes = Array.isArray(data?.classes)
      ? data.classes.filter((c) => c && typeof c === 'object' && !Array.isArray(c)
        && typeof c.name === 'string' && c.name.trim())
      : [];
    const curriculum = Array.isArray(rawSchool.curriculum)
      ? rawSchool.curriculum.filter((c) => typeof c === 'string' && c.trim()).slice(0, 6)
      : [];
    const enquiryEnabled = data?.enquiryEnabled === true;
    const location  = [school.city, school.country].filter(Boolean).join(', ') || school.address;
    const website   = safeHttpUrl(rawSchool.website);
    const phoneHref = telHref(school.phone);
    const type      = typeLabel(school.schoolType);
    const description = (school.about || school.tagline || `${school.name} on Msingi.`)
      .replace(/\s+/g, ' ')
      .slice(0, 160);
    const hasContact = Boolean(school.address || (school.phone && phoneHref) || website);

    return (
      <div className="flex min-h-screen flex-col bg-white text-slate-900 antialiased">
        <Helmet prioritizeSeoTags>
          <title>{`${school.name} | Msingi`}</title>
          <meta name="description" content={description} />
          <link rel="canonical" href={`${window.location.origin}/schools/${school.slug}`} />
          <meta property="og:type" content="website" />
          <meta property="og:title" content={`${school.name} | Msingi`} />
          <meta property="og:description" content={description} />
          <meta property="og:url" content={`${window.location.origin}/schools/${school.slug}`} />
          <meta name="twitter:card" content="summary" />
          <meta name="twitter:title" content={`${school.name} | Msingi`} />
          <meta name="twitter:description" content={description} />
        </Helmet>

        <TopBar />

        <main className="flex-1">
          {/* Decorative brand strip only; all text keeps the slate palette. */}
          <div aria-hidden="true" className="h-1 w-full" style={{ backgroundColor: school.primaryColor }} />

          {/* ── Hero ─────────────────────────────────────────── */}
          <section className="border-b border-slate-200 bg-slate-50">
            <div className="mx-auto max-w-6xl px-6 py-10 md:py-14 lg:px-8">
              <Link
                to="/schools"
                className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-500 transition-colors hover:text-slate-900 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
              >
                <ArrowLeft size={14} aria-hidden="true" /> All schools
              </Link>

              <div className="mt-6 grid items-start gap-10 lg:grid-cols-[minmax(0,1fr)_320px]">
                <div className="min-w-0">
                  <h1 className="font-['Crimson_Pro'] text-4xl font-bold leading-[1.08] tracking-tight text-slate-900 sm:text-5xl">
                    {school.name}
                  </h1>
                  {school.tagline && <p className="mt-3 text-lg text-slate-600">{school.tagline}</p>}

                  {(location || type) && (
                    <div className="mt-4 flex flex-wrap items-center gap-2 text-sm text-slate-500">
                      {location && (
                        <span className="inline-flex items-center gap-1.5">
                          <MapPin size={14} aria-hidden="true" /> {location}
                        </span>
                      )}
                      {type && (
                        <span className="rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-xs font-medium text-slate-600">
                          {type}
                        </span>
                      )}
                    </div>
                  )}

                  <div className="mt-7">
                    {enquiryEnabled ? (
                      <>
                        <Link
                          to={`/enquire/${school.slug}`}
                          className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-6 py-3 text-sm font-semibold text-white transition hover:bg-indigo-700 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                        >
                          Enquire now <ArrowRight size={15} aria-hidden="true" />
                        </Link>
                        <p className="mt-2 text-xs text-slate-500">
                          Tell the school about your child and the class you’re interested in.
                        </p>
                      </>
                    ) : (
                      <p className="inline-flex items-start gap-2 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600">
                        <Info size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-slate-500" />
                        Online enquiries aren’t open for this school yet.
                      </p>
                    )}
                  </div>
                </div>

                {/* ── School at a glance ─────────────────────── */}
                <aside
                  aria-labelledby="glance-heading"
                  className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"
                >
                  <h2 id="glance-heading" className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    School at a glance
                  </h2>
                  <div className="mt-4 flex items-center gap-4">
                    <SchoolLogo school={school} />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-slate-900">{school.name}</p>
                      {location && (
                        <p className="mt-0.5 flex items-center gap-1 text-xs text-slate-500">
                          <MapPin size={12} aria-hidden="true" className="shrink-0" />
                          <span className="truncate">{location}</span>
                        </p>
                      )}
                    </div>
                  </div>
                  <dl className="mt-5 space-y-2.5 border-t border-slate-100 pt-4 text-sm">
                    {type && (
                      <div className="flex items-baseline justify-between gap-3">
                        <dt className="text-slate-500">School type</dt>
                        <dd className="text-right font-medium text-slate-700">{type}</dd>
                      </div>
                    )}
                    {classes.length > 0 && (
                      <div className="flex items-baseline justify-between gap-3">
                        <dt className="text-slate-500">Classes</dt>
                        <dd className="font-medium text-slate-700">{classes.length}</dd>
                      </div>
                    )}
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="text-slate-500">Enquiries</dt>
                      <dd className={`font-medium ${enquiryEnabled ? 'text-emerald-700' : 'text-slate-700'}`}>
                        {enquiryEnabled ? 'Open online' : 'Not open online'}
                      </dd>
                    </div>
                  </dl>
                  {curriculum.length > 0 && (
                    <div className="mt-5 border-t border-slate-100 pt-4">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Curriculum</p>
                      <ul className="mt-2 flex flex-wrap gap-1.5">
                        {curriculum.map((code) => (
                          <li
                            key={code}
                            className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-600"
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

          {/* ── Content + sidebar ────────────────────────────── */}
          <div className="mx-auto grid max-w-6xl gap-10 px-6 py-12 lg:grid-cols-[minmax(0,1fr)_360px] lg:px-8">
            {/* On mobile the enquire/contact card comes right after the
                hero; on desktop it is the sticky right rail. */}
            <div className="order-2 min-w-0 space-y-10 lg:order-1">
              {school.about && (
                <section aria-labelledby="about-heading">
                  <h2 id="about-heading" className="font-['Crimson_Pro'] text-2xl font-bold tracking-tight text-slate-900">
                    About {school.name}
                  </h2>
                  <p className="mt-3 max-w-prose whitespace-pre-line text-sm leading-relaxed text-slate-600">
                    {school.about}
                  </p>
                </section>
              )}

              {classes.length > 0 && (
                <section aria-labelledby="classes-heading">
                  <h2 id="classes-heading" className="font-['Crimson_Pro'] text-2xl font-bold tracking-tight text-slate-900">
                    Classes
                  </h2>
                  <p className="mt-1 text-sm text-slate-500">Classes offered at this school.</p>
                  <ul className="mt-3 flex flex-wrap gap-2">
                    {classes.map((c) => (
                      <li
                        key={c.id || c.name}
                        className="max-w-full break-words rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-600"
                      >
                        {c.name}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>

            <aside className="order-1 space-y-6 self-start lg:order-2 lg:sticky lg:top-24">
              {/* ── Enquire ─────────────────────────────────── */}
              <div className="rounded-2xl border border-indigo-100 bg-white p-6 shadow-sm">
                <h2 className="text-base font-bold text-slate-900">Enquire</h2>
                {enquiryEnabled ? (
                  <>
                    <p className="mt-1 text-sm leading-relaxed text-slate-500">
                      Tell the school about your child and the class you’re interested in.
                    </p>
                    <Link
                      to={`/enquire/${school.slug}`}
                      className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-5 py-3 text-sm font-semibold text-white transition hover:bg-indigo-700 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                    >
                      Enquire now <ArrowRight size={15} aria-hidden="true" />
                    </Link>
                    <p className="mt-2 text-center text-[11px] text-slate-500">
                      No account needed — takes about a minute
                    </p>
                  </>
                ) : (
                  <p className="mt-2 flex items-start gap-2 text-sm leading-relaxed text-slate-600">
                    <Info size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-slate-500" />
                    Online enquiries aren’t open for this school yet.
                  </p>
                )}
              </div>

              {/* ── Contact ─────────────────────────────────── */}
              <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
                <h2 className="text-base font-bold text-slate-900">Contact the school</h2>
                {hasContact ? (
                  <ul className="mt-4 space-y-3 text-sm text-slate-600">
                    {school.address && (
                      <li className="flex items-start gap-2">
                        <MapPin size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-slate-500" />
                        <span>{school.address}</span>
                      </li>
                    )}
                    {school.phone && phoneHref && (
                      <li className="flex items-start gap-2">
                        <Phone size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-slate-500" />
                        <a
                          href={phoneHref}
                          className="hover:text-slate-900 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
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
                          className="break-all hover:text-slate-900 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
                        >
                          {website.hostname.replace(/^www\./, '')}
                        </a>
                      </li>
                    )}
                  </ul>
                ) : (
                  <p className="mt-2 text-sm leading-relaxed text-slate-500">
                    This school hasn’t shared contact details here yet.
                    {enquiryEnabled ? ' The enquiry form above reaches them directly.' : ''}
                  </p>
                )}
              </div>
            </aside>
          </div>
        </main>

        <Footer />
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
      <TopBar />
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
      <Footer />
    </div>
  );
}
