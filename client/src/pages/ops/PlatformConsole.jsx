/* ============================================================
   Platform Console — /platform/console
   Platform-operator-only operational dashboard. Completely separate
   from school Settings. This page serves the operator, not schools.

   Sections:
     Health     — DB, uptime, storage, email
     Integrity  — orphans, duplicates, missing fields (live)
     Compliance — RBAC, tenant isolation, audit, backups, security
     Releases   — certificate history with trend charts
   ============================================================ */
import { useEffect, useId, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity, ShieldCheck, Database, FileCheck, RefreshCcw,
  Loader2, CheckCircle2, AlertTriangle, XCircle, ChevronDown,
  ChevronUp, GitCommit, TrendingUp, Server, Lock, Layers,
  Eye, ArrowRight,
} from 'lucide-react';
import { platformGet, PLATFORM_UNAUTHORIZED_EVENT } from '@/api/platform.js';
import PlatformAnalytics from './PlatformAnalytics.jsx';

/* ── Data fetchers ─────────────────────────────────────────── */
/* platformGet, not _get: these run on the platform_token session, and a 401
   here must not clear the operator's unrelated school session. */
const fetchHealth = ()  => platformGet('/ops/health');
const fetchCerts  = ()  => platformGet('/ops/certs?limit=30');
const fetchBackups = () => platformGet('/ops/backups/latest');
const fetchSecurityStats = () => platformGet('/ops/security/stats');

/* Who is signed in *as a platform operator*? Deliberately a raw fetch, not
   _get: a 401 from /api/platform/me means "no platform session", which must
   not run _get's school-session expiry path (api:unauthorized logs the user
   out and clears msingi_session) - the two sessions are independent. */
const fetchPlatformMe = async () => {
  const res = await fetch('/api/platform/me', {
    method: 'GET',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
  });
  if (res.status === 401) return { authenticated: false };
  if (!res.ok) throw new Error(`Platform session check failed (${res.status})`);
  return { authenticated: true, ...(await res.json()) };
};
// No platform-wide audit fetcher here — /api/audit is school-scoped only
// (see server/routes/audit.js), and there is still no platformSession-gated
// platform-wide audit route. A "Recent Critical Events" section here
// previously called that school-scoped endpoint anyway, which meant it
// either leaked another school's data (if the viewer also had a school
// session) or silently showed nothing (if they only had a platform session)
// — never correct for its actual audience either way. Removed until a real
// platformSession-gated platform-wide audit route exists.

/* ── Status helpers ────────────────────────────────────────── */
const statusColor = {
  ok:       'text-emerald-600',
  warn:     'text-amber-600',
  error:    'text-red-600',
  critical: 'text-red-600',
  skipped:  'text-slate-500',
};
const statusBg = {
  ok:       'bg-emerald-50 border-emerald-200',
  warn:     'bg-amber-50 border-amber-200',
  error:    'bg-red-50 border-red-200',
  critical: 'bg-red-50 border-red-200',
  skipped:  'bg-slate-50 border-slate-200',
};
const StatusIcon = ({ status, size = 14 }) => {
  if (status === 'ok')                      return <CheckCircle2 size={size} className="text-emerald-500" />;
  if (status === 'warn')                    return <AlertTriangle size={size} className="text-amber-500" />;
  if (status === 'error' || status === 'critical') return <XCircle size={size} className="text-red-500" />;
  return <span className="w-3.5 h-3.5 rounded-full bg-slate-300 inline-block" />;
};

/* ── Reusable engine section ───────────────────────────────── */
/* One focus treatment for every console control (UI review: these fell
   back to the 1 px UA outline while the rest of the product uses its own). */
const FOCUS = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900';

