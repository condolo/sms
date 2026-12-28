/* ============================================================
   Msingi — Library Module
   /api/library

   Collections:
     library_books  — book catalogue
     library_loans  — issue / return records

   Plan:  standard | RBAC: rbac('library', action, subKey) — 'manage' for
          catalogue writes, 'issue' for loan writes, 'delete'/'reports' for
          their own rows. Every role with library:read (the school-wide
          default) can browse the catalogue and see their own loans; only
          a role with issue-management access sees every borrower's loans.

   Fine logic: default KSh 10 / overdue day; school can override
   via query param finePerDay on the return endpoint.
   ============================================================ */
const express        = require('express');
const { z }          = require('zod');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { planGate }       = require('../middleware/plan');
const { moduleGate }     = require('../middleware/module-gate');
const { rbac, hasPermission } = require('../middleware/rbac');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { stillHere } = require('../utils/student-status');
const { ok, created, paginate, parsePagination, E } = require('../utils/response');
const { PURCHASE_ORIGINS } = require('../utils/purchase-origin');
const { escapeRegex }   = require('../utils/escape-regex');

const router = express.Router();
const PLAN   = planGate('library');

router.use(authMiddleware, PLAN, moduleGate('library'));

/* ── Library config — school-configurable category catalogue ──
   Same one-doc-per-school / merged-over-defaults shape as
   finance.js's fee_config. `category` on a book stays a free string
   (a book predates this catalogue existing, and importing/legacy
   data shouldn't be blocked by it) — this is the picker source for
   the UI, not a hard FK constraint. */
const DEFAULT_LIBRARY_CATEGORIES = [
  { key: 'general',    label: 'General' },
  { key: 'textbook',   label: 'Textbook' },
  { key: 'fiction',    label: 'Fiction' },
  { key: 'reference',  label: 'Reference' },
  { key: 'periodical', label: 'Periodical / Magazine' },
];
const LibraryCategorySchema = z.object({
  key:   z.string().min(1).max(50).regex(/^[a-z][a-z0-9_]*$/, 'key must be lowercase, start with a letter'),
  label: z.string().min(1).max(100),
});
const LibraryConfigSchema = z.object({
  categories: z.array(LibraryCategorySchema).max(40).optional(),
});
function _mergeLibraryConfig(saved) {
  return { categories: saved?.categories ?? DEFAULT_LIBRARY_CATEGORIES };
}

/* ── Validation schemas ──────────────────────────────────────── */
const BookSchema = z.object({
  title:        z.string().min(1).max(300).trim(),
  author:       z.string().max(200).trim().optional().default(''),
  isbn:         z.string().max(30).trim().optional().default(''),
  category:     z.string().max(100).trim().optional().default('General'),
  // Which class(es) a book is associated with — a cataloguing/record-
  // keeping tag only (e.g. "Science Textbook Year 7"), never a
  // restriction on who may borrow it. See GET /books' classId filter.
  classIds:     z.array(z.string()).max(50).optional().default([]),
  publisher:    z.string().max(200).trim().optional().default(''),
  publishYear:  z.coerce.number().int().min(1000).max(new Date().getFullYear() + 1).optional().nullable(),
  copies:       z.coerce.number().int().min(1).default(1),
  location:     z.string().max(100).trim().optional().default(''),  // shelf/section reference
  description:  z.string().max(1000).trim().optional().default(''),
  coverUrl:     z.string().url().optional().or(z.literal('')).default(''), // legacy — a pasted image link; still shown if set
  // Purchase details — 2026-09, school-requested, same fields and same
  // reasoning as inventory.js's ItemSchema: a single snapshot on the
  // book itself, not a purchase history. See utils/purchase-origin.js
  // for the shared origin list (kept identical to Inventory's on purpose).
  purchaseDate:  z.string().optional(),
  origin:        z.enum(PURCHASE_ORIGINS).optional(),
  supplier:      z.string().max(200).trim().optional(),
  purchaseValue: z.coerce.number().min(0).optional(),
  // Uploaded cover photo — base64 data URI, same pattern as student/
  // staff photos. Distinct from the legacy coverUrl above: a book can
  // have one, the other, both (photo takes display priority — see the
  // client), or neither.
  photo:         z.string().optional(),
});

const LoanSchema = z.object({
  bookId:               z.string().min(1),
  borrowerId:           z.string().min(1),
  borrowerType:         z.enum(['student', 'staff']).default('student'),
  borrowerName:         z.string().max(200).trim().optional().default(''),
  borrowerClass:        z.string().max(100).trim().optional().default(''),
  borrowerAdmissionNo:  z.string().max(50).trim().optional().default(''),
  dueDate:              z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Due date must be YYYY-MM-DD'),
});

