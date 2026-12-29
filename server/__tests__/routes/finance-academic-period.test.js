/* ============================================================
   _resolveAcademicPeriod — server/routes/finance.js

   Invoices and fee structures used to store academic year/term two
   different ways (Invoices: academicYearId/termId FK-style; Fee
   Structures: academicYear/term free strings) with no validation
   against the school's real academic_years records — so a bulk-
   generated invoice's year/term never actually matched what the
   Invoices list/summary filters searched for. This covers the fix:
   both now resolve+validate through _resolveAcademicPeriod, mirroring
   report-cards.js's _resolveTermScope + exams.js's FK-validation style.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */

const SCHOOL_A = 'school_A';

jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req, _res, next) => {
    req.jwtUser = { userId: 'usr_A', schoolId: 'school_A', role: 'admin', roles: ['admin'] };
    next();
  },
}));
jest.mock('../../middleware/rbac', () => ({ rbac: () => (_req, _res, next) => next() }));
jest.mock('../../middleware/plan', () => ({ planGate: () => (_req, _res, next) => next() }));
// Faithful stand-in for utils/counters: takes one number per attempt and stops
// on the first the caller's isTaken says is free, so a write path that stops
// asking — or a probe that stops looking — fails here instead of filing a
// duplicate invoice number. The real walk is invoice-number-collision.test.js.
const mockYear = new Date().getFullYear();
const mockFmt  = (seq) => `INV-${mockYear}-${String(seq).padStart(6, '0')}`;
let mockSeq;
jest.mock('../../utils/counters', () => ({
  nextInvoiceNumber: jest.fn(async (schoolId, isTaken) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      mockSeq += 1;
      const candidate = mockFmt(mockSeq);
      if (!isTaken || !(await isTaken(candidate))) return candidate;
    }
    throw new Error('Could not find a free invoice number');
  }),
  nextReceiptNumber: jest.fn().mockResolvedValue('RCPT-1'),
}));
jest.mock('../../services/audit', () => ({ log: jest.fn() }));
jest.mock('../../utils/notify-students', () => ({ notifyGuardiansForStudents: jest.fn() }));
jest.mock('../../utils/email', () => ({}));

function matchesFilter(doc, filter) {
  return Object.entries(filter || {}).every(([k, v]) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$ne' in v) return doc[k] !== v.$ne;
      if ('$in' in v) return Array.isArray(doc[k]) ? v.$in.some(x => doc[k].includes(x)) : v.$in.includes(doc[k]);
    }
    return (doc[k] ?? null) === (v ?? null); // as MongoDB: null matches a missing field
  });
}
function mockChainArr(arr) {
  const c = { sort: () => c, skip: () => c, limit: () => c, select: () => c, lean: () => Promise.resolve(arr) };
  return c;
}
function mockChainObj(obj) {
  const c = { select: () => c, lean: () => Promise.resolve(obj) };
  return c;
}
function makeFakeCollection(seed = []) {
  let docs = [...seed];
  return {
    _docs: () => docs,
    find:    jest.fn((filter) => mockChainArr(docs.filter(d => matchesFilter(d, filter)))),
    findOne: jest.fn((filter) => mockChainObj(docs.find(d => matchesFilter(d, filter)) || null)),
    distinct: jest.fn(() => Promise.resolve([])),
    // Real mongoose semantics: resolves to the document's _id, or null.
    exists:   jest.fn(async (filter) => {
      const hit = docs.find(d => matchesFilter(d, filter));
      return hit ? { _id: hit._id } : null;
    }),
    create:  jest.fn((doc) => { docs.push(...[].concat(doc)); return Promise.resolve(doc); }),
    findOneAndUpdate: jest.fn((filter, update) => {
      const idx = docs.findIndex(d => matchesFilter(d, filter));
      if (idx === -1) return mockChainObj(null);
      const flat = update.$set ? { ...update.$set } : { ...update };
      docs[idx] = { ...docs[idx], ...flat };
      return mockChainObj(docs[idx]);
    }),
  };
}

/** YYYY-MM-DD `n` days offset from today, UTC-based (matches resolveCurrentPeriod's own todayStr basis). */
function dateOffset(n) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

let mockAcademicYears = makeFakeCollection();
let mockInvoices      = makeFakeCollection();
let mockFeeStructures = makeFakeCollection();
let mockStudents      = makeFakeCollection();
let mockPayments      = makeFakeCollection();
// archival.js's isYearArchived() reads this directly — a plain findOne, not
// tenantModel-wrapped, so it's mocked here rather than via makeFakeCollection.
let mockArchivedYears = [];

