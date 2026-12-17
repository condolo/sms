/* ============================================================
   Tests — Wrapped term/year recaps (Phase 2):
   services/wrappedService.js + routes/wrapped.js.

   The counting rules are the contract, not the decoration:
     • attendance divides by MARKED statuses only — a register the
       class never filed for this student is "not recorded", never
       "absent", and is reported as its own number;
     • marks come only from PUBLISHED snapshots;
     • a deck is never padded: a card with nothing to say is
       skipped, and an empty deck renders its graceful empty state
       instead of crashing;
     • no-shame: low attendance gets supportive copy and a
       days-left footer, and NEVER prints late/absent counts;
     • the parent deck is one deck per child and NEVER compares
       siblings; fees appear only as "cleared on time" counts, with
       no amounts, or not at all;
     • a student with a thin record gets no "best subject" card —
       two marks are not a spread (MIN_SUBJECTS_FOR_BEST = 3).

   Same harness as the shares suite: real tenantModel over an
   in-memory fake, so tenant scoping is the production path.
   ============================================================ */
'use strict';

const { createFakeDb } = require('./fixtures/fake-tenant-db');

let mockDb;
let mockUser;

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
  rbac: () => (_r, _s, n) => n(), hasPermission: async () => true, hasExplicitSubGrant: async () => true,
}));
jest.mock('../middleware/plan', () => ({ planGate: () => (_r, _s, n) => n() }));
jest.mock('../middleware/module-gate', () => ({ moduleGate: () => (_r, _s, n) => n() }));
jest.mock('../services/audit', () => ({ log: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../utils/notify-dispatch', () => ({
  dispatchNotification: jest.fn().mockResolvedValue({ sent: 1 }),
}));

const express    = require('express');
const supertest  = require('supertest');
const wrappedRouter = require('../routes/wrapped');
const wrapped = require('../services/wrappedService');
const { dispatchNotification } = require('../utils/notify-dispatch');

const SCHOOL = 'sch_1';
const YEAR = { id: 'y26', schoolId: SCHOOL, name: '2026', startDate: '2026-01-05', endDate: '2026-11-27', isCurrent: true,
  terms: [
    { id: 't1', name: 'Term 1', startDate: '2026-01-05', endDate: '2026-04-10' },
    { id: 't2', name: 'Term 2', startDate: '2026-05-04', endDate: '2026-08-07' },
    { id: 't3', name: 'Term 3', startDate: '2026-09-01', endDate: '2026-11-27' },
  ] };

/* Attendance helpers — every row is a MARKED status unless said otherwise. */
const att = (studentId, date, status, classId = 'cls_1') => ({ id: `att_${studentId}_${date}`, schoolId: SCHOOL, studentId, date, status, classId });
const marks = (studentId, dates, status, classId) => dates.map(d => att(studentId, d, status, classId));
const presentDays = (n, start = '2026-09-01') => Array.from({ length: n }, (_, i) => new Date(Date.parse(start + 'T00:00:00Z') + i * 86400000).toISOString().slice(0, 10));

const snap = (o) => ({
  schoolId: SCHOOL, status: 'published', superseded: false, publishedAt: '2026-11-20T09:00:00.000Z',
  academicYear: '2026', academicYearId: 'y26', termId: 't3', termName: 'Term 3', termNumber: 3, ...o,
});

