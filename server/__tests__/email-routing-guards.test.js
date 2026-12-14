/* ============================================================
   The routing guards added in cycle 2 (v5.297.3).

   Each of these exists because a distinct failure was being reported
   as a DIFFERENT failure - which sent the operator (and the school
   admin) after the wrong remedy:

     platform-unconfigured  the deployment has no platform SMTP
                            credentials. The send used to burn a daily
                            quota slot and then fail inside nodemailer
                            with a "platform" label.
     custom-unresolved      the school's record could not be READ (or
                            does not exist). It used to be filed as
                            "custom" - "the school's own SMTP is
                            misconfigured" - which is wrong for a
                            school that has no SMTP config at all.
     sandbox-unknown        the demo status could not be verified. The
                            refusal used to leave NO persisted trace:
                            a log line and nothing else.
     platform-quota-error   the daily counter could not be read. It
                            used to be reported as "the allowance is
                            used up", which tells the admin to set up
                            their own SMTP for a data-integrity fault.

   Only the model layer and nodemailer are mocked; no MongoDB.
   ============================================================ */
'use strict';

process.env.SMTP_USER      = 'platform@example.com';
process.env.SMTP_PASS      = 'platformpass';
process.env.PLATFORM_EMAIL = 'platform@example.com';

let mockSchoolDoc          = null;
let mockSchoolReadFails    = false;
let mockDemoVerdict        = 'allow';
let mockQuotaRows          = new Map();
let mockQuotaFindRejectsAt = -1;   // 0-based index of the findOne call that rejects
let mockQuotaFindCalls     = 0;
let mockQuotaDuplicates    = 0;
let mockQuotaIncrementFails = false;
let mockFailureLogs        = [];
let mockCapturedMails      = [];

jest.mock('../utils/model', () => ({
  _model: jest.fn((col) => {
    if (col === 'email_quota') {
      const keyOf = (f) => `${f.schoolId}|${f.day}`;
      return {
        updateOne: jest.fn(async (filter, update, options) => {
          const key = keyOf(filter);
          let row = mockQuotaRows.get(key);
          if (!row && options && options.upsert) {
            row = { id: 'quota-row', count: 0, ...(update.$setOnInsert || {}) };
            mockQuotaRows.set(key, row);
          }
          if (row && update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) row[k] = (row[k] || 0) + v;
          }
          return { matchedCount: row ? 1 : 0 };
        }),
        findOneAndUpdate: jest.fn(async (filter, update) => {
          /* The row can VANISH between the upsert and the increment (a
             TTL edge, a manual reset, another deploy's cleanup). */
          if (mockQuotaIncrementFails) return null;
          const row = mockQuotaRows.get(keyOf(filter));
          if (!row) return null;
          if (filter.count && typeof filter.count.$lt === 'number' && !(row.count < filter.count.$lt)) return null;
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) row[k] = (row[k] || 0) + v;
          }
          return { ...row };
        }),
        findOne: jest.fn((filter) => {
          const call = mockQuotaFindCalls++;
          if (call === mockQuotaFindRejectsAt) {
            return { lean: () => Promise.reject(new Error('counter read failed')), then: (_r, rj) => Promise.reject(new Error('counter read failed')).then(null, rj) };
          }
          const row = mockQuotaRows.get(keyOf(filter));
          const doc = row ? { ...row } : null;
          return {
            lean: () => Promise.resolve(doc),
            then: (res, rej) => Promise.resolve(doc).then(res, rej),
          };
        }),
        countDocuments: jest.fn(async (filter) => {
          /* Duplicates are a school-bucket condition here; the shared row
             is counted normally so its state can be reported alongside. */
          if (filter.schoolId === '__platform__') return mockQuotaRows.has(keyOf(filter)) ? 1 : 0;
          return mockQuotaDuplicates || (mockQuotaRows.has(keyOf(filter)) ? 1 : 0);
        }),
      };
    }
    if (col === 'email_failures') {
      return {
        updateOne: jest.fn(async (filter, update, options) => {
          mockFailureLogs.push({ filter, update, options });
          return { matchedCount: 1, upsertedCount: 1 };
        }),
        deleteMany: jest.fn(async () => ({ deletedCount: 0 })),
      };
    }
    return {
      findOne: () => ({
        lean: () => (mockSchoolReadFails
          ? Promise.reject(new Error('schools read failed'))
          : Promise.resolve(mockSchoolDoc)),
      }),
      updateOne: jest.fn(async () => ({ matchedCount: 1 })),
      deleteMany: jest.fn(async () => ({ deletedCount: 0 })),
    };
  }),
}));

