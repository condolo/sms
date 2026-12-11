/* ============================================================
   Tests — report sharing (Phase 1): server/routes/shares.js,
   services/shareService.js and the consent-withdrawal hook in
   routes/students.js PUT /:id.

   What is proven here:
     • ownership — a parent may share their OWN child's records,
       a student may share THEMSELVES, teaching staff may NOT
       share an individual student, and another tenant's records
       are invisible (uniform 404);
     • privacy — the token exists once, in the create response;
       the DB holds only its sha256; the public page carries no
       entity ids, no student/user ids and no token;
     • the link is a link — expiry and revocation both return
       the SAME uniform 404 as an unknown token;
     • the captured card is validated by magic bytes and size,
       never by the client's word;
     • consent withdrawal (name or photo flipped to false)
       instantly revokes every active share for that child.

   Mongo is an in-memory fake behind the REAL tenantModel wrapper
   (only ../utils/model is mocked), so schoolId scoping is the
   production code path, not a test convenience.
   ============================================================ */
'use strict';

const crypto = require('crypto');
const { createFakeDb } = require('./fixtures/fake-tenant-db');

let mockDb;
let mockUser;

/* The fixture has no upsert; give it one (wrapped getOrBuild needs it). */
function mockModel(name) {
  const m = mockDb.model(name);
  return {
    ...m,
    findOneAndUpdate: (filter, update, options = {}) => ({
      lean: async () => {
        const hit = await m.findOneAndUpdate(filter, update).lean();
        if (hit || !options.upsert) return hit;
        await m.create({ _id: `new_${mockDb.data[name].length + 1}`, ...filter });
        return m.findOneAndUpdate(filter, update).lean();
      },
    }),
  };
}

jest.mock('../utils/model', () => ({ _model: (name) => mockModel(name) }));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => { req.jwtUser = mockUser; next(); },
}));
jest.mock('../middleware/rbac', () => ({
  rbac: () => (_r, _s, n) => n(),
  hasPermission: async () => true,
  hasExplicitSubGrant: async () => true,
}));
jest.mock('../middleware/plan', () => ({ planGate: () => (_r, _s, n) => n() }));
jest.mock('../middleware/module-gate', () => ({ moduleGate: () => (_r, _s, n) => n() }));
jest.mock('../services/audit', () => ({ log: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../utils/medical-access', () => ({
  canMedical: async () => true,
  needMedical: () => (req, res, next) => next(),
  studentFor: (doc) => doc,
}));
jest.mock('../utils/notify-dispatch', () => ({
  dispatchNotification: jest.fn().mockResolvedValue({ sent: 1 }),
}));

const express   = require('express');
const supertest = require('supertest');
const sharesRouter = require('../routes/shares');
const studentsRouter = require('../routes/students');
const AuditService  = require('../services/audit');

const SCHOOL  = 'sch_1';
const SCHOOL2 = 'sch_2';

/* A structurally valid PNG header + payload (the service sniffs magic
   numbers, so the body content is irrelevant to the mime decision). */
const pngBytes = (extra = 200) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(extra)]);
const jpgBytes = (extra = 200) => Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(extra)]);

const app = express();
app.use(express.json({ limit: '10mb' }));   // matches server/index.js
app.use('/api/shares', sharesRouter);
app.use('/api/students', studentsRouter);
app.use('/s', sharesRouter.publicRouter);

