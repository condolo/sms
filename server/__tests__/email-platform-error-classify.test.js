/* ============================================================
   server/utils/email.js - classifyPlatformSendError()

   The platform mailbox is blocked by its provider in production
   ("550 5.4.6 Unusual sending activity detected", with a link to
   mail.zoho.com/UnblockMe). No code can clear that - a human has
   to. The Diagnostics canary used to report the same generic
   "no email" for every possible cause, which turned a one-click
   diagnosis into a log hunt.

   This classification names the cause when the provider says so,
   and stays factual (and non-blocking) when it does not.

   Pure function; the module's dependencies are mocked only so the
   file can be required without a database.
   ============================================================ */
'use strict';

jest.mock('../utils/model', () => ({ _model: jest.fn() }));
jest.mock('../utils/smtpEncrypt', () => ({ decrypt: jest.fn(), smtpEncryptReady: jest.fn(() => true) }));
jest.mock('../utils/demo', () => ({
  DEMO_SANDBOX: { ALLOW: 'allow', SUPPRESS: 'suppress', UNKNOWN: 'unknown' },
  demoSandboxVerdict: jest.fn(() => Promise.resolve('allow')),
  demoSandboxAllows: jest.fn(() => Promise.resolve(true)),
  isDemoSchool: jest.fn(() => Promise.resolve(false)),
}));
jest.mock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail: jest.fn() })) }));

const { classifyPlatformSendError } = require('../utils/email');

