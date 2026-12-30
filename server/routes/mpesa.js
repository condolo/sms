/* ============================================================
   Msingi — M-Pesa Integration Routes
   POST /api/mpesa/stk-push             — initiate STK push (auth)
   GET  /api/mpesa/status/:id           — query push status (auth)
   POST /api/mpesa/callback             — Safaricom STK callback (public)
   POST /api/mpesa/c2b/register         — register C2B URLs (admin)
   POST /api/mpesa/c2b/validation       — C2B validation (public, Safaricom)
   POST /api/mpesa/c2b/confirmation     — C2B confirmation (public, Safaricom)
   GET  /api/mpesa/transactions         — list M-Pesa transactions (auth)
   POST /api/mpesa/subscription         — pay Msingi subscription via M-Pesa (admin)
   POST /api/mpesa/subscription/callback — Safaricom callback for subscription STK (public)
   ============================================================ */
const express = require('express');
const crypto  = require('crypto');
const { authMiddleware } = require('../middleware/auth');
const { rbac, hasExplicitSubGrant } = require('../middleware/rbac');
const { _model }         = require('../utils/model');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { nextReceiptNumber } = require('../utils/counters');
const mpesa              = require('../utils/mpesa');
const { placePaybill }   = require('../utils/income-ledger');
const { settleInvoice }  = require('../utils/invoice-settle');
const referralService    = require('../services/referralService');

const router = express.Router();

/* One predicate for "is this production" (reviewer reconciliation F14):
   the PUBLIC_URL warning below and the three Daraja env selections are
   the SAME question asked four times; inline copies drift apart. */
const isProduction = () => process.env.NODE_ENV === 'production';

/* Security audit 2026-12 (P0-6): every callback base falls back to
   PUBLIC_URL — this file's stk callbackUrl and C2B validation/
   confirmation URLs, and auth.js's Google redirect_uri. Unset in
   production → scheme-less URLs → Daraja accepts the payment but the
   callback never arrives (invoice stays pending forever), and Google
   answers redirect_uri_mismatch. Loud at startup, not at first
   payment. render.yaml declares the var. */
if (isProduction() && !process.env.PUBLIC_URL) {
  console.warn('[mpesa] WARNING: PUBLIC_URL is not set in production — M-Pesa CallbackURL and Google redirect_uri will be relative paths. Set PUBLIC_URL to the exact https base of this deployment.');
}

/* ── Helpers ───────────────────────────────────────────────── */
function _uid() {
  return Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}

function _getMpesaConfig(school) {
  const cfg = school?.mpesa;
  if (!cfg?.consumerKey || !cfg?.consumerSecret || !cfg?.shortCode || !cfg?.passkey) {
    return null;
  }
  return cfg;
}

function _isAdmin(req) {
  const r  = req.jwtUser?.role  || '';
  const rs = req.jwtUser?.roles || [];
  return r === 'superadmin' || r === 'admin' || rs.includes('superadmin') || rs.includes('admin');
}

function _isPrincipalOrAdmin(req) {
  const r  = req.jwtUser?.role  || '';
  const rs = req.jwtUser?.roles || [];
  const all = [r, ...rs];
  return all.some(x => ['superadmin', 'admin', 'deputy', 'principal'].includes(x));
}

/* ── Safaricom IP allowlist (production callback security) ──────
   Safaricom publishes their IP ranges; we whitelist them.

   Fail closed (security audit 2026-12, P0-5): this used to bypass the
   check for ANY NODE_ENV !== 'production' — unset, misspelled, or
   'staging' accepted callbacks from any IP, so a fabricated
   stkCallback could mark an invoice paid with no money moving. The
   same bug class utils/corsOrigin.js documents having fixed. Only an
   EXPLICIT non-production value bypasses now.

   MPESA_SKIP_IP_CHECK=true is the documented global kill-switch:
   sandbox/dev, where Safaricom's source IPs differ from the published
   production ranges. */
const IP_CHECK_BYPASS_ENVS = new Set(['development', 'test', 'sandbox']);
const SAFARICOM_IPS = new Set([
  '196.201.214.200', '196.201.214.206', '196.201.213.100', '196.201.214.207',
  '196.201.214.208', '196.201.213.169', '196.201.213.170', '196.201.213.171',
  '196.201.213.172', '196.201.213.173', '196.201.214.201', '196.201.214.202',
  '196.201.214.203', '196.201.214.204', '196.201.214.205', '196.201.214.209',
  '196.201.214.210', '196.201.214.211', '196.201.214.212', '196.201.214.213',
]);

function _assertSafaricomIP(req, res) {
  if (process.env.MPESA_SKIP_IP_CHECK === 'true') return true;
  const nodeEnv = process.env.NODE_ENV;
  if (nodeEnv && IP_CHECK_BYPASS_ENVS.has(nodeEnv)) return true;   // explicit non-prod only
  // Use req.ip — Express resolves this correctly when app.set('trust proxy', 1) is set.
  // DO NOT read x-forwarded-for directly: attackers can prepend a spoofed Safaricom IP
  // and split(',')[0] would match it, bypassing the check entirely.
  const ip = req.ip || '';
  if (SAFARICOM_IPS.has(ip)) return true;
  console.warn(`[mpesa] Callback rejected — unknown IP: ${ip} (NODE_ENV=${nodeEnv || 'unset'}; MPESA_SKIP_IP_CHECK=true bypasses)`);
  res.status(403).json({ ResultCode: 1, ResultDesc: 'Forbidden' });
  return false;
}