const seed = () => ({
  academic_years: [
    { id: 'y26', schoolId: SCHOOL, name: '2026', startDate: '2026-01-05', endDate: '2026-11-27', terms: [
      { id: 't3', name: 'Term 3', startDate: '2026-09-01', endDate: '2026-11-27' },
    ], isCurrent: true },
  ],
  schools: [
    { id: SCHOOL,  name: 'Trinitas School', shortName: 'Trinitas', primaryColor: '#0f766e', accentColor: '#f59e0b' },
    { id: SCHOOL2, name: 'Other School',    shortName: 'Other' },
  ],
  students: [
    { id: 'stu_1', schoolId: SCHOOL,  _id: 'o1', firstName: 'Ada',   lastName: 'Achieng', classId: 'cls_1', className: 'Grade 4 Blue' },
    { id: 'stu_2', schoolId: SCHOOL,  _id: 'o2', firstName: 'Brian', lastName: 'Otieno' },
    { id: 'stu_9', schoolId: SCHOOL2, _id: 'o9', firstName: 'Cate',  lastName: 'Ali' },
  ],
  users: [
    { id: 'par_1',  schoolId: SCHOOL,  role: 'parent',  studentIds: ['stu_1'], guardianOf: [], name: 'Mrs Achieng' },
    { id: 'par_2',  schoolId: SCHOOL,  role: 'parent',  studentIds: ['stu_2'], guardianOf: [], name: 'Mr Otieno' },
    { id: 'stu_u1', schoolId: SCHOOL,  role: 'student', studentId: 'stu_1',   name: 'Ada Achieng' },
    { id: 'tch_1',  schoolId: SCHOOL,  role: 'teacher', name: 'Mr Teacher' },
    { id: 'adm_1',  schoolId: SCHOOL,  role: 'admin',   name: 'Admin' },
    { id: 'par_9',  schoolId: SCHOOL2, role: 'parent',  studentIds: ['stu_9'], guardianOf: [], name: 'Mrs Ali' },
  ],
  report_card_snapshots: [
    { id: 'snap_own', schoolId: SCHOOL, studentId: 'stu_1', studentName: 'Ada Achieng', className: 'Grade 4 Blue',
      classId: 'cls_1', academicYear: '2026', academicYearId: 'y26', termName: 'Term 3', termNumber: 3, termId: 't3',
      status: 'published', publishedAt: '2026-11-20T09:00:00.000Z', averageScore: 78.5,
      subjects: { math: { finalScore: 82 }, eng: { finalScore: 75 }, sci: { finalScore: 79 } } },
    { id: 'snap_other', schoolId: SCHOOL, studentId: 'stu_2', studentName: 'Brian Otieno', className: 'Grade 4 Red',
      academicYear: '2026', academicYearId: 'y26', termName: 'Term 3', termNumber: 3, termId: 't3',
      status: 'published', publishedAt: '2026-11-20T09:00:00.000Z', averageScore: 61,
      subjects: { math: { finalScore: 61 } } },
    { id: 'snap_draft', schoolId: SCHOOL, studentId: 'stu_1', studentName: 'Ada Achieng',
      academicYear: '2026', academicYearId: 'y26', termName: 'Term 3', termId: 't3', status: 'draft' },
    { id: 'snap_foreign', schoolId: SCHOOL2, studentId: 'stu_9', studentName: 'Cate Ali',
      academicYear: '2026', academicYearId: 'y26', status: 'published', publishedAt: '2026-11-20T09:00:00.000Z' },
  ],
  behaviour_incidents: [
    { id: 'inc_merit', schoolId: SCHOOL, studentId: 'stu_1', studentName: 'Ada Achieng', type: 'merit',
      title: 'Helped a classmate', itemLabel: 'Helped a classmate', category: 'Kindness', points: 5, date: '2026-10-02' },
    { id: 'inc_demerit', schoolId: SCHOOL, studentId: 'stu_1', studentName: 'Ada Achieng', type: 'demerit',
      title: 'Late to class', itemLabel: 'Late to class', category: 'Punctuality', points: -2, date: '2026-10-05' },
  ],
  wrapped_snapshots: [
    { id: 'wrap_1', schoolId: SCHOOL, audience: 'student', subjectId: 'stu_1', periodType: 'term',
      academicYearId: 'y26', termId: 't3', periodLabel: '2026 · Term 3', status: 'ready',
      generatedAt: '2026-11-21T08:00:00.000Z',
      cards: [
        { key: 'attendance', type: 'attendance', tone: 'celebrate', title: 'You showed up', value: '96%',
          subtitle: 'Present for 22 of 23 recorded days', visual: 'attendance', studentId: 'stu_1',
          childFirstName: 'Ada', childSurnameInitial: 'A.', shareable: true },
        { key: 'cover', type: 'cover', tone: 'celebrate', title: 'Term Wrapped', value: '2026 · Term 3',
          subtitle: 'Ada A.\u2019s term in review', visual: 'cover', shareable: false },
      ] },
    { id: 'wrap_p1', schoolId: SCHOOL, audience: 'parent', subjectId: 'par_1', periodType: 'term',
      academicYearId: 'y26', termId: 't3', periodLabel: '2026 - Term 3', status: 'ready',
      generatedAt: '2026-11-21T08:00:00.000Z',
      cards: [
        { key: 'cover_stu_1', type: 'cover', tone: 'celebrate', title: 'Term Wrapped', value: '2026 - Term 3',
          subtitle: 'Ada A. term in review', visual: 'cover', shareable: false, studentId: 'stu_1',
          childFirstName: 'Ada', childSurnameInitial: 'A.' },
        { key: 'attendance_stu_1', type: 'attendance', tone: 'celebrate', title: 'You showed up', value: '96%',
          subtitle: 'Present for 22 of 23 recorded days', visual: 'attendance', shareable: true, studentId: 'stu_1',
          childFirstName: 'Ada', childSurnameInitial: 'A.' },
        { key: 'attendance_stu_11', type: 'attendance', tone: 'celebrate', title: 'You showed up', value: '88%',
          subtitle: 'Present for 20 of 23 recorded days', visual: 'attendance', shareable: true, studentId: 'stu_11',
          childFirstName: 'Ben', childSurnameInitial: 'B.' },
      ],
      children: [
        { studentId: 'stu_1', childFirstName: 'Ada', childSurnameInitial: 'A.', cards: [
          { key: 'attendance', type: 'attendance', title: 'You showed up', value: '96%', subtitle: 'Present for 22 of 23 recorded days', shareable: true },
          { key: 'cover', type: 'cover', title: 'Term Wrapped', value: '2026 - Term 3', subtitle: 'Ada A. term in review', shareable: false },
        ] },
        { studentId: 'stu_11', childFirstName: 'Ben', childSurnameInitial: 'B.', cards: [
          { key: 'attendance', type: 'attendance', title: 'You showed up', value: '88%', subtitle: 'Present for 20 of 23 recorded days', shareable: true },
        ] },
      ] },
  ],
  content_shares: [], share_cards: [], mark_audit_log: [], attendance: [], subjects: [],
  messages: [], invoices: [], payments: [],
});

