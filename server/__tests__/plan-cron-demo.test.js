/* ============================================================
   server/utils/plan-cron.js — a demo tenant stays in the loop; only
   the outbound email is suppressed (F6)

   THE DEFECT THIS PINS
   --------------------
   The school query in runPlanReminders() gained

     $nor: [{ slug: 'demo' }]

   on top of the pre-existing `isDemo: { $ne: true }`. The new clause
   widened the exclusion from the demo CLONES to the shared template, so
   for a demo tenant these writes never happened at all:

     • planNoticeSent_<days>      the per-threshold "already sent" marker
     • planExpiredNotifiedAt      the first expiry notice marker
     • planRestrictedAt           the first restriction observation
     • the plan.expired / plan.restricted audit rows

   Inert today (the template has no planExpiresAt), but it is the same
   shape of defect as weekly-snapshot-cron.js: the filter excluded the
   school from the whole loop, not just from the mail.

   The only mail this cron sends is email.sendPlanExpiryReminder, and it
   passes `schoolId: school.id` through to _sendAsSchool
   (utils/email.js), which resolves the demo sandbox with that schoolId
   and suppresses the send. So the filter was never needed for mail.

   This test proves both halves: the demo school IS processed (its
   markers and audit rows are written) and NO email is attempted.
   ============================================================ */
'use strict';

process.env.SMTP_USER = 'platform@example.com';
process.env.SMTP_PASS = 'platformpass';

jest.mock('node-cron', () => ({ validate: () => true, schedule: jest.fn() }));

const sendMailCalls = [];
jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({
    verify:  jest.fn(() => Promise.resolve(true)),
    sendMail: jest.fn((m) => { sendMailCalls.push(m); return Promise.resolve({ messageId: 'x' }); }),
  })),
}));

const auditCalls = [];
jest.mock('../services/audit', () => ({ log: jest.fn((entry) => { auditCalls.push(entry); }) }));

/* ── The mocked data layer, keyed by collection name ────────────── */
const mockState = {
  schools: [],
  email_quota: [],
};

function match(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      return Object.keys(v).every((op) => {
        if (op === '$ne')  return doc[k] !== v.$ne;
        if (op === '$in')  return v.$in.includes(doc[k]);
        if (op === '$nin') return !v.$nin.includes(doc[k]);
        if (op === '$exists') return (doc[k] !== undefined) === v.$exists;
        throw new Error(`unsupported operator ${op}`);
      });
    }
    if (Array.isArray(v)) return v.includes(doc[k]);
    if (Array.isArray(doc[k])) return doc[k].includes(v);
    return doc[k] === v;
  });
}

function mockDocMatch(name, filter, how) {
  const docs = mockState[name] || [];
  return how === 'findOne'
    ? (docs.find(d => match(d, filter)) || null)
    : docs.filter(d => match(d, filter));
}

function mockChain(docs) {
  return {
    select: () => mockChain(docs),
    sort:   () => mockChain(docs),
    lean:   () => Promise.resolve(docs),
  };
}

jest.mock('../utils/model', () => ({
  _model: jest.fn((name) => ({
    find:    (filter) => mockChain(mockDocMatch(name, filter, 'find')),
    findOne: (filter) => mockChain(mockDocMatch(name, filter, 'findOne')),
    updateOne: (filter, update) => {
      const doc = mockDocMatch(name, filter, 'findOne');
      if (doc && update.$set) Object.assign(doc, update.$set);
      return Promise.resolve({ matchedCount: doc ? 1 : 0 });
    },
    countDocuments: (filter) => Promise.resolve(mockDocMatch(name, filter, 'find').length),
    findOneAndUpdate: (filter, update) => {
      const existing = mockDocMatch(name, filter, 'findOne');
      const doc = existing || { ...filter };
      /* $setOnInsert first, then $inc — the real order matters for the
         cap, because $setOnInsert seeds count:0 on a brand-new row. */
      if (update.$setOnInsert) Object.assign(doc, update.$setOnInsert);
      if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + v;
      if (!existing) mockState[name].push(doc);
      return Promise.resolve(doc);
    },
  })),
}));

/* middleware/plan.js getPlanState reads the school and its settings; stub
   it to a deterministic, non-restricted state so the cron's own logic is
   what is under test. */
jest.mock('../middleware/plan', () => ({
  getPlanState: jest.fn(() => Promise.resolve({ enforced: true, restricted: false, graceDays: 3 })),
  invalidatePlanCache: jest.fn(),
}));