jest.mock('../../utils/model', () => ({
  _model: jest.fn((c) => {
    if (c === 'academic_years') return mockAcademicYears;
    if (c === 'invoices')       return mockInvoices;
    if (c === 'fee_structures') return mockFeeStructures;
    if (c === 'students')       return mockStudents;
    if (c === 'payments')       return mockPayments;
    if (c === 'schools')        return { findOne: jest.fn(() => mockChainObj({ currency: 'KES' })) };
    if (c === 'audit_logs')     return { create: jest.fn().mockResolvedValue({}) };
    if (c === 'academic_config') return { findOne: jest.fn(() => mockChainObj({ archivedAcademicYears: mockArchivedYears })) };
    return { find: jest.fn(() => mockChainArr([])), findOne: jest.fn(() => mockChainObj(null)) };
  }),
}));

// Payments are saved in a transaction; these fake collections just run it.
require('mongoose').startSession = async () => ({ withTransaction: fn => fn(), endSession: async () => {} });
const express   = require('express');
const supertest = require('supertest');
const financeRouter = require('../../routes/finance');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/finance', financeRouter);
  return app;
}

// One school year (current) running through today, with a term that also spans today.
const CURRENT_YEAR = {
  id: 'ay_2026', schoolId: SCHOOL_A, name: '2026', isCurrent: true,
  startDate: dateOffset(-100), endDate: dateOffset(100),
  terms: [
    { id: 'term_2026_1', name: 'Term 1', startDate: dateOffset(-100), endDate: dateOffset(-30) },
    { id: 'term_2026_2', name: 'Term 2', startDate: dateOffset(-10), endDate: dateOffset(60) },
  ],
};
const OTHER_YEAR = {
  id: 'ay_2025', schoolId: SCHOOL_A, name: '2025', isCurrent: false,
  startDate: '2025-01-01', endDate: '2025-12-15',
  terms: [{ id: 'term_2025_1', name: 'Term 1', startDate: '2025-01-06', endDate: '2025-04-04' }],
};

beforeEach(() => {
  jest.clearAllMocks();
  mockSeq = 0;
  mockAcademicYears = makeFakeCollection([CURRENT_YEAR, OTHER_YEAR]);
  mockInvoices      = makeFakeCollection();
  mockFeeStructures = makeFakeCollection();
  mockStudents      = makeFakeCollection();
  mockPayments      = makeFakeCollection();
  mockArchivedYears = [];
});

describe('POST /invoices — academic period resolution', () => {
  const basePayload = { studentId: 'stu_1', lineItems: [{ description: 'Tuition', quantity: 1, unitPrice: 1000 }] };

  test('no academicYearId/termId given → defaults to the live-resolved current year+term', async () => {
    const res = await supertest(buildApp()).post('/api/finance/invoices').send(basePayload);
    expect(res.status).toBe(201);
    expect(res.body.data.academicYearId).toBe('ay_2026');
    expect(res.body.data.termId).toBe('term_2026_2'); // the term spanning "today"
  });

  test('explicit valid academicYearId + termId are honoured as-is', async () => {
    const res = await supertest(buildApp()).post('/api/finance/invoices').send({
      ...basePayload, academicYearId: 'ay_2025', termId: 'term_2025_1',
    });
    expect(res.status).toBe(201);
    expect(res.body.data.academicYearId).toBe('ay_2025');
    expect(res.body.data.termId).toBe('term_2025_1');
  });

  test('an academicYearId with no termId is valid (year-wide scope) — term stays unset', async () => {
    const res = await supertest(buildApp()).post('/api/finance/invoices').send({
      ...basePayload, academicYearId: 'ay_2025',
    });
    expect(res.status).toBe(201);
    expect(res.body.data.academicYearId).toBe('ay_2025');
    expect(res.body.data.termId).toBeNull();
  });

  test('an unknown academicYearId is rejected, not silently dropped', async () => {
    const res = await supertest(buildApp()).post('/api/finance/invoices').send({
      ...basePayload, academicYearId: 'not_a_real_year',
    });
    expect(res.status).toBe(400);
    expect(mockInvoices.create).not.toHaveBeenCalled();
  });

  test('a termId that does not belong to the given year is rejected', async () => {
    const res = await supertest(buildApp()).post('/api/finance/invoices').send({
      ...basePayload, academicYearId: 'ay_2025', termId: 'term_2026_1', // term from the OTHER year
    });
    expect(res.status).toBe(400);
    expect(mockInvoices.create).not.toHaveBeenCalled();
  });
});