beforeEach(() => {
  jest.clearAllMocks();
  mockDb = createFakeDb(seed());
});

/* ── helpers ───────────────────────────────────────────────── */
const as_ = (user) => { mockUser = user; };
const PARENT_1   = { schoolId: SCHOOL,  userId: 'par_1',  role: 'parent',  studentIds: ['stu_1'], guardianOf: [] };
const PARENT_2   = { schoolId: SCHOOL,  userId: 'par_2',  role: 'parent',  studentIds: ['stu_2'], guardianOf: [] };
const STUDENT_1  = { schoolId: SCHOOL,  userId: 'stu_u1', role: 'student', studentId: 'stu_1' };
const TEACHER_1  = { schoolId: SCHOOL,  userId: 'tch_1',  role: 'teacher' };
const ADMIN_1    = { schoolId: SCHOOL,  userId: 'adm_1',  role: 'admin' };
const PARENT_9   = { schoolId: SCHOOL2, userId: 'par_9',  role: 'parent',  studentIds: ['stu_9'], guardianOf: [] };

const mint = (body, user = PARENT_1) => { as_(user); return supertest(app).post('/api/shares').send(body); };
const shares = () => mockDb.data.content_shares;
const findShare = (id) => shares().find(s => s.id === id);

/* ============================================================
   Ownership
   ============================================================ */
describe('who may mint a share link', () => {
  test('a parent may share their own child\u2019s published report card', async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_own' });
    expect(res.status).toBe(201);
    expect(res.body.data.id).toMatch(/^share_/);
    expect(res.body.data.token).toBeTruthy();
    expect(res.body.data.url).toContain('/s/');
    expect(res.body.data.entityType).toBe('report');
    // default audience + 7-day expiry (QA-locked defaults)
    expect(res.body.data.expiresIn === undefined || res.body.data.expiresIn === '7d').toBe(true);
    expect(new Date(res.body.data.expiresAt).getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600 * 1000);
  });

  test('a parent may NOT share another child\u2019s report card', async () => {
    // par_1 is linked to stu_1 only; snap_other belongs to stu_2.
    const res = await mint({ entityType: 'report', entityId: 'snap_other' }, PARENT_1);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('SHARE_ERROR');
    expect(shares()).toHaveLength(0);
    // the denial is audited, exactly like a denied report download
    const denials = mockDb.data.mark_audit_log.filter(a => a.action === 'SHARE_ACCESS_DENIED');
    expect(denials).toHaveLength(1);
    expect(denials[0]).toMatchObject({ schoolId: SCHOOL, requestedBy: 'par_1', targetStudentId: 'stu_2' });
  });

  test('a student may share their OWN report card', async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_own' }, STUDENT_1);
    expect(res.status).toBe(201);
  });

  test('a student may NOT share a sibling\u2019s report card', async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_other' }, STUDENT_1);
    expect(res.status).toBe(403);
    expect(shares()).toHaveLength(0);
  });

  test('a teacher may NOT share an individual student (class aggregates are a later phase)', async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_own' }, TEACHER_1);
    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/teaching staff/i);
    expect(shares()).toHaveLength(0);
  });

  test('another tenant\u2019s report card is invisible — uniform 404, nothing created', async () => {
    // par_9 belongs to sch_2; snap_own belongs to sch_1. tenantModel's
    // forced schoolId scoping makes the lookup miss entirely.
    const res = await mint({ entityType: 'report', entityId: 'snap_own' }, PARENT_9);
    expect(res.status).toBe(404);
    expect(shares()).toHaveLength(0);
    // a parent in their OWN school CAN still share their own child —
    // the denial above is scoping, not a broken route
    const own = await mint({ entityType: 'report', entityId: 'snap_foreign' }, PARENT_9);
    expect(own.status).toBe(201);
    expect(shares()).toHaveLength(1);
  });

  test('an admin may share any student inside their own school', async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_other' }, ADMIN_1);
    expect(res.status).toBe(201);
  });

  test('only a PUBLISHED report card can be shared', async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_draft' });
    expect(res.status).toBe(409);
    expect(shares()).toHaveLength(0);
  });

  test('a demerit can never be shared, even by its owner', async () => {
    const res = await mint({ entityType: 'achievement', entityId: 'inc_demerit' });
    expect(res.status).toBe(404);
    expect(shares()).toHaveLength(0);
  });

  test('a merit achievement can be shared by its owner', async () => {
    const res = await mint({ entityType: 'achievement', entityId: 'inc_merit' });
    expect(res.status).toBe(201);
    expect(res.body.data.entityType).toBe('achievement');
  });
});

