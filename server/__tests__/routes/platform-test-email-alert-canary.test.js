/* ============================================================
   GET /api/platform/test-email?alerts=1 — the 5xx alert-path canary

   The default test-email probe only proves SMTP is configured and
   that PLATFORM_EMAIL is reachable. It says nothing about whether the
   5xx alert pipeline itself can deliver — which is exactly the gap that
   left production blind while every other email kept working.

   `?alerts=1` runs the real `recipients()` + `_send()` path and reports
   exactly who it would mail, so "no alert arrived" becomes a verifiable
   claim instead of an assumption. It is a DELIVERY probe: no incident is
   written and the hourly cap is untouched, so a green response must
   never be read as proof of either.

   These tests exercise the reachable handler in isolation: the auth tier
   is the existing owner-tier gate (platform.js), so the handler body is
   what this file pins. utils/error-alerts is mocked so no real transport,
   no real Mongo and no real incident row are involved.
   ============================================================ */

const mockSendTestAlert = jest.fn(() => Promise.resolve({ sent: true, recipients: ['support@msingi.io'] }));
jest.mock('../../utils/error-alerts', () => ({
  middleware:      () => (_req, _res, next) => next(),
  notify:          jest.fn(() => Promise.resolve(false)),
  recipients:      jest.fn(() => Promise.resolve([])),
  sendTestAlert:   mockSendTestAlert,
  sweepResolved:   jest.fn(() => Promise.resolve(0)),
  startSweeper:    jest.fn(),
  stopSweeper:     jest.fn(),
  _resetForTests:  jest.fn(),
}));

/* SMTP is configured and healthy (matching proven production state), so the
   route reaches the alert branch instead of the 503 precondition. */
const mockSendAdminNewSchoolAlert = jest.fn(() => Promise.resolve(true));
/* The route also asks the email module to CLASSIFY a failed alert send,
   and the classification is the whole point of the probe: it is what
   turns "no alert arrived" into "the provider blocked the mailbox".

   The REAL classifier is used (jest.requireActual), not a hand-rolled
   copy of it. The copy this file used to carry was a second
   implementation of the same rules, so every route-level assertion
   about providerBlock / providerError was really an assertion about
   the MOCK - it passed even if the real classifier was wrong or
   missing. */
jest.mock('../../utils/email', () => ({
  ...jest.requireActual('../../utils/email'),
  sendAdminNewSchoolAlert: mockSendAdminNewSchoolAlert,
}));

jest.mock('../../config/moduleRegistry', () => ({ MODULE_REGISTRY: {} }));
jest.mock('../../utils/notify-dispatch', () => ({ dispatchNotification: jest.fn() }));
jest.mock('../../services/audit', () => ({ log: jest.fn() }));
jest.mock('../../middleware/plan', () => ({ invalidatePlanCache: jest.fn() }));
jest.mock('../../middleware/rbac', () => ({ invalidatePermCache: jest.fn() }));

const express   = require('express');
const supertest = require('supertest');
const jwt       = require('jsonwebtoken');

const PLATFORM_SECRET = 'test-platform-secret-canary';
const OWNER_COOKIE    = 'platform_token';

function buildApp() {
  jest.resetModules();
  const platformRouter = require('../../routes/platform');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.cookies = req.headers.cookie
      ? Object.fromEntries(req.headers.cookie.split('; ').map(c => c.split('=')))
      : {};
    next();
  });
  app.use('/api/platform', platformRouter);
  return app;
}

/** A real owner-tier platform session. `platformSession` hydrates live
 *  capabilities from `platform_operators`; with no operator record found it
 *  falls back to the tier claim (auth.js:233-260), which is what makes this
 *  fixture work without a database. */
function ownerSession() {
  return { platform_token: jwt.sign({ sub: 'platform-operator', operatorId: 'op_owner', name: 'Owner', email: 'owner@msingi.io', tier: 'owner' }, PLATFORM_SECRET, { expiresIn: '1h' }) };
}