const { runPlanReminders } = require('../utils/plan-cron');
const demo = require('../utils/demo');

/* Fresh docs per test. The cron WRITES markers onto the school document
   (planNoticeSent_7, planExpiredNotifiedAt, planRestrictedAt), so a shared
   fixture would carry one test's writes into the next and the second test
   would find "already sent" and skip — looking like a code bug when it is
   a fixture bug. */
const demoTemplate = () => ({ id: 'sch_demo', slug: 'demo', name: 'Msingi Demo School', adminEmail: 'admin@demo.msingi.io', adminName: 'Demo Admin', plan: 'family', isDemo: false });
const demoClone    = () => ({ id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', name: 'Acme (Demo)', adminEmail: 'admin@acme.example', adminName: 'Acme Admin', plan: 'family', isDemo: true });
const realSchool   = () => ({ id: 'sch_tis', slug: 'tis', name: 'Trinitas', adminEmail: 'admin@tis.ac.ke', adminName: 'TIS Admin', plan: 'standard' });

/* 7 days left, so the 7-day threshold notice fires. */
const sevenDaysFromNow = () => new Date(Date.now() + 7 * 86400000).toISOString();

let DEMO_TEMPLATE, DEMO_CLONE, REAL_SCHOOL;

beforeEach(() => {
  sendMailCalls.length = 0;
  auditCalls.length = 0;
  DEMO_TEMPLATE = demoTemplate();
  DEMO_CLONE    = demoClone();
  REAL_SCHOOL   = realSchool();
  mockState.schools = [DEMO_TEMPLATE, DEMO_CLONE, REAL_SCHOOL];
  mockState.email_quota = [];
  demo.invalidateDemoCache();
});

describe('runPlanReminders — demo tenant stays in the loop (F6)', () => {
  test('the shared template is NOT excluded from the query by its slug', async () => {
    mockState.schools.forEach(s => { s.planExpiresAt = sevenDaysFromNow(); });

    await runPlanReminders();

    /* The threshold marker was written for the template too — the exact
       row the removed filter used to withhold. */
    expect(DEMO_TEMPLATE.planNoticeSent_7).toBe(new Date().toISOString().slice(0, 10));
  });

  test('a DEMO CLONE is not excluded either (it used to be)', async () => {
    mockState.schools.forEach(s => { s.planExpiresAt = sevenDaysFromNow(); });

    await runPlanReminders();

    expect(DEMO_CLONE.planNoticeSent_7).toBe(new Date().toISOString().slice(0, 10));
  });

  test('NO email is attempted for the demo template or the demo clone', async () => {
    mockState.schools.forEach(s => { s.planExpiresAt = sevenDaysFromNow(); });

    await runPlanReminders();

    /* Exactly one email reached the transport — the real school's. */
    expect(sendMailCalls).toHaveLength(1);
    expect(sendMailCalls[0].to).toBe(REAL_SCHOOL.adminEmail);
    expect(sendMailCalls[0].subject).toContain('Trinitas');
  });

  test('an expired demo tenant still gets its expiry + restriction markers and audit rows', async () => {
    const past = new Date(Date.now() - 86400000).toISOString();
    mockState.schools.forEach(s => { s.planExpiresAt = past; });

    await runPlanReminders();

    /* The rows the reviewer listed as being silently withheld. */
    expect(DEMO_TEMPLATE.planExpiredNotifiedAt).toBeTruthy();
    expect(DEMO_CLONE.planExpiredNotifiedAt).toBeTruthy();

    /* The audit rows were written for the demo tenants too. */
    const expiredRows = auditCalls.filter(a => a.action === 'plan.expired').map(a => a.schoolId).sort();
    expect(expiredRows).toEqual(['sch_demo', 'sch_demo_21f6e3', 'sch_tis']);
  });

  test('the school query no longer discriminates demos at all', async () => {
    mockState.schools.forEach(s => { s.planExpiresAt = sevenDaysFromNow(); });

    /* Capture what the cron asked for. */
    const seen = [];
    const { _model } = require('../utils/model');
    _model.mockImplementationOnce(() => ({
      find: (filter) => { seen.push(filter); return mockChain(mockState.schools.filter(s => s.planExpiresAt)); },
    }));

    await runPlanReminders();

    expect(seen).toHaveLength(1);
    /* Only the planExpiresAt condition, which every caller needs. */
    expect(seen[0]).toEqual({ planExpiresAt: { $ne: null } });
  });
});
