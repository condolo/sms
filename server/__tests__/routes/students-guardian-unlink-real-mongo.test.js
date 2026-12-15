/* ============================================================
   PUT /api/students/:id — correcting a guardian email unlinks the wrong
   parent (v5.295.0). Real route, real tenantModel, real in-memory MongoDB.

   Reported 2026-11-30 (Trinitas): Gerald saw Wayne's report. Gerald's
   account had been linked to Wayne while Wayne's record wrongly carried
   Gerald's email. The school corrected Wayne's father email to Johnson's,
   who already had an account, so the old "move the login" step was skipped
   and Gerald kept Wayne. If Johnson had had no account, Gerald's whole
   account (his own children too) would have been moved to Johnson's email.
   ============================================================ */
'use strict';

jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => {
    req.jwtUser = { userId: 'usr_admin', schoolId: 'sch_a', role: 'admin', roles: ['admin'] };
    next();
  },
}));
jest.mock('../../middleware/rbac', () => ({ rbac: () => (_req, _res, next) => next(), hasExplicitSubGrant: async () => true }));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_req, _res, next) => next() }));
jest.mock('../../services/audit', () => ({ log: jest.fn() }));
jest.mock('../../utils/email-queue', () => ({ enqueueBatch: jest.fn(async () => {}) }));
jest.mock('../../utils/email', () => ({ sendLoginEmailChanged: jest.fn(async () => true) }));

const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');
const supertest = require('supertest');
const AuditService = require('../../services/audit');
const router = require('../../routes/students');

const app = () => { const a = express(); a.use(express.json()); a.use('/api/students', router); return a; };
const db = () => mongoose.connection;
const S = 'sch_a';

let mongo;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  await mongoose.connect(mongo.getUri(), { dbName: 'guardian_unlink' });
}, 120000);
afterAll(async () => { await mongoose.disconnect(); if (mongo) await mongo.stop(); });

const student = (id, extra) => ({ id, schoolId: S, firstName: id, lastName: 'X', status: 'active', _v: 1, ...extra });
const parent = (id, email, kids, extra = {}) => ({ id, schoolId: S, role: 'parent', name: id, email, studentIds: kids, guardianOf: kids, isActive: true, ...extra });
const user = async (id) => db().collection('users').findOne({ id });
const put = (id, body) => supertest(app()).put(`/api/students/${id}`).send({ _v: 1, ...body });

beforeEach(async () => {
  jest.clearAllMocks();
  await db().collection('students').deleteMany({});
  await db().collection('users').deleteMany({});
}, 120000);

test('the reported case: correcting Wayne\'s father email removes Wayne from Gerald and links Johnson', async () => {
  await db().collection('students').insertMany([
    student('noah',  { fatherEmail: 'gerald@x.test', motherEmail: 'claris@x.test' }),
    student('zayne', { fatherEmail: 'gerald@x.test', motherEmail: 'claris@x.test' }),
    student('wayne', { fatherEmail: 'gerald@x.test', motherEmail: 'beatrice@x.test' }), // wrong on file
  ]);
  await db().collection('users').insertMany([
    parent('gerald',  'gerald@x.test',  ['noah', 'zayne', 'wayne']),
    parent('johnson', 'johnson@x.test', ['nathan']),
  ]);

  const res = await put('wayne', { fatherEmail: 'johnson@x.test' });
  expect(res.status).toBe(200);
  expect(res.body.data.guardianAccountSync).toEqual([
    expect.objectContaining({ field: 'fatherEmail', status: 'unlinked', from: 'gerald@x.test', to: 'johnson@x.test' }),
  ]);
  expect((await user('gerald')).studentIds).toEqual(['noah', 'zayne']);
  expect((await user('gerald')).guardianOf).toEqual(['noah', 'zayne']);
  expect((await user('gerald')).email).toBe('gerald@x.test');
  expect((await user('johnson')).studentIds).toEqual(['nathan', 'wayne']);
  expect(AuditService.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'parent.student_unlinked' }));
});

test('correction to a parent with no account yet: Gerald\'s login is NOT handed over, Wayne is unlinked', async () => {
  await db().collection('students').insertMany([
    student('noah',  { fatherEmail: 'gerald@x.test' }),
    student('wayne', { fatherEmail: 'gerald@x.test' }),
  ]);
  await db().collection('users').insertOne(parent('gerald', 'gerald@x.test', ['noah', 'wayne']));

  const res = await put('wayne', { fatherEmail: 'stranger@x.test' });
  expect(res.body.data.guardianAccountSync[0]).toMatchObject({ status: 'unlinked' });
  expect((await user('gerald')).email).toBe('gerald@x.test');
  expect((await user('gerald')).studentIds).toEqual(['noah']);
});

test('same parent changing address (only child): the login still moves, as before', async () => {
  await db().collection('students').insertOne(student('kim', { fatherEmail: 'old@x.test' }));
  await db().collection('users').insertOne(parent('dad', 'old@x.test', ['kim']));

  const res = await put('kim', { fatherEmail: 'New@x.test' });
  expect(res.body.data.guardianAccountSync).toEqual([{ field: 'fatherEmail', status: 'updated', from: 'old@x.test', to: 'new@x.test' }]);
  expect(await user('dad')).toMatchObject({ email: 'new@x.test', studentIds: ['kim'] });
});

test('a family updated one child at a time ends with one account holding both children', async () => {
  await db().collection('students').insertMany([
    student('a', { motherEmail: 'old@x.test' }),
    student('b', { motherEmail: 'old@x.test' }),
  ]);
  await db().collection('users').insertOne(parent('mum', 'old@x.test', ['a', 'b']));

  await put('a', { motherEmail: 'new@x.test' });   // b still lists old → treated as a correction
  expect((await user('mum')).studentIds).toEqual(['b']);
  await put('b', { motherEmail: 'new@x.test' });   // nothing left on old → same person, move + relink
  const mum = await user('mum');
  expect(mum.email).toBe('new@x.test');
  expect([...mum.studentIds].sort()).toEqual(['a', 'b']);
});

test('clearing a guardian email unlinks that parent from this child only', async () => {
  await db().collection('students').insertMany([
    student('c1', { fatherEmail: 'p@x.test' }),
    student('c2', { fatherEmail: 'p@x.test' }),
  ]);
  await db().collection('users').insertOne(parent('p', 'p@x.test', ['c1', 'c2']));
  await put('c1', { fatherEmail: '' });
  expect((await user('p')).studentIds).toEqual(['c2']);
});

test('one email in two slots of the same child, one slot changed: the link stays', async () => {
  await db().collection('students').insertOne(student('d', { motherEmail: 'fam@x.test', fatherEmail: 'fam@x.test' }));
  await db().collection('users').insertOne(parent('fam', 'fam@x.test', ['d']));
  await put('d', { fatherEmail: 'dad@x.test' });
  expect((await user('fam')).studentIds).toEqual(['d']);
});

test('another school\'s parent with the same email is never touched', async () => {
  await db().collection('students').insertMany([
    student('w', { fatherEmail: 'g@x.test' }),
    student('n', { fatherEmail: 'g@x.test' }),
  ]);
  await db().collection('users').insertMany([
    parent('g', 'g@x.test', ['n', 'w']),
    { ...parent('g_other', 'g@x.test', ['w']), schoolId: 'sch_b' },
  ]);
  await put('w', { fatherEmail: 'j@x.test' });
  expect((await user('g_other')).studentIds).toEqual(['w']);
  expect((await user('g')).studentIds).toEqual(['n']);
});