function EngineSection({ icon: Icon, title, badge, badgeColor = 'bg-slate-100 text-slate-600', children, defaultOpen = true }) {
  const [open, setOpen] = useState(defaultOpen);
  const panelId = useId();
  /* The heading wraps the disclosure button so the panel is reachable with
     heading navigation, and the button reports expanded/collapsed and names
     itself with a real separator ("Security Stats, 0 locked"). */
  const badgeText = typeof badge === 'string' || typeof badge === 'number' ? `, ${badge}` : '';
  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <h3 className="m-0">
        <button
          type="button"
          onClick={() => setOpen(o => !o)}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={`${title}${badgeText}`}
          className={`w-full flex items-center justify-between px-5 py-3.5 bg-slate-50 hover:bg-slate-100 transition-colors ${FOCUS}`}
        >
          <span className="flex items-center gap-2.5">
            <Icon size={15} className="text-slate-500" />
            <span className="text-sm font-semibold text-slate-700">{title}</span>{' '}
            {badge !== undefined && (
              <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${badgeColor}`}>{badge}</span>
            )}
          </span>
          {open ? <ChevronUp size={14} className="text-slate-500" /> : <ChevronDown size={14} className="text-slate-500" />}
        </button>
      </h3>
      {open && <div id={panelId} className="p-5">{children}</div>}
    </div>
  );
}

function CheckRow({ check }) {
  return (
    <div className="flex items-start gap-3 py-2.5 border-b border-slate-50 last:border-0">
      <StatusIcon status={check.status} size={14} />
      <div className="flex-1 min-w-0">
        <p className="text-sm text-slate-700">{check.label}</p>
        {check.detail && <p className="text-[11px] text-slate-500 mt-0.5">{check.detail}</p>}
        {check.count > 0 && check.samples?.length > 0 && (
          <p className="text-[11px] text-red-500 mt-0.5">
            Examples: {check.samples.slice(0, 3).join(', ')}
          </p>
        )}
      </div>
      <span className={`text-xs font-semibold flex-shrink-0 ${statusColor[check.status] ?? 'text-slate-500'}`}>
        {check.status === 'ok' ? 'OK'
          : check.status === 'skipped' ? 'SKIP'
          : check.count > 0 ? `${check.count} found`
          : check.status?.toUpperCase()}
      </span>
    </div>
  );
}

/* ── Verdict banner ────────────────────────────────────────── */
function fmtBytes(bytes) {
  if (!bytes) return '-';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0; let n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}
function fmtAge(iso) {
  if (!iso) return 'never';
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 0) return 'just now';
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}
const backupStatusMeta = {
  ok: ['ok', 'OK'], stale: ['warn', 'STALE'], failed: ['error', 'FAILED'],
  shrunk: ['warn', 'SHRUNK'], never: ['error', 'NEVER'],
};
function VerdictBanner({ verdict, generatedAt, durationMs }) {
  const map = {
    CERTIFIED:           { color: 'border-emerald-200 bg-emerald-50', Icon: CheckCircle2,  iconColor: 'text-emerald-600', label: 'Platform Certified' },
    WARNINGS:            { color: 'border-amber-200 bg-amber-50',    Icon: AlertTriangle,  iconColor: 'text-amber-600',   label: 'Warnings Present' },
    ATTENTION_REQUIRED:  { color: 'border-red-200 bg-red-50',        Icon: XCircle,        iconColor: 'text-red-600',     label: 'Attention Required' },
  };
  const { color, Icon, iconColor, label } = map[verdict] ?? map.WARNINGS;
  return (
    <div className={`rounded-xl border p-4 flex items-center justify-between ${color}`}>
      <div className="flex items-center gap-3">
        <Icon size={22} className={iconColor} />
        <div>
          <p className={`text-base font-bold ${iconColor}`}>{label}</p>
          <p className="text-[11px] text-slate-500 mt-0.5">
            {generatedAt ? new Date(generatedAt).toLocaleString() : '—'}
            {durationMs ? ` · ${durationMs}ms` : ''}
          </p>
        </div>
      </div>
      <span className={`text-xs font-bold px-3 py-1.5 rounded-full tracking-wide ${
        verdict === 'CERTIFIED' ? 'bg-emerald-600 text-white' :
        verdict === 'ATTENTION_REQUIRED' ? 'bg-red-600 text-white' : 'bg-amber-500 text-white'
      }`}>{verdict?.replace('_', ' ')}</span>
    </div>
  );
}

/* ── Gate summary cards ────────────────────────────────────── */
function GateCard({ icon: Icon, label, value, status, sub }) {
  const color = status === 'ok' ? 'border-emerald-200 bg-emerald-50'
    : status === 'error' || status === 'critical' ? 'border-red-200 bg-red-50'
    : 'border-amber-200 bg-amber-50';
  const textColor = status === 'ok' ? 'text-emerald-700'
    : status === 'error' || status === 'critical' ? 'text-red-700'
    : 'text-amber-700';
  return (
    <div className={`rounded-xl border p-4 ${color}`}>
      <div className="flex items-center justify-between mb-2">
        <Icon size={14} className={textColor} />
        <StatusIcon status={status} size={13} />
      </div>
      <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">{label}</p>
      <p className={`text-lg font-bold mt-0.5 ${textColor}`}>{value}</p>
      {sub && <p className="text-[11px] text-slate-500 mt-0.5">{sub}</p>}
    </div>
  );
}

/* ── Release trend chart (sparkline via CSS) ───────────────── */
function CertTrend({ certs }) {
  if (!certs?.length) return <p className="text-sm text-slate-500 italic">No release history found.</p>;

  return (
    <div className="space-y-2">
      {/* Trend header */}
      <div className="grid grid-cols-5 gap-2 text-[10px] font-semibold text-slate-500 uppercase tracking-wide px-1">
        <span className="col-span-2">Version / Commit</span>
        <span>RBAC</span>
        <span>Migration</span>
        <span>Verdict</span>
      </div>
      {certs.slice(0, 15).map((cert) => {
        const rbac    = cert.gates?.rbac?.coverage;
        const verdict = cert.verdict;
        return (
          <div key={cert.certId} className="grid grid-cols-5 gap-2 items-center py-2 px-1 rounded-lg hover:bg-slate-50 border border-transparent hover:border-slate-100 transition-colors">
            <div className="col-span-2 min-w-0">
              <p className="text-sm font-semibold text-slate-700 truncate">v{cert.version}</p>
              <p className="text-[11px] text-slate-500 truncate">{cert.commit?.short} {cert.commit?.message?.slice(0, 35)}</p>
            </div>
            <span className={`text-sm font-bold ${
              rbac == null ? 'text-slate-500' :
              rbac >= 90   ? 'text-emerald-600' :
              rbac >= 80   ? 'text-amber-600'   : 'text-red-600'
            }`}>{rbac != null ? `${rbac.toFixed(1)}%` : '—'}</span>
            <span className={`text-xs font-semibold ${cert.changes?.hasMigration ? 'text-amber-600' : 'text-slate-500'}`}>
              {cert.changes?.hasMigration ? 'Yes' : 'No'}
            </span>
            <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${
              verdict === 'CERTIFIED'          ? 'bg-emerald-100 text-emerald-700' :
              verdict === 'ATTENTION_REQUIRED' ? 'bg-red-100 text-red-700'         :
                                                 'bg-amber-100 text-amber-700'
            }`}>{verdict === 'CERTIFIED' ? '✓' : '!'} {verdict?.split('_')[0]}</span>
          </div>
        );
      })}
    </div>
  );
}