function _validate(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) return { error: r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) };
  return { data: r.data };
}

/* Validates a loan's borrower actually exists for this school before
   issuing — same FK-validation posture as exams.js's _checkExamFKs.
   Matters more here than cosmetically: GET /loans self-scopes a
   non-manage-role viewer to `borrowerId === their own userId`
   (see below), so a librarian free-typing the wrong id would silently
   make that loan invisible to the very person who borrowed it.
   Staff match against EITHER teachers.id or teachers.userId — the
   client picker prefers userId (the actual login id GET /loans
   filters against) but falls back to a teacher's own id when they
   have no linked login account. */
async function _checkBorrowerFK(schoolId, ctx, { borrowerType, borrowerId }) {
  if (borrowerType === 'student') {
    const exists = await tenantModel('students', ctx).findOne({ id: borrowerId, schoolId }).select('id').lean();
    if (!exists) return `borrowerId "${borrowerId}" does not match any student for this school`;
  } else if (borrowerType === 'staff') {
    const exists = await tenantModel('teachers', ctx)
      .findOne({ schoolId, $or: [{ id: borrowerId }, { userId: borrowerId }] }).select('id').lean();
    if (!exists) return `borrowerId "${borrowerId}" does not match any staff member for this school`;
  }
  return null;
}

/* ══════════════════════════════════════════════════════════════
   CONFIG — book category catalogue
   ══════════════════════════════════════════════════════════════ */

/* GET /api/library/config */
router.get('/config', rbac('library', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const saved = await tenantModel('library_config', tenantContext(req)).findOne({ schoolId }).lean();
    return ok(res, _mergeLibraryConfig(saved));
  } catch (err) {
    console.error('[library GET /config]', err);
    return E.serverError(res);
  }
});

/* PUT /api/library/config */
router.put('/config', rbac('library', 'update', 'manage'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const { data, error } = _validate(LibraryConfigSchema, req.body);
    if (error) return E.validation(res, error);

    if (data.categories) {
      const keys = data.categories.map(c => c.key);
      if (new Set(keys).size !== keys.length) return E.badRequest(res, 'categories contains duplicate keys');
    }

    const doc = await tenantModel('library_config', tenantContext(req)).findOneAndUpdate(
      { schoolId },
      { $set: { ...data, schoolId, updatedBy: userId, updatedAt: new Date().toISOString() } },
      { new: true, upsert: true, runValidators: false }
    ).lean();
    return ok(res, _mergeLibraryConfig(doc));
  } catch (err) {
    console.error('[library PUT /config]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   BOOKS — catalogue
   ══════════════════════════════════════════════════════════════ */

/* GET /api/library/books */
router.get('/books', rbac('library', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);
    const { q, category, classId } = req.query;

    const filter = { schoolId };
    if (category) filter.category = category;
    if (classId)  filter.classIds = classId;
    if (q) {
      const re = new RegExp(escapeRegex(q.trim()), 'i');
      filter.$or = [{ title: re }, { author: re }, { isbn: re }];
    }

    const [docs, total] = await Promise.all([
      tenantModel('library_books', tenantContext(req)).find(filter).sort({ title: 1 }).skip(skip).limit(limit).select('-__v').lean(),
      tenantModel('library_books', tenantContext(req)).countDocuments(filter),
    ]);
    return ok(res, docs, paginate(page, limit, total));
  } catch (err) {
    console.error('[library/books GET]', err);
    return E.serverError(res);
  }
});

/* GET /api/library/borrowers?q= — the issue-form picker (students + staff).
   Gated on library read, not the students/staff modules, so a librarian
   does not need the whole register to lend a book. */
router.get('/borrowers', rbac('library', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const q = (req.query.q || '').toString().trim();
    const rx = q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;

    const studentFilter = { schoolId, status: stillHere() };
    if (rx) studentFilter.$or = [{ firstName: rx }, { lastName: rx }, { admissionNumber: rx }];
    const staffFilter = { schoolId, status: { $ne: 'inactive' } };
    if (rx) staffFilter.$or = [{ firstName: rx }, { lastName: rx }];

    const [students, staff] = await Promise.all([
      tenantModel('students', tenantContext(req)).find(studentFilter)
        .select('id firstName lastName admissionNumber classId className').limit(20).lean(),
      tenantModel('teachers', tenantContext(req)).find(staffFilter)
        .select('id firstName lastName title').limit(10).lean(),
    ]);

    return ok(res, [
      ...students.map(s => ({
        id: s.id,
        name: [s.firstName, s.lastName].filter(Boolean).join(' '),
        type: 'student',
        className: s.className || null,
        admissionNumber: s.admissionNumber || null,
      })),
      ...staff.map(t => ({
        id: t.id,
        name: [t.title, t.firstName, t.lastName].filter(Boolean).join(' '),
        type: 'staff',
        className: null,
        admissionNumber: null,
      })),
    ]);
  } catch (err) {
    console.error('[library/borrowers GET]', err);
    return E.serverError(res);
  }
});

