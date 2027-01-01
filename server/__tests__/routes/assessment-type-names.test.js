/* ============================================================
   An assessment type can be renamed from a chosen term (v5.347.0).

   The stored key links marks, schedules and reports, so a rename must
   never touch it; earlier terms keep the name they had; another school
   is not affected. utils/assessment-names.js + PUT /assessment/types.
   ============================================================ */
'use strict';

const S = 'sch_a', OTHER = 'sch_b';
const mockUser = { schoolId: S, userId: 'u1', role: 'superadmin', roles: ['superadmin'] };
let mockDb;

jest.mock('../../middleware/auth', () => ({ authMiddleware: (req, _r, n) => { req.jwtUser = mockUser; n(); } }));
jest.mock('../../middleware/rbac', () => ({ rbac: () => (_q, _r, n) => n(), hasExplicitSubGrant: jest.fn(async () => true) }));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_q, _r, n) => n() }));
jest.mock('../../middleware/module-gate', () => ({ moduleGate: () => (_q, _r, n) => n(), invalidateModuleConfigCache: jest.fn() }));
jest.mock('../../middleware/scopeMiddleware', () => ({ scopeMiddleware: (_q, _r, n) => n() }));
jest.mock('../../utils/email', () => ({}));
jest.mock('../../utils/tenant-model', () => ({
  tenantModel: (name) => mockDb.model(name),
  tenantContext: (req) => ({ schoolId: req.jwtUser.schoolId }),
}));

const express = require('express');
const request = require('supertest');
const { createFakeDb } = require('../fixtures/fake-tenant-db');
const { assessmentNames } = require('../../utils/assessment-names');
const { reportCoverage } = require('../../utils/report-coverage');

const TYPES = () => [
  { key: 'CA', label: 'Continuous Assessment', weight: 20, instances: 2, color: 'violet' },
  { key: 'HW', label: 'Presentation', weight: 10, instances: 2, color: 'purple' },
  { key: 'MT', label: 'Mid-Term Exam', weight: 30, instances: 1, color: 'amber' },
  { key: 'ET', label: 'End-Term Exam', weight: 40, instances: 1, color: 'red' },
];
const year = (schoolId, id, start, current) => ({ schoolId, id, name: id, startDate: start, endDate: '2099-01-01', isCurrent: current, terms: [1, 2, 3].map(n => ({ id: `${id}-t${n}`, startDate: start, endDate: start })) });

const app = express();
app.use(express.json());
app.use('/a', require('../../routes/assessment'));

const config = () => mockDb.data.assessment_config.find(c => c.schoolId === S);
const save = (customTypes) => request(app).put('/a/types').send({ customTypes });
const rename = (over = {}) => TYPES().map(t => (t.key === 'HW'
  ? { ...t, code: 'PR', rename: { academicYearId: 'y2', termNumber: 2, earlier: { code: 'HW', label: 'Homework / Assignment' } }, ...over } : t));
const nameAt = async (academicYearId, termNumber, school = S) => {
  const names = await assessmentNames({ schoolId: school }, school);
  const t = names.types(mockDb.data.assessment_config.find(c => c.schoolId === school).customTypes, { academicYearId, termNumber }).find(x => x.key === 'HW');
  return [t.code, t.label];
};

