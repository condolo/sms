/**
 * Msingi React API client
 * Adapted from js/api.js — same contract, React-compatible.
 */
import { detectSchool } from '@/utils/schoolDetect.js';

const BASE = '/api';

// ─── Error class ──────────────────────────────────────────────────────────────

export class APIError extends Error {
  constructor(code, message, status = 500, extra = {}) {
    super(message);
    this.name    = 'APIError';
    this.code    = code;
    this.status  = status;
    this.extra   = extra;
  }
}

// ─── Session helper ───────────────────────────────────────────────────────────
// Returns true when a user object is present in the local session store.
// Used to differentiate a session-expiry 401 from an unauthenticated 401.
// The JWT itself lives in an HttpOnly cookie and is never read by JS.

function isSessionActive() {
  try {
    const raw = localStorage.getItem('msingi_session');
    return !!(raw && JSON.parse(raw)?.user?.id);
  } catch {
    return false;
  }
}

// CSRF double-submit (security review, 2026-09) — csrf_token is issued
// alongside the school-tenant `token` cookie at login (server/routes/
// auth.js's _setAuthCookie), deliberately NOT httpOnly so this can read
// it back and echo it in a header on every state-changing request. See
// server/utils/csrf.js for why SameSite=Strict alone isn't sufficient
// (a sibling *.msingi.io subdomain is same-site, not cross-site).
// Exported: StudentProfile.jsx's account-action buttons (resend/create
// portal credentials, deactivate, reactivate) call fetch() directly
// instead of going through _req() below, so they need this too.
export function _csrfToken() {
  const m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

// ─── Core fetch ───────────────────────────────────────────────────────────────

async function _req(method, path, body = null, params = null, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (method !== 'GET') {
    const csrf = _csrfToken();
    if (csrf) headers['X-CSRF-Token'] = csrf;
  }

  // Auto-send the school slug on every request so the server can resolve
  // the tenant without the user typing it. Detected from subdomain first,
  // then ?school= query param, then localStorage.
  //
  // opts.schoolSlug is an explicit override that WINS over all three —
  // required for organization-first login's post-credential-check calls
  // (verify-otp before a school-scoped JWT exists yet): on the org's
  // shared subdomain, detectSchool() resolves to the ORGANIZATION's own
  // slug (subdomain detection can't distinguish the two), which sits
  // ABOVE localStorage in priority — so priming localStorage alone is
  // not sufficient to make the right slug win once a real subdomain or
  // ?school= param is present. An explicit override is the only thing
  // that reliably beats it.
  const { slug } = detectSchool();
  const effectiveSlug = opts.schoolSlug || slug;
  if (effectiveSlug) headers['X-School-Slug'] = effectiveSlug;

  let url = `${BASE}${path}`;
  if (params) {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).filter(([, v]) => v != null && v !== '')),
    ).toString();
    if (qs) url += `?${qs}`;
  }

  const res = await fetch(url, {
    method,
    headers,
    credentials: 'include', // send HttpOnly auth cookie automatically
    body: body ? JSON.stringify(body) : undefined,
  });

  const json = await res.json().catch(() => null);

  /* Expired demo tenant: the server blocks every authenticated request.
     Send the user to the branded expiry page (data is still recoverable). */
  if (res.status === 403 && json?.error?.code === 'DEMO_EXPIRED') {
    const { slug } = detectSchool();
    localStorage.removeItem('msingi_session');
    window.location.assign(`/demo-expired${slug ? `?school=${encodeURIComponent(slug)}` : ''}`);
    throw new APIError('DEMO_EXPIRED', json?.error?.message || 'This demo has ended.', 403);
  }

  if (res.status === 401) {
    // Only treat as session expiry if a session was active.
    // Unauthenticated requests (login, OTP verify, etc.) should show the
    // actual server error ("Invalid email or password") — not "Session expired".
    if (isSessionActive()) {
      localStorage.removeItem('msingi_session');
      window.dispatchEvent(new CustomEvent('api:unauthorized'));
      throw new APIError('UNAUTHORIZED', 'Session expired. Please log in again.', 401);
    }
    // No session — pass through the actual server error message
    const msg = typeof json?.error === 'string' ? json.error
              : json?.error?.message ?? json?.message ?? 'Invalid credentials.';
    throw new APIError('UNAUTHORIZED', msg, 401, json ?? {});
  }

  if (!res.ok) {
    // Handle both { error: 'string' } and { error: { code, message } } shapes
    const errBody = json?.error;
    const code    = typeof errBody === 'object' ? (errBody?.code ?? 'SERVER_ERROR') : 'SERVER_ERROR';
    let message = typeof errBody === 'string'  ? errBody
                : errBody?.message ?? json?.message ?? 'An error occurred';
    // Validation failures carry the offending fields; name them so the user
    // can see what to fix instead of only "Validation failed".
    if (Array.isArray(errBody?.issues) && errBody.issues.length) {
      message = `${message}: ${errBody.issues.map(i => `${i.field || 'field'} — ${i.message}`).join('; ')}`;
    }
    throw new APIError(code, message, res.status, json ?? {});
  }

  return json;
}

// ─── Method helpers ───────────────────────────────────────────────────────────

export const _get = (path, params)       => _req('GET',    path, null, params);
const _post   = (path, body, opts)   => _req('POST',   path, body, null, opts);
const _put    = (path, body)         => _req('PUT',    path, body);
const _patch  = (path, body)         => _req('PATCH',  path, body);
const _delete = (path, body)         => _req('DELETE', path, body);

// Shared blob-download helper for PDF-generating GET routes (report
// cards, cover sheets, payslips) — fetches with the same school-slug
// header / credentials _req() uses, then triggers a browser download.
async function _downloadPdf(path, filename, params) {
  const { slug } = detectSchool();
  const headers = {};
  if (slug) headers['X-School-Slug'] = slug;
  const qs = params
    ? new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v != null && v !== ''))).toString()
    : '';
  const res = await fetch(`${BASE}${path}${qs ? `?${qs}` : ''}`, { headers, credentials: 'include' });
  if (!res.ok) {
    const json = await res.json().catch(() => null);
    throw new APIError('PDF_FAILED', json?.error?.message ?? 'Failed to generate PDF', res.status);
  }
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(a.href);
}

// Blob-download for an arbitrary binary route (message attachments) —
// same headers/credentials as _downloadPdf, but the server already names
// the file in Content-Disposition, so prefer that over anything we pass.
async function _downloadAttachment(path, fallbackName = 'attachment') {
  const { slug } = detectSchool();
  const headers = {};
  if (slug) headers['X-School-Slug'] = slug;
  const res = await fetch(`${BASE}${path}`, { headers, credentials: 'include' });
  if (!res.ok) {
    const json = await res.json().catch(() => null);
    throw new APIError('ATTACHMENT_FAILED', json?.error?.message ?? 'Failed to download attachment', res.status);
  }
  const disposition = res.headers.get('Content-Disposition') || '';
  // Prefer the RFC 5987 UTF-8 name; decode it defensively (a malformed
  // percent sequence must not break the download). The plain filename=
  // fallback is taken literally — it is not percent-encoded, so calling
  // decodeURIComponent on it would throw for names like "100% report.pdf".
  const star = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  let filename = fallbackName;
  if (star) {
    try { filename = decodeURIComponent(star[1]); }
    catch { filename = fallbackName; }
  } else {
    const plain = disposition.match(/filename="([^"]*)"/i) || disposition.match(/filename=([^;]+)/i);
    if (plain && plain[1].trim()) filename = plain[1].trim();
  }
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(a.href);
}

// POST counterpart to _downloadPdf — for a PDF-generating route whose
// input is a JSON body too large/structured for a query string (a draft
// report card preview: student, subjects, config, etc., same payload
// previewHtml already sends). Same school-slug header, credentials, and
// blob-download trigger; adds the CSRF header _postFile already needs
// for a mutating-shaped POST.
async function _downloadPdfPost(path, filename, body) {
  const { slug } = detectSchool();
  const headers = { 'Content-Type': 'application/json' };
  if (slug) headers['X-School-Slug'] = slug;
  const csrf = _csrfToken();
  if (csrf) headers['X-CSRF-Token'] = csrf;
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST', headers, credentials: 'include', body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) {
    const json = await res.json().catch(() => null);
    throw new APIError('PDF_FAILED', json?.error?.message ?? 'Failed to generate PDF', res.status);
  }
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(a.href);
}

// Sends a raw file (docx binary or csv text) as the request body with its
// real Content-Type, rather than JSON-wrapping it — matches the server's
// own expectation (express.raw/express.text on that specific route, same
// pattern already used for CSV bulk imports elsewhere in this app). params
// carry the pre-selected classId/subjectId/academicYearId/termId/
// streamIds as query string, exactly as the import preview route expects.
async function _postFile(path, file, contentType, params) {
  const { slug } = detectSchool();
  const headers = { 'Content-Type': contentType };
  if (slug) headers['X-School-Slug'] = slug;
  const csrf = _csrfToken();
  if (csrf) headers['X-CSRF-Token'] = csrf;
  const qs = params
    ? new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v != null && v !== ''))).toString()
    : '';
  const res = await fetch(`${BASE}${path}${qs ? `?${qs}` : ''}`, {
    method: 'POST', headers, credentials: 'include', body: file,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const errBody = json?.error;
    const code    = typeof errBody === 'object' ? (errBody?.code ?? 'SERVER_ERROR') : 'SERVER_ERROR';
    const message = typeof errBody === 'string'  ? errBody : errBody?.message ?? 'Import failed';
    throw new APIError(code, message, res.status, json ?? {});
  }
  return json;
}

// Generic CRUD factory
function _resource(base) {
  return {
    list:   (params)     => _get(`/${base}`, params),
    get:    (id)         => _get(`/${base}/${id}`),
    create: (data)       => _post(`/${base}`, data),
    update: (id, data)   => _put(`/${base}/${id}`, data),
    remove: (id)         => _delete(`/${base}/${id}`),
  };
}

// ─── Named modules ────────────────────────────────────────────────────────────

export const publicApi = {
  /** Fetch school branding — no auth required */
  schoolInfo: (slug) => _get(`/public/school-info${slug ? `?slug=${slug}` : ''}`),
  /** Resolve a slug to a school or a shared-login organization — no auth required */
  resolvePortal: (slug) => _get(`/public/resolve-portal${slug ? `?slug=${slug}` : ''}`),
  /** The school's public admissions enquiry form — no auth required.
      These two use the standard { success, data } envelope (the branding
      helpers above answer raw), so unwrap here; screens see plain payloads. */
  enquiryConfig: (slug) => _get(`/public/enquiry/${encodeURIComponent(slug)}`)
    .then((res) => (res && res.data !== undefined ? res.data : res)),
  submitEnquiry: (slug, data) => _post(`/public/enquiry/${encodeURIComponent(slug)}`, data)
    .then((res) => (res && res.data !== undefined ? res.data : res)),
  /** Public schools directory + per-school landing page (on by default;
      a school can opt out in Settings) — no auth required. Same
      { success, data } envelope as the enquiry helpers, so unwrap here.
      A 404 still throws APIError with status 404 (callers distinguish
      "hidden or unknown" from a real error). */
  schoolsDirectory: ({ q, page, limit } = {}) => _get('/public/schools', { q, page, limit })
    .then((res) => (res && res.data !== undefined ? res.data : res)),
  schoolProfile: (slug) => _get(`/public/schools/${encodeURIComponent(slug)}`)
    .then((res) => (res && res.data !== undefined ? res.data : res)),
  /** Public school careers index (school branding + open vacancies) —
      no auth required. 404 still throws an APIError with status 404. */
  schoolCareers: (slug) => _get(`/public/schools/${encodeURIComponent(slug)}/careers`)
    .then((res) => (res && res.data !== undefined ? res.data : res)),
  /** Public job vacancy + application form at /careers/:schoolSlug/:token
      — no auth required. Same { success, data } envelope, so unwrap here;
      a 404/409 still throws APIError with the status preserved. */
  jobOpening: (schoolSlug, token) => _get(`/public/jobs/${encodeURIComponent(schoolSlug)}/${encodeURIComponent(token)}`)
    .then((res) => (res && res.data !== undefined ? res.data : res)),
  applyForJob: (schoolSlug, token, payload) => _post(`/public/jobs/${encodeURIComponent(schoolSlug)}/${encodeURIComponent(token)}/apply`, payload)
    .then((res) => (res && res.data !== undefined ? res.data : res)),
};