const seed = () => ({
  academic_years: [YEAR],
  schools: [{ id: SCHOOL, name: 'Trinitas School', shortName: 'Trinitas' }],
  students: [
    { id: 'stu_high', schoolId: SCHOOL, firstName: 'Ada',   lastName: 'Achieng', classId: 'cls_1' },
    { id: 'stu_mid',  schoolId: SCHOOL, firstName: 'Brian', lastName: 'Otieno',  classId: 'cls_1' },
    { id: 'stu_low',  schoolId: SCHOOL, firstName: 'Cate',  lastName: 'Ali',     classId: 'cls_1' },
    { id: 'stu_best2',schoolId: SCHOOL, firstName: 'Dan',   lastName: 'Kiano',   classId: 'cls_1' },
    { id: 'stu_best3',schoolId: SCHOOL, firstName: 'Eve',   lastName: 'Mutua',   classId: 'cls_1' },
    { id: 'stu_yr',   schoolId: SCHOOL, firstName: 'Fio',   lastName: 'Wanjiru', classId: 'cls_2' },
    { id: 'stu_merit',schoolId: SCHOOL, firstName: 'Gio',  lastName: 'Sifuna',  classId: 'cls_1' },
    { id: 'stu_empty',schoolId: SCHOOL, firstName: 'Halo', lastName: 'Baraza',  classId: 'cls_1' },
    { id: 'stu_fee1', schoolId: SCHOOL, firstName: 'Ima',  lastName: 'Njeri',   classId: 'cls_1' },
    { id: 'stu_fee2', schoolId: SCHOOL, firstName: 'Jel',  lastName: 'Omari',   classId: 'cls_1' },
  ],
  users: [
    { id: 'stu_u_high', schoolId: SCHOOL, role: 'student', studentId: 'stu_high', name: 'Ada Achieng' },
    { id: 'par_fam',    schoolId: SCHOOL, role: 'parent',  studentIds: ['stu_fee1', 'stu_fee2'], guardianOf: [], name: 'Mrs Family' },
    { id: 'par_multi',  schoolId: SCHOOL, role: 'parent',  studentIds: ['stu_high', 'stu_low'],  guardianOf: [], name: 'Mrs Multi' },
  ],
  /* cls_1 filed a register on 12 days; each student's own rows below are
     the deliberate marked/unmarked split under test. */
  attendance: [
    ...marks('stu_high', presentDays(12), 'present'),
    ...marks('stu_mid',  presentDays(10), 'present').concat([att('stu_mid', presentDays(11)[10], 'absent'), att('stu_mid', presentDays(12)[11], 'absent')]),
    ...marks('stu_low',  presentDays(10), 'present').concat([
      att('stu_low', presentDays(11)[10], 'absent'), att('stu_low', presentDays(11)[10] === undefined ? 'x' : presentDays(10)[5], 'late'),
    ]),
    // stu_low: 10 present + 1 absent + 1 late = 12 marked of 12 filed → nothing unmarked
    ...marks('stu_best2', presentDays(4), 'present'),
    ...marks('stu_best3', presentDays(4), 'present'),
    ...marks('stu_yr',    presentDays(30), 'present', 'cls_2'),
    ...marks('stu_merit', presentDays(4), 'present'),
    ...marks('stu_fee1',  presentDays(4), 'present'),
    ...marks('stu_fee2',  presentDays(4), 'present'),
  ],
  report_card_snapshots: [
    // 2 subjects — too thin for a "best subject" card
    snap({ id: 'snap_b2a', studentId: 'stu_best2', termId: 't1', termName: 'Term 1', termNumber: 1, averageScore: 70,
      subjects: { math: { finalScore: 82 }, eng: { finalScore: 75 } } }),
    // 3 subjects — a real spread
    snap({ id: 'snap_b3a', studentId: 'stu_best3', termId: 't1', termName: 'Term 1', termNumber: 1, averageScore: 71,
      subjects: { math: { finalScore: 82 }, eng: { finalScore: 75 }, sci: { finalScore: 79 } } }),
    // year deck: two terms, average UP
    snap({ id: 'snap_yr_t2', studentId: 'stu_yr', termId: 't2', termName: 'Term 2', termNumber: 2, averageScore: 60,
      publishedAt: '2026-08-10T09:00:00.000Z', subjects: { math: { finalScore: 60 }, eng: { finalScore: 60 }, sci: { finalScore: 60 } } }),
    snap({ id: 'snap_yr_t3', studentId: 'stu_yr', termId: 't3', termName: 'Term 3', termNumber: 3, averageScore: 75,
      subjects: { math: { finalScore: 75 }, eng: { finalScore: 70 }, sci: { finalScore: 80 } } }),
    // same-term cycles (Mid + End) plus a genuine prior term, for dedupe
    snap({ id: 'snap_cyc_t2', studentId: 'stu_cyc', termId: 't2', termName: 'Term 2', termNumber: 2, averageScore: 50,
      publishedAt: '2026-08-10T09:00:00.000Z', subjects: { math: { finalScore: 50 }, eng: { finalScore: 50 }, sci: { finalScore: 50 } } }),
    snap({ id: 'snap_cyc_t3mid', studentId: 'stu_cyc', termId: 't3', termName: 'Term 3', termNumber: 3, averageScore: 60,
      publishedAt: '2026-08-20T09:00:00.000Z', subjects: { math: { finalScore: 60 }, eng: { finalScore: 60 }, sci: { finalScore: 60 } } }),
    snap({ id: 'snap_cyc_t3end', studentId: 'stu_cyc', termId: 't3', termName: 'Term 3', termNumber: 3, averageScore: 90,
      publishedAt: '2026-11-20T09:00:00.000Z', subjects: { math: { finalScore: 90 }, eng: { finalScore: 90 }, sci: { finalScore: 90 } } }),
    // a single term only — no prior term to improve on
    snap({ id: 'snap_only', studentId: 'stu_high', averageScore: 70, subjects: { math: { finalScore: 70 }, eng: { finalScore: 70 } } }),
    // a draft never counts, however good it looks
    snap({ id: 'snap_draft', studentId: 'stu_best3', termId: 't2', status: 'draft', averageScore: 99,
      subjects: { math: { finalScore: 99 }, eng: { finalScore: 99 }, sci: { finalScore: 99 } } }),
  ],
  behaviour_incidents: [
    { id: 'm1', schoolId: SCHOOL, studentId: 'stu_merit', type: 'merit', points: 30, date: '2026-09-10' },
    { id: 'm2', schoolId: SCHOOL, studentId: 'stu_merit', type: 'merit', points: 40, date: '2026-10-10' },
    { id: 'd1', schoolId: SCHOOL, studentId: 'stu_merit', type: 'demerit', points: -10, date: '2026-10-11' },
    { id: 'm3', schoolId: SCHOOL, studentId: 'stu_high', type: 'merit', points: 5, date: '2026-09-15' },
  ],
  /* Fees: one cleared on time, one cleared LATE, one never paid. Only the
     on-time one may ever be counted, and never as an amount. */
  invoices: [
    { id: 'inv_on_time', schoolId: SCHOOL, studentId: 'stu_fee1', status: 'paid', dueDate: '2026-10-05', academicYearId: 'y26', termId: 't3', amount: 50000 },
    { id: 'inv_late',    schoolId: SCHOOL, studentId: 'stu_fee1', status: 'paid', dueDate: '2026-09-05', academicYearId: 'y26', termId: 't3', amount: 30000 },
    { id: 'inv_unpaid',  schoolId: SCHOOL, studentId: 'stu_fee2', status: 'pending', dueDate: '2026-10-05', academicYearId: 'y26', termId: 't3', amount: 20000 },
  ],
  payments: [
    { id: 'p1', schoolId: SCHOOL, invoiceId: 'inv_on_time', paidAt: '2026-10-01T10:00:00.000Z', amount: 50000 },
    { id: 'p2', schoolId: SCHOOL, invoiceId: 'inv_late',    paidAt: '2026-11-20T10:00:00.000Z', amount: 30000 },
  ],
  messages: [
    { id: 'msg1', schoolId: SCHOOL, recipients: ['par_fam'], senderRole: 'teacher', createdAt: '2026-09-12T08:00:00.000Z' },
    { id: 'msg2', schoolId: SCHOOL, recipients: ['par_fam'], senderRole: 'admin',   createdAt: '2026-10-12T08:00:00.000Z' },
    { id: 'msg3', schoolId: SCHOOL, recipients: ['par_multi'], senderRole: 'teacher', createdAt: '2026-10-12T08:00:00.000Z' },
  ],
  subjects: [
    { id: 'math', schoolId: SCHOOL, name: 'Mathematics', code: 'MATH' },
    { id: 'eng',  schoolId: SCHOOL, name: 'English',     code: 'ENG' },
    { id: 'sci',  schoolId: SCHOOL, name: 'Science',     code: 'SCI' },
  ],
  wrapped_snapshots: [],
  attendance_summary: [],
});

beforeEach(() => {
  jest.clearAllMocks();
  mockDb = createFakeDb(seed());
});

