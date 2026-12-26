/* ============================================================
   server/utils/email.js — school-addressed mail routing + failure log

   Pins the fix for "school mail leaving through the platform sender":
   trial reminders, system-update notices and plan-expiry reminders used
   to call _send (platform identity) directly and could never use a
   school's custom SMTP; sendSmartReminder never awaited _wrap (sending
   a Promise object as HTML) and dropped the school logo. All four now
   go through _sendAsSchool with the schoolId threaded from their
   callers, so a configured school sends from its own address and an
   unconfigured one falls back to platform exactly as before.

   Also pins the failure log: every failed send upserts one hourly-
   deduped row into `email_failures` (scope = schoolId, or
   '__platform__' for platform mail), which backs the school Settings
   list (GET /settings/school/smtp/failures) and the platform feed
   (GET /platform/email-failures).

   nodemailer is mocked; sendMail behaviour is keyed off which account
   created the transporter, and every captured mail is inspectable.
   ============================================================ */
'use strict';

process.env.SMTP_USER      = 'platform@example.com';
process.env.SMTP_PASS      = 'platformpass';
process.env.PLATFORM_EMAIL = 'platform@example.com';

let mockSchoolDoc      = null;
let mockUpdateOneCalls = [];
let mockSendMailImpl   = () => Promise.resolve({});
let mockCapturedMails      = [];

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
      updateOne: jest.fn((filter, update, options) => {
        mockUpdateOneCalls.push({ filter, update, options });
        return Promise.resolve({ matchedCount: 1 });
      }),
      deleteMany: jest.fn(() => Promise.resolve({ deletedCount: 0 })),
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

const {
  sendTrialReminder,
  sendSystemUpdateNotice,
  sendPlanExpiryReminder,
  sendSmartReminder,
  sendContactConfirmation,
  sendRecruitmentApplicationReceived,
  sendRecruitmentInterview,
  outreachReady,
  sendOutreach,
  invalidateSmtpCache,
} = require('../utils/email');

