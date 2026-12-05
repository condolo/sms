/* ============================================================
   Demo suppression — the ONE canonical demo rule, the permanent
   shared template, the tenant machinery, and the mail-sandbox
   contract (v5.297.3)

   THE DEFECT THIS PINS
   --------------------
   Every demo suppression in the codebase keyed on `school.isDemo` — and
   `server/scripts/seed-demo.js` never set that flag on the shared demo
   template (`sch_demo`, slug `demo`). Only the per-request demo CLONES
   (created by demoService) carry `isDemo: true`.

   The consequence was measured in production: the shared demo school
   sent 25 platform-sender emails (overdue-invoice reminders, weekly
   guardian snapshots, …), 24 of which Zoho rejected with
   "550 5.4.6 Unusual sending activity detected" — the provider block
   that took the platform sender offline.

   The first attempt at fixing it then introduced three NEW hazards, each
   of which is pinned here:

     F1  `isDemo: true` was written onto the permanent shared template.
         One call to POST /api/platform/schools/sch_demo/extend-demo
         would put an expiresAt on it, middleware/tenant.js would then
         answer 403 DEMO_EXPIRED to every demo-school request, and 30
         days later the sweep would delete the whole demo school.
     F5  `isDemoSchoolDoc` also matched `id === DEMO_TEMPLATE_SCHOOL_ID`.
         That id is env-configurable, so pointing it at a real school
         silently blackholed that school from email, snapshots,
         invoices and push.
     F8  the new `email_quota` collection was not registered anywhere:
         not in CLONE_DENY (so a cloned quota row charged the clone
         before its first send), not in TENANT_COLS (so deleting a school
         left its rows behind), and no TTL (so it grew forever).

   No MongoDB in this file: the model layer is mocked, and the
   declaration-level checks read the real INDEXES / CLONE_DENY /
   TENANT_COLS constants. The lifecycle tests that need a real mongod
   live in demo-lifecycle-template.test.js; the cron tests that need a
   captured query live in weekly-snapshot-cron-demo.test.js and
   plan-cron-demo.test.js.

   NOTE ON SOURCE ASSERTIONS: `codeOnly()` strips comments before any
   "the source must / must not contain X" check, so a prose comment that
   merely mentions the removed construct cannot make the test lie.
   ============================================================ */
'use strict';

const fs   = require('fs');
const path = require('path');

let mockSchoolDoc = null;
let mockReadFails  = false;

jest.mock('../utils/model', () => ({
  _model: jest.fn(() => ({
    findOne: () => ({
      lean: () => (mockReadFails
        ? Promise.reject(new Error('schools read failed'))
        : Promise.resolve(mockSchoolDoc)),
    }),
  })),
}));

const demo = require('../utils/demo');

/* Source with comments removed. Strings and template literals are kept
   verbatim — a literal that lives in code must stay visible to an
   assertion that greps for it; only PROSE is removed. */
