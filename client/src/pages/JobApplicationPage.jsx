/* ============================================================
   Public job application page — /careers/:schoolSlug/:token

   Standalone (no AppShell), branded by the school. Backed by
   GET/POST /api/public/jobs/:schoolSlug/:token. The applicant never
   sees their shortlist result: just a reference number.
   ============================================================ */
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Helmet } from 'react-helmet-async';
import {
  AlertCircle, Loader2, Send, CheckCircle2, MapPin, Briefcase,
  CalendarClock, Users, FileText, Upload, X, ArrowLeft,
} from 'lucide-react';
import { publicApi } from '@/api/client.js';
import {
  SchoolSiteNav, SchoolSiteFooter,
} from '@/components/school/SchoolSiteChrome.jsx';

const inputCls =
  'w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-indigo-700 focus:ring-2 focus:ring-indigo-700';
const labelCls = 'block text-xs font-semibold text-slate-500 uppercase tracking-wider mb-1.5';
const btnFocus = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-700';

const CONTRACT_LABEL = {
  full_time: 'Full time', part_time: 'Part time', supply: 'Supply / Relief', volunteer: 'Volunteer',
};
const MAX_RESUME_BYTES = 2 * 1024 * 1024;
const RESUME_TYPES = {
  'application/pdf': 'PDF',
  'application/msword': 'DOC',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
};

function resumeType(file) {
  if (RESUME_TYPES[file.type]) return file.type;
  const ext = (file.name || '').toLowerCase().split('.').pop();
  if (ext === 'pdf')  return 'application/pdf';
  if (ext === 'doc')  return 'application/msword';
  if (ext === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  return null;
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload  = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read the file.'));
    reader.readAsDataURL(file);
  });
}

function fmtDate(value) {
  if (!value) return null;
  const d = new Date(`${value}T12:00:00`);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function Chip({ children }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-xs font-medium text-slate-700">
      {children}
    </span>
  );
}