beforeEach(() => {
  mockSchoolDoc    = null;
  mockUpdateOneCalls = [];
  mockSendMailImpl   = () => Promise.resolve({});
  mockCapturedMails      = [];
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

const lastMail = () => mockCapturedMails[mockCapturedMails.length - 1];

describe('school-addressed platform mail routes through the school SMTP', () => {
  test('trial reminder uses the school address when custom SMTP is configured', async () => {
    invalidateSmtpCache('sch_trial_custom');
    mockSchoolDoc = customSchool('sch_trial_custom');

    const ok = await sendTrialReminder({
      adminName: 'Ada', adminEmail: 'ada@test.example', schoolName: 'Test School',
      schoolEmail: '', schoolId: 'sch_trial_custom', plan: 'standard', daysLeft: 3, trialEnds: '1 Jan 2027',
    });

    expect(ok).toBe(true);
    expect(lastMail().mailOpts.from).toBe('"Test School" <school@test.example>');
    // No fallback error recorded — the custom path succeeded.
    expect(mockUpdateOneCalls.find(c => c.filter.id === 'sch_trial_custom' && c.update.$set?.smtpLastError)).toBeUndefined();
  });

  test('trial reminder falls back to the platform sender with the school name when no custom SMTP', async () => {
    invalidateSmtpCache('sch_trial_plain');
    mockSchoolDoc = { id: 'sch_trial_plain', name: 'Plain School', email: 'office@plain.example', smtpEnabled: false };

    const ok = await sendTrialReminder({
      adminName: 'Ada', adminEmail: 'ada@plain.example', schoolName: 'Plain School',
      schoolEmail: '', schoolId: 'sch_trial_plain', plan: 'standard', daysLeft: 1, trialEnds: '1 Jan 2027',
    });

    expect(ok).toBe(true);
    expect(lastMail().mailOpts.from).toBe('"Plain School via Msingi" <platform@example.com>');
  });

  test('system-update notice uses the school address when custom SMTP is configured', async () => {
    invalidateSmtpCache('sch_sys_custom');
    mockSchoolDoc = customSchool('sch_sys_custom');

    const ok = await sendSystemUpdateNotice({
      adminName: 'Ada', adminEmail: 'ada@test.example', schoolName: 'Test School',
      schoolEmail: '', schoolId: 'sch_sys_custom',
      title: 'Maintenance', description: 'Downtime Sunday', type: 'maintenance',
      scheduledAt: null, affectsAt: null,
    });

    expect(ok).toBe(true);
    expect(lastMail().mailOpts.from).toBe('"Test School" <school@test.example>');
  });

  test('plan-expiry reminder uses the school address when custom SMTP is configured', async () => {
    invalidateSmtpCache('sch_plan_custom');
    mockSchoolDoc = customSchool('sch_plan_custom');

    const ok = await sendPlanExpiryReminder({
      adminName: 'Ada', adminEmail: 'ada@test.example', schoolName: 'Test School',
      schoolEmail: '', schoolId: 'sch_plan_custom', plan: 'base', daysLeft: 7, expiresAt: '1 Feb 2027',
    });

    expect(ok).toBe(true);
    expect(lastMail().mailOpts.from).toBe('"Test School" <school@test.example>');
  });

  test('smart reminder sends real HTML (awaited wrap), not a Promise object', async () => {
    invalidateSmtpCache('sch_smart');
    mockSchoolDoc = { id: 'sch_smart', name: 'Plain School', email: 'office@plain.example', smtpEnabled: false };

    const ok = await sendSmartReminder({
      recipientName: 'Teacher', recipientEmail: 't@plain.example',
      title: 'Mark registers', lines: ['3 unmarked registers'],
      schoolName: 'Plain School', schoolEmail: '', schoolId: 'sch_smart',
    });

    expect(ok).toBe(true);
    expect(typeof lastMail().mailOpts.html).toBe('string');
    expect(lastMail().mailOpts.html).toMatch(/Mark registers/);
  });

  test('recruitment application acknowledgement is school-branded, carries the reference and escapes input', async () => {
    invalidateSmtpCache('sch_recruit');
    mockSchoolDoc = { id: 'sch_recruit', name: 'Trinity School', email: 'office@trinity.example', smtpEnabled: false };

    const ok = await sendRecruitmentApplicationReceived({
      to: 'jane@example.com', name: 'Jane <Wanjiku>', jobTitle: 'Maths & Physics',
      reference: 'JOB-2026-ABC123', schoolName: 'Trinity School',
      schoolEmail: 'office@trinity.example', schoolId: 'sch_recruit',
    });

    expect(ok).toBe(true);
    const mail = lastMail().mailOpts;
    expect(mail.subject).toContain('JOB-2026-ABC123');
    expect(mail.subject).toContain('Maths & Physics');
    expect(mail.html).toContain('Jane &lt;Wanjiku&gt;');
    expect(mail.html).toContain('JOB-2026-ABC123');
    expect(mail.html).toContain('Trinity School');
    expect(mail.html).not.toMatch(/match score|matchScore|shortlist result/i);
  });

  test('interview invitation carries the slot, format, link and escaped notes; update uses a different subject', async () => {
    invalidateSmtpCache('sch_recruit2');
    mockSchoolDoc = { id: 'sch_recruit2', name: 'Trinity School', email: 'office@trinity.example', smtpEnabled: false };

    const interview = {
      title: 'Panel <Round>', scheduledAt: '2026-12-25T10:30', durationMinutes: 45, mode: 'video',
      location: 'https://meet.example/room?a=1&b=2', notes: 'Bring <portfolio> & ID',
    };
    const ok = await sendRecruitmentInterview({
      to: 'jane@example.com', name: 'Jane Wanjiku', jobTitle: 'Maths & Physics', reference: 'JOB-2026-ABC123',
      interview, schoolName: 'Trinity School', schoolEmail: 'office@trinity.example', schoolId: 'sch_recruit2',
    });
    expect(ok).toBe(true);
    const invite = lastMail().mailOpts;
    expect(invite.subject).toBe('Interview invitation — Maths & Physics (JOB-2026-ABC123)');
    expect(invite.html).toContain('25 Dec 2026');
    expect(invite.html).toContain('10:30 (school time)');
    expect(invite.html).toContain('45 minutes');
    expect(invite.html).toContain('Video call');
    expect(invite.html).toContain('href="https://meet.example/room?a=1&amp;b=2"');
    expect(invite.html).toContain('Bring &lt;portfolio&gt; &amp; ID');
    expect(invite.html).toContain('Panel &lt;Round&gt;');

    const updated = await sendRecruitmentInterview({
      to: 'jane@example.com', name: 'Jane Wanjiku', jobTitle: 'Maths & Physics', reference: 'JOB-2026-ABC123',
      interview: { ...interview, scheduledAt: '2026-12-25T14:00', mode: 'in_person', location: 'Staff room' },
      isUpdate: true, schoolName: 'Trinity School', schoolEmail: 'office@trinity.example', schoolId: 'sch_recruit2',
    });
    expect(updated).toBe(true);
    const update = lastMail().mailOpts;
    expect(update.subject).toBe('Interview updated — Maths & Physics (JOB-2026-ABC123)');
    expect(update.html).toContain('Interview updated');
    expect(update.html).toContain('14:00 (school time)');
    expect(update.html).toContain('In person');
    expect(update.html).toContain('Staff room');
    expect(update.html).not.toContain('href="https://meet.example');
  });
});

describe('email failure log', () => {
  test('a failed custom send upserts an email_failures row scoped to the school', async () => {
    invalidateSmtpCache('sch_faillog');
    mockSchoolDoc = customSchool('sch_faillog');
    mockSendMailImpl = (config) => config.auth?.user === 'school@test.example'
      ? Promise.reject(new Error('535 Authentication failed'))
      : Promise.resolve({});

    const { sendLoginOTP } = require('../utils/email');
    await sendLoginOTP({
      name: 'Parent', email: 'p@test.example', otp: '123456',
      schoolName: 'Test School', schoolEmail: '', schoolId: 'sch_faillog',
    });

    const logCall = mockUpdateOneCalls.find(c => c.filter.scope === 'sch_faillog');
    expect(logCall).toBeDefined();
    expect(logCall.options).toMatchObject({ upsert: true });
    expect(logCall.update.$inc).toMatchObject({ count: 1 });
    expect(logCall.update.$set.via).toBe('custom');
  });

  test('a failed platform send is logged under the platform scope', async () => {
    mockSendMailImpl = () => Promise.reject(new Error('connection refused'));

    await sendContactConfirmation({ name: 'Visitor', email: 'v@example.com', institution: 'Acme' });

    const logCall = mockUpdateOneCalls.find(c => c.filter.scope === '__platform__');
    expect(logCall).toBeDefined();
    expect(logCall.update.$set.via).toBe('platform');
  });
});

describe('prospect outreach sender', () => {
  test('is fail-closed until enabled in database settings with a monitored Reply-To', () => {
    /* Second arg is the platform sender's readiness (resolved from DB
       settings, env fallback) - outreach cannot send without it. */
    expect(outreachReady({ enabled: false, replyTo: 'sales@example.com' }, true)).toBe(false);
    expect(outreachReady({ enabled: true, replyTo: '' }, true)).toBe(false);
    expect(outreachReady({ enabled: true, replyTo: 'not-an-email' }, true)).toBe(false);
    expect(outreachReady({ enabled: true, replyTo: 'sales@example.com' }, true)).toBe(true);
    expect(outreachReady({ enabled: true, replyTo: 'sales@example.com' }, false)).toBe(false);
  });

  test('sends HTML, plain text, human Reply-To and unsubscribe headers', async () => {
    const settings = { enabled: true, replyTo: 'sales@example.com', fromName: 'Msingi Schools Team' };
    const sent = await sendOutreach({
      to: 'school@example.com', subject: 'Hello', html: '<p>Hello</p>', text: 'Hello',
      settings, headers: { 'List-Unsubscribe': '<https://example.com/unsubscribe>' },
    });
    expect(sent).toBe(true);
    expect(lastMail().mailOpts).toEqual(expect.objectContaining({
      from: '"Msingi Schools Team" <platform@example.com>',
      replyTo: 'sales@example.com', text: 'Hello',
      headers: { 'List-Unsubscribe': '<https://example.com/unsubscribe>' },
    }));
  });
});