beforeEach(() => {
  mockUser.schoolId = S;
  mockDb = createFakeDb({
    assessment_config: [S, OTHER].map(schoolId => ({ schoolId, academicYearId: null, customTypes: TYPES() })),
    academic_years: [year(S, 'y1', '2025-09-01'), year(S, 'y2', '2026-09-01', true), year(S, 'y3', '2027-09-01'), year(OTHER, 'yb', '2026-09-01', true)],
    assessment_schedule: [
      { id: 's1', schoolId: S, termNumber: 1, assessmentType: 'HW', instance: 2, label: 'HW 2', academicYearId: null, dateFrom: '2026-09-01', dateTo: '2026-09-25' },
      { id: 's2', schoolId: S, termNumber: 2, assessmentType: 'HW', instance: 1, label: 'HW', academicYearId: 'y2', dateFrom: '2027-01-10', dateTo: '2027-01-20' },
      { id: 's3', schoolId: S, termNumber: 2, assessmentType: 'HW', instance: 2, label: 'Group talk', academicYearId: 'y2', dateFrom: '2027-02-10', dateTo: '2027-02-20' },
      { id: 's4', schoolId: S, termNumber: 2, assessmentType: 'MT', instance: 1, label: 'MT', academicYearId: 'y2', dateFrom: '2027-02-11', dateTo: '2027-02-12' },
    ],
    assessment_marks: [{ schoolId: S, assessmentType: 'HW', termNumber: 1, rawScore: 70 }],
    report_card_snapshots: [{ id: 'r1', schoolId: S, status: 'published', academicYearId: 'y2', termNumber: 1, publishedAt: '2026-12-18', assessmentWeights: [{ assessmentType: 'HW', label: 'Homework / Assignment', weight: 10 }] }],
    assessment_audit_log: [],
  });
});

test('a rename from Term 2: earlier terms keep the old name, later terms and years get the new one', async () => {
  expect((await save(rename())).status).toBe(200);
  expect(await nameAt('y1', 3)).toEqual(['HW', 'Homework / Assignment']);
  expect(await nameAt('y2', 1)).toEqual(['HW', 'Homework / Assignment']);
  expect(await nameAt(null, 1)).toEqual(['HW', 'Homework / Assignment']);   // no year saved = current year
  expect(await nameAt('y2', 2)).toEqual(['PR', 'Presentation']);
  expect(await nameAt('y3', 1)).toEqual(['PR', 'Presentation']);
});

test('the stored key, marks, weights and published reports are untouched; the other school too', async () => {
  const before = JSON.stringify([mockDb.data.assessment_marks, mockDb.data.report_card_snapshots, mockDb.data.assessment_schedule, mockDb.data.assessment_config[1]]);
  await save(rename());
  expect(JSON.stringify([mockDb.data.assessment_marks, mockDb.data.report_card_snapshots, mockDb.data.assessment_schedule, mockDb.data.assessment_config[1]])).toBe(before);
  expect(config().customTypes.map(t => [t.key, t.weight])).toEqual([['CA', 20], ['HW', 10], ['MT', 30], ['ET', 40]]);
  expect(config().weights.HW).toBe(10);
  expect(await nameAt('yb', 2, OTHER)).toEqual([undefined, 'Presentation']);
  expect(mockDb.data.assessment_audit_log).toHaveLength(1);
});

test('schedule names follow the term; the school\'s own wording and unchanged types stay', async () => {
  await save(rename());
  const rows = (await request(app).get('/a/schedule')).body.data;
  const by = Object.fromEntries(rows.map(r => [r.id, r]));
  expect([by.s1.typeCode, by.s1.label]).toEqual(['HW', 'HW 2']);
  expect([by.s2.typeCode, by.s2.label, by.s2.assessmentType]).toEqual(['PR', 'PR', 'HW']);
  expect([by.s3.typeCode, by.s3.label]).toEqual(['PR', 'Group talk']);
  expect(by.s4.typeCode).toBeUndefined();
});

test('config for a term gives that term\'s names; without a term it is as saved', async () => {
  await save(rename());
  const hw = async (q) => (await request(app).get('/a/config').query(q)).body.data.customTypes.find(t => t.key === 'HW');
  expect(await hw({ namesForTerm: 1, namesForYear: 'y2' })).toMatchObject({ code: 'HW', label: 'Homework / Assignment' });
  expect(await hw({ namesForTerm: 2, namesForYear: 'y2' })).toMatchObject({ code: 'PR', label: 'Presentation' });
  expect((await hw({})).formerNames).toHaveLength(1);
});

