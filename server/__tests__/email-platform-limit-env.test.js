/* ============================================================
   server/utils/email.js — the two platform-sender daily caps

   THE TWO CAPS
   ------------
   • PLATFORM_SMTP_DAILY_LIMIT (default 10) — per school, per UTC day,
     NON-TRANSACTIONAL mail only. Announcements, reminders, digests and
     alerts count. Account, security and payment mail does not.
   • PLATFORM_SMTP_GLOBAL_DAILY_LIMIT (default 250) — platform-wide,
     ALL platform-sender school mail. This is the safety net under the
     provider's 300/day.

   SEMANTICS PINNED HERE
   ---------------------
     0        -> that allowance is disabled. The per-school 0 is the
                 deployment's kill switch for ALL school mail (transactional
                 included — turning the sender off must not leave a path).
     < 0      -> ALSO disabled. It must NOT quietly become the default.
     unset    -> 10 / 250
     garbage  -> 10 / 250

   The limits are read once at module load, so each case re-requires the
   module with a fresh registry. Only the model layer and nodemailer are
   mocked; no MongoDB.
   ============================================================ */
'use strict';

process.env.SMTP_USER      = 'platform@example.com';
process.env.SMTP_PASS      = 'platformpass';
process.env.PLATFORM_EMAIL = 'platform@example.com';

let mockSchoolDoc        = null;
let mockSendMailImpl     = () => Promise.resolve({ messageId: 'test' });
const mockQuotaRows      = new Map();
const mockFailureLogs    = [];
const mockCapturedMails  = [];