/* ============================================================
   The link itself: expiry, revocation, uniform 404
   ============================================================ */
describe('a shared link lives exactly as long as it is allowed to', () => {
  let token;
  beforeEach(async () => {
    as_(PARENT_1);
    const res = await supertest(app).post('/api/shares').send({ entityType: 'report', entityId: 'snap_own' });
    token = res.body.data.token;
  });

  test('the public page renders the minimised snapshot, with no ids and no token', async () => {
    const res = await supertest(app).get('/s/' + token);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toMatch(/no-store/);
    expect(res.headers['x-robots-tag']).toMatch(/noindex/);
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.text).toContain('noindex');
    expect(res.text).toContain('Term report card');              // title
    expect(res.text).toContain('Ada');                            // first name + surname initial
    expect(res.text).toContain('A.');                             // surname initial only
    expect(res.text).not.toContain('Achieng');                    // never the full surname
    expect(res.text).toContain('Trinitas');                       // school branding
    // privacy: no identifiers of any kind reach the page
    expect(res.text).not.toContain('snap_own');
    expect(res.text).not.toContain('stu_1');
    expect(res.text).not.toContain('par_1');
    expect(res.text).not.toContain('sch_1');
    expect(res.text).not.toContain(token);
    expect(res.text).not.toContain('tokenHash');
  });

  test('an expired link returns the same uniform 404 as an unknown one', async () => {
    const share = shares()[0];
    share.expiresAt = new Date(Date.now() - 60 * 1000).toISOString();
    const expired = await supertest(app).get('/s/' + token);
    const unknown = await supertest(app).get('/s/this-token-does-not-exist-at-all');
    expect(expired.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(expired.text).toBe(unknown.text);                      // no validity oracle
    expect(expired.text).toContain('isn&rsquo;t available');
  });

  test('a revoked link returns the same uniform 404', async () => {
    const revoke = await supertest(app).delete('/api/shares/' + shares()[0].id);
    expect(revoke.status).toBe(200);
    expect(revoke.body.data.alreadyRevoked).toBe(false);
    expect(findShare(shares()[0].id).revokedAt).toBeTruthy();

    const afterRevoke = await supertest(app).get('/s/' + token);
    expect(afterRevoke.status).toBe(404);
    expect(afterRevoke.text).toBe((await supertest(app).get('/s/unknown-token-here-xxxx')).text);
  });

  test('revoking twice is idempotent and reported, not an error', async () => {
    const id = shares()[0].id;
    expect((await supertest(app).delete('/api/shares/' + id)).status).toBe(200);
    const second = await supertest(app).delete('/api/shares/' + id);
    expect(second.status).toBe(200);
    expect(second.body.data.alreadyRevoked).toBe(true);
  });

  test('a malformed token never reaches the database', async () => {
    const res = await supertest(app).get('/s/short');
    expect(res.status).toBe(404);
    const weird = await supertest(app).get('/s/' + encodeURIComponent('a'.repeat(80) + '!!'));
    expect(weird.status).toBe(404);
  });

  test('the card image dies with its link', async () => {
    await supertest(app).post('/api/shares/' + shares()[0].id + '/card')
      .send({ pngBase64: pngBytes().toString('base64'), width: 420, height: 630 });
    expect((await supertest(app).get('/s/' + token + '/card.png')).status).toBe(200);
    await supertest(app).delete('/api/shares/' + shares()[0].id);
    const afterRevoke = await supertest(app).get('/s/' + token + '/card.png');
    expect(afterRevoke.status).toBe(404);
    expect(afterRevoke.text).not.toContain('image/png');
  });
});

