/* ============================================================
   GET /api/teaching-assignments: a teacher's own list includes rows
   keyed by their staff record's id (v5.299.0)

   Found live at Trinity: assignments saved under teachers.id (before
   the login was linked) showed in Subject allocation but never reached
   the teacher's Markbook picker, because this list matched the login id
   only. Scope already accepts both forms (utils/teacher-id-forms.js);
   the real helper runs here against mocked collections.
   All DB calls are mocked; no MongoDB required.
   ============================================================ */
'use strict';

const SCHOOL = 'school_test_listforms';

function matches(doc, filter) {
  if (filter?.$or) return filter.$or.some(f => matches(doc, f));
  return Object.entries(filter || {}).every(([k, v]) => {
    if (k === '$or') return true;
    if (v && typeof v === 'object' && !Array.isArray(v) && '$in' in v) return v.$in.includes(doc[k]);
    if (v && typeof v === 'object' && !Array.isArray(v)) return true;
    return doc[k] === v;
  });
}
function coll(seed = []) {
  const docs = [...seed];
  const many = filter => {
    const out = () => Promise.resolve(docs.filter(d => matches(d, filter)));
    const c = { select: () => c, sort: () => c, lean: out };
    return c;
  };
  const one = filter => {
    const c = { select: () => c, lean: () => Promise.resolve(docs.find(d => matches(d, filter)) || null) };
    return c;
  };
  return { find: jest.fn(many), findOne: jest.fn(one), _docs: docs };
}

let mockJwtUser;
let mockDb = {};

jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = mockJwtUser; next(); },
}));
jest.mock('../../middleware/rbac', () => ({
  hasPermission: jest.fn().mockResolvedValue(true),
  hasExplicitSubGrant: jest.fn().mockResolvedValue(false),
}));
jest.mock('../../middleware/scopeMiddleware', () => ({ invalidateScopeCache: jest.fn() }));
jest.mock('../../utils/tenant-model', () => ({
  tenantContext: req => ({ schoolId: req.jwtUser.schoolId }),
  tenantModel: c => { if (!mockDb[c]) throw new Error(`unexpected collection: ${c}`); return mockDb[c]; },
}));
jest.mock('../../utils/model', () => ({
  _model: c => { if (!mockDb[c]) throw new Error(`unexpected collection: ${c}`); return mockDb[c]; },
}));

const express   = require('express');
const supertest = require('supertest');
const taRouter  = require('../../routes/teaching-assignments');

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/teaching-assignments', taRouter);
  return a;
}

const RAEL_LOGIN = 'usr_rael', RAEL_STAFF = 'tch_rael';
const GRACE_LOGIN = 'usr_grace', GRACE_STAFF = 'tch_grace';

beforeEach(() => {
  mockDb = {
    users: coll([
      { id: RAEL_LOGIN,  schoolId: SCHOOL, email: 'rael@school.test' },
      { id: GRACE_LOGIN, schoolId: SCHOOL, email: 'grace@school.test' },
    ]),
    teachers: coll([
      { id: RAEL_STAFF,  schoolId: SCHOOL, userId: RAEL_LOGIN,  email: 'rael@school.test',  firstName: 'Rael' },
      { id: GRACE_STAFF, schoolId: SCHOOL, userId: GRACE_LOGIN, email: 'grace@school.test', firstName: 'Grace' },
    ]),
    teaching_assignments: coll([
      { id: 'ta_lang', schoolId: SCHOOL, teacherId: RAEL_LOGIN,  classId: 'cls_pg', subjectId: 'sub_lang', teacherName: 'Rael' },
      { id: 'ta_num',  schoolId: SCHOOL, teacherId: RAEL_STAFF,  classId: 'cls_pg', subjectId: 'sub_num',  teacherName: 'Rael' },
      { id: 'ta_dl',   schoolId: SCHOOL, teacherId: RAEL_STAFF,  classId: 'cls_pg', subjectId: 'sub_dl',   teacherName: 'Rael' },
      { id: 'ta_g',    schoolId: SCHOOL, teacherId: GRACE_STAFF, classId: 'cls_pg', subjectId: 'sub_art',  teacherName: 'Grace' },
      { id: 'ta_ruby', schoolId: SCHOOL, teacherId: RAEL_STAFF,  classId: 'cls_ruby', subjectId: 'sub_num', teacherName: 'Rael' },
    ]),
  };
});

describe('GET /api/teaching-assignments, plain teacher', () => {
  beforeEach(() => { mockJwtUser = { userId: RAEL_LOGIN, schoolId: SCHOOL, role: 'teacher', roles: ['teacher'] }; });

  test('includes rows keyed by the teacher\'s own staff-record id (the Markbook picker query)', async () => {
    const res = await supertest(app()).get('/api/teaching-assignments?classId=cls_pg');
    expect(res.status).toBe(200);
    expect(res.body.data.map(r => r.id).sort()).toEqual(['ta_dl', 'ta_lang', 'ta_num']);
  });

  test('never includes another teacher\'s rows, in either id form', async () => {
    const res = await supertest(app()).get('/api/teaching-assignments');
    const ids = res.body.data.map(r => r.id);
    expect(ids).not.toContain('ta_g');
    expect(ids.sort()).toEqual(['ta_dl', 'ta_lang', 'ta_num', 'ta_ruby']);
  });

  test('a staff record linked to a different login does not count as this teacher', async () => {
    mockDb.teachers._docs.push({ id: 'tch_other', schoolId: SCHOOL, userId: 'usr_other', email: 'rael@school.test' });
    mockDb.teaching_assignments._docs.push({ id: 'ta_other', schoolId: SCHOOL, teacherId: 'tch_other', classId: 'cls_pg', subjectId: 'sub_x' });
    const res = await supertest(app()).get('/api/teaching-assignments?classId=cls_pg');
    expect(res.body.data.map(r => r.id)).not.toContain('ta_other');
  });
});

describe('GET /api/teaching-assignments?teacherId=', () => {
  beforeEach(() => { mockJwtUser = { userId: 'usr_admin', schoolId: SCHOOL, role: 'admin', roles: ['admin'] }; });

  test('returns both id forms of that one staff record, whichever id is passed', async () => {
    for (const q of [RAEL_LOGIN, RAEL_STAFF]) {
      const res = await supertest(app()).get(`/api/teaching-assignments?teacherId=${q}`);
      expect(res.status).toBe(200);
      expect(res.body.data.map(r => r.id).sort()).toEqual(['ta_dl', 'ta_lang', 'ta_num', 'ta_ruby']);
    }
  });

  test('does not pull in another teacher\'s rows', async () => {
    const res = await supertest(app()).get(`/api/teaching-assignments?teacherId=${GRACE_LOGIN}`);
    expect(res.body.data.map(r => r.id)).toEqual(['ta_g']);
  });
});