describe('PUT /invoices/:id — untouched academicYearId/termId are left alone', () => {
  test('updating unrelated fields does not null out a previously-set period', async () => {
    mockInvoices = makeFakeCollection([{
      id: 'inv_1', schoolId: SCHOOL_A, status: 'unpaid', lineItems: [{ description: 'Tuition', quantity: 1, unitPrice: 1000 }],
      academicYearId: 'ay_2025', termId: 'term_2025_1', discountPct: 0, taxPct: 0, total: 1000,
    }]);
    const res = await supertest(buildApp()).put('/api/finance/invoices/inv_1').send({ notes: 'updated note' });
    expect(res.status).toBe(200);
    expect(res.body.data.academicYearId).toBe('ay_2025');
    expect(res.body.data.termId).toBe('term_2025_1');
  });
});

describe('fee structures + /generate — same resolution, propagated onto created invoices', () => {
  test('POST /fee-structures resolves and validates the same way as invoices', async () => {
    const res = await supertest(buildApp()).post('/api/finance/fee-structures').send({
      name: 'Term 1 Fees', academicYearId: 'ay_2025', termId: 'term_2025_1',
      lineItems: [{ description: 'Tuition', quantity: 1, unitPrice: 1000 }],
    });
    expect(res.status).toBe(201);
    expect(res.body.data.academicYearId).toBe('ay_2025');
    expect(res.body.data.termId).toBe('term_2025_1');
  });

  test('/generate copies the fee structure\'s resolved academicYearId/termId onto every created invoice', async () => {
    mockFeeStructures = makeFakeCollection([{
      id: 'fs_1', schoolId: SCHOOL_A, name: 'Term 1 Fees', scopeType: 'all',
      academicYearId: 'ay_2025', termId: 'term_2025_1',
      lineItems: [{ description: 'Tuition', quantity: 1, unitPrice: 1000 }],
    }]);
    mockStudents = makeFakeCollection([
      { id: 's1', schoolId: SCHOOL_A, status: 'active', firstName: 'A', lastName: 'One' },
    ]);

    const res = await supertest(buildApp()).post('/api/finance/fee-structures/fs_1/generate');
    expect(res.status).toBe(201);
    expect(res.body.data.invoices[0].academicYearId).toBe('ay_2025');
    expect(res.body.data.invoices[0].termId).toBe('term_2025_1');
  });
});

/* ── Academic Year & Term Dependency Map, finding #5 ──────────────
   Finance previously never checked archival on any write path. These
   prove every write is now blocked once its year is archived — both
   when the request explicitly targets that year (routed through
   _resolveAcademicPeriod) and, separately, when an existing record
   already belongs to that year and the request doesn't touch the
   period fields at all (the gap a naive fix to the shared utility
   alone would have missed). ──────────────────────────────────────── */
