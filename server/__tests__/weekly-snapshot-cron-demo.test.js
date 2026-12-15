/* ============================================================
   server/utils/weekly-snapshot-cron.js — the demo school keeps
   generating snapshots and in-app messages; only the outbound
   EMAIL is suppressed (F4)

   THE DEFECT THIS PINS
   --------------------
   The school query in runWeeklySnapshots() carried

     $nor: [{ isDemo: true }, { slug: 'demo' }]

   which removed the shared demo template from the loop ENTIRELY. It did
   not just stop the guardian email — maybeGenerateForSchool() never ran,
   so no `weekly_snapshots` rows were generated for the demo school at
   all, and _notifyGuardians() never ran, so the in-app message was never
   written either. The template is permanent (it is the school every demo
   tenant is cloned from and it is re-seeded on every boot), so nothing
   ever refilled those rows: three weeks after the deploy, the demo
   parent/student portal had no current-week digest at all.

   The email was never at risk from that query: _notifyGuardians passes
   `schoolId: school.id` into email.sendWeeklySnapshotReady, which goes
   through _sendAsSchool (utils/email.js), which resolves the demo
   sandbox against that schoolId and returns false before any send.
   This test proves BOTH halves of that:

     1. the demo school IS in the loop (snapshots written, in-app
        notifications written) — the regression the query caused;
     2. NO email is attempted for the demo school — the thing the
        original reviewer actually cared about.

   node-cron is mocked so requiring the module schedules nothing; the
   model layers are mocked; the real utils/email.js and utils/demo.js are
   used so the demo sandbox is genuinely exercised end to end.
   ============================================================ */
'use strict';

process.env.SMTP_USER = 'platform@example.com';
process.env.SMTP_PASS = 'platformpass';

jest.mock('node-cron', () => ({ validate: () => true, schedule: jest.fn() }));

/* nodemailer is the ONLY email-side mock: a real transporter would try to
   reach smtp.gmail.com. */
const sendMailCalls = [];
jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({
    verify:  jest.fn(() => Promise.resolve(true)),
    sendMail: jest.fn((m) => { sendMailCalls.push(m); return Promise.resolve({ messageId: 'x' }); }),
  })),
}));

/* ── The mocked data layer ───────────────────────────────────────
   Keyed by COLLECTION NAME, exactly as _model()/tenantModel() are called,
   so nothing has to remember an alias. */
const mockState = {
  schools: [],
  users: [],
  weekly_snapshots: [],
  messages: [],
  /* The platform sender's daily cap (utils/email.js _reservePlatformQuota).
     Empty each test, so every school starts the day with a full allowance. */
  email_quota: [],
};

function mockChain(docs) {
  return {
    select: () => mockChain(docs),
    sort:   () => mockChain(docs),
    lean:   () => Promise.resolve(docs),
  };
}

/* A deliberately small Mongo matcher: the cron's filters only use $ne,
   $in, $nin and $exists, and a naive === comparison silently drops every
   doc (that is exactly the bug this test was written to avoid — the
   school query used to return nothing and looked like a pass). */
function match(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const ops = Object.keys(v);
      return ops.every((op) => {
        if (op === '$ne')  return doc[k] !== v.$ne;
        if (op === '$in')  return v.$in.includes(doc[k]);
        if (op === '$nin') return !v.$nin.includes(doc[k]);
        if (op === '$exists') return (doc[k] !== undefined) === v.$exists;
        throw new Error(`unsupported operator ${op}`);
      });
    }
    if (Array.isArray(v)) return v.includes(doc[k]);
    /* `studentIds: 'std_1'` means "the array CONTAINS std_1" in MongoDB,
       not "the array IS std_1". */
    if (Array.isArray(doc[k])) return doc[k].includes(v);
    return doc[k] === v;
  });
}

/* A `mock*`-named helper so jest.mock's factory may reference it — its
   "no out-of-scope variables" rule permits that prefix. */
