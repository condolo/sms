/* ============================================================
   server/utils/email.js — strict school-SMTP routing + the
   platform sender's 10-notification/day cap (v5.309.1)

   THE DEFECT THIS PINS
   --------------------
   A school with its OWN SMTP configured (smtpEnabled: true, host + user
   + password all saved) that hit an SMTP error — timeout, 454 "too many
   login attempts", 421 "temporary system problem" — had the SAME
   message RETRIED through the platform account (support@msingi.io) by
   _sendAsSchool's fallback block. The parent then received a mail that
   looked like it came from their school but was actually sent by Msingi's
   own sender, and the failure row was written as `via: 'platform'` — so
   the failure feed could not tell "the school has no SMTP at all" apart
   from "the school's SMTP broke and Msingi quietly used ours".

   Two production smoking guns (2026-12-03, 151 ms apart, same subject):
     via: custom   error "Timeout"
     via: platform error "550 5.4.6 Unusual sending activity detected"

   THE RULES PINNED HERE
   ---------------------
   1. A school with its own SMTP sends ONLY through its own SMTP. A
      failure is a failure — never a silent retry through the platform.
   2. The platform sender is used ONLY for schools that have no SMTP of
      their own. Its per-school cap covers NON-TRANSACTIONAL mail only
      (10/day); account, security and payment mail is exempt from that
      bucket but still counts toward the platform-wide 250/day cap.
   3. Every failure is visible: `via: 'custom'` for the school's own
      SMTP, `via: 'custom-unresolved'` when the school's record could
      not be READ at all (a different problem, with a different remedy),
      `via: 'platform'` for a platform-path failure,
      `via: 'platform-quota'` when the school's notification cap blocked
      the send, and `via: 'platform-global-quota'` when the shared
      platform cap did.

   nodemailer, the model layer and the encryption helper are all mocked —
   no network, no MongoDB.
   ============================================================ */
'use strict';

process.env.SMTP_USER      = 'platform@example.com';
process.env.SMTP_PASS      = 'platformpass';
process.env.PLATFORM_EMAIL = 'platform@example.com';

let mockSchoolDoc          = null;
let mockSmtpEncryptReady   = true;
let mockDecryptThrows      = false;
let mockSendMailImpl       = () => Promise.resolve({});
let mockSchoolReadThrows   = false;   // a transient database failure on the schools read

const mockCapturedMails  = [];   // every sendMail() attempt, with its transport config
const mockSchoolUpdates  = [];   // updateOne() calls against the schools collection
const mockFailureLogs    = [];   // updateOne() calls against the email_failures collection
const mockFailureSweeps  = [];   // deleteMany() calls against the email_failures collection
const mockQuotaRows      = new Map(); // "schoolId|day" -> { schoolId, day, count }
const mockQuotaDuplicates = new Map(); // "schoolId|day" -> extra (duplicate) counters

/* Collection-aware model mock. The production code talks to three
   collections (schools, email_failures, email_quota); a single shared
   stub for all three cannot express "the quota counter went up" versus
   "the school record was touched", so each gets its own shape. */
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
          return { matchedCount: row ? 1 : 0, upsertedCount: 0 };
        }),
        findOneAndUpdate: jest.fn(async (filter, update) => {
          const row = mockQuotaRows.get(keyOf(filter));
          if (!row) return null;
          if (filter.count && typeof filter.count.$lt === 'number' && !(row.count < filter.count.$lt)) {
            return null;   // cap reached — the conditional update matches nothing
          }
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) row[k] = (row[k] || 0) + v;
          }
          return { ...row };
        }),
        findOne: jest.fn((filter) => {
          const row = mockQuotaRows.get(keyOf(filter));
          const doc = row ? { ...row } : null;
          /* A real mongoose Query is BOTH awaitable and lean()-able.
             The stub has to be too, or the production code's
             `await Model.findOne(...).lean()` cannot be exercised. */
          return {
            lean: () => Promise.resolve(doc),
            then: (res, rej) => Promise.resolve(doc).then(res, rej),
          };
        }),
        /* The cap fails closed if the one-row-per-school-day invariant is
           broken. mockQuotaDuplicates lets a test simulate a SECOND
           counter for the same school-day — which is what a missing
           unique index would allow, and which would turn "10 a day" into
           "10 per counter". */
        countDocuments: jest.fn(async (filter) => {
          const key = keyOf(filter);
          return (mockQuotaRows.has(key) ? 1 : 0) + (mockQuotaDuplicates.get(key) || 0);
        }),
      };
    }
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
    // schools
    return {
      findOne: () => ({ lean: () => (
        mockSchoolReadThrows
          ? Promise.reject(new Error('database blip'))
          : Promise.resolve(mockSchoolDoc)
      ) }),
      updateOne: jest.fn(async (filter, update) => {
        mockSchoolUpdates.push({ filter, update });
        return { matchedCount: 1 };
      }),
      deleteMany: jest.fn(async () => ({ deletedCount: 0 })),
    };
  }),
}));

