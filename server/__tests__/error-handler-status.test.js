/* ============================================================
   A malformed JSON body is the client's 400, never the server's 500.

   Production (2026-12-04, commit 2e83ca9) recorded 500s on
   POST /api/auth/login (2x), /api/auth/reset-password (3x),
   /api/auth/forgot-password (1x) and /api/auth/force-change (1x) —
   every one of them the same exception: "Expected property name or
   '}' in JSON at position 1 (line 1 column 2)". That is
   express.json()'s SyntaxError, which already arrives at the global
   error handler carrying status 400 and type 'entity.parse.failed'.
   The handler rewrote it to a 500 and opened a 5xx incident (and an
   operator alert) out of a bad client request.

   What these tests pin, against the REAL server stack — server/index.js
   is exported without booting it, so the middleware order under test is
   the production order, and the real error-alerts middleware is mounted:

     • malformed JSON on every JSON POST route answers 400 with the app's
       standard { success, error: { code, message } } envelope and the
       stable code INVALID_JSON — never 500, and never the raw parser
       message, which quotes the offending body;
     • the alert path stays silent for those 400s — `notify` is spied
       (the real guard is NOT what is exercised here: the spy replaces
       the whole function, so a silent spy only proves the handler never
       reached that call, which is exactly what is being asserted);
     • a genuine unhandled error still answers 500 and still alerts
       exactly once — no over-broad catch;
     • a valid JSON body still reaches its handler: an unauthorised
       /api/auth/login still answers its own 401, and a route-level 400
       keeps its own message;
     • an oversized body answers 413, an unsupported charset 415, an
       origin outside the allowlist 403 — none of them 500, none alert;
     • a late error (headers already sent) is delegated, not re-answered,
       and never alerts.

   A real in-memory MongoDB is used because the /login controls must
   resolve a school before the route can refuse the request.

   `telemetry.recordException` and `errorAlerts.notify` are spies throughout:
   the error-log write they stand in for is counted, not performed — no
   store is read or written by these tests.
   ============================================================ */
'use strict';

// Telemetry installs 8s/30s/60s/10m timers plus a post-teardown health
// sample; off before the app is required keeps the suite clean.
const PREVIOUS_PLATFORM_TELEMETRY = process.env.PLATFORM_TELEMETRY;
process.env.PLATFORM_TELEMETRY = 'off';

// Real middleware, spied notify: the finish-listener still runs, so "no
// alert for a 400" is measured rather than assumed — the real handler
// simply has to have not called it.
jest.mock('../utils/error-alerts', () => {
  const actual = jest.requireActual('../utils/error-alerts');
  return { ...actual, notify: jest.fn(() => Promise.resolve(false)) };
});

// Same for telemetry: the real init/middleware, a spied recordException, so
// the error-log write can be counted rather than assumed. (Nothing is
// written to the real telemetry store.)
jest.mock('../utils/telemetry', () => {
  const actual = jest.requireActual('../utils/telemetry');
  return { ...actual, recordException: jest.fn() };
});

const mongoose = require('mongoose');
const express  = require('express');
const supertest = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const errorAlerts = require('../utils/error-alerts');
const telemetry = require('../utils/telemetry');
const monitoring = require('../utils/monitoring');

function serverErrorLogged() {
  return console.error.mock.calls.some(args => String(args[0]).includes('[SERVER ERROR]'));
}

const MALFORMED = '{"email":';   // truncated JSON — exactly the production shape
const ENVELOPE = {
  success: false,
  error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON.' },
};

let mongo;
let app;
let errorHandler;

function postJson(path, raw, headers = {}) {
  return supertest(app)
    .post(path)
    .set('Content-Type', 'application/json')
    .set(headers)
    .send(raw);
}

/* A minimal app carrying ONLY the exported handler plus one route that
   fails: it isolates the handler's own classification from everything the
   real stack mounts before it. Drive it with supertest(miniApp(...)).get(...). */
function miniApp(path, handler) {
  const mini = express();
  mini.get(path, handler);
  mini.use(errorHandler);
  return mini;
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  // Connected BEFORE the app is required: sessionService and SecurityService
  // create their TTL indexes at require time, and mongoose buffers commands
  // until a connection exists.
  await mongoose.connect(mongo.getUri(), { dbName: 'json_parse_400' });
  ({ app, errorHandler } = require('../index'));

  /* Pin the two "this is not a server incident" signals that the response
     alone cannot show: no [SERVER ERROR] line and no Sentry capture. */
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(monitoring, 'captureException').mockImplementation(() => {});

  // A school for the /login controls to resolve. No user is seeded, so a
  // valid JSON login answers the generic 401.
  await mongoose.connection.collection('schools').insertOne({
    id: 'sch_json_parse', slug: 'json-parse-test', name: 'JSON Parse Test', isActive: true,
  });
}, 60000);