export const platformSettings = {
  get: () => _get('/platform/settings'),
  update: (data) => _put('/platform/settings', data),
};

export const auth = {
  login:           (credentials)  => _post('/auth/login', credentials),
  verifyOtp:       (data, opts)   => _post('/auth/verify-otp', data, opts),
  forceChange:     (data, opts)   => _post('/auth/force-change', data, opts),
  // Reset by link. forgotPassword always answers the same way (it must not
  // reveal whether an address is enrolled), so the UI cannot tell "sent" from
  // "no such user" — and should not try.
  forgotPassword:  (data)         => _post('/auth/forgot-password', data),
  resetPassword:   (data)         => _post('/auth/reset-password', data),
  logout:          ()             => _post('/auth/logout'),
  ping:            ()             => _post('/auth/ping'),
  me:              ()             => _get('/auth/me'),
  changePassword:  (data)         => _post('/auth/change-password', data),
  permissions:     ()             => _get('/auth/permissions'),
  sessions:        ()             => _get('/auth/sessions'),
  terminateSession:(id)           => _delete(`/auth/sessions/${id}`),
  revokeAllSessions:(userId)      => _post('/auth/sessions/revoke-all', { userId }),
  switchSchool:    (schoolId)     => _post('/auth/switch-school', { schoolId }),
  exchange:        (code)         => _post('/auth/exchange', { code }),
  orgLogin:        (data)         => _post('/auth/org-login', data),
  completeOrgLogin:(data)         => _post('/auth/complete-org-login', data),

  /* App-lock PIN (server/routes/pin.js) — a 4-digit unlock for an ALREADY
     signed-in session, never a second login. The server therefore answers a
     wrong PIN with 400 (not 401: a 401 would sign the app out), 409 when no
     PIN is set yet, and 423 after five failures (15-min server-side lock).
     Every body is { error: { code, message } } WITHOUT a success:false flag,
     which _req() still unwraps into APIError.code — so callers switch on
     err.code (PIN_WEAK / PIN_WRONG / PIN_REQUIRED / PIN_CURRENT_REQUIRED /
     PIN_NOT_SET / PIN_LOCKED) rather than on the message text. */
  pin: {
    /** { enabled, lockedForMinutes, attemptsRemaining } */
    status: ()        => _get('/auth/pin'),
    /** set/change a PIN — currentPin is required once one exists */
    set:    (data)    => _post('/auth/pin', data),
    /** unlock check — { ok: true }. The app's lock screen is the caller:
        the web manages the PIN (Settings → Account) but never asks for it. */
    verify: (data)    => _post('/auth/pin/verify', data),
    /** clear without knowing it (requires a fresh re-auth on the server) */
    forgot: ()        => _post('/auth/pin/forgot', {}),
    remove: (data)    => _delete('/auth/pin', data),
  },
};

export const profile = {
  get:                ()       => _get('/users/me'),
  update:             (data)   => _put('/users/me', data),
  uploadPhoto:        (data)   => _put('/users/me/photo', data),
  removePhoto:        ()       => _delete('/users/me/photo'),
  photoUrl:           (userId, schoolId) => schoolId ? `/api/users/${userId}/photo?schoolId=${encodeURIComponent(schoolId)}` : `/api/users/${userId}/photo`,
  staffRecord:        ()       => _get('/teachers/me'),
  updateStaffRecord:  (data)   => _put('/teachers/me', data),
  meetingLinks:       ()       => _get('/users/me/meeting-links'),
  saveMeetingLinks:   (data)   => _put('/users/me/meeting-links', data),
};

export const students = {
  ..._resource('students'),
  stats:              ()           => _get('/students/stats'),
  bulkImport:         (data)       => _post('/students/bulk', data),
  purge:              (ids)        => _req('DELETE', '/students/purge', { ids }),
  bulkPortalAccounts: (ids)        => _post('/students/bulk-portal-accounts', { studentIds: ids }),
  activateAllPortalAccounts: ()    => _post('/students/bulk-portal-accounts', { all: true }),
  bulkResetPortalPasswords: (classId, opts = {}) => _post('/students/bulk-reset-portal-passwords', { classId, ...opts }),
  deactivate:         (id, data)   => _req('PATCH', `/students/${id}/deactivate`, data),
  reactivate:         (id)         => _req('PATCH', `/students/${id}/reactivate`, {}),
  promote:            (data)       => _post('/students/promote', data),
  duplicates:         ()           => _get('/students/duplicates'),
  resolveDuplicate:   (data)       => _post('/students/duplicates/resolve', data),
  resolveDuplicatesBulk: (resolutions) => _post('/students/duplicates/resolve-bulk', { resolutions }),
};

export const teachers = {
  ..._resource('teachers'),
  bulkRemove: (ids) => _delete('/teachers/bulk', { ids }),
  unlinkedAccounts: () => _get('/teachers/unlinked-accounts'),
};

export const classes = {
  ..._resource('classes'),
  students: (classId, params) => _get(`/classes/${classId}/students`, params),
};

export const streams = {
  ..._resource('streams'),
  students: (streamId, params) => _get(`/streams/${streamId}/students`, params),
  movePreview: (streamId, data) => _post(`/streams/${streamId}/move-to-class/preview`, data),
  moveToClass: (streamId, data) => _post(`/streams/${streamId}/move-to-class`, data),
  moves:       (params)         => _get('/streams/moves', params),
  undoMove:    (moveId)         => _post(`/streams/moves/${moveId}/undo`, {}),
};

export const attendance = {
  list:         (params) => _get('/attendance', params),
  summary:      (params) => _get('/attendance/summary', params),
  schoolReport: (params) => _get('/attendance/school-report', params),
  absentees:    (params) => _get('/attendance/absentees', params),
  upsert:       (data)   => _post('/attendance', data),
  bulkMark:     (data)   => _post('/attendance/bulk', data),
  conflicts: {
    list:    (params) => _get('/attendance/conflicts', params),
    resolve: (id, reason) => _put(`/attendance/conflicts/${id}/resolve`, { reason }),
  },
  absenteeOfficerConfig: {
    get:  ()      => _get('/attendance/absentee-officer-config'),
    save: (steps) => _put('/attendance/absentee-officer-config', { steps }),
  },
  conflictOfficerConfig: {
    get:  ()      => _get('/attendance/conflict-officer-config'),
    probe: ()     => _get('/attendance/conflict-officer-config/probe'),
    save: (steps) => _put('/attendance/conflict-officer-config', { steps }),
  },
};

/* Extra-curricular: the activity catalogue and which students are enrolled.
   Billing reads these through finance.termBilling below. */
export const extracurricular = {
  activities: {
    list:   ()           => _get('/extracurricular/activities'),
    create: (data)       => _post('/extracurricular/activities', data),
    update: (id, data)   => _put(`/extracurricular/activities/${id}`, data),
  },
  enrolments: {
    list:   (params)     => _get('/extracurricular/enrolments', params),
    create: (data)       => _post('/extracurricular/enrolments', data),
    // One activity, the same dates, several students; each gets their own record.
    createBulk: (data)   => _post('/extracurricular/enrolments/bulk', data),
    end:    (id, endDate) => _put(`/extracurricular/enrolments/${id}/end`, { endDate }),
  },
};

export const finance = {
  // Term billing: transport and extra-curricular charges onto each student's
  // invoice for one term. preview writes nothing; generate is idempotent.
  termBilling: {
    preview:  (data) => _post('/finance/term-billing/preview', data),
    generate: (data) => _post('/finance/term-billing/generate', data),
    // Bursar's early-payment step: change the deadline or percentage, then confirm.
    earlyPayments:      (termId) => _get('/finance/term-billing/early-payments', { termId }),
    changeEarlyPayment: (id, data) => _put(`/finance/invoices/${id}/early-payment`, data),
    confirmEarlyPayment: (id) => _post(`/finance/invoices/${id}/early-payment/confirm`),
  },
  // Regular / part-time learners (schools that switched it on).
  learnerRates:    { get: (owner) => _get('/finance/learner-rates', owner) },
  partTimeBilling: {
    preview:  (data) => _post('/finance/part-time-billing/preview', data),
    generate: (data) => _post('/finance/part-time-billing/generate', data),
    confirmExcused: (markIds) => _post('/finance/part-time-billing/confirm-excused', { markIds }),
  },
  invoices: {
    ..._resource('finance/invoices'),
    // Pre-existing bug fixed in passing (2026-09): this called a PATCH
    // .../void route that has never existed server-side — the server's
    // void action is DELETE /finance/invoices/:id (see _resource's own
    // `remove` above, which already hits the right route). The "Void
    // invoice" button in InvoicesTab.jsx was silently 404ing.
    // seenPaid: the amount paid as shown on screen, so a payment just recorded by someone else stops the void.
    void: (id, seenPaid) => _delete(`/finance/invoices/${id}`, { seenPaid }),
    issue: (id) => _patch(`/finance/invoices/${id}/issue`),
  },
  payments: {
    list:   (params) => _get('/finance/payments', params),
    record: (data)   => _post('/finance/payments', data),
    reverse: (id, data) => _post(`/finance/payments/${id}/reverse`, data),
  },
  // M-Pesa money that is on no invoice yet (v5.329.0).
  unmatched: {
    list:        (params)     => _get('/finance/mpesa-unmatched', params),
    match:       (id, data)   => _post(`/finance/mpesa-unmatched/${id}/match`, data),
    matchIncome: (id, data)   => _post(`/finance/mpesa-unmatched/${id}/match-income`, data),
    setAside:    (id, reason) => _post(`/finance/mpesa-unmatched/${id}/set-aside`, { reason }),
    bringBack:   (id)         => _post(`/finance/mpesa-unmatched/${id}/bring-back`, {}),
  },
  // Income, Expenses and Accounts, for schools that switched them on (v5.329.0, v5.330.0).
  fullFinance: (enabled) => _put('/finance/full-finance', { enabled }),
  income: {
    overview: (params)   => _get('/finance/income/overview', params),
    list:     (params)   => _get('/finance/income', params),
    other:    (data)     => _post('/finance/income/other', data),
    reverse:  (id, data) => _post(`/finance/income/receipts/${id}/reverse`, data),
    settings:  { get: () => _get('/finance/income/settings'), save: (data) => _put('/finance/income/settings', data) },
    items:     _resource('finance/income/items'),
    parents:    (params) => _get('/finance/income/parents', params),
    stockItems: (params) => _get('/finance/income/stock-items', params),
    customers: _resource('finance/income/customers'),
    invoices: {
      ..._resource('finance/income/invoices'),
      issue:   (id)         => _post(`/finance/income/invoices/${id}/issue`, {}),
      void:    (id, reason) => _post(`/finance/income/invoices/${id}/void`, { reason }),
      receive: (id, data)   => _post(`/finance/income/invoices/${id}/payments`, data),
    },
  },
  expenses: {
    overview:  (params)   => _get('/finance/expenses/overview', params),
    list:      (params)   => _get('/finance/expenses', params),
    reverse:   (id, data) => _post(`/finance/expenses/payments/${id}/reverse`, data),
    payroll:   (params)   => _get('/finance/expenses/payroll', params),
    stockCategories: { get: () => _get('/finance/expenses/stock-categories'), save: (data) => _put('/finance/expenses/stock-categories', data) },
    requests:  { list: (params) => _get('/finance/expenses/requests', params), close: (id, reason) => _post(`/finance/expenses/requests/${id}/close`, { reason }) },
    budgetChoices: ()     => _get('/finance/expenses/budget-choices'),
    budgetCheck: (data)   => _post('/finance/expenses/budget-check', data),
    suppliers: _resource('finance/expenses/suppliers'),
    settings:  { get: () => _get('/finance/expenses/settings'), save: (data) => _put('/finance/expenses/settings', data) },
    rules:     { get: () => _get('/finance/expenses/approval-rules'), save: (data) => _put('/finance/expenses/approval-rules', data) },
    approvals: { list: () => _get('/finance/expenses/approvals'), mine: () => _get('/finance/expenses/approvals/mine') },
    bills: {
      ..._resource('finance/expenses/bills'),
      void:   (id, reason) => _post(`/finance/expenses/bills/${id}/void`, { reason }),
      pay:    (id, data)   => _post(`/finance/expenses/bills/${id}/payments`, data),
      decide: (id, data)   => _post(`/finance/expenses/bills/${id}/decide`, data),
    },
  },
  budgets: { ..._resource('finance/budgets'), periods: () => _get('/finance/budgets/periods') },
  reports: {
    periods:      ()       => _get('/finance/reports/periods'),
    money:        (params) => _get('/finance/reports/money', params),
    owedToSchool: (params) => _get('/finance/reports/owed-to-school', params),
    owedBySchool: (params) => _get('/finance/reports/owed-by-school', params),
    paidTo:       (params) => _get('/finance/reports/paid-to', params),
  },
  accounts: {
    ..._resource('finance/accounts'),
    statement:  (id, params) => _get(`/finance/accounts/${id}/statement`, params),
    tick:       (id, data)   => _put(`/finance/accounts/${id}/ticks`, data),
    options:    ()     => _get('/finance/accounts/options'),
    uploads: {
      list:   (id, params) => _get(`/finance/accounts/${id}/statements`, params),
      check:  (id, data)   => _post(`/finance/accounts/${id}/statements/check`, data),
      create: (id, data)   => _post(`/finance/accounts/${id}/statements`, data),
    },
    methodRule: (data) => _put('/finance/accounts/method-rule', data),
  },
  // Uploaded bank and M-Pesa statements (v5.333.0): a draft until each line is confirmed.
  statements: {
    get:      (id)       => _get(`/finance/statements/${id}`),
    remove:   (id, data) => _post(`/finance/statements/${id}/remove`, data),
    match:    (id, data) => _post(`/finance/statements/${id}/match`, data),
    plan:     (id, data) => _post(`/finance/statements/${id}/plan`, data),
    leaveOut: (id, data) => _post(`/finance/statements/${id}/leave-out`, data),
    confirm:  (lineId, data) => _post(`/finance/statement-lines/${lineId}/confirm`, data),
    reopen:   (lineId, data) => _post(`/finance/statement-lines/${lineId}/reopen`, data),
  },
  transfers: {
    list:   (params)     => _get('/finance/transfers', params),
    create: (data)       => _post('/finance/transfers', data),
    cancel: (id, reason) => _post(`/finance/transfers/${id}/cancel`, { reason }),
  },
  feeStructures: {
    list:     ()           => _get('/finance/fee-structures'),
    create:   (data)       => _post('/finance/fee-structures', data),
    update:   (id, data)   => _put(`/finance/fee-structures/${id}`, data),
    remove:   (id)         => _delete(`/finance/fee-structures/${id}`),
    generate: (id)         => _post(`/finance/fee-structures/${id}/generate`),
  },
  feeConfig: {
    get:  ()     => _get('/finance/fee-config'),
    save: (data) => _put('/finance/fee-config', data),
  },
  invoiceReminderConfig: {
    get:  ()     => _get('/finance/invoice-reminder-config'),
    save: (data) => _put('/finance/invoice-reminder-config', data),
  },
  discountPolicies: {
    list:   ()          => _get('/finance/discount-policies'),
    create: (data)       => _post('/finance/discount-policies', data),
    update: (id, data)   => _put(`/finance/discount-policies/${id}`, data),
    remove: (id)         => _delete(`/finance/discount-policies/${id}`),
  },
  summary: (params) => _get('/finance/summary', params),
};

