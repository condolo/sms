/* ============================================================
   The shared demo TEMPLATE is not a tenant — and a demo clone is a real
   one. Two services, one canonical rule (utils/demo.js).

   THE FIVE DEFECTS THIS PINS
   --------------------------
   The shared demo template (sch_demo, slug 'demo') is written with
   isDemo: FALSE and identified by its slug. Demo CLONES are real tenants
   with isDemo: true. Anything that decides "is this a demo?" from the flag
   alone gets the template wrong — it is the one school the flag lies
   about — and anything that clones the template into a new demo tenant
   must not carry its operational rows along.

     D1  referralService.recordConversion refused demos with a bare
         \`school.isDemo\` flag check, so a conversion could be recorded
         AGAINST THE SHARED TEMPLATE — crediting a referral partner for
         "converting" the permanent demo school. Both the flag and the slug
         must refuse, with the SAME return shape
         { ok: true, recorded: false, reason: 'demo_school' } callers depend on.

     D2  The platform console mislabels the template: getPartner reported
         isDemo: !!s.isDemo (false for the template) and getHub reported
         status 'signed_up'. A partner looking at their dashboard saw the
         permanent demo school as a paying signup.

     D3  Pinned for THIS file: referralService.js contains no hand-rolled
         demo filter (the picker filter lives in routes/platform.js, owned
         by another change) and it must keep delegating the rule to
         utils/demo.js rather than growing a second copy of it.

     D4  CLONE_DENY was missing 'email_failures', so provisionDemo cloned
         the template's SMTP failure rows into every new demo tenant — rows
         that still carry the template's schoolId, so the fresh tenant
         either shows another school's failures or a red "Custom SMTP
         failed — sends blocked" banner it cannot clear.

     D5  The lifecycle guards. extendDemo / expireDemo / purgeDemo /
         sweep must refuse the shared template BY SLUG. The bare flag check
         (\`!school.isDemo\`) short-circuits on the flag the template does
         not carry, so the slug test must come FIRST, not after it.

   The referral half needs no MongoDB — '../utils/tenant-model' is a fake
   whose collections each test controls, the same shape
   referral-program.test.js already uses. The demo half runs the REAL
   service against a real mongod (mongodb-memory-server, cached binary)
   so CLONE_DENY and the lifecycle guards are proved at the write, not at
   a mock. audit + email are mocked everywhere: they are side effects,
   never the subject.
   ============================================================ */
'use strict';

process.env.DEMO_TEMPLATE_SCHOOL_ID = process.env.DEMO_TEMPLATE_SCHOOL_ID || 'sch_demo';

const crypto = require('crypto');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const fs = require('fs');
const path = require('path');

/* ── The referral half's collections. Enough of the Mongoose surface
     (find/findOne/count/create/updateOne/insertMany + select/sort/limit/
     lean) to exercise the real service code. ─────────────────────── */
jest.mock('../utils/tenant-model', () => {
  function matches(doc, filter = {}) {
    return Object.entries(filter).every(([key, expected]) => {
      const actual = doc[key];
      if (key === '$or') return expected.some((sub) => matches(doc, sub));
      if (key === '$nor') return !expected.some((sub) => matches(doc, sub));
      if (expected === null) return actual == null;
      if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
        if ('$in' in expected) return expected.$in.includes(actual);
        if ('$nin' in expected) return !expected.$nin.includes(actual);
        if ('$ne' in expected) return actual !== expected.$ne;
        if ('$gt' in expected) return actual != null && new Date(actual) > new Date(expected.$gt);
      }
      return actual === expected;
    });
  }

  function chain(value) {
    const api = {
      select: () => api,
      sort:   () => api,
      limit:  () => api,
      lean:   async () => value,
    };
    return api;
  }

  function makeCollection() {
    const docs = [];
    return {
      _docs: docs,
      find(filter = {})        { return chain(docs.filter((d) => matches(d, filter))); },
      findOne(filter = {})     { return chain(docs.find((d) => matches(d, filter)) || null); },
      countDocuments(filter = {}) { return Promise.resolve(docs.filter((d) => matches(d, filter)).length); },
      create(doc)              { const copy = { ...doc }; docs.push(copy); return Promise.resolve(copy); },
      updateOne(filter, update) {
        const doc = docs.find((d) => matches(d, filter));
        if (doc) {
          if (update.$set) Object.assign(doc, update.$set);
          if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + v;
        }
        return Promise.resolve({ modifiedCount: doc ? 1 : 0 });
      },
      insertMany(items)        { docs.push(...items.map((d) => ({ ...d }))); return Promise.resolve(items); },
    };
  }

  const collections = {};
  return {
    platformModel: (name) => collections[name] || (collections[name] = makeCollection()),
    __collections: collections,
  };
});