/** Recalculate invoice paid/balance/status and persist */
async function _reconcileInvoice(invoiceId, schoolId) {
  const Invoices = tenantModel('invoices', { schoolId });
  const Payments = tenantModel('payments', { schoolId });
  // amountPaid, not paid — `paid` is a dead field name nothing else in the
  // codebase reads (server/routes/finance.js's own payment-recording path
  // writes amountPaid). Writing the wrong name here left amountPaid stuck
  // at its prior value (0, for an invoice's first M-Pesa payment) forever,
  // breaking the total = amountPaid + balance invariant on that invoice.
  await settleInvoice(Invoices, Payments, { schoolId, invoiceId, floorAtZero: true, reopenVoided: true, set: { updatedAt: new Date().toISOString() } });
}

/* ══════════════════════════════════════════════════════════════
   STK PUSH — initiate payment

   Two different ways the same parent gets prompted twice — and can pay
   twice — which is the one failure this screen is not allowed to have:

   1. THE SAME INTENT ARRIVING TWICE (a flaky network, a retry, a double
      tap). The client sends an `idempotencyKey` per payment intent; the
      second call returns the ORIGINAL checkoutRequestId rather than
      starting a second prompt. That is idempotency, not an error.

   2. A NEW INTENT WHILE THE FIRST PROMPT IS STILL LIVE (the common
      real-world case: the parent saw nothing, gave up, tapped again
      20 seconds later). No client key can see this one, so the server
      refuses to start a second push for the same invoice while a pending
      attempt is inside PENDING_WINDOW — and hands back the live
      checkoutRequestId so the app can resume watching the attempt it
      already has instead of starting a race.

   After the window a new push IS allowed: a prompt that expired on the
   phone must never leave a parent unable to try again.
   ══════════════════════════════════════════════════════════════ */

const PENDING_WINDOW_MS = 120_000;   // matches how long an STK prompt lives on the handset

router.post('/stk-push', authMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { invoiceId, phone, amount, idempotencyKey } = req.body;

    if (!invoiceId || !phone || !amount) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'invoiceId, phone, and amount are required.' } });
    }
    if (typeof amount !== 'number' || amount <= 0) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'amount must be a positive number.' } });
    }

    const Transactions = tenantModel('mpesa_transactions', tenantContext(req));

    /* Guard 1 — the same intent, again. Checked before anything else so a
       retry never pays for a second config lookup, invoice read or push. */
    if (idempotencyKey) {
      const already = await Transactions.findOne({
        schoolId, idempotencyKey: String(idempotencyKey), type: 'stk_push',
      }).lean().catch(() => null);

      if (already) {
        return res.json({
          success:           true,
          duplicate:         true,
          checkoutRequestId: already.checkoutRequestId,
          merchantRequestId: already.merchantRequestId,
          txnId:             already.id,
          status:            already.status,
          message:           'This request was already sent. Check the phone for the prompt.',
        });
      }
    }

    const Schools = _model('schools');
    const school  = await Schools.findOne({ id: schoolId }).lean();
    const cfg     = _getMpesaConfig(school);
    if (!cfg) {
      return res.status(422).json({ success: false, error: { code: 'MPESA_NOT_CONFIGURED', message: 'M-Pesa is not configured for this school. Add credentials in Settings → School → M-Pesa.' } });
    }

    const Invoices = tenantModel('invoices', tenantContext(req));
    const invoice  = await Invoices.findOne({ id: invoiceId, schoolId }).lean();
    if (!invoice) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Invoice not found.' } });

    /* Paying MORE than is owed is the other half of a double charge: it
       leaves the family chasing a refund. Only enforced when the balance is
       actually known — a record with no balance is a data gap, not a reason
       to block a parent who is trying to pay. */
    if (typeof invoice.balance === 'number' && amount > invoice.balance) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'AMOUNT_EXCEEDS_BALANCE',
          message: `That is more than the ${invoice.balance} still outstanding on this invoice.`,
        },
      });
    }

    /* Guard 2 — a live prompt already waiting on the phone. */
    const pending = await Transactions.findOne({
      schoolId,
      invoiceId,
      type:      'stk_push',
      status:    'pending',
      createdAt: { $gte: new Date(Date.now() - PENDING_WINDOW_MS).toISOString() },
    }).sort({ createdAt: -1 }).lean().catch(() => null);

    if (pending) {
      return res.status(409).json({
        success:           false,
        checkoutRequestId: pending.checkoutRequestId,
        txnId:             pending.id,
        error: {
          code:    'PAYMENT_IN_PROGRESS',
          message: 'A payment request for this invoice is already waiting on the phone. Enter your M-Pesa PIN to complete it, or wait two minutes before sending a new one.',
        },
      });
    }

    const normalizedPhone = mpesa.normalizePhone(phone);
    const env             = cfg.env || (isProduction() ? 'production' : 'sandbox');
    const base            = cfg.callbackBaseUrl || process.env.PUBLIC_URL || '';
    const callbackUrl     = `${base}/api/mpesa/callback`;

    let result;
    try {
      result = await mpesa.stkPush({
        consumerKey:    cfg.consumerKey,
        consumerSecret: cfg.consumerSecret,
        shortCode:      cfg.shortCode,
        passkey:        cfg.passkey,
        phone:          normalizedPhone,
        amount,
        accountRef:     invoice.invoiceNumber || invoiceId.slice(-8),
        description:    'School Fee',
        callbackUrl,
        env,
      });
    } catch (mpesaErr) {
      console.error('[mpesa] stkPush error:', mpesaErr.message);
      return res.status(502).json({ success: false, error: { code: 'MPESA_API_ERROR', message: mpesaErr.message } });
    }

    if (result.ResponseCode !== '0') {
      return res.status(502).json({
        success: false,
        error: { code: 'MPESA_ERROR', message: result.errorMessage || result.ResponseDescription || 'M-Pesa request failed.' },
        raw: result,
      });
    }

    // Record pending transaction. The `idempotencyKey` is stored WITH the
    // attempt, and the unique index on it is what makes guard 1 survive a
    // genuine race (two requests in flight at once): the loser gets a
    // duplicate-key error and returns the winner's checkoutRequestId rather
    // than starting a second prompt.
    const txnId = _uid();
    const txnDoc = {
      id:                txnId,
      schoolId,
      invoiceId,
      studentId:         invoice.studentId,
      merchantRequestId: result.MerchantRequestID,
      checkoutRequestId: result.CheckoutRequestID,
      phone:             normalizedPhone,
      amount,
      status:            'pending',
      type:              'stk_push',
      createdAt:         new Date().toISOString(),
      updatedAt:         new Date().toISOString(),
      ...(idempotencyKey ? { idempotencyKey: String(idempotencyKey) } : {}),
    };

    try {
      await Transactions.create(txnDoc);
    } catch (recErr) {
      if (recErr?.code === 11000 && idempotencyKey) {
        const winner = await Transactions.findOne({ schoolId, idempotencyKey: String(idempotencyKey), type: 'stk_push' }).lean().catch(() => null);
        return res.json({
          success:           true,
          duplicate:         true,
          checkoutRequestId: winner?.checkoutRequestId || result.CheckoutRequestID,
          merchantRequestId: winner?.merchantRequestId || result.MerchantRequestID,
          txnId:             winner?.id || txnId,
          message:           'This request was already sent. Check the phone for the prompt.',
        });
      }
      /* The push IS live on the handset at this point, so failing the
         response would tell a parent their payment did not start when it
         did — the worst possible lie on this screen. Record the loss and
         still answer honestly. */
      console.error('[mpesa] pending transaction could not be recorded for', result.CheckoutRequestID, recErr?.message);
    }

    return res.json({
      success:           true,
      checkoutRequestId: result.CheckoutRequestID,
      merchantRequestId: result.MerchantRequestID,
      txnId,
      message:           'STK push sent. Ask the customer to enter their M-Pesa PIN on their phone.',
    });
  } catch (err) {
    console.error('[mpesa] POST /stk-push error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to initiate M-Pesa payment.' } });
  }
});