jest.mock('../utils/smtpEncrypt', () => ({
  decrypt: jest.fn(() => {
    if (mockDecryptThrows) throw new Error('Unsupported state or unable to authenticate data');
    return 'decrypted-pass';
  }),
  smtpEncryptReady: jest.fn(() => mockSmtpEncryptReady),
}));

/* The demo sandbox is a TRI-STATE in production (allow / suppress /
   unknown) and it fails CLOSED: a school whose record cannot be read is
   not allowed to send. The mock is controllable so the tests can put the
   sandbox in each state. */
let mockDemoVerdict = 'allow';
jest.mock('../utils/demo', () => ({
  DEMO_SANDBOX: { ALLOW: 'allow', SUPPRESS: 'suppress', UNKNOWN: 'unknown' },
  demoSandboxVerdict: jest.fn(() => Promise.resolve(mockDemoVerdict)),
  demoSandboxAllows: jest.fn(() => Promise.resolve(mockDemoVerdict === 'allow')),
  isDemoSchool: jest.fn(() => Promise.resolve(mockDemoVerdict === 'suppress')),
}));

jest.mock('nodemailer', () => ({
  createTransport: jest.fn((config) => ({
    sendMail: jest.fn((mailOpts) => {
      mockCapturedMails.push({ config, mailOpts });
      return mockSendMailImpl(config, mailOpts);
    }),
  })),
}));

const { sendLoginOTP, sendMessageNotification, sendFeeInvoiceCreatedAlert, sendInvoiceOverdueAlert, sendInvoiceDueSoonAlert, invalidateSmtpCache, _logEmailFailure } = require('../utils/email');

