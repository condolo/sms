/* ============================================================
   server/utils/email.js — _resolveTransporter() Reply-To fallback
   chain (2026-10-26)

   Reported directly: "we set up email smtp for each school and
   sometimes i still get direct emails from the users in a particular
   system." Traced to `systemEmail` being read everywhere as the
   Reply-To fallback for the platform-SMTP path, but having no
   Settings UI field and not being in settings.js's PATCH whitelist —
   confirmed directly against production: every real school's
   `systemEmail` is null, with no way for an admin to ever set it. Any
   email sent via the platform-SMTP fallback (custom SMTP not
   configured, or it fails) therefore always had its Reply-To collapse
   to PLATFORM_EMAIL — the platform owner's own inbox — regardless of
   which school it was "from".

   This pins the fix: `school.email` (the school's own general contact
   address, which schools commonly do have set even without
   `systemEmail`) is now also tried before falling through to the
   platform's address.

   All DB calls mocked — no MongoDB required.
   ============================================================ */
'use strict';

process.env.SMTP_USER = 'platform@example.com';
process.env.SMTP_PASS = 'platformpass';
process.env.PLATFORM_EMAIL = 'platform@example.com';

let mockSchoolDoc = null;

jest.mock('../utils/model', () => ({
  _model: jest.fn(() => ({
    findOne: () => ({ lean: () => Promise.resolve(mockSchoolDoc) }),
  })),
}));

// Custom SMTP never configured for these schools in this file's tests —
// smtpEncryptReady() is irrelevant to the Reply-To fallback itself, but
// must exist so _resolveTransporter doesn't throw requiring the real module.
jest.mock('../utils/smtpEncrypt', () => ({
  decrypt: jest.fn(() => 'decrypted-pass'),
  smtpEncryptReady: jest.fn(() => false),
}));

const { _resolveTransporter, invalidateSmtpCache } = require('../utils/email');

beforeEach(() => {
  mockSchoolDoc = null;
});