jest.mock('../utils/model', () => ({
  _model: jest.fn((col) => {
    if (col === 'email_quota') {
      const keyOf = (f) => `${f.schoolId}|${f.day}`;
      return {
        updateOne: jest.fn(async (filter, update, options) => {
          const key = keyOf(filter);
          let row = mockQuotaRows.get(key);
          if (!row && options && options.upsert) {
            row = { id: 'quota-row', count: 0, transactional: 0, ...(update.$setOnInsert || {}) };
            mockQuotaRows.set(key, row);
          }
          if (row && update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) row[k] = (row[k] || 0) + v;
          }
          return { matchedCount: row ? 1 : 0 };
        }),
        findOneAndUpdate: jest.fn(async (filter, update) => {
          const row = mockQuotaRows.get(keyOf(filter));
          if (!row) return null;
          const field = Object.keys(update.$inc || {})[0] || 'count';
          if (filter[field] && typeof filter[field].$lt === 'number' && !(row[field] < filter[field].$lt)) {
            return null;
          }
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) row[k] = (row[k] || 0) + v;
          }
          return { ...row };
        }),
        findOne: jest.fn((filter) => {
          const row = mockQuotaRows.get(keyOf(filter));
          const doc = row ? { ...row } : null;
          return {
            lean: () => Promise.resolve(doc),
            then: (res, rej) => Promise.resolve(doc).then(res, rej),
          };
        }),
        countDocuments: jest.fn(async (filter) => (mockQuotaRows.has(keyOf(filter)) ? 1 : 0)),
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
      findOne: () => ({ lean: () => Promise.resolve(mockSchoolDoc) }),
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
  demoSandboxVerdict: jest.fn(() => Promise.resolve('allow')),
  demoSandboxAllows: jest.fn(() => Promise.resolve(true)),
  isDemoSchool: jest.fn(() => Promise.resolve(false)),
}));

jest.mock('nodemailer', () => ({
  createTransport: jest.fn((config) => ({
    sendMail: jest.fn((mailOpts) => {
      mockCapturedMails.push({ config, mailOpts });
      return mockSendMailImpl(config, mailOpts);
    }),
  })),
}));

/* Re-require the module with the given cap values. `undefined` leaves a
   variable unset so the default is exercised. */
function loadWithLimits({ school, global } = {}) {
  jest.resetModules();
  if (school === undefined) delete process.env.PLATFORM_SMTP_DAILY_LIMIT;
  else process.env.PLATFORM_SMTP_DAILY_LIMIT = school;
  if (global === undefined) delete process.env.PLATFORM_SMTP_GLOBAL_DAILY_LIMIT;
  else process.env.PLATFORM_SMTP_GLOBAL_DAILY_LIMIT = global;
  // eslint-disable-next-line global-require
  return require('../utils/email');
}

const plainSchool = (id) => ({
  id, name: 'Plain School', email: 'office@plain.example', systemEmail: null,
  smtpEnabled: false,
});

const failureVia = (via) => mockFailureLogs.filter((f) => f.update && f.update.$set && f.update.$set.via === via);

const otp = (email, schoolId) => ({
  name: 'Parent', email, otp: '123456', schoolName: 'Plain School', schoolEmail: '', schoolId,
});

const notify = (email, schoolId) => ({
  recipientName: 'Parent', recipientEmail: email, senderName: 'Plain School',
  subject: 'School notice', preview: 'A notice from the school.',
  schoolName: 'Plain School', schoolEmail: '', schoolId, isDirect: false, appUrl: 'https://app.example',
});

beforeEach(() => {
  mockSchoolDoc = null;
  mockSendMailImpl = () => Promise.resolve({ messageId: 'test' });
  mockQuotaRows.clear();
  mockFailureLogs.length = 0;
  mockCapturedMails.length = 0;
});

afterEach(() => {
  delete process.env.PLATFORM_SMTP_DAILY_LIMIT;
  delete process.env.PLATFORM_SMTP_GLOBAL_DAILY_LIMIT;
});

describe('PLATFORM_SMTP_DAILY_LIMIT — per-school notification cap', () => {
  test('a limit of 0 disables the platform sender for ALL school mail, including transactional', async () => {
    const email = loadWithLimits({ school: '0' });
    mockSchoolDoc = plainSchool('sch_limit0');

    const notification = await email.sendMessageNotification(notify('p@limit0.example', 'sch_limit0'));
    const reset = await email.sendLoginOTP(otp('reset@limit0.example', 'sch_limit0'));

    expect(notification).toBe(false);
    expect(reset).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);
    expect(mockQuotaRows.size).toBe(0);
    expect(failureVia('platform-quota')).toHaveLength(2);
  });

  test('a NEGATIVE limit also means disabled — it must not silently become the default 10', async () => {
    const email = loadWithLimits({ school: '-1' });
    expect(email.PLATFORM_DAILY_LIMIT).toBe(0);

    mockSchoolDoc = plainSchool('sch_limitneg');
    const ok = await email.sendMessageNotification(notify('p@limitneg.example', 'sch_limitneg'));

    expect(ok).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);
    expect(mockQuotaRows.size).toBe(0);
  });

  test('the default is 10 when the variable is not set', () => {
    const email = loadWithLimits({});
    expect(email.PLATFORM_DAILY_LIMIT).toBe(10);
  });

  test('a non-numeric value falls back to the default of 10', () => {
    const email = loadWithLimits({ school: 'not-a-number' });
    expect(email.PLATFORM_DAILY_LIMIT).toBe(10);
  });

  test('an out-of-range value falls back to the default instead of removing the cap', () => {
    const huge = loadWithLimits({ school: '99999999999999999999', global: '100001' });
    expect(huge.PLATFORM_DAILY_LIMIT).toBe(10);
    expect(huge.PLATFORM_GLOBAL_DAILY_LIMIT).toBe(250);
  });

  test('transactional mail is exempt from the per-school cap', async () => {
    const email = loadWithLimits({ school: '2' });
    mockSchoolDoc = plainSchool('sch_tx');

    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect(await email.sendLoginOTP(otp(`t${i}@tx.example`, 'sch_tx'))).toBe(true);
    }

    expect(await email.sendMessageNotification(notify('n1@tx.example', 'sch_tx'))).toBe(true);
    expect(await email.sendMessageNotification(notify('n2@tx.example', 'sch_tx'))).toBe(true);
    expect(await email.sendMessageNotification(notify('n3@tx.example', 'sch_tx'))).toBe(false);

    expect(mockCapturedMails).toHaveLength(5);
  });

  test('a school with its own SMTP is unaffected by the platform kill switch', async () => {
    const email = loadWithLimits({ school: '0' });
    mockSchoolDoc = {
      id: 'sch_own_smtp', name: 'Own SMTP School', email: 'office@own.example', systemEmail: null,
      smtpEnabled: true, smtpHost: 'smtp.example.com', smtpPort: 587, smtpSecure: false,
      smtpUser: 'school@own.example', smtpPassEnc: 'iv:tag:ct',
      smtpFromName: 'Own SMTP School', smtpFromEmail: 'school@own.example',
    };

    const ok = await email.sendLoginOTP(otp('p@own.example', 'sch_own_smtp'));

    expect(ok).toBe(true);
    expect(mockCapturedMails).toHaveLength(1);
    expect(mockCapturedMails[0].config.auth.user).toBe('school@own.example');
    expect(mockQuotaRows.size).toBe(0);
  });
});