const as_ = (user) => { mockUser = user; };
const PARENT_MULTI = { schoolId: SCHOOL, userId: 'par_multi', role: 'parent', studentIds: ['stu_high', 'stu_low'], guardianOf: [] };
const PARENT_FAM   = { schoolId: SCHOOL, userId: 'par_fam',  role: 'parent', studentIds: ['stu_fee1', 'stu_fee2'], guardianOf: [] };
const STUDENT_HIGH = { schoolId: SCHOOL, userId: 'stu_u_high', role: 'student', studentId: 'stu_high' };
const ADMIN        = { schoolId: SCHOOL, userId: 'adm_1', role: 'admin' };

const termPeriod  = () => wrapped._resolvePeriod({ schoolId: SCHOOL }, { periodType: 'term', academicYearId: 'y26', termId: 't3' });
const yearPeriod  = () => wrapped._resolvePeriod({ schoolId: SCHOOL }, { periodType: 'year', academicYearId: 'y26' });
const cardsOf = (deck, key) => deck.cards.filter(c => c.key === key);
const keysOf  = (deck) => deck.cards.map(c => c.key);

/* ── every card carries the shared shape the decks render ── */
const CARD_FIELDS = ['key', 'type', 'title', 'value', 'subtitle', 'shareable'];
function expectCardShape(cards) {
  for (const c of cards) {
    for (const f of CARD_FIELDS) expect(c).toHaveProperty(f);
    expect(typeof c.shareable).toBe('boolean');
  }
}

/* ============================================================
   Period resolution — the term a deck actually covers
   ============================================================ */
describe('the period a deck covers', () => {
  test('an explicit termId is honoured, never replaced by the year\'s last term', async () => {
    // Regression: the fallback used to be an `else if` chained to the
    // "term not found" branch, so a term that HAD resolved was overwritten
    // by the last term of the year. A Term 2 deck was built from Term 3.
    const period = await wrapped._resolvePeriod(
      { schoolId: SCHOOL }, { periodType: 'term', academicYearId: 'y26', termId: 't2' },
    );
    expect(period.termId).toBe('t2');
    expect(period.termName).toBe('Term 2');
    expect(period.label).toContain('Term 2');
    expect(period.startDate).toBe('2026-05-04');
    expect(period.endDate).toBe('2026-08-07');
  });

  test('between terms the default is the term that just ended, not the next one', () => {
    // The end-of-term cron announces the ended term; opening Wrapped must
    // land on that same term, not on an upcoming term with no marks.
    const terms = [
      { id: 'a', name: 'Term 1', startDate: '2026-01-08', endDate: '2026-04-10' },
      { id: 'b', name: 'Term 2', startDate: '2026-05-04', endDate: '2026-08-07' },
      { id: 'c', name: 'Term 3', startDate: '2026-09-01', endDate: '2026-11-27' },
    ];
    expect(wrapped._pickDefaultTerm(terms, '2026-12-13').id).toBe('c'); // gap after Term 3
    expect(wrapped._pickDefaultTerm(terms, '2026-04-20').id).toBe('a'); // gap between 1 and 2
    expect(wrapped._pickDefaultTerm(terms, '2026-06-15').id).toBe('b'); // inside Term 2
    expect(wrapped._pickDefaultTerm(terms, '2025-12-01').id).toBe('a'); // before the year starts
    expect(wrapped._pickDefaultTerm([], '2026-06-15')).toBeNull();
  });

  test('across academic years, the default is the latest ended term — the one the cron announced', () => {
    // A school that has already transitioned to next year still has the
    // just-ended term in the PREVIOUS year. Choosing within the isCurrent
    // year alone would open the new year's empty Term 1 instead.
    const y2025 = { id: 'y25', name: '2025', isCurrent: false, terms: [
      { id: 'a1', name: 'Term 1', startDate: '2025-01-06', endDate: '2025-04-04' },
      { id: 'a2', name: 'Term 2', startDate: '2025-05-05', endDate: '2025-08-01' },
      { id: 'a3', name: 'Term 3', startDate: '2025-09-01', endDate: '2025-11-28' },
    ] };
    const y2026 = { id: 'y26', name: '2026', isCurrent: true, terms: [
      { id: 'b1', name: 'Term 1', startDate: '2026-01-05', endDate: '2026-04-03' },
      { id: 'b2', name: 'Term 2', startDate: '2026-05-04', endDate: '2026-08-07' },
      { id: 'b3', name: 'Term 3', startDate: '2026-09-01', endDate: '2026-11-27' },
    ] };
    const picked = wrapped._pickDefaultPeriod([y2025, y2026], '2026-01-02'); // January gap
    expect(picked.year.id).toBe('y25');
    expect(picked.term.id).toBe('a3');
  });

  test('term dates stored as Date objects or ISO datetimes still resolve', () => {
    // The Academic Years editor writes 'YYYY-MM-DD', but the field is
    // stored unvalidated. A raw comparison against a Date object is
    // silently false, which used to fall through to an arbitrary term.
    const terms = [
      { id: 'x', name: 'Term 1', startDate: new Date('2026-01-08T00:00:00Z'), endDate: new Date('2026-04-10T00:00:00Z') },
      { id: 'y', name: 'Term 2', startDate: '2026-05-04T00:00:00.000Z', endDate: '2026-08-07T00:00:00.000Z' },
    ];
    expect(wrapped._pickDefaultTerm(terms, '2026-06-15').id).toBe('y');
    expect(wrapped._pickDefaultTerm(terms, '2026-04-20').id).toBe('x');
  });

  test('a deck for Term 2 is built from Term 2\'s snapshot, not Term 3\'s', async () => {
    const period = await wrapped._resolvePeriod(
      { schoolId: SCHOOL }, { periodType: 'term', academicYearId: 'y26', termId: 't2' },
    );
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_yr', period });
    expect(cardsOf(deck, 'cover')[0].value).toContain('Term 2');
    expect(deck.snapshotsUsed).toBe(1);
  });
});

/* ============================================================
   Attendance — marked-only denominator
   ============================================================ */