/* Every outbound mail is a side effect of provision/conversion, never its
   subject — a jest.fn() lets each test assert "no mail went out" without
   a transporter, and keeps a demo build from touching the network. */
jest.mock('../utils/email', () => {
  const fn = () => jest.fn().mockResolvedValue(true);
  return {
    sendDemoOtp: fn(), sendDemoCredentials: fn(), sendDemoRejected: fn(),
    sendDemoExtended: fn(), sendDemoExpired: fn(), sendDemoLifecycle: fn(),
    sendReferralPartnerWelcome: fn(), sendReferralConversion: fn(), sendReferralPayout: fn(),
    sendReferralPayoutRequested: fn(), sendReferralPayoutRequestAlert: fn(),
    sendReferralPayoutDetailsUpdated: fn(), sendReferralPayoutDetailsAlert: fn(),
    sendReferralPayoutRejected: fn(),
  };
});

jest.mock('../services/audit', () => ({ log: jest.fn() }));

const { platformModel } = require('../utils/tenant-model');
const { _model } = require('../utils/model');
const demoService = require('../services/demoService');
const demo = require('../utils/demo');
const referral = require('../services/referralService');

let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'demo_clone_referral_defects' });
}, 120000);

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
  if (mongo) await mongo.stop();
});

/* The 30s demo cache outlives a test's writes; drop it so every guard is
   decided against the document, not a cached verdict. */
beforeEach(() => demo.invalidateDemoCache());

/* ── shared fixtures ────────────────────────────────────────────── */

const TEMPLATE_ID = 'sch_demo';
const CLONE_ID = 'sch_demo_clone01';
const CLONE_SLUG = 'demo-kite-academy-1a2b';
const PAST = new Date(Date.now() - 400 * 86400000).toISOString();
const HUB_TOKEN = 'demo-defect-hub-token-1234567890';
const HUB_HASH = crypto.createHash('sha256').update(HUB_TOKEN).digest('hex');

const db = () => mongoose.connection.db;

/* The referral half: seed fake collections, no mongod involved. */
function seed(name, docs) {
  const col = platformModel(name);
  col._docs.length = 0;
  docs.forEach((d) => col._docs.push({ ...d }));
  return col;
}

function clearFakes() {
  const cols = require('../utils/tenant-model').__collections;
  for (const key of Object.keys(cols)) cols[key]._docs.length = 0;
}

const TEMPLATE_SCHOOL = {
  id: TEMPLATE_ID, name: 'Msingi Demo School', slug: 'demo',
  isActive: true, status: 'active', plan: 'family', adminEmail: 'admin@demo.msingi.io',
};
const CLONE_SCHOOL = {
  id: CLONE_ID, name: 'Kite Academy (Demo)', slug: CLONE_SLUG,
  isActive: true, status: 'active', plan: 'family',
  isDemo: true, demoRequestId: 'dr_clone', adminEmail: 'admin@kite.example',
  expiresAt: PAST,
};
const NORMAL_SCHOOL = {
  id: 'sch_1', name: 'Riverside Academy', slug: 'riverside',
  isActive: true, status: 'active', plan: 'family',
};
const PARTNER = {
  id: 'ref_1', code: 'MSINGI-ABC234', name: 'Jane Wanjiru', email: 'jane@example.com',
  status: 'active', hubTokenHash: HUB_HASH,
};

