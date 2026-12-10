/* ============================================================
   GET /api/teaching-assignments?mine=true — the Markbook's own list
   (v5.302.0)

   A teacher sees only the subjects they are assigned. The Markbook used
   to narrow its subject list only when the role was literally 'teacher',
   so a custom teaching role (Co-Teacher, Intern, Coach) got the whole
   class curriculum — and, without ?mine, this list returned every
   teacher's rows to those roles anyway. ?mine=true returns the caller's
   own rows whatever their role, plus `writesAnySubject`: the server's own
   canWriteSubject bypass (management roles, or Edit on "View Whole-School
   Mark List"), so the screen offers every subject only to those the save
   would accept.
   All DB calls are mocked; no MongoDB required.
   ============================================================ */
'use strict';

const SCHOOL = 'school_test_mine';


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

const { hasExplicitSubGrant } = require('../../middleware/rbac');

const COACH_LOGIN = 'usr_coach', COACH_STAFF = 'tch_coach';
const MATHS_LOGIN = 'usr_maths';

beforeEach(() => {
  hasExplicitSubGrant.mockReset();
  hasExplicitSubGrant.mockResolvedValue(false);
  mockDb = {
    users: coll([{ id: COACH_LOGIN, schoolId: SCHOOL, email: 'coach@school.test' }]),
    teachers: coll([
      { id: COACH_STAFF, schoolId: SCHOOL, userId: COACH_LOGIN, email: 'coach@school.test', firstName: 'Coach' },
    ]),
    teaching_assignments: coll([
      { id: 'ta_coach_maths', schoolId: SCHOOL, teacherId: COACH_LOGIN, classId: 'cls_y4', streamId: 'st_diamond', subjectId: 'sub_maths', teacherName: 'Coach' },
      { id: 'ta_coach_pe',    schoolId: SCHOOL, teacherId: COACH_STAFF, classId: 'cls_y4', streamId: 'st_diamond', subjectId: 'sub_pe',    teacherName: 'Coach' },
      { id: 'ta_other_eng',   schoolId: SCHOOL, teacherId: MATHS_LOGIN, classId: 'cls_y4', streamId: 'st_gold',    subjectId: 'sub_eng',   teacherName: 'Other' },
    ]),
  };
});

const ids = res => res.body.data.map(r => r.id).sort();

describe('custom teaching role (not named "teacher")', () => {
  beforeEach(() => { mockJwtUser = { userId: COACH_LOGIN, schoolId: SCHOOL, role: 'coach', roles: ['coach'] }; });

  test('without ?mine the list is not narrowed (unchanged behaviour other screens rely on)', async () => {
    const res = await supertest(app()).get('/api/teaching-assignments?classId=cls_y4');
    expect(ids(res)).toEqual(['ta_coach_maths', 'ta_coach_pe', 'ta_other_eng']);
    expect(res.body.pagination).toBeUndefined();
  });

  test('?mine=true returns only their own rows, in both id forms', async () => {
    const res = await supertest(app()).get('/api/teaching-assignments?classId=cls_y4&mine=true');
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual(['ta_coach_maths', 'ta_coach_pe']);
  });

  test('?mine=true says they may NOT write every subject', async () => {
    const res = await supertest(app()).get('/api/teaching-assignments?classId=cls_y4&mine=true');
    expect(res.body.pagination).toEqual({ writesAnySubject: false });
  });

  test('?mine=true wins over a ?teacherId naming someone else', async () => {
    const res = await supertest(app()).get(`/api/teaching-assignments?mine=true&teacherId=${MATHS_LOGIN}`);
    expect(ids(res)).toEqual(['ta_coach_maths', 'ta_coach_pe']);
  });

  test('Edit on "View Whole-School Mark List" means they may write every subject', async () => {
    hasExplicitSubGrant.mockImplementation(async (_req, mod, sub, action) =>
      mod === 'reports' && sub === 'mark_list_school_wide' && action === 'update');
    const res = await supertest(app()).get('/api/teaching-assignments?classId=cls_y4&mine=true');
    expect(res.body.pagination).toEqual({ writesAnySubject: true });
  });

  test('View only on that row does not', async () => {
    hasExplicitSubGrant.mockImplementation(async (_req, mod, sub, action) =>
      mod === 'reports' && sub === 'mark_list_school_wide' && action === 'read');
    const res = await supertest(app()).get('/api/teaching-assignments?classId=cls_y4&mine=true');
    expect(res.body.pagination).toEqual({ writesAnySubject: false });
  });
});

describe('who may write every subject', () => {
  test.each([
    ['teacher',   ['teacher'],          false],
    ['admin',     ['admin'],            true],
    ['principal', ['principal'],        true],
    ['deputy',    ['deputy'],           true],
    ['hod',       ['hod'],              true],
    ['teacher',   ['teacher', 'hod'],   true],
  ])('role %s (roles %j) → writesAnySubject %s', async (role, roles, expected) => {
    mockJwtUser = { userId: COACH_LOGIN, schoolId: SCHOOL, role, roles };
    const res = await supertest(app()).get('/api/teaching-assignments?mine=true');
    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ writesAnySubject: expected });
    expect(ids(res)).toEqual(['ta_coach_maths', 'ta_coach_pe']);
  });
});