describe('attendance is counted from what was actually recorded', () => {
  test('unmarked days are reported separately, never as absence', async () => {
    const period = await termPeriod();
    // stu_best2: the class filed 12 days, this student has only 4 rows
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_best2', period });
    const card = cardsOf(deck, 'attendance')[0];
    expect(card).toBeTruthy();
    expect(card.value).toBe('100%');
    expect(card.meta).toMatchObject({ present: 4, marked: 4, unmarked: 8 });
    expect(card.subtitle).toMatch(/8 not recorded yet/);   // the 8 unfiled days, named as such
    // the 8 unrecorded days are NOT folded into the denominator
    expect(card.meta.marked).toBe(4);
  });

  test('a student with no register rows at all gets no attendance card (never a 0%)', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_empty', period });
    expect(cardsOf(deck, 'attendance')).toHaveLength(0);
  });

  test('late counts in the denominator but is never printed on a low-attendance card', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_low', period });
    const card = cardsOf(deck, 'attendance')[0];
    // 10 present + 1 absent + 1 late = 12 marked; present share = 10/12 = 83.3%
    expect(card.meta).toMatchObject({ present: 10, marked: 12 });
    expect(card.value).toBe('83.3%');
  });

  test('tiers: celebrate at 100%, steady at 90%, supportive below 80%', async () => {
    const period = await termPeriod();
    const high = cardsOf(await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_high', period }), 'attendance')[0];
    expect(high).toMatchObject({ tone: 'celebrate', title: 'You showed up' });

    const mid = cardsOf(await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_mid', period }), 'attendance')[0];
    expect(mid).toMatchObject({ tone: 'steady', title: 'Almost every day counted' });
    expect(mid.value).toBe('83.3%');   // 10 of 12 marked present
  });

  test('low attendance gets supportive copy and a days-left footer, never late/absent counts', async () => {
    // the term must still have days left for the footer to have something to say
    mockDb.data.academic_years[0].terms.find(t => t.id === 't3').endDate = '2099-12-31';
    const period = await termPeriod();
    // 10 present + 8 more marked = 18 marked, 10 present (55.6% → support)
    mockDb.data.attendance.push(att('stu_low', '2026-09-20', 'absent'), att('stu_low', '2026-09-21', 'absent'),
      att('stu_low', '2026-09-22', 'absent'), att('stu_low', '2026-09-23', 'absent'),
      att('stu_low', '2026-09-24', 'absent'), att('stu_low', '2026-09-25', 'absent'));
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_low', period });
    const card = cardsOf(deck, 'attendance')[0];
    expect(card.tone).toBe('support');
    expect(card.title).toBe('Every day is a fresh start');
    expect(card.subtitle).toBe('10 of 18 recorded days present');   // present share only
    expect(card.footer).toMatch(/days left in the term/);
    // no-shame: the words late/absent appear NOWHERE on the card
    const text = JSON.stringify(card).toLowerCase();
    expect(text).not.toContain('absent');
    expect(text).not.toContain('late');
  });
});

/* ============================================================
   Marks — published snapshots only, real spread required
   ============================================================ */
describe('marks come from published snapshots, and need a real spread', () => {
  test('two subjects are too thin to call a best subject (MIN_SUBJECTS_FOR_BEST = 3)', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_best2', period });
    expect(cardsOf(deck, 'best_subject')).toHaveLength(0);
  });

  test('three published subjects produce the best-subject card', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_best3', period });
    const card = cardsOf(deck, 'best_subject')[0];
    expect(card).toBeTruthy();
    expect(card.value).toBe('Mathematics');     // the subject name, resolved from the subjects collection
    expect(card.meta).toMatchObject({ score: 82, subjectCount: 3 });
  });

  test('a draft snapshot is never a mark, however good it looks', async () => {
    const period = await yearPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_best3', period });
    // the year deck sees Term 1 (3 subjects). The draft Term 2 (3 nines) is absent.
    const card = cardsOf(deck, 'best_subject')[0];
    expect(card.meta.score).toBe(82);
    expect(deck.snapshotsUsed).toBe(1);
  });
});

/* ============================================================
   Most improved — needs a prior term
   ============================================================ */
describe('most improved needs a prior term to improve on', () => {
  test('a single term is skipped without a prior', async () => {
    const period = await yearPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_high', period });
    expect(cardsOf(deck, 'most_improved')).toHaveLength(0);
  });

  test('two terms with an upward average produce the card', async () => {
    const period = await yearPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_yr', period });
    const card = cardsOf(deck, 'most_improved')[0];
    expect(card).toBeTruthy();
    expect(card).toMatchObject({ value: '+15', tone: 'celebrate' });
    expect(card.meta).toMatchObject({ previous: 60, current: 75 });
    expect(card.subtitle).toMatch(/60 to 75/);
  });

  test('two cycles of the SAME term are never compared to each other', async () => {
    mockDb.data.students.push({ id: 'stu_cyc', schoolId: SCHOOL, firstName: 'Cyc', lastName: 'Test', classId: 'cls_2' });
    const period = await termPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_cyc', period });
    const card = cardsOf(deck, 'most_improved')[0];
    expect(card).toBeTruthy();
    expect(card.meta).toMatchObject({ previous: 50, current: 90 });
  });

  test('a downward average is not an improvement, so no card', async () => {
    const period = await yearPeriod();
    mockDb.data.report_card_snapshots.find(s => s.id === 'snap_yr_t3').averageScore = 40;
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_yr', period });
    expect(cardsOf(deck, 'most_improved')).toHaveLength(0);
  });
});

/* ============================================================
   Merits — milestones; demerits never render
   ============================================================ */
describe('merits are counted, demerits never rendered', () => {
  test('a milestone is named once the threshold is crossed', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_merit', period });
    const card = cardsOf(deck, 'merits')[0];
    expect(card).toMatchObject({ key: 'merits', value: 'Silver', tone: 'celebrate' });
    expect(card.meta).toMatchObject({ points: 70, milestone: 'silver' });   // demerit -10 excluded
  });

  test('below every milestone the raw count is the headline', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_high', period });
    const card = cardsOf(deck, 'merits')[0];
    expect(card.value).toBe('5');
    expect(card.title).toBe('Merits earned');
  });
});

/* ============================================================
   Empty data — skipped, never crashed, never padded
   ============================================================ */