/* The demo half: a real template + a real expired clone, every time. */
async function resetSchools() {
  const d = db();
  await d.collection('schools').deleteMany({});
  await d.collection('users').deleteMany({});
  await d.collection('students').deleteMany({});
  await d.collection('demo_requests').deleteMany({});
  await d.collection('tickets').deleteMany({});
  await d.collection('organizations').deleteMany({});
  await d.collection('schools').insertMany([{ ...TEMPLATE_SCHOOL }, { ...CLONE_SCHOOL }]);
  await d.collection('users').insertMany([
    { id: 'u_template', schoolId: TEMPLATE_ID, role: 'admin' },
    { id: 'u_clone', schoolId: CLONE_ID, role: 'admin' },
  ]);
  await d.collection('students').insertMany([
    { id: 'std_template', schoolId: TEMPLATE_ID },
    { id: 'std_clone', schoolId: CLONE_ID },
  ]);
  await d.collection('demo_requests').insertOne({
    id: 'dr_clone', tenantId: CLONE_ID, email: 'admin@kite.example',
    name: 'Kite', schoolName: 'Kite Academy',
  });
}

const readTemplate = () => db().collection('schools').findOne({ id: TEMPLATE_ID });
const readClone = () => db().collection('schools').findOne({ id: CLONE_ID });
const countDocs = (col, schoolId) => db().collection(col).countDocuments({ schoolId });

/* The two states a deployment can find the template in: the canonical one
   (no isDemo — the slug is the only marker) and the one the earlier
   seed-demo.js left behind (isDemo:true already sitting on sch_demo, with
   an expiry written by a bad extend). The rule must refuse BOTH. */
const TEMPLATE_STATES = [
  {
    label: 'the canonical template (isDemo absent, no expiry)',
    apply: async () => db().collection('schools').updateOne(
      { id: TEMPLATE_ID },
      { $unset: { isDemo: '', expiresAt: '', demoExpiresAt: '', demoExpired: '', demoExtensionCount: '' } }
    ),
  },
  {
    label: 'the flagged template (isDemo:true + a past expiry, the old seed\u2019s state)',
    apply: async () => db().collection('schools').updateOne(
      { id: TEMPLATE_ID },
      { $set: { isDemo: true, expiresAt: PAST }, $unset: { demoExpired: '', demoExpiredAt: '' } }
    ),
  },
];

/* ============================================================
   D1 — recordConversion must refuse the shared template
   ============================================================ */

describe('D1 — recordConversion refuses the shared demo template', () => {
  beforeEach(() => {
    clearFakes();
    jest.clearAllMocks();
    seed('platform_settings', [{ id: 'global', referralProgram: { enabled: true, bountyAmount: 5000 } }]);
    seed('referral_partners', [{ ...PARTNER }]);
    seed('referral_conversions', []);
    seed('billing_snapshots', [{ schoolId: 'sch_demo', status: 'paid' }]);
  });

  /* THE RED CASE: the template carries referralPartnerId (an operator
     attached a code) and isDemo:false. A flag-only check lets the
     conversion through, and the partner is credited for the permanent
     demo school "paying". */
  test('a conversion against the shared template is refused with reason demo_school', async () => {
    seed('schools', [{
      ...TEMPLATE_SCHOOL,
      isDemo: false,
      referralPartnerId: 'ref_1',
      referralCode: 'MSINGI-ABC234',
    }]);

    const res = await referral.recordConversion({
      schoolId: TEMPLATE_ID, trigger: 'subscription_payment', amountPaid: 120000, reference: 'QK-1',
    });

    /* Callers depend on this exact shape — the refusal must not grow keys. */
    expect(res).toEqual({ ok: true, recorded: false, reason: 'demo_school' });
    expect(platformModel('referral_conversions')._docs).toHaveLength(0);
    expect(platformModel('referral_partners')._docs[0].conversionCount).toBeUndefined();
    expect(require('../utils/email').sendReferralConversion).not.toHaveBeenCalled();
  });

  test('a conversion against a demo CLONE (isDemo:true) is refused the same way', async () => {
    seed('schools', [{
      ...CLONE_SCHOOL,
      referralPartnerId: 'ref_1',
      referralCode: 'MSINGI-ABC234',
    }]);

    const res = await referral.recordConversion({ schoolId: CLONE_ID, trigger: 'subscription_payment' });

    expect(res).toEqual({ ok: true, recorded: false, reason: 'demo_school' });
    expect(platformModel('referral_conversions')._docs).toHaveLength(0);
  });

  test('an ordinary referred school still records its conversion — the guard is not a blanket block', async () => {
    seed('schools', [{
      ...NORMAL_SCHOOL,
      referralPartnerId: 'ref_1',
      referralCode: 'MSINGI-ABC234',
    }]);

    const res = await referral.recordConversion({ schoolId: 'sch_1', trigger: 'subscription_payment', amountPaid: 120000 });

    expect(res).toMatchObject({ ok: true, recorded: true });
    expect(platformModel('referral_conversions')._docs).toHaveLength(1);
    expect(platformModel('referral_conversions')._docs[0].schoolId).toBe('sch_1');
  });
});

