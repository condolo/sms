/* ============================================================
   server/utils/billing-cron.js and server/utils/weekly-snapshot-cron.js —
   a demo tenant stays in the loop: every non-mail side effect is written,
   only the outbound mail is suppressed.

   Sections 1 & 2 (D1, billing): createBillingSnapshot() still runs for a
     demo school and its billing_snapshots row is written;
     _sendInvoiceEmail() is not called.
   Section 3 (D3, weekly snapshots): the weekly_snapshots row is still
     written and notified.inAppSentAt is legitimate, but
     notified.emailSentAt is stamped only when an email was actually
     dispatched — for a demo tenant every guardian send is refused by the
     demo sandbox, so the row must not claim a parent was emailed.

   THE DEFECT SECTION 1 PINS
   --------------------
   The demo check in runBillingCheck() ran BEFORE the work:

     if (demo.isDemoSchoolDoc(school)) {
       console.log(`[billing-cron] ${schoolId} is a demo tenant - skipping invoice email`);
       continue;                     // <-- this continue skipped createBillingSnapshot too
     }

   The comment above it claimed "This check runs at the SEND boundary
   rather than in the school query" — the code did the opposite. The
   `continue` meant a demo school never got its `billing_snapshots`
   row at all: no invoice to look at, nothing for finance to reconcile,
   and nothing a support agent could point a demo user at. The two
   sibling crons already had this right:

     • weekly-snapshot-cron.js — no query filter; rows still generated;
       the mail is suppressed inside _sendAsSchool (utils/email.js).
     • plan-cron.js — planNoticeSent_*, planExpiredNotifiedAt,
       planRestrictedAt and the plan.expired / plan.restricted audit rows
       are still written for a demo tenant.

   This test proves BOTH halves for billing:

     1. for a demo school (the shared template by slug, and a clone by
        flag) createBillingSnapshot() IS called and the snapshot row IS
        written — every non-mail side effect survives;
     2. _sendInvoiceEmail() is NOT called for a demo school — no address
        is looked up, no mail leaves — while a real school still gets both.

   node-cron is not touched at import time by this module (only
   startBillingCron() touches it), and the model / email / billing layers
   are mocked so the boundary is observable.
   ============================================================ */
'use strict';

/* ── The mocked data layer, keyed by collection name ──────────────
   Every find/findOne filter is recorded so the test can assert on the
   QUERY as well as on the effects — a fix that quietly filtered demos
   out of the query would still produce "no email", but would fail the
   snapshot assertions, and a query-level filter would show up here. */
const mockState = {
  schools: [],
  academic_years: [],
  users: [],
};
const queries = [];

function mockMatches(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      return Object.keys(v).every((op) => {
        if (op === '$ne')    return doc[k] !== v.$ne;
        if (op === '$in')    return v.$in.includes(doc[k]);
        if (op === '$nin')   return !v.$nin.includes(doc[k]);
        if (op === '$exists') return (doc[k] !== undefined) === v.$exists;
        if (op === '$nor')   return !v.$nor.some(cl => mockMatches(doc, cl));
        throw new Error(`unsupported operator ${op}`);
      });
    }
    if (Array.isArray(v)) return v.includes(doc[k]);
    /* `studentIds: 'std_1'` means "the array CONTAINS std_1" in MongoDB,
       not "the array IS std_1". */
    if (Array.isArray(doc[k])) return doc[k].includes(v);
    /* `terms.startDate` — Mongo matches if ANY array element's
       sub-field equals the value. */
    if (k.includes('.')) {
      const [arrKey, subKey] = k.split('.');
      return Array.isArray(doc[arrKey]) && doc[arrKey].some(item => item[subKey] === v);
    }
    return doc[k] === v;
  });
}

function mockChain(docs) {
  return {
    select: () => mockChain(docs),
    sort:   () => mockChain(docs),
    lean:   () => Promise.resolve(docs),
  };
}

/* A `mock`-prefixed helper so jest.mock's factory may reference it —
   its "no out-of-scope variables" rule permits that prefix. */
function mockDocMatch(col, filter, how) {
  const docs = mockState[col] || [];
  return how === 'findOne'
    ? (docs.find(d => mockMatches(d, filter)) || null)
    : docs.filter(d => mockMatches(d, filter));
}