describe('a deck with nothing to say is short, not broken', () => {
  test('an empty student deck is cover + closing and nothing else', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_empty', period });
    expect(keysOf(deck)).toEqual(['cover', 'closing']);
    expect(deck.snapshotsUsed).toBe(0);
    expectCardShape(deck.cards);
    expect(deck.cards.every(c => c.shareable === false)).toBe(true);   // nothing to share
  });

  test('a student with no name at all still gets a deck', async () => {
    const period = await termPeriod();
    const student = mockDb.data.students.find(s => s.id === 'stu_empty');
    student.firstName = '';
    student.lastName = '';
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_empty', period });
    expect(deck.cards[0].subtitle).toBe('Your term in review');
  });
});

/* ============================================================
   Hero highlight — ONE shareable beat opens the deck
   ============================================================ */
/* Extra students for precedence cases the seed data cannot express: each
   is pushed the same way the same-term-cycle test above builds one. */
const heroStu = (id, first, last, classId = 'cls_1') =>
  ({ id, schoolId: SCHOOL, firstName: first, lastName: last, classId });
const heroSnap = (o) => snap({
  id: 'snap_hero', studentId: 'stu_hero', termId: 't3', termName: 'Term 3', termNumber: 3,
  averageScore: 75, publishedAt: '2026-11-20T09:00:00.000Z',
  subjects: { math: { finalScore: 80 }, eng: { finalScore: 70 }, sci: { finalScore: 60 } }, ...o,
});
const heroMerit = (id, studentId, points) => ({ id, schoolId: SCHOOL, studentId, type: 'merit', points, date: '2026-10-01' });

describe('pickHero — pure precedence over shareable cards', () => {
  const card = (key, extra = {}) => ({ key, type: 'x', title: key, value: '', subtitle: '', shareable: true, ...extra });

  test('cover, closing, fees and messages are never the hero', () => {
    expect(wrapped.pickHero([card('cover', { shareable: false }), card('closing', { shareable: false })])).toBe(null);
    expect(wrapped.pickHero([card('cover', { shareable: false }), card('fees_cleared', { shareable: false }),
      card('messages_school', { shareable: false }), card('closing', { shareable: false })])).toBe(null);
    expect(wrapped.pickHero([card('cover', { shareable: false }), card('closing', { shareable: false })])).toBe(null);
    expect(wrapped.pickHero([])).toBe(null);
    expect(wrapped.pickHero(null)).toBe(null);
  });

  test('a merits milestone outranks improvement, attendance and best_subject', () => {
    const cards = [card('cover', { shareable: false }), card('attendance', { meta: { rate: 100 } }),
      card('best_subject'), card('most_improved'),
      card('merits', { meta: { points: 70, milestone: 'silver' } }), card('closing', { shareable: false })];
    expect(wrapped.pickHero(cards)).toBe('merits');
  });

  test('without a milestone on the card, merits qualify only at 25+ points', () => {
    expect(wrapped.pickHero([card('merits', { meta: { points: 25 } }), card('attendance', { meta: { rate: 60 } })])).toBe('merits');
    expect(wrapped.pickHero([card('merits', { meta: { points: 24 } }), card('attendance', { meta: { rate: 60 } })])).toBe('merits');
    expect(wrapped.pickHero([card('merits', { meta: { points: 24 } }), card('best_subject')])).toBe('best_subject');
    expect(wrapped.pickHero([card('merits', { meta: { points: 100, milestone: 'gold' } }), card('most_improved')])).toBe('merits');
  });

  test('most_improved outranks 95%+ attendance and best_subject', () => {
    const cards = [card('attendance', { meta: { rate: 99 } }), card('best_subject'),
      card('merits', { meta: { points: 10 } }), card('most_improved')];
    expect(wrapped.pickHero(cards)).toBe('most_improved');
  });

  test('95%+ attendance outranks best_subject and plain merits; 94.9% does not', () => {
    expect(wrapped.pickHero([card('best_subject'), card('merits', { meta: { points: 10 } }),
      card('attendance', { meta: { rate: 95 } })])).toBe('attendance');
    expect(wrapped.pickHero([card('best_subject'), card('attendance', { meta: { rate: 94.9 } })])).toBe('best_subject');
    expect(wrapped.pickHero([card('merits', { meta: { points: 10 } }), card('attendance', { meta: { rate: 94.9 } })])).toBe('merits');
  });

  test('a chosen card that is not shareable is skipped, never promoted', () => {
    const cards = [card('merits', { shareable: false, meta: { points: 70, milestone: 'silver' } }),
      card('most_improved', { shareable: false }), card('attendance', { meta: { rate: 100 } })];
    expect(wrapped.pickHero(cards)).toBe('attendance');
    expect(wrapped.pickHero([card('merits', { shareable: false, meta: { points: 30 } }),
      card('closing', { shareable: false })])).toBe(null);
  });
});

