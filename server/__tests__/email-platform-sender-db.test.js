/* ============================================================
   server/utils/email.js — platform sender resolved from DB settings

   WHY THIS EXISTS
   ---------------
   The platform sender (used for schools with no SMTP of their own, and
   for platform-level mail) used to be built once at module load from
   env vars only. Switching providers therefore needed a redeploy, and
   Brevo cannot be used that way: it authenticates with an account login
   but only allows a VERIFIED sender as From, so login and From must be
   separable.

   The sender is now resolved from the Platform Console
   (platform_settings, id 'global') with env as the fallback:
     - host/port/secure/login/password/From all come from the DB doc
     - the password is decrypted with platformSecrets
     - From is the configured sender, NOT the login
     - unset DB config falls back to env (Zoho/Gmail unchanged)
     - the resolved sender is cached and invalidated on save

   These tests mock the model + nodemailer so no DB or transport is
   involved; they assert what the resolver HANDS to nodemailer.
   ============================================================ */
'use strict';

const mockSendMail = jest.fn().mockResolvedValue({ messageId: 'x' });
const mockCreateTransport = jest.fn(() => ({ sendMail: mockSendMail }));
jest.mock('nodemailer', () => ({ createTransport: (...a) => mockCreateTransport(...a) }));

let mockSettingsDoc = null;
let mockSchoolDoc = null;
jest.mock('../utils/model', () => ({
  _model: jest.fn((col) => {
    if (col === 'platform_settings') {
      return { findOne: () => ({ lean: () => Promise.resolve(mockSettingsDoc) }) };
    }
    if (col === 'schools') {
      return { findOne: () => ({ lean: () => Promise.resolve(mockSchoolDoc) }) };
    }
    return { findOne: () => ({ lean: () => Promise.resolve(null) }) };
  }),
}));
jest.mock('../utils/demo', () => ({
  DEMO_SANDBOX: { ALLOW: 'allow', SUPPRESS: 'suppress', UNKNOWN: 'unknown' },
  demoSandboxVerdict: jest.fn(() => Promise.resolve('allow')),
  demoSandboxAllows: jest.fn(() => Promise.resolve(true)),
  isDemoSchool: jest.fn(() => Promise.resolve(false)),
}));
jest.mock('../utils/smtpEncrypt', () => ({ decrypt: jest.fn(), smtpEncryptReady: jest.fn(() => true) }));
jest.mock('../utils/platformSecrets', () => ({
  encrypt: jest.fn((v) => 'enc:' + v),
  decrypt: jest.fn((v) => (v === 'enc:brevo-secret' ? 'brevo-secret' : null)),
}));
jest.mock('../utils/notificationTemplates', () => ({
  resolveMessageTemplate: jest.fn(async () => ({ subject: 's', bodyHtml: 'b' })),
}));

function load() {
  jest.resetModules();
  process.env.SMTP_USER = 'env@msingi.io';
  process.env.SMTP_PASS = 'env-pass';
  process.env.SMTP_FROM = 'env@msingi.io';
  process.env.SMTP_HOST = 'smtp.env.test';
  process.env.SMTP_PORT = '587';
  /* eslint-disable-next-line global-require */
  return require('../utils/email');
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSettingsDoc = null;
  mockSchoolDoc = null;
});

