/* ============================================================
   server/utils/email.js — the platform sender's two daily caps
   against a REAL MongoDB

   The mocked tests prove the LOGIC. They cannot prove the MongoDB
   semantics the caps actually depend on:

     • does an upsert on a not-yet-created collection create the row?
     • does a conditional `findOneAndUpdate({count: {$lt: limit}}, {$inc:1})`
       really refuse to go past the cap?
     • do 20 concurrent reservations produce exactly 10 grants — or 20,
       because each of them read count=0 first?
     • does the UNIQUE (schoolId, day) index stop two concurrent upserts
       from creating two rows and each counting from zero?
     • does the reserved `__platform__` row actually aggregate every
       school's sends?

   Those are the questions that decide whether "10 notifications a day"
   and "250 platform-wide" are promises or suggestions, so they are
   answered here against a real mongod, using the real model factory and
   the real index declaration from server/utils/indexes.js.

   The platform sender is blocked by the provider in production when
   volume runs past its threshold, so the caps are the thing standing
   between one school and another provider-wide block.
   ============================================================ */
'use strict';

process.env.SMTP_USER      = 'platform@example.com';
process.env.SMTP_PASS      = 'platformpass';
process.env.PLATFORM_EMAIL = 'platform@example.com';

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

/* nodemailer is the ONLY mock: the model layer, the index declaration
   and the quota logic are all real. */
jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({
    sendMail: jest.fn(() => Promise.resolve({ messageId: 'test' })),
  })),
}));

const { _model } = require('../utils/model');
const { INDEXES } = require('../utils/indexes');
const {
  sendLoginOTP, sendMessageNotification, platformQuotaState, invalidateSmtpCache, _resetPlatformQuotaIndexCheck,
} = require('../utils/email');

let mongo;

const SCHOOL = 'sch_quota_mongo';
const OTHER  = 'sch_quota_mongo_2';
const LIMIT  = 10;
const GLOBAL_LIMIT = 250;

function quotaIndexSpec() {
  const entry = INDEXES.find(e => e.col === 'email_quota');
  expect(entry).toBeDefined();
  return entry.indexes[0];
}

beforeAll(async () => {
  /* This suite is about concurrency, so it needs a real mongod. A cold
     mongod start on a busy developer machine can pass the library's 10s
     default launch timeout; the wait is startup, not a test failure. */
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 120000 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'strict_smtp_quota' });

  /* Both schools have NO SMTP of their own, so they take the platform path. */
  await mongoose.connection.collection('schools').insertMany([
    { id: SCHOOL, slug: 'quota-mongo', name: 'Quota Mongo School', smtpEnabled: false, isActive: true },
    { id: OTHER, slug: 'quota-mongo-2', name: 'Quota Mongo 2', smtpEnabled: false, isActive: true },
  ]);

  /* Apply the REAL index declaration from server/utils/indexes.js. */
  const spec = quotaIndexSpec();
  await _model('email_quota').collection.createIndex(spec.key, {
    name: spec.name, unique: !!spec.unique, background: true,
  });
}, 120000);

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
  if (mongo) await mongo.stop();
});

beforeEach(async () => {
  invalidateSmtpCache(SCHOOL);
  invalidateSmtpCache(OTHER);
  await mongoose.connection.collection('email_quota').deleteMany({});
  await mongoose.connection.collection('email_failures').deleteMany({});
});

const notify = (schoolId, n) => sendMessageNotification({
  recipientName: 'Parent',
  recipientEmail: `p${n}@quota-mongo.example`,
  senderName: 'Quota Mongo School',
  subject: `Notice ${n}`,
  preview: 'A notice from the school.',
  schoolName: 'Quota Mongo School',
  schoolEmail: '',
  schoolId,
  isDirect: false,
  appUrl: 'https://app.example',
});

const otp = (schoolId, n) => sendLoginOTP({
  name: 'Parent', email: `p${n}@quota-mongo.example`, otp: '123456',
  schoolName: 'Quota Mongo School', schoolEmail: '', schoolId,
});

/* The failure row is written fire-and-forget (_logEmailFailure(...).catch()),
   so it can land a tick AFTER the send has already returned. Poll for it
   instead of racing it — otherwise the test reads an empty collection and
   blames the code for a timing artefact. */
