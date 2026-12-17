/* ============================================================
   The 5xx-alert failure chain, end to end.

   The Diagnostics canary can only name the cause of a failed alert
   because the transport error is carried along a chain of four hops:

     _send (transport fails)
       -> opts.onFailure(err)
       -> sendServerErrorAlert(payload, { onFailure })
       -> error-alerts._send(kind, incident, to, { onFailure })
       -> sendTestAlert() -> { sent: false, error: '...' }

   EVERY existing test of this chain mocked one of the hops and
   re-implemented the contract itself inside the mock - so the contract
   was asserted by the mock's own copy of it, not by the code. A
   broken hop (a dropped \`onFailure\`, a rename, a missing forward)
   would have left the suite green and the canary reporting the same
   generic "no email" for every possible cause.

   This file drives the REAL modules: only nodemailer, the model
   factory and the template resolver are mocked.
   ============================================================ */
'use strict';

const mockSendMail = jest.fn();

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({
    sendMail: mockSendMail,
    verify: jest.fn(() => Promise.resolve(true)),
  })),
}));

/* A chainable collection stub. Every method returns the chain except
   the terminal ones, so any code path that touches the database
   resolves harmlessly instead of exploding. */
function mockCollection() {
  const chain = {
    findOne: () => chain,
    find: () => chain,
    select: () => chain,
    sort: () => chain,
    limit: () => chain,
    lean: () => Promise.resolve(null),
    updateOne: () => Promise.resolve({ acknowledged: true, upsertedCount: 0 }),
    deleteMany: () => Promise.resolve({ deletedCount: 0 }),
    countDocuments: () => Promise.resolve(0),
    findOneAndUpdate: () => Promise.resolve(null),
  };
  return chain;
}
/* sendOutreach now reserves a slot from the platform-wide bucket before it
   sends, so the quota collection needs a real counter here. The generic
   chain returns null from findOneAndUpdate, which the reservation reads as
   "the cap is full" — every outreach send would look refused. */
const mockQuotaRows = new Map();
function mockQuotaCollection() {
  const rows = mockQuotaRows;
  const keyOf = (f) => `${f.schoolId}|${f.day}`;
  return {
    findOneAndUpdate: async (filter, update) => {
      const key = keyOf(filter);
      const row = rows.get(key) || { count: 0, transactional: 0 };
      if (filter.count && typeof filter.count.$lt === 'number' && !(row.count < filter.count.$lt)) return null;
      if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) row[k] = (row[k] || 0) + v;
      rows.set(key, row);
      return { ...row };
    },
    updateOne: async (filter, update) => {
      const key = keyOf(filter);
      if (!rows.has(key) && update.$setOnInsert) rows.set(key, { count: 0, transactional: 0 });
      const row = rows.get(key);
      if (!row) return { matchedCount: 0 };
      /* Honour the $gt guard the real _releaseBucket relies on: without it
         the mock would let a release push a count below zero and hide a
         missing-guard regression. */
      const guard = filter.count && typeof filter.count.$gt === 'number' ? filter.count.$gt : null;
      if (guard !== null && !(row.count > guard)) return { matchedCount: 0 };
      if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) row[k] = (row[k] || 0) + v;
      return { matchedCount: 1 };
    },
    findOne: (filter) => {
      const doc = rows.get(keyOf(filter)) || null;
      return { lean: () => Promise.resolve(doc), then: (res, rej) => Promise.resolve(doc).then(res, rej) };
    },
    countDocuments: async () => 0,
  };
}

jest.mock('../utils/model', () => ({
  _model: jest.fn((col) => (col === 'email_quota' ? mockQuotaCollection() : mockCollection())),
}));
jest.mock('../utils/smtpEncrypt', () => ({ decrypt: jest.fn(), smtpEncryptReady: jest.fn(() => true) }));
jest.mock('../utils/notificationTemplates', () => ({
  resolveMessageTemplate: jest.fn(async () => ({ subject: 'Welcome', bodyHtml: '<p>hi</p>' })),
}));

const PLATFORM_ERROR = '550 5.4.6 Unusual sending activity detected. Visit https://mail.zoho.com/UnblockMe';