test('earlier names come from the latest published report card, then from what is saved', async () => {
  const get = async (q) => (await request(app).get('/a/types/earlier-names').query(q)).body.data;
  const t2 = await get({ academicYearId: 'y2', termNumber: 2 });
  expect(t2.HW).toEqual({ code: 'HW', label: 'Homework / Assignment', published: true });
  expect(t2.CA).toEqual({ code: 'CA', label: 'Continuous Assessment', published: false });
  expect((await get({ academicYearId: 'y2', termNumber: 1 })).HW.published).toBe(false);
  expect((await request(app).get('/a/types/earlier-names').query({ academicYearId: 'yb', termNumber: 2 })).status).toBe(400);
});

test('saving again without a rename (weights, or an older open page) keeps the names', async () => {
  await save(rename());
  expect((await save(TYPES().map(t => (t.key === 'CA' ? { ...t, weight: 15 } : t.key === 'ET' ? { ...t, weight: 45 } : t)))).status).toBe(200);
  expect(await nameAt('y2', 1)).toEqual(['HW', 'Homework / Assignment']);
  expect(await nameAt('y2', 2)).toEqual(['PR', 'Presentation']);
});

test('a second rename later keeps three names in order; one from an earlier term replaces what follows', async () => {
  await save(rename());
  await save(rename({ code: 'PJ', label: 'Project', rename: { academicYearId: 'y3', termNumber: 1, earlier: { code: 'PR', label: 'Presentation' } } }));
  expect([await nameAt('y2', 1), await nameAt('y2', 3), await nameAt('y3', 1)].map(n => n[0])).toEqual(['HW', 'PR', 'PJ']);
  await save(rename({ code: 'XX', label: 'Other', rename: { academicYearId: 'y2', termNumber: 1, earlier: { code: 'HW', label: 'Old' } } }));
  expect([await nameAt('y1', 3), await nameAt('y2', 1), await nameAt('y3', 1)].map(n => n[0])).toEqual(['HW', 'XX', 'XX']);
});

test('every term: one name everywhere, and the code can go back to HW', async () => {
  await save(rename({ rename: { allTerms: true } }));
  expect(await nameAt('y2', 1)).toEqual(['PR', 'Presentation']);
  await save(rename({ code: 'HW', rename: { allTerms: true } }));
  expect(config().customTypes[1].code).toBeUndefined();
  expect(config().customTypes[1].formerNames).toBeUndefined();
});

test('refused: a code another type uses or used, an unfinished rename, another school\'s year', async () => {
  expect((await save(rename({ code: 'CA' }))).status).toBe(400);
  expect((await save(rename({ rename: { academicYearId: 'y2', termNumber: 2 } }))).status).toBe(400);
  expect((await save(rename({ rename: { academicYearId: 'yb', termNumber: 2, earlier: { code: 'HW', label: 'x' } } }))).status).toBe(400);
  expect(config().customTypes[1].code).toBeUndefined();
  await save(rename());
  const add = await request(app).post('/a/types').send({ key: 'PR', label: 'Practical', weight: 0, instances: 1, color: 'sky' });
  expect(add.status).toBe(400);
  expect(add.body.error).toMatch(/already used by PR – Presentation/);
});

test('a client cannot plant former names, and deleting still counts marks by the key', async () => {
  await save(TYPES().map(t => ({ ...t, formerNames: [{ code: 'ZZ', label: 'z', before: { academicYearId: 'y2', termNumber: 2 } }] })));
  expect(config().customTypes.every(t => !t.formerNames)).toBe(true);
  await save(rename());
  const del = await request(app).delete('/a/types/HW');
  expect(del.status).toBe(409);
  expect(del.body.error).toMatch(/Cannot delete "PR"/);
});

test('a report\'s coverage note uses the term\'s code but still matches marks by the key', async () => {
  await save(rename());
  const ctx = { schoolId: S };
  const customTypes = (await assessmentNames(ctx, S)).types(config().customTypes, { academicYearId: 'y2', termNumber: 2 });
  const c = await reportCoverage(ctx, S, { termNumber: 2, academicYearId: 'y2', cycle: 'MT', customTypes });
  expect(c.included).toContain('PR 1');
  expect([...c.include]).toContain('HW|1');
});