jest.mock('../utils/model', () => ({
  _model: jest.fn((col) => ({
    find:    (filter) => { queries.push({ col, filter, how: 'find' });    return mockChain(mockDocMatch(col, filter, 'find')); },
    findOne: (filter) => { queries.push({ col, filter, how: 'findOne' }); return mockChain(mockDocMatch(col, filter, 'findOne')); },
  })),
}));

/* ── The weekly-snapshot cron's own data layer ────────────────────
   tenantModel(name, ctx) is school-scoped: ctx.schoolId scopes every read
   and every write, which is what makes "which school's rows did the cron
   generate" answerable. updateOne really applies the $set (dotted paths
   included) so a test can read back what the cron claimed. */
jest.mock('../utils/tenant-model', () => ({
  tenantContext: () => ({ schoolId: 'ctx' }),
  tenantModel: (name, ctx) => {
    const sid = ctx && ctx.schoolId;
    return {
      find:    (filter) => mockChain(mockDocMatch(name, { ...(filter || {}), schoolId: sid }, 'find')),
      findOne: (filter) => mockChain(mockDocMatch(name, { ...(filter || {}), schoolId: sid }, 'findOne')),
      create:  (doc) => { mockState[name] = mockState[name] || []; const d = { ...doc, schoolId: sid }; mockState[name].push(d); return Promise.resolve(d); },
      updateOne: (filter, update) => {
        const doc = mockDocMatch(name, { ...(filter || {}), schoolId: sid }, 'findOne');
        if (doc && update && update.$set) {
          for (const [path, val] of Object.entries(update.$set)) {
            const parts = path.split('.');
            let obj = doc;
            for (const part of parts.slice(0, -1)) {
              obj[part] = obj[part] || {};
              obj = obj[part];            // descend, so a dotted path really nests
            }
            obj[parts[parts.length - 1]] = val;
          }
        }
        return Promise.resolve({ matchedCount: doc ? 1 : 0 });
      },
    };
  },
}));

/* notify-dispatch.js (the real one) drives the channels; its own dependencies
   are stubbed so no transport and no DB read happens. The real
   notify-students/notify-dispatch path is used so the cron's sendEmail
   callback — the thing D3 records the outcome through — really runs.

   The email channel and the frequency are CONTROLLABLE, because
   notify-dispatch.js only calls the cron's sendEmail callback when the
   email channel is on for the school, the frequency is not a daily digest,
   and the guardian actually has an email address. When none of that
   holds, NO email is attempted at all — and a row that claims an email
   was sent is then simply false. */
let mockEmailChannelEnabled = true;
let mockFrequency = 'immediate';
jest.mock('../utils/notif-settings', () => ({
  isEnabled:    jest.fn((_schoolId, _eventKey, channel) => Promise.resolve(channel === 'email' ? mockEmailChannelEnabled : true)),
  getFrequency: jest.fn(() => Promise.resolve(mockFrequency)),
  EVENT_REGISTRY: {}, DEFAULTS: {}, GROUPS: {},
}));
jest.mock('../utils/push', () => ({ sendToUsers: jest.fn(() => Promise.resolve(true)) }));
jest.mock('../utils/weekly-snapshot-aggregate', () => ({
  fetchActiveRoster: jest.fn(() => Promise.resolve(mockRoster)),
  buildSnapshotsForSchool: jest.fn(() =>
    Promise.resolve(new Map(mockRoster.map(s => [s.id, { topics: [] }])))),
}));

/* node-cron is mocked so requiring either module schedules nothing. */
jest.mock('node-cron', () => ({ validate: () => true, schedule: jest.fn() }));

const mockSendInvoiceEmail = jest.fn().mockResolvedValue(true);
const mockCreateBillingSnapshot = jest.fn();
/* The roster the weekly-snapshot cron aggregates (see the mock below). */
var mockRoster = [];

/* sendWeeklySnapshotReady is stubbed with exactly what the demo sandbox
   resolves to in utils/email.js: `false` for a demo school (either half of
   the canonical rule), truthy for a confirmed ordinary school. That
   return value is the ONLY observable difference between "the mail went
   out" and "it was refused" — which is what notified.emailSentAt
   must now be told by. */
