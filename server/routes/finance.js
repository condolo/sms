/* ============================================================
   Msingi — /api/finance  (Invoices + Payments)
   Server-side RBAC + plan gating (premium)
   All financial calculations done server-side.
   Server generates invoice/receipt numbers via atomic counter.
   ============================================================ */
const express = require('express');
const { z }   = require('zod');
const { patchOf } = require('../utils/zod-patch');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware }               = require('../middleware/auth');
const { moduleGate }     = require('../middleware/module-gate');
const { rbac }                         = require('../middleware/rbac');
const { planGate }                     = require('../middleware/plan');
const { _model }                       = require('../utils/model');
const { tenantModel, tenantContext }   = require('../utils/tenant-model');
const { nextInvoiceNumber, nextReceiptNumber } = require('../utils/counters');
const { ok, created, fail, paginate, parsePagination, E, strParam } = require('../utils/response');
const { applyOptimisticLock } = require('../utils/optimistic-lock');
const AuditService = require('../services/audit');
const { notifyGuardiansForStudents } = require('../utils/notify-students');
const email = require('../utils/email');
const { resolveAcademicPeriod: _resolveAcademicPeriod } = require('../utils/academic-period');
const { isYearArchived } = require('../utils/archival');
const { buildTermLines } = require('../utils/term-billing');
const { explicitSub } = require('../middleware/explicit-sub');
const { learnerTypesEnabled, paysStructure } = require('../utils/learner-type');
const { getRate } = require('../utils/learner-rates');
const PartTime = require('../utils/part-time-billing');
const { usableAccount } = require('../utils/money-accounts');
const { earlyDiscountFor } = require('../utils/early-discount');
const { versionOf, sumOf, together: _together } = require('../utils/invoice-settle');
const { OWED, COLLECTED, METHODS, isPaidAt: _isPaidAt, storedPaidAt, STANDING } = require('../utils/payment-rules');

const router = express.Router();
const PLAN   = planGate('finance');
const MODGATE = moduleGate('finance');

/* ── Helpers ────────────────────────────────────────────────── */
// _round/_calcInvoiceTotals moved to utils/invoice-math.js (2026-09) so
// utils/admission-billing.js can reuse the exact same totals math for an
// enrollment-triggered draft invoice — one implementation, not two.
const { round: _round, calcInvoiceTotals: _calcInvoiceTotals } = require('../utils/invoice-math');

/**
 * Recalculate balance due on an invoice given existing payments.
 */
function _calcBalance(invoiceTotal, payments = []) {
  const paid    = _round(payments.reduce((s, p) => s + (p.amount || 0), 0));
  const balance = _round(invoiceTotal - paid);
  return { paid, balance, status: balance <= 0 ? 'paid' : (paid > 0 ? 'partial' : 'unpaid') };
}

/* ── Validation schemas ─────────────────────────────────────── */
const LineItemSchema = z.object({
  description: z.string().min(1).max(200),
  quantity:    z.number().positive().default(1),
  unitPrice:   z.number().min(0),
  feeType:     z.string().optional(),    // 'tuition', 'uniform', 'trip', etc.
  // 2026-09: snapshotted from the matching fee-type catalogue entry at the
  // moment the line item is added (see FeeTypeSchema.refundable below) —
  // a deposit like Caution Money isn't ordinary revenue. Not itself a
  // refund workflow; just keeps the distinction visible on the invoice
  // for whenever Finance needs it.
  refundable:  z.boolean().optional(),
});

const InvoiceCreateSchema = z.object({
  studentId:   z.string().min(1),
  title:       z.string().min(1).max(200).default('School Fee Invoice'),
  dueDate:     z.string().optional(),
  academicYearId: z.string().optional(),
  termId:      z.string().optional(),
  lineItems:   z.array(LineItemSchema).min(1),
  discountPct: z.number().min(0).max(100).default(0),
  taxPct:      z.number().min(0).max(100).default(0),
  currency:    z.string().length(3).optional(),
  notes:       z.string().max(1000).optional(),
});

const PaymentCreateSchema = z.object({
  invoiceId:    z.string().min(1),
  amount:       z.number().positive(),
  method:       z.enum(METHODS),
  mpesaCode:    z.string().max(20).optional(),
  paidAt:       z.string().refine(_isPaidAt, 'Enter a real date that is not in the future').optional(), // a day, or a full ISO time; defaults to now
  reference:    z.string().max(100).optional(),
  notes:        z.string().max(500).optional(),
  accountId:    z.string().max(60).optional(), // which money account it went into (Finance → Accounts); left out = the method's own
  // The balance the person saw when they entered this. Checked, never stored.
  seenBalance:  z.number().optional(),
});

/* Someone else changed this invoice since the person last saw it. Nothing is
   written; the screen reloads it and the person decides again. */
const _changed = (res, message) => fail(res, 'INVOICE_CHANGED', message, 409);

function _validate(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) return { error: r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) };
  return { data: r.data };
}

/* ══════════════════════════════════════════════════════════════
   INVOICES
   ══════════════════════════════════════════════════════════════ */