afterAll(async () => {
  jest.restoreAllMocks();
  await mongoose.disconnect().catch(() => {});
  if (mongo) await mongo.stop();
  if (PREVIOUS_PLATFORM_TELEMETRY === undefined) delete process.env.PLATFORM_TELEMETRY;
  else process.env.PLATFORM_TELEMETRY = PREVIOUS_PLATFORM_TELEMETRY;
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('malformed JSON answers 400 INVALID_JSON, never 500', () => {
  const routes = [
    '/api/auth/login',
    '/api/auth/login-credentials',
    '/api/auth/reset-password',
    '/api/auth/forgot-password',
    '/api/auth/force-change',
    '/api/exams',          // non-auth JSON route
  ];

  test.each(routes)('POST %s with a truncated JSON body', async (path) => {
    const res = await postJson(path, MALFORMED);

    expect(res.status).toBe(400);
    expect(res.body).toEqual(ENVELOPE);
    // No parser internals and no echo of the offending body.
    expect(res.text).not.toContain('position');
    expect(res.text).not.toContain('Expected property');
    expect(res.text).not.toContain(MALFORMED);
    // A rejected request is not a server incident.
    expect(errorAlerts.notify).not.toHaveBeenCalled();
    expect(serverErrorLogged()).toBe(false);
    expect(monitoring.captureException).not.toHaveBeenCalled();
    // …but it still reaches the platform error log, which is why telemetry is
    // mounted ahead of the body parsers in server/index.js.
    expect(telemetry.recordException).toHaveBeenCalledTimes(1);
  });

  test('the same 400 arrives with a school slug and on an authenticated door', async () => {
    const withSlug = await postJson('/api/auth/login', MALFORMED, { 'X-School-Slug': 'json-parse-test' });
    expect(withSlug.status).toBe(400);
    expect(withSlug.body.error.code).toBe('INVALID_JSON');

    const authed = await postJson('/api/auth/sessions/revoke-all', MALFORMED);
    expect(authed.status).toBe(400);
    expect(authed.body.error.code).toBe('INVALID_JSON');
    expect(errorAlerts.notify).not.toHaveBeenCalled();
  });
});

/* ── The handler itself, driven directly ───────────────────────────
   These drive the exported `errorHandler` on a minimal app rather than
   the whole stack: each one names ONE classification decision and nothing
   else, which the real stack cannot isolate (a blocked Origin, a charset
   rejection and a late error all arrive through different middleware). */
describe('the global handler on a minimal app', () => {
  test('an unhandled error carrying no status answers 500 and notifies exactly once', async () => {
    const res = await supertest(miniApp('/boom', (req, res, next) => next(new Error('boom')))).get('/boom');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Internal server error' });
    // Recorded, and the alert path still fires — once. Both are spies here:
    // this asserts the handler called them, not what they would write.
    expect(telemetry.recordException).toHaveBeenCalledTimes(1);
    expect(errorAlerts.notify).toHaveBeenCalledTimes(1);
    expect(serverErrorLogged()).toBe(true);
    expect(monitoring.captureException).toHaveBeenCalledTimes(1);
    expect(errorAlerts.notify).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 500, source: 'unhandled' }),
    );
  });

  test('a status outside 400–599 is answered 500, not echoed back', async () => {
    const twoHundred = await supertest(miniApp('/clamp', (req, res, next) => next({ status: 200 }))).get('/clamp');
    expect(twoHundred.status).toBe(500);
    expect(twoHundred.body).toEqual({ error: 'Internal server error' });
  });

  test('a fractional status is not a status at all — answered 500', async () => {
    // `Number('400.7')` passes any plain range check; res.status() cannot
    // send a fractional code, so it is treated as unusable and defaulted.
    const fractional = await supertest(miniApp('/clamp', (req, res, next) => next({ status: 400.7 }))).get('/clamp');
    expect(fractional.status).toBe(500);
    expect(fractional.body).toEqual({ error: 'Internal server error' });
    expect(errorAlerts.notify).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 500, source: 'unhandled' }),
    );
  });

  test('headers already sent: the response the client has is never rewritten', async () => {
    /* A handler that responded and THEN failed: Express's default is to
       hand the error on once the response is gone. Answering it here
       would either throw or corrupt the 200 the client is already
       receiving. */
    const res = await supertest(miniApp('/late', (req, res, next) => {
      res.status(200).json({ ok: true });
      next(new Error('late'));
    })).get('/late');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    // No new incident for a response that already left the building.
    expect(errorAlerts.notify).not.toHaveBeenCalled();
    expect(telemetry.recordException).not.toHaveBeenCalled();
  });
});