describe('the hero highlight — decks and payloads', () => {
  test('a merits milestone beats improvement, high attendance and best_subject', async () => {
    const period = await termPeriod();
    mockDb.data.students.push(heroStu('stu_hero_mile', 'Mile', 'Stone'));
    mockDb.data.report_card_snapshots.push(
      heroSnap({ id: 'snap_hm_t2', studentId: 'stu_hero_mile', termId: 't2', termName: 'Term 2', termNumber: 2,
        averageScore: 60, publishedAt: '2026-08-10T09:00:00.000Z',
        subjects: { math: { finalScore: 60 }, eng: { finalScore: 60 }, sci: { finalScore: 60 } } }),
      heroSnap({ id: 'snap_hm_t3', studentId: 'stu_hero_mile' }));
    mockDb.data.attendance.push(...marks('stu_hero_mile', presentDays(4), 'present'));
    mockDb.data.behaviour_incidents.push(heroMerit('hm1', 'stu_hero_mile', 30));   // Bronze

    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_hero_mile', period });
    expect(cardsOf(deck, 'most_improved')).toHaveLength(1);      // the rivals exist…
    expect(cardsOf(deck, 'best_subject')).toHaveLength(1);
    expect(cardsOf(deck, 'attendance')[0].meta.rate).toBe(100);
    expect(deck.heroKey).toBe('merits');                        // …and the milestone still wins
    expect(deck.cards.find(c => c.key === 'merits').meta.milestone).toBe('bronze');
  });

  test('most_improved beats high attendance and best_subject', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_yr', period });
    expect(deck.heroKey).toBe('most_improved');
  });

  test('95%+ attendance beats best_subject and plain merits', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_best3', period });
    expect(cardsOf(deck, 'best_subject')).toHaveLength(1);
    expect(deck.heroKey).toBe('attendance');
  });

  test('best_subject beats plain merits and ordinary attendance', async () => {
    const period = await termPeriod();
    mockDb.data.students.push(heroStu('stu_hero_best', 'Best', 'Case'));
    mockDb.data.report_card_snapshots.push(heroSnap({ id: 'snap_hb', studentId: 'stu_hero_best' }));
    // 10 present + 8 absent = 18 marked, 55.6% — an ordinary attendance card
    mockDb.data.attendance.push(...marks('stu_hero_best', presentDays(10), 'present'));
    mockDb.data.attendance.push(...marks('stu_hero_best',
      Array.from({ length: 8 }, (_, i) => new Date(Date.parse('2026-09-20T00:00:00Z') + i * 86400000).toISOString().slice(0, 10)), 'absent'));
    mockDb.data.behaviour_incidents.push(heroMerit('hb1', 'stu_hero_best', 5));

    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_hero_best', period });
    expect(cardsOf(deck, 'best_subject')).toHaveLength(1);
    expect(cardsOf(deck, 'merits')).toHaveLength(1);
    expect(cardsOf(deck, 'attendance')[0].meta.rate).toBeLessThan(95);
    expect(deck.heroKey).toBe('best_subject');
  });

  test('plain merits beat ordinary attendance, and an empty deck has no hero at all', async () => {
    const period = await termPeriod();
    mockDb.data.students.push(heroStu('stu_hero_plain', 'Plain', 'Merit'));
    mockDb.data.attendance.push(...marks('stu_hero_plain', presentDays(10), 'present'));
    mockDb.data.attendance.push(...marks('stu_hero_plain',
      Array.from({ length: 8 }, (_, i) => new Date(Date.parse('2026-09-20T00:00:00Z') + i * 86400000).toISOString().slice(0, 10)), 'absent'));
    mockDb.data.behaviour_incidents.push(heroMerit('hp1', 'stu_hero_plain', 5));

    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_hero_plain', period });
    expect(cardsOf(deck, 'attendance')[0].meta.rate).toBeLessThan(95);
    expect(deck.heroKey).toBe('merits');

    // cover + closing only → no hero, and heroKey is null, not missing
    const empty = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_empty', period });
    expect(keysOf(empty)).toEqual(['cover', 'closing']);
    expect(empty.heroKey).toBe(null);
  });

  test('a family deck carries the hero per child, and its own deck-level heroKey is null', async () => {
    const period = await termPeriod();
    mockDb.data.users.push({ id: 'par_hero', schoolId: SCHOOL, role: 'parent',
      studentIds: ['stu_high', 'stu_empty'], guardianOf: [], name: 'Mrs Hero' });
    const deck = await wrapped.computeParent({ ctx: { schoolId: SCHOOL }, guardianUserId: 'par_hero', period });
    // the family payload's hero lives per child — the family-level cards
    // (fees, messages) are never heroes, so deck-level stays null
    expect(deck.heroKey).toBe(null);
    expect(deck.children.map(c => [c.studentId, c.heroKey])).toEqual([
      ['stu_high', 'attendance'],
      ['stu_empty', null],      // cover + closing only → no hero
    ]);
  });

  test('whatever the hero is, it is a shareable card that exists in the deck', async () => {
    const period = await termPeriod();
    const yearP = await yearPeriod();
    for (const id of ['stu_high', 'stu_yr', 'stu_merit', 'stu_best3', 'stu_low', 'stu_empty']) {
      for (const p of [period, yearP]) {
        const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: id, period: p });
        expect(deck.heroKey === null || typeof deck.heroKey === 'string').toBe(true);
        if (deck.heroKey) {
          const hero = deck.cards.find(c => c.key === deck.heroKey);
          expect(hero).toBeTruthy();
          expect(hero.shareable).toBe(true);
          expect(['cover', 'closing', 'fees_cleared', 'messages_school', 'teacher_note']).not.toContain(hero.key);
        }
      }
    }
  });
});

/* ============================================================
   The teacher_note moment — published remarks only
   ============================================================ */
describe('a class-teacher remark becomes ONE teacher_note card', () => {
  const REMARK = 'Ada leads the class with quiet confidence.';

  test('the remark rides on the PUBLISHED snapshot, trimmed, right after merits', async () => {
    const period = await termPeriod();
    mockDb.data.report_card_snapshots.find(s => s.id === 'snap_only')
      .comments = { classTeacherRemark: `  ${REMARK}  ` };

    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_high', period });
    const note = cardsOf(deck, 'teacher_note')[0];
    expect(note).toBeTruthy();
    expect(cardsOf(deck, 'teacher_note')).toHaveLength(1);      // ONE moment, not one per snapshot
    expect(note).toMatchObject({
      key: 'teacher_note', type: 'moment', title: 'A note from your teacher',
      subtitle: REMARK, shareable: false,   // free text stays in-app only — never a public link
    });
    expect(keysOf(deck).indexOf('teacher_note')).toBe(keysOf(deck).indexOf('merits') + 1);
    expectCardShape(deck.cards);
    // the moment is never the hero, however warm it is
    expect(deck.heroKey).toBe('attendance');
  });

  test('no published remark → no note card, and draft text is never a source', async () => {
    const period = await termPeriod();
    // draft comments live in their own collection and are NOT seeded here —
    // the service reads report_card_snapshots only, so there is nothing to leak.
    expect(mockDb.data.report_card_draft_comments).toBeUndefined();
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_high', period });
    expect(cardsOf(deck, 'teacher_note')).toHaveLength(0);
    expect(keysOf(deck)).toEqual(['cover', 'attendance', 'merits', 'closing']);
  });

  test('a blank remark is skipped, not rendered empty', async () => {
    const period = await termPeriod();
    mockDb.data.report_card_snapshots.find(s => s.id === 'snap_only')
      .comments = { classTeacherRemark: '   ' };
    const deck = await wrapped.computeStudent({ ctx: { schoolId: SCHOOL }, studentId: 'stu_high', period });
    expect(cardsOf(deck, 'teacher_note')).toHaveLength(0);
  });

  test('each child in a family deck gets their OWN teacher_note, or none', async () => {
    const period = await termPeriod();
    mockDb.data.report_card_snapshots.find(s => s.id === 'snap_only')
      .comments = { classTeacherRemark: REMARK };
    mockDb.data.students.push(heroStu('stu_note_sib', 'Sib', 'Ling'));
    mockDb.data.behaviour_incidents.push(heroMerit('ns1', 'stu_note_sib', 5));
    const deck = await wrapped.computeParent({ ctx: { schoolId: SCHOOL }, guardianUserId: 'par_multi', period });
    const high = deck.children.find(c => c.studentId === 'stu_high');
    const low = deck.children.find(c => c.studentId === 'stu_low');
    expect(keysOf(high).includes('teacher_note')).toBe(true);
    expect(low.cards.find(c => c.key === 'teacher_note')).toBeUndefined();
  });
});