const mockSendWeeklySnapshotReady = jest.fn();
jest.mock('../utils/email', () => ({
  sendInvoiceEmail: (...args) => mockSendInvoiceEmail(...args),
  sendWeeklySnapshotReady: (...args) => mockSendWeeklySnapshotReady(...args),
}));
jest.mock('../routes/billing', () => ({
  createBillingSnapshot: (...args) => mockCreateBillingSnapshot(...args),
}));

const { runBillingCheck } = require('../utils/billing-cron');
const { maybeGenerateForSchool } = require('../utils/weekly-snapshot-cron');
const demo = require('../utils/demo');

const TODAY = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });

const SNAPSHOT = {
  invoiceRef: 'INV-2026-2027-T1-ABC123',
  academicYear: '2026-2027',
  term: 1,
  activeCount: 42,
  ratePerStudent: 300,
  totalAmount: 12600,
};

function academicYearDoc(schoolId) {
  return {
    id: `ay_${schoolId}`,
    schoolId,
    name: '2026-2027',
    isCurrent: true,
    terms: [{ term: 1, label: 'Term 1', startDate: TODAY, endDate: '2099-01-01' }],
  };
}

/* The shared demo template: permanent, isDemo is NOT set on it (seed-demo.js
   deliberately writes false — a flagged template would drop out of backups
   and the audit report too). It is a demo by SLUG. */