/* GET /api/library/books/:id */
router.get('/books/:id', rbac('library', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const doc = await tenantModel('library_books', tenantContext(req)).findOne({ id: req.params.id, schoolId }).select('-__v').lean();
    if (!doc) return E.notFound(res, 'Book not found');
    return ok(res, doc);
  } catch (err) {
    console.error('[library/books GET/:id]', err);
    return E.serverError(res);
  }
});

/* POST /api/library/books */
router.post('/books', rbac('library', 'create', 'manage'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const { data, error } = _validate(BookSchema, req.body);
    if (error) return E.validation(res, error);

    const doc = await tenantModel('library_books', tenantContext(req)).create({
      id:          uuidv4(),
      schoolId,
      ...data,
      available:   data.copies,  // all copies available on creation
      createdBy:   userId,
      createdAt:   new Date().toISOString(),
      updatedAt:   new Date().toISOString(),
    });
    return created(res, doc.toObject ? doc.toObject() : doc);
  } catch (err) {
    console.error('[library/books POST]', err);
    return E.serverError(res);
  }
});

/* PUT /api/library/books/:id */
router.put('/books/:id', rbac('library', 'update', 'manage'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const existing = await tenantModel('library_books', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Book not found');

    const { data, error } = _validate(BookSchema, req.body);
    if (error) return E.validation(res, error);

    /* Recalculate available when total copies change */
    const onLoan = (existing.copies || 0) - (existing.available || 0);
    const newAvailable = Math.max(0, data.copies - onLoan);

    const doc = await tenantModel('library_books', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { $set: { ...data, available: newAvailable, updatedBy: userId, updatedAt: new Date().toISOString() } },
      { new: true }
    ).lean();
    return ok(res, doc);
  } catch (err) {
    console.error('[library/books PUT]', err);
    return E.serverError(res);
  }
});

/* DELETE /api/library/books/:id */
router.delete('/books/:id', rbac('library', 'delete', 'delete'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;

    /* Block deletion if any copies are on loan */
    const activeLoans = await tenantModel('library_loans', tenantContext(req)).countDocuments({
      schoolId, bookId: req.params.id, status: 'active',
    });
    if (activeLoans > 0) {
      return E.badRequest(res, `Cannot delete — ${activeLoans} copy/copies are currently on loan`);
    }

    const doc = await tenantModel('library_books', tenantContext(req)).findOneAndDelete({ id: req.params.id, schoolId }).lean();
    if (!doc) return E.notFound(res, 'Book not found');
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) {
    console.error('[library/books DELETE]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   LOANS — issue / return
   ══════════════════════════════════════════════════════════════ */

/* GET /api/library/loans */
router.get('/loans', rbac('library', 'read'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);
    const { status, borrowerId, bookId } = req.query;

    const filter = { schoolId };
    /* Only callers with library-issue management access see everyone's
       loans; everyone else (the common case — students/staff checking
       their own borrowing) is scoped to their own records. This is a
       narrowing, not a gate — the rbac() check above already establishes
       baseline library:read access. */
    const canManage = await hasPermission(req, 'library', 'update', 'issue');
    if (!canManage) {
      filter.borrowerId = userId;
    } else {
      if (borrowerId) filter.borrowerId = borrowerId;
    }
    if (status)   filter.status = status;
    if (bookId)   filter.bookId = bookId;

    const [docs, total] = await Promise.all([
      tenantModel('library_loans', tenantContext(req)).find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).select('-__v').lean(),
      tenantModel('library_loans', tenantContext(req)).countDocuments(filter),
    ]);
    return ok(res, docs, paginate(page, limit, total));
  } catch (err) {
    console.error('[library/loans GET]', err);
    return E.serverError(res);
  }
});

