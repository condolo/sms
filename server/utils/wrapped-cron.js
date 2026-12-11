/* ============================================================
   Wrapped end-of-term cron — automatic "your term Wrapped is
   ready" generation and notification.

   WHY: Wrapped decks only existed when a parent or student opened
   the Wrapped tab (routes/wrapped.js builds on demand). Nobody
   tells a family the recap exists, so most never see it. This cron
   closes that gap: once a term has actually ENDED and its reports
   are published, every deck is pre-built and the once-per-snapshot
   wrapped_ready notice (wrappedService) is sent.

   END OF TERM — the one rule:
   Academic years carry terms[] with startDate/endDate, edited in
   Settings → School → Regional & Houses → Academic Years. A term
   is ENDED when the Africa/Nairobi date (NOT the server's UTC
   date — Nairobi is UTC+3, so the UTC day and the school day
   disagree between 21:00 and midnight UTC) is strictly AFTER its
   endDate. endDate is the LAST teaching day, so the end date
   itself never triggers; the day after does. Per school the job
   targets the LATEST ended term (max endDate < today) across ALL
   of its academic years — the single latest one, never a sweep of
   history: the snapshot cache covers a server that was down over
   the break, so the first run after the downtime still generates
   that one term (catch-up) and never an ancient one.

   REPORTS-READY GATE — deliberate, not optional:
   A student's deck is built here ONLY when that student has at
   least one PUBLISHED (non-superseded) report_card_snapshot for
   the ended term. A late-publishing teacher must not push
   families into an empty recap, and the once-per-snapshot notice
   must not be spent on a deck nobody can read. Students without
   a published report are skipped this run — their on-demand build
   (open Wrapped) is unchanged. A guardian's family deck is built
   only when at least one linked child passes the same gate.

   NOTIFY-ONCE-PER-TERM-EVER on this path:
   wrappedService.getOrBuild rebuilds a deck once it is older than
   SNAPSHOT_STALE_MS (24h) and resets notifiedAt on the way, which
   is right for the on-open path (a rebuilt deck deserves its
   notice again) but wrong for a DAILY job: a cron tick landing on
   a stale deck must not re-notify a family who was already told.
   So before building, this cron checks whether a snapshot row for
   the exact tuple (school, term, audience, subject) already
   existed; wrapped_ready is dispatched only when NO row existed
   before this run AND the deck was actually built. The on-open
   behaviour in routes/wrapped.js is untouched.

   KILL SWITCH: WRAPPED_CRON_ENABLED=0 logs "disabled" and
   schedules nothing (default: enabled).

   Every external read/send is injectable so the decision path can
   be tested without Mongo, Firebase, or a scheduler.
   ============================================================ */
'use strict';

const cron = require('node-cron');
const { _model } = require('./model');
const { tenantModel } = require('./tenant-model');
const { linkedStudentIds } = require('./self-service-scope');
const wrappedService = require('../services/wrappedService');

const WRAPPED_CRON = process.env.WRAPPED_CRON || '0 19 * * *'; // 22:00 Nairobi — after the school day, before midnight announcements feel stale

/* Decks build concurrently, but never the whole school at once:
   one term-end run can be a few hundred students, and an
   unbounded fan-out of compute+snapshot writes would bury the
   boxes the rest of the crons share. This is a once-per-term job,
   so 25 at a time is plenty. */
const BATCH_SIZE = 25;

/* ── Pure helpers ─────────────────────────────────────────────
   Exported for tests: the "has this term ended?" decision must
   be provable without a database. */

/* YYYY-MM-DD in Africa/Nairobi — the school day, not the server's
   UTC clock (the cron tick itself runs UTC). */