const DEMO_TEMPLATE = () => ({ id: 'sch_demo', slug: 'demo', name: 'Msingi Demo School', plan: 'family', isDemo: false, systemEmail: 'demo@msingi.io' });
/* A demo CLONE: carries the flag, not the slug. */
const DEMO_CLONE    = () => ({ id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', name: 'Acme (Demo)', plan: 'standard', isDemo: true, systemEmail: 'admin@acme.example' });
const REAL_SCHOOL   = () => ({ id: 'sch_tis', slug: 'tis', name: 'Trinitas', plan: 'standard', systemEmail: 'office@tis.ac.ke' });
const ADMIN = (schoolId) => ({ id: `u_${schoolId}`, schoolId, role: 'admin', name: 'School Admin', email: `admin@${schoolId}.test` });

beforeEach(() => {
  jest.clearAllMocks();
  queries.length = 0;
  mockCreateBillingSnapshot.mockResolvedValue({ existing: false, snapshot: SNAPSHOT });
  mockSendInvoiceEmail.mockResolvedValue(true);
  mockState.schools = [];
  mockState.academic_years = [];
  mockState.users = [];
  mockState.weekly_snapshots = [];
  mockState.messages = [];
  mockRoster = [{ id: 'std_1', classId: 'cls_1', className: 'Grade 4 East', firstName: 'Amina', lastName: 'Wanjiru' }];
  /* What _sendAsSchool (utils/email.js) resolves for this school. */
  mockSendWeeklySnapshotReady.mockImplementation(async ({ schoolId }) =>
    demo.isDemoSchoolDoc(mockState.schools.find(s => s.id === schoolId)) ? false : true);
  demo.invalidateDemoCache();
});

function seed(schools) {
  mockState.schools = schools.slice();
  mockState.academic_years = schools.map(s => academicYearDoc(s.id));
  mockState.users = schools.map(s => ADMIN(s.id));
}

/* ══════════════════════════════════════════════════════════════
   1. The non-mail side effects survive for a demo tenant
   ══════════════════════════════════════════════════════════════ */
describe('a demo tenant keeps its billing snapshot (D1)', () => {
  test('the shared template still gets createBillingSnapshot called and no invoice email', async () => {
    seed([DEMO_TEMPLATE()]);

    await runBillingCheck();

    /* The snapshot the old `continue` withheld. */
    expect(mockCreateBillingSnapshot).toHaveBeenCalledTimes(1);
    expect(mockCreateBillingSnapshot).toHaveBeenCalledWith('sch_demo', expect.objectContaining({
      academicYear: '2026-2027', term: 1, tier: 'family', triggerType: 'auto',
    }));

    /* And no mail: _sendInvoiceEmail never ran, so not one admin address
       was even looked up. */
    expect(mockSendInvoiceEmail).not.toHaveBeenCalled();
  });

  test('a DEMO CLONE (flag, not slug) is treated the same way', async () => {
    seed([DEMO_CLONE()]);

    await runBillingCheck();

    expect(mockCreateBillingSnapshot).toHaveBeenCalledTimes(1);
    expect(mockCreateBillingSnapshot).toHaveBeenCalledWith('sch_demo_21f6e3', expect.objectContaining({
      tier: 'student', // 'standard' is the legacy name for 'student'
    }));
    expect(mockSendInvoiceEmail).not.toHaveBeenCalled();
  });

  test('both demo kinds AND a real school are processed in one run', async () => {
    seed([DEMO_TEMPLATE(), DEMO_CLONE(), REAL_SCHOOL()]);

    await runBillingCheck();

    /* Every school — demo template, clone, real — got its snapshot. */
    expect(mockCreateBillingSnapshot).toHaveBeenCalledTimes(3);
    const snapshotIds = mockCreateBillingSnapshot.mock.calls.map(c => c[0]).sort();
    expect(snapshotIds).toEqual(['sch_demo', 'sch_demo_21f6e3', 'sch_tis']);

    /* Exactly one school mailed: the real one. */
    expect(mockSendInvoiceEmail).toHaveBeenCalledTimes(1);
    expect(mockSendInvoiceEmail.mock.calls[0][0].schoolId).toBe('sch_tis');
  });

  test('a demo school whose snapshot already exists is also not mailed', async () => {
    seed([DEMO_TEMPLATE()]);
    mockCreateBillingSnapshot.mockResolvedValue({ existing: true, snapshot: SNAPSHOT });

    await runBillingCheck();

    /* The idempotency check still ran for the demo school — it has to
       know whether a row already exists before it can skip the mail. */
    expect(mockCreateBillingSnapshot).toHaveBeenCalledTimes(1);
    expect(mockSendInvoiceEmail).not.toHaveBeenCalled();
  });

  test('the school lookup itself carries no demo filter (the fix is at the send boundary)', async () => {
    /* Whatever else changes, the cron must not start excluding demos with
       a query — that is the original defect wearing a different hat. */
    seed([DEMO_TEMPLATE(), REAL_SCHOOL()]);

    await runBillingCheck();

    const schoolLookups = queries.filter(q => q.col === 'schools');
    expect(schoolLookups.length).toBeGreaterThan(0);
    schoolLookups.forEach(({ filter }) => {
      const keys = Object.keys(filter || {}).map(k => k.split('.')[0]);
      expect(keys).toEqual(['id']);
    });
    const yearQueries = queries.filter(q => q.col === 'academic_years');
    expect(yearQueries.length).toBeGreaterThan(0);
    yearQueries.forEach(({ filter }) => {
      const keys = Object.keys(filter || {}).map(k => k.split('.')[0]);
      expect(keys).toEqual(['isCurrent', 'terms']);
    });
  });
});

/* ══════════════════════════════════════════════════════════════
   2. The mail is still suppressed — the guard did not just vanish
   ══════════════════════════════════════════════════════════════ */
describe('the invoice email is still suppressed for a demo tenant (D1)', () => {
  test('no sendInvoiceEmail call carries a demo schoolId, in any run shape', async () => {
    seed([DEMO_TEMPLATE(), DEMO_CLONE(), REAL_SCHOOL()]);
    mockState.users.push({ id: 'u_plain', schoolId: 'sch_demo', role: 'principal', name: 'Demo Principal', email: 'principal@demo.io' });

    await runBillingCheck();

    const sentTo = mockSendInvoiceEmail.mock.calls.map(c => c[0]);
    expect(sentTo).toHaveLength(1);
    expect(sentTo[0].schoolId).toBe('sch_tis');
    /* Neither demo school reached the mail path, by either half of the
       canonical rule. */
    const demoIds = ['sch_demo', 'sch_demo_21f6e3'];
    expect(sentTo.map(c => c.schoolId).filter(id => demoIds.includes(id))).toEqual([]);
    expect(demo.isDemoSchoolDoc({ id: 'sch_demo', slug: 'demo' })).toBe(true);
    expect(demo.isDemoSchoolDoc({ id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', isDemo: true })).toBe(true);
    expect(demo.isDemoSchoolDoc({ id: 'sch_tis', slug: 'tis' })).toBe(false);
  });

  test('a real school is still mailed exactly as before (no collateral suppression)', async () => {
    seed([REAL_SCHOOL()]);

    await runBillingCheck();

    expect(mockCreateBillingSnapshot).toHaveBeenCalledTimes(1);
    expect(mockSendInvoiceEmail).toHaveBeenCalledTimes(1);
    const call = mockSendInvoiceEmail.mock.calls[0][0];
    expect(call).toEqual({
      name: 'School Admin',
      email: 'admin@sch_tis.test',
      schoolName: 'Trinitas',
      schoolEmail: 'office@tis.ac.ke',
      schoolId: 'sch_tis',
      invoiceRef: SNAPSHOT.invoiceRef,
      academicYear: SNAPSHOT.academicYear,
      term: SNAPSHOT.term,
      activeCount: SNAPSHOT.activeCount,
      ratePerStudent: SNAPSHOT.ratePerStudent,
      totalAmount: SNAPSHOT.totalAmount,
    });
  });
});

/* ══════════════════════════════════════════════════════════════════
   3. weekly-snapshot-cron.js — notified.emailSentAt is honest (D3)
   ══════════════════════════════════════════════════════════════════

   WHY THIS LIVES IN THIS FILE: the review allocated exactly one new test
   file, and the natural home (server/__tests__/weekly-snapshot-cron-
   demo.test.js) is a pre-existing file this change does not own.

   THE DEFECT THIS PINS: _notifyGuardians() stamped

     notified.emailSentAt: nowIso

   for EVERY generated snapshot, demo tenant included. For a demo tenant
   the guardian email is refused inside the demo sandbox
   (utils/email.js _sendAsSchool resolves the verdict against the schoolId
   and returns false), so the row claimed a parent had been emailed when
   none had — and the support question "did the parent get it?" was
   answered wrongly by the data. inAppSentAt was legitimate: the in-app
   message really is written for demo tenants too.

   The contract observed here is utils/email.js's own: the send resolves
   `false` when the message was NOT delivered. dispatchNotification() calls
   the cron's sendEmail callback and discards the value, so the cron
   captures it in the callback and stamps only what was dispatched. */
describe('weekly-snapshot-cron — notified.emailSentAt is honest (D3)', () => {
  /* 2026-12-05 is a Saturday and 13:30 UTC is inside the cron's
     "Saturday and 13:00 or later in the school's own timezone" gate
     (both fixtures use timezone 'UTC'). */
  const SATURDAY_1330_UTC = '2026-12-05T13:30:00.000Z';

  async function onSaturday1330(fn) {
    jest.useFakeTimers({ now: new Date(SATURDAY_1330_UTC) });
    try { return await fn(); } finally { jest.useRealTimers(); }
  }

  const DEMO_TEMPLATE = { id: 'sch_demo', slug: 'demo', name: 'Msingi Demo School', systemEmail: 'demo@msingi.io', timezone: 'UTC' };
  const DEMO_CLONE    = { id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', name: 'Acme (Demo)', systemEmail: 'admin@acme.example', timezone: 'UTC', isDemo: true };
  const REAL_SCHOOL   = { id: 'sch_tis', slug: 'tis', name: 'Trinitas', systemEmail: 'admin@tis.ac.ke', timezone: 'UTC' };
  const GUARDIAN = { id: 'u_guardian', name: 'Jane Guardian', email: 'jane@example.com' };

  function seedSchools(schools) {
    mockState.schools = schools.slice();
    mockState.users = schools.map(s => ({ ...GUARDIAN, schoolId: s.id, role: 'parent', studentIds: ['std_1'], isActive: true }));
    mockState.weekly_snapshots = [];
    mockState.messages = [];
    /* Every test starts with the channels on and an immediate frequency,
       so a test that changes one of them changes only what it means to. */
    mockEmailChannelEnabled = true;
    mockFrequency = 'immediate';
  }

  test('a DEMO school still generates its row, with inAppSentAt and NO emailSentAt', async () => {
    seedSchools([DEMO_TEMPLATE]);

    await onSaturday1330(() => maybeGenerateForSchool(DEMO_TEMPLATE));

    /* The non-mail side effects survive: the row exists … */
    expect(mockState.weekly_snapshots).toHaveLength(1);
    /* … and the in-app message really was written … */
    expect(mockState.messages).toHaveLength(1);

    const row = mockState.weekly_snapshots[0];
    /* … so inAppSentAt is legitimate … */
    expect(typeof row.notified.inAppSentAt).toBe('string');
    /* … and emailSentAt must NOT claim a parent was emailed: the send was refused (false). */
    expect(mockSendWeeklySnapshotReady).toHaveBeenCalledTimes(1);
    expect(row.notified.emailSentAt).toBeNull();
  });

  test('a DEMO CLONE (flag, not slug) is treated identically', async () => {
    seedSchools([DEMO_CLONE]);

    await onSaturday1330(() => maybeGenerateForSchool(DEMO_CLONE));

    expect(mockState.weekly_snapshots).toHaveLength(1);
    expect(mockState.messages).toHaveLength(1);
    expect(mockState.weekly_snapshots[0].notified.emailSentAt).toBeNull();
    expect(typeof mockState.weekly_snapshots[0].notified.inAppSentAt).toBe('string');
  });

  test('a REAL school still gets emailSentAt stamped (the stamp did not just vanish)', async () => {
    seedSchools([REAL_SCHOOL]);

    await onSaturday1330(() => maybeGenerateForSchool(REAL_SCHOOL));

    const row = mockState.weekly_snapshots[0];
    expect(mockSendWeeklySnapshotReady).toHaveBeenCalledTimes(1);
    expect(typeof row.notified.emailSentAt).toBe('string');
    expect(typeof row.notified.inAppSentAt).toBe('string');
  });

  test('a real school whose send FAILS gets no emailSentAt either — it is outcome-driven, not a demo-only special case', async () => {
    seedSchools([REAL_SCHOOL]);
    mockSendWeeklySnapshotReady.mockReset();
    mockSendWeeklySnapshotReady.mockResolvedValue(false);  // e.g. the school's SMTP is unusable

    await onSaturday1330(() => maybeGenerateForSchool(REAL_SCHOOL));

    const row = mockState.weekly_snapshots[0];
    expect(mockSendWeeklySnapshotReady).toHaveBeenCalledTimes(1);
    expect(row.notified.emailSentAt).toBeNull();
    expect(typeof row.notified.inAppSentAt).toBe('string');
  });

  test('a school whose EMAIL channel is switched off gets NO emailSentAt stamp — no send was attempted at all', async () => {
    seedSchools([REAL_SCHOOL]);
    mockEmailChannelEnabled = false;      // the school turned the channel off

    await onSaturday1330(() => maybeGenerateForSchool(REAL_SCHOOL));

    const row = mockState.weekly_snapshots[0];
    /* No email was attempted, so there is no outcome to report and no
       email to claim. The row must not say a parent was emailed. */
    expect(mockSendWeeklySnapshotReady).not.toHaveBeenCalled();
    expect(row.notified.emailSentAt).toBeNull();
    /* The in-app message IS still written — only the mail channel is off. */
    expect(typeof row.notified.inAppSentAt).toBe('string');
  });

  test('a school on a daily_digest frequency gets NO emailSentAt stamp — the mail was queued, not sent', async () => {
    seedSchools([REAL_SCHOOL]);
    mockFrequency = 'daily_digest';       // the event is a daily digest, not an immediate send

    await onSaturday1330(() => maybeGenerateForSchool(REAL_SCHOOL));

    const row = mockState.weekly_snapshots[0];
    expect(mockSendWeeklySnapshotReady).not.toHaveBeenCalled();
    expect(row.notified.emailSentAt).toBeNull();
    expect(typeof row.notified.inAppSentAt).toBe('string');
  });

  test("with both schools in one run, only the real school's row claims an email", async () => {
    seedSchools([DEMO_TEMPLATE, REAL_SCHOOL]);

    await onSaturday1330(async () => {
      await maybeGenerateForSchool(DEMO_TEMPLATE);
      await maybeGenerateForSchool(REAL_SCHOOL);
    });

    const rows = mockState.weekly_snapshots;
    expect(rows).toHaveLength(2);
    rows.forEach(r => expect(typeof r.notified.inAppSentAt).toBe('string'));
    expect(rows.find(r => r.schoolId === 'sch_demo').notified.emailSentAt).toBeNull();
    expect(typeof rows.find(r => r.schoolId === 'sch_tis').notified.emailSentAt).toBe('string');
  });
});
