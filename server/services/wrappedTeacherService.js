/* ============================================================
   Msingi — Teacher Wrapped + Class Summary (Phase 3)

   Story-style recaps for teachers (private) and aggregate class
   summaries, built ONLY from data Msingi already holds. Every count
   below is derived from a real actor field that genuinely exists on
   the source collection (verified against the writers, 2026-12):

     • classes taught ......... teaching_assignments.teacherId
                                (streams.formTeacherId / assistantFormTeacherId)
     • registers taken ....... attendance.markedBy        (set on every
                                register save, attendance.js PUT routes)
     • marks entered .......... assessment_marks.createdBy (set on insert
                                only — a later edit by someone else does
                                NOT add; updatedBy is deliberately not
                                counted as "entered")
     • report cycles .......... report_card_snapshots (status:'published',
                                superseded != true) for the teacher's classes
     • merits awarded ......... behaviour_incidents.reportedBy + points
                                (type 'merit', not soft-deleted)
     • parent replies ......... messages: threads where a parent
                                (senderRole 'parent') wrote to the teacher
                                AND the teacher replied in that thread
     • most-improved class .... aggregateAssessmentMarks() — the SAME
                                canonical published-marks aggregation the
                                report cards use (isPublished:true only)

   Deliberately NOT derived:
     • a parent compliment card — there is no structured compliment /
       appreciation source anywhere in the schema (no 'compliment',
       'kudos' or 'appreciation' field on any writer), and quoting a
       private parent message body would break the privacy rules. The
       card is therefore skipped unless a real source is added later.
     • anything from audit_logs for mark entry — audit_logs has no
       per-save mark action (only marks.unlocked / unlock requests),
       so "audit derivation" for marks would be inventing a source.

   Privacy (plan §2/§10): teacher decks are private to the teacher;
   class decks are aggregate-only; a class cohort under 5 students is
   suppressed entirely; no rankings, no other-teacher comparison, no
   per-student rows ever leave this module.
   ============================================================ */
'use strict';

const { v4: uuidv4 } = require('uuid');
const { _model } = require('../utils/model');
const { tenantModel } = require('../utils/tenant-model');
const { teacherIdForms } = require('../utils/teacher-id-forms');
const { aggregateAssessmentMarks } = require('../utils/academic-calc');
const { NOT_DELETED, signedPoints } = require('../utils/behaviour-points');
const { nairobiToday, dayString } = require('../utils/school-day');
const { _pickDefaultPeriod, _pickDefaultTerm } = require('./wrappedService');

/* Deck schema version — bump when the card set changes so cached
   snapshots from an older build stop being served. */
const SNAPSHOT_VERSION = 1;

/* Privacy floor (plan §3): a class cohort under this size is never
   summarised, and a term comparison needs at least this many marked
   students before an average is spoken about at all. */
const MIN_COHORT = 5;

/* ── Small helpers ─────────────────────────────────────────── */

function _round(n) { return Math.round((n + Number.EPSILON) * 100) / 100; }
function _mean(xs) { return xs.length ? _round(xs.reduce((s, n) => s + n, 0) / xs.length) : null; }

function _card(key, card) {
  // Cards carry no names, no ids, nothing per-student.
  return { key, shareable: false, private: true, ...card };
}

/* ── Period resolution ──────────────────────────────────────
   Mirrors utils/academic-period.js's "term dates are truth" model
   (attendance records carry no termId at all — see
   academic-calc.attendanceSummary's own comment). Explicit
   academicYearId/termId always win; otherwise the SAME default the
   student/parent decks use (wrappedService._pickDefaultPeriod): the
   term containing today, else the latest ended term across every
   academic year, else the earliest upcoming one. Teacher and family
   decks must never disagree about which term a recap covers, and the
   day boundary is the school's (Africa/Nairobi), not the server's UTC.
   Returns nulls (period unresolved) rather than throwing — the deck
   then computes over all data and says so. */
