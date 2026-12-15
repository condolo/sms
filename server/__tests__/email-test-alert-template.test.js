/* ============================================================
   The server-error alert template: first / digest / resolved are
   unchanged, and the canary's kind:'test' cannot be mistaken for a
   real 5xx in an inbox.

   Production could not tell a synthetic delivery probe from a genuine
   incident: the canary used kind:'first', so it carried the same
   "500 Internal Server Error" heading and the same "[Msingi] 500 ..."
   subject as the alert it was only supposed to be testing.

   The transporter is mocked at the nodemailer boundary, so the real
   template, subject and HTML are what is asserted — no SMTP, no DB.
   ============================================================ */
'use strict';

// Captured before the app modules load: email.js reads these at require time.
process.env.SMTP_USER = 'smtp@example.test';
process.env.SMTP_PASS = 'app-password';

const mockSendMail = jest.fn(async () => ({ messageId: 'msg-test' }));
jest.mock('nodemailer', () => ({ createTransport: () => ({ sendMail: mockSendMail }) }));

const email = require('../utils/email');

const BASE = {
  to: 'operator1@example.test',
  method: 'POST',
  route: '/api/indicator-marks/definitions',
  status: 500,
  message: 'boom',
  count: 3,
  firstSeenAt: '2026-12-04T09:00:00.000Z',
  lastSeenAt: '2026-12-04T09:05:00.000Z',
  correlationId: 'req-123',
  schoolId: 'sch_1',
  userId: 'u1',
  role: 'teacher',
  ip: '10.0.0.1',
  commit: 'abc1234',
  occurredAt: '2026-12-04T09:05:00.000Z',
  userAgent: 'jest',
};

async function sendOne(kind, overrides = {}) {
  mockSendMail.mockClear();
  await email.sendServerErrorAlert({ ...BASE, ...overrides, kind });
  return mockSendMail.mock.calls[0][0];
}

describe('sendServerErrorAlert', () => {
  test('first keeps its exact subject and heading', async () => {
    const mail = await sendOne('first');
    expect(mail.subject).toBe('[Msingi] 500 POST /api/indicator-marks/definitions');
    expect(mail.html).toContain('500 Internal Server Error: POST /api/indicator-marks/definitions');
    expect(mail.html).toContain('A new server error was recorded.');
    expect(mail.html).not.toContain('TEST ALERT');
  });

  test('digest keeps its exact subject and heading', async () => {
    const mail = await sendOne('digest');
    expect(mail.subject).toBe('[Msingi] 500 POST /api/indicator-marks/definitions');
    expect(mail.html).toContain('Still failing: 500 POST /api/indicator-marks/definitions');
    expect(mail.html).toContain('This incident is still open.');
    expect(mail.html).not.toContain('TEST ALERT');
  });

  test('resolved keeps the [Msingi] Resolved subject and heading', async () => {
    const mail = await sendOne('resolved');
    expect(mail.subject).toBe('[Msingi] Resolved POST /api/indicator-marks/definitions');
    expect(mail.html).toContain('Resolved: 500 POST /api/indicator-marks/definitions');
    expect(mail.html).toContain('No occurrences for 30 minutes.');
    expect(mail.html).not.toContain('TEST ALERT');
  });

  test('the canary is labelled a TEST in subject, heading and summary', async () => {
    const mail = await sendOne('test', { method: 'GET', route: '/api/platform/test-email' });
    expect(mail.subject).toBe('[Msingi] TEST GET /api/platform/test-email');
    expect(mail.html).toContain('TEST ALERT: alert delivery is working — GET /api/platform/test-email');
    expect(mail.html).toContain('This is a synthetic delivery test, not a real server error.');
    // The body rows are the same ones a real alert carries, but the framing
    // and the footer cannot read like a live incident.
    expect(mail.html).toContain('Automated alert-delivery test from Msingi.');
    expect(mail.html).not.toContain('Repeats update this incident');
    expect(mail.html).toContain('No server error occurred and no incident was recorded');
  });

  test('a real first alert carries no test disclaimer', async () => {
    const mail = await sendOne('first');
    expect(mail.html).not.toContain('No server error occurred');
  });
});