function codeOnly(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    if (c === '/' && d === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      /* A string / template literal is kept verbatim: a literal that
         lives in code must stay visible to an assertion that greps for
         it. Only comments are removed. */
      const quote = c;
      const start = i;
      i += 1;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\') i += 1;
        i += 1;
      }
      i += 1;
      out += src.slice(start, i);
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

const SRC = (rel) => codeOnly(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8'));

const AUTH = SRC('routes/auth.js');
const TENANT = SRC('middleware/tenant.js');
const PLATFORM = SRC('routes/platform.js');

beforeEach(() => {
  mockSchoolDoc = null;
  mockReadFails  = false;
  demo.invalidateDemoCache();
});

/* ══════════════════════════════════════════════════════════════
   F5(b) — the canonical rule, and the matrix it is pinned against
   ══════════════════════════════════════════════════════════════ */
describe('isDemoSchoolDoc — the canonical rule (F5b)', () => {
  test.each([
    ['flag only',            { id: 'sch_x', slug: 'riverside', isDemo: true },  true],
    ['slug only',            { id: 'sch_x', slug: 'demo' },                    true],
    ['flag and slug',        { id: 'sch_demo', slug: 'demo', isDemo: true },    true],
    ['id only (NOT a demo)', { id: 'sch_demo', slug: 'some-real-school' },     false],
    ['id only, no slug',     { id: 'sch_demo' },                               false],
    ['neither',              { id: 'sch_real', slug: 'riverside' },             false],
    ['null',                 null,                                             false],
    ['undefined',            undefined,                                        false],
    ['empty object',         {},                                              false],
    ['near-miss slug',       { id: 'sch_real', slug: 'demo-ish' },              false],
    ['falsy flag',           { id: 'sch_real', slug: 'riverside', isDemo: false }, false],
  ])('%s → %s', (_label, doc, expected) => {
    expect(demo.isDemoSchoolDoc(doc)).toBe(expected);
  });

  test('the shared demo template IS a demo (it is the school that sent 25 real emails)', () => {
    expect(demo.isDemoSchoolDoc({ id: 'sch_demo', slug: 'demo', isDemo: false })).toBe(true);
  });

  test('an env-pointed template id can no longer blackhole a real school (F5b)', async () => {
    /* DEMO_TEMPLATE_SCHOOL_ID is env-configurable. When it was also part
       of the rule, a deployment that pointed it at a live school excluded
       that school from email, snapshots, invoices and push — silently. */
    const envPointedAtARealSchool = 'sch_trinitas-tis_mrrikecu';
    const school = { id: envPointedAtARealSchool, slug: 'tis', name: 'Trinitas' };
    expect(demo.isDemoSchoolDoc(school)).toBe(false);

    mockSchoolDoc = school;
    await expect(demo.isDemoSchool(envPointedAtARealSchool)).resolves.toBe(false);
  });

  test('TEMPLATE_SCHOOL_ID is no longer exported from utils/demo.js', () => {
    /* It survives in services/demoService.js, where it identifies the
       school to clone FROM — that is a legitimate use. It is not part of
       the demo RULE, which is what made it dangerous. */
    expect(demo.TEMPLATE_SCHOOL_ID).toBeUndefined();
    const svc = SRC('services/demoService.js');
    expect(svc).toContain('TEMPLATE_SCHOOL_ID = process.env.DEMO_TEMPLATE_SCHOOL_ID');
    expect(svc).toContain('const templateId = TEMPLATE_SCHOOL_ID;');
    /* And no file reaches back into utils/demo.js for it any more. */
    expect(AUTH).not.toContain('TEMPLATE_SCHOOL_ID');
  });
});

describe('isDemoSchool / getDemoState — DB-backed suppression', () => {
  test('the shared demo template is suppressed even when isDemo was never set', async () => {
    mockSchoolDoc = { id: 'sch_demo', slug: 'demo', expiresAt: null };
    await expect(demo.isDemoSchool('sch_demo')).resolves.toBe(true);
  });

  test('a real school is not suppressed', async () => {
    mockSchoolDoc = { id: 'sch_real', slug: 'riverside', expiresAt: null };
    await expect(demo.isDemoSchool('sch_real')).resolves.toBe(false);
  });

  test('a demo clone (isDemo: true) is still suppressed', async () => {
    mockSchoolDoc = { id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', isDemo: true, expiresAt: null };
    await expect(demo.isDemoSchool('sch_demo_21f6e3')).resolves.toBe(true);
  });
});

/* ══════════════════════════════════════════════════════════════
   F5(d) — auth.js must delegate, never re-implement
   ══════════════════════════════════════════════════════════════ */
describe('routes/auth.js uses the shared predicate, not its own copy (F5d)', () => {
  test('auth.js requires utils/demo.js', () => {
    expect(AUTH).toMatch(/require\(['"]\.\.\/utils\/demo['"]\)/);
  });

  test('auth.js contains NO re-implementation of the demo rule', () => {
    /* Five inline copies existed (login, mobile credentials, mobile otp,
       google door, org login). Not one of them may come back — the
       literal expression is what drifted. */
    const inline = AUTH.split(/\r?\n/).filter(l =>
      /slug\s*===\s*'demo'/.test(l) || /!!\s*\w+\.isDemo/.test(l) || /!!\w+\?\.isDemo/.test(l)
    );
    expect(inline).toEqual([]);
  });

  test('every demo decision in auth.js goes through demo.isDemoSchoolDoc', () => {
    /* Lines that EVALUATE the rule — the ones that could have carried an
       inline copy. A line that merely consumes the local `isDemo`
       boolean that one of those evaluations produced is not a decision
       point and is not required to name the predicate. */
    const decisionLines = AUTH.split(/\r?\n/).filter(l => /isDemo/.test(l));

    /* At least the six sites that existed before this change. */
    expect(decisionLines.filter(l => /demo\.isDemoSchoolDoc/.test(l)).length).toBeGreaterThanOrEqual(6);

    /* Every evaluation of the rule names the shared predicate; lines that
       only consume the resulting boolean do not. */
    const evaluations = decisionLines.filter(l => /isDemoSchoolDoc|isDemo\s*=|isDemo\s*\)/.test(l));
    expect(evaluations.length).toBeGreaterThan(0);
    evaluations.forEach(l => expect(l).toMatch(/demo\.isDemoSchoolDoc/));
  });

  test('auth.js does not define its own isDemo helper', () => {
    expect(AUTH).not.toMatch(/function\s+isDemo/i);
    expect(AUTH).not.toMatch(/const\s+isDemo\s*=\s*\(/);
  });

  /* middleware/tenant.js mapped `isDemo: !!doc.isDemo` - a sixth copy of
     the rule, and it disagreed with the canonical one: the shared demo
     template carries the slug `demo` and NOT the flag, so the mapper
     reported the permanent template as an ordinary school. */
  test('middleware/tenant.js asks the shared predicate, not the bare flag', () => {
    expect(TENANT).toMatch(/require\(['"]\.\.\/utils\/demo['"]\)/);
    expect(TENANT).not.toMatch(/isDemo:\s*!!doc\.isDemo/);
    expect(TENANT).toMatch(/isDemo:\s*demo\.isDemoSchoolDoc\(doc\)/);
  });

  /* platform.js's support-reply path is an outbound-mail decision, so it
     uses the tri-state sandbox (which fails closed) and not the boolean
     form, which treated an unreadable school as "not a demo". */
  test('platform.js sends a support reply through the tri-state sandbox', () => {
    expect(PLATFORM).toMatch(/demoSandboxVerdict/);
    expect(PLATFORM).toMatch(/DEMO_SANDBOX\.ALLOW/);
    expect(PLATFORM).not.toMatch(/await\s+isDemoSchool\(/);
  });
});

/* ══════════════════════════════════════════════════════════════
   F7 — the mail-sandbox contract, as a TRI-STATE
   ══════════════════════════════════════════════════════════════ */
describe('demoSandboxVerdict — the sandbox fails CLOSED (F7)', () => {
  test('a confirmed real school → allow', async () => {
    mockSchoolDoc = { id: 'sch_real', slug: 'riverside' };
    expect(await demo.demoSandboxVerdict('sch_real')).toBe(demo.DEMO_SANDBOX.ALLOW);
    await expect(demo.demoSandboxAllows('sch_real')).resolves.toBe(true);
  });

  test('the shared template → suppress', async () => {
    mockSchoolDoc = { id: 'sch_demo', slug: 'demo' };
    expect(await demo.demoSandboxVerdict('sch_demo')).toBe(demo.DEMO_SANDBOX.SUPPRESS);
    await expect(demo.demoSandboxAllows('sch_demo')).resolves.toBe(false);
  });

  test('a demo clone → suppress', async () => {
    mockSchoolDoc = { id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', isDemo: true };
    expect(await demo.demoSandboxVerdict('sch_demo_21f6e3')).toBe(demo.DEMO_SANDBOX.SUPPRESS);
  });

  test('platform-level mail (no schoolId) → allow, not unknown', async () => {
    /* 5xx alerts, registration and prospect outreach carry no schoolId. */
    expect(await demo.demoSandboxVerdict(null)).toBe(demo.DEMO_SANDBOX.ALLOW);
    expect(await demo.demoSandboxVerdict(undefined)).toBe(demo.DEMO_SANDBOX.ALLOW);
    expect(await demo.demoSandboxVerdict('')).toBe(demo.DEMO_SANDBOX.ALLOW);
  });

  test('an UNREADABLE school → unknown, and unknown is NOT allowed (F7)', async () => {
    /* This is the fail-open the reviewer found: getDemoState's catch used
       to return {isDemo:false}, which utils/email.js read as "send it". */
    mockReadFails = true;

    const verdict = await demo.demoSandboxVerdict('sch_demo');
    expect(verdict).toBe(demo.DEMO_SANDBOX.UNKNOWN);
    expect(verdict).not.toBe(demo.DEMO_SANDBOX.ALLOW);
    await expect(demo.demoSandboxAllows('sch_demo')).resolves.toBe(false);
  });

  test('getDemoState reports known:false on a read failure and known:true on success', async () => {
    mockReadFails = true;
    expect((await demo.getDemoState('sch_demo')).known).toBe(false);

    mockReadFails  = false;
    mockSchoolDoc  = { id: 'sch_real', slug: 'riverside' };
    const ok = await demo.getDemoState('sch_real');
    expect(ok.known).toBe(true);
    expect(ok.isDemo).toBe(false);
  });

  test('the boolean isDemoSchool() still exists for callers that only need the positive case', async () => {
    /* utils/email.js and utils/push.js use it. It is documented as the
       fail-open form; anything that may SEND must use the tri-state. */
    mockSchoolDoc = { id: 'sch_demo', slug: 'demo' };
    await expect(demo.isDemoSchool('sch_demo')).resolves.toBe(true);
  });
});

/* ══════════════════════════════════════════════════════════════
   F1 — the shared template is PERMANENT: never expires, never purges
   ══════════════════════════════════════════════════════════════ */
describe('isExpired / isPurgeDue refuse the shared template (F1)', () => {
  const past = new Date(Date.now() - 400 * 86400000).toISOString();

  test('a template carrying an expiresAt (from the earlier flagged seed) is NOT expired', () => {
    expect(demo.isExpired({ id: 'sch_demo', slug: 'demo', isDemo: true, expiresAt: past })).toBe(false);
  });

  test('a template carrying an expiresAt is NOT purge-due', () => {
    expect(demo.isPurgeDue({ id: 'sch_demo', slug: 'demo', isDemo: true, expiresAt: past })).toBe(false);
  });

  test('a real demo CLONE still expires and still purges', () => {
    expect(demo.isExpired({ id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', isDemo: true, expiresAt: past })).toBe(true);
    expect(demo.isPurgeDue({ id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', isDemo: true, expiresAt: past })).toBe(true);
  });

  test('a real school is still not expired (unchanged behaviour)', () => {
    expect(demo.isExpired({ id: 'sch_real', slug: 'tis', expiresAt: past })).toBe(false);
  });
});

describe('the sweep filter cannot select the shared template (F1)', () => {
  /* Document-level evaluation of the Mongo filter the sweep now uses. */
  const matches = (doc) => {
    const f = demo.demoLifecycleFilter();
    if (doc.isDemo !== f.isDemo) return false;
    return !f.$nor.some(clause => Object.keys(clause).every(k => doc[k] === clause[k]));
  };

  test('the flagged template from the earlier seed is NOT selected', () => {
    expect(matches({ id: 'sch_demo', slug: 'demo', isDemo: true })).toBe(false);
  });

  test('a demo clone IS still selected', () => {
    expect(matches({ id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', isDemo: true })).toBe(true);
  });

  test('a demo with no slug at all is not dragged in by the exclusion', () => {
    expect(matches({ id: 'sch_demo_x', isDemo: true })).toBe(true);
  });

  test('isSharedDemoTemplate only recognises the template by slug', () => {
    expect(demo.isSharedDemoTemplate({ id: 'sch_demo', slug: 'demo' })).toBe(true);
    expect(demo.isSharedDemoTemplate({ id: 'sch_demo' })).toBe(false);   // id alone is NOT enough
    expect(demo.isSharedDemoTemplate({ id: 'sch_real', slug: 'tis' })).toBe(false);
    expect(demo.isSharedDemoTemplate(null)).toBe(false);
  });

  test('demoService.sweep() asks for that filter and nothing narrower', () => {
    const svc = SRC('services/demoService.js');
    expect(svc).toMatch(/Schools\.find\(demo\.demoLifecycleFilter\(\)\)/);
    expect(svc).not.toMatch(/Schools\.find\(\{\s*isDemo:\s*true\s*\}\)/);
  });
});

describe('seed-demo.js stops flagging the permanent template (F1)', () => {
  const SEED = SRC('scripts/seed-demo.js');

  test('the template upsert no longer writes isDemo: true', () => {
    expect(SEED).not.toMatch(/isDemo:\s*true/);
  });

  test('it writes isDemo: false explicitly, which also REPAIRS an already-flagged deployment', () => {
    /* seedDemo() is an upsert with $set — dropping the field from the
       $set would leave isDemo:true sitting on sch_demo in any environment
       that already ran the flagged seed, because $set never removes keys.
       An explicit false writes the invariant down. */
    expect(SEED).toMatch(/isDemo:\s*false/);
  });

  test('provisionDemo still sets isDemo: true on every CLONE (the clones stay suppressible)', () => {
    expect(SRC('services/demoService.js')).toMatch(/isDemo:\s*true/);
  });
});

/* ══════════════════════════════════════════════════════════════
   F2 — the shared template stays in the backup set
   ══════════════════════════════════════════════════════════════ */
describe('the nightly backup set (F2)', () => {
  const { BACKUP_SCHOOL_FILTER } = require('../utils/backup-cron');

  /* Document-level evaluation of the same filter Mongo runs. */
  const matches = (doc) => {
    if (doc.status && ['pending', 'rejected'].includes(doc.status)) return false;
    if (doc.isDemo === true) return false;
    if (doc.demoRequestId !== undefined) return false;
    return true;
  };

  test('the shared template (slug demo, isDemo falsy) IS backed up', () => {
    expect(matches({ id: 'sch_demo', slug: 'demo', isDemo: false, status: 'active' })).toBe(true);
  });

  test('a template that someone re-flags with isDemo:true is NOT', () => {
    /* The regression that motivated this: with the flag on the template
       the demo school silently dropped out of the backups AND out of the
       audit report, with no error anywhere. */
    expect(matches({ id: 'sch_demo', slug: 'demo', isDemo: true, status: 'active' })).toBe(false);
  });

  test('a demo CLONE is still excluded — it expires and is rebuilt', () => {
    expect(matches({ id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', isDemo: true, status: 'active' })).toBe(false);
  });

  test('a real school is still backed up', () => {
    expect(matches({ id: 'sch_tis', slug: 'tis', status: 'active' })).toBe(true);
  });

  test('the exported filter carries the three clauses the audit tool uses too', () => {
    expect(BACKUP_SCHOOL_FILTER.status).toEqual({ $nin: ['pending', 'rejected'] });
    expect(BACKUP_SCHOOL_FILTER.isDemo).toEqual({ $ne: true });
    expect(BACKUP_SCHOOL_FILTER.demoRequestId).toEqual({ $exists: false });
  });

  test('server/scripts/check-backups.js uses the SAME exported filter (no silent drift)', () => {
    /* The audit tool used to RE-TYPE the three clauses, which is how
       the cron and the audit tool quietly started reporting different
       school sets. It now imports the one exported declaration, so the
       guard is structural rather than textual: the script must use
       BACKUP_SCHOOL_FILTER, and must not spell the clauses out again.
       A textual guard would have passed on the OLD copy forever - it
       was pinning the string of the copy, not equality with the
       declaration. */
    const src = SRC('scripts/check-backups.js');
    expect(src).toMatch(/require\(['"][^'"]*utils\/backup-cron['"]\)/);
    expect(src).toContain('BACKUP_SCHOOL_FILTER');
    /* And the clauses must NOT be re-typed. */
    expect(src).not.toContain('isDemo: { $ne: true }');
    expect(src).not.toContain('demoRequestId: { $exists: false }');
    expect(src).not.toContain("status: { $nin: ['pending', 'rejected'] }");
  });

  test('the cron itself uses the exported filter (one declaration, not two)', () => {
    const src = SRC('utils/backup-cron.js');
    expect(src).toContain('Schools.find(BACKUP_SCHOOL_FILTER)');
    expect(src).not.toMatch(/Schools\.find\(\{\s*status:/);
  });
});

/* ══════════════════════════════════════════════════════════════
   F8 — email_quota registered with the tenant machinery
   ══════════════════════════════════════════════════════════════ */
describe('email_quota is a registered tenant collection (F8)', () => {
  const svc = SRC('services/demoService.js');
  const cloneDeny = svc.slice(svc.indexOf('const CLONE_DENY'), svc.indexOf('function _hashOtp'));
  const platform = SRC('routes/platform.js');
  const tenantCols = platform.slice(platform.indexOf('const TENANT_COLS'), platform.indexOf('function _tenantQuery'));

  test('CLONE_DENY lists email_quota, so a quota row is never cloned into a demo tenant', () => {
    expect(cloneDeny).toMatch(/'email_quota'/);
  });

  test('TENANT_COLS lists email_quota, so deleting a school removes its quota rows', () => {
    expect(tenantCols).toMatch(/'email_quota'/);
  });

  test('CLONE_DENY still lists every collection it listed before (no collateral removals)', () => {
    ['schools', 'audit_logs', 'backup_logs', 'notifications', 'messages',
     'mobile_devices', 'sessions', 'billing_snapshots'].forEach(c => {
      expect(cloneDeny).toContain(`'${c}'`);
    });
  });

  test('TENANT_COLS still lists every collection it listed before', () => {
    ['users', 'students', 'teachers', 'classes', 'attendance', 'invoices',
     'payments', 'grades', 'report_card_snapshots', 'elearning_tokens',
     'billing_snapshots', 'user_photos'].forEach(c => {
      expect(tenantCols).toContain(`'${c}'`);
    });
  });
});

describe('email_quota TTL index (F8c)', () => {
  const { INDEXES } = require('../utils/indexes');
  const entry = INDEXES.find(e => e.col === 'email_quota');

  test('the UNIQUE (schoolId, day) index stays FIRST — other code indexes by position', () => {
    /* server/__tests__/email-platform-quota-mongo.test.js reads
       entry.indexes[0] as "the unique index". */
    expect(entry.indexes[0].key).toEqual({ schoolId: 1, day: 1 });
    expect(entry.indexes[0].unique).toBe(true);
    expect(entry.indexes[0].name).toBe('emailquota_school_day');
  });

  test('a TTL index is declared with a retention window of at least 30 days', () => {
    const ttl = entry.indexes.find(i => i.expireAfterSeconds !== undefined);
    expect(ttl).toBeDefined();
    /* 30 days is the floor the review asked for; today's counter must
       never be at risk, and 30 days is far more than the one day a row
       is read for. */
    expect(ttl.expireAfterSeconds).toBeGreaterThanOrEqual(30 * 24 * 60 * 60);
  });

  test('the TTL is on the date field the row actually carries (createdAt)', () => {
    /* A TTL on a string field is decorative: MongoDB only expires BSON
       dates. utils/email.js writes createdAt as an ISO string, and the
       shared _model() factory casts it to a Date because every schema is
       built with timestamps:true. */
    const ttl = entry.indexes.find(i => i.expireAfterSeconds !== undefined);
    expect(Object.keys(ttl.key)).toEqual(['createdAt']);

    const emailSrc = SRC('utils/email.js');
    expect(emailSrc).toMatch(/\$setOnInsert/);
    expect(emailSrc).toMatch(/createdAt:\s*new Date\(\)\.toISOString\(\)/);
    expect(SRC('utils/model.js')).toContain('timestamps: true');
  });

  test('the TTL index name is declared exactly once in the file', () => {
    const all = INDEXES.flatMap(e => e.indexes.map(i => i.name));
    expect(all.filter(n => n === 'emailquota_ttl')).toHaveLength(1);
  });
});

/* ══════════════════════════════════════════════════════════════
   F9 — lesson-email.js is a SEPARATE sender that bypasses all of it
   ══════════════════════════════════════════════════════════════ */
describe('lesson-email.js documents (and is pinned as) a bypass (F9)', () => {
  const RAW = fs.readFileSync(path.join(__dirname, '..', 'utils', 'lesson-email.js'), 'utf8');
  const CODE = codeOnly(RAW);

  test('it never requires the shared email utility, so nothing routes through the strict path', () => {
    expect(CODE).not.toMatch(/require\(['"]\.\.\/utils\/email['"]\)/);
    expect(CODE).not.toMatch(/require\(['"]\.\/email['"]\)/);
  });

  test('the header comment no longer claims it routes through the shared sender', () => {
    expect(RAW).not.toMatch(/Uses the shared email utility/);
  });

  test('the header comment now states the truth about what it bypasses', () => {
    expect(RAW).toMatch(/THIS IS A SEPARATE SENDER/);
    expect(RAW).toMatch(/does NOT route through/);
    expect(RAW).toMatch(/daily cap/);
  });

  test('it is still a hard-coded Gmail transporter with its own credentials', () => {
    expect(CODE).toMatch(/host:\s*'smtp\.gmail\.com'/);
  });

  test('neither exported sender receives a schoolId, so neither can consult the demo sandbox', () => {
    const lesson = require('../utils/lesson-email');
    ['sendLessonReminder', 'sendHodEscalation'].forEach(name => {
      expect(typeof lesson[name]).toBe('function');
      expect(lesson[name].toString()).not.toMatch(/schoolId/);
    });
  });
});

/* ══════════════════════════════════════════════════════════════
   F5(c) — no cron still invents its own demo rule
   ══════════════════════════════════════════════════════════════ */
describe('the crons do not invent their own demo rule (F5c)', () => {
  const CODE = {
    'weekly-snapshot-cron.js': SRC('utils/weekly-snapshot-cron.js'),
    'plan-cron.js':             SRC('utils/plan-cron.js'),
    'billing-cron.js':          SRC('utils/billing-cron.js'),
  };

  test.each(Object.keys(CODE))('%s hardcodes no demo slug literal', (name) => {
    expect(CODE[name]).not.toMatch(/'demo'/);
  });

  test.each(['weekly-snapshot-cron.js', 'plan-cron.js'])('%s carries no demo rule of its own at all', (name) => {
    /* Neither file even requires utils/demo any more: the demo decision
       for both lives at the send boundary, not in the query. */
    expect(CODE[name]).not.toMatch(/isDemo/);
    expect(CODE[name]).not.toMatch(/require\(['"]\.\/demo['"]\)/);
  });

  test('billing-cron asks the shared predicate per school (a doc check, not a query filter)', () => {
    expect(CODE['billing-cron.js']).toMatch(/demo\.isDemoSchoolDoc\(school\)/);
  });
});
