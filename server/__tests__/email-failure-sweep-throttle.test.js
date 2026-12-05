/* ============================================================
   server/utils/email.js - the email_failures retention sweep

   Two things are pinned here:

   1. The sweep ACTUALLY RUNS. It used to be guarded by
      `nowMs - _lastFailureSweep > FAILURE_SWEEP_INTERVAL_MS` while
      `_lastFailureSweep` and `FAILURE_SWEEP_INTERVAL_MS` were never
      declared. The condition evaluated to NaN, which is never greater
      than anything, so the sweep silently NEVER ran and the failure
      store grew without bound. A declaration is not a behaviour, so
      the behaviour is pinned.

   2. The sweep is THROTTLED. The daily-cap path writes a failure row
      for every email the cap refuses, so one bulk send can produce
      hundreds of rows in a second; a collection-wide deleteMany on
      each of them is work for nothing.

   The throttle state is module-level, so this file requires the module
   fresh to get a deterministic first sweep.
   ============================================================ */
'use strict';

process.env.SMTP_USER      = 'platform@example.com';
process.env.SMTP_PASS      = 'platformpass';
process.env.PLATFORM_EMAIL = 'platform@example.com';

let mockSchoolDoc       = null;
const mockFailureLogs   = [];
const mockFailureSweeps = [];

jest.mock('../utils/model', () => ({
  _model: jest.fn((col) => {
    if (col === 'email_failures') {
      return {
        updateOne: jest.fn(async (filter, update, options) => {
          mockFailureLogs.push({ filter, update, options });
          return { matchedCount: 1, upsertedCount: 1 };
        }),
        deleteMany: jest.fn(async (filter) => {
          mockFailureSweeps.push(filter);
          return { deletedCount: 0 };
        }),
      };
    }
    if (col === 'email_quota') {
      const keyOf = (f) => `${f.schoolId}|${f.day}`;
      return {
        updateOne: jest.fn(async () => ({ matchedCount: 1 })),
        findOneAndUpdate: jest.fn(async () => null),
        findOne: jest.fn((filter) => {
          const doc = null;
          return { lean: () => Promise.resolve(doc), then: (res, rej) => Promise.resolve(doc).then(res, rej) };
        }),
        countDocuments: jest.fn(async () => 0),
      };
    }
    return {
      findOne: () => ({ lean: () => Promise.resolve(mockSchoolDoc) }),
      updateOne: jest.fn(async () => ({ matchedCount: 1 })),
      deleteMany: jest.fn(async () => ({ deletedCount: 0 })),
    };
  }),
}));

jest.mock('../utils/smtpEncrypt', () => ({ decrypt: jest.fn(), smtpEncryptReady: jest.fn(() => true) }));
jest.mock('../utils/demo', () => ({
  DEMO_SANDBOX: { ALLOW: 'allow', SUPPRESS: 'suppress', UNKNOWN: 'unknown' },
  demoSandboxVerdict: jest.fn(() => Promise.resolve('allow')),
  demoSandboxAllows: jest.fn(() => Promise.resolve(true)),
  isDemoSchool: jest.fn(() => Promise.resolve(false)),
}));
jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({ sendMail: jest.fn(() => Promise.reject(new Error('Timeout'))) })),
}));

const { _logEmailFailure } = require('../utils/email');

beforeEach(() => {
  mockSchoolDoc = null;
  mockFailureLogs.length = 0;
  mockFailureSweeps.length = 0;
});

describe('the email_failures retention sweep', () => {
  test('the first failure write DOES sweep the collection', async () => {
    await _logEmailFailure({ schoolId: 'sch_sweep', subject: 'Sweep me', to: 'a@b.test', via: 'custom', error: new Error('Timeout') });

    /* If the throttle's own variables were undeclared, this would be 0
       and the failure store would grow forever. */
    expect(mockFailureSweeps.length).toBeGreaterThanOrEqual(1);
    expect(mockFailureSweeps[0]).toEqual({
      lastAt: { $lt: expect.any(String) },
    });
  });

  test('a burst of failures does NOT sweep on every write', async () => {
    /* The module-level throttle means the FIRST write in this process
       already swept, so these writes must not. */
    for (let i = 0; i < 25; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await _logEmailFailure({
        schoolId: 'sch_sweep', subject: `Burst ${i}`, to: 'a@b.test', via: 'platform-quota', error: new Error('limit'),
      });
    }

    expect(mockFailureLogs.length).toBe(25);
    /* One sweep for the whole burst, not 25. */
    expect(mockFailureSweeps.length).toBeLessThanOrEqual(1);
  });

  test('the sweep never throws and never blocks the failure record', async () => {
    await expect(_logEmailFailure({
      schoolId: 'sch_sweep', subject: 'Still recorded', to: 'a@b.test', via: 'platform', error: new Error('nope'),
    })).resolves.toBeUndefined();

    expect(mockFailureLogs.length).toBe(1);
  });
});