async function _resolvePeriod(ctx, { periodType = 'term', academicYearId = null, termId = null } = {}) {
  const years = await tenantModel('academic_years', ctx).find({}).lean();
  if (!years.length) {
    return { periodType, academicYearId: null, termId: null, termNumber: null, termName: null, academicYearName: null, termStart: null, termEnd: null, dateScoped: false };
  }
  const today = nairobiToday();
  let year = null;
  let term = null;
  if (academicYearId) {
    year = years.find(y => (y.id || y._id?.toString()) === academicYearId) || null;
    if (!year) return { error: `academicYearId "${academicYearId}" does not match any academic year for this school` };
  } else if (periodType === 'term' && !termId) {
    const picked = _pickDefaultPeriod(years, today);
    year = picked.year;
    term = picked.term;
  }
  if (!year) {
    year = years.find(y => (y.terms || []).some(t => {
      const s = dayString(t.startDate); const e = dayString(t.endDate);
      return s && e && s <= today && today <= e;
    }))
      || years.find(y => {
        const s = dayString(y.startDate); const e = dayString(y.endDate);
        return s && e && s <= today && today <= e;
      })
      || [...years].sort((a, b) => dayString(b.startDate).localeCompare(dayString(a.startDate)))[0]
      || null;
  }
  if (!year) return { periodType, academicYearId: null, termId: null, termNumber: null, termName: null, academicYearName: null, termStart: null, termEnd: null, dateScoped: false };

  const terms = Array.isArray(year.terms) ? year.terms : [];
  if (termId) {
    term = terms.find(t => t.id === termId) || null;
    if (!term) return { error: `termId "${termId}" does not match academic year "${year.name || year.id}"` };
  } else if (!term && periodType === 'term') {
    term = _pickDefaultTerm(terms, today);
  }
  const termNumber = term ? (terms.indexOf(term) + 1) : null;
  return {
    periodType,
    academicYearId: year.id || year._id?.toString() || null,
    academicYearName: year.name || null,
    termId: term?.id ?? null,
    termNumber,
    termName: term?.name ?? null,
    termStart: dayString(term?.startDate) || null,
    termEnd: dayString(term?.endDate) || null,
    dateScoped: !!(term?.startDate && term?.endDate),
  };
}

/* A date-range filter for the 'YYYY-MM-DD' string dates on attendance
   and behaviour records. Unscoped (all data) when the period has no
   resolvable term dates — never silently empty. */
function _dateRange(period, field = 'date') {
  if (!period?.dateScoped) return {};
  return { [field]: { $gte: period.termStart, $lte: period.termEnd } };
}

/* Same window for full ISO timestamps (messages.createdAt): the day
   AFTER endDate as an exclusive ceiling, so an end-of-day message is
   still inside the term. */
