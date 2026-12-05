/* ============================================================
   server/utils/email.js — custom-SMTP outcome tracking

   A school's custom SMTP being fully configured (host/user/password all
   saved) says nothing about whether sends are actually succeeding
   through it — a bad credential or a server-side decrypt failure falls
   back to the platform sender silently today, with nothing recorded
   anywhere a school admin or platform admin would ever see. Reported
   directly: schools with "Custom SMTP active" showing green in Settings
   still had parent communications arriving from the platform's own SMTP
   account, not the school's.

   These tests pin the fix: _sendAsSchool now records smtpLastError /
   smtpLastErrorAt on a real send failure, and smtpLastSuccessAt
   (clearing any prior error) on a real success, on the school doc
   itself — throttled per school so a broken credential failing on every
   send in a batch doesn't turn into a write storm.

   nodemailer is mocked so no real network/SMTP connection is made. The
   mock's sendMail behaviour is keyed off which account created the
   transporter (platform vs. the school's own smtpUser), so a "custom
   SMTP fails" scenario can be modelled precisely — and, since v5.297.3,
   so can the proof that the platform sender is NOT used as a backstop.
   ============================================================ */
'use strict';

process.env.SMTP_USER     = 'platform@example.com';
process.env.SMTP_PASS     = 'platformpass';
process.env.PLATFORM_EMAIL = 'platform@example.com';

let mockSchoolDoc      = null;
let mockUpdateOneCalls = [];
let mockSendMailImpl       = () => Promise.resolve({});
let mockSmtpEncryptReady   = true;   // flipped per-test to simulate a missing/rotated server key

/* Collection-aware: the platform-sender daily quota (v5.297.3) lives in
   its own collection, so "email_quota" must not be answered with the
   schools stub — a shared stub cannot express a quota reservation and
   would silently turn the cap into a hard send failure. */
jest.mock('../utils/model', () => ({
  _model: jest.fn((col) => {
    if (col === 'email_quota') {
      const rows = new Map();
      const keyOf = (f) => `${f.schoolId}|${f.day}`;
      return {
        updateOne: jest.fn(async (filter, update, options) => {
          const key = keyOf(filter);
          let row = rows.get(key);
          if (!row && options && options.upsert) {
            row = { id: 'quota-row', count: 0, ...(update.$setOnInsert || {}) };
            rows.set(key, row);
          }
          if (row && update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) row[k] = (row[k] || 0) + v;
          }
          return { matchedCount: row ? 1 : 0 };
        }),
        findOneAndUpdate: jest.fn(async (filter, update) => {
          const row = rows.get(keyOf(filter));
          if (!row) return null;
          if (filter.count && typeof filter.count.$lt === 'number' && !(row.count < filter.count.$lt)) return null;
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) row[k] = (row[k] || 0) + v;
          }
          return { ...row };
        }),
        findOne: jest.fn((filter) => {
          const row = rows.get(keyOf(filter));
          const doc = row ? { ...row } : null;
          /* A real mongoose Query is BOTH awaitable and lean()-able. */
          return {
            lean: () => Promise.resolve(doc),
            then: (res, rej) => Promise.resolve(doc).then(res, rej),
          };
        }),
        /* The cap fails closed if the one-row-per-school-day invariant is
           broken (a missing unique index would allow a second counter). */
        countDocuments: jest.fn(async (filter) => (rows.has(keyOf(filter)) ? 1 : 0)),
      };
    }
    return {
      findOne: () => ({ lean: () => Promise.resolve(mockSchoolDoc) }),
      updateOne: jest.fn((filter, update) => {
        mockUpdateOneCalls.push({ filter, update });
        return Promise.resolve({ matchedCount: 1 });
      }),
    };
  }),
}));

let mockDecryptThrows = false;
jest.mock('../utils/smtpEncrypt', () => ({
  decrypt: jest.fn(() => {
    if (mockDecryptThrows) throw new Error('Unsupported state or unable to authenticate data');
    return 'decrypted-pass';
  }),
  smtpEncryptReady: jest.fn(() => mockSmtpEncryptReady),
}));

jest.mock('../utils/demo', () => ({
  DEMO_SANDBOX: { ALLOW: 'allow', SUPPRESS: 'suppress', UNKNOWN: 'unknown' },
  demoSandboxVerdict: jest.fn(() => Promise.resolve('allow')),
  demoSandboxAllows: jest.fn(() => Promise.resolve(true)),
  isDemoSchool: jest.fn(() => Promise.resolve(false)),
}));