export const behaviour = {
  /** Totals over every incident, worked out on the server (v5.276.0): { allTime, sinceReset, resetAt, houses } */
  totals: () => _get('/behaviour/totals'),
  incidents: {
    ..._resource('behaviour/incidents'),
    summary: (params) => _get('/behaviour/incidents/summary', params),
    exportPdf: (params) => _downloadPdf('/behaviour/incidents/export-pdf', `behaviour-incidents-${new Date().toISOString().slice(0, 10)}.pdf`, params),
  },
  appeals: {
    list:    (params)       => _get('/behaviour/appeals', params),
    create:  (data)         => _post('/behaviour/appeals', data),
    resolve: (id, data)     => _patch(`/behaviour/appeals/${id}/resolve`, data),
  },
  categories: _resource('behaviour/categories'),
  officerConfig: {
    get:  ()     => _get('/behaviour/officer-config'),
    save: (data) => _put('/behaviour/officer-config', data),
  },
  pointsReset: {
    create: (data) => _post('/behaviour/points-reset', data ?? {}),
    latest: ()     => _get('/behaviour/points-reset/latest'),
  },
  subjectOptions: (studentId) => _get('/behaviour/subject-options', { studentId }),
  // Parent replies on entries (v5.266.0)
  replies: {
    inbox:  ()                         => _get('/behaviour/replies'),
    thread: (incidentId)               => _get(`/behaviour/incidents/${incidentId}/replies`),
    send:   (incidentId, parentUserId, body) => _post(`/behaviour/incidents/${incidentId}/replies`, { parentUserId, body }),
  },
};

export const medical = {
  visits:  _resource('medical/visits'), // no update() — visits are never edited, only logged or soft-deleted
  alerts:  { list: () => _get('/medical/alerts') },
  access:  () => _get('/medical/access'),   // what this person may do here (v5.285.0)
  settings: { get: () => _get('/medical/settings'), update: (data) => _put('/medical/settings', data) },
  students: (q) => _get('/medical/students', { q }),
  reports: { summary: (params) => _get('/medical/reports', params) },
};

export const inventory = {
  categories:   _resource('inventory/categories'),
  items:        _resource('inventory/items'),
  transactions: {
    list:   (params) => _get('/inventory/transactions', params),
    create: (data)    => _post('/inventory/transactions', data),
  },
  requisitions: {
    list:    (params)     => _get('/inventory/requisitions', params),
    create:  (data)       => _post('/inventory/requisitions', data),
    advance: (id, data)   => _patch(`/inventory/requisitions/${id}/advance`, data),
    financeOptions: ()    => _get('/inventory/requisitions/finance-options'),
    fulfill: (id, data)   => _post(`/inventory/requisitions/${id}/fulfill`, data ?? {}),
    workflowConfig: {
      get:  ()     => _get('/inventory/requisitions/workflow-config'),
      save: (data) => _put('/inventory/requisitions/workflow-config', data),
    },
  },
};

export const exams = {
  ..._resource('exams'),
  announceSitting: (data)        => _post('/exams/announce', data),
  statusHistory: (id)       => _get(`/exams/${id}/status-history`),
};

export const assignments = {
  list:        (params)     => _get('/assignments', params),
  get:         (id)         => _get(`/assignments/${id}`),
  create:      (data)       => _post('/assignments', data),
  update:      (id, data)   => _patch(`/assignments/${id}`, data),
  remove:      (id)         => _delete(`/assignments/${id}`),
  submissions: (id)         => _get(`/assignments/${id}/submissions`),
  grade:       (id, data)   => _post(`/assignments/${id}/grade`, data),
  reopen:      (id, studentId) => _post(`/assignments/${id}/submissions/${studentId}/reopen`, {}),
  submit:      (id, data)   => _post(`/assignments/${id}/submit`, data),
  exceptions:  (params)     => _get('/assignments/exceptions', params),

  // Structured work + files (2026-11)
  start:              (id)     => _post(`/assignments/${id}/start`, {}),
  presignAttachment:  (id, data) => _post(`/assignments/${id}/attachments/presign`, data),
  confirmAttachment:  (id, attId) => _post(`/assignments/${id}/attachments/${attId}/confirm`, {}),
  attachmentUrl:      (id, attId) => `/api/assignments/${id}/attachments/${attId}`,
  questionBank:       (params) => _get('/assignments/question-bank', params),
  saveQuestion:       (data)   => _post('/assignments/question-bank', data),
  deleteQuestion:     (id)     => _delete(`/assignments/question-bank/${id}`),
};

/** Upload one file for an assignment/submission. Returns the attachment id.
 *  Uses the presigned URL when object storage is configured, otherwise the
 *  server's local upload route. Both paths send the bytes, not JSON. */
export async function uploadAssignmentFile(assignmentId, file) {
  const presign = await assignments.presignAttachment(assignmentId, {
    fileName: file.name,
    mimeType: file.type || 'application/octet-stream',
    size: file.size,
  });
  const meta = presign.data;
  const headers = { 'Content-Type': file.type || 'application/octet-stream' };
  if (meta.mode === 'local') {
    const csrf = _csrfToken();
    if (csrf) headers['X-CSRF-Token'] = csrf;
  } else {
    Object.assign(headers, meta.headers || {});
  }
  const put = await fetch(meta.uploadUrl, {
    method: 'PUT',
    headers,
    credentials: 'include',
    body: file,
  });
  if (!put.ok) {
    const b = await put.json().catch(() => ({}));
    throw new APIError('UPLOAD_FAILED', b.error?.message || b.error || 'The file upload failed.', put.status);
  }
  if (meta.mode === 's3') await assignments.confirmAttachment(assignmentId, meta.attachmentId);
  return meta.attachmentId;
}

export const assessment = {
  // Config
  getConfig:    (params)     => _get('/assessment/config', params),
  updateConfig: (data)       => _patch('/assessment/config', data),

  // Assessment Types (full CRUD — deep DB)
  getTypes:    ()            => _get('/assessment/types'),
  earlierNames: (params)     => _get('/assessment/types/earlier-names', params),
  addType:     (data)        => _post('/assessment/types', data),
  saveTypes:   (data)        => _put('/assessment/types', data),          // bulk replace
  deleteType:  (key)         => _delete(`/assessment/types/${encodeURIComponent(key)}`),

  // Schedule
  getSchedule:    (params)   => _get('/assessment/schedule', params),
  upsertSchedule: (data)     => _put('/assessment/schedule', data),
  deleteSchedule: (id)       => _delete(`/assessment/schedule/${id}`),
  lockSchedule:   (id, data) => _post(`/assessment/schedule/${id}/lock`, data ?? {}),
  unlockSchedule: (id, data) => _post(`/assessment/schedule/${id}/unlock`, data ?? {}),

  // Marks
  getMarks:     (params)     => _get('/assessment/marks', params),
  marksSummary: (params)     => _get('/assessment/marks/summary', params),
  enterMark:    (data)       => _post('/assessment/marks', data),
  bulkMarks:    (data)       => _post('/assessment/marks/bulk', data),
  deleteMark:   (id)         => _delete(`/assessment/marks/${id}`),
  // Part-time handover (v5.340.0): learners whose subject a session teacher owns.
  myHandovers:  ()           => _get('/assessment/handovers/mine'),
  handovers:    (params)     => _get('/assessment/handovers', params),

  // MarkList (2026-10-18) — every subject for a class/sitting as columns
  // in one table, so a missing mark doesn't need checking subject by subject.
  markList:       (params)     => _get('/assessment/mark-list', params),
  markListExport: (params)     => _downloadPdf('/assessment/mark-list/export', 'mark-list.csv', params),

  // Report
  report:       (params)     => _get('/assessment/report', params),

  // Analytics — school-wide (or scoped-to-teacher) average-per-subject,
  // with a previous-term/previous-year comparison. See ReportsPage.jsx's
  // Academic tab.
  analytics:    (params)     => _get('/assessment/analytics', params),
  analyticsPdf: (params)     => _downloadPdf('/assessment/analytics/export.pdf', `assessment-analytics-${new Date().toISOString().slice(0, 10)}.pdf`, params),

  // Reminders
  reminders:    (params)     => _get('/assessment/reminders', params),
  notify:       (data)       => _post('/assessment/reminders/notify', data),

  // Grade Scales (full CRUD — grade_boundaries collection)
  getGradeScales:    (params)  => _get('/assessment/grade-scales', params),
  createGradeScale:  (data)    => _post('/assessment/grade-scales', data),
  updateGradeScale:  (id, data) => _put(`/assessment/grade-scales/${id}`, data),
  deleteGradeScale:  (id)      => _delete(`/assessment/grade-scales/${id}`),
};

export const admissions = {
  ..._resource('admissions'),
  changeStage: (id, data) => _patch(`/admissions/${id}/stage`, data),
  stats:       (params)   => _get('/admissions/stats', params),
  enroll:      (id)       => _post(`/admissions/${id}/enroll`, {}), // 2026-09 — creates the real Student record
};

