/* ============================================================
   Msingi — Parent Portal Routes
   All endpoints require JWT with role === 'parent'.
   Parents are linked to one or more children via studentIds[].

   GET /api/parent-portal/children          — list of parent's children
   GET /api/parent-portal/dashboard/:childId — full dashboard for one child
   ============================================================ */
'use strict';

const express            = require('express');
const { authMiddleware } = require('../middleware/auth');
const { clientIp } = require('../utils/client-ip');
const { CURRENCY_SYMBOLS } = require('../middleware/tenant');
const { planGate }       = require('../middleware/plan');
/* One alphabet, one hash, one TTL — shared with the office console that
   issues the codes (see utils/link-codes.js for why). */
const {
  hashLinkCode: _hashLinkCode,
  normaliseLinkCode: _normaliseLinkCode,
} = require('../utils/link-codes');
const { attendanceRate } = require('../services/student-insights');

/* Portal access is the tier boundary: student portals need 'student', parent
   portals need 'family'. Before this, the tiers existed only as prices — a
   Base school's parents and students could still log in. */
const PLAN = planGate('parent_portal');
const { _model }         = require('../utils/model');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { snapshotNames } = require('../utils/assessment-names');
const { OWED, STANDING } = require('../utils/payment-rules');
const { sortReportsByPeriod } = require('../utils/report-order');
const { coverageStreamOr: ticksFor } = require('../utils/topic-coverage');
const { medicalSettings } = require('../utils/medical-access');
const { isTimetablePublished, publishedReader } = require('../utils/timetable-publish');
const { resolveCurrentPeriod } = require('./academic-config');
const { _getMpesaConfig } = require('./mpesa');
const { _inboxQuery } = require('./messages');
const { ok, created, E } = require('../utils/response');
const AuditService = require('../services/audit');
// Weekly Snapshot's read logic is shared with weekly-snapshots.js's own
// staff-facing routes — see that file's _findAuthorizedStudent header
// comment for why this isn't reimplemented here.
const { _helpers: weeklySnapshotHelpers } = require('./weekly-snapshots');
const { resolveMessageCategories, resolveOneCategory } = require('../utils/parent-message-recipients');
const { recipientSummary } = require('../utils/message-audience');
const { audienceClause } = require('../utils/announcement-audience');
const { messageExtras } = require('../utils/message-extras');
const { transportRidesFor } = require('../utils/transport-ride');
const { createDirectMessage } = require('./messages');
const { forStudent } = require('../utils/assignment-view');
const behaviourReplies = require('../utils/behaviour-replies');
const { studentStreamOr, filterElectivesForStudent } = require('../utils/lesson-audience');
const { withPrivateStudy } = require('../utils/student-free-lessons');

/* DELETE /api/behaviour/incidents/:id is a soft delete (status 'resolved' +
   deletedAt). A withdrawn entry must not reach a parent: not in the
   history, not in the dashboard points, not open for replies. Same clause
   student-portal.js uses for its own soft-deleted rows. */
const NOT_DELETED_INCIDENT = { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] };

const router = express.Router();

function _requireParent(req, res) {
  const role = req.jwtUser?.role;
  /* A staff member who is also a parent holds both roles on ONE account
     (mobile role switching sends the same token to both faces). Rejecting
     anything whose PRIMARY role is not parent made the parent face a dead
     end for them, so accept any account that holds the role at all. */
  const roles = Array.isArray(req.jwtUser?.roles) && req.jwtUser.roles.length
    ? req.jwtUser.roles
    : [role];
  const isParent = role === 'parent' || role === 'guardian'
    || roles.includes('parent') || roles.includes('guardian');
  if (!isParent) {
    E.forbidden(res, 'This endpoint is for parent accounts only.');
    return false;
  }
  return true;
}

/* ══════════════════════════════════════════════════════════════
   GET /api/parent-portal/family-summary
   Aggregate totals across ALL linked children — one call for the
   family hero strip (total balance, today's attendance, messages).
   ══════════════════════════════════════════════════════════════ */
