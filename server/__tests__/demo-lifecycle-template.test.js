/* ============================================================
   server/services/demoService.js — the shared demo template can never
   be extended, expired or purged (F1, against a REAL mongod)

   THE DEFECT THIS PINS
   --------------------
   The change wrote `isDemo: true` onto the permanent shared template
   (`sch_demo`, slug `demo`). That one flag made it eligible for the
   whole demo lifecycle:

     • extendDemo wrote expiresAt / demoExpiresAt onto a school that has
       none — after which middleware/tenant.js's _rejectExpiredDemo
       answered 403 DEMO_EXPIRED to EVERY demo-school request, because
       the template is what they are cloned from and share a slug with;
     • sweep() selected it with plain `find({isDemo:true})`;
     • purgeDemo then ran deleteMany({schoolId}) across every collection
       and deleted the schools document — irreversibly destroying the
       demo school, which nothing re-seeds (seed-demo.js is skipped in
       production).

   platform.js guards DELETE /schools/:id against the demo slug, but
   nothing guarded the sweep path.

   This test runs the real service against a real mongod so the guards
   are proved at the write, not at a mock. mongodb-memory-server uses the
   cached binary, so it works offline.
   ============================================================ */
'use strict';

process.env.DEMO_TEMPLATE_SCHOOL_ID = process.env.DEMO_TEMPLATE_SCHOOL_ID || 'sch_demo';

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { _model } = require('../utils/model');
const demoService = require('../services/demoService');
const demo = require('../utils/demo');

let mongo;

const TEMPLATE = {
  id: 'sch_demo', slug: 'demo', name: 'Msingi Demo School', isActive: true, status: 'active',
  adminEmail: 'admin@demo.msingi.io', plan: 'family',
};
/* A real demo tenant, provisioned by demoService.provisionDemo's shape. */
const CLONE = {
  id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', name: 'Acme (Demo)', isActive: true, status: 'active',
  isDemo: true, demoRequestId: 'dr_x', adminEmail: 'admin@acme.example', plan: 'family',
  expiresAt: new Date(Date.now() - 400 * 86400000).toISOString(),   // long expired
};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'demo_template_lifecycle' });
  await mongoose.connection.collection('schools').insertMany([{ ...TEMPLATE }, { ...CLONE }]);
  await mongoose.connection.collection('users').insertMany([
    { id: 'u_a', schoolId: 'sch_demo',     role: 'admin', email: null },
    { id: 'u_b', schoolId: 'sch_demo_21f6e3', role: 'admin', email: null },
  ]);
  await mongoose.connection.collection('students').insertMany([
    { id: 'std_a', schoolId: 'sch_demo' },
    { id: 'std_b', schoolId: 'sch_demo_21f6e3' },
  ]);
}, 120000);

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
  if (mongo) await mongo.stop();
});

beforeEach(() => demo.invalidateDemoCache());

/* Re-read the template straight from the collection — no lean() cache, no
   projection, nothing between the write and the assertion. */
async function readTemplate() {
  return mongoose.connection.collection('schools').findOne({ id: 'sch_demo' });
}
async function readClone() {
  return mongoose.connection.collection('schools').findOne({ id: 'sch_demo_21f6e3' });
}
async function countDocs(col, schoolId) {
  return mongoose.connection.collection(col).countDocuments({ schoolId });
}