describe('Archival guard — every finance write path', () => {
  beforeEach(() => { mockArchivedYears = ['ay_2025']; });

  test('POST /invoices rejects an explicit archived academicYearId', async () => {
    const res = await supertest(buildApp()).post('/api/finance/invoices').send({
      studentId: 'stu_1', academicYearId: 'ay_2025',
      lineItems: [{ description: 'Tuition', quantity: 1, unitPrice: 1000 }],
    });
    expect(res.status).toBe(400);
    expect(mockInvoices.create).not.toHaveBeenCalled();
  });

  test('PUT /invoices/:id rejects editing an invoice already in an archived year, even when the edit does not touch the period fields', async () => {
    mockInvoices = makeFakeCollection([{
      id: 'inv_1', schoolId: SCHOOL_A, status: 'unpaid', lineItems: [{ description: 'Tuition', quantity: 1, unitPrice: 1000 }],
      academicYearId: 'ay_2025', termId: 'term_2025_1', discountPct: 0, taxPct: 0, total: 1000,
    }]);
    const res = await supertest(buildApp()).put('/api/finance/invoices/inv_1').send({ notes: 'just a note' });
    expect(res.status).toBe(400);
  });

  test('DELETE /invoices/:id refuses to void an invoice in an archived year', async () => {
    mockInvoices = makeFakeCollection([{
      id: 'inv_1', schoolId: SCHOOL_A, status: 'unpaid', academicYearId: 'ay_2025', total: 1000,
    }]);
    const res = await supertest(buildApp()).delete('/api/finance/invoices/inv_1');
    expect(res.status).toBe(400);
  });

  test('POST /payments refuses to record a payment against an invoice in an archived year', async () => {
    mockInvoices = makeFakeCollection([{
      id: 'inv_1', schoolId: SCHOOL_A, status: 'unpaid', academicYearId: 'ay_2025',
      total: 1000, balance: 1000, amountPaid: 0,
    }]);
    const res = await supertest(buildApp()).post('/api/finance/payments').send({
      invoiceId: 'inv_1', amount: 500, method: 'cash',
    });
    expect(res.status).toBe(400);
    expect(mockPayments.create).not.toHaveBeenCalled();
  });

  test('POST /fee-structures rejects an explicit archived academicYearId', async () => {
    const res = await supertest(buildApp()).post('/api/finance/fee-structures').send({
      name: 'Term 1 Fees', academicYearId: 'ay_2025',
      lineItems: [{ description: 'Tuition', quantity: 1, unitPrice: 1000 }],
    });
    expect(res.status).toBe(400);
    expect(mockFeeStructures.create).not.toHaveBeenCalled();
  });

  test('PUT /fee-structures/:id rejects editing one already in an archived year, even without touching the period fields', async () => {
    mockFeeStructures = makeFakeCollection([{
      id: 'fs_1', schoolId: SCHOOL_A, name: 'Term 1 Fees', academicYearId: 'ay_2025',
      lineItems: [{ description: 'Tuition', quantity: 1, unitPrice: 1000 }],
    }]);
    const res = await supertest(buildApp()).put('/api/finance/fee-structures/fs_1').send({ name: 'Renamed' });
    expect(res.status).toBe(400);
  });

  test('DELETE /fee-structures/:id refuses to delete one already in an archived year', async () => {
    mockFeeStructures = makeFakeCollection([{
      id: 'fs_1', schoolId: SCHOOL_A, name: 'Term 1 Fees', academicYearId: 'ay_2025',
    }]);
    const res = await supertest(buildApp()).delete('/api/finance/fee-structures/fs_1');
    expect(res.status).toBe(400);
  });

  test('POST /fee-structures/:id/generate refuses to bulk-invoice from a fee structure whose own year is archived', async () => {
    mockFeeStructures = makeFakeCollection([{
      id: 'fs_1', schoolId: SCHOOL_A, name: 'Term 1 Fees', scopeType: 'all', academicYearId: 'ay_2025',
      lineItems: [{ description: 'Tuition', quantity: 1, unitPrice: 1000 }],
    }]);
    mockStudents = makeFakeCollection([{ id: 's1', schoolId: SCHOOL_A, status: 'active', firstName: 'A', lastName: 'One' }]);
    const res = await supertest(buildApp()).post('/api/finance/fee-structures/fs_1/generate');
    expect(res.status).toBe(400);
    expect(mockInvoices.create).not.toHaveBeenCalled();
  });
});

/* ── Invoice numbering against a drifted counter ──────────────────
   The /generate loop draws one number per student from a counter that
   seeded, imported and hand-numbered invoices never advanced — so the first
   bulk run after a school migration re-issued numbers its ledger already
   held. invoices has no unique index on invoiceNumber (deliberately: a school
   already holding a repeat must still build its indexes), so the write path
   is the only place that can catch it. */
describe('bulk /generate invoice numbering', () => {
  test('every generated invoice skips the numbers this school already issued', async () => {
    mockFeeStructures = makeFakeCollection([{
      id: 'fs_1', schoolId: SCHOOL_A, name: 'Term 1 Fees', scopeType: 'all',
      academicYearId: 'ay_2025', termId: 'term_2025_1',
      lineItems: [{ description: 'Tuition', quantity: 1, unitPrice: 1000 }],
    }]);
    mockStudents = makeFakeCollection([
      { id: 's1', schoolId: SCHOOL_A, status: 'active', firstName: 'A', lastName: 'One' },
      { id: 's2', schoolId: SCHOOL_A, status: 'active', firstName: 'B', lastName: 'Two' },
    ]);
    mockInvoices = makeFakeCollection([
      // Paper history the counter never heard about, plus another school's
      // identical number — which must not push this school's walk on.
      { id: 'inv_paper', _id: 'oid_paper', schoolId: SCHOOL_A, studentId: 's_other',
        feeStructureId: 'fs_old', invoiceNumber: mockFmt(1) },
      { id: 'inv_theirs', _id: 'oid_theirs', schoolId: 'school_B', studentId: 's_x',
        invoiceNumber: mockFmt(2) },
    ]);

    const res = await supertest(buildApp()).post('/api/finance/fee-structures/fs_1/generate');
    expect(res.status).toBe(201);
    const issued = res.body.data.invoices.map(i => i.invoiceNumber).sort();
    expect(issued).toEqual([mockFmt(2), mockFmt(3)]);

    const lookedUp = mockInvoices.exists.mock.calls.map(c => c[0]);
    expect(lookedUp.length).toBeGreaterThan(0);
    expect(lookedUp.every(f => f.schoolId === SCHOOL_A && f.invoiceNumber)).toBe(true);
  });
});
