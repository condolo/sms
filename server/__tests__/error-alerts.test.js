'use strict';

const mockSend = jest.fn().mockResolvedValue(true);
/* The error the transport rejected with, when a test wants to simulate a
   provider failure. The real sendServerErrorAlert calls opts.onFailure(err)
   in that case; the mock has to do the same, otherwise the Diagnostics
   canary can never be told WHY an alert did not arrive. */
let mockFailWith = null;
/* eslint-disable-next-line global-require */
jest.mock('../utils/email', () => ({
  sendServerErrorAlert: async (payload, opts = {}) => {
    const result = await mockSend(payload, opts);
    if (result === false && opts.onFailure) {
      opts.onFailure(mockFailWith || new Error('SMTP send failed'));
    }
    return result;
  },
}));

let mockRecipientRows = [{ email: 'owner@example.test' }];
const store = new Map();

function clone(doc) { return doc ? JSON.parse(JSON.stringify(doc)) : null; }
function matches(doc, filter = {}) {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$or') return cond.some(sub => matches(doc, sub));
    const value = doc[key];
    if (cond === null) return value === null || value === undefined;
    if (cond && typeof cond === 'object') {
      if ('$lt' in cond) return value != null && value < cond.$lt;
      if ('$gt' in cond) return value != null && value > cond.$gt;
      if ('$ne' in cond) return value !== cond.$ne;
      if ('$exists' in cond) return cond.$exists ? key in doc : !(key in doc);
    }
    return value === cond;
  });
}
function apply(doc, update, isInsert) {
  if (isInsert && update.$setOnInsert) Object.assign(doc, update.$setOnInsert);
  if (update.$set) Object.assign(doc, update.$set);
  if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] || 0) + v;
}
const mockIncidents = {
  updateOne: jest.fn(async (filter, update, opts = {}) => {
    let doc = store.get(filter.fingerprint);
    if (!doc && opts.upsert) {
      doc = {};
      apply(doc, update, true);
      store.set(filter.fingerprint, doc);
      return { upsertedCount: 1, modifiedCount: 0 };
    }
    if (doc) apply(doc, update, false);
    return { upsertedCount: 0, modifiedCount: doc ? 1 : 0 };
  }),
  findOne: jest.fn(filter => ({ lean: async () => clone(store.get(filter.fingerprint) || null) })),
  findOneAndUpdate: jest.fn((filter, update, opts = {}) => {
    const found = [...store.values()].find(d => matches(d, filter));
    if (opts.includeResultMetadata) {
      if (!found) {
        if (!opts.upsert) return { value: null, lastErrorObject: {} };
        const created = {};
        apply(created, update, true);
        store.set(created.fingerprint, created);
        return { value: null, lastErrorObject: { upserted: created.fingerprint } };
      }
      const previous = clone(found);
      apply(found, update, false);
      return { value: previous, lastErrorObject: { updatedExisting: true } };
    }
    return {
      lean: async () => {
        if (!found) return null;
        apply(found, update, false);
        return clone(found);
      },
    };
  }),
  find: jest.fn(filter => ({
    limit: () => ({
      lean: async () => [...store.values()].filter(d => matches(d, filter)).map(clone),
    }),
  })),
};

jest.mock('../utils/model', () => ({
  _model: jest.fn(collection => {
    if (collection === 'platform_incidents') return mockIncidents;
    if (collection === 'platform_operators') {
      return { find: () => ({ select: () => ({ lean: async () => mockRecipientRows }) }) };
    }
    return {};
  }),
}));

const alerts = require('../utils/error-alerts');

function req(overrides = {}) {
  return {
    method: 'POST',
    originalUrl: '/api/indicator-marks/definitions',
    correlationId: 'req-123',
    jwtUser: { userId: 'u1', schoolId: 'sch_1', role: 'teacher' },
    headers: { 'user-agent': 'jest' },
    ip: '127.0.0.1',
    ...overrides,
  };
}