/* ============================================================
   Privacy: the token exists once, hashed
   ============================================================ */
describe('the token is a bearer credential, stored only as a hash', () => {
  test('the DB row holds the sha256 and nothing that can replay the link', async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_own' });
    const token = res.body.data.token;
    const doc = findShare(res.body.data.id);

    expect(doc.tokenHash).toBe(crypto.createHash('sha256').update(token).digest('hex'));
    expect(doc.token).toBeUndefined();
    expect(doc.tokenHash).not.toBe(token);
    // nothing anywhere on the row can reconstruct the plaintext
    expect(JSON.stringify(doc)).not.toContain(token);
  });

  test('?mine=1 lists my links with views and expiry, never a token', async () => {
    const a = await mint({ entityType: 'report', entityId: 'snap_own' });
    await mint({ entityType: 'achievement', entityId: 'inc_merit' });

    as_(PARENT_1);
    const res = await supertest(app).get('/api/shares').query({ mine: '1' });
    expect(res.status).toBe(200);
    const rows = res.body.data;
    expect(rows).toHaveLength(2);

    const report = rows.find(r => r.entityType === 'report');
    expect(report).toMatchObject({ id: a.body.data.id, entityType: 'report', entityId: 'snap_own' });
    expect(report.expiresAt).toBeTruthy();
    expect(report.revokedAt).toBeNull();
    expect(report.viewCount).toBe(0);
    expect(report).not.toHaveProperty('token');
    expect(JSON.stringify(rows)).not.toContain(a.body.data.token);
    expect(rows[0].status).toBe('active');
  });

  test('?mine=1 without the flag is a 400, not a dump of every share', async () => {
    as_(PARENT_1);
    await mint({ entityType: 'report', entityId: 'snap_own' });
    const res = await supertest(app).get('/api/shares');
    expect(res.status).toBe(400);
  });

  test('another parent\u2019s links never appear in my list', async () => {
    await mint({ entityType: 'report', entityId: 'snap_own' }, PARENT_1);
    await mint({ entityType: 'report', entityId: 'snap_other' }, PARENT_2);
    as_(PARENT_1);
    const res = await supertest(app).get('/api/shares').query({ mine: '1' });
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].entityId).toBe('snap_own');
  });
});

/* ============================================================
   Consent: name/photo switches (D1)
   ============================================================ */
describe('consent decides what the snapshot may carry', () => {
  test('name is included by default, minimised to first name + surname initial (D1)', async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_own' });
    expect(res.body.data.consentSnapshot).toEqual({ name: true, photo: false });
    const page = await supertest(app).get('/s/' + res.body.data.token);
    expect(page.text).toContain('Ada');
    expect(page.text).not.toContain('Achieng');
  });

  test('photo is never a default, and needs live student consent', async () => {
    // asked for, but the student has no consent flag → silently not honoured
    const asked = await mint({ entityType: 'report', entityId: 'snap_own', include: { photo: true } });
    expect(asked.body.data.consentSnapshot).toEqual({ name: true, photo: false });

    mockDb.data.students[0].sharingConsent = { name: true, photo: true };
    const granted = await mint({ entityType: 'report', entityId: 'snap_own', include: { name: true, photo: true } });
    expect(granted.body.data.consentSnapshot).toEqual({ name: true, photo: true });
  });

  test('include:{name:false} strips even the minimised name', async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_own', include: { name: false } });
    expect(res.body.data.consentSnapshot).toEqual({ name: false, photo: false });
    const page = await supertest(app).get('/s/' + res.body.data.token);
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('Ada');
  });
});

/* ============================================================
   The captured card
   ============================================================ */
