/* ============================================================
   Msingi — /api/wrapped  (Wrapped recaps, Phase 2)

   GET /api/wrapped/student          — student's own deck, or a
                                       parent's deck for ONE child
                                       (?studentId=)
   GET /api/wrapped/parent           — guardian's family decks,
                                       one per linked child, never
                                       a sibling comparison
   POST /api/wrapped/regenerate      — force a rebuild now (owner
                                       only; admin may force any)

   Period selection: ?period=term|year (default term; ?periodType is
   accepted as the same value under its fuller name), plus optional
   ?academicYearId / ?termId. Without them the live current period is
   resolved (same algorithm every picker uses).

   Decks are cached in wrapped_snapshots; a cache hit never
   re-notifies (wrapped_ready fires once per snapshot build).
   ============================================================ */
'use strict';

const express = require('express');
const { z }    = require('zod');

const { authMiddleware } = require('../middleware/auth');
const { ok, created, fail, E } = require('../utils/response');
const { linkedStudentIds } = require('../utils/self-service-scope');
const wrapped = require('../services/wrappedService');

const router = express.Router();

/* Period selection. `period` is the form the mobile/web clients send
   (?period=term|year); `periodType` is accepted as the same value under
   its fuller name so both spellings work, newest clients first. */
const PeriodQuery = z.object({
  period:         z.enum(['term', 'year']).optional(),
  periodType:     z.enum(['term', 'year']).optional(),
  academicYearId: z.string().max(100).optional(),
  termId:         z.string().max(100).optional(),
}).transform((q) => ({
  periodType:     q.period || q.periodType || 'term',
  academicYearId: q.academicYearId,
  termId:         q.termId,
}));

/* Ownership — the same linkedStudentIds union every self-service
   surface already trusts (studentIds ∪ guardianOf). */
function _childDenial(user, studentId) {
  if (user.role === 'student') {
    return user.studentId === studentId ? null : 'Students can only view their own recap.';
  }
  if (user.role === 'parent' || user.role === 'guardian') {
    return linkedStudentIds(user).includes(studentId) ? null : 'That child is not linked to your account.';
  }
  if (user.role === 'admin' || user.role === 'superadmin') return null;
  return 'Your role cannot view this recap.';
}

/* ---- GET /student -------------------------------------------
   No ?studentId: a student gets their own deck; a parent gets a
   deck for each linked child (their portal already switches child,
   but returning all is convenient and safe). With ?studentId the
   response is a single deck, ownership-checked. */
router.get('/student', authMiddleware, async (req, res) => { /* rbac: ownership enforced in handler via _childDenial / linkedStudentIds scope */
  try {
    const parsed = PeriodQuery.safeParse(req.query || {});
    if (!parsed.success) return E.badRequest(res, 'Invalid period selection.');
    const q = parsed.data;
    const user = req.jwtUser;
    const ctx = { schoolId: user.schoolId };

    const requested = req.query.studentId ? String(req.query.studentId) : null;
    let studentIds = [];
    if (requested) {
      const denial = _childDenial(user, requested);
      if (denial) return E.forbidden(res, denial);
      studentIds = [requested];
    } else if (user.role === 'student') {
      if (!user.studentId) return E.badRequest(res, 'No student is linked to this account.');
      studentIds = [user.studentId];
    } else if (user.role === 'parent' || user.role === 'guardian') {
      studentIds = linkedStudentIds(user);
      if (!studentIds.length) return E.badRequest(res, 'No children are linked to this account.');
    } else if (user.role === 'admin' || user.role === 'superadmin') {
      // Admins must name a child — the family listing is not theirs.
      return E.badRequest(res, 'Pass ?studentId= to load a recap as staff.');
    } else {
      return E.forbidden(res, 'Your role cannot view recaps.');
    }

    const period = await wrapped._resolvePeriod(ctx, {
      periodType: q.periodType || 'term',
      academicYearId: q.academicYearId || null,
      termId: q.termId || null,
    });
    if (period.error) return E.badRequest(res, period.error);

    const decks = [];
    for (const studentId of studentIds) {
      const { snapshot, built } = await wrapped.getOrBuild({ ctx, audience: 'student', subjectId: studentId, period });
      if (built) await wrapped.notifyWrappedReady({ ctx, audience: 'student', subjectId: studentId, period, snapshot });
      decks.push(snapshot);
    }

    if (requested) {
      if (!decks.length) return E.notFound(res, 'No recap data for this student.');
      return ok(res, decks[0]);
    }
    return ok(res, { audience: 'student', periodLabel: period.label, decks });
  } catch (err) {
    console.error('[wrapped GET /student]', err);
    return E.serverError(res);
  }
});