// Part-timers' own sessions (v5.338.0) — any time on any day, outside the bell schedule.
export const partTimeSessions = {
  list:       (params)   => _get('/part-time-sessions', params),
  my:         (date)     => _get('/part-time-sessions/my', date ? { date } : undefined),
  forStudent: (id)       => _get(`/part-time-sessions/student/${encodeURIComponent(id)}`),
  create:     (data)     => _post('/part-time-sessions', data),
  update:     (id, data) => _put(`/part-time-sessions/${encodeURIComponent(id)}`, data),
  remove:     (id)       => _delete(`/part-time-sessions/${encodeURIComponent(id)}`),
  // Marking (v5.339.0): one day's sessions with each learner's mark; save a session's marks.
  myDay:      (date)     => _get('/part-time-sessions/my/day', { date }),
  day:        (date)     => _get('/part-time-sessions/day', { date }),
  saveMarks:  (id, date, marks) => _put(`/part-time-sessions/${encodeURIComponent(id)}/marks`, { date, marks }),
};

export const timetable = {
  list:        (params)     => _get('/timetable', params),
  byClass:     (classId, p) => _get(`/timetable/class/${classId}`, p),
  byStudent:   (studentId)  => _get(`/timetable/student/${studentId}`),
  byTeacher:   (id, p)      => _get(`/timetable/teacher/${id}`, p),
  workload:    (p)          => _get('/timetable/workload', p),
  conflicts:   (p)          => _get('/timetable/conflicts', p),
  overview:    (p)          => _get('/timetable/overview', p),
  create:      (data)       => _post('/timetable', data),
  update:      (id, data)   => _put(`/timetable/${id}`, data),
  // { scope: 'all' } removes a lesson shared by several classes from every one of them
  remove:      (id, p)      => _delete(`/timetable/${id}${p?.scope === 'all' ? '?scope=all' : ''}`),
  bulkSet:     (data)       => _post('/timetable/bulk', data),
  // Publishing + version history
  status:      ()           => _get('/timetable/status'),
  publish:     (data)       => _post('/timetable/publish', data),
  unpublish:   ()           => _post('/timetable/unpublish'),
  versions:    ()           => _get('/timetable/versions'),
  restoreVersion: (id)      => _post(`/timetable/versions/${id}/restore`, {}),
  // Working days + lessons to place (v5.265.0)
  settings:     ()          => _get('/timetable/settings'),
  saveSettings: (data)      => _put('/timetable/settings', data),
  placement:    ()          => _get('/timetable/placement'),
  allocation:   ()          => _get('/timetable/allocation'),
  optionPairs:  ()          => _get('/timetable/option-pairs'),
  studentDays:  ()          => _get('/timetable/student-days'),
  // Teacher availability (v5.268.0)
  availability:     ()                 => _get('/timetable/availability'),
  saveAvailability: (teacherId, data)  => _put(`/timetable/availability/${encodeURIComponent(teacherId)}`, data),
  // Automatic timetable (v5.269.0) — scope = { sectionKey } | { classIds }
  generator: {
    precheck: (scope)  => _post('/timetable/generate/precheck', { scope }),
    generate: (scope, budgetSeconds) => _post('/timetable/generate', { scope, ...(budgetSeconds ? { budgetSeconds } : {}) }),
    runs:     ()       => _get('/timetable/generate/runs'),
    run:      (id)     => _get(`/timetable/generate/runs/${id}`),
    runStudents: (id)  => _get(`/timetable/generate/runs/${id}/students`),
    apply:    (id)     => _post(`/timetable/generate/runs/${id}/apply`),
    undo:     (id, confirmEdited) => _post(`/timetable/generate/runs/${id}/undo`, confirmEdited ? { confirmEdited: true } : {}),
  },
  // Substitution system
  substitutions: {
    list:        (params)   => _get('/timetable/substitutions', params),
    markAbsent:  (data)     => _post('/timetable/substitutions/absent', data),
    update:      (id, data) => _put(`/timetable/substitutions/${id}`, data),
    remove:      (id)       => _delete(`/timetable/substitutions/${id}`),
    autoAssign:  (data)     => _post('/timetable/substitutions/auto-assign', data),
    coverPdf:    (params = {}) => _downloadPdf('/timetable/substitutions/cover-pdf', `cover-sheet-${params.date ?? 'unknown'}.pdf`, params),
  },
  // Free teachers at a given period on a date (ranked for cover suggestions)
  availableTeachers: (params) => _get('/timetable/available-teachers', params),
  // Portal views
  my:          ()           => _get('/timetable/my'),
  myChildren:  ()           => _get('/timetable/my-children'),
};

export const announcements = {
  ..._resource('announcements'),
  dismiss: (id) => _post(`/announcements/${id}/dismiss`),
};

// ─── Past results (v5.278.0) ─────────────────────────────────────────────────
// Earlier academic years' mark sheets, plus each student's class per year.
export const pastResults = {
  preview:      (data)   => _post('/past-results/preview', data),
  commit:       (data)   => _post('/past-results/commit', data),
  batches:      ()       => _get('/past-results/batches'),
  undo:         (id)     => _post(`/past-results/batches/${id}/undo`),
  classHistory: (params) => _get('/past-results/class-history', params),
  /** Download a blank mark sheet for a class (its subjects as columns). */
  downloadTemplate: async ({ classId, academicYearId, fileName }) => {
    const { slug } = detectSchool();
    const headers = {};
    if (slug) headers['X-School-Slug'] = slug;
    const qs = new URLSearchParams(Object.fromEntries(Object.entries({ classId, academicYearId }).filter(([, v]) => v))).toString();
    const res = await fetch(`${BASE}/past-results/template${qs ? `?${qs}` : ''}`, { headers, credentials: 'include' });
    if (!res.ok) throw new APIError('TEMPLATE_FAILED', 'Could not download the template', res.status);
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = fileName || 'past_results.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(a.href);
  },
};

// ─── Import / Export ──────────────────────────────────────────────────────────

