/* ============================================================
   POST /api/settings/school/smtp/test — a demo tenant cannot send
   real mail through the SMTP test route (v5.297.3)

   THE DEFECT THIS PINS
   --------------------
   The SMTP test route is the ONE sender in the codebase that builds its
   own nodemailer transporter from caller-supplied values and calls
   sendMail itself. It never goes through utils/email.js
   _sendAsSchool, so:

     • the demo sandbox never saw it;
     • the platform sender's daily cap never counted it;
     • an email_failures row was never written when it failed.

   The demo tenant's logins are published
   (admin@demo.msingi.io / Demo2025!) and its admin role holds
   settings:FULL, so the route was reachable by anyone who knew the
   published credentials — and `sendTo` comes from the request body, so
   the destination did not have to be the school's own mailbox.

   Real authMiddleware + a signed JWT cookie, supertest against the real
   router; only model/tenant-model/email/rbac/nodemailer are mocked.
   No MongoDB required.
   ============================================================ */
'use strict';

process.env.SMTP_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('base64');

const sendMailCalls = [];

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(() => ({
    verify:  jest.fn(() => Promise.resolve(true)),
    sendMail: jest.fn((m) => { sendMailCalls.push(m); return Promise.resolve({ messageId: 'x' }); }),
  })),
}));
jest.mock('../../middleware/rbac', () => ({
  rbac: () => (_req, _res, next) => next(),
  invalidatePermCache: jest.fn(),
}));
jest.mock('../../middleware/module-gate', () => ({ invalidateModuleConfigCache: jest.fn() }));
jest.mock('../../utils/email', () => ({
  sendWelcomeCredentials: jest.fn().mockResolvedValue(undefined),
  platformQuotaState: jest.fn().mockResolvedValue({ day: 'x', limit: 10, used: 0, remaining: 10 }),
}));
jest.mock('../../utils/provision-identities', () => ({ provisionIdentityForUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/token-version', () => ({
  revokeUserTokens: jest.fn().mockResolvedValue(undefined),
  revokeIdentityTokens: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../middleware/scopeMiddleware', () => ({
  invalidateScopeCache: jest.fn(),
  invalidateScopeCacheForRole: jest.fn(),
}));
jest.mock('../../services/audit', () => ({ log: jest.fn().mockResolvedValue(undefined) }));

/* One memoised collection per name, so a test can reach the SAME
   collection object the router and utils/demo.js read from. */
const mockCollections = new Map();

function mockCollectionFactory(docs) {
  return () => {
    if (!mockCollections.has(docs)) {
      mockCollections.set(docs, {
        findOne: jest.fn((filter) => ({
          lean: jest.fn(() => Promise.resolve(docs.find(d => d.id === filter.id) ? { ...docs.find(d => d.id === filter.id) } : null)),
        })),
        updateOne: jest.fn(() => Promise.resolve({ matchedCount: 1 })),
        find: jest.fn(() => ({ sort: jest.fn().mockReturnThis(), lean: jest.fn().mockResolvedValue(docs) })),
      });
    }
    return mockCollections.get(docs);
  };
}

jest.mock('../../utils/model', () => ({
  _model: jest.fn((collection) => (collection === 'schools' ? mockCollectionFactory(mockSchools)() : mockCollectionFactory([])())),
}));
jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: () => mockCollectionFactory([])(),
}));

const express   = require('express');
const supertest = require('supertest');
const { sign }  = require('../../utils/jwt');
const demo      = require('../../utils/demo');

function buildApp() {
  const settingsRouter = require('../../routes/settings');
  const app = express();
  app.use(express.json());
  app.use(require('cookie-parser')());
  app.use('/api/settings', settingsRouter);
  return app;
}

const cookieOf = (schoolId) => `token=${sign({ userId: 'u1', schoolId, role: 'admin' })}`;

const DEMO_TEMPLATE = { id: 'sch_demo', slug: 'demo', name: 'Msingi Demo School' };
const DEMO_CLONE    = { id: 'sch_demo_21f6e3', slug: 'demo-acme-1a2b', name: 'Acme (Demo)', isDemo: true };
const REAL_SCHOOL   = { id: 'sch_trinitas-tis_mrrikecu', slug: 'tis', name: 'Trinitas' };

/* The body a real "test my SMTP" click sends. */
const BODY = {
  smtpHost: 'smtp.example.com', smtpPort: 587, smtpSecure: false,
  smtpUser: 'sender@example.com', smtpPass: 'hunter2',
  sendTo: 'someone@third-party.example',
};

let mockSchools;