/* ============================================================
   D6 — the OTHER two referral entry points must not consume a
        partner's entitlement (cycle-3 review)

   recordConversion was guarded, but firstInvoiceDiscount and
   attachToSchool were not:

     firstInvoiceDiscount  a demo clone carries referralPartnerId from
                           its demo request (demoService's provisionDemo
                           writes it), and createBillingSnapshot runs for
                           demo tenants too. So the demo's FIRST snapshot
                           took the referee's first-invoice discount — and
                           when the tenant later converted (a demo
                           converts by clearing its flag), priorSnapshotCount
                           was already 1, so its REAL first paid invoice
                           was no longer eligible. The entitlement was
                           consumed by a tenant that had paid nothing.

     attachToSchool        the referral picker filters the shared template
                           out of the UI, but a UI filter is not a guard
                           on a state-changing endpoint: the template could
                           be attributed directly, polluting the partner's
                           signup count for a school that can never
                           convert.
   ============================================================ */

describe('D6 — the other two referral entry points are guarded too', () => {
  beforeEach(() => {
    clearFakes();
    jest.clearAllMocks();
    seed('platform_settings', [{
      id: 'global',
      referralProgram: { enabled: true, bountyAmount: 5000, refereeIncentive: { type: 'percent', value: 10 } },
    }]);
    seed('referral_partners', [{ ...PARTNER }]);
    seed('referral_conversions', []);
  });

  test('a demo CLONE gets NO first-invoice discount — its snapshot is not a paid invoice', async () => {
    const discount = await referral.firstInvoiceDiscount({
      school: { ...CLONE_SCHOOL, referralPartnerId: 'ref_1', referralCode: PARTNER.code },
      grossAmount: 100000,
      priorSnapshotCount: 0,
    });

    expect(discount).toBeNull();
  });

  test('the shared TEMPLATE gets NO first-invoice discount either (slug, not flag)', async () => {
    const discount = await referral.firstInvoiceDiscount({
      school: { ...TEMPLATE_SCHOOL, isDemo: false, referralPartnerId: 'ref_1', referralCode: PARTNER.code },
      grossAmount: 100000,
      priorSnapshotCount: 0,
    });

    expect(discount).toBeNull();
  });

  test('an ordinary referred school STILL gets its first-invoice discount — the guard is not a blanket block', async () => {
    const discount = await referral.firstInvoiceDiscount({
      school: { ...NORMAL_SCHOOL, referralPartnerId: 'ref_1', referralCode: PARTNER.code },
      grossAmount: 100000,
      priorSnapshotCount: 0,
    });

    expect(discount).toMatchObject({ type: 'percent', value: 10, amount: 10000, partnerId: 'ref_1' });
  });

  test('the shared TEMPLATE cannot be attributed to a partner at all', async () => {
    seed('schools', [{ ...TEMPLATE_SCHOOL, isDemo: false }]);

    const res = await referral.attachToSchool({ schoolId: TEMPLATE_ID, code: PARTNER.code });

    expect(res.ok).toBe(false);
    expect(res.code).toBe('DEMO_TEMPLATE');
    /* And nothing was written. */
    const school = platformModel('schools')._docs.find(s => s.id === TEMPLATE_ID);
    expect(school.referralPartnerId).toBeUndefined();
  });

  test('a demo CLONE can still be attributed — it converts by clearing its flag', async () => {
    seed('schools', [{ ...CLONE_SCHOOL }]);

    const res = await referral.attachToSchool({ schoolId: CLONE_ID, code: PARTNER.code });

    expect(res.ok).toBe(true);
    const school = platformModel('schools')._docs.find(s => s.id === CLONE_ID);
    expect(school.referralPartnerId).toBe('ref_1');
  });
});

/* ============================================================
   D2 — the console must label the template a demo
   ============================================================ */