/* ════════════════════════════════════════════════════════════ */
/*  Main Platform Console                                      */
/* ── Operator gate ───────────────────────────────────────────
   The console is a sub-surface of the /platform control panel, so a missing
   or expired platform session sends the operator back there rather than to
   the school login (which could never grant access). */
function ConsoleGate({ state, onRetry }) {
  const checking = state === 'checking';
  const failed   = state === 'error';
  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center px-6">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl p-8 text-center">
        <div className="mx-auto w-11 h-11 rounded-full bg-violet-50 flex items-center justify-center">
          <ShieldCheck size={20} className="text-violet-600" />
        </div>
        <h1 className="mt-4 text-lg font-semibold text-slate-900">
          Platform operator session required
        </h1>
        <p className="mt-2 text-sm text-slate-500">
          {checking
            ? 'Checking your platform operator session…'
            : failed
              ? 'The platform session check failed. Retry, or sign in again at the control panel.'
              : 'This console reads platform-wide data. Sign in with your platform operator account to continue.'}
        </p>
        {checking ? (
          <Loader2 size={16} className="animate-spin mx-auto mt-5 text-slate-500" />
        ) : (
          <div className="mt-5 flex items-center justify-center gap-2">
            {failed && (
              <button
                onClick={onRetry}
                className="text-xs px-3 py-1.5 bg-slate-800 text-white rounded-lg hover:bg-slate-700"
              >
                Retry
              </button>
            )}
            <a
              href="/platform"
              className="inline-flex items-center gap-1.5 text-xs px-3 py-1.5 bg-violet-600 text-white rounded-lg hover:bg-violet-700"
            >
              Open platform sign-in <ArrowRight size={13} />
            </a>
          </div>
        )}
      </div>
    </div>
  );
}