jest.mock('../utils/smtpEncrypt', () => ({
  decrypt: jest.fn(() => 'decrypted-pass'),
  smtpEncryptReady: jest.fn(() => true),
}));

jest.mock('../utils/demo', () => ({
  DEMO_SANDBOX: { ALLOW: 'allow', SUPPRESS: 'suppress', UNKNOWN: 'unknown' },
  demoSandboxVerdict: jest.fn(async () => mockDemoVerdict),
  demoSandboxAllows: jest.fn(async () => mockDemoVerdict === 'allow'),
  isDemoSchool: jest.fn(async () => mockDemoVerdict !== 'allow'),
}));

jest.mock('nodemailer', () => ({
  createTransport: jest.fn((config) => ({
    sendMail: jest.fn((mailOpts) => {
      mockCapturedMails.push({ config, mailOpts });
      return Promise.resolve({ messageId: 'test' });
    }),
  })),
}));

/* Re-require the module. The platform credentials are read once at
   module load, so an "unconfigured deployment" needs a fresh
   registry. */
function load({ smtpUser = 'platform@example.com', smtpPass = 'platformpass' } = {}) {
  jest.resetModules();
  process.env.SMTP_USER = smtpUser;
  process.env.SMTP_PASS = smtpPass;
  // eslint-disable-next-line global-require
  return require('../utils/email');
}

const plainSchool = (id) => ({
  id, name: 'Plain School', email: 'office@plain.example', systemEmail: null,
  smtpEnabled: false,
});

const failureVia = (via) => mockFailureLogs.filter(
  (f) => f.update && f.update.$set && f.update.$set.via === via,
);

const send = (email, schoolId) => email.sendLoginOTP({
  name: 'Parent', email: `p@${schoolId}.example`, otp: '123456',
  schoolName: 'Plain School', schoolEmail: '', schoolId,
});

beforeEach(() => {
  mockSchoolDoc = null;
  mockSchoolReadFails = false;
  mockDemoVerdict = 'allow';
  mockQuotaRows.clear();
  mockQuotaFindRejectsAt = -1;
  mockQuotaFindCalls = 0;
  mockQuotaDuplicates = 0;
  mockQuotaIncrementFails = false;
  mockFailureLogs.length = 0;
  mockCapturedMails.length = 0;
});

describe('G1 - an unconfigured platform sender is refused BEFORE the quota is spent', () => {
  test('no mail is attempted, no quota slot is taken, and the failure says "unconfigured"', async () => {
    const email = load({ smtpUser: '', smtpPass: '' });
    mockSchoolDoc = plainSchool('sch_unconfigured');

    const ok = await send(email, 'sch_unconfigured');

    expect(ok).toBe(false);
    /* Nothing left the process. */
    expect(mockCapturedMails).toHaveLength(0);
    /* And NO daily slot was burned by a send that could never work. */
    expect(mockQuotaRows.size).toBe(0);
    /* The refusal is filed under its OWN reason - not "platform". */
    expect(failureVia('platform-unconfigured')).toHaveLength(1);
    expect(failureVia('platform')).toHaveLength(0);
  });
});

