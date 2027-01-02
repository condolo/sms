/* ============================================================
   Msingi — /api/timetable/generate  (automatic timetable, v5.269.0)

   The generator fills one section (or chosen classes) from the
   teaching assignments, following the hard rules (no clashes, teacher
   availability, room types, doubles) and the school's timetable rules.
   It works on the DRAFT only: nothing reaches teachers, students or
   parents until the timetabler publishes as usual.

   Routes (mounted before /api/timetable so they win over its /:id):
     POST /precheck            { scope }            what can't fit, before generating
     POST /                    { scope }            generate; stores a run, returns its summary
     GET  /runs                                     recent runs (newest first)
     GET  /runs/:id/students                        each student's free lessons in that run (v5.356.0)
     GET  /runs/:id                                 one run, with its lessons and unplaced list
     POST /runs/:id/apply                           replace the scope's unlocked draft lessons
     POST /runs/:id/undo                            put back what an apply replaced

   scope = { sectionKey } or { classIds: [...] }.

   Who: scheduling admins (TIMETABLE_FLOOR_ROLES) or a role given the strict
   "Generate Timetable" permission (timetable__generate, no coarse fallback).
   Plan: FEATURE_PLAN.timetable_generator.
   Runs: `timetable_generation_runs` — { id, schoolId, scope, scopeLabel,
   academicYearId, termId, status, stats, precheck, lessons, unplaced,
   createdBy, createdAt, appliedAt, appliedBy, backup, undoneAt, undoneBy }.
   ============================================================ */
'use strict';

const express = require('express');
const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { moduleGate } = require('../middleware/module-gate');
const { hasExplicitSubGrant, hasPermission } = require('../middleware/rbac');
const { planGate } = require('../middleware/plan');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { ok, created, fail, E } = require('../utils/response');
const ScopeEngine = require('../utils/scopeEngine');
const { markTimetableChanged } = require('../utils/timetable-publish');
const { checkConflicts } = require('../utils/timetable-conflicts');
const { loadCurriculum } = require('../utils/curriculum-guard');
const { uniqueLessons, tidyShared } = require('../utils/shared-lessons');
const { buildProblem } = require('../utils/timetable-generator/prepare');
const { runSolver } = require('../utils/timetable-generator/worker');
const { runReport, draftReport, withoutNames } = require('../utils/student-free-lessons');

const router = express.Router();
const MODGATE = moduleGate('timetable');

function generateAccess() {
  return async (req, res, next) => {
    const { role } = req.jwtUser || {};
    if (ScopeEngine.TIMETABLE_FLOOR_ROLES.has(role)) return next();
    // Both grants (v5.269.2): the Generate screen lives in the admin console,
    // which needs "Manage Whole-School Timetable". Requiring both here keeps
    // the server and the screen in agreement — no grant that works on one
    // and not the other.
    if (await hasExplicitSubGrant(req, 'timetable', 'generate', 'update')
      && await hasExplicitSubGrant(req, 'timetable', 'manage', 'read')) return next();
    return E.forbidden(res, 'Only scheduling administrators, or a role given both "Manage Whole-School Timetable" and "Generate Timetable", can use the timetable generator.');
  };
}

const ScopeSchema = z.object({
  scope: z.union([
    z.object({ sectionKey: z.string().min(1).max(50) }).strict(),
    z.object({ classIds: z.array(z.string().min(1).max(100)).min(1).max(200) }).strict(),
  ]),
  budgetSeconds: z.number().int().min(2).max(30).optional(),
});

function parseScope(req, res) {
  const r = ScopeSchema.safeParse(req.body || {});
  if (!r.success) { E.validation(res, r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message }))); return null; }
  return r.data;
}

const Runs = req => tenantModel('timetable_generation_runs', tenantContext(req));

/* Each run stores its lessons (and, once applied, a backup), so runs are
   pruned: a school keeps its newest KEEP_RUNS. Never removed: a run being
   applied right now, or the latest applied run that hasn't been undone
   (the one Undo works on). v5.269.2. */