beforeEach(() => {
  mockSchoolDoc        = null;
  mockSmtpEncryptReady = true;
  mockDecryptThrows    = false;
  mockSendMailImpl     = () => Promise.resolve({});
  mockSchoolReadThrows = false;
  mockCapturedMails.length = 0;
  mockSchoolUpdates.length = 0;
  mockFailureLogs.length   = 0;
  mockQuotaRows.clear();
  mockQuotaDuplicates.clear();
  mockDemoVerdict = 'allow';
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

const plainSchool = (id) => ({
  id, name: 'Plain School', email: 'office@plain.example', systemEmail: null,
  smtpEnabled: false,
});

const otp = (schoolId, email) => sendLoginOTP({
  name: 'Parent', email, otp: '123456', schoolName: 'Test School', schoolEmail: '', schoolId,
});

/* The quota bucket is for NON-transactional mail. Using the OTP sender to
   prove the cap would now be wrong: a school must still be able to let a
   parent sign in after its 10 announcements are gone. */
const notify = (schoolId, email, subject = 'School notice') => sendMessageNotification({
  recipientName: 'Parent',
  recipientEmail: email,
  senderName: 'Test School',
  subject,
  preview: 'A notice from the school.',
  schoolName: 'Test School',
  schoolEmail: '',
  schoolId,
  isDirect: false,
  appUrl: 'https://app.example',
});

const platformAttempts = () => mockCapturedMails.filter(m => m.config.auth && m.config.auth.user === 'platform@example.com');
const customAttempts   = () => mockCapturedMails.filter(m => m.config.auth && m.config.auth.user === 'school@test.example');
const failureVia       = (via) => mockFailureLogs.filter(f => f.update && f.update.$set && f.update.$set.via === via);

describe('STRICT ROUTING — a school with its own SMTP sends only through it', () => {
  test('a failed custom-SMTP send is NOT retried through the platform sender', async () => {
    invalidateSmtpCache('sch_strict');
    mockSchoolDoc = customSchool('sch_strict');
    mockSendMailImpl = (config) => config.auth.user === 'school@test.example'
      ? Promise.reject(new Error('Timeout'))
      : Promise.resolve({});

    const ok = await otp('sch_strict', 'parent@strict.example');

    expect(ok).toBe(false);
    // Exactly one attempt, and it was the school's own SMTP.
    expect(mockCapturedMails).toHaveLength(1);
    expect(customAttempts()).toHaveLength(1);
    expect(platformAttempts()).toHaveLength(0);
  });

  test('a failed custom-SMTP send is recorded as via:custom (never as a platform send)', async () => {
    invalidateSmtpCache('sch_strict2');
    mockSchoolDoc = customSchool('sch_strict2');
    /* BOTH senders must fail, with the production shape: the school's own
       SMTP timed out, the platform retry was rejected by Zoho
       (550 5.4.6). That is the production smoking gun — two rows, the
       second labelled `via: platform`, 151 ms apart.

       If the platform attempt SUCCEEDED, no second row would be written
       at all and this test would pass even with the fallback block in
       place — which is exactly the hole this test used to have. */
    mockSendMailImpl = (config) => config.auth.user === 'school@test.example'
      ? Promise.reject(new Error('Timeout'))
      : Promise.reject(new Error('550 5.4.6 Unusual sending activity detected'));

    await otp('sch_strict2', 'parent@strict2.example');

    /* One attempt, and it was the school's own SMTP. */
    expect(mockCapturedMails).toHaveLength(1);
    expect(customAttempts()).toHaveLength(1);
    expect(platformAttempts()).toHaveLength(0);
    /* One row, and it says the SCHOOL's SMTP failed. */
    expect(failureVia('custom')).toHaveLength(1);
    expect(failureVia('custom')[0].filter.scope).toBe('sch_strict2');
    expect(failureVia('platform')).toHaveLength(0);
    expect(mockFailureLogs.filter((f) => f.update && f.update.$set && f.update.$set.via)).toHaveLength(1);
  });

  /* A school whose settings could not be READ is not a school without
     SMTP of its own — we simply do not know. The old behaviour fell
     through to the platform account, which is the exact defect this
     change exists to remove: a transient database blip sent the message
     from Msingi's own mailbox while the school believed it was using its
     own server, burned the school's platform quota, and cached that
     decision for 60 minutes. */
  test('a school whose settings cannot be READ does NOT use the platform sender', async () => {
    invalidateSmtpCache('sch_readfail');
    mockSchoolDoc = customSchool('sch_readfail');
    mockSchoolReadThrows = true;

    const ok = await otp('sch_readfail', 'parent@readfail.example');

    expect(ok).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);       // nothing was sent at all
    expect(platformAttempts()).toHaveLength(0);
    expect(customAttempts()).toHaveLength(0);
    /* And the refusal is visible, not silent — filed under the reason
       that matches what happened. A school whose record could not be READ
       is not a school whose SMTP is broken, so the row says
       `custom-unresolved`, not `custom`: the Settings panel tells the
       admin different things for each, and "your SMTP is misconfigured"
       is the wrong instruction for a database blip. */
    expect(failureVia('custom-unresolved')).toHaveLength(1);
    expect(failureVia('custom')).toHaveLength(0);
    /* And the reason names the READ failure — so "try again" is the
       obvious next step — instead of claiming the school does not exist. */
    expect(String(failureVia('custom-unresolved')[0].filter.error)).toMatch(/could not be read/i);
    expect(String(failureVia('custom-unresolved')[0].filter.error)).not.toMatch(/was not found/i);
  });

  test('a failed settings read is NOT cached — the next send re-resolves', async () => {
    invalidateSmtpCache('sch_readfail2');
    mockSchoolDoc = customSchool('sch_readfail2');
    mockSchoolReadThrows = true;

    expect(await otp('sch_readfail2', 'a@readfail2.example')).toBe(false);

    mockSchoolReadThrows = false;      // the database recovers
    expect(await otp('sch_readfail2', 'b@readfail2.example')).toBe(true);

    // It went to the school's OWN SMTP, not to Msingi's mailbox.
    expect(customAttempts()).toHaveLength(1);
    expect(platformAttempts()).toHaveLength(0);
  });

  test('a demo tenant never sends real mail', async () => {
    invalidateSmtpCache('sch_demo_sandbox');
    mockSchoolDoc = plainSchool('sch_demo_sandbox');
    mockDemoVerdict = 'suppress';

    const ok = await otp('sch_demo_sandbox', 'parent@demo-sandbox.example');

    expect(ok).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);
  });

  test('a school whose demo status cannot be verified does NOT send (the sandbox fails closed)', async () => {
    invalidateSmtpCache('sch_demo_unknown');
    mockSchoolDoc = plainSchool('sch_demo_unknown');
    mockDemoVerdict = 'unknown';

    const ok = await otp('sch_demo_unknown', 'parent@demo-unknown.example');

    expect(ok).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);
  });

  /* The failure row's dedupe key must include the sender. Without it,
     the school's own SMTP failing and the platform failing with the SAME
     error text for the same subject in the same hour shared one row, and
     the last write flipped that row's `via` - which is exactly the
     "cannot tell which sender failed" ambiguity this change set out to
     remove. */
  test('two failures with the same text but different senders are two different rows', async () => {
    await _logEmailFailure({
      schoolId: 'sch_via', subject: 'Same subject', to: 'a@parent.test',
      via: 'custom', error: new Error('Timeout'),
    });
    await _logEmailFailure({
      schoolId: 'sch_via', subject: 'Same subject', to: 'a@parent.test',
      via: 'platform', error: new Error('Timeout'),
    });

    expect(mockFailureLogs).toHaveLength(2);
    const keys = mockFailureLogs.map((f) => JSON.stringify(f.filter));
    expect(new Set(keys).size).toBe(2);
    expect(mockFailureLogs[0].filter.via).toBe('custom');
    expect(mockFailureLogs[1].filter.via).toBe('platform');
  });

  test('the school document records the failure so the admin sees a red badge', async () => {
    invalidateSmtpCache('sch_strict3');
    mockSchoolDoc = customSchool('sch_strict3');
    mockSendMailImpl = (config) => config.auth.user === 'school@test.example'
      ? Promise.reject(new Error('535 Authentication failed'))
      : Promise.resolve({});

    await otp('sch_strict3', 'parent@strict3.example');

    const call = mockSchoolUpdates.find(c => c.filter.id === 'sch_strict3' && c.update.$set && c.update.$set.smtpLastError);
    expect(call).toBeDefined();
    expect(call.update.$set.smtpLastError).toMatch(/Authentication failed/);
  });

  test('a school whose SMTP password cannot be decrypted does NOT use the platform sender', async () => {
    invalidateSmtpCache('sch_decrypt');
    mockSchoolDoc = customSchool('sch_decrypt');
    mockDecryptThrows = true;

    const ok = await otp('sch_decrypt', 'parent@decrypt.example');

    expect(ok).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);
    expect(platformAttempts()).toHaveLength(0);
    expect(failureVia('custom')).toHaveLength(1);
  });

  test('a school whose server SMTP_ENCRYPTION_KEY is missing does NOT use the platform sender', async () => {
    invalidateSmtpCache('sch_nokey');
    mockSchoolDoc = customSchool('sch_nokey');
    mockSmtpEncryptReady = false;

    const ok = await otp('sch_nokey', 'parent@nokey.example');

    expect(ok).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);
    expect(platformAttempts()).toHaveLength(0);
    expect(failureVia('custom')).toHaveLength(1);
    expect(mockFailureLogs[0].update.$set.via).toBe('custom');
  });

  test('a school with custom SMTP is never charged against the platform quota', async () => {
    invalidateSmtpCache('sch_quota_free');
    mockSchoolDoc = customSchool('sch_quota_free');

    for (let i = 0; i < 12; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const ok = await notify('sch_quota_free', `p${i}@quota-free.example`);
      expect(ok).toBe(true);
    }

    expect(mockQuotaRows.size).toBe(0);
    expect(platformAttempts()).toHaveLength(0);
  });
});