function humanize(value) {
  return String(value || '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase())
    .trim();
}

export default function JobApplicationPage() {
  const { schoolSlug, token } = useParams();
  // Identifies which vacancy the current route points at. Data/error from a
  // previous route must never render at the new params (not even one frame
  // before the effects below reset state), so rendering waits for loadedKey.
  const currentKey = `${schoolSlug || ''}/${token || ''}`;
  const [data, setData]       = useState(null);
  const [loadedKey, setLoadedKey] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null); // { status, message }
  // When a job link fails, the public school profile is looked up so the
  // unavailable page can still use the real school chrome and link back to a
  // page that exists; an unknown/demo/opted-out slug stays null.
  const [fallbackSchool, setFallbackSchool] = useState(null);
  const [fallbackEnquiry, setFallbackEnquiry] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted]   = useState(null); // { reference }
  const [error, setError]     = useState('');
  const [fieldErrors, setFieldErrors] = useState({});
  const [resume, setResume]   = useState(null); // { filename, mimeType, size, dataBase64 }
  const [resumeError, setResumeError] = useState('');
  const startedAt = useRef(Date.now());

  const [form, setForm] = useState({
    firstName: '', lastName: '', email: '', phone: '', coverLetter: '',
    answers: {}, website: '',
  });

  /* Switching to another vacancy (same mounted component, new params)
     must start from a clean form, not carry the previous job's answers,
     resume or success reference. */
  useEffect(() => {
    setData(null);
    setLoadedKey(null);
    setLoading(true);
    setLoadError(null);
    setFallbackSchool(null);
    setFallbackEnquiry(false);
    setSubmitted(null);
    setError('');
    setFieldErrors({});
    setResume(null);
    setResumeError('');
    setForm({ firstName: '', lastName: '', email: '', phone: '', coverLetter: '', answers: {}, website: '' });
    startedAt.current = Date.now();
  }, [schoolSlug, token]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError(null);
    setFallbackSchool(null);
    setFallbackEnquiry(false);

    (async () => {
      try {
        const payload = await publicApi.jobOpening(schoolSlug, token);
        if (!alive) return;
        setData(payload);
        setLoadedKey(currentKey);
        // Server-issued timestamp (the GET response's openedAt) echoed back as
        // startedAt. It is bot friction for the minimum-fill-time check, not
        // tamper-proof: a script can still copy the value and wait.
        startedAt.current = Number(payload?.openedAt) || Date.now();
      } catch (err) {
        if (!alive) return;
        setData(null);
        setLoadedKey(currentKey);
        setLoadError({
          status: err?.status ?? 0,
          message: err?.message || 'This job is not available.',
        });
        // Resolve the school for the unavailable page's chrome and links; a
        // failure/404 here means the school slug itself is not public.
        try {
          const profile = await publicApi.schoolProfile(schoolSlug);
          if (!alive) return;
          if (profile?.school && typeof profile.school === 'object' && !Array.isArray(profile.school)) {
            setFallbackSchool(profile.school);
            setFallbackEnquiry(profile.enquiryEnabled === true);
          }
        } catch { /* unknown/disabled school: generic chrome + browse-all link */ }
      } finally {
        if (alive) setLoading(false);
      }
    })();

    return () => { alive = false; };
  }, [schoolSlug, token, currentKey]);

  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));
  const setAnswer = (id, value) => setForm((f) => ({ ...f, answers: { ...f.answers, [id]: value } }));

  async function onResumeChange(e) {
    setResumeError('');
    const file = e.target.files?.[0];
    if (!file) { setResume(null); return; }
    const type = resumeType(file);
    if (!type) {
      setResumeError('Upload a PDF, Word (.doc) or (.docx) file.');
      e.target.value = '';
      return;
    }
    if (file.size > MAX_RESUME_BYTES) {
      setResumeError('The file is larger than 2 MB.');
      e.target.value = '';
      return;
    }
    try {
      const dataUrl = await readAsDataUrl(file);
      const dataBase64 = String(dataUrl).split(',')[1] || '';
      if (!dataBase64) throw new Error('Could not read the file.');
      setResume({ filename: file.name, mimeType: type, size: file.size, dataBase64 });
    } catch (err) {
      setResumeError(err.message || 'Could not read the file.');
      e.target.value = '';
    }
  }

  async function submit(ev) {
    ev.preventDefault();
    setError('');
    setFieldErrors({});
    const job = data?.job;
    if (!job) return;

    const nextFieldErrors = {};
    if (!form.firstName.trim()) nextFieldErrors.firstName = 'First name is required.';
    if (!form.lastName.trim())  nextFieldErrors.lastName  = 'Last name is required.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())) nextFieldErrors.email = 'Enter a valid email address.';
    if (form.phone.trim().length < 7) nextFieldErrors.phone = 'Enter a valid phone number.';
    const unanswered = (job.requirements || []).filter((r) => form.answers[r.id] !== 'yes' && form.answers[r.id] !== 'no');
    if (unanswered.length) nextFieldErrors.answers = 'Please answer every requirement.';
    if (Object.keys(nextFieldErrors).length) {
      setFieldErrors(nextFieldErrors);
      setError('Please fix the highlighted fields.');
      return;
    }

    setSubmitting(true);
    try {
      const payload = {
        firstName: form.firstName.trim(),
        lastName:  form.lastName.trim(),
        email:     form.email.trim(),
        phone:     form.phone.trim(),
        coverLetter: form.coverLetter.trim(),
        answers: Object.fromEntries((job.requirements || []).map((r) => [r.id, form.answers[r.id] === 'yes'])),
        website: form.website,
        startedAt: startedAt.current,
      };
      if (resume) payload.resume = resume;
      const res = await publicApi.applyForJob(schoolSlug, token, payload);
      setSubmitted(res);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      if (err?.status === 409) setError(err.message || 'You have already applied for this vacancy.');
      else if (err?.status === 404) setError('This vacancy is no longer accepting applications.');
      else setError(err?.message || 'Could not send your application. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  /* ── Loading ─────────────────────────────────────────────── */
  if (loading || loadedKey !== currentKey) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">
        <Helmet>
          <title>Job application | Msingi</title>
          <meta name="robots" content="noindex" />
        </Helmet>
        <Loader2 size={16} aria-hidden="true" className="animate-spin mr-2" /> Loading…
      </div>
    );
  }

  /* ── Not available ──────────────────────────────────────── */
  if (loadError || !data?.job) {
    const isMissing = loadError?.status === 404 || !loadError;
    const knownSlug = typeof fallbackSchool?.slug === 'string' && fallbackSchool.slug.trim()
      ? fallbackSchool.slug.trim()
      : '';
    const chromeSchool = fallbackSchool || {
      slug: '',
      name: 'Msingi Careers',
      shortName: 'Msingi',
      tagline: 'Careers and job applications on Msingi',
    };
    return (
      <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900 antialiased">
        <Helmet>
          <title>Job not available | Msingi</title>
          <meta name="robots" content="noindex" />
        </Helmet>
        <SchoolSiteNav
          school={chromeSchool}
          enquiryEnabled={Boolean(fallbackSchool) && fallbackEnquiry}
          active="careers"
        />
        <main className="flex flex-1 items-center justify-center px-5 py-16">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
            <AlertCircle size={30} aria-hidden="true" className={`mx-auto mb-3 ${isMissing ? 'text-amber-600' : 'text-red-600'}`} />
            <h1 className="text-lg font-bold text-slate-900">
              {isMissing ? 'Job not available' : 'Could not load this job'}
            </h1>
            <p className="mt-2 text-sm text-slate-500">
              {isMissing
                ? 'This vacancy is closed or no longer accepting applications.'
                : loadError?.message || 'Please try again in a moment.'}
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
              {knownSlug ? (
                <>
                  <Link
                    to={`/schools/${encodeURIComponent(knownSlug)}/careers`}
                    className={`inline-flex min-h-[44px] items-center justify-center rounded-xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-slate-900`}
                  >
                    All careers at {fallbackSchool.shortName || fallbackSchool.name || 'this school'}
                  </Link>
                  <Link
                    to={`/schools/${encodeURIComponent(knownSlug)}`}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-slate-200 px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50"
                  >
                    School home
                  </Link>
                </>
              ) : (
                <Link
                  to="/schools"
                  className={`inline-flex min-h-[44px] items-center justify-center rounded-xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-slate-900`}
                >
                  Browse all schools
                </Link>
              )}
            </div>
          </div>
        </main>
        <SchoolSiteFooter
          school={chromeSchool}
          enquiryEnabled={Boolean(fallbackSchool) && fallbackEnquiry}
        />
      </div>
    );
  }

  const { job, school } = data;
  const brand = school.primaryColor || '#4f46e5';
  const description = (job.description || `Careers at ${school.name} on Msingi.`).replace(/\s+/g, ' ').slice(0, 160);
  const enquiryEnabled = data?.enquiryEnabled === true;
  const schoolPath = `/schools/${encodeURIComponent(school.slug)}`;
  const careersPath = `${schoolPath}/careers`;
  const crumbCls = `inline-flex min-h-[40px] items-center rounded text-slate-600 transition-colors hover:text-slate-900 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600`;

  function CareerBreadcrumb() {
    return (
      <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <Link to={schoolPath} className={crumbCls}>{school.name}</Link>
        <span aria-hidden="true" className="text-slate-400">/</span>
        <Link to={careersPath} className={`inline-flex items-center gap-1 font-medium text-slate-700 ${crumbCls}`}>
          <ArrowLeft size={13} aria-hidden="true" /> All careers at {school.name}
        </Link>
      </nav>
    );
  }

  /* ── Submitted ──────────────────────────────────────────── */
  if (submitted) {
    return (
      <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900 antialiased">
        <Helmet prioritizeSeoTags>
          <title>Application received — {school.name} | Msingi</title>
          <meta name="robots" content="noindex" />
        </Helmet>
        <SchoolSiteNav school={school} enquiryEnabled={enquiryEnabled} active="job" />
        <main className="flex-1">
          <div className="mx-auto w-full max-w-2xl px-5 py-8 sm:px-6 space-y-5">
            <CareerBreadcrumb />
            <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center">
              <CheckCircle2 size={34} className="mx-auto text-emerald-700 mb-3" />
              <h1 className="text-lg font-bold text-slate-900">Application received</h1>
              <p className="text-sm text-slate-500 mt-2">
                Your application for <strong>{job.title}</strong> is with {school.shortName || school.name}.
              </p>
              <p className="text-sm text-slate-500 mt-1">
                Reference: <span className="font-mono font-semibold text-slate-700">{submitted.reference}</span>
              </p>
              <div className="mt-5 rounded-xl bg-slate-50 border border-slate-100 p-4 text-left">
                <p className="text-xs font-semibold text-slate-600 uppercase tracking-wider mb-1.5">What happens next</p>
                <p className="text-sm text-slate-600">
                  The school reviews applications against the vacancy requirements and contacts shortlisted
                  candidates by email or phone to arrange interviews. Keep your reference number for any follow-up.
                </p>
              </div>
              <div className="mt-5 flex flex-wrap items-center justify-center gap-3 text-sm">
                <Link to={careersPath} className={`rounded-lg font-semibold text-indigo-700 hover:text-indigo-900 ${crumbCls}`}>
                  Browse more roles at {school.shortName || school.name}
                </Link>
                <Link to={schoolPath} className={`rounded-lg font-medium text-slate-600 hover:text-slate-900 ${crumbCls}`}>
                  School home
                </Link>
              </div>
            </div>
          </div>
        </main>
        <SchoolSiteFooter school={school} enquiryEnabled={enquiryEnabled} />
      </div>
    );
  }

  /* ── Job + form ─────────────────────────────────────────── */
  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-slate-900 antialiased">
      <Helmet prioritizeSeoTags>
        <title>{`${job.title} — ${school.name} | Msingi`}</title>
        <meta name="description" content={description} />
        <link rel="canonical" href={`${window.location.origin}/careers/${school.slug}/${token}`} />
        <meta property="og:type" content="website" />
        <meta property="og:title" content={`${job.title} — ${school.name}`} />
        <meta property="og:description" content={description} />
        <meta property="og:url" content={`${window.location.origin}/careers/${school.slug}/${token}`} />
        <meta name="twitter:card" content="summary" />
        <meta name="twitter:title" content={`${job.title} — ${school.name}`} />
        <meta name="twitter:description" content={description} />
      </Helmet>

      <SchoolSiteNav school={school} enquiryEnabled={enquiryEnabled} active="job" />

      <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-8 space-y-6 sm:px-6">
        <CareerBreadcrumb />

        {/* Job hero */}
        <section className="bg-white border border-slate-200 rounded-2xl p-6">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-indigo-700 mb-2">
            Careers at {school.name}
          </p>
          <h1 className="text-2xl font-bold text-slate-900 leading-tight">{job.title}</h1>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {job.departmentName && <Chip><Briefcase size={11} /> {job.departmentName}</Chip>}
            {job.contractType && <Chip>{CONTRACT_LABEL[job.contractType] || job.contractType}</Chip>}
            {job.staffType && <Chip>{humanize(job.staffType)}</Chip>}
            {job.location && <Chip><MapPin size={11} /> {job.location}</Chip>}
            <Chip><Users size={11} /> {job.positions} position{job.positions !== 1 ? 's' : ''}</Chip>
            {job.closingDate && (
              <Chip><CalendarClock size={11} /> Closing {fmtDate(job.closingDate)}</Chip>
            )}
          </div>

          {job.description && (
            <p className="mt-5 text-sm text-slate-700 whitespace-pre-line leading-relaxed">{job.description}</p>
          )}

          {job.responsibilities && (
            <div className="mt-5">
              <h3 className="text-xs font-bold text-slate-600 uppercase tracking-wider mb-2">Responsibilities</h3>
              <p className="text-sm text-slate-700 whitespace-pre-line leading-relaxed">{job.responsibilities}</p>
            </div>
          )}

          {(job.requirements || []).length > 0 && (
            <div className="mt-5">
              <h3 className="text-xs font-bold text-slate-600 uppercase tracking-wider mb-2">Requirements</h3>
              <ul className="space-y-1.5">
                {job.requirements.map((r) => (
                  <li key={r.id} className="flex items-start gap-2 text-sm text-slate-700">
                    <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-slate-400 shrink-0" />
                    <span>
                      {r.label}
                      {r.mandatory ? (
                        <>
                          <span aria-hidden="true" className="ml-1.5 text-[10px] font-semibold text-amber-800 uppercase">Mandatory</span>
                          <span className="sr-only">, mandatory</span>
                        </>
                      ) : (
                        <span className="sr-only">, optional</span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>

        {/* Application form */}
        <form onSubmit={submit} className="bg-white border border-slate-200 rounded-2xl p-6 space-y-5" noValidate>
          <div>
            <h2 className="text-lg font-bold text-slate-900">Apply for this role</h2>
            <p className="text-sm text-slate-500 mt-1">
              Fields marked * are required. Your answers help the school shortlist applicants.
            </p>
          </div>

          {/* Honeypot */}
          <input
            type="text" name="website" tabIndex={-1} autoComplete="off" aria-hidden="true"
            value={form.website} onChange={(e) => set('website', e.target.value)}
            className="hidden"
          />

          <div className="grid sm:grid-cols-2 gap-4">
            <label className="block">
              <span className={labelCls}>First name *</span>
              <input value={form.firstName} onChange={(e) => set('firstName', e.target.value)}
                autoComplete="given-name" maxLength={80} className={inputCls}
                aria-required="true" aria-invalid={!!fieldErrors.firstName}
                aria-describedby={fieldErrors.firstName ? 'err-firstName' : undefined} />
              {fieldErrors.firstName && <span id="err-firstName" className="mt-1 block text-xs text-red-700">{fieldErrors.firstName}</span>}
            </label>
            <label className="block">
              <span className={labelCls}>Last name *</span>
              <input value={form.lastName} onChange={(e) => set('lastName', e.target.value)}
                autoComplete="family-name" maxLength={80} className={inputCls}
                aria-required="true" aria-invalid={!!fieldErrors.lastName}
                aria-describedby={fieldErrors.lastName ? 'err-lastName' : undefined} />
              {fieldErrors.lastName && <span id="err-lastName" className="mt-1 block text-xs text-red-700">{fieldErrors.lastName}</span>}
            </label>
          </div>

          <div className="grid sm:grid-cols-2 gap-4">
            <label className="block">
              <span className={labelCls}>Email *</span>
              <input type="email" value={form.email} onChange={(e) => set('email', e.target.value)}
                autoComplete="email" maxLength={200} className={inputCls}
                aria-required="true" aria-invalid={!!fieldErrors.email}
                aria-describedby={fieldErrors.email ? 'err-email' : undefined} />
              {fieldErrors.email && <span id="err-email" className="mt-1 block text-xs text-red-700">{fieldErrors.email}</span>}
            </label>
            <label className="block">
              <span className={labelCls}>Phone *</span>
              <input type="tel" value={form.phone} onChange={(e) => set('phone', e.target.value)}
                autoComplete="tel" maxLength={30} placeholder="+254 …" className={inputCls}
                aria-required="true" aria-invalid={!!fieldErrors.phone}
                aria-describedby={fieldErrors.phone ? 'err-phone' : undefined} />
              {fieldErrors.phone && <span id="err-phone" className="mt-1 block text-xs text-red-700">{fieldErrors.phone}</span>}
            </label>
          </div>

          <label className="block">
            <span className={labelCls}>Cover letter</span>
            <textarea rows={4} maxLength={3000} value={form.coverLetter}
              onChange={(e) => set('coverLetter', e.target.value)}
              placeholder="Tell the school why you are a good fit (optional)…"
              className={`${inputCls} resize-y`} />
          </label>

          {/* Resume */}
          <div>
            <span className={labelCls}>Resume (optional)</span>
            {resume ? (
              <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-700">
                <FileText size={15} className="text-slate-500 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{resume.filename}</span>
                <span className="text-xs text-slate-500 shrink-0">{Math.max(1, Math.round(resume.size / 1024))} KB</span>
                <button type="button" onClick={() => setResume(null)}
                  className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-500 hover:text-red-700 hover:bg-red-50 ${btnFocus}`} aria-label="Remove resume">
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            ) : (
              <label className="flex items-center gap-2 rounded-xl border border-dashed border-slate-300 bg-white px-3.5 py-3 text-sm text-slate-600 cursor-pointer hover:border-indigo-400 hover:text-slate-800 focus-within:border-indigo-700 focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-indigo-700">
                <Upload size={15} className="text-slate-500" />
                <span>Attach a PDF, DOC or DOCX (max 2 MB)</span>
                <input type="file" accept=".pdf,.doc,.docx" onChange={onResumeChange} className="sr-only" />
              </label>
            )}
            {resumeError && <p className="mt-1 text-xs text-red-700">{resumeError}</p>}
          </div>

          {/* Requirements */}
          <div className="space-y-4 border-t border-slate-100 pt-5">
            <div>
              <h3 className="text-sm font-bold text-slate-800">Do you meet these requirements?</h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Mandatory requirements must be met to be shortlisted automatically. Answer honestly — the school reviews these.
              </p>
            </div>
            {(job.requirements || []).map((r) => (
              <fieldset key={r.id} className="rounded-xl border border-slate-200 p-3.5"
                aria-describedby={fieldErrors.answers ? 'err-answers' : undefined}>
                <legend className="px-1 text-sm font-medium text-slate-700">
                  {r.label}
                  {r.mandatory ? (
                    <>
                      <span aria-hidden="true" className="ml-1.5 text-[10px] font-semibold text-amber-800 uppercase">Mandatory</span>
                      <span className="sr-only">, mandatory</span>
                    </>
                  ) : (
                    <span className="sr-only">, optional</span>
                  )}
                </legend>
                <div className="mt-2 flex flex-wrap gap-2">
                  {[
                    { value: 'yes', label: 'Yes, I meet this' },
                    { value: 'no',  label: 'No' },
                  ].map((opt, optIdx) => (
                    <label key={opt.value}
                      className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm cursor-pointer transition ${
                        form.answers[r.id] === opt.value
                          ? 'border-indigo-400 bg-indigo-50 text-indigo-900'
                          : 'border-slate-200 text-slate-700 hover:bg-slate-50'
                      }`}>
                      <input type="radio" name={`req-${r.id}`} value={opt.value}
                        required={optIdx === 0}
                        aria-required="true"
                        aria-invalid={!!fieldErrors.answers}
                        aria-describedby={fieldErrors.answers ? 'err-answers' : undefined}
                        checked={form.answers[r.id] === opt.value}
                        onChange={() => setAnswer(r.id, opt.value)}
                        className="accent-indigo-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-700" />
                      {opt.label}
                    </label>
                  ))}
                </div>
              </fieldset>
            ))}
            {fieldErrors.answers && <p id="err-answers" className="text-xs text-red-700">{fieldErrors.answers}</p>}
          </div>

          {error && (
            <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-xl px-3.5 py-3" role="alert">
              <AlertCircle size={15} className="mt-0.5 shrink-0" /> {error}
            </div>
          )}

          <button type="submit" disabled={submitting}
            className={`w-full inline-flex items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-semibold text-white transition disabled:opacity-60 ${btnFocus}`}
            style={{ backgroundColor: brand }}>
            {submitting ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
            {submitting ? 'Sending…' : 'Submit application'}
          </button>

          <p className="text-[11px] text-slate-500 leading-relaxed text-center">
            Your details go only to {school.name}’s hiring team, who will use them to assess this application.
            Powered by Msingi.
          </p>
        </form>
      </main>

      <SchoolSiteFooter school={school} enquiryEnabled={enquiryEnabled} />
    </div>
  );
}