async function waitForFailures(filter, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await mongoose.connection.collection('email_failures').find(filter).toArray();
    if (rows.length || Date.now() > deadline) return rows;
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('platform sender daily caps — real MongoDB', () => {
  test('the cap is declared as a UNIQUE (schoolId, day) index', () => {
    const spec = quotaIndexSpec();
    expect(spec.key).toEqual({ schoolId: 1, day: 1 });
    expect(spec.unique).toBe(true);
  });

  test('20 concurrent notifications grant exactly 10 — not 20', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => notify(SCHOOL, i)));

    const granted = results.filter(Boolean).length;
    const blocked = results.filter(r => r === false).length;

    expect(granted).toBe(LIMIT);
    expect(blocked).toBe(20 - LIMIT);

    const rows = await mongoose.connection.collection('email_quota').find({ schoolId: SCHOOL }).toArray();
    expect(rows).toHaveLength(1);          // ONE row, not one per racer
    expect(rows[0].count).toBe(LIMIT);

    /* Every granted send also took a platform-wide slot. */
    const globalRow = await mongoose.connection.collection('email_quota').findOne({ schoolId: '__platform__' });
    expect(globalRow.count).toBe(LIMIT);

    /* The row must carry a BSON DATE on createdAt, not a string. A TTL
       index only expires BSON dates, so a string there would make the
       index decorative and the counter rows would live forever. The
       shared model factory builds every schema with timestamps:true,
       which casts it - this asserts the cast actually happened. */
    expect(rows[0].createdAt).toBeInstanceOf(Date);
  }, 60000);

  test('the blocked sends are recorded with via:platform-quota', async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => notify(SCHOOL, i)));

    /* The failure row is written FIRE-AND-FORGET (the send must never
       wait for the log write, and must never fail because of it), so it
       can land a tick after the send returned. Reading the collection
       straight away was a race - it passed most runs and failed the
       rest. Poll for it instead. */
    const quotaRows = await waitForFailures({ via: 'platform-quota' });
    expect(quotaRows.length).toBeGreaterThan(0);
    expect(quotaRows[0].schoolId).toBe(SCHOOL);
    expect(quotaRows[0].scope).toBe(SCHOOL);
  }, 60000);

  test('transactional mail is exempt from the school cap but counts platform-wide', async () => {
    const results = await Promise.all(Array.from({ length: 15 }, (_, i) => otp(SCHOOL, i)));
    expect(results.filter(Boolean)).toHaveLength(15);

    const schoolRow = await mongoose.connection.collection('email_quota').findOne({ schoolId: SCHOOL });
    expect(schoolRow.count).toBe(0);
    expect(schoolRow.transactional).toBe(15);

    const globalRow = await mongoose.connection.collection('email_quota').findOne({ schoolId: '__platform__' });
    expect(globalRow.count).toBe(15);
  }, 60000);

  test('a second school has its own allowance', async () => {
    const first = await Promise.all(Array.from({ length: 12 }, (_, i) => notify(SCHOOL, i)));
    expect(first.filter(Boolean).length).toBe(LIMIT);

    const second = await Promise.all(Array.from({ length: 12 }, (_, i) => notify(OTHER, i)));
    expect(second.filter(Boolean).length).toBe(LIMIT);

    /* The shared row saw all 20 granted sends. */
    const globalRow = await mongoose.connection.collection('email_quota').findOne({ schoolId: '__platform__' });
    expect(globalRow.count).toBe(LIMIT * 2);
  }, 60000);

  test('a SECOND counter for the same school-day fails the cap closed instead of sending', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const quota = mongoose.connection.collection('email_quota');
    const spec = quotaIndexSpec();

    /* The only way this state can exist is a MISSING unique index — and
       index creation at boot is reported, not fatal. So simulate exactly
       that: drop the index, create two counters for one school-day, and
       check that the cap refuses to send. Without the guard, the
       conditional increment could push EACH counter up to the limit and
       "10 a day" would quietly become "10 per counter". */
    await quota.dropIndex(spec.name).catch(() => {});
    await quota.insertMany([
      { id: 'dup-a', schoolId: SCHOOL, day, count: 0 },
      { id: 'dup-b', schoolId: SCHOOL, day, count: 0 },
    ]);

    /* The sender verifies the index before every bucket (cached), so
       clear that cache or the healthy check from earlier tests would
       mask the dropped index for up to 10 minutes. */
    _resetPlatformQuotaIndexCheck();

    try {
      const ok = await notify(SCHOOL, 0);

      // Nothing was handed to the platform sender.
      expect(ok).toBe(false);

      const refused = await waitForFailures({ via: 'platform-quota-error' });
      expect(refused).toHaveLength(1);
      expect(refused[0].schoolId).toBe(SCHOOL);
      expect(refused[0].scope).toBe(SCHOOL);
      expect(String(refused[0].error)).toMatch(/counter|index/i);
    } finally {
      _resetPlatformQuotaIndexCheck();
      // Put the collection back the way the next test expects it.
      await mongoose.connection.collection('email_quota').deleteMany({});
      await quota.createIndex(spec.key, {
        name: spec.name, unique: !!spec.unique, background: true,
      });
    }
  }, 60000);

  test('the platform-wide cap refuses every school once it is used up', async () => {
    const day = new Date().toISOString().slice(0, 10);
    await mongoose.connection.collection('email_quota').insertOne({
      id: 'global-row', schoolId: '__platform__', day, count: GLOBAL_LIMIT - 1,
    });

    /* The next send anywhere takes the last shared slot... */
    expect(await notify(SCHOOL, 0)).toBe(true);

    /* ...and this one is refused by the shared cap, not the school's. */
    expect(await notify(OTHER, 0)).toBe(false);

    const refused = await waitForFailures({ via: 'platform-global-quota' });
    expect(refused).toHaveLength(1);
    expect(refused[0].scope).toBe(OTHER);
    expect(String(refused[0].error)).toMatch(/safety limit/i);

    /* The refused school's own slot was released. */
    const otherRow = await mongoose.connection.collection('email_quota').findOne({ schoolId: OTHER });
    expect(otherRow.count).toBe(0);
  }, 60000);

  test('platformQuotaState reports the real numbers against the REAL model layer', async () => {
    const day = new Date().toISOString().slice(0, 10);
    await mongoose.connection.collection('email_quota').insertMany([
      { id: 'row', schoolId: SCHOOL, day, count: 3, transactional: 2 },
      { id: 'global', schoolId: '__platform__', day, count: 4 },
    ]);

    const state = await platformQuotaState(SCHOOL);
    expect(state).toEqual({
      day,
      limit: LIMIT,
      used: 3,
      remaining: LIMIT - 3,
      transactional: { used: 2 },
      global: { limit: GLOBAL_LIMIT, used: 4, remaining: GLOBAL_LIMIT - 4 },
    });

    /* A school with no row has its full allowance and has not used the
       shared cap. */
    const other = await platformQuotaState(OTHER);
    expect(other.used).toBe(0);
    expect(other.remaining).toBe(LIMIT);
    expect(other.global.used).toBe(4);
    expect(other.global.remaining).toBe(GLOBAL_LIMIT - 4);

    /* Platform-level mail has no school, so it has no school allowance —
       and the state says "unknown", it does not invent a number. */
    const none = await platformQuotaState(null);
    expect(none.used).toBeNull();
    expect(none.remaining).toBeNull();
    expect(none.transactional.used).toBeNull();
    expect(none.global.used).toBeNull();
  }, 60000);

  test('platformQuotaState still reports the shared bucket when the school counter is inconsistent', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const quota = mongoose.connection.collection('email_quota');
    const spec = quotaIndexSpec();
    await quota.dropIndex(spec.name).catch(() => {});
    await quota.insertMany([
      { id: 'dup-1', schoolId: SCHOOL, day, count: 0 },
      { id: 'dup-2', schoolId: SCHOOL, day, count: 0 },
      { id: 'global-x', schoolId: '__platform__', day, count: 40 },
    ]);

    try {
      const state = await platformQuotaState(SCHOOL);
      expect(state.inconsistent).toBe(true);
      expect(state.used).toBeNull();
      /* The shared bucket governs transactional mail and must be visible
         even when the school's notification counter is broken. */
      expect(state.global.used).toBe(40);
      expect(state.global.remaining).toBe(GLOBAL_LIMIT - 40);
    } finally {
      await quota.deleteMany({});
      await quota.createIndex(spec.key, {
        name: spec.name, unique: !!spec.unique, background: true,
      });
    }
  }, 60000);

  test('the counter starts fresh on a new UTC day', async () => {
    const day = new Date().toISOString().slice(0, 10);
    await mongoose.connection.collection('email_quota').insertOne({
      id: 'row', schoolId: SCHOOL, day, count: LIMIT,
    });

    const blocked = await notify(SCHOOL, 0);
    expect(blocked).toBe(false);   // today is full

    await mongoose.connection.collection('email_quota').updateOne(
      { schoolId: SCHOOL, day },
      { $set: { day: '1999-01-01' } },   // yesterday's bucket
    );

    const allowed = await notify(SCHOOL, 1);
    expect(allowed).toBe(true);
  }, 60000);
});