/* ══════════════════════════════════════════════════════════════
   STK STATUS — query push status
   ══════════════════════════════════════════════════════════════ */
router.get('/status/:checkoutRequestId', authMiddleware, async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const Transactions = tenantModel('mpesa_transactions', tenantContext(req));
    const txn = await Transactions.findOne({
      checkoutRequestId: req.params.checkoutRequestId,
      schoolId,
    }).lean();

    if (!txn) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Transaction not found.' } });

    // If already resolved locally, return immediately
    if (txn.status !== 'pending') {
      return res.json({ success: true, data: txn });
    }

    // Query Safaricom live if pending
    const Schools = _model('schools');
    const school  = await Schools.findOne({ id: schoolId }).lean();
    const cfg     = _getMpesaConfig(school);
    if (!cfg) return res.json({ success: true, data: txn });

    const env = cfg.env || (isProduction() ? 'production' : 'sandbox');
    let liveStatus = null;
    try {
      liveStatus = await mpesa.stkQuery({
        consumerKey:       cfg.consumerKey,
        consumerSecret:    cfg.consumerSecret,
        shortCode:         cfg.shortCode,
        passkey:           cfg.passkey,
        checkoutRequestId: req.params.checkoutRequestId,
        env,
      });
    } catch {}

    return res.json({ success: true, data: { ...txn, liveStatus } });
  } catch (err) {
    console.error('[mpesa] GET /status error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to query status.' } });
  }
});

/* ══════════════════════════════════════════════════════════════
   STK CALLBACK — Safaricom posts result here (public endpoint)
   Always respond 200 immediately — Safaricom retries on non-200.
   ══════════════════════════════════════════════════════════════ */