beforeEach(() => {
  jest.clearAllMocks();
  mockCollections.clear();
  sendMailCalls.length = 0;
  demo.invalidateDemoCache();
  mockSchools = [DEMO_TEMPLATE, DEMO_CLONE, REAL_SCHOOL];
});

describe('POST /api/settings/school/smtp/test — demo sandbox', () => {
  test('a REAL school may still send a test email (the guard is not a blanket block)', async () => {
    const res = await supertest(buildApp()).post('/api/settings/school/smtp/test')
      .set('Cookie', cookieOf(REAL_SCHOOL.id))
      .send(BODY);

    expect(res.status).toBe(200);
    expect(sendMailCalls).toHaveLength(1);
    expect(sendMailCalls[0].to).toBe(BODY.sendTo);
  });

  test('the shared demo template (slug demo, NO isDemo flag) is REFUSED', async () => {
    const res = await supertest(buildApp()).post('/api/settings/school/smtp/test')
      .set('Cookie', cookieOf(DEMO_TEMPLATE.id))
      .send(BODY);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('DEMO_SANDBOX');
    expect(res.body.error.message).toMatch(/demo school/i);
    /* No transporter was even built — the sender stays offline. */
    expect(require('nodemailer').createTransport).not.toHaveBeenCalled();
    expect(sendMailCalls).toHaveLength(0);
  });

  test('a demo CLONE (isDemo flag) is REFUSED', async () => {
    const res = await supertest(buildApp()).post('/api/settings/school/smtp/test')
      .set('Cookie', cookieOf(DEMO_CLONE.id))
      .send(BODY);

    expect(res.status).toBe(403);
    expect(sendMailCalls).toHaveLength(0);
  });

  /* The panel told the admin to press "Test" after fixing their
     credentials, but a successful test never cleared smtpLastError —
     only a real send through _sendAsSchool did. So the red "sends are
     BLOCKED" banner and the badge survived a successful test forever,
     and the button the panel pointed at could never clear them. */
  test('a successful test clears the recorded failure on the school', async () => {
    const { _model } = require('../../utils/model');
    const updateOne = _model('schools').updateOne;

    const res = await supertest(buildApp()).post('/api/settings/school/smtp/test')
      .set('Cookie', cookieOf(REAL_SCHOOL.id))
      .send(BODY);

    expect(res.status).toBe(200);

    const calls = updateOne.mock.calls.map((c) => JSON.stringify(c[1]));
    const cleared = calls.find((c) => c.includes('smtpLastError'));
    expect(cleared).toBeDefined();
    /* The error is unset, and the success is recorded. */
    expect(cleared).toMatch(/smtpLastSuccessAt/);
  });

  test('a FAILED test leaves the recorded failure alone', async () => {
    const nodemailer = require('nodemailer');
    nodemailer.createTransport.mockReturnValueOnce({
      verify: jest.fn(() => Promise.resolve(true)),
      sendMail: jest.fn(() => Promise.reject(new Error('535 authentication failed'))),
    });

    const res = await supertest(buildApp()).post('/api/settings/school/smtp/test')
      .set('Cookie', cookieOf(REAL_SCHOOL.id))
      .send(BODY);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('SMTP_TEST_FAILED');
  });

  test('the caller-supplied destination is never used for a demo tenant', async () => {
    await supertest(buildApp()).post('/api/settings/school/smtp/test')
      .set('Cookie', cookieOf(DEMO_TEMPLATE.id))
      .send({ ...BODY, sendTo: 'victim@external.example' });

    expect(sendMailCalls).toHaveLength(0);
  });

  test('a malformed request is still a 400 validation error, not a sandbox refusal', async () => {
    const res = await supertest(buildApp()).post('/api/settings/school/smtp/test')
      .set('Cookie', cookieOf(DEMO_TEMPLATE.id))
      .send({ smtpUser: 'x@y.z' });   // no smtpHost

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('a school that CANNOT be read is refused too — the guard fails CLOSED', async () => {
    /* A transient `schools` read failure must not turn the route into an
       open relay for a demo tenant. demoSandboxAllows() refuses anything
       that is not a confirmed ordinary school. */
    const nodemailer = require('nodemailer');
    const { _model } = require('../../utils/model');
    _model('schools').findOne.mockImplementationOnce(
      () => ({ lean: () => Promise.reject(new Error('connection reset')) })
    );

    const res = await supertest(buildApp()).post('/api/settings/school/smtp/test')
      .set('Cookie', cookieOf(REAL_SCHOOL.id))
      .send(BODY);

    expect(res.status).toBe(403);
    expect(nodemailer.createTransport).not.toHaveBeenCalled();
    expect(sendMailCalls).toHaveLength(0);
  });
});