function _isoRange(period, field = 'createdAt') {
  if (!period?.dateScoped) return {};
  const next = new Date(`${period.termEnd}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return { [field]: { $gte: `${period.termStart}T00:00:00.000Z`, $lt: next.toISOString().slice(0, 19) + 'Z' } };
}

/* ── The teacher's classes ────────────────────────────────── */
async function _teacherClasses(ctx, schoolId, teacherUserId) {
  const forms = await teacherIdForms(teacherUserId, schoolId);
  const [assignments, formStreams] = await Promise.all([
    tenantModel('teaching_assignments', ctx)
      .find({ schoolId, teacherId: { $in: forms } })
      .select('classId subjectId streamId').lean(),
    tenantModel('streams', ctx)
      .find({ schoolId, $or: [{ formTeacherId: { $in: forms } }, { assistantFormTeacherId: { $in: forms } }] })
      .select('classId name').lean(),
  ]);

  const byClass = new Map();
  for (const a of assignments) {
    if (!a.classId) continue;
    const e = byClass.get(a.classId) || { classId: a.classId, subjects: new Set(), formTeacher: false };
    if (a.subjectId) e.subjects.add(a.subjectId);
    byClass.set(a.classId, e);
  }
  for (const s of formStreams) {
    if (!s.classId) continue;
    const e = byClass.get(s.classId) || { classId: s.classId, subjects: new Set(), formTeacher: false };
    e.formTeacher = true;
    byClass.set(s.classId, e);
  }

  const classIds = [...byClass.keys()];
  if (!classIds.length) return { forms, classes: [] };
  const classDocs = await tenantModel('classes', ctx)
    .find({ schoolId, id: { $in: classIds } }).select('id name').lean();
  const nameOf = Object.fromEntries(classDocs.map(c => [c.id, c.name]));
  const classes = classIds.map(id => ({
    classId: id,
    name: nameOf[id] || null,
    formTeacher: byClass.get(id).formTeacher,
    subjectCount: byClass.get(id).subjects.size,
  })).sort((a, b) => String(a.name || a.classId).localeCompare(String(b.name || b.classId)));
  return { forms, classes };
}

/* ── Published-marks class averages per term ─────────────────
   Unweighted mean of every student's mean subject average, using
   aggregateAssessmentMarks() — the canonical aggregation report
   cards use, which reads ONLY isPublished:true marks. Students
   without any published mark in a term are not counted in it. */
async function _classTermAverages(ctx, schoolId, classId, academicYearId, upToTerm = null) {
  const out = [];
  const year = await tenantModel('academic_years', ctx)
    .findOne({ schoolId, id: academicYearId }).select('terms').lean().catch(() => null);
  const termCount = Array.isArray(year?.terms) && year.terms.length ? year.terms.length : 3;
  for (let termNumber = 1; termNumber <= termCount; termNumber++) {
    if (upToTerm != null && termNumber > upToTerm) continue;
    let marks;
    try {
      marks = await aggregateAssessmentMarks(schoolId, classId, termNumber, academicYearId, null, {});
    } catch { continue; }                       // no calc engine / no data → no average
    const perStudent = [];
    for (const subjects of Object.values(marks || {})) {
      const scores = [];
      for (const types of Object.values(subjects || {})) {
        for (const v of Object.values(types || {})) if (typeof v === 'number') scores.push(v);
      }
      if (scores.length) perStudent.push(_mean(scores));
    }
    if (perStudent.length) out.push({ termNumber, students: perStudent.length, average: _mean(perStudent) });
  }
  return out;
}

/* Improvement for one class: latest term with >= MIN_COHORT marked
   students vs the term before it (plan §7: "skip if no prior term").
   Returns null when there is no comparable prior term or the cohort
   is too small to speak about. */
function _improvement(termRows) {
  for (let i = termRows.length - 1; i > 0; i--) {
    const cur = termRows[i], prev = termRows[i - 1];
    if (cur.students >= MIN_COHORT && prev.students >= MIN_COHORT && cur.average != null && prev.average != null) {
      return { from: prev.average, to: cur.average, delta: _round(cur.average - prev.average), fromTerm: prev.termNumber, toTerm: cur.termNumber };
    }
  }
  return null;
}

/* ── computeTeacher ────────────────────────────────────────── */
async function computeTeacher({ schoolId, teacherUserId, period, ctx }) {
  const resolved = await _resolvePeriod(ctx, period);
  if (resolved.error) return { error: resolved.error };

  const { forms, classes } = await _teacherClasses(ctx, schoolId, teacherUserId);
  const classIds = classes.map(c => c.classId);
  const dateFilter = _dateRange(resolved);
  const cards = [];

  if (classes.length) {
    cards.push(_card('classes_taught', {
      type: 'stat',
      title: 'Classes you taught',
      value: classes.length,
      subtitle: classes.map(c => c.name || 'Unnamed class').join(', '),
      visual: 'classes',
    }));
  }

  /* Registers taken — distinct (class, date, period, subject) register
     keys this teacher marked. Counted from attendance.markedBy. */
  if (forms.length) {
    const att = await tenantModel('attendance', ctx)
      .find({ schoolId, markedBy: { $in: forms }, ...dateFilter })
      .select('classId date period subjectId').lean();
    const keys = new Set(att.map(r => `${r.classId}|${r.date}|${r.period ?? ''}|${r.subjectId ?? ''}`));
    if (keys.size) {
      cards.push(_card('registers_taken', {
        type: 'stat',
        title: 'Registers you took',
        value: keys.size,
        subtitle: resolved.termName ? `Marked in ${resolved.termName}` : 'Marked this year',
        visual: 'register',
      }));
    }
  }

  /* Marks entered — assessment_marks.createdBy (insert-only; an edit
     by someone else is not an entry). */
  if (forms.length) {
    const markFilter = { schoolId, createdBy: { $in: forms } };
    if (resolved.academicYearId) markFilter.academicYearId = resolved.academicYearId;
    if (resolved.periodType === 'term' && resolved.termNumber != null) markFilter.termNumber = resolved.termNumber;
    const marksEntered = await tenantModel('assessment_marks', ctx).countDocuments(markFilter);
    if (marksEntered) {
      cards.push(_card('marks_entered', {
        type: 'stat',
        title: 'Marks you entered',
        value: marksEntered,
        subtitle: 'Marks you first entered in the markbook',
        visual: 'marks',
      }));
    }
  }

  /* Report cycles published for their classes — report_card_snapshots,
     grouped into cycles by term. Teachers never publish themselves
     (grades:create is admin-side), so this counts cycles that happened
     FOR their classes, not who pressed publish. */
  if (classIds.length) {
    const snapFilter = { schoolId, classId: { $in: classIds }, status: 'published', superseded: { $ne: true } };
    if (resolved.academicYearId) snapFilter.academicYearId = resolved.academicYearId;
    if (resolved.periodType === 'term' && resolved.termNumber != null) snapFilter.termNumber = resolved.termNumber;
    const snaps = await tenantModel('report_card_snapshots', ctx)
      .find(snapFilter)
      .select('classId termNumber academicYearId').lean();
    const cycles = new Map();
    for (const s of snaps) {
      const key = `${s.academicYearId ?? ''}|${s.termNumber ?? ''}`;
      const e = cycles.get(key) || { students: 0 };
      e.students += 1;
      cycles.set(key, e);
    }
    if (cycles.size) {
      const students = [...cycles.values()].reduce((s, c) => s + c.students, 0);
      cards.push(_card('report_cycles', {
        type: 'stat',
        title: 'Report cycles published',
        value: cycles.size,
        subtitle: `${students} student report${students === 1 ? '' : 's'} published for your classes`,
        visual: 'reports',
      }));
    }
  }

  /* Merits awarded — behaviour_incidents.reportedBy, type 'merit',
     points counted positive (behaviour-points.signedPoints). */
  if (forms.length) {
    const incidents = await tenantModel('behaviour_incidents', ctx)
      .find({ schoolId, reportedBy: { $in: forms }, type: 'merit', ...NOT_DELETED, ...dateFilter })
      .select('points').lean();
    if (incidents.length) {
      const points = incidents.reduce((s, i) => s + Math.abs(signedPoints(i)), 0);
      cards.push(_card('merits_awarded', {
        type: 'stat',
        title: 'Merits you awarded',
        value: incidents.length,
        subtitle: `${points} merit point${points === 1 ? '' : 's'} given to your students`,
        visual: 'merit',
      }));
    }
  }

  /* Parent conversations replied to — a parent (senderRole 'parent')
     wrote to the teacher and the teacher sent a message back inside
     that same thread. Counts threads, never quotes bodies. */
  if (forms.length) {
    const createdRange = _isoRange(resolved);
    const inbound = await tenantModel('messages', ctx)
      .find({ schoolId, senderRole: 'parent', recipients: { $in: forms }, ...createdRange })
      .select('threadId id').lean();
    const parentThreadKeys = [...new Set(inbound.map(m => m.threadId || m.id).filter(Boolean))];
    if (parentThreadKeys.length) {
      const outbound = await tenantModel('messages', ctx)
        .find({ schoolId, senderId: { $in: forms }, threadId: { $in: parentThreadKeys }, ...createdRange })
        .select('threadId').lean();
      const threads = new Set(outbound.map(m => m.threadId).filter(Boolean));
      if (threads.size) {
        cards.push(_card('parent_replies', {
          type: 'stat',
          title: 'Parent messages answered',
          value: threads.size,
          subtitle: 'Conversations you replied to this year',
          visual: 'messages',
        }));
      }
    }
  }

  /* Most-improved class — published term averages only, cohorts under
     MIN_COHORT suppressed. The largest positive movement wins; ties
     and negatives produce no card (no league table). */
  if (classIds.length && resolved.academicYearId) {
    const improvements = [];
    for (const c of classes) {
      const rows = await _classTermAverages(ctx, schoolId, c.classId, resolved.academicYearId, resolved.termNumber ?? null);
      const imp = _improvement(rows);
      if (imp && imp.delta > 0) improvements.push({ classId: c.classId, name: c.name, ...imp });
    }
    if (improvements.length) {
      improvements.sort((a, b) => b.delta - a.delta);
      const best = improvements[0];
      cards.push(_card('most_improved_class', {
        type: 'highlight',
        title: 'Your most improved class',
        value: best.name || 'Class average',
        subtitle: `Class average rose from ${best.from}% to ${best.to}% (+ ${best.delta} points, term ${best.fromTerm} to term ${best.toTerm})`,
        visual: 'trend',
        delta: best.delta,
      }));
    }
  }

  /* Parent compliment — intentionally absent: see the file header. No
     structured compliment source exists, and private message bodies
     must not be quoted. Returns no card unless one is added. */

  return {
    audience: 'teacher',
    subjectId: teacherUserId,
    period: {
      periodType: resolved.periodType,
      academicYearId: resolved.academicYearId,
      academicYearName: resolved.academicYearName,
      termId: resolved.termId,
      termNumber: resolved.termNumber,
      termName: resolved.termName,
      dateScoped: resolved.dateScoped,
    },
    cover: {
      title: 'Your teaching year',
      subtitle: resolved.termName ? `${resolved.termName}${resolved.academicYearName ? ` · ${resolved.academicYearName}` : ''}` : resolved.academicYearName || 'This academic year',
      private: true,
    },
    cards,
    suppressed: false,
  };
}

/* ── computeClass ──────────────────────────────────────────── */
/* The class's active students (the only rows a class summary ever reads). */
async function _activeStudents(ctx, schoolId, classId) {
  return tenantModel('students', ctx)
    .find({ schoolId, classId, status: 'active' }).select('id houseId house').lean();
}

async function computeClass({ schoolId, classId, period, ctx }) {
  const resolved = await _resolvePeriod(ctx, period);
  if (resolved.error) return { error: resolved.error };

  /* Cohort under MIN_COHORT: suppress the entire card set (plan §3).
     The reason is generic — the exact size is not disclosed. */
  const students = await _activeStudents(ctx, schoolId, classId);
  if (students.length < MIN_COHORT) {
    return { audience: 'class', subjectId: classId, suppressed: true, reason: 'cohort_too_small', cards: [] };
  }
  const studentIds = students.map(s => s.id);
  const dateFilter = _dateRange(resolved);
  const cards = [];

  /* Attendance — marked ratio over the days a register was taken for
     this class; unmarked slots reported separately, never as absence
     (plan §7). */
  const att = await tenantModel('attendance', ctx)
    .find({ schoolId, classId, ...dateFilter })
    .select('studentId date').lean();
  if (att.length) {
    const byDate = new Map();
    for (const r of att) {
      const set = byDate.get(r.date) || new Set();
      set.add(r.studentId);
      byDate.set(r.date, set);
    }
    let marked = 0, expected = 0;
    for (const set of byDate.values()) { marked += set.size; expected += students.length; }
    const pct = expected ? _round((marked / expected) * 100) : null;
    const unmarked = Math.max(0, expected - marked);
    cards.push(_card('attendance_marked', {
      type: 'progress',
      title: 'Registers marked',
      value: pct,
      unit: '%',
      subtitle: unmarked
        ? `${marked} of ${expected} student-days marked · ${unmarked} unmarked (not an absence count)`
        : `${marked} student-days marked across ${byDate.size} register day${byDate.size === 1 ? '' : 's'}`,
      visual: 'attendance',
      unmarked,
    }));
  }

  /* Average improvement — published term averages for this class,
     MIN_COHORT marked students in both compared terms. */
  if (resolved.academicYearId) {
    const rows = await _classTermAverages(ctx, schoolId, classId, resolved.academicYearId, resolved.termNumber ?? null);
    const imp = _improvement(rows);
    if (imp) {
      cards.push(_card('average_improvement', {
        type: 'highlight',
        title: 'Class average movement',
        value: imp.delta > 0 ? `+ ${imp.delta}` : String(imp.delta),
        unit: 'points',
        subtitle: `${imp.from}% to ${imp.to}% (term ${imp.fromTerm} to term ${imp.toTerm}, published marks)`,
        visual: 'trend',
        delta: imp.delta,
      }));
    }
  }

  /* Merits total for the cohort — behaviour_incidents for these
     students, type 'merit', in range. */
  if (studentIds.length) {
    const incidents = await tenantModel('behaviour_incidents', ctx)
      .find({ schoolId, studentId: { $in: studentIds }, type: 'merit', ...NOT_DELETED, ...dateFilter })
      .select('studentId points').lean();
    if (incidents.length) {
      const points = incidents.reduce((s, i) => s + Math.abs(signedPoints(i)), 0);
      cards.push(_card('merits_total', {
        type: 'stat',
        title: 'Merits earned',
        value: incidents.length,
        subtitle: `${points} merit point${points === 1 ? '' : 's'} across the class`,
        visual: 'merit',
      }));
    }
  }

  /* House points — only when the school actually has houses and these
     students belong to them: net points per house for this cohort.
     Aggregate only; no student is named. */
  const schoolDoc = await _model('schools').findOne({ id: schoolId }).select('houses').lean().catch(() => null);
  const houses = Array.isArray(schoolDoc?.houses) ? schoolDoc.houses : [];
  if (houses.length && studentIds.length) {
    const byHouse = new Map();
    for (const s of students) {
      const hid = s.houseId ?? s.house ?? null;
      if (hid) byHouse.set(s.id, hid);
    }
    if (byHouse.size) {
      const incidents = await tenantModel('behaviour_incidents', ctx)
        .find({ schoolId, studentId: { $in: [...byHouse.keys()] }, ...NOT_DELETED, ...dateFilter })
        .select('studentId points type').lean();
      const totals = new Map();
      for (const i of incidents) {
        const hid = byHouse.get(i.studentId);
        totals.set(hid, (totals.get(hid) || 0) + signedPoints(i));
      }
      if (totals.size) {
        const nameOf = Object.fromEntries(houses.map(h => [h.id ?? h.name, h.name]));
        const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]);
        const [topHid, topPts] = ranked[0];
        cards.push(_card('house_points', {
          type: 'stat',
          title: 'House points',
          value: nameOf[topHid] || topHid,
          subtitle: `Leading house for this cohort with ${topPts} net point${topPts === 1 ? '' : 's'}${ranked.length > 1 ? ` · ${ranked.length} houses represented` : ''}`,
          visual: 'house',
        }));
      }
    }
  }

  return {
    audience: 'class',
    subjectId: classId,
    period: {
      periodType: resolved.periodType,
      academicYearId: resolved.academicYearId,
      academicYearName: resolved.academicYearName,
      termId: resolved.termId,
      termNumber: resolved.termNumber,
      termName: resolved.termName,
      dateScoped: resolved.dateScoped,
    },
    cover: {
      title: 'Class summary',
      subtitle: resolved.termName ? `${resolved.termName}${resolved.academicYearName ? ` · ${resolved.academicYearName}` : ''}` : resolved.academicYearName || 'This academic year',
      private: true,
      aggregateOnly: true,
    },
    cards,
    suppressed: false,
  };
}

/* ── Snapshot cache (wrapped_snapshots) ──────────────────────
   Defined defensively via _model('wrapped_snapshots') so this module
   works with or without the collection (and its unique index) being
   created by anyone else: every access is wrapped, and any failure
   degrades to compute-without-cache instead of failing the request. */
function _snapshots() {
  try { return _model('wrapped_snapshots'); } catch { return null; }
}

function _snapshotKey(schoolId, audience, subjectId, period) {
  /* The unique wrap_lookup index has no version component — keying reads
     by version would miss forever after a bump and then collide on
     create. Version is a stored field checked on read, not part of the key. */
  return {
    schoolId,
    audience,
    subjectId,
    periodType: period?.periodType || 'term',
    academicYearId: period?.academicYearId ?? null,
    termId: period?.termId ?? null,
  };
}

async function _readSnapshot(schoolId, audience, subjectId, period) {
  const M = _snapshots();
  if (!M) return null;
  try {
    const doc = await M.findOne(_snapshotKey(schoolId, audience, subjectId, period)).sort({ generatedAt: -1 }).lean();
    if (doc && doc.version !== SNAPSHOT_VERSION) return null;   // stale schema version → rebuild + overwrite same row
    return doc;
  } catch { return null; }
}

async function _writeSnapshot(schoolId, audience, subjectId, period, deck) {
  const M = _snapshots();
  if (!M) return;
  try {
    const key = _snapshotKey(schoolId, audience, subjectId, period);
    const existing = await M.findOne(key).lean();
    const doc = {
      ...key,
      version: SNAPSHOT_VERSION,
      id: existing?.id || uuidv4(),
      data: deck,
      status: deck.cards?.length ? 'ready' : 'partial',
      generatedAt: new Date().toISOString(),
    };
    if (existing) await M.updateOne({ id: existing.id }, { $set: { data: doc.data, status: doc.status, generatedAt: doc.generatedAt, version: doc.version } });
    else await M.create(doc);
  } catch (err) {
    console.error('[wrappedTeacherService] snapshot write skipped:', err.message);
  }
}

/**
 * getOrBuild({ audience, subjectId, period, ctx, build })
 * Read a cached deck; on a miss (or an empty deck, which is never
 * cached so late-arriving data shows up) run build() and try to store.
 * Suppressed results are never cached — a cohort crossing the size
 * floor must take effect on the next request.
 */
async function getOrBuild({ audience, subjectId, period, ctx, build }) {
  const cached = await _readSnapshot(ctx.schoolId, audience, subjectId, period);
  if (cached?.data) return { ...cached.data, cached: true };

  const deck = await build();
  if (deck?.error) return deck;
  if (deck?.suppressed || !deck?.cards?.length) return deck;      // not cached
  await _writeSnapshot(ctx.schoolId, audience, subjectId, period, deck);
  return { ...deck, cached: false };
}

async function getOrBuildTeacher({ teacherUserId, period, ctx }) {
  return getOrBuild({
    audience: 'teacher',
    subjectId: teacherUserId,
    period,
    ctx,
    build: () => computeTeacher({ schoolId: ctx.schoolId, teacherUserId, period, ctx }),
  });
}

async function getOrBuildClass({ classId, period, ctx }) {
  const cached = await _readSnapshot(ctx.schoolId, 'class', classId, period);
  if (cached?.data) {
    /* A class that has since dropped under the privacy floor suppresses —
       it never serves yesterday's aggregate for a group that is now tiny.
       One indexed cohort read buys that guarantee on a cache hit. */
    const students = await _activeStudents(ctx, ctx.schoolId, classId);
    if (students.length >= MIN_COHORT) return { ...cached.data, cached: true };
  }
  return getOrBuild({
    audience: 'class',
    subjectId: classId,
    period,
    ctx,
    build: () => computeClass({ schoolId: ctx.schoolId, classId, period, ctx }),
  });
}

module.exports = {
  SNAPSHOT_VERSION,
  MIN_COHORT,
  computeTeacher,
  computeClass,
  getOrBuild,
  getOrBuildTeacher,
  getOrBuildClass,
  _resolvePeriod,
};