router.get('/family-summary', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId, studentIds = [], guardianOf = [], userId, role } = req.jwtUser;
    const ids     = [...new Set([...studentIds, ...guardianOf])];
    const todayISO = new Date().toISOString().slice(0, 10);

    if (ids.length === 0) {
      return ok(res, { childrenCount: 0, totalBalance: 0, presentToday: 0, upcomingEvents: 0, unreadMessages: 0 });
    }

    const FeeInvoices = tenantModel('invoices', tenantContext(req));
    const Attendance  = tenantModel('attendance', tenantContext(req));
    const Messages    = tenantModel('messages', tenantContext(req));
    const Events      = tenantModel('events', tenantContext(req));

    // Same inbox-membership + unread definition the bell/Messages page
    // itself uses (messages.js's _inboxQuery + isRead.${userId}) — this
    // previously queried recipientId/readAt, fields the messages
    // collection has never actually had (real shape: `recipients` +
    // `isRead: {[userId]: true}`), so this count was always 0 regardless
    // of real unread messages, silently disagreeing with the bell's own
    // (correct) count.
    const [invoices, todayAtt, unreadMsgs, eventCount] = await Promise.all([
      FeeInvoices.find({ schoolId, studentId: { $in: ids }, balance: { $gt: 0 }, ...OWED })
        .select('studentId balance').lean().catch(() => []),
      Attendance.find({ schoolId, studentId: { $in: ids }, date: todayISO })
        .select('studentId status').lean().catch(() => []),
      Messages.countDocuments({
        ..._inboxQuery({ schoolId, userId, role }),
        [`isRead.${userId}`]: { $ne: true },
      }).catch(() => 0),
      // Calendar entries store startDate/endDate, not `date` - the field
      // every parent/student dashboard query used to read, so this count was
      // always zero even when the school calendar had entries.
      Events.countDocuments({
        schoolId,
        $and: [
          { $or: [{ startDate: { $gte: todayISO } }, { endDate: { $gte: todayISO } }] },
          audienceClause('parents'),
        ],
      }).catch(() => 0),
    ]);

    const totalBalance = invoices.reduce((sum, inv) => sum + (inv.balance || 0), 0);
    const attByChild   = {};
    for (const r of todayAtt) attByChild[r.studentId] = r.status;
    const presentToday = Object.values(attByChild).filter(s => s === 'present').length;

    return ok(res, {
      childrenCount:  ids.length,
      totalBalance,
      presentToday,
      upcomingEvents: eventCount,
      unreadMessages: unreadMsgs,
    });
  } catch (err) {
    console.error('[parent-portal GET /family-summary]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   GET /api/parent-portal/children
   List all children linked to this parent account.
   ══════════════════════════════════════════════════════════════ */
router.get('/children', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId, studentIds = [], guardianOf = [] } = req.jwtUser;
    const ids = [...new Set([...studentIds, ...guardianOf])];

    const Students = tenantModel('students', tenantContext(req));
    const children = await Students.find({ id: { $in: ids }, schoolId })
      .select('id firstName lastName admissionNumber classId className photo status')
      .lean();

    /* Some real student documents carry `classId` but no denormalised
       `className` (the admin list resolves it from the class, the portal did
       not). A parent switching between siblings then saw a blank class line
       for exactly the children whose document was written by an older import.
       Resolve the missing names once, from the ids already on the rows. */
    const classIds = [...new Set(children.map(c => c.classId).filter(Boolean))];
    const classRows = classIds.length
      ? await tenantModel('classes', tenantContext(req))
          .find({ schoolId, id: { $in: classIds } })
          .select('id name')
          .lean()
          .catch(() => [])
      : [];
    const classNames = new Map(classRows.map(c => [c.id, c.name]));

    return ok(res, children.map(c => ({
      id:              c.id,
      name:            `${c.firstName} ${c.lastName}`,
      // Split names as well as the joined one: the app renders a first name
      // in a chip and the pair in a header, and re-splitting "Mary Anne Wanjiru"
      // in the client gets it wrong for anyone whose surname is two words.
      firstName:       c.firstName,
      lastName:        c.lastName,
      admissionNumber: c.admissionNumber,
      classId:         c.classId,
      className:       c.className || classNames.get(c.classId) || null,
      photo:           c.photo || null,
      status:          c.status || 'active',
    })));
  } catch (err) {
    console.error('[parent-portal GET /children]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   GET /api/parent-portal/dashboard/:childId
   Full dashboard payload for one child.
   Parent must be linked to that childId.
   ══════════════════════════════════════════════════════════════ */
router.get('/dashboard/:childId', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId, studentIds = [], guardianOf = [] } = req.jwtUser;
    const childId = req.params.childId;
    const linkedIds = [...new Set([...studentIds, ...guardianOf])];

    if (!linkedIds.includes(childId)) {
      return E.forbidden(res, 'You do not have access to this student\'s records.');
    }

    const Students      = tenantModel('students', tenantContext(req));
    const Attendance    = tenantModel('attendance', tenantContext(req));
    const FeeInvoices   = tenantModel('invoices', tenantContext(req));
    const FeePayments   = tenantModel('payments', tenantContext(req));
    const Reports       = tenantModel('report_card_snapshots', tenantContext(req));
    const Coverage      = tenantModel('lesson_coverage', tenantContext(req));
    const Topics        = tenantModel('syllabus_topics', tenantContext(req));
    const Subjects      = tenantModel('subjects', tenantContext(req));
    const ClassSubjects = tenantModel('class_subjects', tenantContext(req));
    const Schools       = _model('schools');
    // behaviour_incidents, not the empty 'behaviour' — see student-portal.js.
    const Behaviour     = tenantModel('behaviour_incidents', tenantContext(req));
    const Exams         = tenantModel('exams', tenantContext(req));
    const Announcements = tenantModel('announcements', tenantContext(req));
    const Events        = tenantModel('events', tenantContext(req));
    const Streams       = tenantModel('streams', tenantContext(req));
    const Teachers      = tenantModel('teachers', tenantContext(req));
    // 'timetable' — NOT 'timetable_slots'. See student-portal.js's
    // identical fix for the full reasoning: these are genuinely different,
    // both-populated collections, and 'timetable_slots' is an orphaned
    // legacy one nothing writes to anymore.
    const Timetable     = await publishedReader(schoolId, tenantContext(req));
    const LibraryLoans  = tenantModel('library_loans', tenantContext(req));

    const todayISO = new Date().toISOString().slice(0, 10);
    // Lowercase — matches how timetable.js's own SlotSchema actually
    // stores `day` (confirmed against real data: a query for 'Monday'
    // matches 0 documents, 'monday' matches every one). A capitalized
    // array here silently broke "Today's Timetable" on this dashboard
    // for every parent, every day, since this route shipped.
    const DAY_NAMES = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const todayDay  = DAY_NAMES[new Date().getDay()];

    /* Three independent reads, ONE batch. They used to be three sequential
       awaits on the critical path of every parent dashboard load; only
       `student` is depended on by anything else here, and the year doc feeds
       the term/attendance filters resolved below. */
    const [student, school, academicYears] = await Promise.all([
      Students.findOne({ id: childId, schoolId })
        .select('id firstName lastName admissionNumber classId className streamId photo status dateOfBirth gender sharingConsent')
        .lean(),
      // Live-resolved, not the schools.academicYear cached field — that
      // field is only ever written by academic-config.js's year-transition
      // endpoint as a backward-compat sync and goes stale the moment that
      // sync is skipped or a year's isCurrent flag changes any other way.
      // Same staleness class report-cards.js's _resolveTermScope was
      // written to fix; this dashboard had the old, unfixed version of it.
      Schools.findOne({ id: schoolId }).select('name portalConfig mpesa').lean(),
      tenantModel('academic_years', tenantContext(req)).find({ schoolId }).lean(),
    ]);
    if (!student) return E.notFound(res, 'Student record not found.');

    // This child's own stream's timetable slots, unioned with any genuine
    // whole-class slot (no streamId at all — e.g. Assembly). Without this,
    // a child in one stream had EVERY stream's lessons for their class
    // merged into "Today's Timetable" — not just a display quirk, a real
    // case of showing a parent the wrong stream's subject/teacher/room.
    const timetableStreamOr = studentStreamOr(student.streamId);

    const { year: currentYearDoc, term: currentTermDoc, termNumber: currentTermNumber } = resolveCurrentPeriod(academicYears);
    const academicYear = currentYearDoc?.name || '';
    const currentTerm  = currentTermDoc?.name || (currentTermNumber ? `Term ${currentTermNumber}` : '');
    const mpesaEnabled = !!_getMpesaConfig(school);

    // ── Attendance ───────────────────────────────────────────
    // Reported directly 2026-10-27, "is the parent portal live, pulling
    // data as required" — a real child with 18 real attendance records
    // this term showed 0 present/absent/late/total on this dashboard.
    // Root cause: `attendance` documents have no `academicYear` field at
    // all (confirmed directly against live data — every real record has
    // only date/classId/streamId/studentId/status, never academicYear),
    // so this filter matched zero documents, always, for every parent,
    // every child, every school, since this route shipped. Same class of
    // staleness the comment above this block already flags for the YEAR
    // resolution — just a field that was never populated in the first
    // place rather than one that goes stale. Scoped by the resolved
    // term's own date range instead (currentTermDoc.startDate/endDate),
    // the same boundary _resolveCurrentPeriod itself is built on; no
    // term resolved (school never configured academic years) falls back
    // to all-time rather than silently showing zero.
    const attDateFilter = currentTermDoc
      ? { date: { $gte: currentTermDoc.startDate, $lte: currentTermDoc.endDate } }
      : {};

    /* This child's OWN stream's coverage, unioned with any legacy/whole-class
       record — declared here because the batched read below needs it. */
    const coverageStreamOr = ticksFor(student.streamId);

    /* Five independent reads in ONE batch. Each of these used to be awaited on
       its own, one after another, so a parent waited out every round-trip in
       series before the page could render. Nothing here depends on anything
       else in the batch — the coverage subject list is the only derived input,
       and only the block below consumes it. */
    let [attRecords, invoices, recentPayments, reportCards, coverageSubjectIdsRaw, offeredSubjectDocs] = await Promise.all([
      Attendance.find({ schoolId, studentId: childId, ...attDateFilter })
        .select('status date').lean(),
      FeeInvoices.find({ schoolId, studentId: childId, ...OWED })
        .select('total balance status dueDate termId').lean(),
      FeePayments.find({ schoolId, studentId: childId, ...STANDING })
        .sort({ paidAt: -1 }).limit(5)
        .select('amount paidAt mpesaCode method reference').lean(),
      Reports.find({
        schoolId, studentId: childId, status: 'published', superseded: { $ne: true },
      }).sort({ publishedAt: -1 }).limit(60)
        .select('id academicYear termName termNumber totalScore averageScore gpa rankings status publishedAt version termId academicYearId subjects reportLabel cycle')
        .lean(),
      student.classId
        ? Coverage.distinct('subjectId', { schoolId, classId: student.classId, academicYear, $or: coverageStreamOr })
        : [],
      // Every subject the class actually studies, not only the ones with a
      // coverage record. Without this, a subject at 0 lessons taught simply
      // vanished from the parent's coverage view instead of showing 0%.
      student.classId
        ? ClassSubjects.find({ schoolId, classId: student.classId, isActive: { $ne: false } })
            .select('subjectId').lean().catch(() => [])
        : [],
    ]);

    const coverageSubjectIds = [...new Set([
      ...coverageSubjectIdsRaw,
      ...offeredSubjectDocs.map(s => s.subjectId).filter(Boolean),
    ])];

    /* One counting rule for the whole product (student-insights.js): the
       denominator is present + late + absent + authorised_absence; holiday,
       excluded and partial are recorded but not counted. The old formula
       divided by EVERY record, so a holiday lowered a child's percentage
       while the alert engine ignored it — card and alert disagreed. */
    const attSummary = { present: 0, absent: 0, late: 0, authorisedAbsence: 0, total: 0 };
    attRecords.forEach(r => {
      if (r.status === 'present') attSummary.present++;
      else if (r.status === 'absent') attSummary.absent++;
      else if (r.status === 'late') attSummary.late++;
      else if (r.status === 'authorised_absence') attSummary.authorisedAbsence++;
    });
    const attRate = attendanceRate({
      present: attSummary.present,
      late: attSummary.late,
      absent: attSummary.absent,
      authorisedAbsence: attSummary.authorisedAbsence,
    });
    attSummary.total = attRate.denominator;
    /* No marked records is null, not 0% - an unmarked register is not an
       absence. The client renders null as an em dash. */
    attSummary.percentage = attRate.rate === null ? null : Math.round(attRate.rate);

    // Last 5 attendance records for the parent
    const recentAttendance = attRecords
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .slice(0, 5)
      .map(r => ({ date: r.date, status: r.status }));

    // ── Fee balance, clearance & recent payments ─────────────
    const feeBalance   = invoices.reduce((acc, inv) => acc + (inv.balance || 0), 0);
    const totalBilled  = invoices.reduce((acc, inv) => acc + (inv.total  || 0), 0);
    const feeClearancePct = totalBilled > 0
      ? Math.round(((totalBilled - feeBalance) / totalBilled) * 100)
      : 100;

    // ── Lessons coverage ─────────────────────────────────────
    // A coverage record's mere EXISTENCE means "covered" — the previous
    // `covered: true` condition never matched any real document (see
    // lessons.js's POST /coverage), so this always showed 0% regardless
    // of real progress. coverageStreamOr: this child's OWN stream's coverage
    // UNION any legacy/whole-class record — see student-portal.js's
    // identical fix for the full reasoning.
    let lessonsCoverage = [];
    if (student.classId && coverageSubjectIds.length) {
      const subjectIds  = coverageSubjectIds;
      const subjectDocs = await Subjects.find({ id: { $in: subjectIds }, schoolId }).select('id name code').lean();
      const subjectMap  = Object.fromEntries(subjectDocs.map(s => [s.id, s]));

      // Class-scoped, same as lessons.js's _topicClassFilterPart (2026-09
      // fix): a pre-migration topic with no classId still counts for every
      // class, but a topic scoped to a DIFFERENT class must not inflate
      // this child's own class total.
      const topicClassOr = [{ classId: student.classId }, { classId: { $exists: false } }];

      // Count TOPICS, not coverage rows: a topic with two subtopics is still
      // one topic, and only counts as covered when every subtopic is. The
      // previous count compared rows to topics, which could report 300%.
      // Keep the class-only set separate so the family app can explain the
      // child's extra individual instruction without inventing a "behind" state.
      const [allTopics, coverageRecords] = await Promise.all([
        Topics.find({ schoolId, $or: topicClassOr })
          .select('id subjectId title order subtopics')
          .sort({ order: 1, createdAt: 1 })
          .lean()
          .catch(() => []),
        // Whole-class marks plus this child's individual ones (v5.277.0);
        // another student's individual mark never counts for this child.
        Coverage.find({ schoolId, classId: student.classId, $or: coverageStreamOr, $and: [{ $or: [{ studentId: { $exists: false } }, { studentId: student.id }] }] })
          .select('topicId subtopicId studentId coveredAt')
          .lean()
          .catch(() => []),
      ]);
      const classKeys = new Set();
      const childKeys = new Set();
      const topicSubject = new Map(allTopics.map(topic => [topic.id, topic.subjectId]));
      const lastBySubject = new Map();
      for (const record of coverageRecords) {
        const key = `${record.topicId}__${record.subtopicId ?? ''}`;
        childKeys.add(key);
        if (!record.studentId) classKeys.add(key);
        if (record.coveredAt) {
          const date = new Date(record.coveredAt);
          const subjectId = topicSubject.get(record.topicId);
          if (
            subjectId &&
            !Number.isNaN(date.getTime()) &&
            (!lastBySubject.has(subjectId) || date > lastBySubject.get(subjectId))
          ) {
            lastBySubject.set(subjectId, date);
          }
        }
      }
      const bySubject = new Map();
      for (const topic of allTopics) {
        const row = bySubject.get(topic.subjectId) ?? {
          total: 0,
          covered: 0,
          classCovered: 0,
          individual: 0,
          nextTopic: null,
          lastCoveredAt: lastBySubject.get(topic.subjectId) ?? null,
        };
        row.total += 1;
        const subs = Array.isArray(topic.subtopics) ? topic.subtopics : [];
        const done = subs.length
          ? subs.every(st => childKeys.has(`${topic.id}__${st.id}`))
          : childKeys.has(`${topic.id}__`);
        const classDone = subs.length
          ? subs.every(st => classKeys.has(`${topic.id}__${st.id}`))
          : classKeys.has(`${topic.id}__`);
        if (done) row.covered += 1;
        if (classDone) row.classCovered += 1;
        if (done && !classDone) row.individual += 1;
        if (!done && !row.nextTopic) row.nextTopic = topic.title || null;
        bySubject.set(topic.subjectId, row);
      }

      for (const subjectId of subjectIds) {
        const row = bySubject.get(subjectId);
        if (!row || row.total === 0) continue;
        lessonsCoverage.push({
          subjectId,
          subjectName:  subjectMap[subjectId]?.name || subjectId,
          subjectCode:  subjectMap[subjectId]?.code || '',
          coveredTopics: row.covered,
          totalTopics: row.total,
          percentage: Math.round((row.covered / row.total) * 100),
          classCoveredTopics: row.classCovered,
          classPercentage: Math.round((row.classCovered / row.total) * 100),
          individualTopics: row.individual,
          nextTopic: row.nextTopic,
          lastCoveredAt: row.lastCoveredAt ? row.lastCoveredAt.toISOString().slice(0, 10) : null,
        });
      }
    }

    // ── Published report cards ───────────────────────────────
    // (fetched in the batch above — reportCards)

    // ── Real per-subject marks — the one place this dashboard can show an
    // actual mark, since family roles have no access to the live Markbook
    // at all (see server/utils/repairPermissions.js — student/parent carry
    // no grades/assessment grant). Sourced only from the most recently
    // published report card's own subjects snapshot, never provisional
    // assessment_marks data. Was previously conflated with lessonsCoverage
    // below (curriculum coverage percentage mislabeled as "Grades"/"My
    // Average") — this is the real thing.
    // Latest by period, not by publish date (v5.278.0 — see utils/report-order.js).
    reportCards = sortReportsByPeriod(reportCards, academicYears).slice(0, 6);
    const latestSubjects  = reportCards[0]?.subjects || {};
    const markSubjectIds  = Object.keys(latestSubjects);
    /* Name every subject that appears on ANY listed card, not just the
       latest one: each row has its own Share button, and a subject added or
       dropped between terms would otherwise reach the poster as a raw id. */
    const allSubjectIds = [...new Set(reportCards.flatMap(rc => Object.keys(rc.subjects || {})))];
    const markSubjectDocs = allSubjectIds.length
      ? await Subjects.find({ id: { $in: allSubjectIds }, schoolId }).select('id name').lean()
      : [];
    const markSubjectNameMap = Object.fromEntries(markSubjectDocs.map(s => [s.id, s.name]));
    const subjectMarks = markSubjectIds
      .map(subjectId => ({
        subjectId,
        subjectName: markSubjectNameMap[subjectId] || subjectId,
        finalScore:  latestSubjects[subjectId]?.finalScore ?? null,
        grade:       latestSubjects[subjectId]?.grade ?? null,
        // Homework / Assignment mark — the HW component of the SAME published
        // report-card snapshot (exactly the per-type column the report card
        // itself already prints). Reported directly: "assignments should be
        // included with their score." Never live Markbook data — this is the
        // vetted, published breakdown, so it adds no new visibility.
        assignmentScore: latestSubjects[subjectId]?.breakdown?.HW ?? null,
        // The published snapshot's own per-type split (still no live Markbook
        // data) — the portal renders the breakdown for each subject.
        breakdown:    latestSubjects[subjectId]?.breakdown ?? null,
        classAverage: latestSubjects[subjectId]?.classAverage ?? null,
        deviation:    latestSubjects[subjectId]?.deviation ?? null,
      }))
      .sort((a, b) => a.subjectName.localeCompare(b.subjectName));
    // subjectMarks carries the published snapshot's own per-type split
    // (breakdown/classAverage/deviation) for the portal's Grades page; the
    // report-card LIST itself only needs the summary fields plus a compact
    // name -> score map, which is what the share poster draws its subject
    // bars from. Without it the poster rendered empty "Subjects" / "Top
    // subject" tiles as em dashes.
    const reportCardsOut = reportCards.map(({ subjects, ...rc }) => {
      const scores = {};
      for (const [subjectId, raw] of Object.entries(subjects || {})) {
        const name = markSubjectNameMap[subjectId];
        if (!name) continue;   // a deleted subject never becomes a raw id on a poster
        const score = typeof raw === 'number' ? raw : (raw?.finalScore ?? raw?.score ?? null);
        if (typeof score === 'number' && Number.isFinite(score)) scores[name] = score;
      }
      const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
      /* Deliberately NOT named `subjects`: the raw per-type breakdown
         (grade/breakdown/classAverage/deviation) must never ride along in
         the list. This is only the name -> final score pairs the share
         poster draws its bars from. */
      return {
        ...rc,
        subjectScores: scores,
        subjectCount: ranked.length,
        topSubject: ranked.length ? { name: ranked[0][0], score: ranked[0][1] } : null,
      };
    });

    // Per-subject improvement/drop vs previous published report card.
    const previousReportCard = reportCards.length >= 2 ? reportCards[1] : null;
    const previousSubjects = previousReportCard?.subjects || {};
    const subjectDeltas = markSubjectIds.map(subjectId => {
      const current = latestSubjects[subjectId]?.finalScore ?? null;
      const previous = previousSubjects[subjectId]?.finalScore ?? null;
      const delta = (current != null && previous != null) ? Math.round((current - previous) * 10) / 10 : null;
      return {
        subjectId,
        subjectName: markSubjectNameMap[subjectId] || subjectId,
        currentScore: current,
        previousScore: previous,
        delta,
        improving: delta != null ? delta > 0 : null,
      };
    }).sort((a, b) => (b.delta ?? 0) - (a.delta ?? 0));

    // ── Academic trend (chronological term averages) ─────────
    const academicTrend = [...reportCards]
      .sort((a, b) => {
        const ay = (s) => s.academicYear?.replace('/', '') ?? '0';
        if (ay(a) !== ay(b)) return ay(a).localeCompare(ay(b));
        return (a.termNumber ?? 0) - (b.termNumber ?? 0);
      })
      .map(rc => ({
        label:   `${rc.academicYear ?? ''} T${rc.termNumber ?? ''}`.trim(),
        average: rc.averageScore ?? null,
        gpa:     rc.gpa ?? null,
      }))
      .filter(t => t.average != null);

    // ── Extended data (parallel) ─────────────────────────────
    const [
      bRecords,
      upcomingExamsDocs,
      announcementsDocs,
      upcomingEventsDocs,
      streamDoc,
      timetableSlots,
      nextDueInvoice,
      borrowedBooksDocs,
    ] = await Promise.all([
      Behaviour.find({ schoolId, studentId: childId, ...NOT_DELETED_INCIDENT })
        .sort({ date: -1, createdAt: -1 }).limit(50)
        .select('id points type category description date title reportedBy createdBy classId studentId subjectName').lean()
        .catch(() => []),
      student.classId
        ? Exams.find({ schoolId, classId: student.classId, date: { $gte: todayISO } })
            .sort({ date: 1 }).limit(4)
            .select('subjectName date startTime type').lean()
            .catch(() => [])
        : [],
      Announcements.find({
        schoolId,
        $and: [
          { $or: [{ expiresAt: { $gte: new Date() } }, { expiresAt: { $exists: false } }, { expiresAt: null }] },
          // Same clause as GET /notices below: an announcement addressed to
          // staff must not reach a parent's dashboard either, and the limit(3)
          // is applied after the filter so the three shown are three visible
          // posts rather than three posts minus the staff-only ones.
          audienceClause('parents'),
        ],
      }).sort({ createdAt: -1 }).limit(3)
        .select('title body createdAt priority').lean()
        .catch(() => []),
      // Same field mix-up as the family summary above: events carry
      // startDate/endDate. The response keeps a `date` alias because the
      // phone's cards read that field.
      Events.find({
        schoolId,
        $and: [
          { $or: [{ startDate: { $gte: todayISO } }, { endDate: { $gte: todayISO } }] },
          audienceClause('parents'),
        ],
      })
        .sort({ startDate: 1 }).limit(100)
        .select('title startDate endDate category location')
        .lean()
        .then(rows => rows.map(e => ({ ...e, date: e.startDate })))
        .catch(() => []),
      // Form/assistant teacher lives on the STUDENT'S STREAM, not the class
      // (classes.formTeacherId is a legacy, never-written field — fixed
      // while adding assistant/co-homeroom support, 2026-10-29).
      student.streamId
        ? Streams.findOne({ id: student.streamId, schoolId })
            .select('formTeacherId assistantFormTeacherId name').lean().catch(() => null)
        : null,
      // Unpublished timetables are not shown to parents (see utils/timetable-publish.js).
      student.classId && (await isTimetablePublished(schoolId))
        ? Timetable.find({ schoolId, classId: student.classId, day: todayDay, isActive: true, $or: timetableStreamOr })
            .sort({ startTime: 1 })
            .select('subject subjectId teacherName coTeacherNames day period type startTime endTime room').lean()
            .then(async rows => withPrivateStudy(tenantContext(req), schoolId, student, await filterElectivesForStudent(tenantContext(req), schoolId, student, rows), rows))   // options they take only (v5.270.0)
            .then(rows => rows.map(s => ({ ...s, subjectName: s.subject }))) // alias — see student-portal.js
            .catch(() => [])
        : [],
      FeeInvoices.findOne({ schoolId, studentId: childId, ...OWED, balance: { $gt: 0 }, dueDate: { $gte: todayISO } })
        .sort({ dueDate: 1 }).select('dueDate').lean().catch(() => null),
      LibraryLoans.find({ schoolId, borrowerId: childId, status: { $in: ['active', 'overdue', 'lost'] } })
        .sort({ dueDate: 1 })
        .select('id bookId bookTitle status dueDate lostAt')
        .lean().catch(() => []),
    ]);

    // Behaviour summary
    const totalPoints   = bRecords.reduce((sum, r) => sum + (Number(r.points) || 0), 0);
    // Who logged it and where (display name only, staff ids stripped) — the
    // same treatment as the full history in GET /behaviour/:childId.
    const latestRewardRaw = bRecords.find(r => (Number(r.points) || 0) > 0) || null;
    const summaryPicks = [latestRewardRaw, bRecords[0]].filter(Boolean);
    const summaryOut = await _withRecordedByAndWhere(req, summaryPicks)
      .catch(() => summaryPicks.map(({ reportedBy, createdBy, classId, studentId, ...d }) => d));
    const summaryById = Object.fromEntries(summaryOut.map(d => [d.id, d]));
    const latestReward  = latestRewardRaw ? summaryById[latestRewardRaw.id] ?? null : null;
    const latestComment = bRecords[0] ? summaryById[bRecords[0].id] ?? null : null;
    const badgeLevel    = totalPoints >= 500 ? 'gold' : totalPoints >= 200 ? 'silver' : totalPoints >= 50 ? 'bronze' : null;

    // Class teacher name(s) — main + assistant/co-homeroom teacher
    let classTeacher = null;
    let assistantClassTeacher = null;
    const homeroomTeacherIds = [streamDoc?.formTeacherId, streamDoc?.assistantFormTeacherId].filter(Boolean);
    if (homeroomTeacherIds.length) {
      const ts = await Teachers.find({ id: { $in: homeroomTeacherIds }, schoolId })
        .select('id firstName lastName title').lean().catch(() => []);
      const nameById = Object.fromEntries(ts.map(t => [t.id, `${t.title ? t.title + ' ' : ''}${t.firstName} ${t.lastName}`.trim()]));
      classTeacher           = nameById[streamDoc?.formTeacherId] ?? null;
      assistantClassTeacher  = nameById[streamDoc?.assistantFormTeacherId] ?? null;
    }

    return ok(res, {
      child: {
        id:              childId,
        name:            `${student.firstName} ${student.lastName}`,
        firstName:       student.firstName,
        admissionNumber: student.admissionNumber,
        classId:         student.classId,
        className:       student.className,
        photo:           student.photo || null,
        gender:          student.gender,
        status:          student.status,
        // Report sharing (Phase 1): the child's own name/photo switches, so
        // the share dialog can offer a photo toggle that means something
        // instead of promising an image the server will refuse. The server
        // re-checks this at render time regardless — this is the prompt, not
        // the gate.
        sharingConsent:  student.sharingConsent || null,
      },
      school:             { name: school?.name, academicYear, currentTerm, portalConfig: school?.portalConfig || null, mpesaEnabled },
      attendance:         attSummary,
      recentAttendance,
      feeBalance,
      feeClearancePct,
      nextFeeDueDate:     nextDueInvoice?.dueDate ?? null,
      recentPayments,
      lessonsCoverage,
      subjectMarks,
      assignmentLabel: (await snapshotNames(tenantContext(req), schoolId, reportCards[0]?.id)).HW?.label ?? null,
      subjectDeltas,
      reportCards: reportCardsOut,
      academicTrend,
      classTeacher,
      assistantClassTeacher,
      timetableToday:     timetableSlots,
      behaviourSummary:   { totalPoints, badgeLevel, latestReward, latestComment },
      upcomingExams:      upcomingExamsDocs,
      announcements:      announcementsDocs,
      // The next few for the home cards; the calendar lists them all (v5.348.0).
      upcomingEvents:     upcomingEventsDocs.slice(0, 4),
      calendarEvents:     upcomingEventsDocs,
      borrowedBooks:      borrowedBooksDocs,
    });
  } catch (err) {
    console.error('[parent-portal GET /dashboard/:childId]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   Weekly Student Snapshot — self-service, bypasses RBAC entirely
   (no rbac()/moduleGate/planGate anywhere in this file, matching
   every other route above). Ownership is enforced by the shared
   helper reading req.jwtUser.studentIds/guardianOf, same as every
   other child-scoped route in this file already checks manually.
   ══════════════════════════════════════════════════════════════ */
router.get('/weekly-snapshot/:childId/weeks', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const result = await weeklySnapshotHelpers.getWeeksForStudent(req, req.params.childId);
    if (result.error === 'not_found') return E.notFound(res, 'Student not found');
    if (result.error === 'forbidden') return E.forbidden(res, 'You do not have access to this student\'s records.');
    return ok(res, result);
  } catch (err) {
    console.error('[parent-portal GET /weekly-snapshot/:childId/weeks]', err);
    return E.serverError(res);
  }
});

router.get('/weekly-snapshot/:childId/:weekStart', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const result = await weeklySnapshotHelpers.getSnapshotDetail(req, req.params.childId, req.params.weekStart);
    if (result.error === 'not_found') return E.notFound(res, 'No snapshot generated for that week');
    if (result.error === 'forbidden') return E.forbidden(res, 'You do not have access to this student\'s records.');
    return ok(res, result);
  } catch (err) {
    console.error('[parent-portal GET /weekly-snapshot/:childId/:weekStart]', err);
    return E.serverError(res);
  }
});