/* POST /api/library/loans — issue a book */
router.post('/loans', rbac('library', 'create', 'issue'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const { data, error } = _validate(LoanSchema, req.body);
    if (error) return E.validation(res, error);

    const borrowerFkError = await _checkBorrowerFK(schoolId, tenantContext(req), data);
    if (borrowerFkError) return E.badRequest(res, borrowerFkError);

    const book = await tenantModel('library_books', tenantContext(req)).findOne({ id: data.bookId, schoolId }).lean();
    if (!book) return E.notFound(res, 'Book not found in catalogue');
    if ((book.available ?? 0) < 1) return E.badRequest(res, 'No copies available for this book');

    /* Check borrower does not already have this book on loan */
    const existing = await tenantModel('library_loans', tenantContext(req)).findOne({
      schoolId, bookId: data.bookId, borrowerId: data.borrowerId, status: 'active',
    }).lean();
    if (existing) return E.conflict(res, 'This borrower already has a copy of this book');

    const now = new Date().toISOString();

    // Claim a copy FIRST, atomically, and check the result — this guard is
    // what actually prevents two concurrent issues of the last copy from
    // both succeeding. The `available < 1` check above is only a fast
    // local pre-check for the common (non-racing) case; on its own it did
    // nothing to stop a race, because the loan record used to be created
    // unconditionally in the same Promise.all regardless of whether this
    // update actually matched anything — so a second borrower could end up
    // with an 'active' loan for a copy that was never decremented from
    // `available`, silently desyncing the shelf count from reality.
    const claim = await tenantModel('library_books', tenantContext(req)).updateOne(
      { id: data.bookId, schoolId, available: { $gt: 0 } },
      { $inc: { available: -1 } }
    );
    if (claim.matchedCount === 0) {
      return E.badRequest(res, 'No copies available for this book');
    }

    let loan;
    try {
      loan = await tenantModel('library_loans', tenantContext(req)).create({
        id:            uuidv4(),
        schoolId,
        bookId:        data.bookId,
        bookTitle:     book.title,
        borrowerId:    data.borrowerId,
        borrowerType:  data.borrowerType,
        borrowerName:  data.borrowerName,
        borrowerClass: data.borrowerClass,
        borrowerAdmissionNo: data.borrowerAdmissionNo,
        issuedAt:      now,
        dueDate:       data.dueDate,
        status:        'active',
        fineAmount:    0,
        finePaid:      false,
        createdBy:     userId,
        createdAt:     now,
      });
    } catch (loanErr) {
      // The copy was already claimed above but the loan record failed to
      // write — give the copy back rather than leave `available` short by
      // one with no loan to account for it.
      await tenantModel('library_books', tenantContext(req)).updateOne(
        { id: data.bookId, schoolId }, { $inc: { available: 1 } }
      );
      throw loanErr;
    }
    return created(res, loan.toObject ? loan.toObject() : loan);
  } catch (err) {
    console.error('[library/loans POST]', err);
    return E.serverError(res);
  }
});

/* PATCH /api/library/loans/:id/return — return a book */
router.patch('/loans/:id/return', rbac('library', 'update', 'issue'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const loan = await tenantModel('library_loans', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!loan) return E.notFound(res, 'Loan record not found');
    // Bug fix: this previously required status === 'active' exactly, which
    // meant a loan flipped to 'overdue' by /sync-overdue could never be
    // returned again (blocked with a wrong "already returned" message).
    // Both active and overdue are "still out" states a return can close.
    if (loan.status !== 'active' && loan.status !== 'overdue') {
      return E.badRequest(res, loan.status === 'lost' ? 'This book was marked lost, not returned' : 'This book has already been returned');
    }

    const returnedAt  = new Date().toISOString();
    const today       = new Date();
    const due         = new Date(loan.dueDate + 'T00:00:00');
    const daysOverdue = Math.max(0, Math.floor((today - due) / 86400000));
    const finePerDay  = Number(req.body?.finePerDay ?? 10);   // default 10 currency units/day
    const fineAmount  = daysOverdue * finePerDay;

    // Claim the loan atomically, re-checking the same still-out statuses
    // just read above — this guard is what actually stops two concurrent
    // "Return" clicks (or a double-submit) from both passing the earlier
    // findOne check and both incrementing `available`, inflating the
    // shelf count past the book's real total. Whichever write lands first
    // flips the loan and wins; the other gets null back and is told it's
    // already closed instead of silently double-crediting the book.
    const updated = await tenantModel('library_loans', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId, status: { $in: ['active', 'overdue'] } },
      { $set: {
          status:     'returned',
          returnedAt,
          daysOverdue,
          fineAmount,
          updatedBy:  userId,
          updatedAt:  returnedAt,
        }
      },
      { new: true }
    ).lean();
    if (!updated) {
      return E.badRequest(res, 'This loan was already closed — refresh and check its current status.');
    }

    await tenantModel('library_books', tenantContext(req)).updateOne(
      { id: loan.bookId, schoolId },
      { $inc: { available: 1 } }
    );
    return ok(res, updated);
  } catch (err) {
    console.error('[library/loans PATCH return]', err);
    return E.serverError(res);
  }
});

