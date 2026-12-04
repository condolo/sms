/* ============================================================
   server/utils/email.js — undelivered alert recipients are masked

   `error-alerts._send` logs a masked recipient list, but the send it
   wraps goes through email._send, which used to print the full
   comma-joined list and persist it verbatim into email_failures.to.
   An undelivered 5xx alert is exactly the moment operator addresses
   must not be published to Render logs or a long-retention collection.

   This test drives the real sendServerErrorAlert through a failing
   transporter and pins both the log line and the persisted row.
   ============================================================ */
'use strict';

process.env.SMTP_USER = 'smtp@msingi.io';
process.env.SMTP_PASS = 'test-pass';

const mockSendMail = jest.fn(() => Promise.reject(new Error('Connection timeout')));
const mockFailureUpdate = jest.fn(() => Promise.resolve({}));

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({ sendMail: mockSendMail })),
}));

jest.mock('../utils/model', () => ({
  _model: jest.fn(() => ({
    updateOne: mockFailureUpdate,
    deleteMany: jest.fn(() => Promise.resolve({})),
  })),
}));

const email = require('../utils/email');

afterEach(() => {
  jest.restoreAllMocks();
  mockSendMail.mockClear();
  mockFailureUpdate.mockClear();
});

test('a failed alert masks recipients in the log and in email_failures', async () => {
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

  const sent = await email.sendServerErrorAlert({
    kind: 'first',
    to: 'owner@example.test, support@msingi.io',
    method: 'POST',
    route: '/api/example',
    status: 500,
    message: 'boom',
    count: 1,
  });

  expect(sent).toBe(false);
  expect(mockSendMail).toHaveBeenCalledTimes(1);

  const logged = errorSpy.mock.calls.map(call => call.join(' ')).join('\n');
  expect(logged).toContain('ow***@example.test');
  expect(logged).toContain('su***@msingi.io');
  expect(logged).not.toContain('owner@example.test');
  expect(logged).not.toContain('support@msingi.io');

  expect(mockFailureUpdate).toHaveBeenCalledTimes(1);
  const persisted = mockFailureUpdate.mock.calls[0][1].$setOnInsert.to;
  expect(persisted).toBe('ow***@example.test, su***@msingi.io');
});

test('a one-character mailbox is masked without leaking the separator twice', async () => {
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

  const sent = await email.sendServerErrorAlert({
    kind: 'first',
    to: 'a@x.test',
    method: 'POST',
    route: '/api/example',
    status: 500,
    message: 'boom',
    count: 1,
  });

  expect(sent).toBe(false);
  const logged = errorSpy.mock.calls.map(call => call.join(' ')).join('\n');
  expect(logged).toContain('***@x.test');
  expect(logged).not.toContain('a@x.test');
  expect(mockFailureUpdate.mock.calls[0][1].$setOnInsert.to).toBe('***@x.test');
});