router.get('/weekly-snapshot/:childId/:weekStart/pdf', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    await weeklySnapshotHelpers.streamSnapshotPdf(req, res, req.params.childId, req.params.weekStart);
  } catch (err) {
    console.error('[parent-portal GET /weekly-snapshot/:childId/:weekStart/pdf]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   GET /api/parent-portal/message-recipients?childId=X
   Reported directly: "the parent cannot message the school, in the
   message, I need the parent can select whom they want to message,
   nurse, discipline, subject teachers etc but not fellow parents."
   See server/utils/parent-message-recipients.js for the full design —
   every category here is resolved from real assignment/role data, and
   deliberately never includes another parent, guardian, or student.
   ══════════════════════════════════════════════════════════════ */
router.get('/message-recipients', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { studentIds = [], guardianOf = [] } = req.jwtUser;
    const linkedIds = [...new Set([...studentIds, ...guardianOf])];
    const childId = req.query.childId;
    if (!childId || !linkedIds.includes(childId)) {
      return E.forbidden(res, 'You do not have access to this student\'s records.');
    }
    const categories = await resolveMessageCategories(req, childId);
    // Never leak internal recipient userIds to the client — the key is
    // enough to pick from, re-resolved server-side again on send.
    return ok(res, categories.map(c => ({ key: c.key, label: c.label })));
  } catch (err) {
    console.error('[parent-portal GET /message-recipients]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   POST /api/parent-portal/messages
   Body: { childId, category, subject, body }
   `category` is NEVER trusted as a recipient — it's re-resolved here,
   server-side, from the same real data message-recipients above reads,
   to the actual current staff userId(s). A parent can never reach
   another parent, guardian, or student through this route — there is
   no code path here that can resolve to one.
   ══════════════════════════════════════════════════════════════ */
router.post('/messages', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId, userId, studentIds = [], guardianOf = [] } = req.jwtUser;
    const linkedIds = [...new Set([...studentIds, ...guardianOf])];
    const { childId, category, subject, body } = req.body;

    if (!childId || !linkedIds.includes(childId)) {
      return E.forbidden(res, 'You do not have access to this student\'s records.');
    }
    if (!category || !subject?.trim() || !body?.trim()) {
      return E.badRequest(res, 'category, subject, and body are required');
    }

    const recipientUserIds = await resolveOneCategory(req, childId, category);
    if (!recipientUserIds || recipientUserIds.length === 0) {
      return E.badRequest(res, 'That recipient is no longer available — please pick another and try again.');
    }

    // Re-fetched, not trusted from the JWT — same convention messages.js's
    // own POST / uses, since a JWT's name can be stale.
    const senderUser = await tenantModel('users', tenantContext(req)).findOne({ id: userId, schoolId }).select('name email').lean();
    // The child this message is about, stored ON the message: with two
    // children in one inbox, the teacher reading "can Brian bring his
    // PE kit" must never have to guess which child is meant, and a
    // reply keeps the context automatically (createDirectMessage
    // stitches it from the conversation root).
    const childDoc = await tenantModel('students', tenantContext(req))
      .findOne({ schoolId, id: childId })
      .select('firstName lastName fullName').lean();
    const childName = childDoc
      ? (childDoc.fullName || [childDoc.firstName, childDoc.lastName].filter(Boolean).join(' ') || null)
      : null;
    const msg = await createDirectMessage(req, {
      recipientUserIds,
      subject: subject.trim().slice(0, 200), // email-subject budget, matching messages.js's POST / cap (audit finding 6)
      body: body.trim(),
      senderName: senderUser?.name || senderUser?.email || 'Parent',
      senderRole: 'parent',
      extra: {
        ...(childId ? { childId } : {}),
        ...(childName ? { childName } : {}),
      },
    });
    return created(res, msg);
  } catch (err) {
    console.error('[parent-portal POST /messages]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════════
   Phase 1 mobile screens — the reads the app needs that the single fat
   dashboard payload deliberately does NOT carry.

   The dashboard is built for first paint: totals, the last five of
   everything, stop. Screens 5–13 each need a *history* — a month of
   attendance, every invoice, an invoice's receipts, the term's report,
   the whole notice board, a conversation. Bolting those onto the
   dashboard would have made every parent pay for data they are not
   looking at, on the connection where that hurts most.

   Two conventions, applied to all of them:
     - the same child-access rule as the dashboard (studentIds ∪ guardianOf,
       never a client-supplied id);
     - `ok(res, …)` envelopes and the same nulls-not-zeroes discipline, so
       a screen can tell "nothing recorded yet" from "genuinely zero".
   ══════════════════════════════════════════════════════════════════ */

function _linkedIds(req) {
  return [...new Set([...(req.jwtUser.studentIds || []), ...(req.jwtUser.guardianOf || [])])];
}

/** True (and answers) when this child is not this parent's — see the dashboard's identical guard. */
function _unlinked(req, res, childId) {
  if (_linkedIds(req).includes(childId)) return false;
  E.forbidden(res, 'You do not have access to this student\'s records.');
  return true;
}

/** Currency + symbol from one source of truth (middleware/tenant.js), never hard-coded per route. */
function _money(currency) {
  const code = String(currency || 'KES').toUpperCase();
  return { currency: code, currencySymbol: CURRENCY_SYMBOLS[code] || code };
}

/* ── Screen 5: one month of attendance ─────────────────────────── */

router.get('/attendance/:childId', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId } = req.jwtUser;
    const childId = req.params.childId;
    if (_unlinked(req, res, childId)) return;

    // Validated before it reaches a date filter — this is the only input.
    const rawMonth = String(req.query.month || '');
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(rawMonth) ? rawMonth : new Date().toISOString().slice(0, 7);
    const [year, mon] = month.split('-').map(Number);
    const firstDay = `${month}-01`;
    const lastDay  = new Date(Date.UTC(year, mon, 0)).toISOString().slice(0, 10); // day 0 of next month

    // `$or` covers both storages of `date` (ISO string, as the bulk marker
    // writes it, and a real Date from older imports) without guessing which
    // this school has — guessing is what silently blanked a parent calendar.
    const Attendance = tenantModel('attendance', tenantContext(req));
    const records = await Attendance.find({
      schoolId,
      studentId: childId,
      $or: [
        { date: { $gte: firstDay, $lte: lastDay } },
        { date: { $gte: new Date(`${firstDay}T00:00:00.000Z`), $lte: new Date(`${lastDay}T23:59:59.999Z`) } },
      ],
    }).select('date status note period').sort({ date: 1 }).lean();

    // A day can hold several records (per period/subject). The calendar shows
    // ONE tint per day, so the day resolves to its worst status: a child who
    // was absent for first period did not "attend" that day.
    const WEIGHT = { absent: 3, late: 2, present: 1 };
    const byDay = new Map();
    for (const r of records) {
      const day = String(r.date).slice(0, 10);
      const held = byDay.get(day);
      if (!held || (WEIGHT[r.status] ?? 0) > (WEIGHT[held.status] ?? 0)) byDay.set(day, r);
    }

    const days = [...byDay.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([date, r]) => ({ date, status: r.status }));

    const summary = { present: 0, absent: 0, late: 0, authorisedAbsence: 0, total: 0 };
    for (const d of days) {
      if (d.status === 'present') summary.present += 1;
      else if (d.status === 'absent') summary.absent += 1;
      else if (d.status === 'late') summary.late += 1;
      else if (d.status === 'authorised_absence') summary.authorisedAbsence += 1;
      // holiday / excluded / partial are shown on the calendar but never counted
    }
    /* Same counting rule as the dashboard: marked days only, and no
       denominator means no rate (null), never a false 0%. */
    const monthRate = attendanceRate({
      present: summary.present, late: summary.late,
      absent: summary.absent, authorisedAbsence: summary.authorisedAbsence,
    });
    summary.total = monthRate.denominator;
    summary.percentage = monthRate.rate === null ? null : Math.round(monthRate.rate);

    return ok(res, {
      month,
      summary,
      days,
      // The board asks for the recent exceptions *with their notes* — the
      // reason is the part a parent actually wants.
      exceptions: [...byDay.entries()]
        .filter(([, r]) => r.status === 'absent' || r.status === 'late')
        .sort(([a], [b]) => (a < b ? 1 : -1))
        .slice(0, 5)
        .map(([date, r]) => ({ date, status: r.status, note: r.note || '' })),
    });
  } catch (err) {
    console.error('[parent-portal GET /attendance]', err);
    return E.serverError(res);
  }
});

/* ── Screen 5b: full behaviour incident history (parent-safe fields) ──
   The dashboard's own behaviourSummary already reads this exact
   collection scoped to studentId:childId (see /dashboard/:childId
   above) — this exposes the full list behind that summary. Fields are
   an explicit allow-list, not a deny-list (same defensive convention
   medical.js's /alerts route documents) — so a future field added to
   IncidentSchema is invisible here by default, not leaked by accident.
   `note` (the teacher's private annotation) and `witnesses` (other
   students' userIds) are deliberately never selected: they would turn
   "my child's own incident record" into "the staff's internal case
   file" — see behaviour.js's IncidentSchema. Since v5.266.0 the
   logger's id IS read, because parents asked who logged an entry, but
   only to look up a display name (`recordedBy`); the id, role, email
   and phone never reach the response (_withRecordedByAndWhere below). */
/* ══════════════════════════════════════════════════════════════
   GET /api/parent-portal/calendar?month=YYYY-MM
   The school calendar for a parent, month-scoped. Events are already
   school-wide/audience-tagged records; the month filter keeps a phone
   response small.
   ══════════════════════════════════════════════════════════════ */
router.get('/calendar', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId } = req.jwtUser;
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '')
      ? req.query.month
      : new Date().toISOString().slice(0, 7);
    const [year, mon] = month.split('-').map(Number);
    const start = `${month}-01`;
    const end = new Date(Date.UTC(year, mon, 0)).toISOString().slice(0, 10);

    const events = await tenantModel('events', tenantContext(req))
      .find({
        schoolId,
        $and: [
          {
            $or: [
              { startDate: { $gte: start, $lte: end } },
              { startDate: { $lte: end }, endDate: { $gte: start } },
            ],
          },
          // A staff-only calendar entry must not appear on a parent's phone.
          audienceClause('parents'),
        ],
      })
      .sort({ startDate: 1, title: 1 })
      .limit(200)
      .select('id title description startDate endDate allDay type category location color audience meetingLink meetingPasscode platform')
      .lean();
    return ok(res, events);
  } catch (err) {
    console.error('[parent-portal calendar]', err);
    return E.serverError(res, 'Could not load the calendar.');
  }
});

