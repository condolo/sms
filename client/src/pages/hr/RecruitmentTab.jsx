/* ============================================================
   RecruitmentTab — vacancies → public link → applicants → hire
   Rendered inside HRPage; all calls go through hr.recruitment.
   Props:
     canManage     bool (strict hr__recruitment_manage, or the HR role floor)
     departments   [{ id, name }]
     staffRoles    [{ key, label }]
   ============================================================ */
import { useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Plus, Briefcase, Copy, ExternalLink, Pencil, Users, ChevronLeft,
  Loader2, Search, CalendarClock, CheckCircle2, UserCheck, XCircle, Inbox,
} from 'lucide-react';
import { hr as hrApi } from '@/api/client.js';
import { useToast } from '@/hooks/useToast.jsx';
import VacancyFormModal from './VacancyFormModal.jsx';
import ApplicantPanel from './ApplicantPanel.jsx';

const STATUS_STYLE = {
  shortlisted:     'bg-emerald-100 text-emerald-800',
  not_shortlisted: 'bg-slate-100 text-slate-700',
  interviewing:    'bg-blue-100 text-blue-800',
  hired:           'bg-violet-100 text-violet-800',
  rejected:        'bg-red-100 text-red-700',
};
const STATUS_LABEL = {
  shortlisted: 'Shortlisted', not_shortlisted: 'Not shortlisted', interviewing: 'Interviewing',
  hired: 'Hired', rejected: 'Rejected',
};
const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'shortlisted', label: 'Shortlisted' },
  { key: 'not_shortlisted', label: 'Not shortlisted' },
  { key: 'interviewing', label: 'Interviewing' },
  { key: 'hired', label: 'Hired' },
  { key: 'rejected', label: 'Rejected' },
];
const CONTRACT_LABEL = {
  full_time: 'Full time', part_time: 'Part time', supply: 'Supply / Relief', volunteer: 'Volunteer',
};
const btnFocus = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-700';