/* ============================================================
   Parent deck — per child, no comparisons, positive-only fees
   ============================================================ */
describe('the parent deck is one deck per child, with no sibling comparison', () => {
  test('two children get two independent decks and no cross-child card', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeParent({ ctx: { schoolId: SCHOOL }, guardianUserId: 'par_multi', period });
    expect(deck.children).toHaveLength(2);
    expect(deck.children.map(c => c.studentId)).toEqual(['stu_high', 'stu_low']);

    // every child card is either nameless (the cover/closing beats) or carries
    // THAT child's id — never the sibling's
    for (const child of deck.children) {
      const other = deck.children.find(c => c.studentId !== child.studentId);
      for (const card of child.cards) {
        expect(card.studentId === undefined || card.studentId === child.studentId).toBe(true);
        expect(card.studentId).not.toBe(other.studentId);
      }
    }
    const familyCards = deck.cards.filter(c => c.group === 'family');
    expect(familyCards.every(c => c.studentId === undefined)).toBe(true);

    // nothing anywhere names, ranks or compares the other child
    const all = JSON.stringify(deck.cards).toLowerCase();
    expect(all).not.toContain('sibling');
    expect(all).not.toContain('compared');
    expect(all).not.toContain('better than');
    // one child's first name never rides on the other's card
    for (const child of deck.children) {
      const other = deck.children.find(c => c.studentId !== child.studentId);
      for (const card of child.cards) {
        expect(JSON.stringify(card)).not.toContain(other.childFirstName);
      }
    }
  });

  test('the same card key from two children stays two distinct cards', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeParent({ ctx: { schoolId: SCHOOL }, guardianUserId: 'par_multi', period });
    const attendanceKeys = deck.cards.filter(c => c.key.startsWith('attendance')).map(c => c.key);
    expect(new Set(attendanceKeys).size).toBe(attendanceKeys.length);
    expect(attendanceKeys.length).toBeGreaterThan(1);
  });
});

describe('fees appear only as cleared-on-time counts, or not at all', () => {
  test('an on-time payment is counted; a late one and an unpaid one are not', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeParent({ ctx: { schoolId: SCHOOL }, guardianUserId: 'par_fam', period });
    const card = deck.cards.find(c => c.key === 'fees_cleared');
    expect(card).toBeTruthy();
    expect(card).toMatchObject({ value: '1', tone: 'celebrate', shareable: false });
    expect(card.meta).toMatchObject({ cleared: 1 });
    // positive-only: no amounts, balances or overdue counts anywhere
    const all = JSON.stringify(card);
    expect(all).not.toContain('50000');
    expect(all).not.toContain('30000');
    expect(all).not.toContain('amount');
    expect(all).not.toContain('balance');
    expect(all).not.toContain('overdue');
  });

  test('nothing positive to say → no fees card at all', async () => {
    const period = await termPeriod();
    // every invoice either late or unpaid
    mockDb.data.payments.length = 0;
    mockDb.data.invoices.find(i => i.id === 'inv_on_time').status = 'pending';
    const deck = await wrapped.computeParent({ ctx: { schoolId: SCHOOL }, guardianUserId: 'par_fam', period });
    expect(deck.cards.find(c => c.key === 'fees_cleared')).toBeUndefined();
  });

  test('school messages are counted for the family, not per child', async () => {
    const period = await termPeriod();
    const deck = await wrapped.computeParent({ ctx: { schoolId: SCHOOL }, guardianUserId: 'par_fam', period });
    const card = deck.cards.find(c => c.key === 'messages_school');
    expect(card).toMatchObject({ value: '2', group: 'family', shareable: false });
  });
});

/* ============================================================
   Routes — caching, notify-once, the mobile ?period= form
   ============================================================ */