/* ══════════════════════════════════════════════════════════════
   GET /api/parent-portal/assignments/:childId
   The child's current native assignments with their own submission
   status. The answer key is stripped — a parent must not see a quiz key.
   ══════════════════════════════════════════════════════════════ */
router.get('/assignments/:childId', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId } = req.jwtUser;
    const childId = req.params.childId;
    if (_unlinked(req, res, childId)) return;

    const child = await tenantModel('students', tenantContext(req))
      .findOne({ schoolId, id: childId }).select('id name classId').lean();
    if (!child) return E.notFound(res, 'Child not found.');

    const assignments = await tenantModel('assignments', tenantContext(req))
      .find({ schoolId, classId: child.classId, status: 'PUBLISHED', type: { $ne: 'MATERIAL' } })
      .sort({ dueDate: 1, createdAt: -1 }).limit(50).lean();
    if (assignments.length === 0) return ok(res, []);

    const ids = assignments.map(a => a.id);
    const submissions = await tenantModel('assignment_submissions', tenantContext(req))
      .find({ schoolId, studentId: childId, assignmentId: { $in: ids } })
      .select('assignmentId status assignedGrade rawScore feedback submittedAt markWriteStatus')
      .lean();
    const submissionByAssignment = new Map(submissions.map(s => [s.assignmentId, s]));

    const classIds = [...new Set(assignments.map(a => a.classId))];
    const subjectIds = [...new Set(assignments.map(a => a.subjectId))];
    const [classDocs, subjectDocs] = await Promise.all([
      tenantModel('classes', tenantContext(req)).find({ schoolId, id: { $in: classIds } }).select('id name').lean(),
      tenantModel('subjects', tenantContext(req)).find({ schoolId, id: { $in: subjectIds } }).select('id name').lean(),
    ]);
    const classNames = Object.fromEntries(classDocs.map(c => [c.id, c.name]));
    const subjectNames = Object.fromEntries(subjectDocs.map(s => [s.id, s.name]));

    return ok(res, assignments.map(a => ({
      ...forStudent(a),
      className: classNames[a.classId] || null,
      subjectName: subjectNames[a.subjectId] || null,
      submission: submissionByAssignment.get(a.id) || null,
    })));
  } catch (err) {
    console.error('[parent-portal assignments]', err);
    return E.serverError(res, 'Could not load assignments.');
  }
});