/* ════════════════════════════════════════════════════════════ */
export default function PlatformConsole() {
  /* This page reads the platform_token session, exactly like /platform and
     every /api/ops route. It must NOT test the school RBAC role: 'superadmin'
     is a per-school role every school's own admin holds, it says nothing
     about platform access, and /api/ops rejects it anyway - so the old check
     both admitted the wrong audience and blocked the right one. */
  const queryClient = useQueryClient();
  const meQuery = useQuery({
    queryKey: ['platform', 'me'],
    queryFn:  fetchPlatformMe,
    staleTime: 5 * 60_000,
    /* The gate is continuous, not a one-time snapshot: a platform token that
       expires while the tab is open (2 h) must close the console instead of
       leaving cross-school data on screen with a Refresh button. */
    refetchInterval: 5 * 60_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const authed = meQuery.data?.authenticated === true;

  /* A 401 from any ops/analytics call re-probes the platform session; the
     probe's 401 path is the one that shows the signed-out gate. */
  useEffect(() => {
    const onExpired = () => queryClient.invalidateQueries({ queryKey: ['platform', 'me'] });
    window.addEventListener(PLATFORM_UNAUTHORIZED_EVENT, onExpired);
    return () => window.removeEventListener(PLATFORM_UNAUTHORIZED_EVENT, onExpired);
  }, [queryClient]);

  const healthQ = useQuery({
    queryKey: ['ops', 'health'],
    queryFn:  fetchHealth,
    staleTime: 60_000,
    enabled: authed,
  });
  const certsQ = useQuery({
    queryKey: ['ops', 'certs'],
    queryFn:  fetchCerts,
    staleTime: 5 * 60_000,
    enabled: authed,
  });
  const backupsQ = useQuery({
    queryKey: ['ops', 'backups-latest'],
    queryFn:  fetchBackups,
    staleTime: 60_000,
    enabled: authed,
  });
  const secQ = useQuery({
    queryKey: ['ops', 'security-stats'],
    queryFn:  fetchSecurityStats,
    staleTime: 60_000,
    enabled: authed,
  });
  const { data: healthRes, isLoading, isError, refetch } = healthQ;
  const certsRes = certsQ.data;
  const backupsRes = backupsQ.data;
  const secRes = secQ.data;
  /* Only this console's own sections drive the header "Checking…" state -
     useIsFetching() would light it up every 30 s from Live analytics' poll. */
  const fetchingAll = healthQ.isFetching || certsQ.isFetching || backupsQ.isFetching || secQ.isFetching;

  /* A failed refetch keeps React Query's previous data, so the console used
     to show hours-old numbers with live styling and no hint at all. Any
     errored section gets a visible "these may be stale" strip below. */
  const staleSections = [
    [healthQ, 'Health'], [certsQ, 'Releases'], [backupsQ, 'Backups'], [secQ, 'Security'],
  ].filter(([q]) => q.isError || q.isRefetchError).map(([, label]) => label);

  useEffect(() => {
    const previous = document.title;
    document.title = 'Platform Console · Msingi';
    return () => { document.title = previous; };
  }, []);
  const sec = secRes?.data;
  const backupsData = backupsRes?.data;
  const backups = backupsData?.backups ?? [];

  const d          = healthRes?.data;
  const certs      = certsRes?.data ?? [];

  /* Derive top-level gate statuses from engine summaries */
  const healthStatus     = d ? (d.health?.summary?.down > 0 ? 'error' : d.health?.summary?.degraded > 0 ? 'warn' : 'ok') : null;
  const integrityStatus  = d ? (d.integrity?.summary?.critical > 0 ? 'critical' : d.integrity?.summary?.warn > 0 ? 'warn' : 'ok') : null;
  const complianceStatus = d ? (d.compliance?.summary?.failed > 0 ? 'error' : d.compliance?.summary?.warned > 0 ? 'warn' : 'ok') : null;

  /* Gate after every hook so the hook order is identical on every render. */
  if (meQuery.isLoading) return <ConsoleGate state="checking" />;
  if (meQuery.isError)   return <ConsoleGate state="error" onRetry={() => meQuery.refetch()} />;
  if (!authed)           return <ConsoleGate state="signed-out" />;

  return (
    <div className="min-h-screen bg-slate-50">
      {/* ── Header ──────────────────────────────────────────── */}
      <header className="bg-white border-b border-slate-200 sticky top-0 z-10">
        <div className="max-w-5xl mx-auto px-6 py-3 sm:py-4 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-lg font-semibold text-slate-900 tracking-tight flex items-center gap-2">
              <Layers size={18} className="text-violet-600" />
              Platform Console
            </h1>
            {/* Hidden on phones: the sticky bar used to eat 111 px of a
                390 px viewport and wrap the subtitle to three lines. */}
            <p className="hidden sm:block text-xs text-slate-500 mt-0.5">
              Live analytics · Operational health · Integrity · Compliance · Release history
            </p>
          </div>
          <div className="flex items-center gap-3 flex-shrink-0">
            <a href="/platform" className={`text-xs font-medium text-slate-500 hover:text-slate-800 transition-colors whitespace-nowrap ${FOCUS}`}>
              Control panel
            </a>
            <button
              onClick={() => queryClient.invalidateQueries()}
              disabled={fetchingAll}
              aria-label="Refresh console"
              className={`flex items-center gap-1.5 text-xs px-3 py-1.5 min-h-10 sm:min-h-0 bg-slate-800 text-white rounded-lg hover:bg-slate-700 disabled:opacity-50 transition-colors ${FOCUS}`}
            >
              <RefreshCcw size={12} className={fetchingAll ? 'animate-spin' : ''} />
              {fetchingAll ? 'Checking…' : 'Refresh'}
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-6 py-6 space-y-5" aria-busy={fetchingAll}>

        <PlatformAnalytics />

        {/* A failed background refetch leaves the previous numbers on screen:
            say so, visibly, instead of implying they are live. */}
        {staleSections.length > 0 && (
          <div role="status" className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-800 flex items-start gap-2">
            <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
            <div className="flex-1">
              <span className="font-semibold">Live data could not be refreshed ({staleSections.join(', ')}).</span>{' '}
              Showing the last known values — they may be stale.
            </div>
            <button
              onClick={() => queryClient.invalidateQueries()}
              className={`underline font-semibold whitespace-nowrap ${FOCUS}`}
            >
              Retry
            </button>
          </div>
        )}

        {/* Loading */}
        {isLoading && (
          <div role="status" aria-live="polite" className="flex flex-col items-center justify-center py-20 gap-3 text-slate-500">
            <Loader2 size={28} className="animate-spin" />
            <p className="text-sm">Running platform health checks…</p>
          </div>
        )}

        {/* Error */}
        {!isLoading && (isError || !d) && (
          <div className="bg-red-50 border border-red-200 rounded-xl p-6 text-center space-y-2">
            <XCircle size={24} className="text-red-500 mx-auto" />
            <p className="text-sm font-medium text-red-700">Failed to load platform health data</p>
            <button onClick={() => refetch()} className="text-xs px-3 py-1.5 bg-red-600 text-white rounded-lg hover:bg-red-700">Retry</button>
          </div>
        )}

        {d && (<>

          {/* Verdict */}
          <VerdictBanner verdict={d.verdict} generatedAt={d.generatedAt} durationMs={d.durationMs} />

          {/* Gate cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <GateCard icon={Server}     label="Health"     value={d.health?.overall?.toUpperCase() ?? '—'}    status={healthStatus}     sub={`${d.health?.summary?.healthy ?? 0}/${d.health?.summary?.total ?? 0} checks`} />
            <GateCard icon={Database}   label="Integrity"  value={integrityStatus === 'ok' ? 'CLEAN' : `${(d.integrity?.summary?.critical ?? 0) + (d.integrity?.summary?.warn ?? 0)} issue(s)`} status={integrityStatus}  sub={`${d.integrity?.summary?.ok ?? 0} of ${d.integrity?.summary?.total ?? 0} rules clean`} />
            <GateCard icon={Lock}       label="Compliance" value={`${d.compliance?.score ?? 0}%`}             status={complianceStatus} sub={`${d.compliance?.summary?.passed ?? 0}/${d.compliance?.summary?.total ?? 0} checks`} />
            <GateCard icon={FileCheck}  label="Releases"   value={`${certs.length} certs`}                    status="ok"               sub={certs[0] ? `Latest: v${certs[0].version}` : 'No history'} />
          </div>

          {/* ── Health Engine ──────────────────────────────── */}
          <EngineSection
            icon={Server}
            title="Health Engine"
            badge={d.health?.overall}
            badgeColor={healthStatus === 'ok' ? 'bg-emerald-100 text-emerald-700' : healthStatus === 'warn' ? 'bg-amber-100 text-amber-700' : 'bg-red-100 text-red-700'}
          >
            <div>
              {(d.health?.checks ?? []).map(check => <CheckRow key={check.id} check={check} />)}
            </div>
          </EngineSection>

          {/* ── Integrity Engine ───────────────────────────── */}
          <EngineSection
            icon={Activity}
            title="Integrity Engine"
            badge={`${(d.integrity?.summary?.critical ?? 0) + (d.integrity?.summary?.warn ?? 0)} issue(s)`}
            badgeColor={(d.integrity?.summary?.critical ?? 0) > 0 ? 'bg-red-100 text-red-700' : (d.integrity?.summary?.warn ?? 0) > 0 ? 'bg-amber-100 text-amber-700' : 'bg-emerald-100 text-emerald-700'}
          >
            {d.integrity?.rules?.length > 0 ? (
              <div>
                {d.integrity.rules.map(rule => <CheckRow key={rule.id} check={{ ...rule, label: rule.label, detail: rule.skippedReason }} />)}
              </div>
            ) : (
              <p className="text-sm text-slate-500 italic">No integrity rules returned.</p>
            )}
          </EngineSection>

          {/* ── Compliance Engine ──────────────────────────── */}
          <EngineSection
            icon={ShieldCheck}
            title="Compliance Engine"
            badge={`${d.compliance?.score ?? 0}%`}
            badgeColor={complianceStatus === 'ok' ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-700'}
          >
            <div>
              {(d.compliance?.checks ?? []).map(check => <CheckRow key={check.id} check={check} />)}
            </div>
          </EngineSection>

          {/* Security Stats (PR #59 follow-up): live counters, not config checks */}
          <EngineSection
            icon={Lock}
            title="Security Stats"
            badge={sec ? `${sec.lockouts?.lockedNow ?? 0} locked` : '-'}
            badgeColor={sec && (sec.lockouts?.lockedNow > 0 || sec.incidents?.open > 0) ? 'bg-red-100 text-red-700' : sec?.audit?.critical24h > 0 ? 'bg-amber-100 text-amber-700' : 'bg-emerald-100 text-emerald-700'}
          >
            {!sec ? (
              <p className="text-sm text-slate-500 italic">Loading security counters…</p>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {/* A degraded payload must never read as a healthy green 0 (PR59 pre-merge review F1). */}
                  <GateCard icon={Lock} label="Locked now" value={sec.lockouts?.lockedNow ?? '—'} status={sec.degraded ? 'warn' : sec.lockouts?.lockedNow > 0 ? 'warn' : 'ok'} sub={`${sec.lockouts?.trackedAccounts ?? '—'} tracked accounts`} />
                  <GateCard icon={AlertTriangle} label="Failed logins 24h" value={sec.lockouts?.failed24h ?? '—'} status={sec.degraded ? 'warn' : sec.lockouts?.failed24h > 0 ? 'warn' : 'ok'} sub={`${sec.lockouts?.lockouts24h ?? '—'} lockouts · ${sec.lockouts?.failed7d ?? '—'} in 7d`} />
                  {/* Named "not heartbeat": this counts non-revoked session rows,
                      not presence, so it can read 3 while "Active now" reads 0. */}
                  <GateCard icon={Server} label="Sessions (not heartbeat)" value={sec.sessions?.active ?? '—'} status={sec.degraded ? 'warn' : 'ok'} sub={`${sec.sessions?.revoked24h ?? '—'} revoked in 24h`} />
                  <GateCard icon={FileCheck} label="Audit events 24h" value={sec.audit?.events24h ?? '—'} status={sec.degraded ? 'warn' : sec.audit?.critical24h > 0 ? 'error' : sec.audit?.warn24h > 0 ? 'warn' : 'ok'} sub={`${sec.audit?.critical24h ?? '—'} critical · ${sec.audit?.warn24h ?? '—'} warn`} />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="rounded-xl border border-slate-200 p-4">
                    <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide mb-2">Top targeted accounts (24h)</p>
                    {(sec.topTargetedAccounts ?? []).length === 0 ? (
                      <p className="text-xs text-slate-500 italic">No failed logins in the last 24 hours.</p>
                    ) : (
                      <ul className="space-y-1.5">
                        {sec.topTargetedAccounts.map(a => (
                          <li key={a.loginId} className="flex items-center justify-between text-xs">
                            <span className="text-slate-600 truncate">{a.loginId}</span>
                            <span className="font-semibold text-red-600">{a.count}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <div className="rounded-xl border border-slate-200 p-4">
                    <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide mb-2">Top targeted schools (24h)</p>
                    {(sec.topTargetedSchools ?? []).length === 0 ? (
                      <p className="text-xs text-slate-500 italic">No failed logins in the last 24 hours.</p>
                    ) : (
                      <ul className="space-y-1.5">
                        {sec.topTargetedSchools.map(s => (
                          <li key={s.schoolId} className="flex items-center justify-between text-xs">
                            <span className="text-slate-600 truncate">{s.schoolId}</span>
                            <span className="font-semibold text-red-600">{s.count}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
                <p className="text-[11px] text-slate-500">
                  Open platform incidents: <span className="font-semibold text-slate-600">{sec.incidents?.open ?? 0}</span>
                  {sec.degraded ? ' · some counters unavailable (degraded)' : ''}
                </p>
              </div>
            )}
          </EngineSection>

{/* Latest Backups (PR #59 follow-up): per-school recency from backup_logs */}
          <EngineSection
            icon={Database}
            title="Latest Backups"
            badge={backupsData ? `${backupsData.summary?.ok ?? 0}/${backupsData.summary?.schools ?? 0} current` : '-'}
            badgeColor={backupsData && (backupsData.summary?.failed > 0 || backupsData.summary?.never > 0) ? 'bg-red-100 text-red-700' : backupsData?.summary?.stale > 0 ? 'bg-amber-100 text-amber-700' : 'bg-emerald-100 text-emerald-700'}
          >
            {backupsQ.isPending ? (
              <p className="text-sm text-slate-500 italic">Loading backup status…</p>
            ) : backups.length === 0 ? (
              <p className="text-sm text-slate-500 italic">No nightly backup logs yet. The first scheduled run (23:00 Africa/Nairobi) will populate this list.</p>
            ) : (
              <div>
                <p className="text-xs text-slate-500 mb-3">
                  Storage: {backupsData.storage?.cloud ? `S3 · ${backupsData.storage.bucket}` : 'Local disk (ephemeral on Render — set BACKUP_S3_* for production)'} · Last platform run: {backupsData.summary?.lastRunAt ? new Date(backupsData.summary.lastRunAt).toLocaleString() : 'never'}
                </p>
                <div className="divide-y divide-slate-50">
                  {backups.map(b => { const [st, label] = backupStatusMeta[b.status] ?? ['skipped', b.status]; return (
                    <div key={b.schoolId} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
                      <StatusIcon status={st} size={14} />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-slate-700 truncate">{b.schoolName}{b.shrunk ? ' · shrunk' : ''}</p>
                        <p className="text-[11px] text-slate-500 mt-0.5 truncate">{b.filename || 'No file'}{b.error ? ` · ${b.error}` : ''}</p>
                      </div>
                      <span className={`text-xs font-semibold flex-shrink-0 ${statusColor[st] ?? 'text-slate-500'}`}>{label}</span>
                      {/* Metadata wraps to its own line on narrow screens (UI review: it used to squeeze the name to "S...") */}
                      <div className="order-last w-full pl-6 text-[11px] text-slate-500 sm:order-none sm:w-auto sm:pl-0 sm:text-right">
                        {b.lastSuccessAt && (<><span className="font-semibold text-slate-600">{fmtAge(b.lastSuccessAt)}</span>{' · '}</>)}
                        {b.encrypted ? 'encrypted' : 'plaintext'} · {b.cloudStorage ? 'cloud' : 'local'} · {fmtBytes(b.bytes)}{b.totalRecords ? ` · ${b.totalRecords.toLocaleString()} records` : ''}
                      </div>
                    </div> ); })}
                </div>
              </div>
            )}
          </EngineSection>

          {/* ── Release History ─────────────────────────────── */}
          <EngineSection icon={GitCommit} title="Release History" badge={`${certs.length} releases`} badgeColor="bg-slate-100 text-slate-600">
            <CertTrend certs={certs} />
            {certs.length === 0 && (
              <p className="text-xs text-slate-500 mt-3 bg-slate-50 rounded-lg p-3">
                No certificates in the database yet. Run{' '}
                <code className="bg-slate-100 px-1 rounded">npm run platform:release-cert</code>{' '}
                after each deploy to build your release history.
              </p>
            )}
          </EngineSection>

          {/* ── Pre-Release Smoke Checklist ─────────────────── */}
          <EngineSection icon={Eye} title="Pre-Release Smoke Checklist" defaultOpen={false}>
            <p className="text-xs text-slate-500 mb-3">Run against staging before every production deployment.</p>
            <div className="space-y-2">
              {[
                ['auth',    'Can log in as admin, teacher, parent, and student?'],
                ['shell',   'Dashboard loads with no console errors?'],
                ['students','Students list opens and search returns results?'],
                ['attend',  'Attendance can be submitted for today?'],
                ['finance', 'Finance invoice can be created and receipted?'],
                ['exams',   'Exam marks can be entered and saved?'],
                ['reports', 'Report card PDF downloads with correct student data?'],
                ['parent',  'Parent portal shows attendance and results?'],
                ['student', 'Student portal shows dashboard?'],
                ['logout',  'Logout clears session and redirects to login?'],
              ].map(([key, label]) => (
                <label key={key} className="flex items-center gap-2.5 cursor-pointer group">
                  <input type="checkbox" className="w-4 h-4 rounded accent-violet-600" />
                  <span className="text-sm text-slate-600 group-hover:text-slate-900">{label}</span>
                </label>
              ))}
            </div>
          </EngineSection>

        </>)}
      </main>
    </div>
  );
}