const KEEP_RUNS = 30;
async function pruneRuns(req, schoolId) {
  try {
    const all = await Runs(req).find({ schoolId }).sort({ createdAt: -1 })
      .select('id status appliedAt undoneAt createdAt').lean();
    if (all.length <= KEEP_RUNS) return;
    const latestApplied = all.filter(r => r.appliedAt && !r.undoneAt)
      .sort((a, b) => String(b.appliedAt).localeCompare(String(a.appliedAt)))[0]?.id;
    const drop = all.slice(KEEP_RUNS).filter(r => r.status !== 'applying' && r.id !== latestApplied).map(r => r.id);
    if (drop.length) await Runs(req).deleteMany({ schoolId, id: { $in: drop } });
  } catch (err) {
    console.error('[timetable-generate] pruning old runs failed (ignored):', err.message);
  }
}

/* The fields that say where/what a lesson is — compared at undo to spot hand edits. */
const SNAP_FIELDS = ['classId', 'streamId', 'day', 'period', 'startTime', 'endTime', 'subjectId', 'subject', 'teacherId', 'coTeacherIds', 'streamIds', 'roomId', 'room', 'locked', 'sharedLessonId'];
/* A field added after a run was applied is not in its snapshot, so it isn't an edit. */
const sameAsSnap = (l, s) => SNAP_FIELDS.every(f => !(f in s) || JSON.stringify(l[f] ?? null) === JSON.stringify(s[f] ?? null));
const snap = l => Object.fromEntries(SNAP_FIELDS.map(f => [f, l[f] ?? null]));

/* Turn solver placements into draft lesson documents (one per period; one per class and
   period, joined by sharedLessonId, for a lesson several classes share — v5.321.0). */
function lessonsFrom(result, meta, problem) {
  const unitById = new Map(problem.units.map(u => [u.id, u]));
  const out = [];
  for (const pl of result.placements) {
    const u = unitById.get(pl.unitId);
    const info = meta.unitInfo[pl.unitId];
    const parts = u.parts || [{ classId: u.classId, streamId: u.streamId, streamIds: info.streamIds }];
    const doubleId = pl.segments.length > 1 ? uuidv4() : null;
    for (const seg of pl.segments) {
      const sharedLessonId = parts.length > 1 ? uuidv4() : null;
      for (const p of parts) out.push({
        classId: p.classId, streamId: p.streamId || null,
        // Taught together (v5.270.0): combined streams and co-teachers.
        ...(p.streamIds && p.streamIds.length ? { streamIds: p.streamIds } : {}),
        ...(sharedLessonId ? { sharedLessonId } : {}),
        day: pl.day, period: seg.periodKeys?.[p.classId] ?? seg.periodKey, startTime: seg.start, endTime: seg.end,
        subject: info.subject, subjectId: info.subjectId,
        teacherId: info.teacherId, teacherName: info.teacherName,
        ...(info.coTeacherIds && info.coTeacherIds.length ? { coTeacherIds: info.coTeacherIds, coTeacherNames: info.coTeacherNames } : {}),
        room: pl.roomName || undefined, roomId: pl.roomId || undefined,
        section: meta.classInfo[p.classId]?.section || 'all', bellScheduleId: meta.classInfo[p.classId]?.bellScheduleId ?? null,
        type: 'lesson', isActive: true,
        ...(doubleId ? { doubleId } : {}),
      });
    }
  }
  return out;
}

function unplacedFrom(result, meta) {
  return result.unplaced.map(x => ({ ...(meta.unitInfo[x.unitId] || {}), reason: x.reason }));
}

/* ── POST /precheck ─────────────────────────────────────────── */
router.post('/precheck', authMiddleware, planGate('timetable_generator'), MODGATE, generateAccess(), async (req, res) => {
  try {
    const body = parseScope(req, res);
    if (!body) return;
    const { meta, precheck } = await buildProblem(req.jwtUser.schoolId, tenantContext(req), body.scope);
    return ok(res, {
      precheck,
      lessonsNeeded: meta?.lessonsNeeded ?? 0,
      classes: meta ? Object.values(meta.classInfo).map(c => c.name) : [],
      replaceable: meta?.replaceableCount ?? 0,
      kept: meta?.keptInScope ?? 0,
    });
  } catch (err) { console.error('[timetable-generate POST /precheck]', err); return E.serverError(res); }
});