describe('a captured card is validated by its bytes, not the client\u2019s word', () => {
  let shareId, token;
  beforeEach(async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_own' });
    shareId = res.body.data.id;
    token = res.body.data.token;
  });

  test('a PNG under the cap is stored and served back', async () => {
    const bytes = pngBytes();
    const res = await supertest(app).post('/api/shares/' + shareId + '/card')
      .send({ pngBase64: bytes.toString('base64'), width: 420, height: 630 });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ sizeBytes: bytes.length, mime: 'image/png' });
    expect(findShare(shareId).cardId).toBe(res.body.data.cardId);

    const stored = mockDb.data.share_cards[0];
    expect(stored.mime).toBe('image/png');
    expect(stored.sizeBytes).toBe(bytes.length);
    expect(Buffer.from(stored.bytes).length).toBe(bytes.length);

    const img = await supertest(app).get('/s/' + token + '/card.png');
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toContain('image/png');
    expect(img.headers['cache-control']).toMatch(/private/);
    expect(img.headers['x-robots-tag']).toMatch(/noindex/);
    expect(Buffer.isBuffer(img.body)).toBe(true);
    expect(img.body.length).toBe(bytes.length);
    expect(img.body.equals(bytes)).toBe(true);

    /* The public HTML must reference the card relatively — never echo the
       token (or any identifier) back into the page. */
    const page = await supertest(app).get('/s/' + token);
    expect(page.status).toBe(200);
    expect(page.text).toContain('src="card.png"');
    expect(page.text).not.toContain(token);
  });

  test('re-uploading replaces the card and deletes the old row', async () => {
    const first = await supertest(app).post('/api/shares/' + shareId + '/card')
      .send({ pngBase64: pngBytes().toString('base64') });
    expect(first.status).toBe(201);
    const second = await supertest(app).post('/api/shares/' + shareId + '/card')
      .send({ pngBase64: pngBytes().toString('base64') });
    expect(second.status).toBe(201);
    expect(findShare(shareId).cardId).toBe(second.body.data.cardId);
    expect(mockDb.data.share_cards).toHaveLength(1);
    expect(mockDb.data.share_cards[0].id).toBe(second.body.data.cardId);
  });

  test('the HTML view increments viewCount once; the card image does not', async () => {
    await supertest(app).post('/api/shares/' + shareId + '/card')
      .send({ pngBase64: pngBytes().toString('base64') });
    const before = findShare(shareId).viewCount || 0;
    await supertest(app).get('/s/' + token);
    await supertest(app).get('/s/' + token + '/card.png');
    expect(findShare(shareId).viewCount).toBe(before + 1);
  });

  test('a data-URL body is accepted too', async () => {
    const res = await supertest(app).post('/api/shares/' + shareId + '/card')
      .send({ pngBase64: 'data:image/png;base64,' + pngBytes().toString('base64') });
    expect(res.status).toBe(201);
    expect(res.body.data.mime).toBe('image/png');
  });

  test('a JPEG is accepted (magic-checked)', async () => {
    const res = await supertest(app).post('/api/shares/' + shareId + '/card')
      .send({ pngBase64: jpgBytes().toString('base64') });
    expect(res.status).toBe(201);
    expect(res.body.data.mime).toBe('image/jpeg');
  });

  test('a card over 400 KB is rejected', async () => {
    const tooBig = pngBytes(400 * 1024);
    const res = await supertest(app).post('/api/shares/' + shareId + '/card')
      .send({ pngBase64: tooBig.toString('base64') });
    expect(res.status).toBe(413);
    expect(res.body.error.message).toMatch(/400 KB/);
    expect(mockDb.data.share_cards).toHaveLength(0);
    expect(findShare(shareId).cardId).toBeNull();
  });

  test('a non-image is rejected even when it claims to be a PNG', async () => {
    const res = await supertest(app).post('/api/shares/' + shareId + '/card')
      .send({ pngBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64') });
    expect(res.status).toBe(415);
    expect(mockDb.data.share_cards).toHaveLength(0);
  });

  test('someone else\u2019s share cannot take a card', async () => {
    as_(PARENT_2);
    const res = await supertest(app).post('/api/shares/' + shareId + '/card')
      .send({ pngBase64: pngBytes().toString('base64') });
    expect(res.status).toBe(403);
    expect(mockDb.data.share_cards).toHaveLength(0);
  });
});

/* ============================================================
   Consent withdrawal — students.js PUT /:id hook
   ============================================================ */
