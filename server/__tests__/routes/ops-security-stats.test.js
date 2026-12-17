/* GET /api/ops/security/stats - live platform-wide security counters
   (PR #59 follow-up): locked accounts, failed logins, lockouts, sessions,
   audit severity split, open incidents, top targeted accounts/schools.
   Aggregations are mocked; the gate is the shared platformSession stub. */
'use strict';

const counts = {};
let mockTopAccounts = [];
let mockTopSchools = [];

function mockModelFor(collection) {
  return {
    countDocuments: async (filter) => {
      const key = collection + ':' + JSON.stringify(filter);
      return counts[key] ?? 0;
    },
    aggregate: async (pipeline) => {
      const all = JSON.stringify(pipeline ?? []);
      if (all.includes('loginId')) return mockTopAccounts;
      if (all.includes('schoolId')) return mockTopSchools;
      return [];
      return [];
    },
  };
}

jest.mock('../../middleware/auth', () => ({
  platformSession: (_req, _res, next) => next(),
}));

jest.mock('../../services/ops', () => ({
  fullReport: jest.fn(),
  release: { history: jest.fn(), get: jest.fn(), verify: jest.fn() },
  // The aggregation moved into the engine (routes stay thin); exercise the
  // real one against the mocked _model above.
  security: jest.requireActual('../../services/ops/engines/security'),
}));

jest.mock('../../utils/backupStorage', () => ({ storageReady: jest.fn(() => false) }));

jest.mock('../../utils/model', () => ({
  _model: jest.fn((c) => mockModelFor(c)),
}));

const express   = require('express');
const supertest = require('supertest');
const opsRouter = require('../../routes/ops');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/ops', opsRouter);
  return app;
}

beforeEach(() => {
  for (const k of Object.keys(counts)) delete counts[k];
  mockTopAccounts = [{ _id: 'teacher@school.io', count: 12 }];
  mockTopSchools = [{ _id: 'sch_a', count: 9 }];
});

describe('GET /api/ops/security/stats', () => {
  test('returns live counters, severity split and top targets', async () => {
    const res = await supertest(buildApp()).get('/api/ops/security/stats');
    expect(res.status).toBe(200);
    const { data } = res.body;

    expect(data.window.hours).toBe(24);
    expect(data.lockouts).toMatchObject({ lockedNow: 0, trackedAccounts: 0, failed24h: 0, lockouts24h: 0, failed7d: 0 });
    expect(data.sessions).toMatchObject({ active: 0, revoked24h: 0 });
    expect(data.audit).toMatchObject({ events24h: 0, critical24h: 0, warn24h: 0 });
    expect(data.incidents.open).toBe(0);
    expect(data.topTargetedAccounts).toEqual([{ loginId: 'teacher@school.io', count: 12 }]);
    expect(data.topTargetedSchools).toEqual([{ schoolId: 'sch_a', count: 9 }]);
    expect(data.generatedAt).toBeTruthy();
  });

  test('surfaces non-zero counters and a degraded flag when a source fails', async () => {
    // Simulate a failing collection: aggregate throws -> route must still answer.
    const model = require('../../utils/model');
    const real = model._model.getMockImplementation();
    model._model.mockImplementation((c) => {
      if (c === 'security_events') {
        return {
          countDocuments: async () => 7,
          aggregate: async () => { throw new Error('agg down'); },
        };
      }
      return real(c);
    });

    const res = await supertest(buildApp()).get('/api/ops/security/stats');
    expect(res.status).toBe(200);
    expect(res.body.data.lockouts.failed24h).toBe(7);
    expect(res.body.data.topTargetedAccounts).toEqual([]);
    expect(res.body.data.degraded).toBe(true);

    model._model.mockImplementation(real);
  });
});

describe('filter contracts (PR59 pre-merge review F2)', () => {
  test('each counter queries the field type its producer writes', async () => {
    const seen = [];
    const model = require('../../utils/model');
    const real = model._model.getMockImplementation();
    model._model.mockImplementation((c) => {
      const base = real(c);
      return {
        ...base,
        countDocuments: async (filter) => { seen.push({ c, filter }); return 0; },
      };
    });

    await supertest(buildApp()).get('/api/ops/security/stats');
    model._model.mockImplementation(real);

    const find = (coll, pred) => seen.filter(s => s.c === coll && pred(s.filter));
    // security_events.timestamp is an ISO STRING written by securityService
    const se = find('security_events', f => f.type === 'LOGIN_FAILURE' && f.timestamp);
    expect(se.length).toBeGreaterThan(0);
    expect(typeof se[0].filter.timestamp.$gte).toBe('string');
    // sessions.absoluteExpiry / revokedAt are BSON Dates
    const sess = find('sessions', f => f.status === 'active');
    expect(sess[0].filter.absoluteExpiry.$gt instanceof Date).toBe(true);
    const rev = find('sessions', f => f.status === 'revoked');
    expect(rev[0].filter.revokedAt.$gte instanceof Date).toBe(true);
    // login_failures.lockedUntil is a BSON Date
    const lf = find('login_failures', f => f.lockedUntil);
    expect(lf[0].filter.lockedUntil.$gt instanceof Date).toBe(true);
    // audit_logs.createdAt is a BSON Date
    const al = find('audit_logs', f => f.createdAt);
    expect(al[0].filter.createdAt.$gte instanceof Date).toBe(true);
  });

  test('a single failing counter sets degraded:true (F1)', async () => {
    const model = require('../../utils/model');
    const real = model._model.getMockImplementation();
    model._model.mockImplementation((c) => {
      const base = real(c);
      if (c !== 'sessions') return base;
      return {
        ...base,
        countDocuments: async (filter) => {
          if (filter.status === 'revoked') throw new Error('shard down');
          return base.countDocuments(filter);
        },
      };
    });

    const res = await supertest(buildApp()).get('/api/ops/security/stats');
    model._model.mockImplementation(real);

    expect(res.status).toBe(200);
    expect(res.body.data.sessions.revoked24h).toBeNull();
    expect(res.body.data.degraded).toBe(true);
  });
});