export const importExport = {
  /** Import a CSV file for the given type (students | teachers) */
  importCSV: async (type, csvText) => {
    const { slug } = detectSchool();
    const headers = { 'Content-Type': 'text/csv' };
    if (slug) headers['X-School-Slug'] = slug;
    // Every POST must echo the CSRF cookie (server/utils/csrf.js). This call
    // builds its own fetch, so it must add it itself — without it every CSV
    // import was refused with "Request could not be verified".
    const csrf = _csrfToken();
    if (csrf) headers['X-CSRF-Token'] = csrf;

    const res = await fetch(`${BASE}/import-export/${type}`, {
      method: 'POST',
      headers,
      credentials: 'include',
      body: csvText,
    });

    const json = await res.json().catch(() => null);
    // 207 = partial success, 422 = all rows failed validation — both return structured data
    if (!res.ok && res.status !== 207 && res.status !== 422) {
      const { code = 'SERVER_ERROR', message = 'Import failed' } = json?.error ?? {};
      throw new APIError(code, message, res.status, json ?? {});
    }
    return json;
  },

  /** Export records for the given type as a CSV download.
   *  Pass an optional params object to filter the export (mirrors the list API). */
  exportCSV: async (type, params = {}) => {
    const { slug } = detectSchool();
    const headers = {};
    if (slug) headers['X-School-Slug'] = slug;

    let url = `${BASE}/import-export/export/${type}`;
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).filter(([, v]) => v != null && v !== ''))
    ).toString();
    if (qs) url += `?${qs}`;

    const res = await fetch(url, { headers, credentials: 'include' });
    if (!res.ok) throw new APIError('EXPORT_FAILED', 'Export failed', res.status);

    // Use server-provided filename when available (reflects active filters)
    const disposition = res.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="([^"]+)"/);
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const filename = match?.[1] ?? `msingi_${type}_${stamp}.csv`;

    const blob = await res.blob();
    const a    = document.createElement('a');
    a.href     = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(a.href);
  },

  /** Download a blank demo template for the given type */
  downloadTemplate: async (type) => {
    const { slug } = detectSchool();
    const headers = {};
    if (slug) headers['X-School-Slug'] = slug;

    const res = await fetch(`${BASE}/import-export/template/${type}`, { headers, credentials: 'include' });
    if (!res.ok) throw new APIError('TEMPLATE_FAILED', 'Failed to download template', res.status);

    const blob = await res.blob();
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = `msingi_${type}_template.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  },
};

/* Smart Reminders — the rules a school can preview and run, and the student
   digest a teacher turns into a drafted guardian message. */
export const smartReminders = {
  list:    ()              => _get('/smart-reminders'),
  preview: (key)           => _post(`/smart-reminders/${key}/preview`, {}),
  run:     (key, data = {}) => _post(`/smart-reminders/${key}/run`, data),
};

export const settings = {
  get:     ()       => _get('/settings'),
  update:  (data)   => _put('/settings', data),
  modules: ()       => _get('/settings/modules?strict=1'),
  school: {
    get:          ()     => _get('/settings/school'),
    update:       (data) => _put('/settings/school', data),
    admissionCounter: {
      get:  ()        => _get('/settings/admission-counter'),
      set:  (value)   => _put('/settings/admission-counter', { value }),
    },
    uploadLogo:   (b64)  => _put('/settings/school/logo',    { logoBase64: b64 }),
    deleteLogo:   ()     => _delete('/settings/school/logo'),
    uploadFavicon:  (b64) => _put('/settings/school/favicon',  { faviconBase64: b64 }),
    deleteFavicon:  ()    => _delete('/settings/school/favicon'),
    uploadLoginBg:  (b64) => _put('/settings/school/login-bg', { loginBgBase64: b64 }),
    deleteLoginBg:  ()    => _delete('/settings/school/login-bg'),
    uploadBanner:   (b64) => _put('/settings/school/banner',  { bannerBase64: b64 }),
    deleteBanner:   ()    => _delete('/settings/school/banner'),
    smtp: {
      save:     (data) => _post('/settings/school/smtp', data),
      test:     (data) => _post('/settings/school/smtp/test', data),
      remove:   ()     => _delete('/settings/school/smtp'),
      retry:    ()     => _post('/settings/school/smtp/retry', {}),
      failures: ()     => _get('/settings/school/smtp/failures'),
    },
  },
  users: {
    // `params` is OPTIONAL and additive: pass { page, limit, role, q } for
    // server-side filtering + pagination (Settings → Users). Callers that
    // pass nothing still get the full, unpaginated list exactly as before.
    list:        (params)    => _get('/settings/users', params),
    listRemoved: (params)    => _get('/settings/users', { status: 'removed', ...(params || {}) }),
    invite:      (data)     => _post('/settings/users/invite', data),
    bulkInvite:  (staff)    => _post('/settings/users/bulk-invite', { staff }),
    update:      (id, data) => _put(`/settings/users/${id}`, data),
    remove:        (id)       => _delete(`/settings/users/${id}`),
    reactivate:    (id)       => _post(`/settings/users/${id}/reactivate`, {}),
    resetPassword: (id, data = {}) => _post(`/settings/users/${id}/reset-password`, data),
  },
  notifications: {
    get:    ()       => _get('/settings/notifications'),
    update: (data)   => _put('/settings/notifications', data),
  },
  notificationTemplates: {
    list:   ()              => _get('/settings/notification-templates'),
    update: (key, data)     => _put(`/settings/notification-templates/${key}`, data),
    reset:  (key)            => _delete(`/settings/notification-templates/${key}`),
  },
  customRoles: {
    list:   ()           => _get('/settings/custom-roles'),
    create: (data)       => _post('/settings/custom-roles', data),
    update: (key, data)  => _put(`/settings/custom-roles/${key}`, data),
    remove: (key)        => _delete(`/settings/custom-roles/${key}`),
  },
};

/* Audit log — Settings → Audit Log. Admin-only server-side; the client
   just forwards the filter/pagination params. */
export const audit = {
  list:    (params) => _get('/audit', params),
  actions: ()      => _get('/audit/actions'),
  stats:   (params) => _get('/audit/stats', params),
};

export const academicConfig = {
  // Main academic config (grading schema, assessment weights, ranking, report settings)
  get:          ()           => _get('/academic-config'),
  update:       (data)       => _put('/academic-config', data),
  resetDefaults:()           => _post('/academic-config/reset'),
  // Live-resolved current academic year + term — single source of truth
  // for defaulting year/term pickers anywhere in the app.
  current:      ()           => _get('/academic-config/current'),
  // Academic years (terms embedded in each year)
  years: {
    list:       ()           => _get('/academic-config/years'),
    create:     (data)       => _post('/academic-config/years', data),
    update:     (id, data)   => _put(`/academic-config/years/${id}`, data),
    remove:     (id)         => _delete(`/academic-config/years/${id}`),
  },
  transition:   (data)       => _post('/academic-config/transition-year', data),
  archiveYear:  (data)       => _post('/academic-config/archive-year', data),
  // School profile — name/contact fields plus the report-card
  // signature/stamp images (principalSignatureUrl/schoolStampUrl).
  schoolProfile: {
    get:    ()      => _get('/academic-config/school-profile'),
    update: (data)  => _patch('/academic-config/school-profile', data),
  },
};

export const departments = _resource('departments');

export const subjects = {
  ..._resource('subjects'),
  byDepartment: (departmentId, params) => _get('/subjects', { ...params, departmentId }),
  reactivate:   (id) => _patch(`/subjects/${id}/reactivate`, {}),
};

export const events = {
  list:      (params)   => _get('/events', params),
  get:       (id)       => _get(`/events/${id}`),
  create:    (data)     => _post('/events', data),
  update:    (id, data) => _put(`/events/${id}`, data),
  remove:    (id)       => _delete(`/events/${id}`),
  birthdays: (params)   => _get('/events/birthdays', params),
};

export const birthdaysApi = {
  today:  () => _get('/birthdays/today'),
  notify: () => _post('/birthdays/notify'),
};

export const teacherPortalApi = {
  dashboard: () => _get('/teacher-portal/dashboard'),

  /* ── Messaging (teacher/staff only) ──────────────────────────────
     The rich compose + thread endpoints live on the teacher portal rather
     than /messages, because only they accept message-extras (kind, dueAt,
     context, attachment, poll — see server/utils/message-extras.js).
     POST /messages (staff) deliberately still ignores those fields. */

  /** Recipient buckets the server resolved: { categories:[{key,label,count}], groups:[{id,name,memberCount}] } */
  messageRecipients: ()      => _get('/teacher-portal/message-recipients'),
  /** Flat address book for the thread picker: { contacts:[{id,name,role,kind,detail}] } */
  messageContacts:   ()      => _get('/teacher-portal/message-contacts'),
  /** Rich compose — exactly one of category / groupId / memberIds */
  compose:           (data)  => _post('/teacher-portal/messages', data),

  /* ── 1:1 threads ──────────────────────────────────────────────── */
  /** Conversation list: { threads:[{ counterpartUserId, name, role,
   *  subject, preview, lastAt, unread, ...recipientSummary }] } */
  inbox: () => _get('/teacher-portal/inbox'),
  threads: {
    get:   (counterpartId)   => _get(`/teacher-portal/threads/${counterpartId}`),
    reply: (counterpartId, data) => _post(`/teacher-portal/threads/${counterpartId}/messages`, data),
  },

  /** One student's register for a month: { student, month, summary, days, guardians } */
  studentAttendance: (studentId, params) => _get(`/teacher-portal/students/${studentId}/attendance`, params),

  /** The facts behind a drafted report: attendance, behaviour, published marks. */
  studentDigest: (studentId, params) => _get(`/teacher-portal/students/${studentId}/digest`, params),

  /** Full student detail for a teacher (basic, guardian, medical, portal state). */
  studentDetail: (studentId) => _get(`/teacher-portal/students/${studentId}`),

  /** Per-subject scores for a student (class teacher = all; subject teacher = own only). */
  studentGrades: (studentId) => _get(`/teacher-portal/students/${studentId}/grades`),

  /** Behaviour summary + incidents (class teacher only). */
  studentBehaviour: (studentId) => _get(`/teacher-portal/students/${studentId}/behaviour`),

  /** Class-level aggregation (class teacher only). */
  classOverview: (classId) => _get(`/teacher-portal/classes/${classId}/overview`),
};

/* Staff Performance & Development (v5.357.0). */
export const staffPerformance = {
  setEnabled:         (enabled)  => _put('/staff-performance/switch', { enabled }),
  structure:          ()         => _get('/staff-performance/structure'),
  setLineManager:     (data)     => _put('/staff-performance/line-manager', data),
  staff:              (id)       => _get(`/staff-performance/staff/${id}`),
  saveJobDescription: (id, data) => _put(`/staff-performance/staff/${id}/job-description`, data),
};

/* My Growth, My Team, People & Growth (v5.358.0). Changes answer with the fresh record. */
export const staffGrowth = {
  me:                 ()                 => _get('/staff-growth/me'),
  mine:               ()                 => _get('/staff-growth/mine'),
  team:               ()                 => _get('/staff-growth/team'),
  person:             (id)               => _get(`/staff-growth/people/${id}`),
  open:               (id, data)         => _post(`/staff-growth/people/${id}/open`, data),
  overview:           ()                 => _get('/staff-growth/overview'),
  records:            (id, period)       => _get(`/staff-growth/people/${id}/records${period ? `?period=${encodeURIComponent(period)}` : ''}`),
  openRecords:        (id, data)         => _post(`/staff-growth/people/${id}/open/records`, data),
  recordsSetup:       ()                 => _get('/staff-growth/records-setup'),
  recordStart:        (key, start)       => _put(`/staff-growth/records-setup/starts/${key}`, { start }),
  linkDriver:         (did, staffId)     => _put(`/staff-growth/records-setup/drivers/${did}`, { staffId }),
  addObjective:       (id, data)         => _post(`/staff-growth/people/${id}/objectives`, data),
  changeObjective:    (id, rid, data)    => _put(`/staff-growth/people/${id}/objectives/${rid}`, data),
  agreeObjective:     (id, rid, data)    => _post(`/staff-growth/people/${id}/objectives/${rid}/agree`, data),
  objectiveProgress:  (id, rid, data)    => _post(`/staff-growth/people/${id}/objectives/${rid}/progress`, data),
  addGoal:            (id, data)         => _post(`/staff-growth/people/${id}/goals`, data),
  changeGoal:         (id, rid, data)    => _put(`/staff-growth/people/${id}/goals/${rid}`, data),
  goalProgress:       (id, rid, data)    => _post(`/staff-growth/people/${id}/goals/${rid}/progress`, data),
  promiseSupport:     (id, rid, data)    => _post(`/staff-growth/people/${id}/goals/${rid}/support`, data),
  supportDelivered:   (id, rid, s, data) => _post(`/staff-growth/people/${id}/goals/${rid}/support/${s}`, data),
  addCheckin:         (id, data)         => _post(`/staff-growth/people/${id}/checkins`, data),
  changeCheckin:      (id, rid, data)    => _put(`/staff-growth/people/${id}/checkins/${rid}`, data),
  cancelCheckin:      (id, rid)          => _delete(`/staff-growth/people/${id}/checkins/${rid}`),
  checkinView:        (id, rid, data)    => _post(`/staff-growth/people/${id}/checkins/${rid}/view`, data),
  checkinAction:      (id, rid, a, data) => _post(`/staff-growth/people/${id}/checkins/${rid}/actions/${a}`, data),
  recognise:          (id, data)         => _post(`/staff-growth/people/${id}/recognition`, data),
  removeRecognition:  (rid)              => _delete(`/staff-growth/recognition/${rid}`),
  recognition:        ()                 => _get('/staff-growth/recognition'),
  frameworks:         ()                 => _get('/staff-growth/frameworks'),
  addFramework:       (data)             => _post('/staff-growth/frameworks', data),
  saveFramework:      (fid, data)        => _put(`/staff-growth/frameworks/${fid}`, data),
  publishFramework:   (fid, data)        => _post(`/staff-growth/frameworks/${fid}/publish`, data),
  reviseFramework:    (fid, data)        => _post(`/staff-growth/frameworks/${fid}/revise`, data),
  removeFramework:    (fid, v)           => _delete(`/staff-growth/frameworks/${fid}?v=${v}`),
};

export const hr = {
  summary: ()          => _get('/hr/summary'),
  leave: {
    list:    (params)  => _get('/hr/leave', params),
    submit:  (data)    => _post('/hr/leave', data),
    resolve: (id, data)=> _patch(`/hr/leave/${id}/resolve`, data),
    advance: (id, data)=> _patch(`/hr/leave/${id}/advance`, data),
    workflowConfig:     ()      => _get('/hr/leave/workflow-config'),
    saveWorkflowConfig: (data)  => _put('/hr/leave/workflow-config', data),
  },
  payroll: {
    list:      (params)  => _get('/hr/payroll', params),
    mine:      (params)  => _get('/hr/payroll/mine', params),
    accounts:  ()        => _get('/hr/payroll/pay-accounts'),
    save:      (data)    => _post('/hr/payroll', data),
    remove:    (id)      => _delete(`/hr/payroll/${id}`),
    setStatus: (id, status, payment = {}) => _patch(`/hr/payroll/${id}/status`, { status, ...payment }),
    copy:      (data)    => _post('/hr/payroll/copy', data),
    pdf:       (id, filename) => _downloadPdf(`/hr/payroll/${id}/pdf`, filename ?? `payslip-${id}.pdf`),
    history: {
      list: (params)  => _get('/hr/payroll-history', params),
      pdf:  (id, filename) => _downloadPdf(`/hr/payroll-history/${id}/pdf`, filename ?? `payslip-history-${id}.pdf`),
    },
    config: {
      get:  ()      => _get('/hr/payroll-config'),
      save: (data)  => _put('/hr/payroll-config', data),
    },
    workflowConfig: {
      get:  ()      => _get('/hr/payroll/workflow-config'),
      save: (data)  => _put('/hr/payroll/workflow-config', data),
    },
  },
  documents: {
    list:   (params)   => _get('/hr/documents', params),
    create: (data)     => _post('/hr/documents', data),
    update: (id, data) => _put(`/hr/documents/${id}`, data),
    remove: (id)       => _delete(`/hr/documents/${id}`),
  },
  /* Recruitment (v5.318.0) — vacancies, applicants, interview rounds and
     the hire link. Server: server/routes/hr-recruitment.js. */
  recruitment: {
    /** Active staff accounts selectable as interview reminder recipients. */
    remindable: () => _get('/hr/recruitment/remindable'),
    vacancies: {
      list:   ()         => _get('/hr/recruitment/vacancies'),
      create: (data)     => _post('/hr/recruitment/vacancies', data),
      update: (id, data) => _patch(`/hr/recruitment/vacancies/${id}`, data),
      applications: (id, params) => _get(`/hr/recruitment/vacancies/${id}/applications`, params),
    },
    applications: {
      get:       (id)              => _get(`/hr/recruitment/applications/${id}`),
      setStatus: (id, status)      => _patch(`/hr/recruitment/applications/${id}/status`, { status }),
      addInterview: (id, data)     => _post(`/hr/recruitment/applications/${id}/interviews`, data),
      updateInterview: (id, interviewId, data) =>
        _patch(`/hr/recruitment/applications/${id}/interviews/${interviewId}`, data),
      hire:      (id, payload)    => _post(
        `/hr/recruitment/applications/${id}/hire`,
        typeof payload === 'string' ? { staffId: payload } : payload,
      ),
      /** Authenticated resume download (browser GET sends the session cookie). */
      resume:    (id)              => _downloadAttachment(`/hr/recruitment/applications/${id}/resume`, 'Resume'),
    },
  },
};

export const messages = {
  list:        (params) => _get('/messages', params),
  get:         (id)     => _get(`/messages/${id}`),
  send:        (data)   => _post('/messages', data),
  /* `opts` — { read: false } marks a message unread; omitted means read. */
  markRead:    (id, opts)     => _patch(`/messages/${id}/read`, opts ?? {}),
  /* `opts` — { ids, read: false } restores exactly those rows (the
     "Mark all read" undo); omitted marks the whole inbox read. */
  markAllRead: (opts)   => _patch('/messages/read-all', opts ?? {}),
  remove:      (id)     => _delete(`/messages/${id}`),
  unreadCount: ()       => _get('/messages/unread-count'),
  recipients:  (params) => _get('/messages/recipients', params),

  /* Poll vote — server answers per-reader (myVote/totalVotes/closed) and
     400s on "not on this poll" / "poll has closed", 404 if no poll. */
  vote:        (id, optionId) => _post(`/messages/${id}/vote`, { optionId }),

  /* Raw attachment bytes (server sends Content-Disposition with the real
     filename, so honour it instead of inventing one). Membership of the
     inbox is the only authorisation — no rbac() on this route. */
  attachment:  (id) => _downloadAttachment(`/messages/attachments/${id}`),

  // Read All Messages (Oversight) — strict permission, checked on the server.
  oversight: {
    status: ()                    => _get('/messages/oversight/status'),
    list:   (params)              => _get('/messages/oversight/conversations', params),
    get:    (staffId, familyId)   => _get(`/messages/oversight/conversations/${encodeURIComponent(staffId)}/${encodeURIComponent(familyId)}`),
    remind: (staffId, familyId)   => _post(`/messages/oversight/conversations/${encodeURIComponent(staffId)}/${encodeURIComponent(familyId)}/remind`, {}),
  },

  groups: {
    list:   ()         => _get('/messages/groups'),
    create: (data)     => _post('/messages/groups', data),
    update: (id, data) => _patch(`/messages/groups/${id}`, data),
    remove: (id)       => _delete(`/messages/groups/${id}`),
  },
};

// Parent-safe compose — recipients are a server-resolved category list
// (never a free-text address); see server/utils/parent-message-recipients.js.
export const parentMessaging = {
  recipients: (childId) => _get('/parent-portal/message-recipients', { childId }),
  send:       (data)    => _post('/parent-portal/messages', data),

  /* Parent half of the same 1:1 thread the teacher opens from Messages.
     Thread rows carry the rich extras (kind/dueAt/context/attachment/poll)
     but the parent's reply body does NOT accept them — { body, subject? }.
     Consumed by the Parent Portal's Messages page: its Chats tab lists these
     threads and opens one at a time (see ParentDashboard's loadThreads /
     openThread), and the parent app reads the same two routes. */
  inbox: () => _get('/parent-portal/inbox'),
  threads: {
    get:   (counterpartId)       => _get(`/parent-portal/threads/${counterpartId}`),
    reply: (counterpartId, data) => _post(`/parent-portal/threads/${counterpartId}/messages`, data),
  },
};

/* Parent-portal reads that are not messaging. The rest of a parent's data
   (attendance, fees, timetable, grades, behaviour, calendar) arrives in one
   dashboard payload; transport is its own route because it is a read join
   across transport_assignments + transport_routes for ONE child, and the
   dashboard does not carry it. */
export const parentPortal = {
  /** { child:{id,name,className}, assignments:[{ id, routeName, pickupStop,
   *  direction, fareType, startDate, endDate, notes, status,
   *  route:{ vehicleType, vehicleReg, driverName, driverPhone, stops,
   *          departureTime, arrivalTime, fares, ... } | null }] }
   *  `route: null` means the route was deleted — hide the times rather than
   *  claiming the run still exists. */
  transport: (childId) => _get(`/parent-portal/transport/${childId}`),
  /** Parent replies on a behaviour entry (v5.266.0) — this parent's own
   *  thread only; recipients are resolved server-side. */
  behaviourReplies:   (childId, incidentId)       => _get(`/parent-portal/behaviour/${childId}/${incidentId}/replies`),
  sendBehaviourReply: (childId, incidentId, body) => _post(`/parent-portal/behaviour/${childId}/${incidentId}/replies`, { body }),
};

// Student-safe compose — recipients are a server-resolved category list
// (never a free-text address); see server/utils/parent-message-recipients.js.
// A student can only ever reach their own subject teachers, class teacher,
// and school administration — never another student or parent.
export const studentMessaging = {
  recipients: ()   => _get('/student-portal/message-recipients'),
  send:       (data) => _post('/student-portal/messages', data),
  inbox:      ()   => _get('/student-portal/inbox'),
  thread:     (id) => _get(`/student-portal/threads/${id}`),
  reply:      (id, data) => _post(`/student-portal/threads/${id}/messages`, data),
};

export const studentSubjects = {
  counts:   ()       => _get('/student-subjects/counts'),
  list:     (params) => _get('/student-subjects', params),
  enroll:   (data)   => _post('/student-subjects', data),
  bulk:     (data)   => _post('/student-subjects/bulk', data),
  /** Enrolled in a subject their class doesn't offer; ?classId=X (v5.350.0) */
  notOffered: (params) => _get('/student-subjects/not-offered', params),
  /** keepTerms: term numbers whose marks stay (the student took the subject then). */
  unenroll: (id, force, keepTerms = []) => _delete(`/student-subjects/${id}${force ? `?force=true${keepTerms.length ? `&keepTerms=${keepTerms.join(',')}` : ''}` : ''}`),
  settle:   (data)   => _post('/student-subjects/settle', data),   // a report check's enrolment mismatch (v5.319.0)
};

export const classSubjects = {
  /** { [classId]: count } */
  counts:   ()                   => _get('/class-subjects/counts'),
  /** GET ?classId=X or ?subjectId=X */
  list:     (params)             => _get('/class-subjects', params),
  /** GET /enrollment-warnings?classId=X  (or no param for school-wide) */
  warnings: (params)             => _get('/class-subjects/enrollment-warnings', params),
  /** GET /enrollment-analytics?classId=X  — per-class subject-enrollment coverage (Assessment Analytics' enrollment section) */
  enrollmentAnalytics: (params)  => _get('/class-subjects/enrollment-analytics', params),
  assign:   (data)               => _post('/class-subjects', data),
  bulk:     (data)               => _post('/class-subjects/bulk', data),
  applyCatalog: (data)           => _post('/class-subjects/apply-catalog', data),
  update:   (id, data)           => _put(`/class-subjects/${id}`, data),
  remove:   (id)                 => _delete(`/class-subjects/${id}`),
};

export const subjectRules = {
  list:   ()         => _get('/subject-rules'),
  get:    (id)       => _get(`/subject-rules/${id}`),
  create: (data)     => _post('/subject-rules', data),
  update: (id, data) => _put(`/subject-rules/${id}`, data),
  remove: (id)       => _delete(`/subject-rules/${id}`),
};

export const rooms = {
  list:   (params)     => _get('/rooms', params),
  get:    (id)         => _get(`/rooms/${id}`),
  create: (data)       => _post('/rooms', data),
  update: (id, data)   => _put(`/rooms/${id}`, data),
  remove: (id)         => _delete(`/rooms/${id}`),
};

export const teachingAssignments = {
  /** List assignments — pass ?teacherId, ?classId, ?subjectId, ?roomId */
  list:   (params)     => _get('/teaching-assignments', params),
  /** Create one assignment */
  create: (data)       => _post('/teaching-assignments', data),
  /** Update preferred room / periodsPerWeek */
  update: (id, data)   => _put(`/teaching-assignments/${id}`, data),
  /** Remove an assignment */
  remove: (id)         => _delete(`/teaching-assignments/${id}`),
  /** Taught together (v5.270.0): make two rows of the same class + subject one set of lessons
      (co-teaching and/or combined streams), or take a row out of its set. */
  link:   (id, withId) => _post(`/teaching-assignments/${id}/link`, { withId }),
  /** Change who teaches it, in place (v5.273.0); moveLessons also hands over the draft lessons. */
  changeTeacher: (id, teacherId, moveLessons = false) => _put(`/teaching-assignments/${id}/teacher`, { teacherId, moveLessons }),
  unlink: (id)         => _post(`/teaching-assignments/${id}/unlink`),
  /** Turn a leftover whole-class row into stream rows (v5.282.0); together = one set of lessons. */
  moveToStreams: (id, streamIds, together = false) => _put(`/teaching-assignments/${id}/streams`, { streamIds, together }),
  /** Convenience: find the teacher assigned to a subject in a class (and,
      for compulsory subjects with separate per-stream teachers, the stream) */
  lookup: (classId, subjectId, streamId) =>
    _get('/teaching-assignments', { classId, subjectId, ...(streamId ? { streamId } : {}) }),
};

export const sections = {
  /** List all sections for this school (auto-seeds defaults on first call). */
  list:   ()           => _get('/sections'),
  /** Create a new section. body: { key, name, color, order } */
  create: (data)       => _post('/sections', data),
  /** Update name/color/order only — key is immutable. */
  update: (id, data)   => _put(`/sections/${id}`, data),
  /** Delete a section (fails if active classes are assigned). */
  remove: (id)         => _delete(`/sections/${id}`),
};

export const growthProfile = {
  /** Full profile meta + section counts for a student */
  profile:  (studentId)       => _get(`/growth-profile/${studentId}`),
  /** Academic section: grades, attendance, recent reports (read-only aggregation) */
  academic: (studentId)       => _get(`/growth-profile/${studentId}/academic`),
  /** Behaviour section: all-time history grouped by academic year, never reset (read-only aggregation) */
  behaviour: (studentId)      => _get(`/growth-profile/${studentId}/behaviour`),

  /** Generic records: leadership | activities | service | awards */
  records: {
    list:   (type, params)      => _get(`/growth-records/${type}`, params),
    get:    (type, id)          => _get(`/growth-records/${type}/${id}`),
    create: (type, data)        => _post(`/growth-records/${type}`, data),
    update: (type, id, data)    => _put(`/growth-records/${type}/${id}`, data),
    remove: (type, id)          => _delete(`/growth-records/${type}/${id}`),
    verify: (type, id, data)    => _patch(`/growth-records/${type}/${id}/verify`, data),
  },

  /** Projects (have supervisorId/supervisorName + status + evidenceUrls) */
  projects: {
    list:   (params)            => _get('/growth-projects', params),
    get:    (id)                => _get(`/growth-projects/${id}`),
    create: (data)              => _post('/growth-projects', data),
    update: (id, data)          => _put(`/growth-projects/${id}`, data),
    remove: (id)                => _delete(`/growth-projects/${id}`),
    verify: (id, data)          => _patch(`/growth-projects/${id}/verify`, data),
  },

  /** Recommendations — written by staff for a student */
  recommendations: {
    list:   (params)            => _get('/growth-recommendations', params),
    get:    (id)                => _get(`/growth-recommendations/${id}`),
    create: (data)              => _post('/growth-recommendations', data),
    remove: (id)                => _delete(`/growth-recommendations/${id}`),
  },

  /** Aspirations — one document per student (upsert) */
  aspirations: {
    get:    (studentId)         => _get(`/growth-recommendations/aspirations/${studentId}`),
    upsert: (studentId, data)   => _put(`/growth-recommendations/aspirations/${studentId}`, data),
  },
};

export const weeklySnapshots = {
  /** Class roster for the picker — teacher: own class(es) only; other staff: all active classes */
  myClasses: ()                     => _get('/weekly-snapshots/my-classes'),
  /** List of generated weeks for a student (most recent first) */
  weeks:     (studentId)            => _get(`/weekly-snapshots/${studentId}/weeks`),
  /** One week's full snapshot (medical section redacted server-side by module state + permission) */
  detail:    (studentId, weekStart) => _get(`/weekly-snapshots/${studentId}/${weekStart}`),
  /** Same snapshot rendered to PDF, downloaded directly */
  pdf:       (studentId, weekStart, filename) =>
    _downloadPdf(`/weekly-snapshots/${studentId}/${weekStart}/pdf`, filename ?? `weekly-snapshot-${studentId}-${weekStart}.pdf`),
};

/* ── Report sharing (Phase 1) — expiring, revocable public links ──
   The token is returned ONCE, by create(): the list endpoint never
   returns it again, by design. `include` is an object of booleans
   ({ name, photo }) — the same shape the mobile clients send. */
export const shares = {
  /** Mint a link. Returns { id, token, url, expiresAt, entityType,
   *  consentSnapshot, meta } — persist the url NOW; it cannot be
   *  recovered later. */
  create:   (body)         => _post('/shares', body),
  /** Attach the captured PNG (≤400 KB) to an existing share. */
  attachCard: (shareId, body) => _post(`/shares/${shareId}/card`, body),
  /** My links, with views/expiry/revocation — never a token. */
  mine:     ()             => _get('/shares', { mine: 1 }),
  /** Revoke instantly and permanently. */
  revoke:   (shareId, reason) => _delete(`/shares/${shareId}`, { reason }),
};

/* ── Wrapped term/year recaps (Phase 2) ──
   ?period=term|year plus optional academicYearId/termId; without them
   the server live-resolves the current period. */
export const wrapped = {
  student:  (params)       => _get('/wrapped/student', params),
  parent:   (params)       => _get('/wrapped/parent', params),
  regenerate: (body)       => _post('/wrapped/regenerate', body),
};

export const analytics = {
  /** Leadership snapshot: attendance risk, fee exposure, behaviour, academic
   *  health. { dateFrom, dateTo } — dateFrom omitted means "lifetime" (no
   *  lower bound); _get() already drops null/'' params from the query
   *  string, so passing dateFrom: null naturally omits it. */
  leadership: ({ dateFrom, dateTo } = {}) => _get('/analytics/leadership', { dateFrom, dateTo }),

  /** Time series for the charts. { dateFrom, dateTo, days, bucket } —
   *  bucket = 'day'|'week'|'month'; omit it and the server picks by span
   *  (and truncates to 26 points) rather than guessing wrong client-side.
   *  Returns { meta, attendance, billed, collected, marks } where all four
   *  arrays share one gap-free x-axis, oldest first. */
  series: (params) => _get('/analytics/series', params),
};

/* Student portal — the portal pages normally fetch through their own local
   _fetch(), but the exams endpoint is shared with the dashboard's exam card
   and belongs with the rest of the API surface. */
export const studentPortalApi = {
  dashboard: ()     => _get('/student-portal/dashboard'),
  /** { from, to } — defaults today → +30d, clamped to 120d, ≤200 rows.
   *  Rows are already the student-safe projection: id, title, subjectName,
   *  type, date, startTime, endTime, durationMinutes, venue, instructions,
   *  topics, status, daysUntil — never invigilator/maxScore/passMark. */
  exams: (params)   => _get('/student-portal/exams', params),
  /** The bus this student rides — the same join the parent portal shows a
   *  parent for their child (server/utils/transport-ride.js), scoped to the
   *  account's own record: { assignments:[{ routeName, pickupStop, direction,
   *  fareType, startDate, endDate, notes, status, route:{...}|null }] }. */
  transport: ()     => _get('/student-portal/transport'),
};

export const billing = {
  /** Current pending invoice for this school */
  current:  ()     => _get('/billing/current'),
  /** Generate (or regenerate) the subscription invoice for the current term */
  generate: (data) => _post('/billing/generate', data),
  /** Full invoice history */
  history:  ()     => _get('/billing/history'),
};

export const mpesa = {
  /** Initiate an STK-push subscription payment */
  subscription: (data) => _post('/mpesa/subscription', data),
};

export const bellSchedule = {
  /** Fetch a section's schedule. Falls back: section → 'all' → hardcoded default. */
  get:      (section = 'all', classId) => _get('/bell-schedule', { section, ...(classId ? { classId } : {}) }),
  /** Fetch overview of all configured sections */
  sections: ()                => _get('/bell-schedule/sections'),
  /** Save a section's schedule. body: { section, periods } */
  update:   (data)            => _put('/bell-schedule', data),
  /** Revert a section to the school-wide default */
  remove:   (section)         => _delete(`/bell-schedule?section=${section}`),
  /** Every named schedule, with the classes each one covers */
  list:     ()                => _get('/bell-schedule/schedules'),
  /** Remove one named schedule by id; its classes fall back to the section default */
  removeById: (id)            => _delete(`/bell-schedule?id=${encodeURIComponent(id)}`),
};

export const library = {
  summary: () => _get('/library/summary'),
  config: {
    get:  ()     => _get('/library/config'),
    save: (data) => _put('/library/config', data),
  },
  books: {
    list:   (params)     => _get('/library/books', params),
    get:    (id)         => _get(`/library/books/${id}`),
    create: (data)       => _post('/library/books', data),
    update: (id, data)   => _put(`/library/books/${id}`, data),
    remove: (id)         => _delete(`/library/books/${id}`),
  },
  loans: {
    list:        (params) => _get('/library/loans', params),
    issue:       (data)   => _post('/library/loans', data),
    return:      (id, body) => _patch(`/library/loans/${id}/return`, body ?? {}),
    markLost:    (id)     => _patch(`/library/loans/${id}/lost`, {}),
    syncOverdue: ()       => _post('/library/loans/sync-overdue', {}),
  },
};

export const resources = {
  list:   (params)     => _get('/resources', params),
  create: (data)        => _post('/resources', data),
  update: (id, data)    => _put(`/resources/${id}`, data),
  remove: (id)           => _delete(`/resources/${id}`),
  config: {
    get:  ()     => _get('/resources/config'),
    save: (data) => _put('/resources/config', data),
  },
  groups: {
    list:   ()           => _get('/resources/groups/list'),
    create: (data)        => _post('/resources/groups', data),
    remove: (id)           => _delete(`/resources/groups/${id}`),
  },
};

export const transport = {
  summary: () => _get('/transport/summary'),
  routes: {
    list:   (params)     => _get('/transport/routes', params),
    get:    (id)         => _get(`/transport/routes/${id}`),
    create: (data)       => _post('/transport/routes', data),
    update: (id, data)   => _put(`/transport/routes/${id}`, data),
    remove: (id)         => _delete(`/transport/routes/${id}`),
  },
  /* The fleet and the drivers. Each row comes back with `routes: [{id,name}]`
     — the runs it is currently on — so a list can say where a vehicle or
     driver is being used without a request per row. A registration is unique
     per school; deleting one that is on a route is refused with a message
     naming how many. */
  vehicles: {
    list:   (params)     => _get('/transport/vehicles', params),
    create: (data)       => _post('/transport/vehicles', data),
    update: (id, data)   => _put(`/transport/vehicles/${id}`, data),
    remove: (id)         => _delete(`/transport/vehicles/${id}`),
  },
  drivers: {
    list:   (params)     => _get('/transport/drivers', params),
    create: (data)       => _post('/transport/drivers', data),
    update: (id, data)   => _put(`/transport/drivers/${id}`, data),
    remove: (id)         => _delete(`/transport/drivers/${id}`),
  },
  assignments: {
    list:       (params)     => _get('/transport/assignments', params),
    assign:     (data)       => _post('/transport/assignments', data),
    // One route, fare and pickup for many students; each gets their own record.
    assignBulk: (data)       => _post('/transport/assignments/bulk', data),
    update:     (id, data)   => _patch(`/transport/assignments/${id}`, data),
    remove:     (id)         => _delete(`/transport/assignments/${id}`),
  },
};

export const hostel = {
  summary: () => _get('/hostel/summary'),
  hostels: {
    list:   (params)     => _get('/hostel/hostels', params),
    get:    (id)         => _get(`/hostel/hostels/${id}`),
    create: (data)       => _post('/hostel/hostels', data),
    update: (id, data)   => _put(`/hostel/hostels/${id}`, data),
    remove: (id)         => _delete(`/hostel/hostels/${id}`),
  },
  rooms: {
    list:   (params)     => _get('/hostel/rooms', params),
    get:    (id)         => _get(`/hostel/rooms/${id}`),
    create: (data)       => _post('/hostel/rooms', data),
    update: (id, data)   => _put(`/hostel/rooms/${id}`, data),
    remove: (id)         => _delete(`/hostel/rooms/${id}`),
  },
  assignments: {
    list:      (params) => _get('/hostel/assignments', params),
    assign:    (data)   => _post('/hostel/assignments', data),
    discharge: (id, body) => _patch(`/hostel/assignments/${id}/discharge`, body ?? {}),
  },
};

export const lessons = {
  /* Topics (shared curriculum per subject) */
  topics: {
    list:    (params)     => _get('/lessons/topics', params),
    create:  (data)       => _post('/lessons/topics', data),
    update:  (id, data)   => _put(`/lessons/topics/${id}`, data),
    remove:  (id)         => _delete(`/lessons/topics/${id}`),
    reorder: (data)       => _post('/lessons/topics/reorder', data),
    copyFrom: (data)      => _post('/lessons/topics/copy-from', data),
    diagnostic: (params)  => _get('/lessons/topics/diagnostic', params),
    assignClass: (data)   => _post('/lessons/topics/assign-class', data),
    // Same filters as the panel; the server returns the CSV attachment.
    diagnosticCsv: (params) => _downloadPdf('/lessons/topics/diagnostic', 'topic-diagnostic.csv', { ...params, format: 'csv' }),
  },
  /* Coverage (per teacher per class) */
  coverage: {
    list:    (params)     => _get('/lessons/coverage', params),
    mark:    (data)       => _post('/lessons/coverage', data),
    unmark:  (id, streamId) => _req('DELETE', `/lessons/coverage/${id}`, null, streamId ? { streamId } : undefined),   // streamId: untick for that stream only (v5.283.0)
    unmarkBulk: (params)  => _req('DELETE', '/lessons/coverage', null, params),
    roster:  (params)     => _get('/lessons/roster', params),   // students coverage can be marked for (v5.277.0)
  },
  /* Lesson Plans — one record per lesson (Trinitas + Trinity template) */
  plans: {
    list:   (params)     => _get('/lessons/plans', params),
    get:    (id)          => _get(`/lessons/plans/${id}`),
    create: (data)        => _post('/lessons/plans', data),
    update: (id, data)    => _put(`/lessons/plans/${id}`, data),
    remove: (id)           => _delete(`/lessons/plans/${id}`),
    pdf:    (id, filename) => _downloadPdf(`/lessons/plans/${id}/pdf`, filename ?? `lesson-plan-${id}.pdf`),
    // Timetable-aware "how many lessons this week, and which aren't
    // planned yet" — self-service, current teacher only.
    weekStatus: (params) => _get('/lessons/plans/week-status', params),
  },
  /* Per-school field customization — Settings → Roles & Permissions →
     Lesson Plan → "Configure Lesson Plan Template" controls who can call update. */
  template: {
    get:    ()     => _get('/lessons/template'),
    update: (data) => _put('/lessons/template', data),
  },
  /* Cross-stream lesson plan sharing — same permission as template above
     (lessons__template): default 'own', or 'shared_within_class' to let a
     teacher copy a colleague's plan for the same class+subject. */
  sharingSettings: {
    get:    ()     => _get('/lessons/sharing-settings'),
    update: (data) => _put('/lessons/sharing-settings', data),
  },
  shareablePlans: (params) => _get('/lessons/plans/shareable', params),
  copyPlan: (id, data) => _post(`/lessons/plans/${id}/copy`, data),
  /* Bulk import from a real .docx or .csv lesson-plan document — gated by
     the dedicated lessons__import permission, not plain create. Preview
     never writes; commit is the only call that creates lesson_plans. */
  import: {
    DOCX_MIME: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    preview: (file, contentType, params) => _postFile('/lessons/plans/import/preview', file, contentType, params),
    commit:  (data) => _post('/lessons/plans/import/commit', data),
  },
  /* Summary views */
  myClasses:    (params)  => _get('/lessons/my-classes', params),
  summary:      (params)  => _get('/lessons/summary', params),
  // Coverage export (v5.287.0): { teacherId } or { classId, streamId? }, topics, format 'pdf' | 'csv'.
  coverageReport: (params, filename) => _downloadPdf('/lessons/coverage-report', filename, params),
  classSummary: (classId, params) => _get(`/lessons/class-summary/${classId}`, params),
  pendingTeachers: (params) => _get('/lessons/pending-teachers', params),
};

export const commentBanks = {
  list:   (params)     => _get('/comment-banks', params),
  create: (data)       => _post('/comment-banks', data),
  update: (id, data)   => _put(`/comment-banks/${id}`, data),
  remove: (id)         => _delete(`/comment-banks/${id}`),
};

export const examSeries = {
  list:        (params)         => _get('/exam-series', params),
  get:         (id)             => _get(`/exam-series/${id}`),
  create:      (data)           => _post('/exam-series', data),
  update:      (id, data)       => _put(`/exam-series/${id}`, data),
  remove:      (id)             => _delete(`/exam-series/${id}`),
  addExam:     (id, examId)     => _post(`/exam-series/${id}/exams`, { examId }),
  removeExam:  (id, examId)     => _delete(`/exam-series/${id}/exams/${examId}`),
};

export const markSubmissions = {
  list:    (params) => _get('/mark-submissions', params),
  get:     (id)     => _get(`/mark-submissions/${id}`),
  submit:  (data)   => _post('/mark-submissions', data),
  recall:  (id)     => _post(`/mark-submissions/${id}/recall`),
  review:  (id, data) => _post(`/mark-submissions/${id}/review`, data),
  lock:    (id)     => _post(`/mark-submissions/${id}/lock`),
  unlock:  (id, reason) => _post(`/mark-submissions/${id}/unlock`, { reason }),
};

/* User-facing support tickets (any authenticated school user). The platform
   console uses its own /platform/tickets endpoints. */
export const supportApi = {
  list:   ()         => _get('/support/tickets'),
  get:    (id)       => _get(`/support/tickets/${id}`),
  create: (data)     => _post('/support/tickets', data),
  reply:  (id, body) => _post(`/support/tickets/${id}/messages`, { body }),
};

export const mobileApp = {
  joinWishlist: (data) => _post('/mobile/wishlist', data),
  listWishlist: (params) => _get('/mobile/wishlist', params),
};

/* Student Council — grievances/suggestions, the council queue, and
   elections. Student endpoints are self-scoped by the server; the
   /admin/* ones are gated on the `council` module's grants.
   Every call unwraps the response envelope, so callers work with the
   payload directly (an array for lists, an object for one record). */
const _council = (promise) => promise.then((res) => (res && res.data !== undefined ? res.data : res));

export const council = {
  me:        ()           => _council(_get('/council/me')),
  cases:     (params)     => _council(_get('/council/cases', params)),
  suggestions:()          => _council(_get('/council/suggestions')),
  case:      (id)         => _council(_get(`/council/cases/${id}`)),
  createCase:(data)       => _council(_post('/council/cases', data)),
  reply:     (id, data)   => _council(_post(`/council/cases/${id}/replies`, data)),
  upvote:    (id)         => _council(_post(`/council/cases/${id}/upvote`, {})),
  withdraw:  (id)         => _council(_post(`/council/cases/${id}/withdraw`, {})),
  queue:     ()           => _council(_get('/council/queue')),
  assign:    (id)         => _council(_post(`/council/cases/${id}/assign`, {})),
  setStatus: (id, data)   => _council(_post(`/council/cases/${id}/status`, data)),
  escalate:  (id, note)   => _council(_post(`/council/cases/${id}/escalate`, { note })),
  merge:     (id, intoCaseId) => _council(_post(`/council/cases/${id}/merge`, { intoCaseId })),
  elections: ()           => _council(_get('/council/elections')),
  nominate:  (id, data)   => _council(_post(`/council/elections/${id}/nominate`, data)),
  vote:      (id, data)   => _council(_post(`/council/elections/${id}/vote`, data)),

  /* Read-only feed for non-patron staff (teachers): identities masked
     server-side, safeguarding/sensitive cases excluded, no actions. */
  staffFeed: ()           => _council(_get('/council/staff-feed')),

  admin: {
    overview:   ()          => _council(_get('/council/admin/overview')),
    cases:      (params)    => _council(_get('/council/admin/cases', params)),
    getCase:    (id)        => _council(_get(`/council/admin/cases/${id}`)),
    updateCase: (id, data)  => _council(_patch(`/council/admin/cases/${id}`, data)),
    memberships:()          => _council(_get('/council/admin/memberships')),
    appoint:    (data)      => _council(_post('/council/admin/memberships', data)),
    removeMember:(id)       => _council(_delete(`/council/admin/memberships/${id}`)),
    elections:  ()          => _council(_get('/council/admin/elections')),
    createElection:(data)   => _council(_post('/council/admin/elections', data)),
    updateElection:(id,d)   => _council(_patch(`/council/admin/elections/${id}`, d)),
    candidates: (id)        => _council(_get(`/council/admin/elections/${id}/candidates`)),
    vet:        (id, cid, data) => _council(_post(`/council/admin/elections/${id}/candidates/${cid}/vet`, data)),
    closeElection:(id)      => _council(_post(`/council/admin/elections/${id}/close`, {})),
  },
};

export const reportCards = {
  generate: (data) => _post('/report-cards/generate', data),
  publish:  (data) => _post('/report-cards/publish', data),
  publishNames: (params) => _get('/report-cards/publish-names', params),   // subject teachers' names a publish would save (v5.284.0)
  // Kindergarten / competency-band pipeline — deliberately separate
  // endpoints (ranking/deviation/moderation don't apply the same way
  // to indicator-based marks), not a branch of generate/publish above.
  kg: {
    generate: (data) => _post('/report-cards/kg/generate', data),
    publish:  (data) => _post('/report-cards/kg/publish', data),
    // Print/Download for a single KG student's draft preview — the
    // Kindergarten counterpart to previewHtml/previewPdf below. Added
    // directly on request: KgStudentReportCard.jsx had neither button
    // at all, unlike the ordinary numeric report card.
    previewHtml: (data)           => _post('/report-cards/kg/preview-html', data),
    previewPdf:  (data, filename) => _downloadPdfPost('/report-cards/kg/preview-pdf', filename ?? `kg-report-${data?.studentId ?? 'draft'}.pdf`, data),
  },
  snapshots: {
    list:   (params) => _get('/report-cards', params),
    get:    (id)     => _get(`/report-cards/${id}`),
  },
  // "Just a label" (2026-10-18) — the Mid-Term/End-of-Term tag shown in
  // place of "Term X" on the report card, one per {class, term, year}.
  cycleLabel: {
    get: (params) => _get('/report-cards/cycle-label', params),
    set: (data)   => _put('/report-cards/cycle-label', data),
  },
  verify: (reportId) => _get(`/report-cards/verify/${reportId}`),
  draftComments: {
    list:         (params)                     => _get('/report-cards/draft-comments', params),
    upsert:       (studentId, data)            => _put(`/report-cards/draft-comments/${studentId}`, data),
    saveSubject:  (studentId, subjectId, data) => _put(`/report-cards/draft-comments/${studentId}/subject/${subjectId}`, data),
    // Leadership comment slots (v5.315.0) — one slot's comment for one student.
    saveLeadership: (studentId, slotId, data)  => _put(`/report-cards/draft-comments/${studentId}/leadership/${slotId}`, data),
  },
  // RC3 — the HTML adapter's rendered output, replacing
  // StudentReportCard.jsx's old hand-built printCard() string.
  html:        (id)   => _get(`/report-cards/${id}/html`),
  previewHtml: (data) => _post('/report-cards/preview-html', data),
  // Native PDFKit download for one published report card. The server
  // route (GET /:id/pdf) was fully implemented and tested, but had no
  // client wrapper and no button anywhere called it — the only existing
  // "download" path was opening the HTML render in a new window and
  // relying on the browser's own print-to-PDF.
  pdf: (id, filename) => _downloadPdf(`/report-cards/${id}/pdf`, filename ?? `report-card-${id}.pdf`),
  // Direct PDF download for a draft (unpublished) report card — the
  // pre-publish twin of `pdf` above, sharing previewHtml's exact payload
  // shape. Raised directly: before this, a draft could only be printed
  // via the browser's own Print → Save as PDF dialog over the HTML
  // preview, not downloaded with one click.
  previewPdf: (data, filename) => _downloadPdfPost('/report-cards/preview-pdf', filename ?? `report-card-${data?.student?.studentId ?? 'draft'}.pdf`, data),
  // Bulk, cursor-streamed PDF for a whole class, optionally narrowed to
  // one stream (GET /bulk-pdf — also fully implemented, RBAC/scope-
  // checked, and never reachable from the UI before this). Raised
  // directly: "can the system allow download per stream or class?"
  bulkPdf: (params, filename) => _downloadPdf('/report-cards/bulk-pdf', filename ?? 'report-cards.pdf', params),
  // Leadership comment slots (v5.315.0; was the RC8 approval chain) —
  // workflow_configs key 'report_comment_approval', steps = slots.
  commentSlots: () => _get('/report-cards/comment-slots'),
  workflowConfig: {
    get:  ()     => _get('/report-cards/workflow-config'),
    save: (data) => _put('/report-cards/workflow-config', data),
  },
  // RC9 — which completeness gates POST /publish enforces before a
  // report card can be published (moderation / subject comments / remarks).
  publicationPolicy: {
    get:    ()     => _get('/report-cards/publication-policy'),
    update: (data) => _patch('/report-cards/publication-policy', data),
  },
};

// RC-Templates (Kindergarten competency-band templates) — an older,
// separate, already-live feature. NOT to be confused with
// reportCardTemplates below (RC11's layout-engine registry).
export const rcTemplates = {
  list:   ()           => _get('/rc-templates'),
  get:    (id)         => _get(`/rc-templates/${id}`),
  create: (data)       => _post('/rc-templates', data),
  update: (id, data)   => _put(`/rc-templates/${id}`, data),
  remove: (id)         => _delete(`/rc-templates/${id}`),
  // Which template (if any) applies to this class — null means the
  // class uses the ordinary numeric Markbook, not an error.
  resolve: (classId)   => _get('/rc-templates/resolve', { classId }),
};

// Competency-band indicator scores (Kindergarten) — parallel to
// `assessment.marks`/`assessment.bulkMarks` for ordinary numeric marks.
export const indicatorMarks = {
  list:     (params) => _get('/indicator-marks', params),
  bulkSave: (marks)   => _post('/indicator-marks/bulk', { marks }),
  // Indicator TEXT, teacher-managed per class+subject+term (2026-10-19) —
  // see server/routes/indicator-marks.js's header. Not template content.
  definitions: {
    list:   (params)     => _get('/indicator-marks/definitions', params),
    create: (data)        => _post('/indicator-marks/definitions', data),
    update: (id, data)   => _put(`/indicator-marks/definitions/${id}`, data),
    // withScores: also delete the scores recorded against it (v5.277.1)
    remove: (id, opts = {}) => _req('DELETE', `/indicator-marks/definitions/${id}`, null, opts.withScores ? { withScores: 'true' } : null),
    // Pre-fills a genuinely blank class/subject/term from a sibling
    // class in the same section (e.g. KG2 from KG1's already-typed
    // list) — a no-op (copied:0) when there's nothing to copy or the
    // destination already has indicators of its own. See
    // server/routes/indicator-marks.js's own header for the full
    // "pre-filled, then independent" reasoning.
    copyFromSection: (data) => _post('/indicator-marks/definitions/copy-from-section', data),
    // Same contract, but across CYCLES (Mid-Term/End-of-Term) of the same
    // class+subject+term instead of across sibling classes — see that
    // route's own header for the adopt-vs-copy mechanics.
    copyFromCycle: (data) => _post('/indicator-marks/definitions/copy-from-cycle', data),
  },
};

// RC11 — Report Card Template Engine registry (/api/report-card-templates):
// name/curriculum/section scoping + which layoutKey renders it
// (legacy_tabular | subject_paired | marks_then_comments | kindergarten).
export const reportCardTemplates = {
  list:   (params)     => _get('/report-card-templates', params),
  get:    (id)         => _get(`/report-card-templates/${id}`),
  create: (data)       => _post('/report-card-templates', data),
  update: (id, data)   => _put(`/report-card-templates/${id}`, data),
  remove: (id)         => _delete(`/report-card-templates/${id}`),
};

// Default export — single object for convenience
const api = {
  auth,
  students,
  teachers,
  classes,
  streams,
  attendance,
  finance,
  behaviour,
  exams,
  assessment,
  admissions,
  council,
  timetable,
  partTimeSessions,
  announcements,
  settings,
  bellSchedule,
  departments,
  subjects,
  studentSubjects,
  classSubjects,
  subjectRules,
  messages,
  events,
  hr,
  rooms,
  teachingAssignments,
  importExport,
  pastResults,
  growthProfile,
  weeklySnapshots,
  analytics,
  billing,
  mpesa,
  library,
  transport,
  hostel,
  lessons,
  commentBanks,
  examSeries,
  markSubmissions,
  reportCards,
  rcTemplates,
  reportCardTemplates,
  APIError,
};

export default api;