describe('platform sender — DB settings first, env fallback', () => {
  test('a configured DB sender is used: host/port/login from the doc, From is the verified sender (not the login)', async () => {
    mockSettingsDoc = {
      smtpHost: 'smtp-relay.brevo.com',
      smtpPort: 587,
      smtpSecure: false,
      smtpUser: 'c87542001@smtp-brevo.com',
      smtpPassEnc: 'enc:brevo-secret',
      smtpFrom: 'support@msingi.io',
      smtpFromName: 'Msingi',
    };
    const email = load();

    const res = await email._resolveTransporter(null, { schoolName: 'Greenwood Academy' });

    expect(mockCreateTransport).toHaveBeenCalledTimes(1);
    expect(mockCreateTransport.mock.calls[0][0]).toMatchObject({
      host: 'smtp-relay.brevo.com',
      port: 587,
      auth: { user: 'c87542001@smtp-brevo.com', pass: 'brevo-secret' },
    });
    /* The school name is the display name; the ADDRESS is the verified
       sender, never the Brevo login. */
    expect(res.from).toBe('"Greenwood Academy via Msingi" <support@msingi.io>');
    expect(res.isCustom).toBe(false);
  });

  test('with no DB sender configured, the env sender is used unchanged (Zoho/Gmail deployments)', async () => {
    mockSettingsDoc = null;
    const email = load();

    const res = await email._resolveTransporter(null, {});

    expect(mockCreateTransport.mock.calls[0][0]).toMatchObject({
      host: 'smtp.env.test',
      port: 587,
      auth: { user: 'env@msingi.io', pass: 'env-pass' },
    });
    expect(res.from).toBe('"Msingi Platform" <env@msingi.io>');
  });

  test('a DB doc with no password falls back to env rather than sending unauthenticated', async () => {
    mockSettingsDoc = {
      smtpHost: 'smtp-relay.brevo.com', smtpPort: 587,
      smtpUser: 'c87542001@smtp-brevo.com', smtpPassEnc: null,
      smtpFrom: 'support@msingi.io',
    };
    const email = load();

    const res = await email._resolveTransporter(null, {});

    expect(mockCreateTransport.mock.calls[0][0]).toMatchObject({ host: 'smtp.env.test' });
    expect(res.from).toBe('"Msingi Platform" <env@msingi.io>');
  });

  test('password reset goes through the PLATFORM sender even when the school has its own SMTP', async () => {
    /* Account/security mail must not depend on the school's mail server:
       a broken school SMTP would otherwise lock users out of account
       recovery. It is also not charged to the school's daily platform
       allowance (1:1 transactional, not bulk). */
    mockSettingsDoc = {
      smtpHost: 'smtp-relay.brevo.com', smtpPort: 587,
      smtpUser: 'c87542001@smtp-brevo.com', smtpPassEnc: 'enc:brevo-secret',
      smtpFrom: 'support@msingi.io',
    };
    mockSchoolDoc = {
      id: 'sch_1', name: 'Greenwood Academy', smtpEnabled: true,
      smtpHost: 'smtp.school.test', smtpPort: 587, smtpUser: 'school@test',
      smtpPassEnc: 'enc:school-pass', systemEmail: 'office@school.test',
    };
    const email = load();

    const sent = await email.sendPasswordReset({
      name: 'Jane', email: 'jane@example.test', resetUrl: 'https://x/reset',
      schoolName: 'Greenwood Academy', schoolEmail: 'office@school.test', schoolId: 'sch_1',
    });

    expect(sent).toBe(true);
    /* The PLATFORM transporter (Brevo), not the school's SMTP. */
    expect(mockCreateTransport).toHaveBeenCalledTimes(1);
    expect(mockCreateTransport.mock.calls[0][0]).toMatchObject({ host: 'smtp-relay.brevo.com' });
    const mail = mockSendMail.mock.calls[0][0];
    expect(mail.from).toBe('"Greenwood Academy via Msingi" <support@msingi.io>');
    expect(mail.to).toBe('jane@example.test');
  });

  test('the resolved sender is cached, and invalidatePlatformSenderCache forces a re-read', async () => {
    mockSettingsDoc = {
      smtpHost: 'smtp-relay.brevo.com', smtpPort: 587,
      smtpUser: 'c87542001@smtp-brevo.com', smtpPassEnc: 'enc:brevo-secret',
      smtpFrom: 'support@msingi.io',
    };
    const email = load();

    await email._resolveTransporter(null, {});
    await email._resolveTransporter(null, {});
    expect(mockCreateTransport).toHaveBeenCalledTimes(1); // cached

    mockSettingsDoc = { ...mockSettingsDoc, smtpHost: 'smtp.new.test' };
    email.invalidatePlatformSenderCache();
    await email._resolveTransporter(null, {});
    expect(mockCreateTransport).toHaveBeenCalledTimes(2);
    expect(mockCreateTransport.mock.calls[1][0]).toMatchObject({ host: 'smtp.new.test' });
  });
});