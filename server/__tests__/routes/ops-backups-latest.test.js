/* GET /api/ops/backups/latest - per-school latest nightly backup status
   from backup_logs (PR #59 follow-up). Platform-session gated in ops.js;
   the gate itself is covered by the shared ops-suite pattern, here the
   bypass stub passes through and we pin the aggregation + payload shape:
   filename only (never a local storageRef path), statuses
   ok/stale/failed/shrunk/never, and orphan log rows (a deleted school) are
   not listed as live schools while the school list is readable. */
'use strict';

let mockLogs = [];
let mockSchools = [];
let mockSchoolsFails = false;

function mockMakeQuery(filter) {
  const q = {
    sort: () => q,
    limit: () => q,
    lean: async () => mockLogs.filter(l => !filter?.failed || l.failed !== true),
  };
  return q;
}

jest.mock('../../middleware/auth', () => ({
  platformSession: (_req, _res, next) => next(),
}));

jest.mock('../../services/ops', () => ({
  fullReport: jest.fn(),
  release: { history: jest.fn(), get: jest.fn(), verify: jest.fn() },
  // The aggregation moved into the engine (routes stay thin); exercise the
  // real one against the mocked _model above.
  backups: jest.requireActual('../../services/ops/engines/backups'),
}));

jest.mock('../../utils/backupStorage', () => ({
  storageReady: jest.fn(() => true),
}));

jest.mock('../../utils/model', () => ({
  _model: jest.fn((c) => {
    if (c === 'backup_logs') return { find: (filter) => mockMakeQuery(filter) };
    if (c === 'schools') {
      return {
        find: () => ({
          lean: async () => {
            if (mockSchoolsFails) throw new Error('schools collection unavailable');
            return mockSchools;
          },
        }),
      };
    }
    return {};
  }),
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

const H = 3600 * 1000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const okRow = (schoolId, msAgo, extra = {}) => ({
  schoolId, source: 'cron', createdAt: ago(msAgo), totalRecords: 500, bytes: 10240,
  filename: `Msingi_Backup_${schoolId}.ndjson.gz.enc`, encrypted: true,
  cloudStorage: true, verified: true, ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockSchoolsFails = false;
  process.env.BACKUP_S3_BUCKET = 'test-bucket';
  mockSchools = [
    { id: 'sch_ok',    name: 'Alpha', slug: 'alpha' },
    { id: 'sch_stale', name: 'Beta',  slug: 'beta' },
    { id: 'sch_failed', name: 'Gamma', slug: 'gamma' },
    { id: 'sch_never', name: 'Delta', slug: 'delta' },
  ];
  mockLogs = [
    okRow('sch_failed', 1 * H, { failed: true, error: 'boom', filename: undefined }),
    okRow('sch_gone', 3 * H),
    okRow('sch_ok', 2 * H),
    okRow('sch_failed', 25 * H),
    okRow('sch_stale', 72 * H),
  ];
});

describe('GET /api/ops/backups/latest', () => {
  test('per-school latest status, summary counts, no storage paths leaked', async () => {
    const res = await supertest(buildApp()).get('/api/ops/backups/latest');
    expect(res.status).toBe(200);
    const { data } = res.body;
    expect(data.storage).toEqual({ cloud: true, bucket: 'test-bucket' });
    expect(data.summary.schools).toBe(4); // live schools only; sch_gone is deleted
    expect(data.summary.ok).toBe(1);      // sch_ok
    expect(data.summary.stale).toBe(1);   // sch_stale (72h > 36h window)
    expect(data.summary.failed).toBe(1);  // sch_failed (latest run failed)
    expect(data.summary.never).toBe(1);   // sch_never

    const byId = Object.fromEntries(data.backups.map(b => [b.schoolId, b]));
    expect(byId.sch_ok.status).toBe('ok');
    expect(byId.sch_ok.bytes).toBe(10240);
    expect(byId.sch_ok.encrypted).toBe(true);
    expect(byId.sch_stale.status).toBe('stale');
    expect(byId.sch_failed.status).toBe('failed');
    expect(byId.sch_failed.error).toBe('boom');
    expect(byId.sch_never.status).toBe('never');
    expect(byId.sch_never.lastSuccessAt).toBeNull();
    expect(byId.sch_gone).toBeUndefined();

    for (const b of data.backups) {
      expect(b).not.toHaveProperty('storageRef');
    }
  });

  test('a school list failure keeps orphan rows instead of showing nothing', async () => {
    mockSchoolsFails = true;
    const res = await supertest(buildApp()).get('/api/ops/backups/latest');
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.data.backups.map(b => [b.schoolId, b]));
    expect(byId.sch_gone.status).toBe('ok');
    // Every school that has a log row is listed; one with no row is unknown.
    expect(res.body.data.summary.schools).toBe(4);
    expect(byId.sch_never).toBeUndefined();
  });
});