/* ── POST / — generate ─────────────────────────────────────── */
router.post('/', authMiddleware, planGate('timetable_generator'), MODGATE, generateAccess(), async (req, res) => {
  try {
    const body = parseScope(req, res);
    if (!body) return;
    const { schoolId, userId } = req.jwtUser;
    const { problem, meta, precheck } = await buildProblem(schoolId, tenantContext(req), body.scope);
    if (!problem || !problem.units.length) {
      return fail(res, 'NOTHING_TO_GENERATE', precheck.find(p => p.level === 'error')?.message || 'Nothing to place.', 400, { precheck });
    }
    const result = await runSolver(problem, { budgetMs: (body.budgetSeconds ?? 10) * 1000 });
    const lessons = lessonsFrom(result, meta, problem);
    const unplaced = unplacedFrom(result, meta);
    const run = {
      id: uuidv4(), schoolId, scope: body.scope, scopeLabel: meta.scopeLabel, scopeClassKeys: meta.scopeClassKeys,
      scopeIdForms: meta.scopeIdForms,
      replaceIds: meta.replaceIds,
      academicYearId: meta.academicYearId, termId: meta.termId,
      status: 'generated',
      stats: {
        lessonsNeeded: meta.lessonsNeeded, lessonsPlaced: uniqueLessons(lessons).length,
        unitsUnplaced: unplaced.length, lessonsUnplaced: result.unplaced.reduce((s, x) => s + (problem.units.find(u => u.id === x.unitId)?.length || 1), 0),
        violations: result.violations, score: result.score, runs: result.runs, durationMs: result.durationMs,
        replaces: meta.replaceableCount,
        // Ordinary lessons that got no room (no home room set, or it was taken).
        lessonsWithoutRoom: uniqueLessons(lessons).filter(l => !l.roomId && !l.room).length,
      },
      precheck, lessons, unplaced,
      createdBy: userId, createdAt: new Date().toISOString(),
    };
    await Runs(req).create(run);
    await pruneRuns(req, schoolId);
    const { lessons: _l, ...summary } = run;
    return created(res, summary);
  } catch (err) { console.error('[timetable-generate POST /]', err); return E.serverError(res); }
});

/* ── GET /runs ──────────────────────────────────────────────── */
router.get('/runs', authMiddleware, planGate('timetable_generator'), MODGATE, generateAccess(), async (req, res) => {
  try {
    const runs = await Runs(req).find({ schoolId: req.jwtUser.schoolId })
      .sort({ createdAt: -1 }).limit(20)
      .select('id scope scopeLabel status stats createdBy createdAt appliedAt undoneAt').lean();
    return ok(res, runs.map(({ _id, ...r }) => r));
  } catch (err) { console.error('[timetable-generate GET /runs]', err); return E.serverError(res); }
});

/* ── GET /runs/:id ──────────────────────────────────────────── */
router.get('/runs/:id', authMiddleware, planGate('timetable_generator'), MODGATE, generateAccess(), async (req, res) => {
  try {
    const run = await Runs(req).findOne({ schoolId: req.jwtUser.schoolId, id: req.params.id }).select('-backup -replaceIds -appliedSnapshot').lean();
    if (!run) return E.notFound(res, 'Run not found');
    const { _id, ...out } = run;
    // The classes' streams, so the preview can show one timetable per stream (v5.352.0).
    const { schoolId } = req.jwtUser;
    const forms = run.scopeIdForms || run.scopeClassKeys || [];
    const [classes, streams] = await Promise.all([
      tenantModel('classes', tenantContext(req)).find({ schoolId }).select('id').lean(),
      tenantModel('streams', tenantContext(req)).find({ schoolId, classId: { $in: forms }, status: 'active' }).select('id name classId').lean(),
    ]);
    const keyOf = new Map(classes.flatMap(c => [c.id, String(c._id)].filter(Boolean).map(f => [String(f), c.id || String(c._id)])));
    out.streams = streams.map(s => ({ id: s.id || String(s._id), name: s.name, classId: keyOf.get(String(s.classId)) || String(s.classId) }));
    return ok(res, out);
  } catch (err) { console.error('[timetable-generate GET /runs/:id]', err); return E.serverError(res); }
});