router.get('/behaviour/:childId', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId } = req.jwtUser;
    const childId = req.params.childId;
    if (_unlinked(req, res, childId)) return;

    const docs = await tenantModel('behaviour_incidents', tenantContext(req))
      .find({ schoolId, studentId: childId, ...NOT_DELETED_INCIDENT })
      .sort({ date: -1, createdAt: -1 })
      .limit(200)
      .select('id date type category title description severity points location action detention detentionDate reportedBy createdBy classId studentId subjectName')
      .lean();

    return ok(res, await _withRecordedByAndWhere(req, docs));
  } catch (err) {
    console.error('[parent-portal GET /behaviour/:childId]', err);
    return E.serverError(res);
  }
});

/* Reported by a parent (2026-11-12): an entry named no teacher and no
   subject, so they couldn't tell who to ask or "which homework". Adds the
   logger's DISPLAY NAME (never email/phone/userId — see
   behaviour-replies.js displayName), the subject and class, and this
   parent's own reply counts. reportedBy/createdBy/classId are read only to
   look those up and are stripped before the response. */
async function _withRecordedByAndWhere(req, docs) {
  if (!docs.length) return docs;
  const ctx = tenantContext(req);
  const { schoolId, userId } = req.jwtUser;
  const [names, where, counts] = await Promise.all([
    behaviourReplies.recorderNames(ctx, schoolId, docs),
    behaviourReplies.whereRecorded(ctx, schoolId, docs),
    behaviourReplies.replyCounts(ctx, schoolId, docs.map(d => d.id), { viewerId: userId, parentUserId: userId }),
  ]);
  return docs.map(({ reportedBy, createdBy, classId, studentId, ...d }) => ({
    ...d,
    recordedBy: names[reportedBy || createdBy] || null,
    subjectName: where[d.id]?.subjectName || null,
    subjectInferred: where[d.id]?.subjectInferred || false,
    className: where[d.id]?.className || null,
    replyCount: counts[d.id]?.count || 0,
    unreadReplies: counts[d.id]?.unread || 0,
  }));
}

/* One of this parent's own child's incidents, or a 403/404 already sent. */
async function _ownIncident(req, res) {
  const { schoolId } = req.jwtUser;
  const { childId, incidentId } = req.params;
  if (_unlinked(req, res, childId)) return null;
  const incident = await tenantModel('behaviour_incidents', tenantContext(req))
    .findOne({ schoolId, id: incidentId, studentId: childId, ...NOT_DELETED_INCIDENT })
    .select('id studentId studentName title date points reportedBy createdBy classId').lean();
  if (!incident) { E.notFound(res, 'Behaviour entry not found.'); return null; }
  return incident;
}

/* ══════════════════════════════════════════════════════════════
   GET /api/parent-portal/behaviour/:childId/:incidentId/replies
   This parent's own conversation about one entry, plus who a reply
   reaches (display names only). Marks staff answers in it as read.
   ══════════════════════════════════════════════════════════════ */
router.get('/behaviour/:childId/:incidentId/replies', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const incident = await _ownIncident(req, res);
    if (!incident) return;
    const { schoolId, userId } = req.jwtUser;
    const ctx = tenantContext(req);
    const key = behaviourReplies.threadKey(incident.id, userId);
    const [msgs, staff] = await Promise.all([
      behaviourReplies.threadMessages(ctx, schoolId, key),
      behaviourReplies.incidentStaff(ctx, schoolId, incident),
    ]);
    await behaviourReplies.markThreadRead(ctx, schoolId, key, userId);
    return ok(res, {
      messages: msgs.map(m => behaviourReplies.publicMessage(m, userId)),
      recipients: staff.map(s => ({ name: s.name, reason: s.reason })),
    });
  } catch (err) {
    console.error('[parent-portal GET behaviour replies]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   POST /api/parent-portal/behaviour/:childId/:incidentId/replies
   Body: { body }. Goes to the staff member who logged the entry and the
   child's form teacher(s) — resolved here, never taken from the client.
   ══════════════════════════════════════════════════════════════ */
router.post('/behaviour/:childId/:incidentId/replies', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { body, error } = behaviourReplies.cleanBody(req.body?.body);
    if (error) return E.badRequest(res, error);
    const incident = await _ownIncident(req, res);
    if (!incident) return;
    const { schoolId, userId, role } = req.jwtUser;
    const ctx = tenantContext(req);

    const staff = await behaviourReplies.incidentStaff(ctx, schoolId, incident);
    if (!staff.length) {
      return E.conflict(res, 'No teacher is linked to this entry any more. Please use Messages to contact the school.');
    }

    const me = await behaviourReplies.findUser(ctx, schoolId, userId, 'name');
    const senderName = (me?.name && !me.name.includes('@')) ? me.name : 'Parent';
    const msg = await createDirectMessage(req, {
      recipientUserIds: staff.map(s => s.userId),
      subject: `Parent reply on behaviour entry: ${incident.title}${incident.studentName ? ` (${incident.studentName})` : ''}`,
      body,
      senderName,
      senderRole: role,
      extra: {
        kind: 'text',
        context: behaviourReplies.contextFor(incident),
        behaviourIncidentId: incident.id,
        behaviourParentId: userId,
        behaviourThread: behaviourReplies.threadKey(incident.id, userId),
        studentId: incident.studentId,
      },
    });
    return created(res, {
      message: behaviourReplies.publicMessage(msg, userId),
      recipients: staff.map(s => ({ name: s.name, reason: s.reason })),
    });
  } catch (err) {
    console.error('[parent-portal POST behaviour reply]', err);
    return E.serverError(res);
  }
});

/* ── Screen 5c: clinic / nurse-visit history ──
   Sourced from medical_visits (see medical.js) — every visit is already
   nothing but this child's own clinic record (complaint, what the nurse
   observed and did, whether they were sent home/referred). Unlike
   Behaviour above, nothing here needs redacting — it's an allow-list
   anyway, for the same "a future field is invisible by default" reason. */
router.get('/medical/:childId', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId } = req.jwtUser;
    const childId = req.params.childId;
    if (_unlinked(req, res, childId)) return;

    const docs = await tenantModel('medical_visits', tenantContext(req))
      .find({ schoolId, studentId: childId, deletedAt: { $exists: false } })
      .sort({ date: -1, createdAt: -1 })
      .limit(100)
      .select('id date time complaint observation actionTaken medicationGiven returnedToClass sentHome referred referredTo notes')
      .lean();

    // The school may keep the nurse's Notes off this screen; clinic-only notes are never selected (v5.285.0).
    const { parentsSeeNotes } = medicalSettings(await _model('schools').findOne({ id: schoolId }).select('medicalSettings').lean());
    if (!parentsSeeNotes) docs.forEach(d => { delete d.notes; });
    return ok(res, docs);
  } catch (err) {
    console.error('[parent-portal GET /medical/:childId]', err);
    return E.serverError(res);
  }
});

/* ── Screen 5d: full weekly timetable ──
   The dashboard payload already carries today's slice (timetableToday) —
   this is the whole week, same query shape as timetable.js's own
   /student/:studentId (the admin Student Profile's Timetable tab), but
   gated on isTimetablePublished like every other parent-facing
   timetable read in this file. */
router.get('/timetable/:childId', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId } = req.jwtUser;
    const childId = req.params.childId;
    if (_unlinked(req, res, childId)) return;

    const student = await tenantModel('students', tenantContext(req))
      .findOne({ id: childId, schoolId }).select('id classId streamId').lean();
    if (!student?.classId) return ok(res, { slots: [] });

    // Unpublished timetables are not shown to parents — same gate the
    // dashboard's own timetableToday already applies.
    if (!(await isTimetablePublished(schoolId))) return ok(res, { slots: [] });

    const streamOr = studentStreamOr(student.streamId);

    const Timetable = await publishedReader(schoolId, tenantContext(req));
    const docs = await Timetable.find({ schoolId, classId: student.classId, isActive: true, $or: streamOr })
      .sort({ day: 1, startTime: 1 })
      .limit(200)
      .select('subject subjectId teacherName coTeacherNames day period type startTime endTime room')
      .lean();
    // Option lessons only if the child takes that option (v5.270.0).
    const mine = await withPrivateStudy(tenantContext(req), schoolId, student, await filterElectivesForStudent(tenantContext(req), schoolId, student, docs), docs);

    return ok(res, { slots: mine.map(s => ({ ...s, subjectName: s.subject })) });
  } catch (err) {
    console.error('[parent-portal GET /timetable/:childId]', err);
    return E.serverError(res);
  }
});