describe('withdrawing sharing consent kills the links at once', () => {
  test('name:false revokes every active share for that child, publicly and immediately', async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_own' });
    const token = res.body.data.token;
    const shareId = res.body.data.id;
    expect((await supertest(app).get('/s/' + token)).status).toBe(200);

    // an admin edits the student and withdraws name sharing
    as_(ADMIN_1);
    const put = await supertest(app).put('/api/students/stu_1').send({ sharingConsent: { name: false } });
    expect(put.status).toBe(200);

    // the link stops resolving — same uniform 404 as an unknown token
    const after = await supertest(app).get('/s/' + token);
    expect(after.status).toBe(404);
    expect(after.text).toBe((await supertest(app).get('/s/nope-nope-nope-xxxxxxxx')).text);

    const doc = findShare(shareId);
    expect(doc.revokedAt).toBeTruthy();
    expect(doc.revokeReason).toContain('sharing_consent_withdrawn');
    expect(doc.revokeReason).toContain('name');

    // audit: the withdrawal and every revoked link are on record, naming the actor
    const revoked = AuditService.log.mock.calls.filter(c => c[0].action === 'share.revoked');
    expect(revoked.length).toBeGreaterThanOrEqual(2);   // one per link + the withdrawal itself
    const withdrawal = revoked.find(c => c[0].details && c[0].details.withdrawn);
    expect(withdrawal[0].actor).toMatchObject({ userId: 'adm_1', role: 'admin' });
    expect(withdrawal[0].details.withdrawn).toEqual(['name']);
    expect(withdrawal[0].details.trigger).toBe('consent_withdrawn');
  });

  test('photo:false revokes too', async () => {
    const res = await mint({ entityType: 'achievement', entityId: 'inc_merit' });
    const token = res.body.data.token;
    as_(ADMIN_1);
    expect((await supertest(app).put('/api/students/stu_1').send({ sharingConsent: { photo: false } })).status).toBe(200);
    expect((await supertest(app).get('/s/' + token)).status).toBe(404);
    expect(findShare(res.body.data.id).revokeReason).toContain('photo');
  });

  test('an unrelated profile edit neither revokes nor re-stamps the consent audit', async () => {
    await mint({ entityType: 'report', entityId: 'snap_own' });
    as_(ADMIN_1);
    const first = await supertest(app).put('/api/students/stu_1').send({ sharingConsent: { name: true } });
    expect(first.status).toBe(200);
    const stampedAt = mockDb.data.students[0].sharingConsent.sharingConsentRecordedAt;
    const stampedBy = mockDb.data.students[0].sharingConsent.sharingConsentRecordedBy;
    expect(stampedAt).toBeTruthy();
    expect(stampedBy).toBe('adm_1');

    const second = await supertest(app).put('/api/students/stu_1').send({ firstName: 'Ada' });
    expect(second.status).toBe(200);
    expect(mockDb.data.students[0].sharingConsent.sharingConsentRecordedAt).toBe(stampedAt);
    expect(mockDb.data.students[0].sharingConsent.sharingConsentRecordedBy).toBe(stampedBy);
    expect(findShare(shares()[0].id).revokedAt).toBeNull();
    expect(AuditService.log.mock.calls.filter(c => c[0].action === 'share.revoked')).toHaveLength(0);
  });

  test('re-affirming consent (true) revokes nothing', async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_own' });
    as_(ADMIN_1);
    expect((await supertest(app).put('/api/students/stu_1').send({ sharingConsent: { name: true } })).status).toBe(200);
    expect((await supertest(app).get('/s/' + res.body.data.token)).status).toBe(200);
  });

  test('client-supplied recordedAt/By are ignored — the server stamps its own', async () => {
    as_(ADMIN_1);
    const res = await supertest(app).put('/api/students/stu_1').send({
      sharingConsent: { name: false, photo: false },
      sharingConsentRecordedAt: '1999-01-01T00:00:00.000Z',
      sharingConsentRecordedBy: 'attacker',
    });
    expect(res.status).toBe(200);
    const consent = mockDb.data.students[0].sharingConsent;
    expect(consent.sharingConsentRecordedAt).not.toBe('1999-01-01T00:00:00.000Z');
    expect(consent.sharingConsentRecordedBy).toBe('adm_1');
  });
});

/* ============================================================
   Mobile contract: include is an OBJECT, meta carries cardKey
   ============================================================ */
