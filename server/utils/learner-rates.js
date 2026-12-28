'use strict';
/* ============================================================
   Msingi — what a part-time learner pays (v5.322.0)

   learner_rates: { id, schoolId, studentId | applicationId, basis, amount }
   One per learner (or per application, until they are enrolled).

   Kept apart from the student record on purpose: student documents reach
   teachers, class lists, portals and exports. A rate is only ever returned
   by a Finance-gated route.
   ============================================================ */
const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');
const { tenantModel, tenantContext } = require('./tenant-model');
const AuditService = require('../services/audit');
const { effectivePerms } = require('../middleware/rbac');

const RATE_BASES = ['hour', 'day', 'week', 'month', 'term'];
const RateSchema = z.object({
  basis:  z.enum(RATE_BASES),
  amount: z.number().min(0).max(100_000_000),
});

const _view = d => (d ? { basis: d.basis, amount: d.amount, updatedAt: d.updatedAt } : null);
const _owner = o => (o.studentId ? { studentId: o.studentId } : { applicationId: o.applicationId });

/** Setting a rate needs Create or Edit on Finance. Fails closed. */
async function canSetRates(req) {
  try {
    const perms = await effectivePerms(req);
    if (perms === true) return true;
    const finance = Array.isArray(perms?.finance) ? perms.finance : [];
    return finance.includes('create') || finance.includes('update');
  } catch (err) {
    console.error('[learner-rates]', err.message);
    return false;
  }
}

/**
 * Reads `partTimeRate` from a request body.
 * undefined = not sent; null = remove; { basis, amount } = save.
 */
async function rateFromBody(req) {
  const raw = req.body?.partTimeRate;
  if (raw === undefined) return { rate: undefined };
  if (!(await canSetRates(req))) return { forbidden: 'Only someone with Finance access can set what a learner pays.' };
  if (raw === null) return { rate: null };
  const r = RateSchema.safeParse(raw);
  if (!r.success) return { error: [{ field: 'partTimeRate', message: 'Give the rate as an amount (0 or more) per hour, day, week, month or term.' }] };
  return { rate: r.data };
}

async function getRate(ctx, schoolId, owner) {
  return _view(await tenantModel('learner_rates', ctx).findOne({ schoolId, ..._owner(owner) }).sort({ updatedAt: -1 }).lean());
}

/** Saves (or, with null, removes) a rate. An unchanged rate writes nothing. */
async function saveRate(req, owner, rate) {
  if (rate === undefined) return;
  const { schoolId, userId } = req.jwtUser;
  const ctx    = tenantContext(req);
  const Rates  = tenantModel('learner_rates', ctx);
  const filter = { schoolId, ..._owner(owner) };
  const before = await getRate(ctx, schoolId, owner);
  if (rate === null ? !before : (before?.basis === rate.basis && before?.amount === rate.amount)) return;
  AuditService.log({
    action: 'finance.learner_rate_changed', actor: req.jwtUser, schoolId,
    target: { type: owner.studentId ? 'student' : 'admission', id: owner.studentId || owner.applicationId },
    details: { before: before && { basis: before.basis, amount: before.amount }, after: rate }, req,
  });
  if (rate === null) { await Rates.deleteMany(filter); return; }
  const now = new Date().toISOString();
  await Rates.findOneAndUpdate(filter,
    { $set: { basis: rate.basis, amount: rate.amount, updatedBy: userId, updatedAt: now },
      $setOnInsert: { id: uuidv4(), ...filter, createdBy: userId, createdAt: now } },
    { upsert: true, new: true });
}

/** On enrolment: the agreed rate follows the applicant, unless one is already set. */
async function carryRateToStudent(req, applicationId, studentId) {
  const { schoolId } = req.jwtUser;
  const ctx = tenantContext(req);
  if (!applicationId || !studentId || await getRate(ctx, schoolId, { studentId })) return;
  const agreed = await getRate(ctx, schoolId, { applicationId });
  if (agreed) await saveRate(req, { studentId }, { basis: agreed.basis, amount: agreed.amount });
}

module.exports = { RATE_BASES, canSetRates, rateFromBody, getRate, saveRate, carryRateToStudent };