function humanize(value) {
  return String(value || '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase())
    .trim();
}
function Badge({ cls, children }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${cls}`}>{children}</span>;
}
function fmtDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall through to the legacy path */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const done = document.execCommand('copy');
    document.body.removeChild(ta);
    return done;
  } catch {
    return false;
  }
}

export default function RecruitmentTab({ canManage = false, departments = [], staffRoles = [] }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [selectedVacancy, setSelectedVacancy] = useState(null);
  const [selectedApplication, setSelectedApplication] = useState(null);
  const [vacancyModal, setVacancyModal] = useState(null); // null | { vacancy: null | doc }
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');

  const vacanciesQuery = useQuery({
    queryKey: ['hr', 'recruitment', 'vacancies'],
    queryFn: () => hrApi.recruitment.vacancies.list(),
    select: r => r?.data ?? (Array.isArray(r) ? r : []),
  });
  const vacancies = vacanciesQuery.data ?? [];

  const applicationsQuery = useQuery({
    queryKey: ['hr', 'recruitment', 'applications', selectedVacancy?.id],
    queryFn: () => hrApi.recruitment.vacancies.applications(selectedVacancy.id),
    select: r => r?.data ?? {},
    enabled: !!selectedVacancy?.id,
  });
  const applications = applicationsQuery.data?.applications ?? [];

  const invalidateVacancies = () => qc.invalidateQueries({ queryKey: ['hr', 'recruitment'] });

  const createVacancy = useMutation({
    mutationFn: (data) => hrApi.recruitment.vacancies.create(data),
    onSuccess: async (res) => {
      invalidateVacancies();
      const v = res?.data ?? res;
      setVacancyModal(null);
      toast.success('Vacancy published.');
      if (v?.publicPath) {
        const full = `${window.location.origin}${v.publicPath}`;
        const copied = await copyText(full);
        toast.success(copied ? 'Public application link copied.' : 'Vacancy published. Copy the public link from the vacancy card.');
      }
    },
    onError: err => toast.error(err?.message ?? 'Failed to publish the vacancy.'),
  });

  const updateVacancy = useMutation({
    mutationFn: ({ id, data }) => hrApi.recruitment.vacancies.update(id, data),
    onSuccess: (res) => {
      invalidateVacancies();
      const updated = res?.data ?? res;
      setVacancyModal(null);
      setSelectedVacancy(prev => (prev && prev.id === updated?.id ? { ...prev, ...updated } : prev));
      toast.success('Vacancy updated.');
    },
    onError: err => toast.error(err?.message ?? 'Failed to update the vacancy.'),
  });

  const toggleStatus = useMutation({
    mutationFn: (vacancy) => hrApi.recruitment.vacancies.update(vacancy.id, { status: vacancy.status === 'open' ? 'closed' : 'open' }),
    onSuccess: (res) => {
      invalidateVacancies();
      const updated = res?.data ?? res;
      setSelectedVacancy(prev => (prev && prev.id === updated?.id ? { ...prev, ...updated } : prev));
      toast.success(updated?.status === 'closed' ? 'Vacancy closed.' : 'Vacancy reopened.');
    },
    onError: err => toast.error(err?.message ?? 'Failed to change the vacancy status.'),
  });

  const counts = useMemo(() => {
    const c = { all: applications.length };
    for (const a of applications) c[a.status] = (c[a.status] || 0) + 1;
    return c;
  }, [applications]);

  const visibleApplications = useMemo(() => {
    const q = search.trim().toLowerCase();
    return applications.filter(a => {
      if (filter !== 'all' && a.status !== filter) return false;
      if (!q) return true;
      const hay = `${a.firstName} ${a.lastName} ${a.email}`.toLowerCase();
      return hay.includes(q);
    });
  }, [applications, filter, search]);

  function publicUrl(v) {
    return v?.publicPath ? `${window.location.origin}${v.publicPath}` : '';
  }

  /* Opening the form starts a clean mutation state, so a previous failed
     save's server error is not shown again for a new attempt. */
  function openVacancyModal(vacancy) {
    createVacancy.reset();
    updateVacancy.reset();
    setVacancyModal({ vacancy });
  }

  /* ── Applicants view ─────────────────────────────────────── */
  if (selectedVacancy) {
    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <button type="button" onClick={() => { setSelectedVacancy(null); setSelectedApplication(null); setFilter('all'); setSearch(''); }}
              className={`inline-flex min-h-[32px] -ml-1.5 items-center gap-1 rounded px-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 ${btnFocus}`}>
              <ChevronLeft size={13} /> All vacancies
            </button>
            <h2 className="text-base font-bold text-slate-900 mt-1 truncate">{selectedVacancy.title}</h2>
            <p className="text-xs text-slate-600">
              {selectedVacancy.status === 'open' ? 'Open' : 'Closed'}
              {selectedVacancy.closingDate ? ` · closing ${fmtDate(selectedVacancy.closingDate)}` : ''}
              {' · '}{applications.length} applicant{applications.length !== 1 ? 's' : ''}
            </p>
          </div>
          {publicUrl(selectedVacancy) && (
            <div className="flex items-center gap-2">
              <button type="button"
                onClick={async () => {
                  const done = await copyText(publicUrl(selectedVacancy));
                  done ? toast.success('Public link copied.') : toast.error('Could not copy the link.');
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 ${btnFocus}`}>
                <Copy size={13} /> Copy link
              </button>
              <a href={publicUrl(selectedVacancy)} target="_blank" rel="noreferrer"
                aria-label={`Open public application page for ${selectedVacancy.title}`}
                className={`inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 ${btnFocus}`}>
                <ExternalLink size={13} /> Open
              </a>
            </div>
          )}
        </div>

        {/* Filters + search */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap gap-1 bg-slate-100 rounded-lg p-1 max-w-full" role="group" aria-label="Filter applicants by status">
            {FILTERS.map(f => (
              <button key={f.key} type="button" onClick={() => setFilter(f.key)} aria-pressed={filter === f.key}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${btnFocus} ${filter === f.key ? 'bg-white text-violet-800 shadow-sm' : 'text-slate-700 hover:text-slate-900'}`}>
                {f.label} <span className="tabular-nums text-slate-600">({counts[f.key] || 0})</span>
              </button>
            ))}
          </div>
          <div className="relative flex-1 min-w-[180px] max-w-xs">
            <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none" />
            <input value={search} onChange={e => setSearch(e.target.value)}
              placeholder="Search name or email…" aria-label="Search applicants"
              className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 text-sm focus:outline-none focus:border-violet-700 focus:ring-2 focus:ring-violet-700" />
          </div>
        </div>

        {applicationsQuery.isLoading ? (
          <div className="flex justify-center py-12"><Loader2 size={22} className="animate-spin text-violet-500" aria-label="Loading applicants" /></div>
        ) : applicationsQuery.isError ? (
          <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
            Failed to load applicants.
            <button type="button" onClick={() => applicationsQuery.refetch()} className="ml-2 underline">Retry</button>
          </div>
        ) : visibleApplications.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center">
            <Inbox size={22} className="mx-auto text-slate-500 mb-2" />
            <p className="text-sm font-medium text-slate-700">
              {applications.length ? 'No applicants match this filter.' : 'No applications yet.'}
            </p>
            <p className="text-xs text-slate-500 mt-1">
              {applications.length ? 'Try another tab or clear the search.' : 'Share the vacancy’s public link to start receiving applications.'}
            </p>
          </div>
        ) : (
          <ul className="space-y-2">
            {visibleApplications.map(a => (
              <li key={a.id} className="flex flex-col gap-2 rounded-xl border border-slate-200 bg-white px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm font-semibold text-slate-800">{a.firstName} {a.lastName}</p>
                  <p className="break-words text-xs text-slate-500">{a.email} · applied {fmtDate(a.createdAt)}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                  <Badge cls="bg-indigo-100 text-indigo-800">{a.matchScore ?? 0}%</Badge>
                  <Badge cls={STATUS_STYLE[a.status] || STATUS_STYLE.not_shortlisted}>{STATUS_LABEL[a.status] || a.status}</Badge>
                  <button type="button" onClick={() => setSelectedApplication(a)}
                    aria-label={`Open application from ${a.firstName} ${a.lastName}`}
                    className={`ml-auto rounded-lg border border-violet-300 bg-violet-50 px-3 py-1.5 text-xs font-semibold text-violet-800 hover:bg-violet-100 sm:ml-0 ${btnFocus}`}>
                    Open
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {selectedApplication && (
          <ApplicantPanel
            application={selectedApplication}
            vacancy={selectedVacancy}
            canManage={canManage}
            departments={departments}
            staffRoles={staffRoles}
            onClose={() => setSelectedApplication(null)}
            onChanged={() => {
              applicationsQuery.refetch();
              invalidateVacancies();
            }}
          />
        )}
      </div>
    );
  }

  /* ── Vacancy list ───────────────────────────────────────── */
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-slate-900">Recruitment</h2>
          <p className="text-xs text-slate-600">
            Create a vacancy, share its public link, then shortlist, interview and hire.
          </p>
        </div>
        {canManage && (
          <button type="button" onClick={() => openVacancyModal(null)}
            className={`inline-flex items-center gap-1.5 rounded-lg bg-violet-700 px-3 py-2 text-sm font-semibold text-white hover:bg-violet-800 ${btnFocus}`}>
            <Plus size={14} /> New vacancy
          </button>
        )}
      </div>

      {vacanciesQuery.isLoading ? (
        <div className="flex justify-center py-12"><Loader2 size={22} className="animate-spin text-violet-500" aria-label="Loading vacancies" /></div>
      ) : vacanciesQuery.isError ? (
        <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
          Failed to load vacancies.
          <button type="button" onClick={() => vacanciesQuery.refetch()} className="ml-2 underline">Retry</button>
        </div>
      ) : vacancies.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center">
          <Briefcase size={22} className="mx-auto text-slate-500 mb-2" />
          <p className="text-sm font-medium text-slate-700">No vacancies yet</p>
          <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
            Create a vacancy, share its public link, and applications will land here already scored against your requirements.
          </p>
          {canManage && (
            <button type="button" onClick={() => openVacancyModal(null)}
              className={`mt-4 inline-flex items-center gap-1.5 rounded-lg bg-violet-700 px-3 py-2 text-sm font-semibold text-white hover:bg-violet-800 ${btnFocus}`}>
              <Plus size={14} /> New vacancy
            </button>
          )}
        </div>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {vacancies.map(v => (
            <article key={v.id} className="bg-white rounded-xl border border-slate-200 p-4 flex flex-col gap-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 truncate">{v.title}</h3>
                  <p className="text-xs text-slate-600 mt-0.5">
                    {[
                      v.departmentId ? departments.find(d => d.id === v.departmentId)?.name : null,
                      v.staffType ? humanize(v.staffType) : null,
                      v.contractType ? (CONTRACT_LABEL[v.contractType] || humanize(v.contractType)) : null,
                      v.location,
                      `${v.positions || 1} position${(v.positions || 1) !== 1 ? 's' : ''}`,
                    ].filter(Boolean).join(' · ') || 'No department or location set'}
                  </p>
                </div>
                <Badge cls={v.status === 'open' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-700'}>
                  {v.status === 'open' ? 'Open' : 'Closed'}
                </Badge>
              </div>

              {v.closingDate && (
                <p className="text-[11px] font-medium text-amber-800 inline-flex items-center gap-1">
                  <CalendarClock size={11} /> Closing {fmtDate(v.closingDate)}
                </p>
              )}

              <div className="flex flex-wrap gap-1.5 text-[11px]">
                <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-slate-700">
                  <Users size={11} /> {v.counts?.applications ?? 0} applied
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-emerald-800">
                  <CheckCircle2 size={11} /> {v.counts?.shortlisted ?? 0} shortlisted
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 text-blue-800">
                  <CalendarClock size={11} /> {v.counts?.interviewing ?? 0} interviewing
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-violet-50 px-2 py-0.5 text-violet-800">
                  <UserCheck size={11} /> {v.counts?.hired ?? 0} hired
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-red-50 px-2 py-0.5 text-red-700">
                  <XCircle size={11} /> {v.counts?.rejected ?? 0} rejected
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-100">
                <button type="button" onClick={() => setSelectedVacancy(v)}
                  className={`rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 ${btnFocus}`}>
                  View applicants
                </button>
                {publicUrl(v) && (
                  <>
                    <button type="button"
                      onClick={async () => {
                        const done = await copyText(publicUrl(v));
                        done ? toast.success('Public link copied.') : toast.error('Could not copy the link.');
                      }}
                      className={`inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 ${btnFocus}`}>
                      <Copy size={12} /> Copy link
                    </button>
                    <a href={publicUrl(v)} target="_blank" rel="noreferrer" aria-label={`Open public application page for ${v.title}`}
                      className={`inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 ${btnFocus}`}>
                      <ExternalLink size={12} /> Open
                    </a>
                  </>
                )}
                {canManage && (
                  <>
                    <button type="button" onClick={() => openVacancyModal(v)}
                      className={`inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 ${btnFocus}`}>
                      <Pencil size={12} /> Edit
                    </button>
                    <button type="button" onClick={() => toggleStatus.mutate(v)} disabled={toggleStatus.isPending}
                      className={`inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 ${btnFocus}`}>
                      {v.status === 'open' ? 'Close' : 'Reopen'}
                    </button>
                  </>
                )}
              </div>
            </article>
          ))}
        </div>
      )}

      {vacancyModal && (
        <VacancyFormModal
          vacancy={vacancyModal.vacancy}
          departments={departments}
          staffRoles={staffRoles}
          saving={createVacancy.isPending || updateVacancy.isPending}
          serverError={
            vacancyModal.vacancy
              ? (updateVacancy.isError ? updateVacancy.error?.message : null)
              : (createVacancy.isError ? createVacancy.error?.message : null)
          }
          onClose={() => setVacancyModal(null)}
          onSave={data => {
            if (vacancyModal.vacancy) updateVacancy.mutate({ id: vacancyModal.vacancy.id, data });
            else createVacancy.mutate(data);
          }}
        />
      )}
    </div>
  );
}