/* ── GET /runs/:id/students ─ each student's lessons and free lessons a day (utils/student-free-lessons.js) ──
   Once applied, the draft is what counts (it may have been edited since). */
router.get('/runs/:id/students', authMiddleware, planGate('timetable_generator'), MODGATE, generateAccess(), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const ctx = tenantContext(req);
    const run = await Runs(req).findOne({ schoolId, id: req.params.id }).select('scopeIdForms scopeClassKeys academicYearId replaceIds lessons appliedAt undoneAt').lean();
    if (!run) return E.notFound(res, 'Run not found');
    const report = run.appliedAt && !run.undoneAt
      ? await draftReport(ctx, schoolId, { classIds: run.scopeIdForms?.length ? run.scopeIdForms : run.scopeClassKeys })
      : await runReport(ctx, schoolId, run);
    return ok(res, await hasPermission(req, 'students', 'read') ? report : withoutNames(report));
  } catch (err) { console.error('[timetable-generate GET /runs/:id/students]', err); return E.serverError(res); }
});

/* ── POST /runs/:id/apply ───────────────────────────────────────
   Replaces the scope's unlocked draft lessons (this academic year) OF THE
   SUBJECTS THE RUN PLACED (run.replaceIds, from prepare.js) with the
   generated ones. Lessons of subjects with no periods-per-week target stay.
   A copy of what's replaced is kept on the run for undo.
   Refused if anything outside the scope changed since generating in a way
   that now clashes — generate again in that case. */