/** Same, at support tier — an authenticated operator who is NOT an owner. */
function supportSession() {
  return { platform_token: jwt.sign({ sub: 'platform-operator', operatorId: 'op_support', name: 'Support', email: 'operator1@example.test', tier: 'support' }, PLATFORM_SECRET, { expiresIn: '1h' }) };
}

function cookies(session) {
  return Object.entries(session).map(([k, v]) => `${k}=${v}`).join('; ');
}

describe('GET /api/platform/test-email — alert-path canary', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.PLATFORM_JWT_SECRET = PLATFORM_SECRET;
    process.env.SMTP_USER = 'smtp@msingi.io';
    process.env.SMTP_PASS = 'app-password';
    process.env.PLATFORM_EMAIL = 'support@msingi.io';
    process.env.APP_URL = 'https://msingi.io';
    mockSendTestAlert.mockResolvedValue({ sent: true, recipients: ['operator1@example.test', 'operator2@example.test', 'support@msingi.io'] });
  });

  test('without ?alerts=1 the default behaviour is preserved exactly', async () => {
    const res = await supertest(buildApp()).get('/api/platform/test-email')
      .set('Cookie', cookies(ownerSession()));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.config.smtpReady).toBe(true);
    expect(res.body.message).toContain('Test email sent successfully');
    expect(res.body.mode).toBeUndefined();
    expect(res.body.recipients).toBeUndefined();
    expect(mockSendAdminNewSchoolAlert).toHaveBeenCalledTimes(1);
    expect(mockSendTestAlert).not.toHaveBeenCalled();
  });

  test('with ?alerts=1 it sends a real alert-format email and reports the recipients used', async () => {
    const res = await supertest(buildApp()).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.mode).toBe('alert');
    expect(res.body.recipients).toEqual(['operator1@example.test', 'operator2@example.test', 'support@msingi.io']);
    expect(res.body.alertEnabled).toBe(true);
    expect(res.body.config.smtpReady).toBe(true);
    expect(res.body.message).toContain('Synthetic TEST alert sent to');
    // The probe's own claim: delivery only — it explicitly disclaims the
    // incident store and the cap, so a green probe is not read as proof.
    expect(res.body.message).toContain('recipient resolution and SMTP delivery only');
    expect(res.body.message).toContain('does not test the incident store or the hourly alert cap');
    expect(mockSendTestAlert).toHaveBeenCalledTimes(1);
    expect(mockSendAdminNewSchoolAlert).not.toHaveBeenCalled();
  });

  test('with ?alerts=1&alerts=0 the canary is still selected', async () => {
    // A repeated parameter must not silently fall through to the default
    // school-email probe and read as "the alert path was tested".
    const res = await supertest(buildApp()).get('/api/platform/test-email?alerts=1&alerts=0')
      .set('Cookie', cookies(ownerSession()));
    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('alert');
    expect(mockSendTestAlert).toHaveBeenCalledTimes(1);
    expect(mockSendAdminNewSchoolAlert).not.toHaveBeenCalled();
  });

  test('with ?alerts=1 it reports alertEnabled:false and warns that real 5xx alerts are disabled', async () => {
    mockSendTestAlert.mockResolvedValue({ sent: true, recipients: ['support@msingi.io'], enabled: false });
    const res = await supertest(buildApp()).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.alertEnabled).toBe(false);
    // The canary can send even when alerts are off — say so, or a surviving
    // probe reads as proof the alert path is healthy.
    expect(res.body.message).toContain('ERROR_ALERTS_ENABLED=0');
    expect(res.body.message).toContain('real 5xx alerts are DISABLED');
  });

  test('with ?alerts=1 a failed alert send is reported as a failure, still 200', async () => {
    mockSendTestAlert.mockResolvedValue({ sent: false, recipients: [] });
    const res = await supertest(buildApp()).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.mode).toBe('alert');
    expect(res.body.recipients).toEqual([]);
    expect(res.body.message).toContain('produced no email');
    expect(mockSendAdminNewSchoolAlert).not.toHaveBeenCalled();
  });

  test('a throwing canary answers with the NORMAL envelope, never a 500', async () => {
    /* The canary's contract: it always answers with its normal JSON
       envelope. A 500 used to be the answer, which lost the envelope
       shape every other canary response has - so the one moment the
       operator most needs the full picture (the probe itself broke)
       gave them the least. */
    mockSendTestAlert.mockRejectedValue(new Error('smtp down'));
    const res = await supertest(buildApp()).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.mode).toBe('alert');
    expect(res.body.error).toBe('Alert canary failed.');
    /* The envelope is complete: every key a normal canary answer has. */
    expect(res.body).toHaveProperty('recipients');
    expect(res.body).toHaveProperty('alertEnabled');
    expect(res.body).toHaveProperty('capRemaining');
    expect(res.body).toHaveProperty('throttled');
    expect(res.body).toHaveProperty('providerBlock');
    expect(res.body).toHaveProperty('config');
    expect(res.body).toHaveProperty('message');
    expect(res.body.message).toContain('smtp down');
  });

  test('the error key is present on EVERY canary answer, with one meaning', async () => {
    /* The throw path answered `error: 'Alert canary failed.'` while the
       normal path omitted the key entirely - so `res.body.error` was a
       string when the probe threw and `undefined` when it merely failed
       to send. A Diagnostics panel reading `if (r.error)` showed an
       error on the rare throw and nothing on the ordinary failure it
       exists to report. Same key, same meaning, on every exit:
       string = what went wrong, null = nothing went wrong. */
    mockSendTestAlert.mockResolvedValue({
      sent: false, recipients: ['support@msingi.io'], enabled: true,
      error: '550 5.4.6 Unusual sending activity detected',
    });
    const failed = await supertest(buildApp()).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));
    expect(failed.status).toBe(200);
    expect(failed.body).toHaveProperty('error');
    expect(failed.body.error).toBe('550 5.4.6 Unusual sending activity detected');

    mockSendTestAlert.mockResolvedValue({ sent: true, recipients: ['support@msingi.io'], enabled: true });
    const ok = await supertest(buildApp()).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));
    expect(ok.status).toBe(200);
    expect(ok.body).toHaveProperty('error');
    expect(ok.body.error).toBeNull();
  });

  test('with ?alerts=1 a Zoho provider block is NAMED, not reported as a generic failure', async () => {
    /* The exact production incident: "550 5.4.6 Unusual sending activity
       detected". The operator asked for this to be detected SPECIFICALLY
       and reported as the provider block, instead of the generic "no
       email" that sent them to the logs. */
    mockSendTestAlert.mockResolvedValue({
      sent: false,
      recipients: ['support@msingi.io'],
      enabled: true,
      error: '550 5.4.6 Unusual sending activity detected. Visit https://mail.zoho.com/UnblockMe',
    });

    const res = await supertest(buildApp()).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.providerBlock).toBe(true);
    expect(res.body.providerError).toBeTruthy();
    expect(res.body.providerError.code).toBe('550 5.4.6');
    expect(res.body.providerError.provider).toBe('zoho');
    /* The message names the block and the human-only remedy. */
    expect(res.body.message).toMatch(/BLOCKED/i);
    expect(res.body.message).toMatch(/UnblockMe|zoho\.com/i);
    /* And it is NOT the generic "no email" message. */
    expect(res.body.message).not.toContain('produced no email');
  });

  test('with ?alerts=1 an unconfigured deployment is reported as UNCONFIGURED, not as a provider rejection', async () => {
    mockSendTestAlert.mockResolvedValue({
      sent: false, recipients: ['support@msingi.io'], enabled: true,
      error: 'Platform SMTP (SMTP_USER/SMTP_PASS) is not configured',
    });

    const res = await supertest(buildApp()).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));

    expect(res.status).toBe(200);
    expect(res.body.providerBlock).toBe(false);
    expect(res.body.providerError.code).toBe('not configured');
    expect(res.body.message).toMatch(/NOT CONFIGURED/i);
    /* It must NOT claim the provider rejected it. */
    expect(res.body.message).not.toMatch(/rejected the canary/i);
  });

  test('the canary audit entry records sent, recipient count and throttle state', async () => {
    // buildApp() resets the module registry, so the route's instance of the
    // audit service is read back AFTER the app is built.
    const app = buildApp();
    const { log: auditLog } = require('../../services/audit');
    const res = await supertest(app).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));
    expect(res.status).toBe(200);
    expect(auditLog).toHaveBeenCalledTimes(1);
    expect(auditLog.mock.calls[0][0]).toMatchObject({
      action: 'platform.test_email.alert_canary',
      actor: { userId: 'op_owner', role: 'platform_owner', email: 'owner@msingi.io' },
      schoolId: null,
      target: { type: 'platform', id: null, label: 'alert-canary' },
      details: { sent: true, recipients: 3, throttled: false },
    });
  });

  test('a throttled canary says how long to wait and passes capRemaining through', async () => {
    mockSendTestAlert.mockResolvedValue({
      sent: false, recipients: [], enabled: true, throttled: true, retryAfterMs: 45_000, capRemaining: 12,
    });
    const res = await supertest(buildApp()).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.throttled).toBe(true);
    expect(res.body.retryAfterMs).toBe(45_000);
    expect(res.body.capRemaining).toBe(12);
    expect(res.body.message).toContain('already sent recently');
    expect(res.body.message).toContain('45 second');
  });

  test('a successful canary reports capRemaining and is not throttled', async () => {
    mockSendTestAlert.mockResolvedValue({ sent: true, recipients: ['support@msingi.io'], enabled: true, capRemaining: 19 });
    const res = await supertest(buildApp()).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));
    expect(res.body.capRemaining).toBe(19);
    expect(res.body.throttled).toBe(false);
    expect(res.body.retryAfterMs).toBeUndefined();
  });

  test('HEAD is refused with 405 and sends no email', async () => {
    // Express routes HEAD to the GET handler; a HEAD would otherwise send a
    // real email with no response body to read it in. No body on a HEAD, so
    // the status and the absence of a send are what can be asserted.
    const res = await supertest(buildApp()).head('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));
    expect(res.status).toBe(405);
    expect(res.body).toEqual({});   // no body on a HEAD — the refusal is the status
    expect(mockSendTestAlert).not.toHaveBeenCalled();
    expect(mockSendAdminNewSchoolAlert).not.toHaveBeenCalled();
  });

  test('with ?alerts=1 and no SMTP configured it keeps the 503 precondition', async () => {
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    const res = await supertest(buildApp()).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(ownerSession()));
    expect(res.status).toBe(503);
    expect(res.body.config.smtpReady).toBe(false);
    expect(mockSendTestAlert).not.toHaveBeenCalled();
  });

  test('a support-tier session is refused 403 and no alert is sent', async () => {
    // requireOwnerTier runs before the handler body, so the canary (and the
    // recipient list it would disclose) is never reached.
    const res = await supertest(buildApp()).get('/api/platform/test-email?alerts=1')
      .set('Cookie', cookies(supportSession()));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(mockSendTestAlert).not.toHaveBeenCalled();
    expect(mockSendAdminNewSchoolAlert).not.toHaveBeenCalled();
  });

  test('without a platform session it is refused, with no alert attempted', async () => {
    const res = await supertest(buildApp()).get('/api/platform/test-email?alerts=1');
    // platformSession rejects before requireOwnerTier runs, so 401 not 403.
    expect(res.status).toBe(401);
    expect(mockSendTestAlert).not.toHaveBeenCalled();
  });
});