describe('_resolveTransporter — Reply-To fallback chain', () => {
  test('no schoolId at all (platform-level email) — falls straight to PLATFORM_EMAIL', async () => {
    const r = await _resolveTransporter(null, { schoolName: 'Anyone' });
    expect(r.isCustom).toBe(false);
    expect(r.replyTo).toBe('platform@example.com');
  });

  test('schoolId given, caller passes an explicit schoolEmail — that wins over everything', async () => {
    invalidateSmtpCache('sch_1');
    mockSchoolDoc = { id: 'sch_1', email: 'office@school.example', systemEmail: null };
    const r = await _resolveTransporter('sch_1', { schoolName: 'Test School', schoolEmail: 'explicit@caller.example' });
    expect(r.replyTo).toBe('explicit@caller.example');
  });

  test("caller passes '' (the real students.js pattern: school.systemEmail || '') and systemEmail is unset — falls back to school.email, NOT the platform owner", async () => {
    invalidateSmtpCache('sch_2');
    mockSchoolDoc = { id: 'sch_2', email: 'admin@realschool.example', systemEmail: null };
    const r = await _resolveTransporter('sch_2', { schoolName: 'Real School', schoolEmail: '' });
    expect(r.replyTo).toBe('admin@realschool.example');
    expect(r.replyTo).not.toBe('platform@example.com');
  });

  test('systemEmail IS set — it wins over school.email (more specific than the general contact address)', async () => {
    invalidateSmtpCache('sch_3');
    mockSchoolDoc = { id: 'sch_3', email: 'general@school.example', systemEmail: 'notifications@school.example' };
    const r = await _resolveTransporter('sch_3', { schoolName: 'School', schoolEmail: '' });
    expect(r.replyTo).toBe('notifications@school.example');
  });

  test('neither systemEmail nor school.email is set — only then falls back to the platform address', async () => {
    invalidateSmtpCache('sch_4');
    mockSchoolDoc = { id: 'sch_4', email: null, systemEmail: null };
    const r = await _resolveTransporter('sch_4', { schoolName: 'New School', schoolEmail: '' });
    expect(r.replyTo).toBe('platform@example.com');
  });

  /* A school whose settings could not be READ is not a school without
     SMTP of its own — we simply do not know. This test used to pin the
     OPPOSITE: it asserted that a database error "fails open to the
     platform address", which is the exact defect v5.297.3 removes. A
     transient blip sent the message from Msingi's mailbox while the
     school believed it was using its own server. */
  test('school lookup fails (DB error) — the platform sender is NOT used, and it never throws', async () => {
    invalidateSmtpCache('sch_5');
    const { _model } = require('../utils/model');
    _model.mockImplementationOnce(() => ({ findOne: () => ({ lean: () => Promise.reject(new Error('boom')) }) }));
    const r = await _resolveTransporter('sch_5', { schoolName: 'Flaky', schoolEmail: '' });
    expect(r.error).toBeDefined();
    expect(r.transporter).toBeNull();
    expect(r.isCustom).toBe(true);
    /* The reason distinguishes a READ failure from "the school does not
       exist". Both refuse the send, but they have different remedies: a
       read failure is worth retrying, a missing school is worth
       correcting. Collapsing them would leave the operator guessing. */
    expect(r.error.message).toMatch(/could not be read/i);
    expect(r.error.message).not.toMatch(/was not found/i);
  });

  test('a failed lookup is NOT cached — the next call re-resolves once the database recovers', async () => {
    invalidateSmtpCache('sch_5b');
    const { _model } = require('../utils/model');
    _model.mockImplementationOnce(() => ({ findOne: () => ({ lean: () => Promise.reject(new Error('boom')) }) }));

    const first = await _resolveTransporter('sch_5b', { schoolName: 'Flaky', schoolEmail: '' });
    expect(first.error).toBeDefined();

    // The database recovers.
    mockSchoolDoc = { id: 'sch_5b', email: 'office@school.example', systemEmail: null };
    const second = await _resolveTransporter('sch_5b', { schoolName: 'Flaky', schoolEmail: '' });
    expect(second.error).toBeUndefined();
    expect(second.transporter).toBeTruthy();
  });

  test('a school that does not exist is a visible failure, not a platform send', async () => {
    invalidateSmtpCache('sch_missing');
    mockSchoolDoc = null;   // the read succeeds; the document is simply absent
    const r = await _resolveTransporter('sch_missing', { schoolName: 'Ghost', schoolEmail: '' });
    expect(r.error).toBeDefined();
    expect(r.transporter).toBeNull();
    expect(r.isCustom).toBe(true);
    /* And it says the school was NOT FOUND — the other half of the
       read-failure / not-found distinction. */
    expect(r.error.message).toMatch(/was not found/i);
  });

  test('a platform decision is NOT cached — a school change is picked up next call, and an explicit schoolEmail still wins', async () => {
    invalidateSmtpCache('sch_6');
    mockSchoolDoc = { id: 'sch_6', email: 'first@school.example', systemEmail: null };
    const first  = await _resolveTransporter('sch_6', { schoolName: 'Cache Test', schoolEmail: '' });
    expect(first.replyTo).toBe('first@school.example');

    /* Platform decisions are deliberately not cached (see the note in
       _resolveTransporter): a cached platform result on one worker would
       outlive a school enabling its own SMTP on another, charging a
       school that no longer uses the platform sender. So the next call
       re-reads the school and picks up the changed address. */
    mockSchoolDoc = { id: 'sch_6', email: 'changed@school.example', systemEmail: null };
    const second = await _resolveTransporter('sch_6', { schoolName: 'Cache Test', schoolEmail: '' });
    expect(second.replyTo).toBe('changed@school.example');

    const overridden = await _resolveTransporter('sch_6', { schoolName: 'Cache Test', schoolEmail: 'override@caller.example' });
    expect(overridden.replyTo).toBe('override@caller.example');
  });
});