router.post('/callback', async (req, res) => {
  if (!_assertSafaricomIP(req, res)) return;
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

  try {
    const body = req.body?.Body?.stkCallback;
    if (!body) return;

    const checkoutRequestId = body.CheckoutRequestID;
    const resultCode        = Number(body.ResultCode);
    const now               = new Date().toISOString();

    // Bootstrap lookup — this callback carries no auth/JWT, so the tenant
    // isn't known yet. checkoutRequestId is Safaricom's own unique ID, and
    // this is the query that DISCOVERS the tenant; it cannot itself be
    // tenant-scoped. Every subsequent query in this handler uses the
    // resolved txn.schoolId via tenantModel().
    const Transactions = _model('mpesa_transactions');
    const txn = await Transactions.findOne({ checkoutRequestId }).lean();
    if (!txn) {
      console.warn('[mpesa] callback: unknown checkoutRequestId', checkoutRequestId);
      return;
    }
    const ScopedTransactions = tenantModel('mpesa_transactions', { schoolId: txn.schoolId });

    if (resultCode !== 0) {
      await ScopedTransactions.updateOne({ checkoutRequestId, schoolId: txn.schoolId }, {
        $set: { status: 'failed', resultCode, resultDesc: body.ResultDesc, updatedAt: now },
      });
      console.log(`[mpesa] STK failed — ${checkoutRequestId} — ${body.ResultDesc}`);
      return;
    }

    // Parse callback metadata
    const items = body.CallbackMetadata?.Item || [];
    const meta  = {};
    items.forEach(({ Name, Value }) => { meta[Name] = Value; });

    const amount    = Number(meta.Amount);
    const mpesaCode = String(meta.MpesaReceiptNumber || '');

    // Atomically claim this transaction for completion — only the FIRST
    // callback delivery to reach this line matches (status starts as
    // anything other than 'completed') and proceeds to create a Payment.
    // A retried/duplicate callback — a documented Safaricom behavior, not
    // an edge case — finds status already 'completed', matches nothing,
    // and is skipped before it can create a second Payment record.
    const claimed = await ScopedTransactions.findOneAndUpdate(
      { checkoutRequestId, schoolId: txn.schoolId, status: { $ne: 'completed' } },
      { $set: { status: 'completed', mpesaReceiptNumber: mpesaCode, amount, paidAt: now, updatedAt: now } },
    ).lean();

    if (!claimed) {
      console.log(`[mpesa] callback for ${checkoutRequestId} already processed — skipping duplicate payment`);
      return;
    }

    // Record payment on the invoice
    const Invoices = tenantModel('invoices', { schoolId: txn.schoolId });
    const invoice  = await Invoices.findOne({ id: txn.invoiceId, schoolId: txn.schoolId }).lean();
    if (!invoice) return;

    const Payments = tenantModel('payments', { schoolId: txn.schoolId });
    let receiptNum = mpesaCode;
    // Same collision guard as POST /api/finance/payments: walk past receipt
    // numbers this school's ledger already holds. On failure this keeps the
    // M-Pesa code as the number, which is unique on its own.
    try {
      receiptNum = await nextReceiptNumber(
        txn.schoolId,
        (num) => Payments.exists({ schoolId: txn.schoolId, receiptNumber: num }).then(hit => hit !== null)
      );
    } catch {}

    // Denormalized, same as POST /api/finance/payments does — without
    // it, PaymentsTab.jsx falls back to showing the raw studentId.
    let studentName = invoice.studentName;
    if (!studentName) {
      const student = await tenantModel('students', { schoolId: txn.schoolId })
        .findOne({ id: invoice.studentId, schoolId: txn.schoolId }).select('firstName lastName').lean();
      if (student) studentName = `${student.firstName} ${student.lastName}`.trim();
    }

    await Payments.create({
      id:            _uid(),
      schoolId:      txn.schoolId,
      invoiceId:     txn.invoiceId,
      studentId:     invoice.studentId,
      studentName,
      receiptNumber: receiptNum,
      amount,
      method:        'mpesa',
      mpesaCode,
      phone:         txn.phone,
      paidAt:        now,
      note:          `M-Pesa STK · ${mpesaCode}`,
      createdAt:     now,
      updatedAt:     now,
    });

    await _reconcileInvoice(txn.invoiceId, txn.schoolId);
    console.log(`[mpesa] ✓ STK reconciled — invoice ${txn.invoiceId} · ${mpesaCode} · KES ${amount}`);
  } catch (err) {
    console.error('[mpesa] callback processing error:', err);
  }
});

/* ══════════════════════════════════════════════════════════════
   C2B — direct Paybill payments (customer pays via M-Pesa menu)
   ══════════════════════════════════════════════════════════════ */

/* Register C2B callback URLs with Safaricom (admin only) */
router.post('/c2b/register', authMiddleware, async (req, res) => {
  try {
    // v5.279.0: Admin, or "Configure M-Pesa Integration" ticked under Finance (strict).
    if (!_isAdmin(req) && !(await hasExplicitSubGrant(req, 'finance', 'mpesa', 'update'))) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Needs Admin, or Edit on Finance → Configure M-Pesa Integration.' } });
    }
    const { schoolId } = req.jwtUser;
    const Schools = _model('schools');
    const school  = await Schools.findOne({ id: schoolId }).lean();
    const cfg     = _getMpesaConfig(school);
    if (!cfg) {
      return res.status(422).json({ success: false, error: { code: 'MPESA_NOT_CONFIGURED', message: 'M-Pesa not configured.' } });
    }
    const base   = cfg.callbackBaseUrl || process.env.PUBLIC_URL || '';
    const env    = cfg.env || (isProduction() ? 'production' : 'sandbox');
    const result = await mpesa.registerC2BUrls({
      consumerKey:     cfg.consumerKey,
      consumerSecret:  cfg.consumerSecret,
      shortCode:       cfg.shortCode,
      validationUrl:   `${base}/api/mpesa/c2b/validation`,
      confirmationUrl: `${base}/api/mpesa/c2b/confirmation`,
      env,
    });
    res.json({ success: true, data: result });
  } catch (err) {
    console.error('[mpesa] POST /c2b/register error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to register C2B URLs.' } });
  }
});