/* PATCH /api/library/loans/:id/lost — mark a book lost (permanent, unlike a return) */
router.patch('/loans/:id/lost', rbac('library', 'update', 'issue'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;

    const loan = await tenantModel('library_loans', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!loan) return E.notFound(res, 'Loan record not found');
    if (loan.status !== 'active' && loan.status !== 'overdue') {
      return E.badRequest(res, 'Only a currently-out loan can be marked lost');
    }

    const lostAt = new Date().toISOString();

    // Claim the loan atomically, re-checking the same still-out statuses
    // just read above — without this, two concurrent "Mark Lost" clicks
    // (or one for /return racing one for /lost) could both pass the
    // earlier findOne check and both decrement `copies`, double-counting
    // a single physical loss.
    const updated = await tenantModel('library_loans', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId, status: { $in: ['active', 'overdue'] } },
      { $set: { status: 'lost', lostAt, updatedBy: userId, updatedAt: lostAt } },
      { new: true }
    ).lean();
    if (!updated) {
      return E.badRequest(res, 'This loan was already closed — refresh and check its current status.');
    }

    /* Unlike a return, `available` is never restored — the copy that
       left the shelf is gone. `copies` is also decremented so the
       book's total inventory count reflects the permanent loss,
       rather than only ever looking "checked out" forever. */
    await tenantModel('library_books', tenantContext(req)).updateOne(
      { id: loan.bookId, schoolId, copies: { $gt: 0 } },
      { $inc: { copies: -1 } }
    );
    return ok(res, updated);
  } catch (err) {
    console.error('[library/loans PATCH lost]', err);
    return E.serverError(res);
  }
});

/* ── Overdue sync — mark active loans past their due date as overdue */
router.post('/loans/sync-overdue', rbac('library', 'update', 'issue'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;

    const today = new Date().toISOString().slice(0, 10);
    const result = await tenantModel('library_loans', tenantContext(req)).updateMany(
      { schoolId, status: 'active', dueDate: { $lt: today } },
      { $set: { status: 'overdue' } }
    );
    return ok(res, { markedOverdue: result.modifiedCount });
  } catch (err) {
    console.error('[library/loans/sync-overdue POST]', err);
    return E.serverError(res);
  }
});

/* ── Summary ─────────────────────────────────────────────────── */
router.get('/summary', rbac('library', 'read', 'reports'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;

    const today = new Date().toISOString().slice(0, 10);

    const [bookStats, loanStats] = await Promise.all([
      tenantModel('library_books', tenantContext(req)).aggregate([
        { $match: { schoolId } },
        { $group: {
            _id:       null,
            totalBooks:  { $sum: 1 },
            totalCopies: { $sum: '$copies' },
            available:   { $sum: '$available' },
        }},
      ]),
      tenantModel('library_loans', tenantContext(req)).aggregate([
        { $match: { schoolId } },
        { $group: {
            _id:      null,
            active:   { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
            overdue:  { $sum: { $cond: [{ $in: ['$status', ['overdue']] }, 1, 0] } },
            totalFines: { $sum: { $cond: [{ $ne: ['$finePaid', true] }, '$fineAmount', 0] } },
        }},
      ]),
    ]);

    /* Also count active loans past due date (not yet marked overdue via sync) */
    const overdueCount = await tenantModel('library_loans', tenantContext(req)).countDocuments({
      schoolId, status: { $in: ['active', 'overdue'] }, dueDate: { $lt: today },
    });

    const bs = bookStats[0] ?? { totalBooks: 0, totalCopies: 0, available: 0 };
    const ls = loanStats[0] ?? { active: 0, overdue: 0, totalFines: 0 };

    return ok(res, {
      totalBooks:    bs.totalBooks,
      totalCopies:   bs.totalCopies,
      available:     bs.available,
      onLoan:        bs.totalCopies - bs.available,
      activeLoans:   ls.active,
      overdueLoans:  overdueCount,
      unpaidFines:   ls.totalFines,
    });
  } catch (err) {
    console.error('[library/summary GET]', err);
    return E.serverError(res);
  }
});

module.exports = router;