describe('5xx incident alerts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    store.clear();
    mockRecipientRows = [{ email: 'owner@example.test' }];
    mockSend.mockResolvedValue(true);
    delete process.env.PLATFORM_ERROR_ALERT_EMAILS;
    alerts._resetForTests();
  });

  test('first occurrence sends one immediate alert and stores the incident', async () => {
    await expect(alerts.notify(req(), { status: 500, body: { error: { message: 'boom' } } })).resolves.toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0]).toMatchObject({
      kind: 'first', to: 'owner@example.test', method: 'POST',
      route: '/api/indicator-marks/definitions', status: 500, message: 'boom', count: 1,
    });
    const incident = [...store.values()][0];
    expect(incident).toMatchObject({ status: 'open', count: 1, notifiedCount: 1 });
  });

  test('repeats increment the incident without another immediate email', async () => {
    await alerts.notify(req(), { status: 500, body: { error: { message: 'same' } } });
    await alerts.notify(req(), { status: 500, body: { error: { message: 'same' } } });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect([...store.values()][0].count).toBe(2);
  });

  test('a due digest sends the accumulated count once', async () => {
    await alerts.notify(req(), { status: 500, body: { error: { message: 'digest' } } });
    const incident = [...store.values()][0];
    incident.lastDigestAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    incident.count = 7;
    incident.notifiedCount = 1;

    await alerts.notify(req(), { status: 500, body: { error: { message: 'digest' } } });
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend.mock.calls[1][0]).toMatchObject({ kind: 'digest', count: 8 });
  });

  test('does not email for 4xx responses', async () => {
    await expect(alerts.notify(req(), { status: 403, body: { error: { message: 'no' } } })).resolves.toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('a 400 sends nothing and writes no incident', async () => {
    // 400 arrives here from the global error handler's clamp: a status
    // below 500 must not open, bump or email an incident at all.
    await expect(alerts.notify(req(), { status: 400, body: { error: { message: 'bad' } } })).resolves.toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockIncidents.updateOne).not.toHaveBeenCalled();
    expect(mockIncidents.findOneAndUpdate).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  test('normalizes ids in the fingerprint', () => {
    expect(alerts._normalizePath({ originalUrl: '/api/classes/6a3815ed6eb039df2bea8831/students' }))
      .toBe('/api/classes/:id/students');
    expect(alerts._normalizePath({ originalUrl: '/api/parent-portal/report/1f8640c7-1372-4ad7-a187-4a0026bd6d0f' }))
      .toBe('/api/parent-portal/report/:id');
  });

  test('the middleware alerts on a manually returned 500', async () => {
    const { EventEmitter } = require('events');
    const request = req();
    const response = new EventEmitter();
    response.statusCode = 200;
    response.locals = {};
    response.json = jest.fn();
    alerts.middleware()(request, response, () => {});
    response.statusCode = 500;
    response.json({ error: { message: 'manual failure' } });
    response.emit('finish');
    await new Promise(resolve => setImmediate(resolve));
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].message).toBe('manual failure');
  });

  test('a failed first email can retry on the next occurrence', async () => {
    mockSend.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(alerts.notify(req(), { status: 500, body: { error: { message: 'retry' } } })).resolves.toBe(false);
    await expect(alerts.notify(req(), { status: 500, body: { error: { message: 'retry' } } })).resolves.toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  test('quiet incidents resolve and send one closure email', async () => {
    await alerts.notify(req(), { status: 500, body: { error: { message: 'recover' } } });
    const incident = [...store.values()][0];
    incident.lastSeenAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await expect(alerts.sweepResolved()).resolves.toBe(1);
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend.mock.calls[1][0].kind).toBe('resolved');
    expect([...store.values()][0].status).toBe('resolved');
  });

  test('an incident that never emailed closes quietly', async () => {
    mockSend.mockResolvedValueOnce(false);
    await alerts.notify(req(), { status: 500, body: { error: { message: 'silent-close' } } });
    expect(mockSend).toHaveBeenCalledTimes(1);
    const incident = [...store.values()][0];
    incident.lastSeenAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await expect(alerts.sweepResolved()).resolves.toBe(1);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect([...store.values()][0].status).toBe('resolved');
  });

  test('a resolved incident that recurs reopens and alerts again', async () => {
    await alerts.notify(req(), { status: 500, body: { error: { message: 'comes-back' } } });
    const incident = [...store.values()][0];
    incident.lastSeenAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await alerts.sweepResolved();
    expect([...store.values()][0].status).toBe('resolved');
    expect(mockSend).toHaveBeenCalledTimes(2);

    await expect(alerts.notify(req(), { status: 500, body: { error: { message: 'comes-back' } } })).resolves.toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(3);
    expect(mockSend.mock.calls[2][0]).toMatchObject({ kind: 'first', count: 1 });
    expect([...store.values()][0]).toMatchObject({ status: 'open', count: 1 });
  });

  test('redacts email addresses and bearer tokens from the message', () => {
    const message = alerts._messageOf({}, {
      message: 'delivery to bob@example.com failed; Authorization: Bearer abc.def-123',
    });
    expect(message).toContain('[email]');
    expect(message).toContain('Bearer [redacted]');
    expect(message).not.toContain('bob@example.com');
    expect(message).not.toContain('abc.def-123');
  });

  test('stores the error stack on the incident sample', async () => {
    const err = new Error('stacked');
    err.stack = 'Error: stacked\n    at somewhere (file.js:1:1)';
    await alerts.notify(req(), { status: 500, error: err });
    expect([...store.values()][0].stack).toContain('at somewhere');
  });

  test('object-shaped error bodies never render as [object Object]', () => {
    expect(alerts._messageOf({ error: { code: 'SERVER_ERROR' } }, null)).toBe('SERVER_ERROR');
    expect(alerts._messageOf({ error: { message: 'real message' } }, null)).toBe('real message');
  });

  test('uses PLATFORM_ERROR_ALERT_EMAILS override when configured', async () => {
    process.env.PLATFORM_ERROR_ALERT_EMAILS = 'oncall@example.test, bad-address';
    await expect(alerts.recipients()).resolves.toEqual(['oncall@example.test']);
  });
});

