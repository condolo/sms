'use strict';

const mockSend = jest.fn().mockResolvedValue(true);
jest.mock('../utils/email', () => ({ sendServerErrorAlert: (...args) => mockSend(...args) }));

const mockLean = jest.fn();
jest.mock('../utils/model', () => ({
  _model: jest.fn(() => ({
    find: () => ({ select: () => ({ lean: () => mockLean() }) }),
  })),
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

describe('5xx email alerts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.PLATFORM_ERROR_ALERT_EMAILS;
    mockLean.mockResolvedValue([{ email: 'owner@example.test' }, { email: 'support@example.test' }, { email: 'OWNER@example.test' }]);
    alerts._resetForTests();
  });

  test('emails active platform operators for a 500', async () => {
    await expect(alerts.notify(req(), { status: 500, body: { error: { message: 'boom' } } })).resolves.toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0]).toMatchObject({
      to: 'owner@example.test, support@example.test',
      method: 'POST',
      route: '/api/indicator-marks/definitions',
      status: 500,
      message: 'boom',
      schoolId: 'sch_1',
      userId: 'u1',
      role: 'teacher',
    });
  });

  test('does not email for 4xx responses', async () => {
    await expect(alerts.notify(req(), { status: 403, body: { error: { message: 'no' } } })).resolves.toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
  });

  test('deduplicates the same route and message inside the window', async () => {
    await alerts.notify(req(), { status: 500, body: { error: { message: 'same' } } });
    await alerts.notify(req(), { status: 500, body: { error: { message: 'same' } } });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  test('normalizes ids so different records do not defeat deduplication', () => {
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

  test('no recipients does not consume the dedupe slot', async () => {
    process.env.PLATFORM_ERROR_ALERT_FALLBACK_EMAILS = '';
    process.env.PLATFORM_EMAIL = '';
    process.env.SUPPORT_EMAIL = '';
    process.env.SMTP_USER = '';
    mockLean.mockResolvedValueOnce([]);
    await expect(alerts.notify(req(), { status: 500, body: { error: { message: 'no-recipients' } } })).resolves.toBe(false);
    expect(mockSend).not.toHaveBeenCalled();

    alerts._resetForTests();
    mockLean.mockResolvedValueOnce([{ email: 'owner@example.test' }]);
    await expect(alerts.notify(req(), { status: 500, body: { error: { message: 'no-recipients' } } })).resolves.toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  test('a failed email does not suppress the next occurrence', async () => {
    mockSend.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(alerts.notify(req(), { status: 500, body: { error: { message: 'retry-me' } } })).resolves.toBe(false);
    await expect(alerts.notify(req(), { status: 500, body: { error: { message: 'retry-me' } } })).resolves.toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(2);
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