const mockCapturedMails = [];
jest.mock('nodemailer', () => ({
  createTransport: jest.fn((config) => ({
    sendMail: jest.fn((mailOpts) => {
      mockCapturedMails.push({ config, mailOpts });
      return mockSendMailImpl(config, mailOpts);
    }),
  })),
}));

const { sendLoginOTP, invalidateSmtpCache } = require('../utils/email');

beforeEach(() => {
  mockSchoolDoc  = null;
  mockUpdateOneCalls = [];
  mockSendMailImpl   = () => Promise.resolve({});
  mockSmtpEncryptReady = true;
  mockDecryptThrows   = false;
  mockCapturedMails.length = 0;
});

function customSchool(id, overrides = {}) {
  return {
    id, name: 'Test School', email: 'office@test.example', systemEmail: null,
    smtpEnabled: true, smtpHost: 'smtp.example.com', smtpPort: 587, smtpSecure: false,
    smtpUser: 'school@test.example', smtpPassEnc: 'iv:tag:ct',
    smtpFromName: 'Test School', smtpFromEmail: 'school@test.example',
    ...overrides,
  };
}

const otp = (schoolId, email) => sendLoginOTP({
  name: 'Parent', email, otp: '123456', schoolName: 'Test School', schoolEmail: '', schoolId,
});