describe('PLATFORM SENDER — only for schools with no SMTP; 10 notifications/day', () => {
  test('a school with no SMTP of its own still sends through the platform sender', async () => {
    invalidateSmtpCache('sch_plain');
    mockSchoolDoc = plainSchool('sch_plain');

    const ok = await notify('sch_plain', 'parent@plain.example');

    expect(ok).toBe(true);
    expect(platformAttempts()).toHaveLength(1);
    expect(mockCapturedMails[0].mailOpts.from).toBe('"Test School via Msingi" <platform@example.com>');
  });

  test('the 11th notification of the day for the same school is blocked', async () => {
    invalidateSmtpCache('sch_cap');
    mockSchoolDoc = plainSchool('sch_cap');

    for (let i = 1; i <= 10; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const ok = await notify('sch_cap', `p${i}@cap.example`);
      expect(ok).toBe(true);
    }
    expect(platformAttempts()).toHaveLength(10);

    const blocked = await notify('sch_cap', 'p11@cap.example');

    expect(blocked).toBe(false);
    // No 11th attempt was made against the platform sender.
    expect(platformAttempts()).toHaveLength(10);
  });

  test('a blocked 11th notification is recorded as via:platform-quota', async () => {
    invalidateSmtpCache('sch_cap2');
    mockSchoolDoc = plainSchool('sch_cap2');

    for (let i = 1; i <= 10; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await notify('sch_cap2', `p${i}@cap2.example`);
    }
    mockFailureLogs.length = 0;

    await notify('sch_cap2', 'p11@cap2.example');

    const quotaRows = failureVia('platform-quota');
    expect(quotaRows).toHaveLength(1);
    expect(quotaRows[0].filter.scope).toBe('sch_cap2');
    expect(quotaRows[0].update.$set.via).toBe('platform-quota');
    expect(String(quotaRows[0].filter.error)).toMatch(/10/);
    expect(String(quotaRows[0].filter.error)).toMatch(/notification/i);
  });

  test('transactional mail is NOT counted against the notification allowance', async () => {
    invalidateSmtpCache('sch_tx');
    mockSchoolDoc = plainSchool('sch_tx');

    for (let i = 1; i <= 15; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const ok = await otp('sch_tx', `t${i}@tx.example`);
      expect(ok).toBe(true);
    }

    const day = new Date().toISOString().slice(0, 10);
    const row = mockQuotaRows.get(`sch_tx|${day}`);
    expect(row.count).toBe(0);
    expect(row.transactional).toBe(15);

    /* It is still platform mail, so the shared safety cap must see it. */
    expect(mockQuotaRows.get(`__platform__|${day}`).count).toBe(15);
  });

  test('invoice created/due/overdue alerts are transactional and skip the school bucket', async () => {
    invalidateSmtpCache('sch_inv');
    mockSchoolDoc = plainSchool('sch_inv');

    const base = {
      recipientName: 'Parent', studentName: 'Pupil', invoiceNumber: 'INV-1',
      currency: 'KES', dueDate: '2026-12-20',
      schoolName: 'Quota School', schoolEmail: '', schoolId: 'sch_inv', appUrl: 'https://app.example',
    };
    expect(await sendFeeInvoiceCreatedAlert({ ...base, recipientEmail: 'c@inv.example', total: 100 })).toBe(true);
    expect(await sendInvoiceOverdueAlert({ ...base, recipientEmail: 'o@inv.example', balance: 100 })).toBe(true);
    expect(await sendInvoiceDueSoonAlert({ ...base, recipientEmail: 'd@inv.example', balance: 100, daysRemaining: 3 })).toBe(true);

    const day = new Date().toISOString().slice(0, 10);
    const row = mockQuotaRows.get(`sch_inv|${day}`);
    expect(row.count).toBe(0);
    expect(row.transactional).toBe(3);
    expect(mockQuotaRows.get(`__platform__|${day}`).count).toBe(3);
  });

  test('a present-but-unusable schoolId fails closed instead of sending uncapped', async () => {
    invalidateSmtpCache('');
    const before = mockCapturedMails.length;
    const ok = await sendMessageNotification({
      recipientName: 'Parent', recipientEmail: 'x@bad.example', senderName: 'S',
      subject: 'Notice', preview: 'A notice.', schoolName: 'Quota School',
      schoolEmail: '', schoolId: '', isDirect: false, appUrl: 'https://app.example',
    });
    expect(ok).toBe(false);
    expect(mockCapturedMails).toHaveLength(before);
  });

  test('a school that used its 10 notifications can still send a password reset', async () => {
    invalidateSmtpCache('sch_mixed');
    mockSchoolDoc = plainSchool('sch_mixed');

    for (let i = 1; i <= 10; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await notify('sch_mixed', `n${i}@mixed.example`);
    }
    expect((await notify('sch_mixed', 'n11@mixed.example'))).toBe(false);

    const ok = await otp('sch_mixed', 'reset@mixed.example');
    expect(ok).toBe(true);
  });

  test('a duplicated quota counter (a missing unique index) fails the cap closed instead of sending', async () => {
    invalidateSmtpCache('sch_dup');
    mockSchoolDoc = plainSchool('sch_dup');

    /* Two counters for the same school-day. The UNIQUE index on
       (schoolId, day) prevents this, and ensureIndexes() runs BEFORE
       app.listen() — but index creation is reported and not fatal, so a
       failed build would leave the cap quietly broken: the conditional
       increment could push EACH counter up to the limit, and "10 a day"
       would become "10 per counter". The cap must fail CLOSED. */
    const day = new Date().toISOString().slice(0, 10);
    mockQuotaDuplicates.set(`sch_dup|${day}`, 1);

    const ok = await notify('sch_dup', 'parent@dup.example');

    expect(ok).toBe(false);
    // Nothing was handed to the platform sender.
    expect(platformAttempts()).toHaveLength(0);
    expect(mockCapturedMails).toHaveLength(0);
    // And the refusal is visible, not silent.
    const rows = failureVia('platform-quota-error');
    expect(rows).toHaveLength(1);
    expect(rows[0].filter.scope).toBe('sch_dup');
    expect(String(rows[0].filter.error)).toMatch(/counter/i);
  });

  test('each school has its own daily allowance', async () => {
    invalidateSmtpCache('sch_capA');
    invalidateSmtpCache('sch_capB');
    mockSchoolDoc = plainSchool('sch_capA');

    for (let i = 1; i <= 10; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await notify('sch_capA', `a${i}@capA.example`);
    }
    expect((await notify('sch_capA', 'a11@capA.example'))).toBe(false);

    mockSchoolDoc = plainSchool('sch_capB');
    const ok = await notify('sch_capB', 'b1@capB.example');
    expect(ok).toBe(true);
  });

  test('the allowance is per day — yesterday\'s exhausted bucket does not block today', async () => {
    invalidateSmtpCache('sch_day');
    mockSchoolDoc = plainSchool('sch_day');

    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    mockQuotaRows.set(`sch_day|${yesterday}`, { id: 'old', schoolId: 'sch_day', day: yesterday, count: 10 });

    const ok = await notify('sch_day', 'today@day.example');
    expect(ok).toBe(true);
    expect(platformAttempts()).toHaveLength(1);
  });

  test('the counter rolls over when the UTC day changes', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
    try {
      jest.setSystemTime(new Date('2026-12-04T23:59:30.000Z'));
      invalidateSmtpCache('sch_roll');
      mockSchoolDoc = plainSchool('sch_roll');

      for (let i = 1; i <= 10; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const ok = await notify('sch_roll', `r${i}@roll.example`);
        expect(ok).toBe(true);
      }
      expect((await notify('sch_roll', 'r11@roll.example'))).toBe(false);

      jest.setSystemTime(new Date('2026-12-05T00:00:30.000Z'));
      const ok = await notify('sch_roll', 'r12@roll.example');
      expect(ok).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('platform-level mail (no school) is not charged against a school allowance', async () => {
    mockSchoolDoc = plainSchool('sch_never');
    const ok = await sendLoginOTP({
      name: 'Anyone', email: 'anyone@nowhere.example', otp: '123456',
      schoolName: 'Msingi', schoolEmail: '', schoolId: null,
    });

    expect(ok).toBe(true);
    expect(mockQuotaRows.size).toBe(0);
  });

  test('a platform-path delivery failure is recorded as via:platform', async () => {
    invalidateSmtpCache('sch_pfail');
    mockSchoolDoc = plainSchool('sch_pfail');
    mockSendMailImpl = () => Promise.reject(new Error('550 5.4.6 Unusual sending activity detected'));

    const ok = await otp('sch_pfail', 'pfail@plain.example');

    expect(ok).toBe(false);
    expect(failureVia('platform')).toHaveLength(1);
    expect(failureVia('platform')[0].filter.scope).toBe('sch_pfail');
  });
});