describe('D2 — the platform console labels the shared template as a demo', () => {
  beforeEach(() => {
    clearFakes();
    jest.clearAllMocks();
    seed('platform_settings', [{ id: 'global', referralProgram: { enabled: true, bountyAmount: 5000 } }]);
    seed('referral_partners', [{ ...PARTNER }]);
    seed('referral_conversions', []);
    seed('referral_payout_requests', []);
    seed('schools', [
      { ...TEMPLATE_SCHOOL, referralPartnerId: 'ref_1', referralAttributedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z' },
      { ...CLONE_SCHOOL, referralPartnerId: 'ref_1', referralAttributedAt: '2026-02-01T00:00:00.000Z', createdAt: '2026-02-01T00:00:00.000Z' },
      { ...NORMAL_SCHOOL, referralPartnerId: 'ref_1', referralAttributedAt: '2026-03-01T00:00:00.000Z', createdAt: '2026-03-01T00:00:00.000Z' },
    ]);
  });

  test('getPartner reports the shared template as isDemo:true', async () => {
    const res = await referral.getPartner('ref_1');
    expect(res.ok).toBe(true);

    const template = res.referrals.find((r) => r.schoolId === TEMPLATE_ID);
    expect(template).toBeTruthy();
    expect(template.isDemo).toBe(true);

    /* The rest of the labels must not move: the clone stays a demo and the
       ordinary school stays NOT one. */
    expect(res.referrals.find((r) => r.schoolId === CLONE_ID).isDemo).toBe(true);
    expect(res.referrals.find((r) => r.schoolId === 'sch_1').isDemo).toBe(false);
  });

  test('getHub reports the shared template with status "demo", not "signed_up"', async () => {
    const hub = await referral.getHub(HUB_TOKEN);
    expect(hub.ok).toBe(true);

    const template = hub.data.referrals.find((r) => r.schoolName === TEMPLATE_SCHOOL.name);
    expect(template).toBeTruthy();
    expect(template.status).toBe('demo');

    /* The ordinary school is still a plain signup. */
    expect(hub.data.referrals.find((r) => r.schoolName === NORMAL_SCHOOL.name).status).toBe('signed_up');
  });
});

/* ============================================================
   D3 — referralService carries no second copy of the demo rule
   ============================================================ */

describe('D3 — referralService delegates the demo rule, no hand-rolled filter', () => {
  /* CODE lines only: a commented-out require still reads as `require('..')`
     to a whole-file scan, so the delegation check must ignore comments or it
     proves nothing. */
  const src = () => fs.readFileSync(path.join(__dirname, '..', 'services', 'referralService.js'), 'utf8')
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .join('\n');

  test('the service requires utils/demo — the single source of truth', () => {
    expect(src()).toMatch(/require\('\.\.\/utils\/demo'\)/);
  });

  test('no hand-rolled { isDemo: { $ne: … }, slug: { $nin: … } } filter lives in this file', () => {
    const body = src();
    expect(body).not.toMatch(/isDemo:\s*\{\s*\$ne/);
    expect(body).not.toMatch(/slug:\s*\{\s*\$nin/);
    /* …and no copy of the document rule either: the only way this file may
       ask "is this school a demo?" is through the canonical helpers. */
    expect(body).not.toMatch(/school\.isDemo\s*\?/);
    expect(body).not.toMatch(/!s\.isDemo\s*\?/);
  });
});

/* ============================================================
   D4 — a provisioned clone inherits no email_failures
   ============================================================ */

describe('D4 — provisionDemo clones no email_failures / email_quota into the tenant', () => {
  const PROV_REQUEST = 'dr_prov_test';

  beforeEach(async () => {
    const d = db();
    for (const col of ['schools', 'organizations', 'demo_requests', 'users', 'students',
                       'email_failures', 'email_quota', 'tickets']) {
      await d.collection(col).deleteMany({});
    }
    await d.collection('schools').insertOne({
      id: TEMPLATE_ID, name: 'Msingi Demo School', slug: 'demo',
      isActive: true, status: 'active', type: 'private', country: 'Kenya',
      currency: 'KES', currencySymbol: 'KSh', timezone: 'Africa/Nairobi',
      plan: 'family', sections: ['primary'], primaryColor: '#4f46e5',
    });
    await d.collection('demo_requests').insertOne({
      id: PROV_REQUEST, name: 'Kite Founder', schoolName: 'Kite Academy',
      role: 'admin', email: 'kite@example.com', status: 'verified',
    });
    /* Six role logins, the shape demoService rewrites after cloning. */
    await d.collection('users').insertMany([
      'admin', 'deputy_principal', 'teacher', 'finance', 'parent', 'student',
    ].map((role) => ({ id: 'u_' + role, schoolId: TEMPLATE_ID, role })));
    await d.collection('students').insertOne({ id: 'std_template', schoolId: TEMPLATE_ID, admissionNumber: 'S-001' });
    /* The template's SMTP failure history and today's quota row. */
    await d.collection('email_failures').insertOne({
      id: 'ef_template', schoolId: TEMPLATE_ID, to: 'parent@example.com',
      subject: 'Custom SMTP failed', via: 'custom', error: 'Invalid login',
      createdAt: new Date().toISOString(),
    });
    await d.collection('email_quota').insertOne({
      id: 'q_template', schoolId: TEMPLATE_ID,
      day: new Date().toISOString().slice(0, 10), count: 5,
    });
  });

  test('finance comes along switched on, and a tick still names the copied entry', async () => {
    const d = db(), cols = ['payments', 'finance_ticks', 'finance_statement_lines'];
    await d.collection('schools').updateOne({ id: TEMPLATE_ID }, { $set: { fullFinance: { enabled: true, changedBy: 'u_admin' } } });
    await d.collection('payments').insertOne({ id: 'pay_1', schoolId: TEMPLATE_ID, amount: 5 });
    await d.collection('finance_ticks').insertMany([{ id: 't1', schoolId: TEMPLATE_ID, key: 'fee:pay_1' }, { id: 't2', schoolId: TEMPLATE_ID, key: 'payroll:2026-10-01:2026-09:' }]);
    await d.collection('finance_statement_lines').insertOne({ id: 'l1', schoolId: TEMPLATE_ID, text: 'fee:unknown', done: [{ key: 'fee:pay_1' }] });
    try {
      expect((await demoService.provisionDemo(PROV_REQUEST)).ok).toBe(true);
      const { tenantId } = await d.collection('demo_requests').findOne({ id: PROV_REQUEST });
      expect((await d.collection('schools').findOne({ id: tenantId })).fullFinance).toEqual({ enabled: true });
      const pay = await d.collection('payments').findOne({ schoolId: tenantId });
      expect(pay.id).not.toBe('pay_1');
      expect((await d.collection('finance_ticks').find({ schoolId: tenantId }).toArray()).map(t => t.key).sort()).toEqual([`fee:${pay.id}`, 'payroll:2026-10-01:2026-09:']);
      expect(await d.collection('finance_statement_lines').findOne({ schoolId: tenantId })).toMatchObject({ text: 'fee:unknown', done: [{ key: `fee:${pay.id}` }] });
    } finally { for (const c of cols) await d.collection(c).deleteMany({}); }
  });

  test('the new demo tenant has no email_failures and no email_quota rows of its own', async () => {
    const res = await demoService.provisionDemo(PROV_REQUEST);
    expect(res.ok).toBe(true);

    const req = await db().collection('demo_requests').findOne({ id: PROV_REQUEST });
    const tenantId = req.tenantId;
    expect(tenantId).toBeTruthy();
    expect(tenantId).not.toBe(TEMPLATE_ID);

    /* D4: the deny-list collections are not cloned. */
    expect(await countDocs('email_failures', tenantId)).toBe(0);
    expect(await countDocs('email_quota', tenantId)).toBe(0);
    /* …and the template's own rows are neither copied nor re-homed: the
       only failure row anywhere still belongs to sch_demo. */
    expect(await countDocs('email_failures', TEMPLATE_ID)).toBe(1);
    expect(await db().collection('email_failures').countDocuments({})).toBe(1);
    expect(await countDocs('email_quota', TEMPLATE_ID)).toBe(1);

    /* The clone itself is REAL — ordinary tenant collections are still
       cloned, so the guard is not a blanket block on provisioning. */
    expect(await countDocs('students', tenantId)).toBeGreaterThanOrEqual(1);
    expect(await countDocs('users', tenantId)).toBeGreaterThanOrEqual(1);
    const tenant = await db().collection('schools').findOne({ id: tenantId });
    expect(tenant.isDemo).toBe(true);
    expect(tenant.slug).not.toBe('demo');
    expect(tenant.demoRequestId).toBe(PROV_REQUEST);
  }, 120000);
});

/* ============================================================
   D5 — the four lifecycle entry points refuse the template by slug
   ============================================================ */

describe('D5 — the demo lifecycle refuses the shared template, BY SLUG', () => {
  beforeEach(async () => {
    await resetSchools();
  });

  for (const state of TEMPLATE_STATES) {
    describe(state.label, () => {
      beforeEach(async () => { await state.apply(); });

      test('extendDemo refuses it and writes NOTHING', async () => {
        const before = await readTemplate();

        const res = await demoService.extendDemo(TEMPLATE_ID, 7, { email: 'operator@example.com' });

        expect(res.ok).toBe(false);
        expect(res.code).toBe('TEMPLATE_PERMANENT');
        expect(await readTemplate()).toEqual(before);
      });

      test('expireDemo refuses it — no demoExpired is written', async () => {
        const changed = await demoService.expireDemo(TEMPLATE_ID);

        expect(changed).toBe(false);
        const after = await readTemplate();
        expect(after.demoExpired).toBeFalsy();
        expect(after.demoExpiredAt).toBeFalsy();
        /* …and it is not "expired" for the middleware that 403s demos. */
        expect(demo.isExpired(after)).toBe(false);
      });

      test('purgeDemo refuses it and deletes NONE of its data', async () => {
        const purged = await demoService.purgeDemo(TEMPLATE_ID);

        expect(purged).toBe(false);
        expect(await readTemplate()).toBeTruthy();
        expect(await countDocs('users', TEMPLATE_ID)).toBe(1);
        expect(await countDocs('students', TEMPLATE_ID)).toBe(1);
      });

      test('sweep expires the demo CLONE but never touches the template', async () => {
        /* The clone is long expired and has a request record for notices. */
        await db().collection('schools').updateOne(
          { id: CLONE_ID },
          { $set: { expiresAt: PAST, demoExpired: false, demoExpiredAt: null } }
        );

        /* Pin the QUERY itself, not only the guards downstream of it: the
           pre-fix find({isDemo:true}) would hand the flagged permanent
           school straight to the expiry path, and a sweep whose guards
           happen to hold today must not lose its filter quietly. */
        const findSpy = jest.spyOn(_model('schools'), 'find');
        let stats;
        try {
          stats = await demoService.sweep();
          /* Asserted BEFORE mockRestore: restoring also clears the call
             history, so an assertion after the finally would see zero calls
             whatever the query was. */
          expect(findSpy).toHaveBeenCalledWith(demo.demoLifecycleFilter());
        } finally {
          findSpy.mockRestore();
        }

        /* The sweep still does its job on the real tenant… */
        expect(stats.expired).toBeGreaterThanOrEqual(1);
        expect((await readClone()).demoExpired).toBe(true);

        /* …and the template survives it in one piece. */
        const after = await readTemplate();
        expect(after).toBeTruthy();
        expect(after.demoExpired).toBeFalsy();
        expect(await countDocs('users', TEMPLATE_ID)).toBe(1);
        expect(await countDocs('students', TEMPLATE_ID)).toBe(1);
      });
    });
  }

  /* The guards must not be a blanket block: the lifecycle still runs for a
     real demo tenant. */
  describe('a real demo clone still goes through the whole lifecycle', () => {
    test('extend, expire and purge all work on the clone', async () => {
      const ext = await demoService.extendDemo(CLONE_ID, 5, { email: 'operator@example.com' });
      expect(ext.ok).toBe(true);
      expect((await readClone()).demoExtensionCount).toBe(1);
      expect(new Date((await readClone()).expiresAt).getTime()).toBeGreaterThan(Date.now());

      await db().collection('schools').updateOne(
        { id: CLONE_ID },
        { $set: { expiresAt: PAST, demoExpired: false } }
      );
      expect(await demoService.expireDemo(CLONE_ID)).toBe(true);
      expect((await readClone()).demoExpired).toBe(true);

      expect(await demoService.purgeDemo(CLONE_ID)).toBe(true);
      expect(await readClone()).toBeNull();
      expect(await countDocs('users', CLONE_ID)).toBe(0);
      expect(await countDocs('students', CLONE_ID)).toBe(0);
      /* The template's own rows are untouched by purging the clone. */
      expect(await countDocs('users', TEMPLATE_ID)).toBe(1);
      expect(await countDocs('students', TEMPLATE_ID)).toBe(1);
    });
  });
});