describe('extendDemo on the shared template (F1)', () => {
  test('extendDemo refuses the shared template and writes NOTHING', async () => {
    const before = await readTemplate();

    const res = await demoService.extendDemo('sch_demo', 7, { email: 'operator@example.com' });

    expect(res.ok).toBe(false);
    expect(res.code).toBe('TEMPLATE_PERMANENT');
    const after = await readTemplate();
    expect(after.expiresAt).toBeUndefined();
    expect(after.demoExpiresAt).toBeUndefined();
    expect(after.demoExtensionCount).toBeUndefined();
    expect(after).toEqual(before);
  });

  test('extendDemo still works for a real demo tenant (the guard is not a blanket block)', async () => {
    const res = await demoService.extendDemo('sch_demo_21f6e3', 5, { email: 'operator@example.com' });
    expect(res.ok).toBe(true);
    const clone = await readClone();
    expect(new Date(clone.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(clone.demoExtensionCount).toBe(1);
  });
});

describe('expireDemo / purgeDemo on the shared template (F1)', () => {
  test('expireDemo refuses the shared template even when it carries isDemo and an expiry', async () => {
    /* Simulate the state the flagged seed left behind: the flag on the
       template AND an expiresAt written by a bad extend. */
    await mongoose.connection.collection('schools').updateOne(
      { id: 'sch_demo' },
      { $set: { isDemo: true, expiresAt: new Date(Date.now() - 86400000).toISOString() } }
    );

    const changed = await demoService.expireDemo('sch_demo');
    expect(changed).toBe(false);
    expect((await readTemplate()).demoExpired).toBeFalsy();

    /* And the template must not count as expired for the middleware that
       blocks expired demos — otherwise every demo school 403s. */
    expect(demo.isExpired(await readTemplate())).toBe(false);
  });

  test('purgeDemo refuses the shared template and deletes NONE of its data', async () => {
    await mongoose.connection.collection('schools').updateOne(
      { id: 'sch_demo' },
      { $set: { isDemo: true, expiresAt: new Date(Date.now() - 400 * 86400000).toISOString() } }
    );

    const purged = await demoService.purgeDemo('sch_demo');

    expect(purged).toBe(false);
    /* The school document survives … */
    expect(await readTemplate()).toBeTruthy();
    /* … and so does every tenant row it owns. */
    expect(await countDocs('users', 'sch_demo')).toBe(1);
    expect(await countDocs('students', 'sch_demo')).toBe(1);
  });
});

describe('sweep() cannot reach the shared template (F1)', () => {
  test('the sweep expires the demo CLONE but never the template', async () => {
    /* The earlier extendDemo test moved the clone's expiry 5 days into the
       future; put it back in the past so the sweep has something to do. */
    await mongoose.connection.collection('schools').updateOne(
      { id: 'sch_demo_21f6e3' },
      { $set: { expiresAt: new Date(Date.now() - 400 * 86400000).toISOString(), demoExpired: false, demoExpiredAt: null } }
    );
    await mongoose.connection.collection('schools').updateOne(
      { id: 'sch_demo' },
      { $set: { isDemo: true, expiresAt: new Date(Date.now() - 400 * 86400000).toISOString() } }
    );
    await mongoose.connection.collection('demo_requests').insertOne(
      { id: 'dr_x', tenantId: 'sch_demo_21f6e3', email: 'admin@acme.example', name: 'Acme', schoolName: 'Acme' }
    );

    const stats = await demoService.sweep();

    /* The CLONE's lifecycle ran — the sweep still does its job. */
    expect((await readClone()).demoExpired).toBe(true);
    expect(stats.expired).toBeGreaterThanOrEqual(1);

    /* The template is untouched: no expiry, no deletion. */
    const after = await readTemplate();
    expect(after).toBeTruthy();
    expect(after.demoExpired).toBeFalsy();
    expect(await countDocs('users', 'sch_demo')).toBe(1);
    expect(await countDocs('students', 'sch_demo')).toBe(1);
  });

  test('the sweep filter used now excludes the template but keeps the clone', async () => {
    await mongoose.connection.collection('schools').updateOne(
      { id: 'sch_demo' },
      { $set: { isDemo: true } }
    );

    /* The query sweep() uses now, applied against the real collection. */
    const viaFilter = await _model('schools').find(demo.demoLifecycleFilter()).lean();
    const ids = viaFilter.map(s => s.id);
    expect(ids).not.toContain('sch_demo');
    expect(ids).toContain('sch_demo_21f6e3');
  });

  test('the filter sweep() used BEFORE the fix would have selected the template — the guard is load-bearing', async () => {
    /* Proof the exclusion is doing real work: the old query does pick the
       flagged template up, so the $nor clause is what stops it. */
    await mongoose.connection.collection('schools').updateOne(
      { id: 'sch_demo' },
      { $set: { isDemo: true } }
    );
    const old = await _model('schools').find({ isDemo: true }).lean();
    expect(old.map(s => s.id)).toContain('sch_demo');

    const now = await _model('schools').find(demo.demoLifecycleFilter()).lean();
    expect(now.map(s => s.id)).not.toContain('sch_demo');
  });
});

describe('the backup set (F2)', () => {
  test('with the template unset the demo school stays in the nightly backup set', async () => {
    await mongoose.connection.collection('schools').updateOne({ id: 'sch_demo' }, { $unset: { isDemo: '' } });

    const { BACKUP_SCHOOL_FILTER } = require('../utils/backup-cron');
    const ids = (await _model('schools').find(BACKUP_SCHOOL_FILTER).lean()).map(s => s.id);
    expect(ids).toContain('sch_demo');
  });

  test('...and would drop out the moment isDemo:true is written back onto it (F2, the regression)', async () => {
    /* The concrete consequence the reviewer flagged: the shared template
       silently leaving the backup set and the audit report. */
    await mongoose.connection.collection('schools').updateOne({ id: 'sch_demo' }, { $set: { isDemo: true } });

    const { BACKUP_SCHOOL_FILTER } = require('../utils/backup-cron');
    const flagged = (await _model('schools').find(BACKUP_SCHOOL_FILTER).lean()).map(s => s.id);
    expect(flagged).not.toContain('sch_demo');

    await mongoose.connection.collection('schools').updateOne({ id: 'sch_demo' }, { $unset: { isDemo: '' } });
    const unset = (await _model('schools').find(BACKUP_SCHOOL_FILTER).lean()).map(s => s.id);
    expect(unset).toContain('sch_demo');
  });

  test('a demo CLONE is still excluded from the backup set', async () => {
    const { BACKUP_SCHOOL_FILTER } = require('../utils/backup-cron');
    const ids = (await _model('schools').find(BACKUP_SCHOOL_FILTER).lean()).map(s => s.id);
    expect(ids).not.toContain('sch_demo_21f6e3');
  });
});

describe('the clone pass keeps the clones suppressible (F1, last half)', () => {
  test('CLONE_DENY now lists email_quota, so no counter is cloned into a tenant (F8a)', async () => {
    /* A quota row for the template, with its count already carried over. */
    await mongoose.connection.collection('email_quota').insertOne({
      id: 'q1', schoolId: 'sch_demo', day: new Date().toISOString().slice(0, 10), count: 5,
    });

    /* provisionDemo's clone pass copies every collection whose docs carry
       the template's schoolId, except CLONE_DENY. */
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'services', 'demoService.js'), 'utf8');
    const cloneDeny = src.slice(src.indexOf('const CLONE_DENY'), src.indexOf('function _hashOtp'));
    expect(cloneDeny).toContain('email_quota');

    /* What the pass WOULD have copied, minus the deny list. */
    const cols = await mongoose.connection.db.listCollections().toArray();
    const copied = cols
      .map(c => c.name)
      .filter(n => !n.startsWith('system.'))
      .filter(n => !cloneDeny.includes(`'${n}'`));
    expect(copied).not.toContain('email_quota');
  });
});