/* Safaricom C2B validation — called before confirming payment */
router.post('/c2b/validation', (req, res) => {
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

/* Safaricom C2B confirmation — called when payment is confirmed */
router.post('/c2b/confirmation', async (req, res) => {
  if (!_assertSafaricomIP(req, res)) return;
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

  let _recoveryRelease = null;
  try {
    const {
      TransID, TransAmount,
      BusinessShortCode, BillRefNumber, MSISDN,
    } = req.body;

    if (!TransID) return;
    const transId = String(TransID);

    // Identify school by Paybill short code
    const Schools = _model('schools');
    const holder  = { 'mpesa.shortCode': String(BusinessShortCode), isDemo: { $ne: true } };
    const school  = await Schools.findOne(holder).lean();
    if (!school) {
      console.warn(`[mpesa] C2B: unknown shortCode ${BusinessShortCode}`);
      return;
    }
    // Two schools with one Paybill: never guess whose money it is. Settings refuses the second one (v5.334.0).
    const twin = await Schools.findOne({ ...holder, id: { $ne: school.id } }).lean();
    if (twin && twin.id !== school.id) {
      console.error(`[mpesa] C2B ${TransID} NOT recorded: shortCode ${BusinessShortCode} is set on both ${school.id} and ${twin.id}`);
      return;
    }

    const now    = new Date().toISOString();
    const amount = Number(TransAmount);
    if (!Number.isFinite(amount)) {
      console.warn(`[mpesa] C2B: bad TransAmount "${TransAmount}" for ${transId} — skipping`);
      return;
    }

    const Transactions = tenantModel('mpesa_transactions', { schoolId: school.id });

    /* Security audit 2026-12 (P0-4): Safaricom RETRIES a C2B
       confirmation — the documented behaviour the STK path already
       defends against with its atomic checkoutRequestId claim. This
       handler used to create Transactions + Payments unconditionally
       on every delivery: a retry made a second Payments row,
       _reconcileInvoice re-summed all payments, amountPaid inflated,
       the invoice flipped to 'paid' wrongly, and the ledger
       double-counted the revenue. First delivery processes; every
       retry is skipped. */
    const already = await Transactions.findOne({
      schoolId: school.id, mpesaReceiptNumber: transId, type: 'c2b',
    }).lean().catch(() => null);

    let skipTxnInsert = false;
    let recoveryClaimId = null;
    let paymentRecorded = false;
    const releaseRecoveryClaim = async () => {
      if (!recoveryClaimId || paymentRecorded) return;
      await Transactions.updateOne(
        { _id: recoveryClaimId, schoolId: school.id, paymentClaimed: true },
        { $set: { paymentClaimed: false, updatedAt: new Date().toISOString() } },
      ).catch(() => {});
      recoveryClaimId = null;
    };
    _recoveryRelease = releaseRecoveryClaim;
    if (already) {
      const PaidCheck = tenantModel('payments', { schoolId: school.id });
      const paid = await PaidCheck.exists({ schoolId: school.id, mpesaCode: transId });
      if (paid) {
        console.log(`[mpesa] C2B ${transId} already processed — skipping duplicate delivery`);
        return;
      }
      /* Payment-loss recovery (reviewer reconciliation F3): a previous
         delivery inserted the transaction then died before the Payments
         row landed. Skipping forever would leave a paid invoice unpaid;
         recover the missing half instead — no transaction insert, the
         payment + reconcile below still run. */
      /* Atomic recovery claim (PR #59 re-review F1): two overlapping
         redeliveries can both observe txn-exists/payment-missing.
         Claim the row first (paymentClaimed != true, or a claim older
         than 5 minutes); the loser skips. Released below if this
         delivery does not record the payment. */
      const claimCutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      const claimedRecovery = await Transactions.findOneAndUpdate(
        { _id: already._id, schoolId: school.id, type: 'c2b', $or: [{ paymentClaimed: { $ne: true } }, { paymentClaimedAt: { $lt: claimCutoff } }] },
        { $set: { paymentClaimed: true, paymentClaimedAt: now, updatedAt: now } },
        { new: true },
      ).lean().catch(() => null);
      if (!claimedRecovery) {
        console.log(`[mpesa] C2B ${transId} recovery already claimed by another delivery - skipping`);
        return;
      }
      console.log(`[mpesa] C2B ${transId} transaction exists but payment is missing — recovering`);
      skipTxnInsert = true;
      recoveryClaimId = already._id;
    }

    if (!skipTxnInsert) {
      try {
        await Transactions.create({
          id:                _uid(),
          schoolId:          school.id,
          type:              'c2b',
          mpesaReceiptNumber: transId,
          phone:             MSISDN,
          amount,
          accountRef:        BillRefNumber,
          status:            'completed',
          createdAt:         now,
          updatedAt:         now,
        });
      } catch (recErr) {
        /* The unique partial index on (schoolId, mpesaReceiptNumber) for
           type c2b is the race backstop — two deliveries in flight at
           once: the loser gets a duplicate-key error and skips, exactly
           like guard 1's idempotencyKey loser on the STK path. The
           keyPattern check keeps an unrelated E11000 (any other index on
           this collection) from being mistaken for the race. */
        if (recErr?.code === 11000 && recErr.keyPattern && 'mpesaReceiptNumber' in recErr.keyPattern) {
          console.log(`[mpesa] C2B ${transId} lost the insert race — duplicate delivery skipped`);
          return;
        }
        throw recErr;
      }
    }

    // Match BillRefNumber to invoice number for auto-reconciliation
    const Invoices = tenantModel('invoices', { schoolId: school.id });
    const invoice  = await Invoices.findOne({ schoolId: school.id, invoiceNumber: BillRefNumber }).lean();
    if (!invoice) {
      // An extra (not school fee) invoice? Otherwise it waits under Finance → Payments → Unmatched M-Pesa (v5.329.0).
      await releaseRecoveryClaim();
      const row = await Transactions.findOne({ schoolId: school.id, mpesaReceiptNumber: transId, type: 'c2b' }).select('id').lean();
      const placed = row && await placePaybill({ schoolId: school.id, txnId: row.id, typedRef: BillRefNumber });
      if (placed) { console.log(`[mpesa] ✓ C2B ${transId} placed on ${placed.receipt.invoiceNumber}`); return; }
      console.log(`[mpesa] C2B ${transId} received — no matching invoice for ref "${BillRefNumber}"`);
      return;
    }

    const Payments = tenantModel('payments', { schoolId: school.id });
    let receiptNum = transId;
    // Collision guard, same as the STK path above and POST /api/finance/payments.
    try {
      receiptNum = await nextReceiptNumber(
        school.id,
        (num) => Payments.exists({ schoolId: school.id, receiptNumber: num }).then(hit => hit !== null)
      );
    } catch {}

    // Denormalized, same as POST /api/finance/payments does — without
    // it, PaymentsTab.jsx falls back to showing the raw studentId.
    let studentName = invoice.studentName;
    if (!studentName) {
      const student = await tenantModel('students', { schoolId: school.id })
        .findOne({ id: invoice.studentId, schoolId: school.id }).select('firstName lastName').lean();
      if (student) studentName = `${student.firstName} ${student.lastName}`.trim();
    }

    await Payments.create({
      id:            _uid(),
      schoolId:      school.id,
      invoiceId:     invoice.id,
      studentId:     invoice.studentId,
      studentName,
      receiptNumber: receiptNum,
      amount,
      method:        'mpesa',
      mpesaCode:     transId,
      phone:         MSISDN,
      paidAt:        now,
      note:          `M-Pesa C2B · ${transId}`,
      createdAt:     now,
      updatedAt:     now,
    });

    paymentRecorded = true;
    await _reconcileInvoice(invoice.id, school.id);
    console.log(`[mpesa] ✓ C2B reconciled — invoice ${invoice.id} · ${transId} · KES ${amount}`);
  } catch (err) {
    if (_recoveryRelease) await _recoveryRelease().catch(() => {});
    console.error('[mpesa] C2B confirmation processing error:', err);
  }
});

/* ══════════════════════════════════════════════════════════════
   TRANSACTIONS — list M-Pesa transactions for this school
   ══════════════════════════════════════════════════════════════ */
// v5.329.0: every sign-in, parents included, could list the school's M-Pesa payments and phone numbers.
router.get('/transactions', authMiddleware, rbac('finance', 'read', 'payments'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const Transactions = tenantModel('mpesa_transactions', tenantContext(req));
    const filter = { schoolId };
    if (req.query.invoiceId) filter.invoiceId = req.query.invoiceId;
    if (req.query.status)    filter.status    = req.query.status;

    const docs = await Transactions.find(filter)
      .sort({ createdAt: -1 })
      .limit(Number(req.query.limit) || 100)
      .lean();

    res.json({ success: true, data: docs });
  } catch (err) {
    console.error('[mpesa] GET /transactions error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to fetch transactions.' } });
  }
});

