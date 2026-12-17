/* ============================================================
   authMiddleware — session liveness (security audit 2026-12, P0-2a)

   The gap: a revoked or user-terminated session's JWT used to keep
   working on every route for the rest of its 8-hour absolute window.
   Only two escapes existed — the per-user tokenVersion bump (which
   kills ALL of a user's sessions, too blunt for "sign out this
   device") and /auth/ping (client-initiated, infrequent). Bearer
   tokens mobile clients hold in the device keystore had no cookie to
   clear, so "sign out" did nothing server-side.

   sessionService.isSessionAlive now closes it: a per-session status
   read cached 30s, eagerly invalidated by every terminate/revoke
   path. Legacy tokens without a sessionId pass through (same
   convention as tv/itv/absoluteExpiry).

   Real authMiddleware + real SessionService — only _model is mocked.
   ============================================================ */

/* sessionId → row. terminateSession's mocked updateOne flips rows in
   place so the cache-invalidation test exercises the real flow. */
let mockSessionRows = {};
let mockSessionFindCalls = [];

jest.mock('../../utils/model', () => ({
  _model: jest.fn((collection) => {
    if (collection === 'users') {
      return { findOne: () => ({ lean: () => Promise.resolve({ tokenVersion: 0 }) }) };
    }
    if (collection === 'sessions') {
      return {
        collection: { createIndex: () => Promise.resolve() },
        findOne: (filter) => {
          mockSessionFindCalls.push(filter.id);
          const chain = {
            select: () => chain,
            lean: () => Promise.resolve(
              filter.id in mockSessionRows ? mockSessionRows[filter.id] : null
            ),
          };
          return chain;
        },
        updateOne: (filter, update) => {
          const row = mockSessionRows[filter.id];
          const wants = update && update.$set && update.$set.status;
          if (row && wants && (!filter.status || row.status === filter.status)) {
            Object.assign(row, update.$set);
            return Promise.resolve({ modifiedCount: 1 });
          }
          return Promise.resolve({ modifiedCount: 0 });
        },
      };
    }
    return { findOne: () => ({ lean: () => Promise.resolve(null) }), updateOne: () => Promise.resolve({}) };
  }),
}));

const { sign } = require('../../utils/jwt');
const { authMiddleware } = require('../../middleware/auth');
const SessionService     = require('../../services/sessionService');

function makeReqRes(token) {
  const req = { cookies: { token }, headers: {} };
  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  return { req, res };
}

async function run(payload) {
  const token = sign(payload);
  const { req, res } = makeReqRes(token);
  const next = jest.fn();
  await authMiddleware(req, res, next);
  return { req, res, next };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSessionRows = {};
  mockSessionFindCalls = [];
});

describe('authMiddleware — session liveness', () => {
  test('an active session passes through', async () => {
    mockSessionRows['sess_live_ok'] = { id: 'sess_live_ok', status: 'active' };
    const { next, res } = await run({ userId: 'usr_1', schoolId: 'sch_a', sessionId: 'sess_live_ok' });
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBeNull();
  });

  test('a revoked session is rejected on the very next request, not at the next /ping', async () => {
    mockSessionRows['sess_live_rev'] = { id: 'sess_live_rev', status: 'revoked' };
    const { next, res } = await run({ userId: 'usr_1', schoolId: 'sch_a', sessionId: 'sess_live_rev' });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body.error.message).toMatch(/revoked/i);
  });

  test('liveness is independent of tv — a current tv does not rescue a dead session', async () => {
    mockSessionRows['sess_live_tv'] = { id: 'sess_live_tv', status: 'revoked' };
    const { next, res } = await run({ userId: 'usr_1', schoolId: 'sch_a', sessionId: 'sess_live_tv', tv: 0 });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
  });

  test('a token without a sessionId passes through without any session read (pre-session-tracking tokens)', async () => {
    const { next, res } = await run({ userId: 'usr_1', schoolId: 'sch_a' });
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBeNull();
    expect(mockSessionFindCalls).toHaveLength(0);
  });

  test('a session row that no longer exists fails closed', async () => {
    const { next, res } = await run({ userId: 'usr_1', schoolId: 'sch_a', sessionId: 'sess_live_gone' });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
  });

  test('an out-of-band revocation stays hidden only inside the 30s cache, then denies once eagerly invalidated', async () => {
    mockSessionRows['sess_live_cache'] = { id: 'sess_live_cache', status: 'active' };

    const first = await run({ userId: 'usr_1', schoolId: 'sch_a', sessionId: 'sess_live_cache' });
    expect(first.next).toHaveBeenCalledTimes(1);                 // caches alive=true

    mockSessionRows['sess_live_cache'].status = 'revoked';       // revoked without going through sessionService
    const second = await run({ userId: 'usr_1', schoolId: 'sch_a', sessionId: 'sess_live_cache' });
    expect(second.next).toHaveBeenCalledTimes(1);                // still cached — bounded by the 30s TTL
    expect(second.res.statusCode).toBeNull();

    SessionService.invalidateSessionLiveness('sess_live_cache'); // what every terminate/revoke path calls
    const third = await run({ userId: 'usr_1', schoolId: 'sch_a', sessionId: 'sess_live_cache' });
    expect(third.next).not.toHaveBeenCalled();
    expect(third.res.statusCode).toBe(401);
  });

  test('an impersonated token with a revoked session keeps the dedicated IMPERSONATION_ENDED path', async () => {
    mockSessionRows['sess_live_imp'] = { id: 'sess_live_imp', status: 'revoked', impersonation: true };
    const { next, res } = await run({
      userId: 'usr_1', schoolId: 'sch_a', sessionId: 'sess_live_imp',
      impersonated: true, impersonationId: 'sess_live_imp',
    });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body.error.code).toBe('IMPERSONATION_ENDED');
  });
});

describe('sessionService — terminateSession drops the cached liveness answer', () => {
  test('the next isSessionAlive re-reads instead of serving the stale cached answer', async () => {
    mockSessionRows['sess_live_term'] = { id: 'sess_live_term', status: 'active' };

    expect(await SessionService.isSessionAlive('sess_live_term')).toBe(true);   // caches alive=true

    const done = await SessionService.terminateSession('sess_live_term', 'usr_1', 'sch_a');
    expect(done).toBe(true);                                                     // mocked updateOne flipped the row

    expect(await SessionService.isSessionAlive('sess_live_term')).toBe(false);  // re-read → revoked
  });
});