/* ── Screen 6: the term report ─────────────────────────────────── */

router.get('/report/:childId', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId } = req.jwtUser;
    const childId = req.params.childId;
    if (_unlinked(req, res, childId)) return;

    const Reports  = tenantModel('report_card_snapshots', tenantContext(req));
    const Subjects = tenantModel('subjects', tenantContext(req));
    const Students = tenantModel('students', tenantContext(req));
    const Streams  = tenantModel('streams', tenantContext(req));
    const Teachers = tenantModel('teachers', tenantContext(req));
    const Years    = tenantModel('academic_years', tenantContext(req));

    // These three used to run one after the other; none depends on another.
    const [cards, student, academicYears] = await Promise.all([
      Reports.find({ schoolId, studentId: childId, status: 'published', superseded: { $ne: true } })
        .sort({ publishedAt: -1 })
        .limit(6)
        .select('id academicYear termName termNumber totalScore averageScore gpa rankings publishedAt subjects classTeacherRemark principalRemark reportLabel cycle')
        .lean(),
      Students.findOne({ id: childId, schoolId }).select('firstName lastName className classId streamId').lean(),
      Years.find({ schoolId }).lean(),
    ]);

    const latest = cards[0] || null;

    // Marks come only from the published snapshot — family roles carry no
    // Markbook grant at all (see server/utils/repairPermissions.js), so the
    // snapshot IS the record, never provisional assessment_marks.
    const snapshotSubjects = latest?.subjects || {};
    const ids = Object.keys(snapshotSubjects);
    // Subject names and the student's stream are both known now and do not
    // depend on each other, so fetch them together.
    const [subjectDocs, streamDoc] = await Promise.all([
      ids.length ? Subjects.find({ id: { $in: ids }, schoolId }).select('id name code').lean() : [],
      student?.streamId
        ? Streams.findOne({ id: student.streamId, schoolId }).select('formTeacherId assistantFormTeacherId').lean().catch(() => null)
        : null,
    ]);
    const nameOf = Object.fromEntries(subjectDocs.map(s => [s.id, s.name]));

    const subjects = ids
      .map(subjectId => ({
        subjectId,
        subjectName: nameOf[subjectId] || subjectId,
        finalScore:  snapshotSubjects[subjectId]?.finalScore ?? null,
        grade:       snapshotSubjects[subjectId]?.grade ?? null,
        breakdown:    snapshotSubjects[subjectId]?.breakdown ?? null,
        classAverage: snapshotSubjects[subjectId]?.classAverage ?? null,
        deviation:    snapshotSubjects[subjectId]?.deviation ?? null,
      }))
      .sort((a, b) => a.subjectName.localeCompare(b.subjectName));

    // Per-subject historical trend + delta vs previous term.
    // Build a map: subjectId -> [{ termLabel, score }]
    const subjectHistory = new Map();
    const sortedCards = [...cards].sort((a, b) => {
      const ay = (s) => String(s.academicYear || '').replace('/', '');
      if (ay(a) !== ay(b)) return ay(a).localeCompare(ay(b));
      return (a.termNumber ?? 0) - (b.termNumber ?? 0);
    });
    for (const rc of sortedCards) {
      const rcSubjects = rc.subjects || {};
      const termLabel = `${rc.academicYear || ''} T${rc.termNumber ?? ''}`.trim();
      for (const [sid, sub] of Object.entries(rcSubjects)) {
        if (!subjectHistory.has(sid)) subjectHistory.set(sid, []);
        const score = typeof sub.finalScore === 'number' ? sub.finalScore : (typeof sub.score === 'number' ? sub.score : null);
        if (score != null) {
          subjectHistory.get(sid).push({ term: termLabel, score });
        }
      }
    }
    const subjectTrend = ids.map(subjectId => ({
      subjectId,
      subjectName: nameOf[subjectId] || subjectId,
      scores: subjectHistory.get(subjectId) || [],
    }));
    // Delta: current vs previous term (for subjects present in both)
    const previousCard = sortedCards.length >= 2 ? sortedCards[sortedCards.length - 2] : null;
    const subjectDeltas = ids.map(subjectId => {
      const current = latest?.subjects?.[subjectId]?.finalScore ?? null;
      const previous = previousCard?.subjects?.[subjectId]?.finalScore ?? null;
      const delta = (current != null && previous != null) ? Math.round((current - previous) * 10) / 10 : null;
      return {
        subjectId,
        subjectName: nameOf[subjectId] || subjectId,
        currentScore: current,
        previousScore: previous,
        delta,
        improving: delta != null ? delta > 0 : null,
      };
    }).sort((a, b) => (b.delta ?? 0) - (a.delta ?? 0));

    const trend = [...cards]
      .sort((a, b) => {
        const ay = (s) => String(s.academicYear || '').replace('/', '');
        if (ay(a) !== ay(b)) return ay(a).localeCompare(ay(b));
        return (a.termNumber ?? 0) - (b.termNumber ?? 0);
      })
      .map(rc => ({ label: `${rc.academicYear || ''} T${rc.termNumber ?? ''}`.trim(), average: rc.averageScore ?? null }))
      .filter(t => t.average != null);

    // Form/assistant teacher lives on the STUDENT'S STREAM, not the class
    // (classes.formTeacherId is a legacy, never-written field — fixed
    // while adding assistant/co-homeroom support, 2026-10-29).
    let classTeacher = null;
    let assistantClassTeacher = null;
    const homeroomTeacherIds = [streamDoc?.formTeacherId, streamDoc?.assistantFormTeacherId].filter(Boolean);
    if (homeroomTeacherIds.length) {
      const ts = await Teachers
        .find({ id: { $in: homeroomTeacherIds }, schoolId }).select('id firstName lastName title').lean().catch(() => []);
      const nameById = Object.fromEntries(ts.map(t => [t.id, `${t.title ? `${t.title} ` : ''}${t.firstName} ${t.lastName}`.trim()]));
      classTeacher          = nameById[streamDoc?.formTeacherId] ?? null;
      assistantClassTeacher = nameById[streamDoc?.assistantFormTeacherId] ?? null;
    }

    const { year: currentYearDoc, term: currentTermDoc, termNumber: currentTermNumber } = resolveCurrentPeriod(academicYears);

    return ok(res, {
      /* The published card history (newest first) — the mobile report page
         lets a parent pick a term and download that exact PDF. */
      reports: cards.map(c => ({
        id: c.id,
        academicYear: c.academicYear || null,
        termName: c.termName || null,
        termNumber: c.termNumber ?? null,
        averageScore: c.averageScore ?? null,
        publishedAt: c.publishedAt || null,
        reportLabel: c.reportLabel || null,
      })),
      child: { id: childId, name: `${student?.firstName || ''} ${student?.lastName || ''}`.trim(), className: student?.className || null },
      term: {
        academicYear: currentYearDoc?.name || '',
        termName: currentTermDoc?.name || (currentTermNumber ? `Term ${currentTermNumber}` : ''),
      },
      latest: latest ? {
        id: latest.id,
        academicYear: latest.academicYear,
        termName: latest.termName,
        termNumber: latest.termNumber,
        averageScore: latest.averageScore ?? null,
        totalScore: latest.totalScore ?? null,
        gpa: latest.gpa ?? null,
        rankings: latest.rankings ?? null,
        publishedAt: latest.publishedAt ?? null,
        classTeacherRemark: latest.classTeacherRemark || '',
        principalRemark: latest.principalRemark || '',
      } : null,
      subjects,
      subjectTrend,
      subjectDeltas,
      trend,
      classTeacher,
      assistantClassTeacher,
    });
  } catch (err) {
    console.error('[parent-portal GET /report]', err);
    return E.serverError(res);
  }
});

/* ── Screen 7: the notice board ────────────────────────────────── */

router.get('/notices', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId } = req.jwtUser;

    const Announcements = tenantModel('announcements', tenantContext(req));
    const Events        = tenantModel('events', tenantContext(req));

    const limit = Math.min(Number(req.query.limit) || 30, 100);

    const [announcements, events] = await Promise.all([
      Announcements.find({
        schoolId,
        $and: [
          { $or: [{ expiresAt: { $gte: new Date() } }, { expiresAt: { $exists: false } }, { expiresAt: null }] },
          // An announcement addressed to staff only must not appear in a
          // parent's board. In the query, so the `limit` below counts visible
          // posts — see utils/announcement-audience.js.
          audienceClause('parents'),
        ],
      }).sort({ priority: -1, createdAt: -1 }).limit(limit)
        .select('id title body createdAt priority expiresAt category type audience')
        .lean().catch(() => []),
      // startDate/endDate, and only events addressed to parents (v5.348.0).
      Events.find({
        schoolId,
        $and: [
          { $or: [{ startDate: { $gte: new Date().toISOString().slice(0, 10) } }, { endDate: { $gte: new Date().toISOString().slice(0, 10) } }] },
          audienceClause('parents'),
        ],
      })
        .sort({ startDate: 1 }).limit(10)
        .select('id title startDate endDate category')
        .lean()
        .then(rows => rows.map(e => ({ ...e, date: e.startDate }))).catch(() => []),
    ]);

    // "Money" notices are the board's amber card that jumps to Fees. Derived
    // from an explicit category when the school sets one, and otherwise from
    // the wording — never from a hard-coded id, so a new fee notice works the
    // day the office writes it.
    const MONEY_RE = /\b(fee|fees|invoice|balance|payment|payments|mpesa|m-pesa|arrears|outstanding)\b/i;

    return ok(res, {
      notices: announcements.map(a => {
        const category = String(a.category || a.type || '').toLowerCase();
        return {
          id: a.id,
          title: a.title,
          body: a.body,
          createdAt: a.createdAt,
          priority: a.priority || 'normal',
          pinned: a.priority === 'high' || a.priority === 'urgent',
          money: ['fee', 'fees', 'finance', 'money'].includes(category) || MONEY_RE.test(`${a.title} ${a.body}`),
        };
      }),
      events,
    });
  } catch (err) {
    console.error('[parent-portal GET /notices]', err);
    return E.serverError(res);
  }
});

/* ── Screen 8: fees — invoices and receipts as first-class rows ── */

