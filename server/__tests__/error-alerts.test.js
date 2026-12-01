'use strict';

const mockSend = jest.fn().mockResolvedValue(true);
jest.mock('../utils/email', () => ({ sendServerErrorAlert: (...args) => mockSend(...args) }));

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