describe('the mobile share contract', () => {
  test('include:{name:true,photo:false} is honoured and echoed as consentSnapshot', async () => {
    mockDb.data.students[0].sharingConsent = { name: true, photo: true };
    const res = await mint({ entityType: 'report', entityId: 'snap_own', include: { name: true, photo: false } });
    expect(res.status).toBe(201);
    expect(res.body.data.consentSnapshot).toEqual({ name: true, photo: false });
  });

  test('meta is accepted, persisted and echoed; meta.cardKey picks the Wrapped card', async () => {
    const res = await mint({
      entityType: 'wrapped_student',
      entityId: 'wrap_1',
      meta: { cardKey: 'attendance', source: 'mobile-deck', screen: 'wrapped' },
    });
    expect(res.status).toBe(201);
    expect(res.body.data.meta).toMatchObject({ cardKey: 'attendance', source: 'mobile-deck', screen: 'wrapped' });

    const doc = findShare(res.body.data.id);
    expect(doc.cardKey).toBe('attendance');
    expect(doc.meta.cardKey).toBe('attendance');

    // the public page shows THAT card, not the deck's first card
    const page = await supertest(app).get('/s/' + res.body.data.token);
    expect(page.status).toBe(200);
    expect(page.text).toContain('You showed up');

    // and ?mine=1 echoes the same meta back
    as_(PARENT_1);
    const mine = await supertest(app).get('/api/shares').query({ mine: '1' });
    expect(mine.body.data[0].meta).toMatchObject({ cardKey: 'attendance', source: 'mobile-deck' });
  });

  test('a legacy top-level cardKey still resolves the card', async () => {
    const res = await mint({ entityType: 'wrapped_student', entityId: 'wrap_1', cardKey: 'attendance' });
    expect(res.status).toBe(201);
    expect(findShare(res.body.data.id).cardKey).toBe('attendance');
    const page = await supertest(app).get('/s/' + res.body.data.token);
    expect(page.text).toContain('You showed up');
  });

  test('a private card (shareable:false) cannot be minted into a public link', async () => {
    const before = shares().length;
    const res = await mint({ entityType: 'wrapped_student', entityId: 'wrap_1', cardKey: 'cover' });
    expect(res.status).toBe(403);
    expect(shares()).toHaveLength(before);
  });

  test('a private card via meta.cardKey is refused too', async () => {
    const before = shares().length;
    const res = await mint({ entityType: 'wrapped_student', entityId: 'wrap_1', meta: { cardKey: 'cover' } });
    expect(res.status).toBe(403);
    expect(shares()).toHaveLength(before);
  });

  test('a parent-deck card shared by its unsuffixed client key resolves', async () => {
    const res = await mint({ entityType: 'wrapped_parent', entityId: 'wrap_p1', meta: { cardKey: 'attendance', studentId: 'stu_1' } });
    expect(res.status).toBe(201);
    const page = await supertest(app).get('/s/' + res.body.data.token);
    expect(page.status).toBe(200);
    expect(page.text).toContain('You showed up');
    expect(page.text).toContain('Ada');
  });

  test('stu_11 never resolves to stu_1 card (prefix collision), and ambiguity refuses', async () => {
    const bothParent = { schoolId: SCHOOL, userId: 'par_1', role: 'parent', studentIds: ['stu_1', 'stu_11'], guardianOf: [] };
    const ben = await mint({ entityType: 'wrapped_parent', entityId: 'wrap_p1', meta: { cardKey: 'attendance', studentId: 'stu_11' } }, bothParent);
    expect(ben.status).toBe(201);
    expect(findShare(ben.body.data.id).cardKey).toBe('attendance_stu_11');
    const page = await supertest(app).get('/s/' + ben.body.data.token);
    expect(page.text).toContain('Ben');
    expect(page.text).not.toContain('Ada');

    const ambiguous = await mint({ entityType: 'wrapped_parent', entityId: 'wrap_p1', meta: { cardKey: 'attendance' } });
    expect(ambiguous.status).toBe(404);
  });

  test('a card for a child NOT linked to the caller can never be minted', async () => {
    // PARENT_1 is linked to stu_1 only; stu_11 is in the stale deck but not linked.
    const spoofed = await mint({ entityType: 'wrapped_parent', entityId: 'wrap_p1', meta: { cardKey: 'attendance', studentId: 'stu_11' } });
    expect(spoofed.status).toBe(403);
    const exact = await mint({ entityType: 'wrapped_parent', entityId: 'wrap_p1', cardKey: 'attendance_stu_11' });
    expect(exact.status).toBe(403);
  });

  test('the create response is exactly the {id, token, url, expiresAt} contract (+ echo)', async () => {
    const res = await mint({ entityType: 'report', entityId: 'snap_own' });
    expect(Object.keys(res.body.data)).toEqual(
      expect.arrayContaining(['id', 'token', 'url', 'expiresAt'])
    );
    expect(res.body.data.url).toMatch(/^https?:\/\//);
  });
});