router.get('/fees/:childId', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId } = req.jwtUser;
    const childId = req.params.childId;
    if (_unlinked(req, res, childId)) return;

    const FeeInvoices = tenantModel('invoices', tenantContext(req));
    const FeePayments = tenantModel('payments', tenantContext(req));
    const Schools     = _model('schools');

    const [invoices, payments, school] = await Promise.all([
      FeeInvoices.find({ schoolId, studentId: childId, ...OWED })
        .sort({ dueDate: -1 })
        .select('id invoiceNumber total balance status dueDate currency termId termName issuedAt')
        .lean(),
      FeePayments.find({ schoolId, studentId: childId, ...STANDING })
        .sort({ paidAt: -1 }).limit(50)
        .select('id receiptNumber amount reversedAmount paidAt mpesaCode method reference invoiceId status')
        .lean(),
      Schools.findOne({ id: schoolId }).select('name logoUrl mpesa').lean(),
    ]);

    const currency = invoices[0]?.currency || 'KES';
    const totalBilled = invoices.reduce((sum, inv) => sum + (inv.total || 0), 0);
    const balance     = invoices.reduce((sum, inv) => sum + (inv.balance || 0), 0);
    const clearancePct = totalBilled > 0 ? Math.round(((totalBilled - balance) / totalBilled) * 100) : 100;

    const todayISO = new Date().toISOString().slice(0, 10);
    const outstanding = invoices.filter(inv => (inv.balance || 0) > 0);

    return ok(res, {
      ..._money(currency),
      mpesaEnabled: !!_getMpesaConfig(school),
      balance,
      totalBilled,
      clearancePct,
      // The next date a parent can actually act on: the earliest due date
      // still AHEAD. A past-due invoice is already shown as overdue — putting
      // its old date here as "due by" would be a lie the Pay screen repeats.
      nextDueDate: outstanding.map(i => i.dueDate).filter(d => d && d >= todayISO).sort()[0] ?? null,
      // "overdue" is derived, not trusted: an invoice's stored status is not
      // always re-written when its due date passes.
      invoices: invoices.map(inv => ({
        id: inv.id,
        invoiceNumber: inv.invoiceNumber || inv.id,
        total: inv.total ?? 0,
        balance: inv.balance ?? 0,
        dueDate: inv.dueDate || null,
        termName: inv.termName || null,
        status: (inv.balance || 0) <= 0
          ? 'paid'
          : (inv.dueDate && inv.dueDate < todayISO ? 'overdue' : 'outstanding'),
      })),
      receipts: payments.map(p => ({
        id: p.id,
        code: p.receiptNumber || p.mpesaCode || p.reference || '',
        amount: p.amount ?? 0,
        refundedAmount: p.reversedAmount ?? 0,
        paidAt: p.paidAt || null,
        method: p.method || (p.mpesaCode ? 'mpesa' : 'other'),
        invoiceId: p.invoiceId || null,
      })),
    });
  } catch (err) {
    console.error('[parent-portal GET /fees]', err);
    return E.serverError(res);
  }
});

/* ── Screen 10: one receipt, as a shareable artefact ───────────── */

router.get('/receipts/:paymentId', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId } = req.jwtUser;
    const linked = _linkedIds(req);

    const FeePayments = tenantModel('payments', tenantContext(req));
    const FeeInvoices = tenantModel('invoices', tenantContext(req));
    const Students    = tenantModel('students', tenantContext(req));
    const Schools     = _model('schools');

    const payment = await FeePayments.findOne({ id: req.params.paymentId, schoolId, ...STANDING }).lean();
    if (!payment) return E.notFound(res, 'Receipt not found.');
    // A receipt is a money document: it may only be opened by a guardian of
    // the child it belongs to. No id guessing, no cross-family leak.
    if (!linked.includes(payment.studentId)) {
      return E.forbidden(res, 'You do not have access to this receipt.');
    }

    const [student, invoice, school] = await Promise.all([
      Students.findOne({ id: payment.studentId, schoolId }).select('id firstName lastName className admissionNumber').lean(),
      payment.invoiceId
        ? FeeInvoices.findOne({ id: payment.invoiceId, schoolId }).select('id invoiceNumber balance total currency dueDate').lean()
        : null,
      Schools.findOne({ id: schoolId }).select('name logoUrl systemEmail').lean(),
    ]);

    return ok(res, {
      receipt: {
        id: payment.id,
        code: payment.receiptNumber || payment.mpesaCode || payment.reference || '',
        amount: payment.amount ?? 0,
        refundedAmount: payment.reversedAmount ?? 0,
        paidAt: payment.paidAt || payment.createdAt || null,
        method: payment.method || (payment.mpesaCode ? 'mpesa' : 'other'),
        reference: payment.reference || null,
        status: payment.status || 'completed',
      },
      invoice: invoice ? {
        id: invoice.id,
        invoiceNumber: invoice.invoiceNumber || invoice.id,
        // Current, not historical: the balance NOW. Labelled that way in the
        // UI so a receipt never claims to show a past statement total.
        balance: invoice.balance ?? 0,
        total: invoice.total ?? 0,
      } : null,
      child: student ? {
        id: student.id,
        name: `${student.firstName || ''} ${student.lastName || ''}`.trim(),
        className: student.className || null,
        admissionNumber: student.admissionNumber || null,
      } : null,
      school: { name: school?.name || '', logoUrl: school?.logoUrl || null },
      ..._money(invoice?.currency || 'KES'),
    });
  } catch (err) {
    console.error('[parent-portal GET /receipts/:id]', err);
    return E.serverError(res);
  }
});

/* ── Parent transport: the bus this child rides ─────────────────── */

/*
   Parents ask transport one question: where do I stand, and when. The answer is
   already filed — the assignment holds the stop and the direction, the route
   holds the vehicle, the driver and the times — so the join itself lives in
   utils/transport-ride.js, shared with the student portal's own read so the two
   faces cannot disagree about the same child. This route adds only what is
   parent-specific: the child guard.

   Two things it deliberately does not pretend (stated in full on the util):
   live tracking does not exist in this data, and a deleted route is reported as
   missing rather than as a run with empty times.

   The driver's number IS returned. Calling the driver is the reason a parent
   opens this screen at all; withholding it turns the screen into a timetable
   nobody reads. A school that wants it hidden wants a setting, not a rewrite.
*/
router.get('/transport/:childId', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const childId = req.params.childId;
    if (_unlinked(req, res, childId)) return;

    const { student, assignments } = await transportRidesFor(req, childId);
    return ok(res, { child: student, assignments });
  } catch (err) {
    console.error('[parent-portal GET /transport/:childId]', err);
    return E.serverError(res);
  }
});

/* ── Screens 11 & 12: inbox and one conversation ───────────────── */

/* The messages collection has no thread document — a "thread" is the pair
   (this parent, one staff user), which is exactly how the web inbox reads it
   too. Grouping in JS over one bounded query beats inventing a threadId that
   the rest of the product does not write.
   A message addressed to several staff (a Discipline Office compose, a saved
   group send) is still ONE document, so it pairs with whichever recipient this
   picks — hence every row/bubble also carries recipientSummary(): the pairing
   is a lookup key, not a claim that the conversation was private. */
function _counterpartOf(msg, userId) {
  if (msg.senderId === userId) {
    const other = (msg.recipients || []).find(r => r !== userId && r !== 'all');
    return other ? { userId: other, name: null, role: null, outboundOnly: true } : null;
  }
  return { userId: msg.senderId, name: msg.senderName || null, role: msg.senderRole || null, outboundOnly: false };
}

router.get('/inbox', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const Msg = tenantModel('messages', tenantContext(req));

    // Everything addressed to me (role group or personal) plus everything I
    // sent — the two halves of a conversation, in one bounded read.
    const docs = await Msg.find({
      $or: [
        _inboxQuery({ schoolId, userId, role }),
        { schoolId, senderId: userId },
      ],
    }).sort({ createdAt: -1 }).limit(300)
      .select('id senderId senderName senderRole recipients subject body isRead createdAt groupId groupName')
      .lean();

    const byCounterpart = new Map();
    for (const msg of docs) {
      const counterpart = _counterpartOf(msg, userId);
      if (!counterpart?.userId) continue;
      const key = counterpart.userId;
      const existing = byCounterpart.get(key);
      const at = msg.createdAt || '';
      const unread = msg.senderId !== userId && !msg.isRead?.[userId] ? 1 : 0;

      if (!existing) {
        byCounterpart.set(key, {
          counterpartUserId: key,
          name: counterpart.name,
          role: counterpart.role,
          subject: msg.subject || '',
          preview: String(msg.body || '').slice(0, 120),
          lastAt: at,
          unread,
          // Which of these rows was really several people. The thread key is
          // still one counterpart — see the header above — so without this the
          // app would render a group send as a private chat with one of them.
          ...recipientSummary(msg),
        });
      } else {
        existing.unread += unread;
        if (at > existing.lastAt) {           // docs are newest-first
          existing.subject = msg.subject || existing.subject;
          existing.preview = String(msg.body || '').slice(0, 120);
          existing.lastAt = at;
          Object.assign(existing, recipientSummary(msg));
        }
        if (!existing.name && counterpart.name) {
          existing.name = counterpart.name;
          existing.role = counterpart.role;
        }
      }
    }

    // Names for conversations where the parent sent first (the counterpart is
    // a recipient id we have to resolve).
    const missing = [...byCounterpart.values()].filter(t => !t.name).map(t => t.counterpartUserId);
    if (missing.length) {
      const staff = await tenantModel('users', tenantContext(req))
        .find({ schoolId, id: { $in: missing } }).select('id name role').lean().catch(() => []);
      const byId = Object.fromEntries(staff.map(u => [u.id, u]));
      for (const t of byCounterpart.values()) {
        if (!t.name && byId[t.counterpartUserId]) {
          t.name = byId[t.counterpartUserId].name || null;
          t.role = byId[t.counterpartUserId].role || null;
        }
      }
    }

    return ok(res, {
      threads: [...byCounterpart.values()]
        .map(t => ({ ...t, name: t.name || 'School office' }))
        .sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1)),
    });
  } catch (err) {
    console.error('[parent-portal GET /inbox]', err);
    return E.serverError(res);
  }
});

router.get('/threads/:counterpartUserId', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const counterpartUserId = req.params.counterpartUserId;
    const Msg = tenantModel('messages', tenantContext(req));

    const docs = await Msg.find({
      $or: [
        { schoolId, senderId: userId, recipients: counterpartUserId },
        { senderId: counterpartUserId, ..._inboxQuery({ schoolId, userId, role }) },
      ],
    }).sort({ createdAt: 1 }).limit(300)
      .select('id senderId senderName senderRole subject body isRead createdAt recipients groupId groupName kind dueAt context attachment poll')
      .lean();

    // Opening a conversation IS reading it — the same single write the web
    // inbox does on open, not a per-message round trip.
    const unreadIds = docs.filter(m => m.senderId !== userId && !m.isRead?.[userId]).map(m => m.id);
    if (unreadIds.length) {
      await Msg.updateMany({ schoolId, id: { $in: unreadIds } }, { $set: { [`isRead.${userId}`]: true } }).catch(() => {});
    }

    const counterpart = await tenantModel('users', tenantContext(req))
      .findOne({ schoolId, id: counterpartUserId }).select('id name role').lean().catch(() => null);

    return ok(res, {
      counterpartUserId,
      counterpart: {
        id: counterpartUserId,
        name: counterpart?.name || 'School office',
        role: counterpart?.role || null,
      },
      messages: docs.map(m => ({
        id: m.id,
        mine: m.senderId === userId,
        from: m.senderId === userId ? 'You' : (m.senderName || counterpart?.name || 'School office'),
        subject: m.subject || '',
        body: m.body,
        at: m.createdAt,
        /* Which bubble here was really a group send. `read` below answers the
           narrow question — did THIS counterpart open it — which is not the
           same claim as "the group read it", so the app has to know the
           difference rather than showing one person's tick as everyone's. */
        ...recipientSummary(m),
        // kind/due/context/attachment plus the poll as THIS parent sees it.
        ...messageExtras(m, userId),
        // Two different questions, and conflating them is how an app ends up
        // telling a parent their message was read when nobody opened it:
        //   - my own message → has the OTHER person read it?
        //   - their message  → have I read it? (which I just did, above)
        read: m.senderId === userId
          ? Boolean(m.isRead?.[counterpartUserId])
          : Boolean(m.isRead?.[userId]),
      })),
    });
  } catch (err) {
    console.error('[parent-portal GET /threads/:id]', err);
    return E.serverError(res);
  }
});