router.post('/runs/:id/apply', authMiddleware, planGate('timetable_generator'), MODGATE, generateAccess(), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const run = await Runs(req).findOne({ schoolId, id: req.params.id }).lean();
    if (!run) return E.notFound(res, 'Run not found');
    if (run.appliedAt) return E.conflict(res, 'This run has already been applied.');
    if (run.staleReason) return fail(res, 'STALE_RUN', `${run.staleReason} Generate again.`, 409);
    if (!run.lessons?.length) return E.badRequest(res, 'This run placed no lessons.');

    const Timetable = tenantModel('timetable', tenantContext(req));
    // A lesson may store its class as `id` or String(_id): match every form.
    const scopeForms = run.scopeIdForms?.length ? run.scopeIdForms : run.scopeClassKeys;
    const current = await Timetable.find({ schoolId, isActive: true, academicYearId: run.academicYearId ?? null, classId: { $in: scopeForms } }).lean();
    // Only the lessons the run was built to replace (the subjects it placed),
    // and only if still unlocked. Everything else in the scope stays.
    const replaceSet = new Set(run.replaceIds || []);
    const toReplace = current.filter(l => !l.locked && replaceSet.has(l.id || String(l._id)));
    const replaceIds = toReplace.map(l => l.id || String(l._id));

    // A lesson shared by several classes goes as a whole (v5.321.0). If a class was added to it,
    // or one of them locked, since generating, the run no longer fits.
    const sharedIds = [...new Set(toReplace.map(l => l.sharedLessonId).filter(Boolean))];
    if (sharedIds.length) {
      const gone = new Set(replaceIds);
      const left = (await Timetable.find({ schoolId, isActive: true, sharedLessonId: { $in: sharedIds } }).select('id').lean())
        .filter(l => !gone.has(l.id || String(l._id)));
      if (left.length) return fail(res, 'STALE_RUN', 'The timetable changed since this was generated: a lesson it replaces is now shared with another class. Generate again.', 409);
    }

    // A subject removed from a class since generating no longer fits either (v5.326.0).
    const curriculum = await loadCurriculum(tenantContext(req), schoolId, run.lessons.map(l => l.classId));
    const gone = run.lessons.find(l => l.subjectId && !curriculum.has(l.classId, l.subjectId));
    if (gone) return fail(res, 'STALE_RUN', `The curriculum changed since this was generated: ${curriculum.refusal(gone)} Generate again.`, 409);

    const now = new Date().toISOString();
    const docs = run.lessons.map(l => ({
      ...l, id: uuidv4(), schoolId,
      academicYearId: run.academicYearId ?? null, termId: run.termId ?? null,
      generationRunId: run.id, createdBy: userId, updatedBy: userId,
    }));
    // Re-check against what's there now (other sections may have changed since generating).
    for (const d of docs) {
      const clash = await checkConflicts(schoolId, d, replaceIds);
      if (clash) return fail(res, 'STALE_RUN', `The timetable changed since this was generated: ${clash} Generate again.`, 409);
    }

    // 1. Claim the run and save the backup BEFORE touching any lesson. The
    //    claim is atomic (only a run still 'generated' moves to 'applying'),
    //    so two admins can't apply the same run at once, and if anything
    //    below fails the replaced lessons are on record.
    const backup = toReplace.map(({ _id, ...l }) => l);
    const claim = await Runs(req).updateOne(
      { schoolId, id: run.id, status: 'generated', appliedAt: { $exists: false } },
      { $set: { status: 'applying', backup, applyStartedAt: now, applyStartedBy: userId } },
    );
    if (!claim || claim.modifiedCount === 0) return E.conflict(res, 'This run is already being applied, or has been.');

    // 2. Replace. If inserting fails part-way, take out what got in and put
    //    the replaced lessons back, so the draft ends as it started.
    let deleted = false;
    try {
      if (toReplace.length) {
        const withId = toReplace.filter(l => l.id).map(l => l.id);
        const noId = toReplace.filter(l => !l.id).map(l => l._id);
        await Timetable.deleteMany({ schoolId, $or: [{ id: { $in: withId } }, { _id: { $in: noId } }] });
        deleted = true;
      }
      await Timetable.insertMany(docs, { ordered: false });
    } catch (err) {
      console.error('[timetable-generate apply] write failed, rolling back:', err.message);
      try {
        await Timetable.deleteMany({ schoolId, generationRunId: run.id });
        if (deleted && backup.length) await Timetable.insertMany(backup, { ordered: false });
        await Runs(req).updateOne({ schoolId, id: run.id }, { $set: { status: 'generated', applyFailedAt: new Date().toISOString(), applyError: String(err.message).slice(0, 300) } });
      } catch (rbErr) {
        // Rollback itself failed: the backup is still saved on the run (status 'applying').
        console.error('[timetable-generate apply] ROLLBACK FAILED — backup kept on run', run.id, rbErr.message);
        return fail(res, 'APPLY_FAILED', 'Applying failed and the draft could not be put back automatically. The replaced lessons are saved on this run; contact support with the run id.', 500);
      }
      return fail(res, 'APPLY_FAILED', 'Applying failed, so nothing was changed. Try again.', 500);
    }

    // 3. Done. The snapshot lets Undo tell which generated lessons were edited since.
    await Runs(req).updateOne({ schoolId, id: run.id }, {
      $set: { status: 'applied', appliedAt: now, appliedBy: userId, appliedSnapshot: docs.map(d => ({ id: d.id, ...snap(d) })) },
    });
    await markTimetableChanged(schoolId);
    return ok(res, { applied: uniqueLessons(docs).length, replaced: uniqueLessons(toReplace).length });
  } catch (err) { console.error('[timetable-generate POST /runs/:id/apply]', err); return E.serverError(res); }
});

/* ── POST /runs/:id/undo ────────────────────────────────────────
   Removes the lessons this run added and restores the lessons it replaced.
   Only the most recently applied run. Body: { confirmEdited?: true }.
   Before changing anything (v5.269.2):
     - generated lessons changed by hand since applying (compared with the
       snapshot taken at apply) → 409 EDITED_SINCE listing them, unless the
       request confirms with confirmEdited: true;
     - a lesson it would put back now clashes with something added or
       changed since applying (createdAt/updatedAt after appliedAt) → 409
       UNDO_CLASH listing them; move those first (can't be overridden, it
       would create a new double booking). Clashes the school already had
       before applying don't block undo. */