function loadModules({ smtpReady = true } = {}) {
  jest.resetModules();
  process.env.SMTP_USER = smtpReady ? 'smtp@msingi.io' : '';
  process.env.SMTP_PASS = smtpReady ? 'app-password' : '';
  process.env.PLATFORM_EMAIL = 'support@msingi.io';
  process.env.PLATFORM_ERROR_ALERT_EMAILS = 'support@msingi.io';
  delete process.env.ERROR_ALERTS_ENABLED;
  /* eslint-disable-next-line global-require */
  const email = require('../utils/email');
  /* eslint-disable-next-line global-require */
  const errorAlerts = require('../utils/error-alerts');
  return { email, errorAlerts };
}

describe('the alert failure chain - every hop forwards the transport error', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQuotaRows.clear();
  });

  test('HOP 1: email.sendServerErrorAlert forwards opts.onFailure to the transport failure', async () => {
    const { email } = loadModules();
    mockSendMail.mockRejectedValueOnce(new Error(PLATFORM_ERROR));

    const seen = [];
    const sent = await email.sendServerErrorAlert({
      kind: 'test', to: ['support@msingi.io'], method: 'GET', route: '/api/platform/test-email',
      status: 500, message: 'Synthetic', count: 1,
    }, { onFailure: (err) => seen.push(err) });

    expect(sent).toBe(false);
    /* The transport error reached the callback - not a generic string,
       not undefined. */
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(Error);
    expect(seen[0].message).toBe(PLATFORM_ERROR);
  });

  test('HOP 2: the unconfigured-deployment branch also reports the reason', async () => {
    /* SMTP_USER/SMTP_PASS are unset in this deployment, so _send takes
       the fast-skip branch. It must still tell the caller WHY - an
       unconfigured deployment and a provider block are completely
       different problems and the operator is told a different remedy
       for each. */
    const { email } = loadModules({ smtpReady: false });

    const seen = [];
    const sent = await email.sendServerErrorAlert({
      kind: 'test', to: ['support@msingi.io'], method: 'GET', route: '/api/platform/test-email',
      status: 500, message: 'Synthetic', count: 1,
    }, { onFailure: (err) => seen.push(err) });

    expect(sent).toBe(false);
    expect(mockSendMail).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    expect(seen[0].message).toMatch(/not configured/i);
  });

  test('HOP 3: error-alerts._send forwards onFailure when the alert send fails', async () => {
    const { email, errorAlerts } = loadModules();
    mockSendMail.mockRejectedValueOnce(new Error(PLATFORM_ERROR));

    const seen = [];
    /* NOT "Once": both the probe and the direct call below go through
       the transport, and both must fail for the hops to be exercised. */
    mockSendMail.mockRejectedValue(new Error(PLATFORM_ERROR));
    const probe = await errorAlerts.sendTestAlert();
    /* sendTestAlert installs its own onFailure; drive the module's
       _send directly as well to prove the hop in isolation. */
    expect(probe.sent).toBe(false);

    const direct = await errorAlerts._send('test', {
      fingerprint: 'hop-chain-proof', method: 'GET', route: '/hop', statusCode: 500,
      message: 'x', count: 1, firstSeenAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    }, ['support@msingi.io'], { onFailure: (err) => seen.push(err) });

    expect(direct).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0].message).toBe(PLATFORM_ERROR);
    expect(email).toBeTruthy();
  });

  test('HOP 4: sendTestAlert returns the transport error, so the canary can name the cause', async () => {
    const { errorAlerts } = loadModules();
    mockSendMail.mockRejectedValueOnce(new Error(PLATFORM_ERROR));

    const result = await errorAlerts.sendTestAlert();

    expect(result.sent).toBe(false);
    /* The error is carried as a STRING on the result - that is the
       shape platform.js passes to classifyPlatformSendError. */
    expect(typeof result.error).toBe('string');
    expect(result.error).toBe(PLATFORM_ERROR);
    /* And it classifies to the provider block, which is the whole
       point of the chain. */
    /* eslint-disable-next-line global-require */
    const { classifyPlatformSendError } = require('../utils/email');
    const classified = classifyPlatformSendError(result.error);
    expect(classified.blocked).toBe(true);
    expect(classified.provider).toBe('zoho');
  });

  test('a THROWING onFailure callback cannot corrupt the diagnosis', async () => {
    /* The callback runs inside the transport's catch block. If it
       throws, _send would reject instead of returning false, and
       error-alerts' catch would call the SAME callback again with the
       callback's own error - so the operator would be told the wrong
       cause. A broken diagnostic hook must never corrupt it. */
    const { email } = loadModules();
    mockSendMail.mockRejectedValueOnce(new Error(PLATFORM_ERROR));

    let sent;
    await expect((async () => {
      sent = await email.sendServerErrorAlert({
        kind: 'test', to: ['support@msingi.io'], method: 'GET', route: '/api/platform/test-email',
        status: 500, message: 'Synthetic', count: 1,
      }, { onFailure: () => { throw new Error('the callback itself broke'); } });
    })()).resolves.toBeUndefined();

    expect(sent).toBe(false);
  });

  /* Outreach is bulk mail from the same platform account that carries school
     notifications. Before this reservation a 200-lead campaign could consume
     the whole daily allowance and every school's notification was refused for
     the rest of the day. */
  test('outreach is refused when the platform-wide bucket is full', async () => {
    const { email } = loadModules();
    const day = new Date().toISOString().slice(0, 10);
    mockQuotaRows.set(`__platform__|${day}`, { count: 250, transactional: 0 });

    const sent = await email.sendOutreach({
      to: ['someone@example.test'],
      subject: 'Outreach',
      html: '<p>hi</p>',
      settings: { enabled: true, replyTo: 'team@msingi.io' },
    });

    expect(sent).toBe(false);
    expect(mockSendMail).not.toHaveBeenCalled();
  });

  /* Contract 2: a refused send must not keep the slot, or a provider outage
     would silently burn the day's allowance. */
  test('a failed outreach send releases the reserved slot', async () => {
    const { email } = loadModules();
    const day = new Date().toISOString().slice(0, 10);
    mockSendMail.mockRejectedValueOnce(new Error('550 provider down'));

    const sent = await email.sendOutreach({
      to: ['someone@example.test'],
      subject: 'Outreach',
      html: '<p>hi</p>',
      settings: { enabled: true, replyTo: 'team@msingi.io' },
    });

    expect(sent).toBe(false);
    expect(mockQuotaRows.get(`__platform__|${day}`).count).toBe(0);
  });

  test('outreach takes a platform-wide slot and never a school slot', async () => {
    const { email } = loadModules();
    const day = new Date().toISOString().slice(0, 10);
    /* Pin the transport result: an earlier test can leave a queued
       mockRejectedValueOnce behind, which would make this send fail for a
       reason that has nothing to do with the quota. */
    mockSendMail.mockResolvedValueOnce({ messageId: 'msg_outreach_1' });

    const sent = await email.sendOutreach({
      to: ['someone@example.test'],
      subject: 'Outreach',
      html: '<p>hi</p>',
      settings: { enabled: true, replyTo: 'team@msingi.io' },
    });

    expect(sent).toBe(true);
    expect(mockQuotaRows.get(`__platform__|${day}`).count).toBe(1);
    /* No school bucket may be created by an outreach send. */
    const schoolKeys = [...mockQuotaRows.keys()].filter(k => !k.startsWith('__platform__|'));
    expect(schoolKeys).toEqual([]);
  });

  test('a THROWING onSuccess callback cannot turn a delivered mail into a reported failure', async () => {
    /* onSuccess ran INSIDE _send's try block, so a callback that threw
       was caught by the transport catch: the mail (already accepted by
       the provider) was filed as a transport failure, _notifyFailure
       fired with the callback's own error, and the caller was told the
       send failed - blaming the provider for a delivery that happened.
       sendOutreach forwards a CALLER's onSuccess through exactly this
       path. The hook is a diagnostic side-effect; its own failure is
       logged and swallowed, like onFailure's. */
    const { email } = loadModules();
    mockSendMail.mockResolvedValueOnce({ messageId: 'msg_delivered_1' });

    let hookCalls = 0;
    const sent = await email.sendOutreach({
      to: ['someone@example.test'],
      subject: 'Outreach',
      html: '<p>hi</p>',
      /* sendOutreach refuses to send at all unless outreach is enabled
         in platform settings with a valid Reply-To - without this the
         test would exercise the early return, never _send. */
      settings: { enabled: true, replyTo: 'team@msingi.io' },
      onSuccess: () => { hookCalls++; throw new Error('the success hook itself broke'); },
    });

    expect(hookCalls).toBe(1);
    /* The provider accepted the message, so the send IS a success -
       whatever the diagnostic hook did afterwards. */
    expect(sent).toBe(true);
  });
});