function nairobiToday(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(now);
    const get = (type) => parts.find(p => p.type === type)?.value || '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/* A stored date as YYYY-MM-DD. Terms are written as 'YYYY-MM-DD'
   strings by the Academic Years editor, but a Date object sorts
   the same way once normalised — same normalisation
   wrappedService's _resolvePeriod applies. */
function _day(value) {
  if (!value) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/**
 * The LATEST term that has ended strictly before todayStr, across
 * every academic year given. endDate is the last teaching day, so
 * a term is still running on its own endDate; only the day after
 * counts as ended. Returns the period shape getOrBuild expects
 * (the same keys _resolvePeriod returns), or null.
 */
function findEndedTerm(years, todayStr) {
  const today = String(todayStr || '');
  if (!today) return null;
  let best = null;
  for (const year of Array.isArray(years) ? years : []) {
    if (!year) continue;
    const yearName = year.name || '';
    const terms = Array.isArray(year.terms) ? year.terms : [];
    for (const term of terms) {
      const endDate = _day(term?.endDate);
      if (!endDate || endDate >= today) continue;      // not ended yet (or no endDate to judge by)
      if (!best || endDate > best.endDate) {
        const startDate = _day(term?.startDate);
        const termName = term?.name || '';
        best = {
          academicYearId: year.id || null,
          termId: term?.id || null,   // terms may have no id — same identity rule _resolvePeriod uses (t.id)
          termName,
          yearName,
          startDate,
          endDate,
          // Identical label construction to _resolvePeriod's term label.
          label: [yearName, termName].filter(Boolean).join(' · ') || 'This term',
        };
      }
    }
  }
  return best;
}

/** The period object wrappedService.getOrBuild/notifyWrappedReady expect. */
function buildPeriodForTerm(ended) {
  if (!ended) return null;
  return {
    periodType: 'term',
    academicYearId: ended.academicYearId,
    termId: ended.termId,
    label: ended.label,
    yearName: ended.yearName,
    termName: ended.termName,
    startDate: ended.startDate,
    endDate: ended.endDate,
  };
}

/* Run fn over items in concurrent batches, preserving order. */
async function inBatches(items, size, fn) {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn));
  }
}

/* ── One subject (student deck or guardian deck) ──────────────
   Returns whether the wrapped_ready notice was sent. The
   pre-existence check is what makes a daily job safe: it runs
   BEFORE getOrBuild, so a rebuild of an existing row (stale or
   not) can never spend the once-per-snapshot notification. */
async function buildAndNotify({
  deps, ctx, schoolId, audience, subjectId, period, periodRef, builtCounters,
}) {
  const rowExisted = await deps.snapshotExists(schoolId, audience, subjectId, periodRef);
  try {
    const { snapshot, built } = await deps.getOrBuild({ ctx, audience, subjectId, period });
    if (built) builtCounters.built += 1;
    if (!built || rowExisted) return false;    // cached, or already announced in an earlier run/term
    const result = await deps.notifyWrappedReady({ ctx, audience, subjectId, period, snapshot });
    const sent = !!(result && result.sent > 0);
    if (sent) builtCounters.notified += 1;    // count real sends only, not attempts
    return sent;
  } catch (err) {
    console.error(`[wrapped-cron] ${audience} (school ${schoolId}):`, err.message);
    return false;
  }
}

/* ── One school ──────────────────────────────────────────────
   Returns a summary row, or null when this school has no ended
   term to wrap (nothing ran for it). */
async function scanSchool({ school, deps, todayStr }) {
  const schoolId = school.id;
  const years = await deps.yearsForSchool(schoolId);
  const ended = findEndedTerm(years, todayStr);
  if (!ended) return null;                    // no term has ended yet — nothing to wrap
  const period = buildPeriodForTerm(ended);
  const ctx = { schoolId };
  const periodRef = { academicYearId: period.academicYearId, termId: period.termId };

  const students = (await deps.studentsForSchool(schoolId)) || [];
  const studentIds = [...new Set(students.map(s => s?.id).filter(Boolean))];
  const studentSet = new Set(studentIds);

  /* Reports-ready gate first: one batched pass over the term's
     report_card_snapshots decides who even gets a deck, so a school
     whose teachers publish late costs one count per student and
     zero deck builds. */
  const ready = new Set();
  await inBatches(studentIds, BATCH_SIZE, async (studentId) => {
    if (await deps.hasPublishedSnapshot(schoolId, studentId, periodRef)) ready.add(studentId);
  });
  const skippedNoReport = studentIds.length - ready.size;

  const studentCounters = { built: 0, notified: 0 };
  await inBatches([...ready], BATCH_SIZE, (studentId) => buildAndNotify({
    deps, ctx, schoolId, audience: 'student', subjectId: studentId,
    period, periodRef, builtCounters: studentCounters,
  }));

  /* Guardians: distinct parent/guardian users whose linked children
     (studentIds ∪ guardianOf — linkedStudentIds) intersect this
     school's students. A guardian is eligible only when at least one
     linked child is reports-ready, so a family deck is never built
     for a term whose reports never published. One deck per guardian,
     however many children they have. */
  const guardians = (await deps.guardiansForSchool(schoolId)) || [];
  const eligible = [];
  const seen = new Set();
  for (const guardian of guardians) {
    if (!guardian?.id || seen.has(guardian.id)) continue;
    seen.add(guardian.id);
    const children = linkedStudentIds(guardian).filter(id => studentSet.has(id));
    if (children.some(id => ready.has(id))) eligible.push(guardian);
  }

  const parentCounters = { built: 0, notified: 0 };
  await inBatches(eligible, BATCH_SIZE, (guardian) => buildAndNotify({
    deps, ctx, schoolId, audience: 'parent', subjectId: guardian.id,
    period, periodRef, builtCounters: parentCounters,
  }));

  /* One line per school, no student ids or names in cron logs. */
  console.log(
    `[wrapped-cron] ${schoolId} · ${period.label} — `
    + `built ${studentCounters.built} student / ${parentCounters.built} parent deck(s), `
    + `notified ${studentCounters.notified} / ${parentCounters.notified}, `
    + `${skippedNoReport} student(s) skipped without a published report`,
  );

  return {
    schoolId,
    termLabel: period.label,
    studentsBuilt: studentCounters.built,
    parentsBuilt: parentCounters.built,
    studentsNotified: studentCounters.notified,
    parentsNotified: parentCounters.notified,
    studentsSkippedNoReport: skippedNoReport,
  };
}