describe('a blocked origin is refused, not a server fault', () => {
  test('a CORS-blocked Origin answers 403 CORS_BLOCKED and alerts nothing', async () => {
    /* The CORS origin callback used to pass a plain Error out, which
       reached this handler with no status and was defaulted to 500 — a
       correctly-refused request manufactured a server incident. It now
       carries the status, code and expose flag that make it a 403. */
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const res = await supertest(app)
        .get('/api/health')
        .set('Origin', 'https://blocked.example.test');

      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        success: false,
        error: { code: 'CORS_BLOCKED', message: 'Origin is not allowed.' },
      });
      // The handler records the exception on the request, but CORS is raised
      // before the telemetry middleware, so no store sample is written here.
      // Never a server error and never alerted.
      expect(telemetry.recordException).toHaveBeenCalledTimes(1);
      expect(errorAlerts.notify).not.toHaveBeenCalled();
      expect(serverErrorLogged()).toBe(false);
      expect(monitoring.captureException).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
});

describe('valid requests are untouched', () => {
  test('a valid but unauthorized /api/auth/login still answers its own 401', async () => {
    const res = await postJson(
      '/api/auth/login',
      JSON.stringify({ email: 'nobody@example.com', password: 'not-the-password' }),
      { 'X-School-Slug': 'json-parse-test' },
    );

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Invalid email or password');
    expect(errorAlerts.notify).not.toHaveBeenCalled();
  });

  test('a route-level 400 keeps its own message and shape', async () => {
    const res = await postJson(
      '/api/auth/login',
      JSON.stringify({ password: 'no-email' }),
      { 'X-School-Slug': 'json-parse-test' },
    );

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Email or admission number and password required');
    expect(res.body.error.code).toBeUndefined();
    expect(errorAlerts.notify).not.toHaveBeenCalled();
  });

  test('an authenticated door with no token still answers 401, not 400', async () => {
    const res = await postJson('/api/auth/sessions/revoke-all', '{}');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
    expect(errorAlerts.notify).not.toHaveBeenCalled();
  });

  test('reset-password with a valid but incomplete body keeps the route’s own 400, not the parser envelope', async () => {
    const res = await postJson(
      '/api/auth/reset-password',
      '{}',
      { 'X-School-Slug': 'json-parse-test' },
    );

    // The parser ran fine, so this is the route's own validation answer: the
    // global handler never sees it. Proves the 400 path is not over-broad.
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toBe('ticket and newPassword required');
    expect(res.body.error.code).not.toBe('INVALID_JSON');
    expect(errorAlerts.notify).not.toHaveBeenCalled();
  });
});

describe('other body-parser failures keep their own status', () => {
  test('an oversized JSON body answers 413, not 500, and does not alert', async () => {
    const huge = JSON.stringify({ pad: 'x'.repeat(11 * 1024 * 1024) });   // over the 10mb limit
    const res = await postJson('/api/auth/login', huge, { 'X-School-Slug': 'json-parse-test' });

    expect(res.status).toBe(413);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large.' },
    });
    expect(errorAlerts.notify).not.toHaveBeenCalled();
  }, 60000);

  test('an unsupported charset answers 415 UNSUPPORTED_MEDIA_TYPE and does not alert', async () => {
    // body-parser only accepts a utf-* charset for JSON (RFC 7159 §8.1) and
    // rejects anything else with a 415 of its own — which the handler must
    // keep, just as it keeps the parser's 400 and 413, instead of
    // rewriting every one of them to a generic 400 or a false 500.
    const res = await supertest(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json; charset=iso-8859-1')
      .set('X-School-Slug', 'json-parse-test')
      .send('{"email":"nobody@example.com","password":"x"}');

    expect(res.status).toBe(415);
    expect(res.body).toEqual({
      success: false,
      error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Request body uses an unsupported encoding.' },
    });
    expect(errorAlerts.notify).not.toHaveBeenCalled();
  }, 60000);
});