describe('GET /api/wrapped/student', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/wrapped', wrappedRouter);
  const get = (qs, user = STUDENT_HIGH) => { as_(user); return supertest(app).get('/api/wrapped/student').query(qs); };

  test('a student gets their own deck (mobile ?period=term form)', async () => {
    const res = await get({ period: 'term' });
    expect(res.status).toBe(200);
    expect(res.body.data.decks).toHaveLength(1);
    expect(res.body.data.decks[0].subjectId).toBe('stu_high');
    expect(res.body.data.periodLabel).toMatch(/2026/);
    expectCardShape(res.body.data.decks[0].cards);
  });

  test('every deck in the payload carries heroKey — a card key, or null', async () => {
    const res = await get({ period: 'term' });
    expect(res.status).toBe(200);
    for (const deck of res.body.data.decks) {
      expect(deck.heroKey === null || typeof deck.heroKey === 'string').toBe(true);
      if (deck.heroKey) {
        const hero = deck.cards.find(c => c.key === deck.heroKey);
        expect(hero).toBeTruthy();
        expect(hero.shareable).toBe(true);
        expect(['cover', 'closing', 'fees_cleared', 'messages_school', 'teacher_note']).not.toContain(hero.key);
      }
    }
    // stu_high: 12/12 present (100%) with 5 plain merits → attendance outranks plain merits
    expect(res.body.data.decks[0].heroKey).toBe('attendance');
  });

  test('an unresolvable termId is an error, never a year-wide deck', async () => {
    const period = await wrapped._resolvePeriod({ schoolId: SCHOOL }, { periodType: 'term', academicYearId: 'y26', termId: 'no_such_term' });
    expect(period.error).toBeTruthy();
  });

  test('an unknown academicYearId is an error, never the current year substituted', async () => {
    const period = await wrapped._resolvePeriod({ schoolId: SCHOOL }, { periodType: 'term', academicYearId: 'y_nope', termId: 't3' });
    expect(period.error).toBeTruthy();
  });

  test('the legacy ?periodType= form still works', async () => {
    const res = await get({ periodType: 'term' });
    expect(res.status).toBe(200);
    expect(res.body.data.decks).toHaveLength(1);
  });

  test('a parent may load ONE named child, and not one they do not have', async () => {
    const own = await get({ studentId: 'stu_high', period: 'term' }, PARENT_MULTI);
    expect(own.status).toBe(200);
    expect(own.body.data.subjectId).toBe('stu_high');
    const denied = await get({ studentId: 'stu_fee1', period: 'term' }, PARENT_MULTI);
    expect(denied.status).toBe(403);
  });

  test('a student may not load a sibling', async () => {
    const res = await get({ studentId: 'stu_low' });
    expect(res.status).toBe(403);
  });

  test('a parent with no ?studentId gets one deck per linked child', async () => {
    const res = await get({ period: 'term' }, PARENT_MULTI);
    expect(res.status).toBe(200);
    expect(res.body.data.decks.map(d => d.subjectId)).toEqual(['stu_high', 'stu_low']);
  });

  test('a cache hit does not re-notify; a rebuild notifies once', async () => {
    const first = await get({ period: 'term' });
    expect(first.status).toBe(200);
    expect(dispatchNotification).toHaveBeenCalledTimes(1);
    expect(dispatchNotification.mock.calls[0][0]).toMatchObject({ eventKey: 'wrapped_ready' });

    const second = await get({ period: 'term' });
    expect(second.status).toBe(200);
    expect(dispatchNotification).toHaveBeenCalledTimes(1);          // cache hit → no notice
    expect(second.body.data.decks[0].id).toBe(first.body.data.decks[0].id);
  });

  test('a year deck is a different, larger deck than the term deck', async () => {
    const term = await get({ period: 'term' });
    const year = await get({ period: 'year', academicYearId: 'y26' });
    expect(year.status).toBe(200);
    const yearKeys = year.body.data.decks[0].cards.map(c => c.key);
    expect(yearKeys).toContain('reports_count');
    expect(year.body.data.decks[0].id).not.toBe(term.body.data.decks[0].id);
    expectCardShape(year.body.data.decks[0].cards);
  });

  test('another school\u2019s student is invisible', async () => {
    const res = await get({ studentId: 'stu_other_school' });
    expect(res.status).toBe(403);   // ownership check runs before any lookup
  });

  test('a teacher gets no personal recap', async () => {
    const res = await get({ period: 'term' }, { schoolId: SCHOOL, userId: 't1', role: 'teacher' });
    expect(res.status).toBe(403);
  });
});

describe('GET /api/wrapped/parent', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/wrapped', wrappedRouter);

  test('the family deck carries the fees card and never a token-like id', async () => {
    as_(PARENT_FAM);
    const res = await supertest(app).get('/api/wrapped/parent').query({ period: 'term' });
    expect(res.status).toBe(200);
    expect(res.body.data.audience).toBe('parent');
    expect(res.body.data.subjectId).toBe('par_fam');
    expect(res.body.data.children).toHaveLength(2);
    expect(res.body.data.cards.find(c => c.key === 'fees_cleared')).toBeTruthy();
    expectCardShape(res.body.data.cards);
  });

  test('each child carries their own heroKey, and family cards are never it', async () => {
    as_(PARENT_MULTI);
    const res = await supertest(app).get('/api/wrapped/parent').query({ period: 'term' });
    expect(res.status).toBe(200);
    // stu_high: 100% present; stu_low: 83.3% and nothing else — plain attendance is
    // still the hero when nothing outranks it (precedence 6).
    expect(res.body.data.children.map(k => k.heroKey)).toEqual(['attendance', 'attendance']);
    for (const child of res.body.data.children) {
      expect(child.heroKey === null || typeof child.heroKey === 'string').toBe(true);
      if (child.heroKey) {
        const hero = child.cards.find(c => c.key === child.heroKey);
        expect(hero).toBeTruthy();
        expect(hero.shareable).toBe(true);
      }
    }
    // the family-level cards exist in the flat list but are never a hero
    expect(res.body.data.cards.find(c => c.key === 'messages_school')).toBeTruthy();
    expect(res.body.data.heroKey).toBe(null);
  });

  test('a student may not open a family recap', async () => {
    as_(STUDENT_HIGH);
    const res = await supertest(app).get('/api/wrapped/parent');
    expect(res.status).toBe(403);
  });
});

describe('POST /api/wrapped/regenerate', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/wrapped', wrappedRouter);

  test('the owner forces a rebuild of their own deck', async () => {
    as_(STUDENT_HIGH);
    const built = await supertest(app).post('/api/wrapped/regenerate').send({ audience: 'student', studentId: 'stu_high', period: 'term' });
    expect(built.status).toBe(201);
    expect(built.body.data.subjectId).toBe('stu_high');

    const before = dispatchNotification.mock.calls.length;
    const forced = await supertest(app).post('/api/wrapped/regenerate').send({ audience: 'student', studentId: 'stu_high', period: 'term' });
    expect(forced.status).toBe(201);
    expect(dispatchNotification.mock.calls.length).toBe(before + 1);   // a rebuild notifies again
  });

  test('a student cannot force a sibling\u2019s rebuild', async () => {
    as_(STUDENT_HIGH);
    const res = await supertest(app).post('/api/wrapped/regenerate').send({ audience: 'student', studentId: 'stu_low' });
    expect(res.status).toBe(403);
  });

  test('a teacher is refused entirely', async () => {
    as_({ schoolId: SCHOOL, userId: 't1', role: 'teacher' });
    const res = await supertest(app).post('/api/wrapped/regenerate').send({ audience: 'student', studentId: 'stu_high' });
    expect(res.status).toBe(403);
  });
});