/* ══════════════════════════════════════════════════════════════
   MSINGI SUBSCRIPTION PAYMENT
   Schools pay their Msingi platform subscription via M-Pesa.
   Uses the platform's own Daraja credentials (env vars), NOT
   the school's own M-Pesa credentials.
   Restricted to admin / principal / deputy only.
   ══════════════════════════════════════════════════════════════ */

/* Portal tier rates — single source of truth in pricing.js */
const { STUDENT_RATE } = require('../config/pricing');
/* Map legacy plan keys → portal tier keys (backward compat) */
const _LEGACY_TO_TIER = { core: 'base', standard: 'student', premium: 'family' };

/* POST /api/mpesa/subscription — initiate subscription payment */
router.post('/subscription', authMiddleware, async (req, res) => {
  try {
    if (!_isPrincipalOrAdmin(req)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Only school admin or principal can initiate subscription payments.' } });
    }

    const { schoolId } = req.jwtUser;
    const { phone } = req.body;

    if (!phone) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'phone is required.' } });
    }

    // The tier being paid for is derived from the school's own current plan —
    // never from the request body. Platform admin is the sole authority over
    // which tier a school is on (set via PATCH /api/platform/schools/:id);
    // this endpoint only ever collects payment for whatever tier that is.
    // A school admin can no longer self-select a different tier here.
    const Schools = _model('schools');
    const school  = await Schools.findOne({ id: schoolId }).lean();

    const rawTier    = _LEGACY_TO_TIER[school?.plan] || school?.plan || null;
    const targetPlan = rawTier;
    const rate       = STUDENT_RATE[rawTier];
    if (!rate) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: `This school's plan (${school?.plan || 'not set'}) isn't a self-service tier. Contact platform admin to set a Base, Student, or Family plan, or sales for Enterprise.` } });
    }
    // Student count used to come straight from the request body — a school
    // admin could type any number, including one lower than their real
    // enrollment, and pay Msingi less than owed for its own subscription.
    // Same integrity gap the tier check above already closes for `plan`:
    // never trust client-supplied billing inputs, recompute them server-side.
    // Matches createBillingSnapshot()'s own count (billing.js) exactly, so
    // this route and the "Generate invoice" path always agree.
    const count  = Math.max(1, await tenantModel('students', tenantContext(req)).countDocuments({ schoolId, status: 'active' }));

    /* If the first invoice carries a referral discount, collect exactly what
       that invoice says — not the gross rate × count, which would quietly
       claw the promised incentive back at the M-Pesa prompt. */
    const Snapshots   = tenantModel('billing_snapshots', tenantContext(req));
    const pendingSnap = await Snapshots.findOne({ schoolId, status: 'pending' }).sort({ generatedAt: -1 }).lean();
    const amount = pendingSnap?.referralDiscount
      ? Math.max(0, Number(pendingSnap.totalAmount) || 0)
      : rate * count;

    if (amount < 1) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'NOTHING_DUE',
          message: 'Your referral credit covers this invoice in full, so there is no payment to collect. Contact support if you believe this is wrong.',
        },
      });
    }

    // Platform M-Pesa credentials (separate from school's own credentials)
    const consumerKey    = process.env.MSINGI_MPESA_CONSUMER_KEY;
    const consumerSecret = process.env.MSINGI_MPESA_CONSUMER_SECRET;
    const shortCode      = process.env.MSINGI_MPESA_SHORTCODE;
    const passkey        = process.env.MSINGI_MPESA_PASSKEY;
    const env            = process.env.MSINGI_MPESA_ENV || 'sandbox';
    const base           = process.env.PUBLIC_URL || '';

    if (!consumerKey || !consumerSecret || !shortCode || !passkey) {
      console.error('[mpesa/subscription] Platform M-Pesa credentials not configured');
      return res.status(503).json({ success: false, error: { code: 'NOT_CONFIGURED', message: 'Subscription payments are not yet enabled. Contact support.' } });
    }

    const normalizedPhone = mpesa.normalizePhone(phone);
    const callbackUrl     = `${base}/api/mpesa/subscription/callback`;

    let result;
    try {
      result = await mpesa.stkPush({
        consumerKey, consumerSecret, shortCode, passkey,
        phone:      normalizedPhone,
        amount,
        accountRef: school?.shortName || school?.slug || schoolId.slice(-8),
        description: `Msingi ${targetPlan} plan`,
        callbackUrl,
        env,
      });
    } catch (mpesaErr) {
      console.error('[mpesa/subscription] stkPush error:', mpesaErr.message);
      return res.status(502).json({ success: false, error: { code: 'MPESA_API_ERROR', message: mpesaErr.message } });
    }

    if (result.ResponseCode !== '0') {
      return res.status(502).json({ success: false, error: { code: 'MPESA_ERROR', message: result.ResponseDescription || 'M-Pesa request failed.' } });
    }

    // Record pending subscription transaction
    const Transactions = tenantModel('mpesa_transactions', tenantContext(req));
    const txnId = _uid();
    // Fetch current academic year + pending invoice term for callback reconciliation
    const schoolDoc    = await _model('schools').findOne({ id: schoolId }).select('academicYear').lean();
    await Transactions.create({
      id:                txnId,
      schoolId,
      type:              'subscription',
      plan:              targetPlan,
      academicYear:      schoolDoc?.academicYear || '',
      term:              pendingSnap?.term || null,
      merchantRequestId: result.MerchantRequestID,
      checkoutRequestId: result.CheckoutRequestID,
      phone:             normalizedPhone,
      amount,
      status:            'pending',
      createdAt:         new Date().toISOString(),
      updatedAt:         new Date().toISOString(),
    });

    return res.json({
      success:           true,
      checkoutRequestId: result.CheckoutRequestID,
      txnId,
      amount,
      plan:              targetPlan,
      message:           `STK push sent for KES ${amount.toLocaleString()}. Enter your M-Pesa PIN to complete the ${targetPlan} plan subscription.`,
    });
  } catch (err) {
    console.error('[mpesa] POST /subscription error:', err);
    res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Failed to initiate subscription payment.' } });
  }
});