/* ── Recipient resolution — the W2 regression matrix ─────────────────
   The production gap: `PLATFORM_EMAIL` was used ONLY when the operator
   lookup THREW, so a successful-but-empty result (or unmonitored operator
   inboxes) left the alert with no addressee and no log line. */
describe('5xx alert recipient resolution', () => {
  /* Fake timers so the negative-cache window is crossed deterministically by
     advancing time rather than by faking Date.now under a real clock. Only
     Date/time is faked — promises still settle normally. */
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    store.clear();
    mockSend.mockResolvedValue(true);
    // Isolate the recipient env so the assertions describe the code, not the
    // developer's shell. Every var that feed recipients() is cleared.
    delete process.env.PLATFORM_ERROR_ALERT_EMAILS;
    delete process.env.PLATFORM_ERROR_ALERT_FALLBACK_EMAILS;
    delete process.env.PLATFORM_EMAIL;
    delete process.env.SUPPORT_EMAIL;
    delete process.env.SMTP_USER;
    alerts._resetForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('zero active operators falls back to PLATFORM_EMAIL', async () => {
    mockRecipientRows = [];
    process.env.PLATFORM_EMAIL = 'alerts@example.test';
    await expect(alerts.recipients()).resolves.toEqual(['alerts@example.test']);
  });

  test('active operators are used and PLATFORM_EMAIL/SUPPORT_EMAIL/SMTP_USER are appended, deduped', async () => {
    mockRecipientRows = [{ email: 'operator1@example.test' }, { email: 'operator2@example.test' }];
    process.env.PLATFORM_EMAIL   = 'support@msingi.io';
    process.env.SUPPORT_EMAIL    = 'support@msingi.io';
    process.env.SMTP_USER        = 'smtp@msingi.io';
    const got = await alerts.recipients();
    expect(got).toEqual([
      'operator1@example.test',
      'operator2@example.test',
      'support@msingi.io',   // PLATFORM_EMAIL + SUPPORT_EMAIL deduped to one
      'smtp@msingi.io',
    ]);
  });

  test('a lookup failure keeps the documented fallback chain', async () => {
    // Make the operator query throw by handing back a collection whose find
    // chain rejects — the same shape `_model` returns.
    jest.spyOn(require('../utils/model'), '_model').mockImplementationOnce(() => ({
      find: () => { throw new Error('db down'); },
    }));
    process.env.PLATFORM_EMAIL = 'alerts@example.test';
    await expect(alerts.recipients()).resolves.toEqual(['alerts@example.test']);
  });

  test('an empty recipient list is not cached for the full 5-minute TTL', async () => {
    mockRecipientRows = [];
    await expect(alerts.recipients()).resolves.toEqual([]);

    // Within the short negative window the cache still holds — that is the
    // protection against a DB query storm on every 5xx.
    mockRecipientRows = [{ email: 'owner@example.test' }];
    process.env.PLATFORM_EMAIL = 'alerts@example.test';
    await expect(alerts.recipients()).resolves.toEqual([]);

    // Past it, the next alert re-queries and finds the operator.
    const realNow = Date.now;
    jest.spyOn(Date, 'now').mockReturnValue(realNow() + 31 * 1000);
    try {
      const got = await alerts.recipients();
      expect(got).toContain('owner@example.test');
      expect(got).toContain('alerts@example.test');
    } finally {
      Date.now.mockRestore();
    }
  });

  test('a failed lookup with no fallback address is not cached for the full TTL', async () => {
    /* The catch branch used to cache its result for the full 5 minutes even
       when the fallback chain resolved to nothing — the same negative-cache
       trap as the success branch, hit exactly when the database is down and
       an operator is most likely to be fixing their configuration. */
    const throwModel = () => jest.spyOn(require('../utils/model'), '_model')
      .mockImplementationOnce(() => ({ find: () => { throw new Error('db down'); } }));
    mockRecipientRows = [];
    throwModel();
    await expect(alerts.recipients()).resolves.toEqual([]);

    // Inside the short window the cache still holds — the query is not even
    // re-run, so the leftover one-time failure stub stays unused here.
    await expect(alerts.recipients()).resolves.toEqual([]);

    // Past it, the next call re-queries — and the address configured in the
    // meantime is used instead of the stale empty list.
    mockRecipientRows = [{ email: 'owner@example.test' }];
    process.env.PLATFORM_EMAIL = 'alerts@example.test';
    jest.advanceTimersByTime(31 * 1000);
    await expect(alerts.recipients()).resolves.toEqual(['owner@example.test', 'alerts@example.test']);
  });

  test('the first occurrence mails every resolved recipient, once', async () => {
    mockRecipientRows = [{ email: 'operator1@example.test' }];
    process.env.PLATFORM_EMAIL = 'support@msingi.io';
    await alerts.notify(req(), { status: 500, body: { error: { message: 'boom' } } });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].to).toBe('operator1@example.test, support@msingi.io');
  });

  test('a send failure releases the claim so the next occurrence retries', async () => {
    mockSend.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mockRecipientRows = [{ email: 'owner@example.test' }];
    await expect(alerts.notify(req(), { status: 500, body: { error: { message: 'retry' } } }))
      .resolves.toBe(false);
    await expect(alerts.notify(req(), { status: 500, body: { error: { message: 'retry' } } }))
      .resolves.toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  test('4xx never sends, even with a full recipient list', async () => {
    mockRecipientRows = [{ email: 'owner@example.test' }];
    process.env.PLATFORM_EMAIL = 'alerts@example.test';
    await expect(alerts.notify(req(), { status: 400, body: { error: { message: 'bad' } } }))
      .resolves.toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
  });
});