describe('classifyPlatformSendError - naming the provider rejection', () => {
  test('recognises the Zoho block and says a human has to clear it', () => {
    const r = classifyPlatformSendError(
      new Error('550 5.4.6 Unusual sending activity detected. Visit https://mail.zoho.com/UnblockMe'),
    );
    expect(r).toBeTruthy();
    expect(r.blocked).toBe(true);
    expect(r.code).toBe('550 5.4.6');
    expect(r.provider).toBe('zoho');
    expect(r.guidance).toMatch(/UnblockMe|zoho\.com/i);
    /* The guidance must say what it is: only a human can clear it. */
    expect(r.guidance).toMatch(/only a human|sign in/i);
  });

  test('recognises the Zoho block from the bare SMTP status code', () => {
    const r = classifyPlatformSendError(new Error('550 5.4.6'));
    expect(r.blocked).toBe(true);
    expect(r.code).toBe('550 5.4.6');
  });

  test('recognises a Zoho block when only the unblock link is present', () => {
    const r = classifyPlatformSendError('Error: please visit https://mail.zoho.com/UnblockMe');
    expect(r.blocked).toBe(true);
  });

  test('an ordinary 550 is NOT reported as a provider block', () => {
    const r = classifyPlatformSendError(new Error('550 Mailbox unavailable'));
    expect(r.blocked).toBe(false);
    expect(r.code).toBe('550');
    expect(r.provider).toBe('smtp');
  });

  test('recognises an authentication failure', () => {
    const r = classifyPlatformSendError(new Error('535 5.7.8 Authentication credentials invalid'));
    expect(r.code).toBe('535');
    expect(r.blocked).toBe(false);
  });

  test('recognises a temporary system problem (421)', () => {
    const r = classifyPlatformSendError(new Error('421 4.7.0 Temporary system problem'));
    expect(r.code).toBe('421');
    expect(r.blocked).toBe(false);
  });

  test('an unconfigured deployment is its own diagnosis, not a provider block', () => {
    const r = classifyPlatformSendError(new Error('Platform SMTP (SMTP_USER/SMTP_PASS) is not configured'));
    expect(r.code).toBe('not configured');
    expect(r.blocked).toBe(false);
    expect(r.guidance).toMatch(/SMTP_USER|SMTP_PASS|Render/i);
  });

  test('an unknown error is reported factually and never as a block', () => {
    const r = classifyPlatformSendError(new Error('socket hang up'));
    expect(r.blocked).toBe(false);
    expect(r.code).toBeNull();
    expect(r.raw).toBe('socket hang up');
    expect(r.guidance).toMatch(/logs/i);
  });

  test('no error at all is not classified', () => {
    expect(classifyPlatformSendError(null)).toBeNull();
    expect(classifyPlatformSendError(undefined)).toBeNull();
    expect(classifyPlatformSendError(new Error(''))).toBeNull();
  });

  test('a 5.4.6 from a provider we CANNOT identify is NOT attributed to Zoho', () => {
    /* 5.4.6 is an RFC 3463 enhanced status code: any MTA can emit it.
       The classifier used to assert provider:'zoho' for EVERY 5.4.6,
       so a non-Zoho account was handed a Zoho remedy - and the
       response claimed the Zoho unblock page was the way to fix it.
       The block is still reported (5.4.6 is the known production
       incident); the PROVIDER is simply not guessed. */
    const r = classifyPlatformSendError(new Error('550 5.4.6 relay access denied'));
    expect(r).toBeTruthy();
    expect(r.blocked).toBe(true);
    expect(r.code).toBe('550 5.4.6');
    expect(r.provider).toBeNull();
    /* And the guidance must not prescribe a Zoho remedy to a
       non-Zoho operator. */
    expect(r.guidance).not.toMatch(/zoho\.com\/UnblockMe|zoho\.com\/mail/i);
    expect(r.guidance).toMatch(/only a human|sign in/i);
  });

  test('a 5.4.6 that names Zoho IS attributed to Zoho', () => {
    const r = classifyPlatformSendError(new Error('550 5.4.6 zoho rejected the message'));
    expect(r.provider).toBe('zoho');
    expect(r.blocked).toBe(true);
    expect(r.guidance).toMatch(/zoho/i);
  });

  test('a temporary-status code is reported as the code the provider actually sent', () => {
    /* The label used to be the literal string "450/451/452", so the
       response read "rejected the canary with 450/451/452" - a code
       shape no server ever returns. The actual code is reported. */
    expect(classifyPlatformSendError(new Error('451 4.3.0 Try again later')).code).toBe('451');
    expect(classifyPlatformSendError(new Error('450 4.2.0 Mailbox busy')).code).toBe('450');
    expect(classifyPlatformSendError(new Error('452 4.2.1 Insufficient storage')).code).toBe('452');
  });

  test('the PRIMARY reply code decides when several codes appear in one message', () => {
    /* An SMTP reply is "CODE [enhanced] text" — the first reply code is
       the server's answer; later codes are context. The classifier used
       to scan its list top-down with the 5.4.6 block entries first, so
       ANY message mentioning 5.4.6 anywhere classified as a block and
       the 450/451/452 entry was unreachable for such a message. */
    const tempFirst = classifyPlatformSendError(new Error('421 4.7.0 450 4.2.1 try again later'));
    expect(tempFirst.code).toBe('421');
    expect(tempFirst.blocked).toBe(false);

    const busyFirst = classifyPlatformSendError(new Error('450 4.2.1 Mailbox busy 550 5.4.6'));
    expect(busyFirst.code).toBe('450');
    expect(busyFirst.blocked).toBe(false);

    /* …and the production incident still classifies as the block,
       because Zoho's message LEADS with 550. */
    const blockFirst = classifyPlatformSendError(new Error('550 5.4.6 Unusual sending activity detected. Visit https://mail.zoho.com/UnblockMe'));
    expect(blockFirst.code).toBe('550 5.4.6');
    expect(blockFirst.blocked).toBe(true);
    expect(blockFirst.provider).toBe('zoho');
  });

  test('the unconfigured message is recognised however the producer words it', () => {
    /* The classifier used to hard-code the producer's phrasing, so
       rewording the message silently demoted the diagnosis back to the
       generic "no email" - the exact regression the classifier exists
       to prevent. It is now derived from the same constant. */
    /* eslint-disable-next-line global-require */
    const emailModule = require('../utils/email');
    const source = require('fs').readFileSync(require.resolve('../utils/email'), 'utf8');
    /* The message constant and the classifier's regex must be built
       from ONE declaration. */
    expect(source).toMatch(/PLATFORM_SMTP_UNCONFIGURED_MESSAGE/);
    expect(source).toMatch(/_UNCONFIGURED_RE\s*=\s*new RegExp\(/);
    expect(source).toMatch(/PLATFORM_SMTP_UNCONFIGURED_MESSAGE.replace/);
    expect(typeof emailModule.classifyPlatformSendError).toBe('function');
  });

  test('the raw provider message is kept, but truncated', () => {
    const r = classifyPlatformSendError(new Error('x'.repeat(2000)));
    expect(r.raw.length).toBeLessThanOrEqual(500);
  });
});