/* ============================================================
   GET/PUT /api/users/me — no credential fields leave the server

   Security audit 2026-12 (docs/SECURITY-AUDIT-2026-12.md, finding P0-1):
   both routes built the response with a manual spread that deleted
   exactly three of the twenty fields utils/safe-user.js lists —
   pinHash (a 4-digit PIN, instant offline crack), loginOtp (SHA-256 of
   a six-digit code, reversible in under a second), resetToken,
   tempPassword, twoFactorSecret and the rest all rode out to the
   browser. safe-user.js states the contract: "Every auth response
   must build its user through safeUser(); never spread a raw user
   document into JSON."

   Real authMiddleware — not mocked away. All DB calls mocked.
   ============================================================ */

const SCHOOL_ID = 'sch_demo_001';
const USER_ID   = 'usr_me_001';

/* Every field USER_SECRET_FIELDS names, set to a sentinel that would
   be obvious if it ever leaks into a response. */
const SECRETS = {
  password:               'HASH_password',
  passwordHash:           'HASH_passwordHash',
  pinHash:                'HASH_pin',
  tempPassword:           'TEMP_123',
  twoFactorSecret:        'JBSWY3DPEHPK3PXP',
  mfaSecret:              'JBSWY3DPEHPK3PXP2',
  mfaOtp:                 'OTP_mfa',
  mfaExpiry:              '2026-12-14T00:00:00.000Z',
  loginOtp:               'HASH_otp',
  loginOtpExpiry:         '2026-12-14T00:00:00.000Z',
  loginOtpAttempts:       2,
  loginOtpSentAt:         '2026-12-13T00:00:00.000Z',
  resetToken:             'HASH_reset',
  resetTokenExpiry:       '2026-12-14T00:00:00.000Z',
  resetExpires:           '2026-12-14T00:00:00.000Z',
  passwordResetToken:     'HASH_prst',
  passwordResetExpires:   '2026-12-14T00:00:00.000Z',
  emailVerificationToken: 'HASH_evt',
  verificationToken:      'HASH_vt',
};

const FAKE_USER = {
  _id:       'oid_me_001',
  id:        USER_ID,
  schoolId:  SCHOOL_ID,
  name:      'Self Service',
  email:     'self@demo.school',
  role:      'teacher',
  primaryRole: 'teacher',
  roles:     ['teacher'],
  isActive:  true,
  ...SECRETS,
};

function mockChainObj(obj) {
  return { select: () => mockChainObj(obj), lean: () => Promise.resolve(obj), updateOne: () => Promise.resolve({ modifiedCount: 1 }), updateMany: () => Promise.resolve({ modifiedCount: 0 }) };
}

let mockUsers;

jest.mock('../../utils/model', () => ({
  _model: jest.fn(() => ({ findOne: () => mockChainObj(null), collection: { createIndex: () => Promise.resolve() } })),
}));

jest.mock('../../utils/tenant-model', () => ({
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: jest.fn((col) => {
    if (col === 'users') {
      return {
        findOne: () => mockChainObj(mockUsers),
        updateOne: () => Promise.resolve({ modifiedCount: 1 }),
      };
    }
    if (col === 'user_photos') {
      return { findOne: () => mockChainObj(null) };
    }
    return { findOne: () => mockChainObj(null), updateOne: () => Promise.resolve({}), updateMany: () => Promise.resolve({}) };
  }),
}));

jest.mock('../../utils/email', () => ({ sendWelcomeCredentials: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/provision-identities', () => ({ provisionIdentityForUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/token-version', () => ({ revokeUserTokens: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/audit', () => ({ log: jest.fn().mockResolvedValue(undefined) }));

const express   = require('express');
const supertest = require('supertest');
const { sign }  = require('../../utils/jwt');
const { USER_SECRET_FIELDS } = require('../../utils/safe-user');
const usersRouter = require('../../routes/users');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(require('cookie-parser')());
  app.use('/api/users', usersRouter);
  return app;
}

function cookieFor() {
  return `token=${sign({ userId: USER_ID, schoolId: SCHOOL_ID, role: 'teacher', roles: ['teacher'] })}`;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUsers = { ...FAKE_USER };
});

/* The contract lives in safe-user.js — assert against ITS list, not a
   copy, so a field added there is covered here automatically. */
describe('GET /api/users/me — credential fields never leave the server', () => {
  test('omits every USER_SECRET_FIELDS entry from the response', async () => {
    const res = await supertest(buildApp())
      .get('/api/users/me')
      .set('Cookie', cookieFor());

    expect(res.status).toBe(200);
    expect(res.body.user).toBeDefined();
    for (const field of USER_SECRET_FIELDS) {
      expect(res.body.user[field]).toBeUndefined();
    }
  });

  test('keeps the public fields the profile page needs', async () => {
    const res = await supertest(buildApp())
      .get('/api/users/me')
      .set('Cookie', cookieFor());

    expect(res.body.user.id).toBe(USER_ID);
    expect(res.body.user.name).toBe('Self Service');
    expect(res.body.user.email).toBe('self@demo.school');
    expect(res.body.user.photoUrl).toBeNull();
  });
});

describe('PUT /api/users/me — same contract on the updated profile', () => {
  test('omits every USER_SECRET_FIELDS entry from the response', async () => {
    const res = await supertest(buildApp())
      .put('/api/users/me')
      .set('Cookie', cookieFor())
      .send({ phone: '0700000000' });

    expect(res.status).toBe(200);
    for (const field of USER_SECRET_FIELDS) {
      expect(res.body.user[field]).toBeUndefined();
    }
    expect(res.body.user.id).toBe(USER_ID);
  });
});