/* ── Default deps — the real Mongo path ────────────────────── */
function defaultDeps() {
  return {
    schools: async () => _model('schools').find({}).select('id name').lean(),
    yearsForSchool: (schoolId) => tenantModel('academic_years', { schoolId })
      .find({ schoolId }).select('id name startDate endDate terms').lean(),
    studentsForSchool: (schoolId) => tenantModel('students', { schoolId })
      .find({ schoolId, status: { $nin: ['withdrawn', 'graduated', 'transferred'] } }).select('id').lean(),
    /* Parent/guardian users linked to at least one of this school's
       students. _model('users') carries the schoolId filter by hand —
       the same route smart-alert-cron takes (users stays
       tenant-scoped per ADR-0003). */
    guardiansForSchool: async (schoolId) => {
      const students = await tenantModel('students', { schoolId }).find({ schoolId }).select('id').lean();
      const ids = students.map(s => s.id).filter(Boolean);
      if (!ids.length) return [];
      return _model('users')
        .find({ schoolId, role: { $in: ['parent', 'guardian'] }, $or: [{ studentIds: { $in: ids } }, { guardianOf: { $in: ids } }] })
        .select('id name studentIds guardianOf')
        .lean();
    },
    /* The reports-ready gate: one published, non-superseded snapshot
       for THIS term. Deliberately strict — the publish-date fallback
       in wrappedService._periodSnapshots exists for old data without
       termIds; announcing a deck is not that case. */
    hasPublishedSnapshot: async (schoolId, studentId, { academicYearId, termId }) => {
      const filter = { studentId, status: 'published', superseded: { $ne: true } };
      if (academicYearId) filter.academicYearId = academicYearId;
      if (termId) filter.termId = termId;
      const count = await tenantModel('report_card_snapshots', { schoolId }).countDocuments(filter);
      return count > 0;
    },
    /* Does a wrapped_snapshots row already exist for this exact
       tuple? The same filter getOrBuild builds, so "row existed"
       means "this subject's deck for this term was produced
       before — by an on-open fetch or an earlier cron run". */
    snapshotExists: async (schoolId, audience, subjectId, { academicYearId, termId }) => {
      const row = await tenantModel('wrapped_snapshots', { schoolId })
        .findOne({
          audience,
          subjectId,
          periodType: 'term',
          academicYearId: academicYearId ?? null,
          termId: termId ?? null,
        })
        .select('id')
        .lean();
      return !!row;
    },
    getOrBuild: (args) => wrappedService.getOrBuild(args),
    notifyWrappedReady: (args) => wrappedService.notifyWrappedReady(args),
  };
}

/* ── The job ───────────────────────────────────────────────── */
async function runWrappedEndOfTerm({ now = new Date(), deps: injected } = {}) {
  const deps = { ...defaultDeps(), ...(injected || {}) };
  const todayStr = nairobiToday(now);
  const schools = (await deps.schools()) || [];
  const summary = [];
  for (const school of schools) {
    try {
      const row = await scanSchool({ school, deps, todayStr });
      if (row) summary.push(row);
    } catch (err) {
      console.error(`[wrapped-cron] school ${school.id}:`, err.message);
    }
  }
  return summary;
}

function startWrappedCron() {
  if (process.env.WRAPPED_CRON_ENABLED === '0') {
    console.log('[wrapped-cron] Disabled (WRAPPED_CRON_ENABLED=0) — not scheduled');
    return;
  }
  if (!cron.validate(WRAPPED_CRON)) {
    console.error(`[wrapped-cron] Invalid cron expression: ${WRAPPED_CRON}`);
    return;
  }
  cron.schedule(WRAPPED_CRON, () => runWrappedEndOfTerm(), { timezone: 'UTC' });
  console.log(`[wrapped-cron] Scheduled — ${WRAPPED_CRON} UTC · override via WRAPPED_CRON`);
}

module.exports = {
  runWrappedEndOfTerm,
  startWrappedCron,
  scanSchool,
  findEndedTerm,
  buildPeriodForTerm,
  nairobiToday,
};