function mockDocMatch(name, filter, how) {
  const docs = mockState[name] || [];
  return how === 'findOne'
    ? (docs.find(d => match(d, filter)) || null)
    : docs.filter(d => match(d, filter));
}

jest.mock('../utils/model', () => ({
  _model: jest.fn((name) => ({
    find:     (filter) => mockChain(mockDocMatch(name, filter, 'find')),
    findOne:  (filter) => mockChain(mockDocMatch(name, filter, 'findOne')),
    updateOne: () => Promise.resolve({ matchedCount: 1 }),
    create:   (doc) => { mockState[name].push(doc); return Promise.resolve(doc); },
    /* The platform-sender cap reads and increments a counter row
       (utils/email.js _reservePlatformQuota). Implemented so a REAL
       school's send is allowed through — without it the real school's
       send fails on an unverifiable cap, and the test can no longer tell
       "the demo was suppressed" from "nothing was sent at all". */
    countDocuments: (filter) => Promise.resolve(mockDocMatch(name, filter, 'find').length),
    findOneAndUpdate: (filter, update) => {
      const existing = mockDocMatch(name, filter, 'findOne');
      const doc = existing || { ...filter };
      if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + v;
      if (update.$setOnInsert) Object.assign(doc, update.$setOnInsert);
      if (!existing) mockState[name].push(doc);
      return Promise.resolve(doc);
    },
  })),
}));

/* tenantModel(name, ctx) is school-scoped: `ctx.schoolId` scopes every
   read and every write, which is what makes "which school's rows did the
   cron generate" answerable in this test. */
jest.mock('../utils/tenant-model', () => ({
  tenantContext: () => ({ schoolId: 'ctx' }),
  tenantModel: (name, ctx) => {
    const sid = ctx && ctx.schoolId;
    return {
      find:    (filter) => mockChain(mockDocMatch(name, { ...(filter || {}), schoolId: sid }, 'find')),
      findOne: (filter) => mockChain(mockDocMatch(name, { ...(filter || {}), schoolId: sid }, 'findOne')),
      create:  (doc) => { mockState[name].push({ ...doc, schoolId: sid }); return Promise.resolve(doc); },
      updateOne: () => Promise.resolve({ matchedCount: 1 }),
    };
  },
}));

jest.mock('../utils/notif-settings', () => ({
  isEnabled:    jest.fn(() => Promise.resolve(true)),
  getFrequency: jest.fn(() => Promise.resolve('immediate')),
  EVENT_REGISTRY: {}, DEFAULTS: {}, GROUPS: {},
}));
jest.mock('../utils/push', () => ({ sendToUsers: jest.fn(() => Promise.resolve(true)) }));

let mockRoster = [];

jest.mock('../utils/weekly-snapshot-aggregate', () => ({
  fetchActiveRoster: jest.fn(() => Promise.resolve(mockRoster)),
  buildSnapshotsForSchool: jest.fn(() =>
    Promise.resolve(new Map(mockRoster.map(s => [s.id, { topics: [] }])))),
}));

const { runWeeklySnapshots } = require('../utils/weekly-snapshot-cron');
const demo = require('../utils/demo');

/* 2026-12-05 is a Saturday, and 13:30 UTC is inside the cron's
   "Saturday and 13:00 or later in the school's own timezone" gate. */
const SATURDAY_1330_UTC = '2026-12-05T13:30:00.000Z';

async function onSaturday1330(fn) {
  jest.useFakeTimers({ now: new Date(SATURDAY_1330_UTC) });
  try {
    return await fn();
  } finally {
    jest.useRealTimers();
  }
}

const DEMO_TEMPLATE = { id: 'sch_demo', slug: 'demo', name: 'Msingi Demo School', systemEmail: 'demo@msingi.io', timezone: 'UTC' };
const REAL_SCHOOL   = { id: 'sch_tis',   slug: 'tis',   name: 'Trinitas',           systemEmail: 'admin@tis.ac.ke', timezone: 'UTC' };

/* One student, one guardian — the minimum that makes a snapshot and a
   notification observable. */
