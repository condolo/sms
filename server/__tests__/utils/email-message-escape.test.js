/* ============================================================
   sendMessageNotification — HTML escaping of user-authored fields
   (security audit 2026-12, finding 10).

   email.js:986-994 interpolated subject, preview, senderName and
   schoolName raw into the school-branded message HTML while
   _escapeHtml existed in the same file and was used by ~60 sibling
   templates. A parent (lowest-privilege role) could phish any staff
   member from the school's own domain.

   Nodemailer is mocked; the platform transporter's sendMail captures
   the rendered HTML.
   ============================================================ */
'use strict';

process.env.SMTP_USER = 'smtp@test.io';
process.env.SMTP_PASS = 'testpass';

const mockSendMail = jest.fn().mockResolvedValue({ messageId: 'mock-id@test.io' });
jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({ sendMail: mockSendMail })),
}));

jest.mock('../../utils/model', () => ({
  _model: jest.fn(() => ({
    findOne: jest.fn(() => ({ lean: jest.fn().mockResolvedValue(null) })),
    updateOne: jest.fn(() => Promise.resolve({})),
  })),
}));

const email = require('../../utils/email');

beforeEach(() => { mockSendMail.mockClear(); });

async function renderMessage(overrides = {}) {
  await email.sendMessageNotification({
    recipientName: 'Jane Teacher',
    recipientEmail: 'jane@school.io',
    senderName: '<b>Head Teacher</b>',
    subject: 'Q & A <today>',
    preview: "=cmd|'/c calc'!A1",
    schoolName: 'Test "School" & Co',
    schoolEmail: 'office@test.school.io',
    schoolId: null,
    isDirect: true,
    appUrl: 'https://app.test.io',
    ...overrides,
  });
  return mockSendMail.mock.calls[mockSendMail.mock.calls.length - 1]?.[0]?.html ?? '';
}

describe('sendMessageNotification HTML escaping', () => {
  test('the rendered message was sent', async () => {
    const html = await renderMessage();
    expect(html.length).toBeGreaterThan(0);
  });

  test('senderName markup is escaped, not rendered', async () => {
    const html = await renderMessage();
    expect(html).toContain('&lt;b&gt;Head Teacher&lt;/b&gt;');
    expect(html).not.toContain('<b>Head Teacher</b>');
  });

  test('subject and preview are escaped', async () => {
    const html = await renderMessage();
    expect(html).toContain('Q &amp; A &lt;today&gt;');
    expect(html).toContain('=cmd|');
  });

  test('schoolName is escaped in the From line, the CTA and the footer', async () => {
    const html = await renderMessage();
    expect(html).toContain('Test &quot;School&quot; &amp; Co');
    expect((html.match(/Test &quot;School&quot; &amp; Co/g) || []).length).toBeGreaterThanOrEqual(3);
  });
});

describe('From header display-name escaping (reviewer reconciliation F10)', () => {
  const lastFrom = () => mockSendMail.mock.calls[mockSendMail.mock.calls.length - 1]?.[0]?.from ?? '';

  test('quotes in the school name are escaped in the From header', async () => {
    await renderMessage();   // schoolName: 'Test "School" & Co'
    expect(lastFrom()).toContain('Test \\"School\\" & Co via Msingi');
  });

  test('a backslash in the display name does not swallow the closing quote', async () => {
    await renderMessage({ schoolName: 'Back\\slash School' });
    expect(lastFrom()).toContain('Back\\\\slash School via Msingi');
  });
});