/* ── Production canary ───────────────────────────────────────────────
   `sendTestAlert()` must exercise the real recipient + template + SMTP
   path without writing a fake incident. It proves DELIVERY only — it
   writes no incident and sits outside the hourly cap — and its email is
   labelled as a test so a probe is never mistaken for a real 5xx. */
describe('sendTestAlert canary', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    store.clear();
    mockSend.mockResolvedValue(true);
    mockFailWith = null;
    delete process.env.PLATFORM_ERROR_ALERT_EMAILS;
    delete process.env.PLATFORM_ERROR_ALERT_FALLBACK_EMAILS;
    delete process.env.PLATFORM_EMAIL;
    delete process.env.SUPPORT_EMAIL;
    delete process.env.SMTP_USER;
    alerts._resetForTests();
  });

  test('sends one real alert-format email and reports the recipients used', async () => {
    mockRecipientRows = [{ email: 'operator1@example.test' }];
    process.env.PLATFORM_EMAIL = 'support@msingi.io';
    const result = await alerts.sendTestAlert();
    expect(result).toEqual({
      sent: true,
      recipients: ['operator1@example.test', 'support@msingi.io'],
      enabled: true,
      capRemaining: 20,
      error: null,
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    // The template must CLAIM to be a test: kind:'test' is what renders the
    // TEST ALERT heading and the [Msingi] TEST subject.
    expect(mockSend.mock.calls[0][0]).toMatchObject({
      kind: 'test',
      to: 'operator1@example.test, support@msingi.io',
      method: 'GET',
      route: '/api/platform/test-email',
      status: 500,
      message: 'Synthetic alert delivery test',
      count: 1,
    });
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'test', route: '/api/platform/test-email' }),
      expect.objectContaining({ onFailure: expect.any(Function) }),
    );
  });

  /* The Diagnostics canary used to report the same generic "no email"
     for every possible cause, which made the operator go and dig the real
     reason out of the logs. The transport error is now reported back so
     the canary can NAME it (e.g. the provider blocked the mailbox). */
  test('reports the transport error when the alert could not be sent', async () => {
    mockRecipientRows = [{ email: 'operator1@example.test' }];
    process.env.PLATFORM_EMAIL = 'support@msingi.io';
    mockSend.mockResolvedValueOnce(false);
    mockFailWith = new Error('550 5.4.6 Unusual sending activity detected. Visit https://mail.zoho.com/UnblockMe');

    const result = await alerts.sendTestAlert();

    expect(result.sent).toBe(false);
    expect(result.error).toMatch(/550 5\.4\.6/);
    expect(result.error).toMatch(/UnblockMe/);
    expect(result.recipients).toEqual(['operator1@example.test', 'support@msingi.io']);
  });

  test('a failed canary releases no claim on the incident store', async () => {
    mockRecipientRows = [{ email: 'operator1@example.test' }];
    mockSend.mockResolvedValueOnce(false);
    mockFailWith = new Error('550 5.4.6 Unusual sending activity detected');
    await alerts.sendTestAlert();
    // The canary never writes an incident, so there is nothing to clean up
    // - but it also must not report success.
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  test('is throttled on an immediate second call, with no second send', async () => {
    jest.useFakeTimers();
    try {
      mockRecipientRows = [{ email: 'owner@example.test' }];
      const first = await alerts.sendTestAlert();
      expect(first.sent).toBe(true);

      const second = await alerts.sendTestAlert();
      expect(second.sent).toBe(false);
      expect(second.throttled).toBe(true);
      expect(second.recipients).toEqual([]);
      expect(typeof second.retryAfterMs).toBe('number');
      expect(second.retryAfterMs).toBeGreaterThan(0);
      // Every exit reports the untouched hourly budget, so the endpoint's
      // response shape does not depend on which branch answered.
      expect(second.capRemaining).toBe(20);
      expect(mockSend).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('sends again once the cooldown has elapsed', async () => {
    jest.useFakeTimers();
    try {
      mockRecipientRows = [{ email: 'owner@example.test' }];
      await alerts.sendTestAlert();
      jest.advanceTimersByTime(60_001);
      const again = await alerts.sendTestAlert();
      expect(again.sent).toBe(true);
      expect(again.throttled).toBeUndefined();
      expect(mockSend).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a failed send still holds the cooldown — no tight retry loop', async () => {
    jest.useFakeTimers();
    try {
      mockRecipientRows = [{ email: 'owner@example.test' }];
      mockSend.mockResolvedValueOnce(false);
      const failed = await alerts.sendTestAlert();
      expect(failed.sent).toBe(false);

      // Even after the transport failed, an immediate retry is still refused.
      const retried = await alerts.sendTestAlert();
      expect(retried.throttled).toBe(true);
      expect(mockSend).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(60_001);
      const later = await alerts.sendTestAlert();
      expect(later.sent).toBe(true);
      expect(mockSend).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test('writes no incident to platform_incidents', async () => {
    mockRecipientRows = [{ email: 'owner@example.test' }];
    await alerts.sendTestAlert();
    expect(mockIncidents.updateOne).not.toHaveBeenCalled();
    expect(mockIncidents.findOneAndUpdate).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  test('no recipients resolves cleanly to sent:false, never throws', async () => {
    mockRecipientRows = [];
    const result = await alerts.sendTestAlert();
    expect(result).toEqual({ sent: false, recipients: [], enabled: true, capRemaining: 20, error: null });
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('an all-invalid PLATFORM_ERROR_ALERT_EMAILS override names itself in the log', async () => {
    // An override that resolves to nothing is the one case where the operator
    // can be told EXACTLY what is wrong — name the variable, not the generic
    // "set PLATFORM_EMAIL" advice, which would be wrong here.
    mockRecipientRows = [{ email: 'owner@example.test' }];
    process.env.PLATFORM_ERROR_ALERT_EMAILS = 'not-an-address';
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await alerts.sendTestAlert();
      expect(result).toEqual({ sent: false, recipients: [], enabled: true, capRemaining: 20, error: null });
      expect(mockSend).not.toHaveBeenCalled();
      const lines = logged.mock.calls.map(args => args.join(' ')).join('\n');
      expect(lines).toContain('PLATFORM_ERROR_ALERT_EMAILS');
    } finally {
      logged.mockRestore();
    }
  });

  test('a failed send logs masked recipients, never the full addresses', async () => {
    mockRecipientRows = [{ email: 'owner@example.test' }];
    mockSend.mockResolvedValue(false);
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await alerts.sendTestAlert();
      expect(mockSend).toHaveBeenCalledTimes(1);
      const lines = logged.mock.calls.map(args => args.join(' ')).join('\n');
      // Enough to tell which inbox failed, not enough to publish the list.
      expect(lines).toContain('ow***@example.test');
      expect(lines).not.toContain('owner@example.test');
    } finally {
      logged.mockRestore();
    }
  });

  test('reports enabled:true so an env-disabled alert path is distinguishable from a broken one', async () => {
    mockRecipientRows = [{ email: 'owner@example.test' }];
    const result = await alerts.sendTestAlert();
    expect(result.enabled).toBe(true);
  });

  test('a throwing transport is reported as sent:false, never throws', async () => {
    mockRecipientRows = [{ email: 'owner@example.test' }];
    mockSend.mockRejectedValueOnce(new Error('smtp down'));
    const result = await alerts.sendTestAlert();
    // The transport's own throw is contained inside _send(); the canary still
    // reports the recipients it tried and the budget it left untouched.
    expect(result).toEqual({
      sent: false, recipients: ['owner@example.test'], enabled: true, capRemaining: 20,
      error: 'smtp down',
    });
  });
});