/* POST /api/mpesa/subscription/callback — Safaricom posts result (public) */
router.post('/subscription/callback', async (req, res) => {
  if (!_assertSafaricomIP(req, res)) return;
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });

  try {
    const body = req.body?.Body?.stkCallback;
    if (!body) return;

    const checkoutRequestId = body.CheckoutRequestID;
    const resultCode        = Number(body.ResultCode);
    const now               = new Date().toISOString();

    // Bootstrap lookup — same reasoning as the invoice-payment callback
    // above: no auth/JWT on this route, so the tenant isn't known until
    // this query resolves it via Safaricom's checkoutRequestId.
    const Transactions = _model('mpesa_transactions');
    const txn = await Transactions.findOne({ checkoutRequestId, type: 'subscription' }).lean();
    if (!txn) {
      console.warn('[mpesa/subscription] callback: unknown checkoutRequestId', checkoutRequestId);
      return;
    }
    const ScopedTransactions = tenantModel('mpesa_transactions', { schoolId: txn.schoolId });

    if (resultCode !== 0) {
      await ScopedTransactions.updateOne({ checkoutRequestId }, {
        $set: { status: 'failed', resultCode, resultDesc: body.ResultDesc, updatedAt: now },
      });
      console.log(`[mpesa/subscription] STK failed — ${checkoutRequestId} — ${body.ResultDesc}`);
      return;
    }

    const items = body.CallbackMetadata?.Item || [];
    const meta  = {};
    items.forEach(({ Name, Value }) => { meta[Name] = Value; });

    const paidAmount = Number(meta.Amount);
    const mpesaCode  = String(meta.MpesaReceiptNumber || '');

    // Same atomic claim as the invoice-payment callback above — prevents a
    // retried callback from re-running plan activation a second time.
    const claimed = await ScopedTransactions.findOneAndUpdate(
      { checkoutRequestId, type: 'subscription', status: { $ne: 'completed' } },
      { $set: { status: 'completed', mpesaReceiptNumber: mpesaCode, amount: paidAmount, paidAt: now, updatedAt: now } },
    ).lean();

    if (!claimed) {
      console.log(`[mpesa/subscription] callback for ${checkoutRequestId} already processed — skipping`);
      return;
    }

    // Activate the school's plan until end of current term (90 days fallback)
    const Schools = _model('schools');
    // Find the term end date from school settings if possible
    const school = await Schools.findOne({ id: txn.schoolId }).lean();
    const termDates = school?.termDates || [];
    // Try to find an end date for the paid term — use invoiceRef to extract term number
    let planExpiry;
    if (txn.term && termDates.length) {
      const termDef = termDates.find(t => t.term === txn.term);
      planExpiry = termDef?.endDate
        ? new Date(termDef.endDate + 'T23:59:59Z').toISOString()
        : new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
    } else {
      planExpiry = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
    }

    await Schools.updateOne({ id: txn.schoolId }, {
      $set: {
        plan:          txn.plan,
        planExpiresAt: planExpiry,
        planPaidAt:    now,
        planMpesaCode: mpesaCode,
        updatedAt:     now,
      },
    });

    /* Renewal must restore portal access immediately, not on the next cache
       tick (60s) — the school has just paid. */
    try { require('../middleware/plan').invalidatePlanCache(txn.schoolId); } catch { /* non-fatal */ }

    // Mark the billing snapshot as paid (if one exists for this term)
    const Snapshots = tenantModel('billing_snapshots', { schoolId: txn.schoolId });
    await Snapshots.updateOne(
      { schoolId: txn.schoolId, status: 'pending', academicYear: txn.academicYear },
      { $set: { status: 'paid', paidAt: now, mpesaCode, paidAmount, updatedAt: now } }
    );

    /* Referral conversion: only the FIRST subscription payment earns the
       referrer's bounty. recordConversion re-checks that (a renewal must
       not pay twice) and is idempotent per school. Non-fatal — the
       payment itself has already succeeded. */
    try {
      await referralService.recordConversion({
        schoolId: txn.schoolId,
        trigger: 'subscription_payment',
        amountPaid: paidAmount,
        reference: mpesaCode,
      });
    } catch (refErr) {
      console.error('[mpesa/subscription] referral conversion failed:', refErr.message);
    }

    console.log(`[mpesa/subscription] ✓ Plan activated — school ${txn.schoolId} → ${txn.plan} until ${planExpiry} · ${mpesaCode} · KSh ${paidAmount}`);
  } catch (err) {
    console.error('[mpesa/subscription] callback processing error:', err);
  }
});

/* GET /api/mpesa/subscription/plans — public pricing info */
router.get('/subscription/plans', (req, res) => {
  const { PORTAL_TIERS } = require('../config/pricing');
  res.json({
    success: true,
    model:   'per_student_per_term',
    currency: 'KES',
    data: PORTAL_TIERS.map(t => ({
      key:         t.key,
      name:        t.name,
      ratePerTerm: t.ratePerTerm,
      description: t.description,
      portals:     t.portals,
    })),
  });
});

module.exports = router;
// Reused by parent-portal.js/student-portal.js to derive a client-safe
// "has this school configured M-Pesa" boolean — the raw school.mpesa
// object itself (consumerKey/consumerSecret/passkey) is never sent to
// either portal's dashboard response, same exclusion as the main
// session's own slimmed school shape (see store/auth.js's header).
module.exports._getMpesaConfig = _getMpesaConfig;