router.post('/runs/:id/undo', authMiddleware, planGate('timetable_generator'), MODGATE, generateAccess(), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const run = await Runs(req).findOne({ schoolId, id: req.params.id }).lean();
    if (!run) return E.notFound(res, 'Run not found');
    if (!run.appliedAt || run.undoneAt) return E.conflict(res, 'This run is not applied.');
    if (run.staleReason) return fail(res, 'STALE_RUN', `${run.staleReason} It can no longer be undone.`, 409);
    const latest = await Runs(req).find({ schoolId, appliedAt: { $exists: true }, undoneAt: { $exists: false } })
      .sort({ appliedAt: -1 }).limit(1).select('id').lean();
    if (latest[0]?.id !== run.id) return E.conflict(res, 'Only the most recently applied run can be undone.');

    const Timetable = tenantModel('timetable', tenantContext(req));
    const generated = await Timetable.find({ schoolId, generationRunId: run.id }).lean();
    const genIds = generated.map(l => l.id || String(l._id));

    // Hand edits since applying.
    const before = new Map((run.appliedSnapshot || []).map(s => [s.id, s]));
    const describe = l => `${l.subject || 'Lesson'} ${l.day} ${l.startTime || `period ${l.period}`}`;
    const edited = run.appliedSnapshot
      ? generated.filter(l => { const s = before.get(l.id); return s && !sameAsSnap(l, s); })
      : [];
    if (edited.length && req.body?.confirmEdited !== true) {
      return fail(res, 'EDITED_SINCE', `${edited.length} generated lesson${edited.length === 1 ? ' was' : 's were'} changed by hand since applying. Undo removes ${edited.length === 1 ? 'it' : 'them'} too.`, 409,
        { details: edited.slice(0, 20).map(describe) });
    }

    // Lessons it would put back: not on top of anything with the same id, and no clash with what's there now.
    const backup = run.backup || [];
    const existing = backup.length
      ? await Timetable.find({ schoolId, id: { $in: backup.map(b => b.id).filter(Boolean) } }).select('id').lean()
      : [];
    const taken = new Set(existing.map(e => e.id));
    const curriculum = await loadCurriculum(tenantContext(req), schoolId, backup.map(b => b.classId));
    // Nor a subject its class stopped taking since (v5.326.0).
    const restore = backup.filter(b => (!b.id || !taken.has(b.id)) && (!b.subjectId || curriculum.has(b.classId, b.subjectId)));
    // Only clashes with lessons added or changed SINCE applying count: the
    // lessons being put back were already there together with everything
    // older (including any clash the school already had), so those are not
    // undo's doing. Lessons untouched since applying are excluded from the check.
    const appliedAtMs = Date.parse(run.appliedAt);
    const others = await Timetable.find({ schoolId, isActive: true, academicYearId: run.academicYearId ?? null })
      .select('id generationRunId createdAt updatedAt').lean();
    const touchedMs = l => Date.parse(l.updatedAt || l.createdAt || 0) || 0;
    const unchangedIds = others.filter(l => l.generationRunId !== run.id && touchedMs(l) <= appliedAtMs).map(l => l.id || String(l._id));
    const exclude = [...genIds, ...unchangedIds];
    const clashes = [];
    for (const b of restore) {
      const msg = await checkConflicts(schoolId, b, exclude);
      if (msg) clashes.push(`${describe(b)}: ${msg}`);
      if (clashes.length >= 20) break;
    }
    if (clashes.length) {
      return fail(res, 'UNDO_CLASH', `Undo would put back ${clashes.length === 1 ? 'a lesson that now clashes' : 'lessons that now clash'} with lessons added since. Move ${clashes.length === 1 ? 'that lesson' : 'those'} first.`, 409, { details: clashes });
    }

    const removed = await Timetable.deleteMany({ schoolId, generationRunId: run.id });
    if (restore.length) await Timetable.insertMany(restore, { ordered: false });
    // A class added by hand to a generated shared lesson keeps it, as its own lesson.
    await tidyShared(tenantContext(req), schoolId, generated.map(l => l.sharedLessonId));
    const now = new Date().toISOString();
    await Runs(req).updateOne({ schoolId, id: run.id }, { $set: { status: 'undone', undoneAt: now, undoneBy: userId } });
    await markTimetableChanged(schoolId);
    return ok(res, { removed: removed?.deletedCount ?? null, restored: uniqueLessons(restore).length });
  } catch (err) { console.error('[timetable-generate POST /runs/:id/undo]', err); return E.serverError(res); }
});

module.exports = router;