const ROSTER   = [{ id: 'std_1', classId: 'cls_1', className: 'Grade 4 East', firstName: 'Amina', lastName: 'Wanjiru' }];
const GUARDIAN = { id: 'u_guardian', name: 'Jane Guardian', email: 'jane@example.com' };

mockRoster = ROSTER;

beforeEach(() => {
  sendMailCalls.length = 0;
  mockState.schools = [DEMO_TEMPLATE, REAL_SCHOOL];
  mockState.users   = [];
  mockState.weekly_snapshots = [];
  mockState.messages = [];
  mockState.email_quota = [];
  mockDocs('users', GUARDIAN, 'sch_demo');
  mockDocs('users', GUARDIAN, 'sch_tis');
  demo.invalidateDemoCache();
});

/* One guardian of std_1 in the named school. */
function mockDocs(col, doc, schoolId) {
  mockState[col].push({ ...doc, schoolId, role: 'parent', studentIds: ['std_1'], isActive: true });
}

describe('runWeeklySnapshots — demo school stays in the loop (F4)', () => {
  test('BOTH schools are queried — the demo template is not excluded from the query', async () => {
    await onSaturday1330(() => runWeeklySnapshots());
    expect(mockState.weekly_snapshots.map(s => s.schoolId).sort()).toEqual(['sch_demo', 'sch_tis']);
  });

  test('the demo school still generates its weekly_snapshots rows', async () => {
    await onSaturday1330(() => runWeeklySnapshots());
    expect(mockState.weekly_snapshots.filter(s => s.schoolId === 'sch_demo')).toHaveLength(1);
  });

  test('the demo school still gets its IN-APP message (not just silence)', async () => {
    await onSaturday1330(() => runWeeklySnapshots());
    const rows = mockState.messages.filter(m => m.schoolId === 'sch_demo');
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('system');
    expect(rows[0].systemEventKey).toBe('weekly_snapshot_ready');
  });

  test('NO email is attempted for the demo school', async () => {
    await onSaturday1330(() => runWeeklySnapshots());

    /* Exactly one email reached the transport — the real school's. The
       demo school's send was refused inside _sendAsSchool before it ever
       reached a transporter. */
    expect(sendMailCalls).toHaveLength(1);
    expect(sendMailCalls[0].to).toBe(GUARDIAN.email);
    expect(sendMailCalls[0].subject).toContain('Weekly Snapshot Ready');
    expect(sendMailCalls[0].subject).toContain('Trinitas');
  });

  test('the suppression is the DEMO SANDBOX, not the school query', async () => {
    /* If the demo school were still filtered out of the query, its
       snapshot AND its in-app row would be missing — this is the exact
       regression the query caused, and the exact shape of the fix. */
    await onSaturday1330(() => runWeeklySnapshots());
    expect(mockState.weekly_snapshots.filter(s => s.schoolId === 'sch_demo')).toHaveLength(1);
    expect(mockState.messages.filter(m => m.schoolId === 'sch_demo')).toHaveLength(1);
    expect(sendMailCalls).toHaveLength(1);
  });

  test('a DEMO CLONE is suppressed the same way (flag, not slug)', async () => {
    /* A clone carries the flag (demoService.provisionDemo sets isDemo: true
       on every clone) but NOT the template's slug. Both halves of the
       canonical rule are therefore exercised here: the template is
       matched by slug, the clone by flag. */
    mockState.schools = [
      { id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', name: 'Acme (Demo)', timezone: 'UTC', isDemo: true },
      REAL_SCHOOL,
    ];
    mockState.users = [];
    mockDocs('users', GUARDIAN, 'sch_demo_21f6e3');
    mockDocs('users', GUARDIAN, 'sch_tis');

    await onSaturday1330(() => runWeeklySnapshots());
    /* The clone keeps generating (data, not mail) … */
    expect(mockState.weekly_snapshots.map(s => s.schoolId).sort()).toEqual(['sch_demo_21f6e3', 'sch_tis']);
    /* … and sends no mail. */
    expect(sendMailCalls).toHaveLength(1);
  });
});
