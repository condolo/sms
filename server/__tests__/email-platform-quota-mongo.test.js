/* ============================================================
   server/utils/email.js — the platform sender's daily cap against
   a REAL MongoDB (v5.297.3)

   The mocked tests prove the LOGIC. They cannot prove the MongoDB
   semantics the cap actually depends on:

     • does an upsert on a not-yet-created collection create the row?
     • does a conditional `findOneAndUpdate({count: {$lt: limit}}, {$inc:1})`
       really refuse to go past the cap?
     • do 20 concurrent reservations produce exactly 8 grants — or 20,
       because each of them read count=0 first?
     • does the UNIQUE (schoolId, day) index stop two concurrent upserts
       from creating two rows and each counting from zero?

   Those are the questions that decide whether "8 emails a day" is a
   promise or a suggestion, so they are answered here against a real
   mongod, using the real model factory and the real index declaration
   from server/utils/indexes.js.

   The platform sender is blocked by the provider in production
   ("550 5.4.6 Unusual sending activity detected"), so the cap is the
   thing standing between one school and another provider-wide block.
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
const { sendLoginOTP, invalidateSmtpCache } = require('../utils/email');

let mongo;

const SCHOOL = 'sch_quota_mongo';
const LIMIT  = 8;

function quotaIndexSpec() {
  const entry = INDEXES.find(e => e.col === 'email_quota');
  expect(entry).toBeDefined();
  return entry.indexes[0];
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'strict_smtp_quota' });

  /* The school has NO SMTP of its own, so it takes the platform path. */
  await mongoose.connection.collection('schools').insertOne({
    id: SCHOOL, slug: 'quota-mongo', name: 'Quota Mongo School', smtpEnabled: false, isActive: true,
  });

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
  await mongoose.connection.collection('email_quota').deleteMany({});
  await mongoose.connection.collection('email_failures').deleteMany({});
});

const otp = (n) => sendLoginOTP({
  name: 'Parent', email: `p${n}@quota-mongo.example`, otp: '123456',
  schoolName: 'Quota Mongo School', schoolEmail: '', schoolId: SCHOOL,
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

describe('platform sender daily cap — real MongoDB', () => {
  test('the cap is declared as a UNIQUE (schoolId, day) index', () => {
    const spec = quotaIndexSpec();
    expect(spec.key).toEqual({ schoolId: 1, day: 1 });
    expect(spec.unique).toBe(true);
  });

  test('20 concurrent sends grant exactly 8 — not 20', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => otp(i)));

    const granted = results.filter(Boolean).length;
    const blocked = results.filter(r => r === false).length;

    expect(granted).toBe(LIMIT);
    expect(blocked).toBe(20 - LIMIT);

    const rows = await mongoose.connection.collection('email_quota').find({ schoolId: SCHOOL }).toArray();
    expect(rows).toHaveLength(1);          // ONE row, not one per racer
    expect(rows[0].count).toBe(LIMIT);

    /* The row must carry a BSON DATE on createdAt, not a string. A TTL
       index only expires BSON dates, so a string there would make the
       index decorative and the counter rows would live forever. The
       shared model factory builds every schema with timestamps:true,
       which casts it - this asserts the cast actually happened. */
    expect(rows[0].createdAt).toBeInstanceOf(Date);
  }, 60000);

  test('the blocked sends are recorded with via:platform-quota', async () => {
    await Promise.all(Array.from({ length: 10 }, (_, i) => otp(i)));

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

  test('a second school has its own allowance', async () => {
    const OTHER = 'sch_quota_mongo_2';
    await mongoose.connection.collection('schools').insertOne({
      id: OTHER, slug: 'quota-mongo-2', name: 'Quota Mongo 2', smtpEnabled: false, isActive: true,
    });
    invalidateSmtpCache(OTHER);

    const send = (id, n) => sendLoginOTP({
      name: 'Parent', email: `${id}-${n}@quota-mongo.example`, otp: '123456',
      schoolName: 'Quota Mongo School', schoolEmail: '', schoolId: id,
    });

    const first = await Promise.all(Array.from({ length: 12 }, (_, i) => send(SCHOOL, i)));
    expect(first.filter(Boolean).length).toBe(LIMIT);

    const second = await Promise.all(Array.from({ length: 12 }, (_, i) => send(OTHER, i)));
    expect(second.filter(Boolean).length).toBe(LIMIT);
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
       "8 a day" would quietly become "8 per counter". */
    await quota.dropIndex(spec.name).catch(() => {});
    await quota.insertMany([
      { id: 'dup-a', schoolId: SCHOOL, day, count: 0 },
      { id: 'dup-b', schoolId: SCHOOL, day, count: 0 },
    ]);

    try {
      const ok = await otp(0);

      // Nothing was handed to the platform sender.
      expect(ok).toBe(false);

      const refused = await waitForFailures({ via: 'platform-quota-error' });
      expect(refused).toHaveLength(1);
      expect(refused[0].schoolId).toBe(SCHOOL);
      expect(refused[0].scope).toBe(SCHOOL);
      expect(String(refused[0].error)).toMatch(/counter/i);
    } finally {
      // Put the collection back the way the next test expects it.
      await mongoose.connection.collection('email_quota').deleteMany({});
      await quota.createIndex(spec.key, {
        name: spec.name, unique: !!spec.unique, background: true,
      });
    }
  }, 60000);

  test('platformQuotaState reports the real numbers against the REAL model layer', async () => {
    const { platformQuotaState } = require('../utils/email');
    const day = new Date().toISOString().slice(0, 10);
    await mongoose.connection.collection('email_quota').insertOne({
      id: 'row', schoolId: SCHOOL, day, count: 3,
    });

    const state = await platformQuotaState(SCHOOL);
    expect(state).toEqual({ day, limit: 8, used: 3, remaining: 5 });

    /* A school with no row has its full allowance. */
    const other = await platformQuotaState('sch_quota_mongo_2');
    expect(other.used).toBe(0);
    expect(other.remaining).toBe(8);

    /* Platform-level mail has no school, so it has no allowance - and
       the state says "unknown", it does not invent a number. */
    const none = await platformQuotaState(null);
    expect(none.used).toBeNull();
    expect(none.remaining).toBeNull();
  }, 60000);

  test('the counter starts fresh on a new UTC day', async () => {
    const day = new Date().toISOString().slice(0, 10);
    await mongoose.connection.collection('email_quota').insertOne({
      id: 'row', schoolId: SCHOOL, day, count: LIMIT,
    });

    const blocked = await otp(0);
    expect(blocked).toBe(false);   // today is full

    await mongoose.connection.collection('email_quota').updateOne(
      { schoolId: SCHOOL, day },
      { $set: { day: '1999-01-01' } },   // yesterday's bucket
    );

    const allowed = await otp(1);
    expect(allowed).toBe(true);
  }, 60000);
});
