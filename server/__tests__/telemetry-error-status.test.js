/* ============================================================
   The platform Error Log stores the corrected 4xx status.

   `error-handler-status.test.js` proves the handler calls
   telemetry.recordException and answers 400; it runs with telemetry
   disabled, so it cannot prove the sample is stored. This test mounts
   the real telemetry middleware ahead of the real exported handler and
   flushes the buffer into an in-memory MongoDB, then reads the row back.
   ============================================================ */
'use strict';

const PREVIOUS_PLATFORM_TELEMETRY = process.env.PLATFORM_TELEMETRY;
process.env.PLATFORM_TELEMETRY = 'on';

const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');

let mongo;
let telemetry;
let errorHandler;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'telemetry_error_status' });
  // Requiring the app does not boot it (IS_MAIN is false); it only builds
  // the middleware stack and exports the handler under test.
  ({ errorHandler } = require('../index'));
  telemetry = require('../utils/telemetry');
}, 60000);

afterAll(async () => {
  await mongoose.disconnect().catch(() => {});
  if (mongo) await mongo.stop();
  if (PREVIOUS_PLATFORM_TELEMETRY === undefined) delete process.env.PLATFORM_TELEMETRY;
  else process.env.PLATFORM_TELEMETRY = PREVIOUS_PLATFORM_TELEMETRY;
});

test('a 4xx answered by the global handler is stored with status 400', async () => {
  const app = express();
  app.use(telemetry.middleware());
  app.get('/api/boom4xx', (req, res, next) => {
    next(Object.assign(new Error('bad input'), { status: 400 }));
  });
  app.use(errorHandler);

  const res = await supertest(app).get('/api/boom4xx');
  expect(res.status).toBe(400);
  expect(res.body.error.code).toBe('BAD_REQUEST');

  await telemetry.flush();

  const sample = await mongoose.connection
    .collection('platform_error_samples')
    .findOne({ status: 400, code: 'BAD_REQUEST' });

  expect(sample).toBeTruthy();
  expect(sample.route).toContain('boom4xx');
  expect(sample.method).toBe('GET');
  expect(sample.message).toBe('Request could not be processed.');
});