/* ── GET /api/finance/invoices ───────────────────────────────── */
router.get('/invoices', authMiddleware, PLAN, MODGATE, rbac('finance', 'read', 'invoices'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };
    const _sid = strParam(req.query.studentId);
    const _st  = strParam(req.query.status);
    const _ay  = strParam(req.query.academicYearId);
    const _tid = strParam(req.query.termId);
    if (_sid) filter.studentId    = _sid;
    if (_st) {
      // 'overdue' is not a stored status. It means an unpaid or partly paid
      // invoice whose due date is before today (school's local day). Stored
      // statuses are matched as they are.
      const statuses = _st.split(',').filter(Boolean);
      const wantsOverdue = statuses.includes('overdue');
      const plain = statuses.filter(s => s !== 'overdue');
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' });
      const overdueClause = { status: { $in: ['unpaid', 'partial'] }, dueDate: { $ne: null, $lt: today } };
      let cond;
      if (wantsOverdue) cond = plain.length ? { $or: [{ status: { $in: plain } }, overdueClause] } : overdueClause;
      else cond = plain.length === 1 ? { status: plain[0] } : { status: { $in: plain } };
      filter.$and = [...(filter.$and || []), cond];
    }
    if (_ay)  filter.academicYearId = _ay;
    if (_tid) filter.termId       = _tid;

    if (req.query.search) {
      const rx = new RegExp(req.query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ invoiceNumber: rx }, { title: rx }, { studentName: rx }];
    }

    const Invoices = tenantModel('invoices', tenantContext(req));
    const [docs, total] = await Promise.all([
      // `_id` is part of the sort so the order is total. Rows sharing a sort
      // value otherwise have no defined order between one skip/limit query and
      // the next, so page 2 repeats page 1's rows and drops others — invoice
      // createdAt ties by the millisecond for anything written in one batch
      // (bulk fee-structure generate, a re-seed). Same reason on GET /payments.
      Invoices.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).select('-__v').lean(),
      Invoices.countDocuments(filter)
    ]);

    return ok(res, docs, paginate(page, limit, total));
  } catch (err) {
    console.error('[finance GET /invoices]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/finance/invoices/:id ───────────────────────────── */
router.get('/invoices/:id', authMiddleware, PLAN, MODGATE, rbac('finance', 'read', 'invoices'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const Invoices = tenantModel('invoices', tenantContext(req));
    const doc = await Invoices.findOne({ id: req.params.id, schoolId }).select('-__v').lean();
    if (!doc) return E.notFound(res, 'Invoice not found');
    return ok(res, doc);
  } catch (err) {
    console.error('[finance GET /invoices/:id]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/finance/invoices ─ Create invoice ────────────── */
router.post('/invoices', authMiddleware, PLAN, MODGATE, rbac('finance', 'create', 'create_invoice'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(InvoiceCreateSchema, req.body);
    if (error) return E.validation(res, error);

    const period = await _resolveAcademicPeriod(schoolId, tenantContext(req), { academicYearId: data.academicYearId, termId: data.termId });
    if (period.error) return E.badRequest(res, period.error);
    data.academicYearId = period.academicYearId;
    data.termId          = period.termId;

    // Server-side financial calculations — client totals are ignored
    const totals        = _calcInvoiceTotals(data.lineItems, data.discountPct, data.taxPct);

    // Hoisted above the number draw because nextInvoiceNumber probes this
    // collection — a drifted invoice counter otherwise hands out a number an
    // existing invoice already holds. See POST /payments for the same reason.
    const Invoices = tenantModel('invoices', tenantContext(req));
    const invoiceNumber = await nextInvoiceNumber(schoolId,
      (num) => Invoices.exists({ schoolId, invoiceNumber: num }).then(hit => hit !== null));

    // Use school's currency if client didn't specify — never default to GBP
    if (!data.currency) {
      const school = await _model('schools').findOne({ id: schoolId }, { currency: 1 }).lean();
      data.currency = school?.currency || 'KES';
    }

    const doc = await Invoices.create({
      ...data,
      id:            uuidv4(),
      schoolId,
      invoiceNumber,
      ...totals,
      amountPaid:    0,
      balance:       totals.total,
      status:        'unpaid',
      createdBy:     userId,
      updatedBy:     userId,
    });

    AuditService.log({ action: 'finance.invoice_created', actor: req.jwtUser, schoolId, target: { type: 'invoice', id: doc.id, label: invoiceNumber }, details: { studentId: data.studentId, total: totals.total, currency: data.currency }, req });
    _notifyInvoiceCreated(req, doc.toObject ? doc.toObject() : doc).catch(err => console.error('[finance/invoices notify]', err));
    return created(res, doc.toObject ? doc.toObject() : doc);
  } catch (err) {
    console.error('[finance POST /invoices]', err);
    return E.serverError(res);
  }
});

/* ── PUT /api/finance/invoices/:id ─ Update invoice ─────────── */
router.put('/invoices/:id', authMiddleware, PLAN, MODGATE, rbac('finance', 'update', 'create_invoice'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(patchOf(InvoiceCreateSchema).extend({ _v: z.number().int().min(0).optional() }), req.body);
    if (error) return E.validation(res, error);
    const seenVersion = data._v;
    delete data._v;

    // Re-calculate totals if line items / discounts changed
    const Invoices  = tenantModel('invoices', tenantContext(req));
    const existing  = await Invoices.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Invoice not found');

    if (existing.status === 'paid') {
      return E.badRequest(res, 'Cannot edit a fully paid invoice');
    }
    if (existing.status === 'voided') {
      return E.badRequest(res, 'Cannot edit a voided invoice');
    }

    // Block ANY edit to an invoice whose year is already archived — not just
    // one that tries to change academicYearId/termId. Academic Year & Term
    // Dependency Map, finding #5: finance never checked archival at all;
    // this specific check is unconditional because _resolveAcademicPeriod
    // below only runs when the request is explicitly touching the period
    // fields, which would have missed an edit (e.g. adjusting line items)
    // to an invoice that's already sitting in a locked year.
    if (await isYearArchived(schoolId, existing.academicYearId)) {
      return E.badRequest(res, `Academic year is locked — this invoice cannot be edited.`);
    }

    if (data.academicYearId !== undefined || data.termId !== undefined) {
      const period = await _resolveAcademicPeriod(schoolId, tenantContext(req), {
        academicYearId: data.academicYearId !== undefined ? data.academicYearId : existing.academicYearId,
        termId:         data.termId         !== undefined ? data.termId         : existing.termId,
      });
      if (period.error) return E.badRequest(res, period.error);
      data.academicYearId = period.academicYearId;
      data.termId          = period.termId;
    }

    const lineItems  = data.lineItems  || existing.lineItems;
    const discountPct = data.discountPct !== undefined ? data.discountPct : existing.discountPct;
    const taxPct      = data.taxPct     !== undefined ? data.taxPct     : existing.taxPct;
    const totals      = _calcInvoiceTotals(lineItems, discountPct, taxPct);

    // Recalculate balance from stored payments
    const Payments  = tenantModel('payments', tenantContext(req));
    const payments  = await Payments.find({ invoiceId: req.params.id, schoolId }).lean();
    const bal       = _calcBalance(totals.total, payments);

    // Written only over the version the caller saw (or, failing that, the one just
    // read), so a payment or another edit landing meanwhile is never undone.
    const { doc } = await applyOptimisticLock(
      Invoices,
      { id: req.params.id, schoolId, ...(seenVersion !== undefined ? { _v: seenVersion } : versionOf(existing)) },
      { ...data, ...totals, amountPaid: bal.paid, balance: bal.balance, status: existing.status === 'draft' ? 'draft' : bal.status, updatedBy: userId }
    );
    if (!doc) return _changed(res, 'This invoice was changed by someone else. Refresh to see it, then make your change again.');
    AuditService.log({ action: 'finance.invoice_updated', actor: req.jwtUser, schoolId, target: { type: 'invoice', id: req.params.id }, details: { total: doc.total }, req });
    return ok(res, doc);
  } catch (err) {
    console.error('[finance PUT /invoices/:id]', err);
    return E.serverError(res);
  }
});

/* ── DELETE /api/finance/invoices/:id ─ Void invoice ────────── */
router.delete('/invoices/:id', authMiddleware, PLAN, MODGATE, rbac('finance', 'delete', 'void_invoice'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const Invoices = tenantModel('invoices', tenantContext(req));
    const doc      = await Invoices.findOne({ id: req.params.id, schoolId }).lean();
    if (!doc) return E.notFound(res, 'Invoice not found');

    if (doc.status === 'paid') {
      return E.badRequest(res, 'This invoice is fully paid. Reverse or refund its payment under Payments first, then void it.');
    }
    if (doc.status === 'voided') return E.badRequest(res, 'This invoice is already voided');

    // What the person was looking at when they pressed Void.
    const seenPaid = req.body?.seenPaid;
    if (typeof seenPaid === 'number' && _round(seenPaid) !== _round(doc.amountPaid || 0)) {
      return _changed(res, 'A payment was recorded on this invoice after you opened the list, so it was not voided. Check it, then decide.');
    }

    // Academic Year & Term Dependency Map, finding #5.
    if (await isYearArchived(schoolId, doc.academicYearId)) {
      return E.badRequest(res, `Academic year is locked — this invoice cannot be voided.`);
    }

    const voided = await Invoices.findOneAndUpdate(
      { id: req.params.id, schoolId, ...versionOf(doc) },
      { $set: { status: 'voided', voidedAt: new Date().toISOString(), voidedBy: userId },
        // A voided part-time invoice no longer blocks its period from being billed again.
        $unset: { partTimeKey: '' }, $inc: { _v: 1 } }
    ).lean();
    if (!voided) return _changed(res, 'Someone else changed this invoice at the same moment, so it was not voided. Check it, then decide.');

    AuditService.log({ action: 'finance.invoice_voided', actor: req.jwtUser, schoolId, target: { type: 'invoice', id: req.params.id, label: doc.invoiceNumber }, details: { studentId: doc.studentId, total: doc.total }, req });
    return ok(res, { id: req.params.id, voided: true });
  } catch (err) {
    console.error('[finance DELETE /invoices/:id]', err);
    return E.serverError(res);
  }
});

/* ── PATCH /api/finance/invoices/:id/issue ─ Draft → issued ───
   The only exit from 'draft' — see utils/admission-billing.js, which
   is the only thing that ever creates a 'draft' invoice today (an
   enrollment-triggered admission package, held for Finance to review
   before a parent ever sees it). Once issued it behaves exactly like
   any other invoice generated the normal way — same 'unpaid' status,
   same reminder/overdue cron eligibility. */
router.patch('/invoices/:id/issue', authMiddleware, PLAN, MODGATE, rbac('finance', 'update', 'create_invoice'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const Invoices = tenantModel('invoices', tenantContext(req));
    const doc = await Invoices.findOne({ id: req.params.id, schoolId }).lean();
    if (!doc) return E.notFound(res, 'Invoice not found');
    if (doc.status !== 'draft') return E.badRequest(res, `Only a draft invoice can be issued (this one is "${doc.status}")`);

    const updated = await Invoices.findOneAndUpdate(
      { id: req.params.id, schoolId, status: 'draft', ...versionOf(doc) },
      { $set: { status: 'unpaid', issuedAt: new Date().toISOString(), issuedBy: userId }, $inc: { _v: 1 } },
      { new: true }
    ).lean();
    if (!updated) return _changed(res, 'Someone else issued or changed this invoice at the same moment. Check it, then decide.');

    AuditService.log({ action: 'finance.invoice_issued', actor: req.jwtUser, schoolId, target: { type: 'invoice', id: req.params.id, label: doc.invoiceNumber }, details: { studentId: doc.studentId, total: doc.total }, req });
    _notifyInvoiceCreated(req, updated).catch(err => console.error('[finance/invoices issue notify]', err));
    return ok(res, updated);
  } catch (err) {
    console.error('[finance PATCH /invoices/:id/issue]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   PAYMENTS
   ══════════════════════════════════════════════════════════════ */

/* ── GET /api/finance/payments ───────────────────────────────── */
router.get('/payments', authMiddleware, PLAN, MODGATE, rbac('finance', 'read', 'payments'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };
    if (req.query.invoiceId)  filter.invoiceId  = req.query.invoiceId;
    if (req.query.studentId)  filter.studentId  = req.query.studentId;
    if (req.query.method)     filter.method     = req.query.method;

    if (req.query.dateFrom || req.query.dateTo) {
      filter.paidAt = {};
      if (req.query.dateFrom) filter.paidAt.$gte = req.query.dateFrom;
      if (req.query.dateTo)   filter.paidAt.$lte = `${String(req.query.dateTo).slice(0, 10)}T23:59:59.999Z`; // the whole of that day
    }

    if (req.query.search) {
      const rx = new RegExp(req.query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ receiptNumber: rx }, { reference: rx }];
    }

    const Payments = tenantModel('payments', tenantContext(req));
    const [docs, total] = await Promise.all([
      // `_id` makes the order total — see the same tiebreaker on GET /invoices.
      // Without it, the receipts tied on a missing paidAt have no defined order
      // between one skip/limit query and the next.
      Payments.find(filter).sort({ paidAt: -1, _id: -1 }).skip(skip).limit(limit).select('-__v').lean(),
      Payments.countDocuments(filter)
    ]);

    return ok(res, docs, paginate(page, limit, total));
  } catch (err) {
    console.error('[finance GET /payments]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/finance/payments ─ Record payment ────────────── */
router.post('/payments', authMiddleware, PLAN, MODGATE, rbac('finance', 'create', 'record_payment'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(PaymentCreateSchema, req.body);
    if (error) return E.validation(res, error);

    if (data.accountId && !await usableAccount(tenantContext(req), data.accountId)) {
      return E.validation(res, [{ field: 'accountId', message: 'Choose one of the accounts in use' }]);
    }

    // Load the invoice and verify it belongs to this school
    const Invoices = tenantModel('invoices', tenantContext(req));
    const invoice  = await Invoices.findOne({ id: data.invoiceId, schoolId }).lean();
    if (!invoice) return E.notFound(res, 'Invoice not found');
    if (invoice.status === 'voided') return E.badRequest(res, 'Cannot record payment on a voided invoice');
    if (invoice.status === 'draft') return E.badRequest(res, 'This invoice is still a draft — issue it first (PATCH /invoices/:id/issue) before recording a payment');

    // Academic Year & Term Dependency Map, finding #5. Payments carry no
    // academicYearId of their own — scoped via the invoice they belong to.
    if (await isYearArchived(schoolId, invoice.academicYearId)) {
      return E.badRequest(res, `Academic year is locked — a payment cannot be recorded against this invoice.`);
    }

    // Two people recording the same money: the second one's screen still shows
    // the old balance. Tell them instead of adding it twice.
    const { seenBalance } = data;
    delete data.seenBalance;
    if (seenBalance !== undefined && _round(seenBalance) !== _round(invoice.balance ?? 0)) {
      return _changed(res, 'This invoice changed after you opened it, most likely because someone else recorded a payment. Nothing was recorded. Check the new balance before you continue.');
    }

    const effectivePaidAt = storedPaidAt(data.paidAt);

    // Early Payment discount — stamped onto the invoice at generation time
    // (see POST /fee-structures/:id/generate) as "eligible if paid by X",
    // never yet applied. Whether a family actually qualifies is only known
    // once a real payment lands, so this is the one place it's resolved —
    // applied AT MOST ONCE (it is written together with the payment, over the
    // invoice version read above; a refused payment leaves no discount), and only
    // if it's genuinely higher than whatever auto-discount already sits on
    // the invoice, matching the "only one discount, highest wins" rule the
    // rest of _resolveAutoDiscounts() already follows.
    // Term-billing invoices are earlyPaymentManual: the bursar confirms early
    // payment (POST /invoices/:id/early-payment/confirm), so a payment alone
    // never applies it. Fee-structure invoices keep the automatic rule.
    const discount = earlyDiscountFor(invoice, effectivePaidAt);
    if (discount) {
      Object.assign(invoice, discount, { balance: _round(discount.total - (invoice.amountPaid || 0)) });
    }

    // Validate payment amount doesn't exceed outstanding balance
    const maxPayable = _round(invoice.balance || (invoice.total - (invoice.amountPaid || 0)));
    if (_round(data.amount) > _round(maxPayable + 0.01)) { // 1p tolerance for rounding
      return E.badRequest(res, `Payment amount (${data.amount}) exceeds outstanding balance (${maxPayable})`);
    }

    const Payments = tenantModel('payments', tenantContext(req));
    // Skip numbers this school's ledger already holds. The receipt counter only
    // advances when a payment is filed through here, so seeded, imported and
    // hand-numbered receipts leave it behind — it then hands out a number an
    // existing receipt carries, and nothing at the DB layer catches it.
    const receiptNumber = await nextReceiptNumber(
      schoolId,
      (num) => Payments.exists({ schoolId, receiptNumber: num }).then(hit => hit !== null)
    );

    // Server-side resolve, never trust the client — payments never carried
    // a denormalized studentName at all, which is why PaymentsTab.jsx and
    // the payment-received email both fall back to showing the raw
    // studentId. Prefer the invoice's own studentName (set on bulk
    // fee-structure-generated invoices) and fall back to a direct student
    // lookup for manually-created invoices, which don't set it.
    let studentName = invoice.studentName;
    if (!studentName) {
      const student = await tenantModel('students', tenantContext(req))
        .findOne({ id: invoice.studentId, schoolId }).select('firstName lastName').lean();
      if (student) studentName = `${student.firstName} ${student.lastName}`.trim();
    }

    const onFile = sumOf(await Payments.find({ invoiceId: data.invoiceId, schoolId }).lean());
    const bal    = _calcBalance(invoice.total, [{ amount: onFile }, { amount: data.amount }]);
    if (bal.balance < -0.01) {
      return E.badRequest(res, `Payment would cause an overpayment. Current outstanding balance is ${_round(invoice.total - onFile)}. Please refresh and try again.`);
    }

    // The new balance, any discount and the payment are saved together or not at
    // all, and only over the invoice version read above. Of two people paying (or
    // paying and voiding) at the same moment, one succeeds and the other is told.
    const payment = await _together(async session => {
      const claimed = await Invoices.findOneAndUpdate(
        { id: data.invoiceId, schoolId, ...versionOf(invoice) },
        { $set: { ...discount, amountPaid: bal.paid, balance: bal.balance, status: bal.status, updatedBy: userId }, $inc: { _v: 1 } },
        { new: true, session }
      ).lean();
      if (!claimed) return null;
      const [row] = await Payments.create([{
        ...data,
        id:            uuidv4(),
        schoolId,
        studentId:     invoice.studentId,
        studentName,
        receiptNumber,
        paidAt:        effectivePaidAt,
        recordedBy:    userId,
        createdBy:     userId,
      }], { session });
      return row;
    });
    if (!payment) {
      return _changed(res, 'Someone else changed this invoice at the same moment. Nothing was recorded. Check the new balance before you continue.');
    }

    if (discount) {
      AuditService.log({
        action: 'finance.early_payment_discount_applied', actor: req.jwtUser, schoolId,
        target: { type: 'invoice', id: invoice.id, label: invoice.invoiceNumber },
        details: { discountPct: discount.discountPct, newTotal: discount.total }, req,
      });
    }
    AuditService.log({ action: 'finance.payment_recorded', actor: req.jwtUser, schoolId, target: { type: 'payment', id: payment.id, label: receiptNumber }, details: { invoiceId: data.invoiceId, amount: data.amount, method: data.method, invoiceStatus: bal.status }, req });
    _notifyPaymentReceived(req, payment.toObject ? payment.toObject() : payment, { currency: invoice.currency, balance: bal.balance }).catch(err => console.error('[finance/payments notify]', err));
    return created(res, {
      payment: payment.toObject ? payment.toObject() : payment,
      invoiceStatus:  bal.status,
      invoiceBalance: bal.balance,
    });
  } catch (err) {
    console.error('[finance POST /payments]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   FEE TYPES — school-configurable catalogue for invoice line items'
   `feeType` (Tuition/Transport/Lunch/Library/Online Subscription/…).
   Mirrors hr.js's payroll_config allowance/deduction type catalogue
   pattern exactly: one doc per school, merged over hardcoded
   defaults, upsert-on-save. LineItemSchema.feeType stays a free string
   (an invoice predates this catalogue existing, and a one-off line
   item shouldn't be blocked by it) — this is the picker source for
   the UI, not a hard FK constraint.
   ══════════════════════════════════════════════════════════════ */
const DEFAULT_FEE_TYPES = [
  { key: 'tuition',          label: 'Tuition Fees' },
  { key: 'admission',        label: 'Admission Fee' },
  { key: 'caution',          label: 'Caution Money', refundable: true },
  { key: 'transport',        label: 'Transport' },
  { key: 'lunch',            label: 'Lunch' },
  { key: 'library',          label: 'Library' },
  { key: 'online_subscription', label: 'Online Subscription' },
  { key: 'uniform',          label: 'Uniform' },
  { key: 'trip',             label: 'Trip / Excursion' },
  { key: 'ambulance',        label: 'Ambulance Cover' },
  { key: 'extracurricular',  label: 'Extra-Curricular' },
  { key: 'swimming',         label: 'Swimming' },
  { key: 'digital_learning', label: 'Digital Learning' },
  { key: 'hymn_book',        label: 'Hymn Book' },
  { key: 'reading_diary',    label: 'Reading Diary' },
  { key: 'workbook',         label: 'Workbook' },
  { key: 'other',            label: 'Other' },
];

const FeeTypeSchema = z.object({
  key:   z.string().min(1).max(50).regex(/^[a-z][a-z0-9_]*$/, 'key must be lowercase, start with a letter'),
  label: z.string().min(1).max(100),
  // 2026-09: Caution Money-style deposits get refunded, not recognized as
  // revenue — see LineItemSchema.refundable above, which snapshots this.
  refundable: z.boolean().optional().default(false),
});
const FeeConfigSchema = z.object({
  feeTypes: z.array(FeeTypeSchema).max(40).optional(),
});
function _mergeFeeConfig(saved) {
  return { feeTypes: saved?.feeTypes ?? DEFAULT_FEE_TYPES };
}

/* GET /api/finance/fee-config */
router.get('/fee-config', authMiddleware, PLAN, MODGATE, rbac('finance', 'read', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const saved = await tenantModel('fee_config', tenantContext(req)).findOne({ schoolId }).lean();
    return ok(res, _mergeFeeConfig(saved));
  } catch (err) {
    console.error('[finance GET /fee-config]', err);
    return E.serverError(res);
  }
});

/* PUT /api/finance/fee-config */
router.put('/fee-config', authMiddleware, PLAN, MODGATE, rbac('finance', 'update', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(FeeConfigSchema, req.body);
    if (error) return E.validation(res, error);

    if (data.feeTypes) {
      const keys = data.feeTypes.map(t => t.key);
      if (new Set(keys).size !== keys.length) return E.badRequest(res, 'feeTypes contains duplicate keys');
    }

    const doc = await tenantModel('fee_config', tenantContext(req)).findOneAndUpdate(
      { schoolId },
      { $set: { ...data, schoolId, updatedBy: userId, updatedAt: new Date().toISOString() } },
      { new: true, upsert: true, runValidators: false }
    ).lean();
    return ok(res, _mergeFeeConfig(doc));
  } catch (err) {
    console.error('[finance PUT /fee-config]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   INVOICE REMINDER CONFIG — school-configurable schedule for
   invoice-overdue-cron.js: a reminder N days before the due date,
   one on the due date itself, then recurring every N days after.
   Same one-doc-per-school / merged-over-defaults shape as fee_config.
   ══════════════════════════════════════════════════════════════ */
const DEFAULT_INVOICE_REMINDER_CONFIG = {
  enabled:              true,
  beforeDueDays:        3,     // 0 disables the pre-due reminder
  onDueDate:            true,
  afterDueIntervalDays: 4,     // 0 disables recurring post-due reminders
  includeTermBilling:   false, // term invoices get reminders only if the school opts in
};
const InvoiceReminderConfigSchema = z.object({
  enabled:              z.boolean().optional(),
  beforeDueDays:        z.number().int().min(0).max(30).optional(),
  onDueDate:            z.boolean().optional(),
  afterDueIntervalDays: z.number().int().min(0).max(30).optional(),
  includeTermBilling:   z.boolean().optional(),
});
function _mergeInvoiceReminderConfig(saved) {
  return {
    enabled:              saved?.enabled              ?? DEFAULT_INVOICE_REMINDER_CONFIG.enabled,
    beforeDueDays:        saved?.beforeDueDays         ?? DEFAULT_INVOICE_REMINDER_CONFIG.beforeDueDays,
    onDueDate:            saved?.onDueDate             ?? DEFAULT_INVOICE_REMINDER_CONFIG.onDueDate,
    afterDueIntervalDays: saved?.afterDueIntervalDays  ?? DEFAULT_INVOICE_REMINDER_CONFIG.afterDueIntervalDays,
    includeTermBilling:   saved?.includeTermBilling    ?? DEFAULT_INVOICE_REMINDER_CONFIG.includeTermBilling,
  };
}

/* GET /api/finance/invoice-reminder-config */
router.get('/invoice-reminder-config', authMiddleware, PLAN, MODGATE, rbac('finance', 'read', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const saved = await tenantModel('invoice_reminder_config', tenantContext(req)).findOne({ schoolId }).lean();
    return ok(res, _mergeInvoiceReminderConfig(saved));
  } catch (err) {
    console.error('[finance GET /invoice-reminder-config]', err);
    return E.serverError(res);
  }
});

/* PUT /api/finance/invoice-reminder-config */
router.put('/invoice-reminder-config', authMiddleware, PLAN, MODGATE, rbac('finance', 'update', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(InvoiceReminderConfigSchema, req.body);
    if (error) return E.validation(res, error);

    const doc = await tenantModel('invoice_reminder_config', tenantContext(req)).findOneAndUpdate(
      { schoolId },
      { $set: { ...data, schoolId, updatedBy: userId, updatedAt: new Date().toISOString() } },
      { new: true, upsert: true, runValidators: false }
    ).lean();
    return ok(res, _mergeInvoiceReminderConfig(doc));
  } catch (err) {
    console.error('[finance PUT /invoice-reminder-config]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   FEE STRUCTURES — define standard fees per class/section/students
   ══════════════════════════════════════════════════════════════ */
const FeeStructureSchema = z.object({
  name:        z.string().min(1).max(200),
  description: z.string().max(500).optional(),
  academicYearId: z.string().optional(),
  termId:      z.string().optional(),
  // scopeType selects which of the id lists below actually targets
  // students; omitted defaults to 'classes' when classIds is present
  // (pre-existing structures created before scopeType existed) or
  // 'all' otherwise — see _resolveScopeStudents().
  scopeType:   z.enum(['all', 'classes', 'sections', 'students']).optional(),
  classIds:    z.array(z.string()).optional(),
  sectionIds:  z.array(z.string()).optional(),
  studentIds:  z.array(z.string()).optional(),
  // Who pays, within that scope (v5.322.0): only regular or only part-time
  // learners. Missing = everyone, which is what every earlier structure is.
  // Not applied to a hand-picked list of students.
  appliesToLearners: z.enum(['all', 'regular', 'part_time']).optional(),
  lineItems:   z.array(LineItemSchema).min(1),
  dueDate:     z.string().optional(),
  notes:       z.string().max(500).optional(),
  // 2026-09: the school's "admission package" (Admission Fee, Caution
  // Money, Ambulance Cover, …) as ONE fee structure that fires
  // automatically the moment a new student is enrolled — see
  // utils/admission-billing.js, called from admissions.js's /:id/enroll.
  // Deliberately limited to scopeType 'all': a single newly-enrolled
  // student's class/section/individual-list membership isn't resolved
  // here, only whether the school wants every admission billed this way.
  // A structure with autoGenerateOnEnroll: true on any other scopeType
  // is simply never picked up by the enroll hook (client disables the
  // checkbox outside scope 'all' to avoid that silent no-op).
  autoGenerateOnEnroll: z.boolean().optional().default(false),
});

/* Resolves which students a fee structure's scope actually targets —
   the single place this logic lives, so /generate (and any future
   caller, e.g. a "how many students would this apply to" preview)
   never re-derive it differently. */
async function _resolveScopeStudents(Students, schoolId, fs, ctx) {
  const scopeType = fs.scopeType || (fs.classIds?.length ? 'classes' : 'all');
  const filter = { schoolId, status: 'active' };
  if (scopeType === 'classes' && fs.classIds?.length) {
    filter.classId = { $in: fs.classIds };
  }
  if (scopeType === 'sections' && fs.sectionIds?.length) {
    // Students carry no direct section field — section membership is always
    // derived via their class's `sectionKey` (same as students.js's own
    // ?sectionKey filter). fs.sectionIds holds section `key`s, not section
    // doc ids.
    const sectionClassIds = await tenantModel('classes', ctx)
      .find({ schoolId, sectionKey: { $in: fs.sectionIds } })
      .select('id').lean()
      .then(docs => docs.flatMap(d => [d.id, String(d._id)].filter(Boolean)));
    if (sectionClassIds.length === 0) return [];
    filter.classId = { $in: sectionClassIds };
  }
  if (scopeType === 'students' && fs.studentIds?.length) {
    return Students.find({ schoolId, status: 'active', id: { $in: fs.studentIds } }).lean();
  }
  const students = await Students.find(filter).lean();
  return students.filter(s => paysStructure(fs, s));
}

/* ══════════════════════════════════════════════════════════════
   DISCOUNT POLICIES — applied at bulk invoice generation time.
   One school can have several policies per type (e.g. draft vs.
   active, or a policy retired for next year) but only ONE policy per
   `type` may be `active` at a time.

   Four types (2026-09 — 'director'/'referral'/'early_payment' added
   alongside the original 'sibling'):
     'sibling'  — tiered by nthChild (enrollment order within a family).
     'director'/'referral' — flat-rate, gated by a boolean flag on the
       student record (isDirectorFamily/isReferralFamily) rather than
       any computed ranking — a school-made administrative decision,
       not something Msingi can infer.
     'early_payment' — flat-rate, but NOT resolved here at all: whether
       a family pays early is unknown at invoice-generation time. See
       the "Early Payment Discount" block below POST /payments instead.

   "Only one discount applies per child" (a real requirement from the
   school that prompted this): _resolveAutoDiscounts() below computes
   sibling/director/referral for a student and keeps only the highest,
   never sums them. Early Payment, resolved later at payment time,
   still only replaces that discount if it's actually higher — see
   POST /payments.
   ══════════════════════════════════════════════════════════════ */
const DiscountTierSchema = z.object({
  // 1st-enrolled child in a family never appears in a tier (pays full
  // price); tiers start at the 2nd child.
  nthChild:    z.number().int().min(2).max(10),
  discountPct: z.number().min(0).max(100),
});
const DiscountPolicySchema = z.object({
  name:    z.string().min(1).max(200),
  type:    z.enum(['sibling', 'director', 'referral', 'early_payment']).default('sibling'),
  active:  z.boolean().default(false),
  // 'sibling' only:
  tiers:   z.array(DiscountTierSchema).optional(),
  // 'director' / 'referral' / 'early_payment' — a single flat percentage:
  flatPct: z.number().min(0).max(100).optional(),
  // 'early_payment' only: pay on or before (invoice dueDate − this many
  // days) to qualify. 0 means "by the due date itself".
  daysBeforeDue: z.number().int().min(0).max(60).optional(),
});
function _validateTiers(tiers) {
  const nths = tiers.map(t => t.nthChild);
  if (new Set(nths).size !== nths.length) return 'tiers contains duplicate nthChild values';
  return null;
}
/* Full-shape check for a policy at creation time — a 'sibling' policy
   needs tiers, a flat-rate one needs flatPct (early_payment also needs
   daysBeforeDue). Partial (PUT) updates don't re-run this: they
   validate only whatever field is actually being changed (see PUT
   handler), matching how `active` is handled. */
function _validatePolicyShape(data) {
  if (data.type === 'sibling') {
    if (!data.tiers?.length) return 'sibling policies require at least one tier';
    return _validateTiers(data.tiers);
  }
  if (data.flatPct === undefined) return `${data.type} policies require flatPct`;
  if (data.type === 'early_payment' && data.daysBeforeDue === undefined) return 'early_payment policies require daysBeforeDue';
  return null;
}
/* dueDate minus daysBeforeDue, as a YYYY-MM-DD string — the last date a
   payment may land on to still qualify. Returns null when the fee
   structure carries no dueDate at all (nothing to count back from), in
   which case Early Payment simply never applies to that invoice. */

/* Term fees are due by the end of the term's first week: the seventh day
   counting the term's start date as day 1. UTC arithmetic keeps the date
   exact regardless of the server's timezone. */
function _termDueDate(termStartDate) {
  const d = new Date(`${termStartDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 6);
  return d.toISOString().slice(0, 10);
}

function _computeEarlyPaymentDeadline(dueDate, daysBeforeDue) {
  if (!dueDate) return null;
  const d = new Date(dueDate);
  if (isNaN(d.getTime())) return null;
  d.setDate(d.getDate() - (daysBeforeDue ?? 0));
  return d.toISOString().slice(0, 10);
}

/* ── GET /api/finance/discount-policies ──────────────────────── */
router.get('/discount-policies', authMiddleware, PLAN, MODGATE, rbac('finance', 'read', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const DiscountPolicies = tenantModel('discount_policies', tenantContext(req));
    const docs = await DiscountPolicies.find({ schoolId }).sort({ createdAt: -1 }).lean();
    return ok(res, docs);
  } catch (err) {
    console.error('[finance GET /discount-policies]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/finance/discount-policies ─────────────────────── */
router.post('/discount-policies', authMiddleware, PLAN, MODGATE, rbac('finance', 'create', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(DiscountPolicySchema, req.body);
    if (error) return E.validation(res, error);
    const shapeErr = _validatePolicyShape(data);
    if (shapeErr) return E.badRequest(res, shapeErr);

    const DiscountPolicies = tenantModel('discount_policies', tenantContext(req));
    if (data.active) {
      await DiscountPolicies.updateMany({ schoolId, type: data.type, active: true }, { $set: { active: false } });
    }
    const doc = await DiscountPolicies.create({ id: uuidv4(), schoolId, createdBy: userId, ...data });
    AuditService.log({ action: 'finance.discount_policy_created', actor: req.jwtUser, schoolId, target: { type: 'discount_policy', id: doc.id, label: data.name }, req });
    return created(res, doc.toObject ? doc.toObject() : doc);
  } catch (err) {
    console.error('[finance POST /discount-policies]', err);
    return E.serverError(res);
  }
});

/* ── PUT /api/finance/discount-policies/:id ──────────────────── */
router.put('/discount-policies/:id', authMiddleware, PLAN, MODGATE, rbac('finance', 'update', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(patchOf(DiscountPolicySchema), req.body);
    if (error) return E.validation(res, error);
    if (data.tiers) {
      const tierErr = _validateTiers(data.tiers);
      if (tierErr) return E.badRequest(res, tierErr);
    }

    const DiscountPolicies = tenantModel('discount_policies', tenantContext(req));
    if (data.active) {
      const existing = await DiscountPolicies.findOne({ id: req.params.id, schoolId }).lean();
      if (!existing) return E.notFound(res, 'Discount policy not found');
      await DiscountPolicies.updateMany({ schoolId, type: existing.type, active: true, id: { $ne: req.params.id } }, { $set: { active: false } });
    }
    const doc = await DiscountPolicies.findOneAndUpdate(
      { id: req.params.id, schoolId },
      { ...data, updatedBy: userId },
      { new: true }
    ).lean();
    if (!doc) return E.notFound(res, 'Discount policy not found');
    AuditService.log({ action: 'finance.discount_policy_updated', actor: req.jwtUser, schoolId, target: { type: 'discount_policy', id: req.params.id, label: doc.name }, req });
    return ok(res, doc);
  } catch (err) {
    console.error('[finance PUT /discount-policies/:id]', err);
    return E.serverError(res);
  }
});

/* ── DELETE /api/finance/discount-policies/:id ───────────────── */
router.delete('/discount-policies/:id', authMiddleware, PLAN, MODGATE, rbac('finance', 'delete', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const DiscountPolicies = tenantModel('discount_policies', tenantContext(req));
    const doc = await DiscountPolicies.findOneAndDelete({ id: req.params.id, schoolId });
    if (!doc) return E.notFound(res, 'Discount policy not found');
    AuditService.log({ action: 'finance.discount_policy_deleted', actor: req.jwtUser, schoolId, target: { type: 'discount_policy', id: req.params.id, label: doc.name }, req });
    return ok(res, { deleted: true });
  } catch (err) {
    console.error('[finance DELETE /discount-policies/:id]', err);
    return E.serverError(res);
  }
});

// _resolveSiblingDiscounts / _resolveFlatDiscount / _resolveAutoDiscounts
// moved to utils/discount-resolution.js (2026-09) so
// utils/admission-billing.js can apply the exact same "only one
// discount, highest wins" logic to an enrollment-triggered invoice —
// one implementation, not two. Early Payment stays here (see POST
// /payments) since it depends on when a family actually pays, not
// anything resolvable at invoice-creation time.
const { resolveAutoDiscounts: _resolveAutoDiscounts } = require('../utils/discount-resolution');

/* ── GET /api/finance/fee-structures ─────────────────────────── */
router.get('/fee-structures', authMiddleware, PLAN, MODGATE, rbac('finance', 'read', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const FeeStructures = tenantModel('fee_structures', tenantContext(req));
    const docs = await FeeStructures.find({ schoolId }).sort({ createdAt: -1 }).lean();

    // Generation summary per structure: how many students have an invoice from
    // it, and when it was last run. The tab uses this to show "Invoices generated"
    // after a reload, and to offer "Generate for new students".
    const ids = docs.map(d => d.id).filter(Boolean);
    const summaries = ids.length
      ? await tenantModel('invoices', tenantContext(req)).aggregate([
          { $match: { schoolId, feeStructureId: { $in: ids } } },
          { $group: { _id: '$feeStructureId', students: { $addToSet: '$studentId' }, lastAt: { $max: '$createdAt' } } },
        ])
      : [];
    const byId = Object.fromEntries(summaries.map(s => [s._id, { students: s.students.length, lastGeneratedAt: s.lastAt ?? null }]));
    return ok(res, docs.map(d => ({ ...d, generation: byId[d.id] ?? { students: 0, lastGeneratedAt: null } })));
  } catch (err) {
    console.error('[finance GET /fee-structures]', err);
    return E.serverError(res);
  }
});

/* ── POST /api/finance/fee-structures ────────────────────────── */
router.post('/fee-structures', authMiddleware, PLAN, MODGATE, rbac('finance', 'create', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(FeeStructureSchema, req.body);
    if (error) return E.validation(res, error);

    const period = await _resolveAcademicPeriod(schoolId, tenantContext(req), { academicYearId: data.academicYearId, termId: data.termId });
    if (period.error) return E.badRequest(res, period.error);
    data.academicYearId = period.academicYearId;
    data.termId          = period.termId;

    const totals = _calcInvoiceTotals(data.lineItems);
    const FeeStructures = tenantModel('fee_structures', tenantContext(req));
    const doc = await FeeStructures.create({
      id:        uuidv4(),
      schoolId,
      createdBy: userId,
      ...data,
      total: totals.total,
    });
    AuditService.log({ action: 'finance.fee_structure_created', actor: req.jwtUser, schoolId, target: { type: 'fee_structure', id: doc.id, label: data.name }, details: { total: totals.total }, req });
    return created(res, doc.toObject ? doc.toObject() : doc);
  } catch (err) {
    console.error('[finance POST /fee-structures]', err);
    return E.serverError(res);
  }
});

/* ── PUT /api/finance/fee-structures/:id ─────────────────────── */
router.put('/fee-structures/:id', authMiddleware, PLAN, MODGATE, rbac('finance', 'update', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(patchOf(FeeStructureSchema), req.body);
    if (error) return E.validation(res, error);

    const FeeStructures = tenantModel('fee_structures', tenantContext(req));

    // Loaded unconditionally (not just when the period fields are being
    // touched) so archival can be checked against the EXISTING record too —
    // Academic Year & Term Dependency Map, finding #5. Without this, editing
    // e.g. a fee structure's line items while leaving its year untouched
    // would bypass the archival check entirely.
    const existing = await FeeStructures.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Fee structure not found');
    if (await isYearArchived(schoolId, existing.academicYearId)) {
      return E.badRequest(res, `Academic year is locked — this fee structure cannot be edited.`);
    }

    if (data.academicYearId !== undefined || data.termId !== undefined) {
      const period = await _resolveAcademicPeriod(schoolId, tenantContext(req), {
        academicYearId: data.academicYearId !== undefined ? data.academicYearId : existing.academicYearId,
        termId:         data.termId         !== undefined ? data.termId         : existing.termId,
      });
      if (period.error) return E.badRequest(res, period.error);
      data.academicYearId = period.academicYearId;
      data.termId          = period.termId;
    }

    const totals = data.lineItems ? _calcInvoiceTotals(data.lineItems) : {};
    const doc = await FeeStructures.findOneAndUpdate(
      { id: req.params.id, schoolId },
      { ...data, ...(totals.total != null ? { total: totals.total } : {}), updatedBy: userId },
      { new: true }
    ).lean();
    if (!doc) return E.notFound(res, 'Fee structure not found');
    AuditService.log({ action: 'finance.fee_structure_updated', actor: req.jwtUser, schoolId, target: { type: 'fee_structure', id: req.params.id, label: doc.name }, req });
    return ok(res, doc);
  } catch (err) {
    console.error('[finance PUT /fee-structures/:id]', err);
    return E.serverError(res);
  }
});

/* ── DELETE /api/finance/fee-structures/:id ──────────────────── */
router.delete('/fee-structures/:id', authMiddleware, PLAN, MODGATE, rbac('finance', 'delete', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const FeeStructures = tenantModel('fee_structures', tenantContext(req));

    // Looked up before deleting (not findOneAndDelete directly) so archival
    // can be checked first — Academic Year & Term Dependency Map, finding
    // #5. Checking after delete would be too late to actually block it.
    const existing = await FeeStructures.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Fee structure not found');
    if (await isYearArchived(schoolId, existing.academicYearId)) {
      return E.badRequest(res, `Academic year is locked — this fee structure cannot be deleted.`);
    }

    const doc = await FeeStructures.findOneAndDelete({ id: req.params.id, schoolId });
    if (!doc) return E.notFound(res, 'Fee structure not found');
    AuditService.log({ action: 'finance.fee_structure_deleted', actor: req.jwtUser, schoolId, target: { type: 'fee_structure', id: req.params.id, label: doc.name }, req });
    return ok(res, { deleted: true });
  } catch (err) {
    console.error('[finance DELETE /fee-structures/:id]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   TERM BILLING — transport and extra-curricular charges onto each
   student's invoice for one term.

   POST /term-billing/preview   what would be billed (no writes)
   POST /term-billing/generate  one invoice per student for the term

   Rules (utils/term-billing.js decides what is billed):
   • Transport: the active assignment's fare type (one-way or two-way)
     at the route's fare. Missing fare type or fare = warning, not billed.
   • Extra-curricular: active enrolments in active activities.
   • Idempotent: a student who already has a term-billing invoice for this
     term is skipped. The unique index inv_term_billing_unique makes a
     concurrent second run fail for the same student, which is then skipped.
   • Auto-discounts (sibling, director, referral) apply as they do for fee
     structures. Early-payment eligibility does not: a term has no due date
     to measure it from, so it is not stamped.
   • Changes after a run (a new enrolment, a changed fare) are NOT re-billed
     by a second run for the same term. They need a manual invoice.
   ══════════════════════════════════════════════════════════════ */
async function _runTermBilling(req, res, { dryRun }) {
  const { schoolId, userId } = req.jwtUser;
  const { academicYearId, termId } = req.body ?? {};
  if (!termId) return E.validation(res, [{ field: 'termId', message: 'Choose a term to bill' }]);

  // Also refuses a locked (archived) academic year.
  const period = await _resolveAcademicPeriod(schoolId, tenantContext(req), { academicYearId, termId });
  if (period.error) return E.badRequest(res, period.error);
  if (!period.termId) return E.badRequest(res, 'Choose a term to bill');

  const yearDoc = await tenantModel('academic_years', tenantContext(req)).findOne({ id: period.academicYearId, schoolId }).lean();
  const term = (yearDoc?.terms || []).find(t => t.id === period.termId);
  if (!term?.startDate || !term?.endDate) {
    return E.badRequest(res, 'This term has no start and end dates. Set them in Academic Configuration before billing it.');
  }

  const ctx = tenantContext(req);
  const Invoices = tenantModel('invoices', ctx);
  const [assignments, routes, enrolments, activities, students, alreadyBilledIds] = await Promise.all([
    tenantModel('transport_assignments', ctx).find({ schoolId, status: 'active' }).lean(),
    tenantModel('transport_routes', ctx).find({ schoolId }).lean(),
    tenantModel('activity_enrolments', ctx).find({ schoolId, status: 'active' }).lean(),
    tenantModel('activities', ctx).find({ schoolId }).lean(),
    // `id` is the domain id every plan row is keyed by. Selecting only the
    // name fields left studentById keyed by ObjectId, so every lookup missed
    // and the whole run reported "Student is not active in this school".
    tenantModel('students', ctx).find({ schoolId, status: 'active' }).select('id firstName middleName lastName').lean(),
    Invoices.distinct('studentId', { schoolId, termBillingTermId: period.termId }),
  ]);
  const alreadyBilled = new Set(alreadyBilledIds);
  const studentById = new Map(students.map(s => [s.id ?? s._id?.toString(), s]));
  const nameOf = (s) => [s.firstName, s.middleName, s.lastName].filter(Boolean).join(' ');

  const plan = buildTermLines({ term, assignments, routes, enrolments, activities });
  const billable = [];
  const skipped  = [];
  for (const [studentId, { lines, warnings }] of plan) {
    const s = studentById.get(studentId);
    if (!s) { skipped.push({ studentId, studentName: studentId, reasons: ['Student is not active in this school'] }); continue; }
    const studentName = nameOf(s);
    if (alreadyBilled.has(studentId)) { skipped.push({ studentId, studentName, reasons: ['Already billed for this term'] }); continue; }
    if (lines.length === 0) { skipped.push({ studentId, studentName, reasons: warnings }); continue; }
    billable.push({ studentId, studentName, lines, warnings });
  }

  const discounts = billable.length
    ? await _resolveAutoDiscounts(schoolId, ctx, billable.map(b => b.studentId))
    : new Map();
  // Fees for a term are due by the end of its first week (see _termDueDate).
  // Early payment is paid BEFORE the term starts: the deadline is the day
  // before the term's start date. The bursar confirms it by hand; it is not
  // applied automatically on payment (see earlyPaymentManual below).
  const dueDate = _termDueDate(term.startDate);
  const earlyPaymentPolicy = await tenantModel('discount_policies', ctx)
    .findOne({ schoolId, type: 'early_payment', active: true }).lean();
  // The deadline is the term's first day: paid on or before the day it starts.
  const earlyPaymentDeadline = earlyPaymentPolicy ? term.startDate : null;

  const rows = billable.map(b => {
    const discountPct = discounts.get(b.studentId) ?? 0;
    const totals = _calcInvoiceTotals(b.lines, discountPct);
    const earlyPaymentEligible = !!earlyPaymentDeadline && earlyPaymentPolicy.flatPct > discountPct;
    return { ...b, discountPct, totals, earlyPaymentEligible };
  });

  if (dryRun) {
    return ok(res, {
      dryRun: true,
      termId: period.termId,
      dueDate,
      billable: rows.map(r => ({ studentId: r.studentId, studentName: r.studentName, lines: r.lines, discountPct: r.discountPct, total: r.totals.total, warnings: r.warnings, earlyPaymentDeadline: r.earlyPaymentEligible ? earlyPaymentDeadline : null })),
      skipped,
    });
  }

  const schoolDoc = await _model('schools').findOne({ id: schoolId }, { currency: 1 }).lean();
  const currency = schoolDoc?.currency || 'KES';
  const termLabel = term.name || 'this term';

  const createdIds = [];
  const createdInvoices = [];
  for (const r of rows) {
    try {
      const inv = await Invoices.create({
        id:                uuidv4(),
        schoolId,
        invoiceNumber:     await nextInvoiceNumber(schoolId,
          (num) => Invoices.exists({ schoolId, invoiceNumber: num }).then(hit => hit !== null)),
        studentId:         r.studentId,
        studentName:       r.studentName,
        title:             `Term billing — ${termLabel}`,
        lineItems:         r.lines,
        academicYearId:    period.academicYearId,
        termId:            period.termId,
        termBillingTermId: period.termId,
        dueDate,
        discountPct:       r.discountPct,
        currency,
        ...r.totals,
        amountPaid:        0,
        balance:           r.totals.total,
        status:            'unpaid',
        ...(r.earlyPaymentEligible ? {
          earlyPaymentPct:      earlyPaymentPolicy.flatPct,
          earlyPaymentDeadline,
          earlyPaymentApplied:  false,
          earlyPaymentManual:   true,
        } : {}),
        createdBy:         userId,
        updatedBy:         userId,
      });
      createdIds.push(r.studentId);
      createdInvoices.push(inv.toObject ? inv.toObject() : inv);
    } catch (err) {
      if (err?.code === 11000) {
        skipped.push({ studentId: r.studentId, studentName: r.studentName, reasons: ['Already billed for this term (a run at the same time created it first)'] });
      } else {
        throw err;
      }
    }
  }

  // invoice_created: the same notice a manually created invoice sends. It
  // follows the school's notification settings (off means nothing is sent).
  for (const inv of createdInvoices) {
    _notifyInvoiceCreated(req, inv).catch(err => console.error('[finance/term-billing notify]', err));
  }

  AuditService.log({ action: 'finance.term_billing_generated', actor: req.jwtUser, schoolId, target: { type: 'term', id: period.termId, label: termLabel }, details: { created: createdIds.length, skipped: skipped.length }, req });
  return ok(res, { dryRun: false, termId: period.termId, created: createdIds.length, skipped });
}

router.post('/term-billing/preview', authMiddleware, PLAN, MODGATE, explicitSub('finance', 'term_billing', 'read'), async (req, res) => {
  try { return await _runTermBilling(req, res, { dryRun: true }); }
  catch (err) { console.error('[finance POST /term-billing/preview]', err); return E.serverError(res); }
});

router.post('/term-billing/generate', authMiddleware, PLAN, MODGATE, explicitSub('finance', 'term_billing', 'create'), async (req, res) => {
  try { return await _runTermBilling(req, res, { dryRun: false }); }
  catch (err) { console.error('[finance POST /term-billing/generate]', err); return E.serverError(res); }
});

/* ══════════════════════════════════════════════════════════════
   PART-TIME LEARNERS (v5.322.0) — only for schools with Regular /
   part-time switched on (utils/learner-type.js).

   GET  /learner-rates               one learner's (or applicant's) rate
   POST /part-time-billing/preview   each part-timer: rate, planned and attended counts
   POST /part-time-billing/generate  one DRAFT invoice per learner for the period
   POST /part-time-billing/confirm-excused  Finance confirms Excused session marks (v5.341.0)

   • The rate always comes from learner_rates, never from the browser. The
     bursar chooses the quantity.
   • Drafts: nothing reaches a family until Finance issues the invoice.
   • A period overlapping one already billed to the same learner is refused;
     the unique index inv_part_time_unique stops two runs at the same time.
   • Automatic discounts are not applied: the rate is already the learner's own.
   • A learner with part-time sessions in the period is counted from the session
     marks, not the register (utils/part-time-billing.js sessionCountFor). Held
     sessions (not marked, or Excused not yet confirmed) stop the invoice when the
     rate is per hour, day or week, checked again here on generate.
   Uses the "Run Term Billing" permission.
   ══════════════════════════════════════════════════════════════ */
async function _learnersOn(schoolId) {
  const doc = await _model('schools').findOne({ id: schoolId }, { admissionConfig: 1 }).lean();
  return learnerTypesEnabled(doc?.admissionConfig);
}

router.get('/learner-rates', authMiddleware, PLAN, MODGATE, rbac('finance', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const studentId     = strParam(req.query.studentId);
    const applicationId = strParam(req.query.applicationId);
    if (!studentId && !applicationId) return E.validation(res, [{ field: 'studentId', message: 'Choose a learner' }]);
    return ok(res, await getRate(tenantContext(req), schoolId, studentId ? { studentId } : { applicationId }));
  } catch (err) { console.error('[finance GET /learner-rates]', err); return E.serverError(res); }
});

/* Every active part-timer with their rate, counts and any live overlapping invoice. */
async function _partTimeRows(req, from, to) {
  const { schoolId } = req.jwtUser;
  const ctx = tenantContext(req);
  const students = await tenantModel('students', ctx)
    .find({ schoolId, status: 'active', learnerType: 'part_time' })
    .select('id firstName middleName lastName className streamName learningMode partTimeSchedule')
    .sort({ lastName: 1, firstName: 1 }).lean();
  if (!students.length) return [];
  const idOf = s => s.id ?? String(s._id);
  const ids  = students.map(idOf);

  const [rates, present, billed, sessions, marks] = await Promise.all([
    tenantModel('learner_rates', ctx).find({ schoolId, studentId: { $in: ids } }).sort({ updatedAt: 1 }).lean(),
    tenantModel('attendance', ctx).find({ schoolId, studentId: { $in: ids }, date: { $gte: from, $lte: to }, status: { $in: ['present', 'late'] } })
      .select('studentId date').lean(),
    tenantModel('invoices', ctx).find({ schoolId, studentId: { $in: ids }, status: { $ne: 'voided' }, partTimeFrom: { $lte: to }, partTimeTo: { $gte: from } })
      .select('studentId invoiceNumber partTimeFrom partTimeTo').lean(),
    // Removed sessions too: what was taught before the removal still counts.
    tenantModel('part_time_sessions', ctx).find({ schoolId, studentIds: { $in: ids } })
      .select('id studentIds repeat day date startDate endDate startTime endTime subjectName teacherName isActive removedAt').lean(),
    tenantModel('part_time_session_marks', ctx).find({ schoolId, studentId: { $in: ids }, date: { $gte: from, $lte: to } })
      .select('id sessionId studentId date status excusedConfirmedAt subjectName startTime endTime').lean(),
  ]);
  const today = new Date().toISOString().slice(0, 10);
  const rateOf   = new Map(rates.map(r => [r.studentId, r]));
  const billedOf = new Map(billed.map(i => [i.studentId, i]));
  const datesOf  = new Map();
  for (const r of present) datesOf.set(r.studentId, [...(datesOf.get(r.studentId) || []), r.date]);

  return students.map(s => {
    const id = idOf(s), rate = rateOf.get(id), inv = billedOf.get(id);
    const planned  = PartTime.plannedFor(s, from, to);
    const fromSessions = PartTime.sessionCountFor(id, sessions, marks, from, to, today);
    const attended = fromSessions || { source: 'register', ...PartTime.attendedFor(s, datesOf.get(id) || []) };
    return {
      studentId: id,
      studentName: [s.firstName, s.middleName, s.lastName].filter(Boolean).join(' '),
      className: s.className || null, streamName: s.streamName || null, learningMode: s.learningMode || null,
      rate: rate ? { basis: rate.basis, amount: rate.amount } : null,
      planned, attended,
      suggested: rate ? {
        planned:  PartTime.quantityFor(rate.basis, planned, from, to),
        attended: PartTime.quantityFor(rate.basis, attended, from, to),
      } : { planned: null, attended: null },
      alreadyBilled: inv ? { invoiceNumber: inv.invoiceNumber, from: inv.partTimeFrom, to: inv.partTimeTo } : null,
      held: !!rate && PartTime.holdsBilling(rate.basis, attended),
    };
  });
}

/* The academic year and term the whole period falls in, when there is one. */
async function _periodFor(req, from, to) {
  const years = await tenantModel('academic_years', tenantContext(req)).find({ schoolId: req.jwtUser.schoolId }).lean();
  const covers = p => p?.startDate && p?.endDate && String(p.startDate).slice(0, 10) <= from && String(p.endDate).slice(0, 10) >= to;
  const year = years.find(covers);
  return { academicYearId: year?.id, termId: (year?.terms || []).find(covers)?.id };
}

router.post('/part-time-billing/preview', authMiddleware, PLAN, MODGATE, explicitSub('finance', 'term_billing', 'read'), async (req, res) => {
  try {
    if (!(await _learnersOn(req.jwtUser.schoolId))) return E.badRequest(res, 'Regular / part-time learners is not switched on for this school.');
    const { from, to } = req.body ?? {};
    const problem = PartTime.periodProblem(from, to);
    if (problem) return E.validation(res, [{ field: 'from', message: problem }]);
    return ok(res, { from, to, rows: await _partTimeRows(req, from, to) });
  } catch (err) { console.error('[finance POST /part-time-billing/preview]', err); return E.serverError(res); }
});

const PartTimeRunSchema = z.object({
  from: z.string(), to: z.string(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Due date must be a date').optional(),
  items: z.array(z.object({ studentId: z.string().min(1), quantity: z.number().positive().max(10000) })).min(1).max(500),
});

router.post('/part-time-billing/generate', authMiddleware, PLAN, MODGATE, explicitSub('finance', 'term_billing', 'create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    if (!(await _learnersOn(schoolId))) return E.badRequest(res, 'Regular / part-time learners is not switched on for this school.');
    const { data, error } = _validate(PartTimeRunSchema, req.body);
    if (error) return E.validation(res, error);
    const { from, to, dueDate } = data;
    const problem = PartTime.periodProblem(from, to);
    if (problem) return E.validation(res, [{ field: 'from', message: problem }]);

    const period = await _periodFor(req, from, to);
    if (await isYearArchived(schoolId, period.academicYearId)) return E.badRequest(res, 'Academic year is locked. Invoices cannot be created in it.');

    const rowOf = new Map((await _partTimeRows(req, from, to)).map(r => [r.studentId, r]));
    const Invoices  = tenantModel('invoices', tenantContext(req));
    const schoolDoc = await _model('schools').findOne({ id: schoolId }, { currency: 1 }).lean();
    const createdIds = [], skipped = [];

    for (const { studentId, quantity } of data.items) {
      const r = rowOf.get(studentId);
      const skip = reason => skipped.push({ studentId, studentName: r?.studentName ?? 'Unknown learner', reason });
      if (!r)              { skip('Not an active part-time learner in this school'); continue; }
      if (!r.rate)         { skip('No rate is set'); continue; }
      if (r.alreadyBilled) { skip(`Already billed for ${r.alreadyBilled.from} to ${r.alreadyBilled.to} (${r.alreadyBilled.invoiceNumber})`); continue; }
      if (r.held) { const n = r.attended.review.length; skip(`${n} session${n === 1 ? '' : 's'} to review first`); continue; }
      const lineItems = [{ description: PartTime.describe(r.rate.basis, quantity, from, to), quantity, unitPrice: r.rate.amount }];
      const totals = _calcInvoiceTotals(lineItems, 0);
      try {
        const inv = await Invoices.create({
          id: uuidv4(), schoolId,
          invoiceNumber: await nextInvoiceNumber(schoolId,
            (num) => Invoices.exists({ schoolId, invoiceNumber: num }).then(hit => hit !== null)),
          studentId, studentName: r.studentName,
          title: `Part-time fees ${from} to ${to}`,
          lineItems, discountPct: 0, ...totals,
          amountPaid: 0, balance: totals.total,
          currency: schoolDoc?.currency || 'KES',
          ...(dueDate ? { dueDate } : {}), ...period,
          partTimeFrom: from, partTimeTo: to, partTimeKey: `${from}_${to}`,
          status: 'draft', createdBy: userId, updatedBy: userId,
        });
        createdIds.push(inv.id);
        r.alreadyBilled = { from, to, invoiceNumber: inv.invoiceNumber };   // the same learner sent twice
      } catch (err) {
        if (err?.code !== 11000) throw err;
        skip('Already billed for this period (another run created it first)');
      }
    }

    AuditService.log({ action: 'finance.part_time_billing_generated', actor: req.jwtUser, schoolId, target: { type: 'period', id: `${from}_${to}`, label: `${from} to ${to}` }, details: { created: createdIds.length, skipped: skipped.length }, req });
    return ok(res, { created: createdIds.length, skipped });
  } catch (err) { console.error('[finance POST /part-time-billing/generate]', err); return E.serverError(res); }
});

/* Finance confirms Excused session marks: a confirmed Excused session is not
   billed. Only a mark still Excused and not yet confirmed changes; if the
   teacher later changes it, their save clears the confirmation. */
const ConfirmExcusedSchema = z.object({ markIds: z.array(z.string().min(1).max(100)).min(1).max(500) });

router.post('/part-time-billing/confirm-excused', authMiddleware, PLAN, MODGATE, explicitSub('finance', 'term_billing', 'create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    if (!(await _learnersOn(schoolId))) return E.badRequest(res, 'Regular / part-time learners is not switched on for this school.');
    const { data, error } = _validate(ConfirmExcusedSchema, req.body);
    if (error) return E.validation(res, error);
    const markIds = [...new Set(data.markIds)];
    const now = new Date().toISOString();
    const r = await tenantModel('part_time_session_marks', tenantContext(req)).updateMany(
      { schoolId, id: { $in: markIds }, status: 'excused', excusedConfirmedAt: null },
      { $set: { excusedConfirmedBy: userId, excusedConfirmedAt: now } },
    );
    const confirmed = r.modifiedCount ?? r.nModified ?? 0;
    AuditService.log({ action: 'finance.part_time_excused_confirmed', actor: req.jwtUser, schoolId, target: { type: 'part_time_session_marks', id: markIds.join(',').slice(0, 200), label: `${confirmed} Excused session${confirmed === 1 ? '' : 's'}` }, details: { asked: markIds.length, confirmed }, req });
    return ok(res, { confirmed, unchanged: markIds.length - confirmed });
  } catch (err) { console.error('[finance POST /part-time-billing/confirm-excused]', err); return E.serverError(res); }
});

/* ══════════════════════════════════════════════════════════════
   TERM EARLY PAYMENT — the bursar's manual step.

   Early payment is paid BEFORE the term starts. A term invoice carries
   earlyPaymentManual: its deadline is the term's first day, and
   a payment alone never applies the discount. Until the bursar confirms:
   • PUT   /invoices/:id/early-payment   change the deadline and/or percentage
   • POST  /invoices/:id/early-payment/confirm   apply the discount. The server
     checks that a payment was received on or before the deadline; it does not
     take that on trust.
   • GET   /term-billing/early-payments?termId=   each term invoice's status
   ══════════════════════════════════════════════════════════════ */
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

router.get('/term-billing/early-payments', authMiddleware, PLAN, MODGATE, explicitSub('finance', 'term_billing', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const termId = typeof req.query.termId === 'string' ? req.query.termId : '';
    if (!termId) return E.validation(res, [{ field: 'termId', message: 'termId is required' }]);
    const docs = await tenantModel('invoices', tenantContext(req))
      .find({ schoolId, termBillingTermId: termId, earlyPaymentManual: true })
      .select('studentName invoiceNumber dueDate discountPct total amountPaid balance status earlyPaymentPct earlyPaymentDeadline earlyPaymentApplied earlyPaymentConfirmedBy earlyPaymentConfirmedAt')
      .sort({ studentName: 1 }).lean();
    return ok(res, docs);
  } catch (err) { console.error('[finance GET /term-billing/early-payments]', err); return E.serverError(res); }
});

router.put('/invoices/:id/early-payment', authMiddleware, PLAN, MODGATE, explicitSub('finance', 'early_payment', 'update'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { deadline, pct, seenDeadline } = req.body ?? {};
    if (deadline === undefined && pct === undefined) {
      return E.validation(res, [{ field: 'deadline', message: 'Give a deadline or a percentage to change' }]);
    }
    if (deadline !== undefined && (typeof deadline !== 'string' || !ISO_DAY.test(deadline))) {
      return E.validation(res, [{ field: 'deadline', message: 'Deadline must be a date (YYYY-MM-DD)' }]);
    }
    if (pct !== undefined && (typeof pct !== 'number' || !(pct >= 0 && pct <= 100))) {
      return E.validation(res, [{ field: 'pct', message: 'Percentage must be between 0 and 100' }]);
    }

    const Invoices = tenantModel('invoices', tenantContext(req));
    const inv = await Invoices.findOne({ id: req.params.id, schoolId }).lean();
    if (!inv) return E.notFound(res, 'Invoice not found');
    if (!inv.earlyPaymentManual) return E.badRequest(res, 'This invoice has no manual early-payment terms');
    if (inv.earlyPaymentApplied) return E.conflict(res, 'Early payment is already confirmed for this invoice');
    if (seenDeadline !== undefined && seenDeadline !== inv.earlyPaymentDeadline) {
      return _changed(res, `Someone else already changed this pay-by date to ${inv.earlyPaymentDeadline}. Yours was not saved. Change it again if it is still wrong.`);
    }

    const $set = { updatedBy: userId };
    if (deadline !== undefined) $set.earlyPaymentDeadline = deadline;
    if (pct !== undefined)      $set.earlyPaymentPct = pct;
    const updated = await Invoices.findOneAndUpdate(
      { id: req.params.id, schoolId, earlyPaymentApplied: { $ne: true }, ...versionOf(inv) },
      { $set, $inc: { _v: 1 } },
      { new: true },
    ).lean();
    if (!updated) return _changed(res, 'Someone else changed this invoice at the same moment. Yours was not saved. Check it, then try again.');

    AuditService.log({ action: 'finance.early_payment_changed', actor: req.jwtUser, schoolId, target: { type: 'invoice', id: inv.id, label: inv.invoiceNumber }, details: { before: { deadline: inv.earlyPaymentDeadline, pct: inv.earlyPaymentPct }, after: { deadline: updated.earlyPaymentDeadline, pct: updated.earlyPaymentPct } }, req });
    return ok(res, updated);
  } catch (err) { console.error('[finance PUT /invoices/:id/early-payment]', err); return E.serverError(res); }
});

// Same permission as recording a payment: confirming a discount is a money action.
router.post('/invoices/:id/early-payment/confirm', authMiddleware, PLAN, MODGATE, explicitSub('finance', 'early_payment', 'create'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const Invoices = tenantModel('invoices', tenantContext(req));
    const inv = await Invoices.findOne({ id: req.params.id, schoolId }).lean();
    if (!inv) return E.notFound(res, 'Invoice not found');
    if (!inv.earlyPaymentManual) return E.badRequest(res, 'This invoice has no manual early-payment terms');
    if (inv.earlyPaymentApplied) return E.conflict(res, 'Early payment is already confirmed for this invoice');
    if (inv.status === 'voided') return E.badRequest(res, 'This invoice is voided');
    if (!inv.earlyPaymentPct || !inv.earlyPaymentDeadline) return E.badRequest(res, 'This invoice has no early-payment terms set');
    if (inv.earlyPaymentPct <= (inv.discountPct || 0)) {
      return E.badRequest(res, `The early-payment discount (${inv.earlyPaymentPct}%) is not higher than the discount already on this invoice (${inv.discountPct || 0}%)`);
    }

    // Verified, not trusted: a payment must actually have been received on or
    // before the deadline. Paid later does not qualify.
    const payments = await tenantModel('payments', tenantContext(req))
      .find({ schoolId, invoiceId: inv.id, ...STANDING }).select('paidAt amount reversedAmount').lean();
    const earlyPayments = payments.filter(p => (p.amount || 0) > (p.reversedAmount || 0) && (p.paidAt || '').slice(0, 10) <= inv.earlyPaymentDeadline);
    if (earlyPayments.length === 0) {
      return E.badRequest(res, `No payment was received on or before ${inv.earlyPaymentDeadline}, so early payment cannot be confirmed.`);
    }

    const newTotals = _calcInvoiceTotals(inv.lineItems, inv.earlyPaymentPct, inv.taxPct);
    const updated = await Invoices.findOneAndUpdate(
      { id: inv.id, schoolId, earlyPaymentApplied: { $ne: true }, ...versionOf(inv) },
      { $inc: { _v: 1 }, $set: {
          discountPct: inv.earlyPaymentPct, ...newTotals,
          earlyPaymentApplied: true,
          earlyPaymentConfirmedBy: userId,
          earlyPaymentConfirmedAt: new Date().toISOString(),
          balance: _round(newTotals.total - (inv.amountPaid || 0)),
          status: _calcBalance(newTotals.total, [{ amount: inv.amountPaid || 0 }]).status, // the discount can settle it in full
          updatedBy: userId,
      } },
      { new: true },
    ).lean();
    if (!updated) return _changed(res, 'Someone else changed or confirmed this invoice at the same moment. Check it, then try again.');

    AuditService.log({ action: 'finance.early_payment_confirmed', actor: req.jwtUser, schoolId, target: { type: 'invoice', id: inv.id, label: inv.invoiceNumber }, details: { discountPct: inv.earlyPaymentPct, newTotal: newTotals.total, deadline: inv.earlyPaymentDeadline, earlyPaymentsCount: earlyPayments.length }, req });
    return ok(res, updated);
  } catch (err) { console.error('[finance POST /invoices/:id/early-payment/confirm]', err); return E.serverError(res); }
});

/* ── POST /api/finance/fee-structures/:id/generate ─ Bulk invoices */
router.post('/fee-structures/:id/generate', authMiddleware, PLAN, MODGATE, rbac('finance', 'create', 'fee_structure'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const FeeStructures = tenantModel('fee_structures', tenantContext(req));
    const Students      = tenantModel('students', tenantContext(req));
    const Invoices      = tenantModel('invoices', tenantContext(req));

    const fs = await FeeStructures.findOne({ id: req.params.id, schoolId }).lean();
    if (!fs) return E.notFound(res, 'Fee structure not found');

    // Academic Year & Term Dependency Map, finding #5 — a fee structure's
    // own stored year is what gets stamped onto every invoice this
    // generates below; bulk-invoicing against an already-locked year is
    // exactly the write archival exists to prevent.
    if (await isYearArchived(schoolId, fs.academicYearId)) {
      return E.badRequest(res, `Academic year is locked — invoices cannot be generated from this fee structure.`);
    }

    // Resolve target students — class/section/individual-student scope,
    // single source of truth (see _resolveScopeStudents above).
    const students = await _resolveScopeStudents(Students, schoolId, fs, tenantContext(req));
    if (students.length === 0) return ok(res, { created: 0, message: 'No active students found for the given criteria' });

    // Skip students who already have an invoice from this structure (idempotent)
    const existingInvStudents = await Invoices.distinct('studentId', { schoolId, feeStructureId: fs.id });
    const existingSet = new Set(existingInvStudents);
    const targets = students.filter(s => !existingSet.has(s.id ?? s._id?.toString()));

    if (targets.length === 0) return ok(res, { created: 0, message: 'Invoices already generated for all students in this structure' });

    // Auto discounts (sibling/director/referral, highest wins) — resolved
    // once for every target student, not per-student, since sibling
    // ranking needs each guardian's FULL child list to rank correctly.
    const targetStudentIds = targets.map(s => s.id ?? s._id?.toString());
    const autoDiscounts = await _resolveAutoDiscounts(schoolId, tenantContext(req), targetStudentIds);

    // Early Payment discount (if active) can't be resolved yet — whether a
    // family pays early is unknown until they actually do. Stamp the
    // eligibility onto the invoice now (same deadline for every invoice
    // this run, since they share fs.dueDate); POST /payments applies it
    // later, only if it's actually higher than what's already applied.
    const DiscountPolicies = tenantModel('discount_policies', tenantContext(req));
    const earlyPaymentPolicy = await DiscountPolicies.findOne({ schoolId, type: 'early_payment', active: true }).lean();
    const earlyPaymentDeadline = earlyPaymentPolicy
      ? _computeEarlyPaymentDeadline(fs.dueDate, earlyPaymentPolicy.daysBeforeDue)
      : null;

    // Pre-existing gap found and fixed while auditing this feature
    // (2026-09): bulk-generated invoices never set `currency` at all —
    // POST /invoices (manual create) always resolves the school's
    // currency when the client doesn't specify one, but this endpoint
    // never did, so every guardian notification for one of these
    // invoices rendered as "undefined 25,000" (_notifyInvoiceCreated
    // interpolates invoice.currency directly). Resolved once per run,
    // same as the auto-discount and early-payment lookups above.
    const schoolDoc = await _model('schools').findOne({ id: schoolId }, { currency: 1 }).lean();
    const invoiceCurrency = schoolDoc?.currency || 'KES';

    const created_docs = [];

    for (const student of targets) {
      const sid = student.id ?? student._id?.toString();
      const discountPct = autoDiscounts.get(sid) ?? 0;
      const totals = _calcInvoiceTotals(fs.lineItems, discountPct);
      const invNum = await nextInvoiceNumber(schoolId,
        (num) => Invoices.exists({ schoolId, invoiceNumber: num }).then(hit => hit !== null));
      const earlyPaymentEligible = earlyPaymentDeadline && earlyPaymentPolicy.flatPct > discountPct;
      const inv = await Invoices.create({
        id:             uuidv4(),
        schoolId,
        discountPct,
        invoiceNumber:  invNum,
        studentId:      student.id ?? student._id?.toString(),
        studentName:    `${student.firstName} ${student.lastName}`,
        title:          fs.name,
        lineItems:      fs.lineItems,
        dueDate:        fs.dueDate,
        academicYearId: fs.academicYearId,
        termId:         fs.termId,
        feeStructureId: fs.id,
        currency:       invoiceCurrency,
        ...totals,
        amountPaid: 0,
        balance:    totals.total,
        status:     'unpaid',
        createdBy:  userId,
        ...(earlyPaymentEligible ? {
          earlyPaymentPct:      earlyPaymentPolicy.flatPct,
          earlyPaymentDeadline: earlyPaymentDeadline,
          earlyPaymentApplied:  false,
        } : {}),
      });
      created_docs.push(inv.toObject ? inv.toObject() : inv);
    }

    AuditService.log({ action: 'finance.bulk_invoices_generated', actor: req.jwtUser, schoolId, target: { type: 'fee_structure', id: req.params.id, label: fs.name }, details: { invoicesCreated: created_docs.length }, req });
    return created(res, { created: created_docs.length, invoices: created_docs });
  } catch (err) {
    console.error('[finance POST /fee-structures/:id/generate]', err);
    return E.serverError(res);
  }
});

/* ── GET /api/finance/summary ─ School financial overview ────── */
router.get('/summary', authMiddleware, PLAN, MODGATE, rbac('finance', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;

    // Excludes voided invoices — a voided invoice's total/balance/amountPaid
    // are left untouched by the void action (server/routes/finance.js's
    // void handler only flips `status`), so including it here would count
    // stale, cancelled amounts toward the school's real totals. Also
    // excludes 'draft' (2026-09) — an enrollment-triggered admission
    // invoice Finance hasn't issued yet isn't a real receivable until
    // PATCH .../issue moves it to 'unpaid'.
    const filter = { schoolId, ...OWED };
    const _ay2 = strParam(req.query.academicYearId);
    if (_ay2) filter.academicYearId = _ay2;

    // Invoices (totalInvoiced/totalPaid/totalBalance below) stay an
    // all-time, unfiltered snapshot — "what's currently owed" doesn't have
    // a meaningful "last week" version, same reasoning as Total Students.
    // Payments DO get period-scoped, via paidAt — "how much did we collect
    // in the selected period" is a genuine, meaningful time-series metric.
    const paymentFilter = { schoolId };
    if (req.query.dateFrom || req.query.dateTo) {
      Object.assign(paymentFilter, COLLECTED); // opening balances were not collected in this period
      paymentFilter.paidAt = {};
      if (req.query.dateFrom) paymentFilter.paidAt.$gte = req.query.dateFrom;
      if (req.query.dateTo)   paymentFilter.paidAt.$lte = `${req.query.dateTo}T23:59:59.999Z`;
    }

    const Invoices = tenantModel('invoices', tenantContext(req));
    const Payments = tenantModel('payments', tenantContext(req));

    const [invoiceSummary, paymentSummary] = await Promise.all([
      Invoices.aggregate([
        { $match: filter },
        { $group: {
          _id:          null,
          // `total` is the canonical invoice-total field written by every
          // create/edit/generate path (_calcInvoiceTotals's `total`) —
          // `amount` is a legacy field name only the demo seed script still
          // writes, which silently zeroed this aggregate for every
          // live-created invoice.
          totalInvoiced: { $sum: '$total' },
          totalPaid:    { $sum: '$amountPaid' },
          totalBalance: { $sum: '$balance' },
          countInvoices: { $sum: 1 },
          countPaid:    { $sum: { $cond: [{ $eq: ['$status', 'paid'] }, 1, 0] } },
          countUnpaid:  { $sum: { $cond: [{ $eq: ['$status', 'unpaid'] }, 1, 0] } },
          countPartial: { $sum: { $cond: [{ $eq: ['$status', 'partial'] }, 1, 0] } },
        }}
      ]),
      Payments.aggregate([
        { $match: paymentFilter },
        { $group: { _id: '$method', totalCollected: { $sum: '$amount' }, count: { $sum: 1 } } }
      ])
    ]);

    const periodCollected = paymentSummary.reduce((s, m) => s + (m.totalCollected || 0), 0);

    return ok(res, {
      invoices:       invoiceSummary[0] || { totalInvoiced: 0, totalPaid: 0, totalBalance: 0 },
      paymentsByMethod: paymentSummary,
      // Sum of paymentsByMethod above, in the requested period (or all-time
      // if no dateFrom/dateTo given) — distinct from invoices.totalPaid,
      // which is the all-time amountPaid field summed across invoices.
      periodCollected,
    });
  } catch (err) {
    console.error('[finance GET /summary]', err);
    return E.serverError(res);
  }
});

/* ── Notification triggers (finance) ─────────────────────────── */
async function _notifyInvoiceCreated(req, invoice) {
  const { schoolId } = req.jwtUser;
  const ctx = tenantContext(req);
  const school = await _model('schools').findOne({ id: schoolId }).select('name systemEmail').lean();
  const schoolName  = school?.name || '';
  const schoolEmail = school?.systemEmail || '';

  await notifyGuardiansForStudents({
    ctx, schoolId, eventKey: 'invoice_created',
    items: [{
      studentId: invoice.studentId,
      inAppSubject: `New invoice: ${invoice.invoiceNumber}`,
      inAppBody:    `A new invoice of ${invoice.currency} ${invoice.total} has been issued${invoice.dueDate ? `, due ${invoice.dueDate}` : ''}.`,
      emailDigestSubject: `New invoice — ${invoice.invoiceNumber}`,
      emailDigestBody:    `A new invoice of ${invoice.currency} ${invoice.total} has been issued.`,
      sendEmail: (recipient) => email.sendFeeInvoiceCreatedAlert({
        recipientName: recipient.name, recipientEmail: recipient.email,
        studentName: invoice.studentName || '', invoiceNumber: invoice.invoiceNumber,
        total: invoice.total, currency: invoice.currency, dueDate: invoice.dueDate,
        schoolName, schoolEmail, schoolId,
      }),
    }],
  });
}

async function _notifyPaymentReceived(req, payment, { currency, balance }) {
  const { schoolId } = req.jwtUser;
  const ctx = tenantContext(req);
  const school = await _model('schools').findOne({ id: schoolId }).select('name systemEmail').lean();
  const schoolName  = school?.name || '';
  const schoolEmail = school?.systemEmail || '';

  await notifyGuardiansForStudents({
    ctx, schoolId, eventKey: 'payment_received',
    items: [{
      studentId: payment.studentId,
      inAppSubject: `Payment received — receipt ${payment.receiptNumber}`,
      inAppBody:    `A payment of ${currency} ${payment.amount} was recorded (receipt ${payment.receiptNumber}).`,
      emailDigestSubject: `Payment received — ${payment.receiptNumber}`,
      emailDigestBody:    `A payment of ${currency} ${payment.amount} was recorded.`,
      sendEmail: (recipient) => email.sendFeePaymentReceivedAlert({
        recipientName: recipient.name, recipientEmail: recipient.email,
        studentName: payment.studentName || '', receiptNumber: payment.receiptNumber,
        amount: payment.amount, currency, balance,
        schoolName, schoolEmail, schoolId,
      }),
    }],
  });
}

router._notifyInvoiceCreated   = _notifyInvoiceCreated;
router._notifyPaymentReceived  = _notifyPaymentReceived;

module.exports = router;