router.post('/threads/:counterpartUserId/messages', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId, userId } = req.jwtUser;
    const counterpartUserId = req.params.counterpartUserId;
    const body    = String(req.body?.body || '').trim();
    const subject = String(req.body?.subject || '').trim().slice(0, 200) || 'Message from parent'; // cap (audit finding 6)

    if (!body) return E.badRequest(res, 'Write a message first.');
    if (body.length > 4000) return E.badRequest(res, 'That message is too long.');

    // The counterpart must be a real person in THIS school — otherwise a
    // crafted id could drop a message into another tenant's inbox.
    const counterpart = await tenantModel('users', tenantContext(req))
      .findOne({ schoolId, id: counterpartUserId }).select('id name role isActive').lean();
    if (!counterpart || counterpart.isActive === false) {
      return E.badRequest(res, 'That recipient is no longer available — please pick another and try again.');
    }

    const sender = await tenantModel('users', tenantContext(req))
      .findOne({ id: userId, schoolId }).select('name email').lean();

    const msg = await createDirectMessage(req, {
      recipientUserIds: [counterpartUserId],
      subject,
      body,
      senderName: sender?.name || sender?.email || 'Parent',
      senderRole: 'parent',
    });

    return created(res, { id: msg.id, at: msg.createdAt });
  } catch (err) {
    console.error('[parent-portal POST /threads/:id/messages]', err);
    return E.serverError(res);
  }
});

/* ── Screen 13: the parent's own profile ───────────────────────── */

router.get('/profile', authMiddleware, PLAN, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId, userId, studentIds = [], guardianOf = [] } = req.jwtUser;

    const Users    = tenantModel('users', tenantContext(req));
    const Students = tenantModel('students', tenantContext(req));
    const Schools  = _model('schools');

    const [me, school, children] = await Promise.all([
      Users.findOne({ id: userId, schoolId }).select('id name email phone createdAt lastLogin').lean(),
      Schools.findOne({ id: schoolId }).select('name logoUrl slug currency systemEmail').lean(),
      Students.find({ id: { $in: _linkedIds(req) }, schoolId })
        .select('id firstName lastName classId className admissionNumber photo status').lean(),
    ]);

    const profileClassIds = [...new Set(children.map(c => c.classId).filter(Boolean))];
    const profileClasses = profileClassIds.length
      ? await tenantModel('classes', tenantContext(req))
          .find({ schoolId, id: { $in: profileClassIds } })
          .select('id name')
          .lean()
          .catch(() => [])
      : [];
    const profileClassNames = new Map(profileClasses.map(c => [c.id, c.name]));

    // Primary vs co-guardian is the board's distinction and it changes what a
    // parent may do (a co-guardian does not manage the child's account). The
    // JWT carries both lists; only users in BOTH resolve as primary.
    const childrenOut = children.map(c => ({
      id: c.id,
      name: `${c.firstName || ''} ${c.lastName || ''}`.trim(),
      className: c.className || profileClassNames.get(c.classId) || null,
      admissionNumber: c.admissionNumber || null,
      photoUrl: c.photo || null,
      relationship: studentIds.includes(c.id) ? 'primary' : 'co-guardian',
      isPrimary: studentIds.includes(c.id),
    }));

    const academicYears = await tenantModel('academic_years', tenantContext(req)).find({ schoolId }).lean();
    const { year: currentYearDoc, term: currentTermDoc, termNumber: currentTermNumber } = resolveCurrentPeriod(academicYears);

    return ok(res, {
      user: { id: userId, name: me?.name || '', email: me?.email || null, phone: me?.phone || null },
      school: {
        name: school?.name || '',
        slug: school?.slug || null,
        logoUrl: school?.logoUrl || null,
        supportEmail: school?.systemEmail || null,
      },
      term: {
        academicYear: currentYearDoc?.name || '',
        termName: currentTermDoc?.name || (currentTermNumber ? `Term ${currentTermNumber}` : ''),
      },
      children: childrenOut,
      // Link counts are what the "add a child" row needs to explain itself:
      // the office is the only thing that can grant access, and the app must
      // not pretend otherwise.
      canAddChild: true,
    });
  } catch (err) {
    console.error('[parent-portal GET /profile]', err);
    return E.serverError(res);
  }
});

/* ── Screen 3: linking a child with the office's code ──────────────
   The board's flow 03, and the one place in the parent app where access is
   GRANTED rather than read. Three deliberate properties:

   1. THE APP CANNOT GRANT ITSELF ANYTHING. The code is generated by the
      office, for one student, and is single-use. There is no
      "admission number + surname" self-service path, because anyone who knows
      a child's name could otherwise attach themselves to that child's records.
   2. THE PARENT SEES THE RECORD BEFORE CONFIRMING (preview), never a silent
      binding — the board is explicit about this, and it is also the cheapest
      guard against a mistyped or already-used code.
   3. CONFIRM RE-ISSUES THE SESSION. Child lists are baked into the JWT at
      sign-in, so without a fresh token the parent would be linked on the
      server and still refused by every child endpoint until they signed out
      and back in. The swap happens inside this one response instead.
   ────────────────────────────────────────────────────────────────── */

/* The code format itself lives in utils/link-codes.js, shared with the office
   console that issues the codes — one alphabet, one hash, one TTL. */
const linkCodeLimiter = require('express-rate-limit')({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: clientIp, // shared utils/client-ip.js (audit finding 7)
  message: { success: false, error: { code: 'RATE_LIMIT', message: 'Too many attempts. Please ask the office for a new code.' } },
});

/** Loads an unexpired, unused code for this school. Shared by preview and confirm. */
async function _findLinkCode(req, res, rawCode) {
  const code = _normaliseLinkCode(rawCode);
  if (code.length !== 6) {
    E.badRequest(res, 'Enter the 6-character code the office gave you.');
    return null;
  }

  const Codes = tenantModel('child_link_codes', tenantContext(req));
  const doc = await Codes.findOne({
    schoolId: req.jwtUser.schoolId,
    codeHash: _hashLinkCode(code),
    status: 'issued',
  }).lean();

  if (!doc) {
    // One answer for wrong, already-used and never-existed: a parent who has
    // the wrong code does not need to know which kind of wrong it is.
    res.status(404).json({
      success: false,
      error: { code: 'INVALID_CODE', message: 'That code isn’t right, or it has already been used. Ask the office for a new one.' },
    });
    return null;
  }
  if (doc.expiresAt && new Date(doc.expiresAt) < new Date()) {
    await Codes.updateOne({ id: doc.id }, { $set: { status: 'expired', updatedAt: new Date().toISOString() } }).catch(() => {});
    res.status(404).json({
      success: false,
      error: { code: 'INVALID_CODE', message: 'That code has expired. Ask the office for a new one.' },
    });
    return null;
  }
  return doc;
}

/* POST /api/parent-portal/link/preview — show the child, grant nothing. */
router.post('/link/preview', authMiddleware, PLAN, linkCodeLimiter, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId } = req.jwtUser;
    const doc = await _findLinkCode(req, res, req.body?.code);
    if (!doc) return;

    const student = await tenantModel('students', tenantContext(req))
      .findOne({ id: doc.studentId, schoolId })
      .select('id firstName lastName className admissionNumber photo status')
      .lean();
    if (!student) {
      return E.notFound(res, 'That student is no longer on the school’s records. Please ask the office.');
    }

    return ok(res, {
      code: _normaliseLinkCode(req.body?.code),   // echoed for the confirm step
      // Already linked is information, not an error: the screen says so
      // instead of offering to link the same child twice.
      alreadyLinked: _linkedIds(req).includes(doc.studentId),
      relationship: doc.relationship || 'primary',
      child: {
        id: student.id,
        name: `${student.firstName || ''} ${student.lastName || ''}`.trim(),
        className: student.className || null,
        admissionNumber: student.admissionNumber || null,
        photoUrl: student.photo || null,
      },
    });
  } catch (err) {
    console.error('[parent-portal POST /link/preview]', err);
    return E.serverError(res);
  }
});

/* POST /api/parent-portal/link/confirm — grant, then re-issue the session. */
router.post('/link/confirm', authMiddleware, PLAN, linkCodeLimiter, async (req, res) => {
  if (!_requireParent(req, res)) return;
  try {
    const { schoolId, userId } = req.jwtUser;
    const doc = await _findLinkCode(req, res, req.body?.code);
    if (!doc) return;

    const student = await tenantModel('students', tenantContext(req))
      .findOne({ id: doc.studentId, schoolId }).select('id firstName lastName className').lean();
    if (!student) return E.notFound(res, 'That student is no longer on the school’s records.');

    const Users = tenantModel('users', tenantContext(req));
    const me = await Users.findOne({ id: userId, schoolId }).lean();
    if (!me) return E.notFound(res, 'Account not found.');

    // Primary guardians live in studentIds, co-guardians in guardianOf — the
    // two fields every child-access check in the product reads.
    const field = (doc.relationship === 'co-guardian') ? 'guardianOf' : 'studentIds';
    const now = new Date().toISOString();
    const Codes = tenantModel('child_link_codes', tenantContext(req));

    // Claim the code FIRST: whoever wins the claim is the one who gets the
    // child. Granting before claiming would let two taps of the same code add
    // two guardians.
    const claimed = await Codes.updateOne(
      { id: doc.id, status: 'issued' },
      { $set: { status: 'used', usedByUserId: userId, usedAt: now, updatedAt: now } },
    );
    if ((claimed?.modifiedCount ?? 0) === 0) {
      return res.status(409).json({
        success: false,
        error: { code: 'INVALID_CODE', message: 'That code has already been used. Ask the office for a new one.' },
      });
    }

    await Users.updateOne({ id: userId, schoolId }, { $addToSet: { [field]: student.id }, $set: { updatedAt: now } });

    AuditService.log({
      action: 'parent.link_child',
      actor: { userId, role: req.jwtUser.role, email: me.email },
      schoolId,
      req,
      details: { studentId: student.id, relationship: doc.relationship || 'primary', codeId: doc.id },
    });

    // A fresh session so the child is usable immediately (see the header).
    const authRoutes = require('./auth');   // lazy: keeps this router loadable without the auth stack
    const schoolDoc = req.school ?? await _model('schools').findOne({ id: schoolId }).lean();
    const updated = { ...me, [field]: [...new Set([...(me[field] || []), student.id])] };
    const session = await authRoutes._issueMobileSession(req, updated, schoolDoc, { action: 'auth.mobile.link' });

    return ok(res, {
      childId: student.id,
      child: {
        id: student.id,
        name: `${student.firstName || ''} ${student.lastName || ''}`.trim(),
        className: student.className || null,
      },
      ...session,
    });
  } catch (err) {
    console.error('[parent-portal POST /link/confirm]', err);
    return E.serverError(res);
  }
});

module.exports = router;