describe('PLATFORM_SMTP_GLOBAL_DAILY_LIMIT — platform-wide safety cap', () => {
  test('the default is 250 when the variable is not set', () => {
    const email = loadWithLimits({});
    expect(email.PLATFORM_GLOBAL_DAILY_LIMIT).toBe(250);
  });

  test('a negative global limit disables the platform sender', async () => {
    const email = loadWithLimits({ global: '-5' });
    expect(email.PLATFORM_GLOBAL_DAILY_LIMIT).toBe(0);

    mockSchoolDoc = plainSchool('sch_global_off');
    expect(await email.sendMessageNotification(notify('p@global-off.example', 'sch_global_off'))).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);

    /* The GLOBAL kill switch must say so: its via is platform-global-quota
       and its reason names the shared limit, not the school's allowance. */
    const refused = failureVia('platform-global-quota');
    expect(refused).toHaveLength(1);
    expect(String(refused[0].filter.error)).toMatch(/switched off/);
    expect(String(refused[0].filter.error)).not.toMatch(/daily allowance 0/);
  });

  test('platformQuotaState reports a disabled global cap instead of a live allowance', async () => {
    const email = loadWithLimits({ global: '0' });
    const state = await email.platformQuotaState('sch_global_zero');

    expect(state.global).toMatchObject({ limit: 0, disabled: true, remaining: 0 });
    expect(state.global.used).toBeNull();
    expect(state.remaining).toBe(10);
  });

  test('the global cap refuses the send after the shared allowance is used, and releases the school slot', async () => {
    const email = loadWithLimits({ school: '10', global: '5' });
    mockSchoolDoc = plainSchool('sch_global');

    for (let i = 1; i <= 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect(await email.sendMessageNotification(notify(`g${i}@global.example`, 'sch_global'))).toBe(true);
    }

    expect(await email.sendMessageNotification(notify('g6@global.example', 'sch_global'))).toBe(false);
    expect(mockCapturedMails).toHaveLength(5);
    expect(failureVia('platform-global-quota')).toHaveLength(1);

    const day = new Date().toISOString().slice(0, 10);
    /* The school slot taken by the refused send was given back, so the
       school is not punished for a platform-wide refusal. */
    expect(mockQuotaRows.get(`sch_global|${day}`).count).toBe(5);
    expect(mockQuotaRows.get(`__platform__|${day}`).count).toBe(5);
  });

  test('the global cap is shared across schools', async () => {
    const email = loadWithLimits({ school: '10', global: '3' });

    mockSchoolDoc = plainSchool('sch_gA');
    expect(await email.sendMessageNotification(notify('a1@g.example', 'sch_gA'))).toBe(true);
    expect(await email.sendMessageNotification(notify('a2@g.example', 'sch_gA'))).toBe(true);

    mockSchoolDoc = plainSchool('sch_gB');
    expect(await email.sendMessageNotification(notify('b1@g.example', 'sch_gB'))).toBe(true);
    expect(await email.sendMessageNotification(notify('b2@g.example', 'sch_gB'))).toBe(false);

    expect(mockCapturedMails).toHaveLength(3);
    expect(failureVia('platform-global-quota')).toHaveLength(1);
  });

  test('transactional mail consumes the global cap even though it is exempt per school', async () => {
    const email = loadWithLimits({ school: '10', global: '2' });
    mockSchoolDoc = plainSchool('sch_global_tx');

    expect(await email.sendLoginOTP(otp('t1@g.example', 'sch_global_tx'))).toBe(true);
    expect(await email.sendLoginOTP(otp('t2@g.example', 'sch_global_tx'))).toBe(true);
    expect(await email.sendLoginOTP(otp('t3@g.example', 'sch_global_tx'))).toBe(false);

    expect(mockCapturedMails).toHaveLength(2);
    expect(failureVia('platform-global-quota')).toHaveLength(1);
  });
});