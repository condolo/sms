/* ============================================================
   server/utils/email.js — PLATFORM_SMTP_DAILY_LIMIT, the deployment's
   only kill switch for the platform sender (v5.297.3)

   The platform mailbox is blocked by the provider in production
   ("550 5.4.6 Unusual sending activity detected"). This environment
   variable is how an operator stops the platform account from being
   used for school email at all, so its semantics have to be exact:

     0        -> the platform sender is not used for school email
     < 0      -> ALSO disabled. It must NOT quietly become the default,
                 or the kill switch only fails visible in send volume.
     unset    -> the default, 8
     garbage  -> the default, 8

   The limit is read once at module load, so each case re-requires the
   module with a fresh registry.

   Only the model layer and nodemailer are mocked; no MongoDB.
   ============================================================ */
'use strict';

process.env.SMTP_USER      = 'platform@example.com';
process.env.SMTP_PASS      = 'platformpass';
process.env.PLATFORM_EMAIL = 'platform@example.com';

let mockSchoolDoc        = null;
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
            row = { id: 'quota-row', count: 0, ...(update.$setOnInsert || {}) };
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
          if (filter.count && typeof filter.count.$lt === 'number' && !(row.count < filter.count.$lt)) return null;
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) row[k] = (row[k] || 0) + v;
          }
          return { ...row };
        }),
        findOne: jest.fn((filter) => {
          const row = mockQuotaRows.get(keyOf(filter));
          const doc = row ? { ...row } : null;
          /* A real mongoose Query is BOTH awaitable and lean()-able. */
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
      return Promise.resolve({ messageId: 'test' });
    }),
  })),
}));

/* Re-require the module with a given value of the environment variable. */
function loadWithLimit(raw) {
  jest.resetModules();
  if (raw === undefined) delete process.env.PLATFORM_SMTP_DAILY_LIMIT;
  else process.env.PLATFORM_SMTP_DAILY_LIMIT = raw;
  // eslint-disable-next-line global-require
  return require('../utils/email');
}

const plainSchool = (id) => ({
  id, name: 'Plain School', email: 'office@plain.example', systemEmail: null,
  smtpEnabled: false,
});

const failureVia = (via) => mockFailureLogs.filter((f) => f.update && f.update.$set && f.update.$set.via === via);

beforeEach(() => {
  mockSchoolDoc = null;
  mockQuotaRows.clear();
  mockFailureLogs.length = 0;
  mockCapturedMails.length = 0;
});

afterEach(() => {
  delete process.env.PLATFORM_SMTP_DAILY_LIMIT;
});

describe('PLATFORM_SMTP_DAILY_LIMIT — the platform sender kill switch', () => {
  test('a limit of 0 means the platform sender is NOT used for school email at all', async () => {
    const email = loadWithLimit('0');
    mockSchoolDoc = plainSchool('sch_limit0');

    const ok = await email.sendLoginOTP({
      name: 'Parent', email: 'p@limit0.example', otp: '123456',
      schoolName: 'Plain School', schoolEmail: '', schoolId: 'sch_limit0',
    });

    expect(ok).toBe(false);
    // Nothing left the process, and no counter row was even written.
    expect(mockCapturedMails).toHaveLength(0);
    expect(mockQuotaRows.size).toBe(0);
    // And the refusal is visible.
    expect(failureVia('platform-quota')).toHaveLength(1);
  });

  test('a NEGATIVE limit also means disabled — it must not silently become the default 8', async () => {
    const email = loadWithLimit('-1');

    expect(email.PLATFORM_DAILY_LIMIT).toBe(0);

    mockSchoolDoc = plainSchool('sch_limitneg');
    const ok = await email.sendLoginOTP({
      name: 'Parent', email: 'p@limitneg.example', otp: '123456',
      schoolName: 'Plain School', schoolEmail: '', schoolId: 'sch_limitneg',
    });

    expect(ok).toBe(false);
    expect(mockCapturedMails).toHaveLength(0);
    expect(mockQuotaRows.size).toBe(0);
  });

  test('the default is 8 when the variable is not set', () => {
    const email = loadWithLimit(undefined);
    expect(email.PLATFORM_DAILY_LIMIT).toBe(8);
  });

  test('a non-numeric value falls back to the default of 8', () => {
    const email = loadWithLimit('not-a-number');
    expect(email.PLATFORM_DAILY_LIMIT).toBe(8);
  });

  test('a school with its own SMTP is unaffected by the platform kill switch', async () => {
    const email = loadWithLimit('0');
    mockSchoolDoc = {
      id: 'sch_own_smtp', name: 'Own SMTP School', email: 'office@own.example', systemEmail: null,
      smtpEnabled: true, smtpHost: 'smtp.example.com', smtpPort: 587, smtpSecure: false,
      smtpUser: 'school@own.example', smtpPassEnc: 'iv:tag:ct',
      smtpFromName: 'Own SMTP School', smtpFromEmail: 'school@own.example',
    };

    const ok = await email.sendLoginOTP({
      name: 'Parent', email: 'p@own.example', otp: '123456',
      schoolName: 'Own SMTP School', schoolEmail: '', schoolId: 'sch_own_smtp',
    });

    expect(ok).toBe(true);
    expect(mockCapturedMails).toHaveLength(1);
    expect(mockCapturedMails[0].config.auth.user).toBe('school@own.example');
    expect(mockQuotaRows.size).toBe(0);
  });
});