/* ---- GET /parent --------------------------------------------
   The guardian's own family deck: one deck per linked child plus
   family-level cards (positive-only fees, school messages). */
router.get('/parent', authMiddleware, async (req, res) => { /* rbac: ownership enforced in handler via _childDenial / linkedStudentIds scope */
  try {
    const parsed = PeriodQuery.safeParse(req.query || {});
    if (!parsed.success) return E.badRequest(res, 'Invalid period selection.');
    const q = parsed.data;
    const user = req.jwtUser;
    if (!(user.role === 'parent' || user.role === 'guardian' || user.role === 'admin' || user.role === 'superadmin')) {
      return E.forbidden(res, 'Family recaps are for guardians.');
    }
    const ctx = { schoolId: user.schoolId };
    const period = await wrapped._resolvePeriod(ctx, {
      periodType: q.periodType || 'term',
      academicYearId: q.academicYearId || null,
      termId: q.termId || null,
    });
    if (period.error) return E.badRequest(res, period.error);

    const { snapshot, built } = await wrapped.getOrBuild({ ctx, audience: 'parent', subjectId: user.userId, period });
    if (built) await wrapped.notifyWrappedReady({ ctx, audience: 'parent', subjectId: user.userId, period, snapshot });
    return ok(res, snapshot);
  } catch (err) {
    console.error('[wrapped GET /parent]', err);
    return E.serverError(res);
  }
});

/* ---- POST /regenerate ---------------------------------------
   Owner-forced rebuild of their own cached deck. Admin may force
   any deck in their school. Always rebuilds — never serves cache. */
router.post('/regenerate', authMiddleware, async (req, res) => { /* rbac: ownership enforced in handler via _childDenial / linkedStudentIds scope */
  try {
    const parsed = z.object({
      audience: z.enum(['student', 'parent']),
      studentId: z.string().max(100).optional(),
    }).safeParse(req.body || {});
    if (!parsed.success) return E.badRequest(res, 'audience (student|parent) is required.');
    const { audience, studentId } = parsed.data;
    const user = req.jwtUser;
    const ctx = { schoolId: user.schoolId };

    const periodQ = PeriodQuery.safeParse(req.body || {});
    const q = periodQ.success ? periodQ.data : {};
    const period = await wrapped._resolvePeriod(ctx, {
      periodType: q.periodType || 'term',
      academicYearId: q.academicYearId || null,
      termId: q.termId || null,
    });
    if (period.error) return E.badRequest(res, period.error);

    let subjectId;
    if (audience === 'student') {
      if (!studentId) return E.badRequest(res, 'studentId is required for a student deck.');
      const denial = _childDenial(user, studentId);
      if (denial) return E.forbidden(res, denial);
      subjectId = studentId;
    } else {
      if (user.role !== 'parent' && user.role !== 'guardian') {
        return E.forbidden(res, 'Family recaps are for guardians.');
      }
      subjectId = user.userId;
    }

    /* Force: delete the cached row so getOrBuild recomputes. */
    const { tenantModel } = require('../utils/tenant-model');
    await tenantModel('wrapped_snapshots', ctx).deleteMany({
      schoolId: ctx.schoolId,
      periodType: period.periodType,
      academicYearId: period.academicYearId ?? null,
      termId: period.periodType === 'term' ? (period.termId ?? null) : null,
      audience,
      subjectId,
    });

    const { snapshot, built } = await wrapped.getOrBuild({ ctx, audience, subjectId, period });
    if (built) await wrapped.notifyWrappedReady({ ctx, audience, subjectId, period, snapshot });
    return created(res, snapshot);
  } catch (err) {
    console.error('[wrapped POST /regenerate]', err);
    return E.serverError(res);
  }
});

module.exports = router;