describe('G2 - a school that cannot be READ is not reported as a broken custom SMTP', () => {
  test('the failure is filed as custom-unresolved, not custom', async () => {
    const email = load();
    mockSchoolReadFails = true;

    const ok = await send(email, 'sch_unreadable');

    expect(ok).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);
    expect(failureVia('custom-unresolved')).toHaveLength(1);
    /* It must NOT be filed as "the school's own SMTP is broken" -
       that label tells the admin to fix credentials they may not have. */
    expect(failureVia('custom')).toHaveLength(0);
  });
});

describe('G3 - an unverifiable demo status leaves a persisted trace', () => {
  test('the refusal is recorded as sandbox-unknown', async () => {
    const email = load();
    mockSchoolDoc = plainSchool('sch_unknown_demo');
    mockDemoVerdict = 'unknown';

    const ok = await send(email, 'sch_unknown_demo');

    expect(ok).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);
    /* Before this guard the refusal existed only in a log line. */
    expect(failureVia('sandbox-unknown')).toHaveLength(1);
  });

  test('a CONFIRMED demo is suppressed and leaves NO failure row', async () => {
    const email = load();
    mockSchoolDoc = plainSchool('sch_real_demo');
    mockDemoVerdict = 'suppress';

    const ok = await send(email, 'sch_real_demo');

    expect(ok).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);
    /* The system working as designed is not a failure. */
    expect(failureVia('sandbox-unknown')).toHaveLength(0);
    expect(mockFailureLogs).toHaveLength(0);
  });
});

describe('G4 - a counter that cannot be READ is a quota-ERROR, not an exhausted quota', () => {
  test('the refusal says platform-quota-error', async () => {
    const email = load();
    mockSchoolDoc = plainSchool('sch_quota_read_fail');

    /* findOne call 0 is the cheap "is it already full?" look.
       Call 1 is the post-increment read that fails. */
    mockQuotaFindRejectsAt = 1;
    /* And the increment itself finds no row to increment. */
    mockQuotaIncrementFails = true;

    const ok = await send(email, 'sch_quota_read_fail');

    expect(ok).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);
    /* "The allowance is used up" and "the counter could not be read"
       are different problems with different remedies. */
    expect(failureVia('platform-quota-error')).toHaveLength(1);
    expect(failureVia('platform-quota')).toHaveLength(0);
  });
});

describe('G5 - the admin-facing allowance never contradicts what the sender will do', () => {
  test('duplicate counters report NO allowance, not a live number', async () => {
    const email = load();
    mockQuotaRows.set('sch_dup|2026-01-01', { count: 3 });
    mockQuotaDuplicates = 2;

    const state = await email.platformQuotaState('sch_dup');

    /* The panel used to say "5 of 10 left today" while every send was
       refused with "the allowance is in an inconsistent state". */
    expect(state.used).toBeNull();
    expect(state.remaining).toBeNull();
    expect(state.inconsistent).toBe(true);
  });

  test('a school counter problem still reports the shared bucket (it governs transactional mail)', async () => {
    const email = load();
    const day = new Date().toISOString().slice(0, 10);
    mockQuotaRows.set(`__platform__|${day}`, { count: 7 });
    mockQuotaDuplicates = 2; // school bucket only, see the mock above

    const inconsistent = await email.platformQuotaState('sch_dup');
    expect(inconsistent.inconsistent).toBe(true);
    expect(inconsistent.global.used).toBe(7);
    expect(inconsistent.global.remaining).toBe(243);

    /* A corrupt school counter (not a non-negative number) is unreadable,
       and the shared row must still be reported next to it. */
    mockQuotaDuplicates = 0;
    mockQuotaRows.set(`sch_bad|${day}`, { count: 'not-a-number', transactional: 0 });
    const unreadable = await email.platformQuotaState('sch_bad');
    expect(unreadable.unreadable).toBe(true);
    expect(unreadable.global.used).toBe(7);
  });
});