describe('_sendAsSchool — custom SMTP outcome tracking', () => {
  test('a successful custom-SMTP send records smtpLastSuccessAt and clears any prior error', async () => {
    invalidateSmtpCache('sch_ok');
    mockSchoolDoc = customSchool('sch_ok');
    mockSendMailImpl  = () => Promise.resolve({});

    const ok = await otp('sch_ok', 'a@parent.example');
    expect(ok).toBe(true);

    const call = mockUpdateOneCalls.find(c => c.filter.id === 'sch_ok');
    expect(call).toBeTruthy();
    expect(call.update.$set.smtpLastSuccessAt).toBeTruthy();
    expect(call.update.$unset).toEqual({ smtpLastError: 1, smtpLastErrorAt: 1 });
  });

  /* v5.297.3 — STRICT ROUTING. This test used to pin the DEFECT: it
     asserted that a failed custom-SMTP send was retried through the
     platform account and still "delivered" to the parent. A school that
     configured its own SMTP must send ONLY through it — a failure is a
     failure, and retrying through support@msingi.io sent the message from
     Msingi's own mailbox while the failure feed said `via: platform`, so
     "the school has no SMTP" and "the school's SMTP broke" looked
     identical in production. */
  test('a failed custom-SMTP send records smtpLastError/smtpLastErrorAt and is NOT retried through the platform sender', async () => {
    invalidateSmtpCache('sch_fail');
    mockSchoolDoc = customSchool('sch_fail');
    mockSendMailImpl  = (config) => config.auth.user === 'school@test.example'
      ? Promise.reject(new Error('535 Authentication failed'))
      : Promise.resolve({});

    const ok = await otp('sch_fail', 'b@parent.example');
    expect(ok).toBe(false); // strict routing: the school's own SMTP is the only path

    const call = mockUpdateOneCalls.find(c => c.filter.id === 'sch_fail');
    expect(call).toBeTruthy();
    expect(call.update.$set.smtpLastError).toMatch(/Authentication failed/);
    expect(call.update.$set.smtpLastErrorAt).toBeTruthy();
  });

  test('throttled — a second failure for the same school within the window does not write again', async () => {
    invalidateSmtpCache('sch_throttle');
    mockSchoolDoc = customSchool('sch_throttle');
    mockSendMailImpl  = (config) => config.auth.user === 'school@test.example'
      ? Promise.reject(new Error('connection refused'))
      : Promise.resolve({});

    await otp('sch_throttle', 'c1@parent.example');
    expect(mockUpdateOneCalls.filter(c => c.filter.id === 'sch_throttle')).toHaveLength(1);

    await otp('sch_throttle', 'c2@parent.example');
    expect(mockUpdateOneCalls.filter(c => c.filter.id === 'sch_throttle')).toHaveLength(1); // still 1 — throttled
  });

  test('a school with custom SMTP never configured records nothing (no custom path was attempted)', async () => {
    invalidateSmtpCache('sch_none');
    mockSchoolDoc = { id: 'sch_none', name: 'Plain School', email: 'office@plain.example', systemEmail: null, smtpEnabled: false };

    await otp('sch_none', 'd@parent.example');
    expect(mockUpdateOneCalls.find(c => c.filter.id === 'sch_none')).toBeUndefined();
  });

  /* 2026-11-06 — the silent-failure bug. A school that SAVED a full
     custom-SMTP config but whose password can no longer be decrypted
     (SMTP_ENCRYPTION_KEY missing/rotated) used to fall back to platform
     with NOTHING recorded, so Settings showed a GREEN "Custom SMTP active"
     badge while every email actually left through the platform account —
     and the admin could not re-save either (the save route 503s without
     the key). Now the fallback records smtpLastError so the badge goes red. */
  test('SMTP_ENCRYPTION_KEY missing + saved config records an error (the badge must go red)', async () => {
    invalidateSmtpCache('sch_nokey');
    mockSmtpEncryptReady = false;   // server key missing/rotated
    mockSchoolDoc = {
      id: 'sch_nokey', name: 'Locked Out School', systemEmail: null,
      smtpEnabled: true, smtpHost: 'smtp.school.example', smtpPort: 587, smtpSecure: false,
      smtpUser: 'school@school.example', smtpPassEnc: 'iv:tag:ct',
      smtpFromName: 'Locked Out', smtpFromEmail: 'school@school.example',
    };

    await otp('sch_nokey', 'd@parent.example');

    const call = mockUpdateOneCalls.find(c => c.filter.id === 'sch_nokey');
    expect(call).toBeDefined();
    expect(call.update.$set.smtpLastError).toMatch(/SMTP_ENCRYPTION_KEY/);
  });

  /* The cache-poison half of the same bug: a decrypt/cipher failure used to
     be cached as a platform fallback for 60 minutes, so a school stayed on
     the platform sender long after the key was fixed. The failure path must
     NOT be cached — every call re-resolves until it genuinely succeeds. */
  test('a decrypt failure is not cached — the next call retries the custom path', async () => {
    invalidateSmtpCache('sch_retry_a');
    mockSchoolDoc = {
      id: 'sch_retry_a', name: 'Recovering School', systemEmail: null,
      smtpEnabled: true, smtpHost: 'smtp.school.example', smtpPort: 587, smtpSecure: false,
      smtpUser: 'school@school.example', smtpPassEnc: 'iv:tag:ct',
      smtpFromName: 'Recovering', smtpFromEmail: 'school@school.example',
    };
    mockDecryptThrows = true;   // the server key is missing or was rotated

    // First send: the saved password cannot be decrypted.
    const first = await otp('sch_retry_a', 'a@parent.example');
    expect(first).toBe(false);
    // And it was NOT quietly sent through Msingi's own mailbox.
    expect(mockCapturedMails.filter((m) => m.config.auth && m.config.auth.user === 'platform@example.com')).toHaveLength(0);

    // The key is restored. The failure must NOT have been cached as a
    // platform resolution, so the next call re-resolves and SUCCEEDS.
    mockDecryptThrows = false;
    const second = await otp('sch_retry_a', 'b@parent.example');
    expect(second).toBe(true);
    expect(mockCapturedMails.filter((m) => m.config.auth && m.config.auth.user === 'school@school.example')).toHaveLength(1);
  });

  /* Recovery: a real success immediately clears the red badge. The old
     per-school throttle discarded a success that arrived within 5 minutes
     of a failure, so a school that fixed its SMTP stayed red for minutes
     after emails were flowing again. */
  test('a success after a failure clears the error immediately (not throttled away)', async () => {
    invalidateSmtpCache('sch_recover');
    mockSchoolDoc = {
      id: 'sch_recover', name: 'Recovered School', systemEmail: null,
      smtpEnabled: true, smtpHost: 'smtp.school.example', smtpPort: 587, smtpSecure: false,
      smtpUser: 'school@school.example', smtpPassEnc: 'iv:tag:ct',
      smtpFromName: 'Recovered', smtpFromEmail: 'school@school.example',
    };

    // Fail once.
    mockSendMailImpl = (_cfg, m) => (m.to === 'fail@parent.example'
      ? Promise.reject(new Error('Authentication failed'))
      : Promise.resolve({}));
    await otp('sch_recover', 'fail@parent.example');
    const failCall = mockUpdateOneCalls.find(c => c.filter.id === 'sch_recover' && c.update.$set.smtpLastError);
    expect(failCall).toBeDefined();

    // Succeed immediately after — the clearing write must happen, unthrottled.
    const before = mockUpdateOneCalls.length;
    await otp('sch_recover', 'ok@parent.example');
    const successCall = mockUpdateOneCalls.slice(before).find(c => c.filter.id === 'sch_recover' && c.update.$unset && c.update.$unset.smtpLastError);
    expect(successCall).toBeDefined();
  });
});
