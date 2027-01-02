/* ============================================================
   Msingi — Student Portal Routes
   All endpoints require JWT with role === 'student'.
   Data is always scoped to the student's own record (studentId from JWT).

   GET /api/student-portal/dashboard  — full dashboard payload
   GET /api/student-portal/me         — own profile + class
   ============================================================ */
'use strict';

const express            = require('express');
const { authMiddleware } = require('../middleware/auth');
const { planGate }       = require('../middleware/plan');

/* Portal access is the tier boundary: student portals need 'student', parent
   portals need 'family'. Before this, the tiers existed only as prices — a
   Base school's parents and students could still log in. */
const PLAN = planGate('student_portal');
const { _model }         = require('../utils/model');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { snapshotNames } = require('../utils/assessment-names');
const { OWED } = require('../utils/payment-rules');
const { sortReportsByPeriod } = require('../utils/report-order');
const { coverageStreamOr } = require('../utils/topic-coverage');
const { studentStreamOr, filterElectivesForStudent } = require('../utils/lesson-audience');
const { withPrivateStudy } = require('../utils/student-free-lessons');
const { attendanceRate } = require('../services/student-insights');
const { getPublishState, isTimetablePublished, publishedReader } = require('../utils/timetable-publish');
const { resolveCurrentPeriod } = require('./academic-config');
const { audienceClause }        = require('../utils/announcement-audience');
const { transportRidesFor }     = require('../utils/transport-ride');
const { _getMpesaConfig } = require('./mpesa');
const { createDirectMessage, _inboxQuery } = require('./messages');
const { resolveMessageCategories, resolveOneCategory } = require('../utils/parent-message-recipients');
const { recipientSummary } = require('../utils/message-audience');
const { messageExtras } = require('../utils/message-extras');
const { ok, E, created } = require('../utils/response');
// Weekly Snapshot's read logic is shared with weekly-snapshots.js's own
// staff-facing routes — see that file's _findAuthorizedStudent header
// comment for why this isn't reimplemented here.
const { _helpers: weeklySnapshotHelpers } = require('./weekly-snapshots');

const router = express.Router();

function _requireStudent(req, res) {
  const role = req.jwtUser?.role;
  if (role !== 'student') {
    E.forbidden(res, 'This endpoint is for student accounts only.');
    return false;
  }
  if (!req.jwtUser?.studentId) {
    E.forbidden(res, 'Student account is not linked to a student record.');
    return false;
  }
  return true;
}

/* ══════════════════════════════════════════════════════════════
   GET /api/student-portal/dashboard
   Returns everything the student dashboard needs in one request.
   ══════════════════════════════════════════════════════════════ */
router.get('/dashboard', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    const { schoolId, studentId } = req.jwtUser;

    const Students      = tenantModel('students', tenantContext(req));
    const Attendance    = tenantModel('attendance', tenantContext(req));
    const FeeInvoices   = tenantModel('invoices', tenantContext(req));
    const Reports       = tenantModel('report_card_snapshots', tenantContext(req));
    const Coverage      = tenantModel('lesson_coverage', tenantContext(req));
    const Topics        = tenantModel('syllabus_topics', tenantContext(req));
    // 'timetable' — NOT 'timetable_slots'. The two are genuinely different,
    // both-populated MongoDB collections: 'timetable' is what the admin
    // Scheduling Engine (server/routes/timetable.js) actually reads and
    // writes; 'timetable_slots' is an orphaned legacy collection nothing
    // writes to anymore. Reading the wrong one meant an admin's timetable
    // edits never reached this dashboard widget. Confirmed live against
    // the real database: 202 real documents in 'timetable' vs 55 stale
    // ones in 'timetable_slots'.
    const Subjects      = tenantModel('subjects', tenantContext(req));
    const AcademicYears = tenantModel('academic_years', tenantContext(req));
    const ClassSubjects = tenantModel('class_subjects', tenantContext(req));
    const Schools       = _model('schools');
    /* 'behaviour_incidents', NOT 'behaviour': behaviour.js:515 stores every
       logged incident in the first; the 'behaviour' collection this line used
       to read is written by nothing (real database: 100 incidents vs 0
       'behaviour' docs, for every school), so the widget below was permanently
       empty however much a school logged. parent-portal.js and
       teacher-portal.js made the same mistake. weekly-snapshot-aggregate.js:147
       is the reader that always had it right. */
    const Behaviour     = tenantModel('behaviour_incidents', tenantContext(req));
    const Exams         = tenantModel('exams', tenantContext(req));
    const Announcements = tenantModel('announcements', tenantContext(req));
    const Events        = tenantModel('events', tenantContext(req));
    const Streams       = tenantModel('streams', tenantContext(req));
    const Teachers      = tenantModel('teachers', tenantContext(req));
    const LibraryLoans  = tenantModel('library_loans', tenantContext(req));

    const todayISO = new Date().toISOString().slice(0, 10);

    // ── First wave: independent reads ──────────────────────────
    // These used to be seven serial awaits (student -> class name -> school
    // -> academic years -> attendance -> invoices -> report cards). None of
    // the reads below depends on another, so fan them out together. Reads
    // that DO depend on the student or resolved term stay in later waves.
    const [
      student,
      school,
      academicYears,
      publishState,
      timetablePublished,
      rawReportCards,
      invoices,
    ] = await Promise.all([
      Students.findOne({ id: studentId, schoolId })
        .select('id firstName lastName admissionNumber classId className streamId photo status dateOfBirth gender')
        .lean(),
      Schools.findOne({ id: schoolId })
        .select('termsPerYear name emergencyOnlineMode portalConfig mpesa')
        .lean(),
      // Live-resolved, not the schools.academicYear cached field — see
      // parent-portal.js's identical fix for the full reasoning.
      AcademicYears.find({ schoolId }).lean(),
      // Both publish reads are now projected to `timetableStatus` instead of
      // pulling the whole school document (including the multi-MB logo blob).
      getPublishState(schoolId),
      isTimetablePublished(schoolId),
      Reports.find({
        schoolId, studentId, status: 'published', superseded: { $ne: true },
      }).sort({ publishedAt: -1 }).limit(60)
        .select('id academicYear termName termNumber totalScore averageScore gpa rankings status publishedAt version termId academicYearId subjects reportLabel cycle')
        .lean(),
      FeeInvoices.find({ schoolId, studentId, ...OWED }).select('total balance status').lean(),
    ]);
    const Timetable = await publishedReader(schoolId, tenantContext(req), publishState);
    if (!student) return E.notFound(res, 'Student record not found.');

    /* `className` is denormalized on the student document, and older imports
       (and enrollment paths that only set classId) wrote none. The admin list
       resolves it from the class; the portal did not, so every student screen
       fell back to "My class" — the class name appeared NOWHERE in the student
       app even though admin/teacher/parent all named it. Same fix parent-portal
       applies to /children. */
    let studentClassName = student.className || null;
    if (!studentClassName && student.classId) {
      const cls = await tenantModel('classes', tenantContext(req))
        .findOne({ schoolId, id: student.classId })
        .select('name')
        .lean()
        .catch(() => null);
      studentClassName = cls?.name ?? null;
    }

    const { year: currentYearDoc, term: currentTermDoc, termNumber: currentTermNumber } = resolveCurrentPeriod(academicYears);
    const academicYear = currentYearDoc?.name || '';
    const currentTerm  = currentTermDoc?.name || (currentTermNumber ? `Term ${currentTermNumber}` : '');
    const mpesaEnabled = !!_getMpesaConfig(school);

    // ── Attendance this term ─────────────────────────────────
    // Same bug, same fix, as parent-portal.js's identical query (see its
    // own comment for the full reasoning): `attendance` documents have no
    // `academicYear` field at all, so this always matched zero records.
    // Scoped by the resolved term's own date range instead.
    const attDateFilter = currentTermDoc
      ? { date: { $gte: currentTermDoc.startDate, $lte: currentTermDoc.endDate } }
      : {};
    const attRecords = await Attendance.find({
      schoolId, studentId, ...attDateFilter,
    }).select('status').lean();

    /* Same counting rule as the parent portal and the alert engine: holiday,
       excluded and partial are recorded but not counted. */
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

    // ── Fee balance & clearance ──────────────────────────────
    const feeBalance   = invoices.reduce((acc, inv) => acc + (inv.balance || 0), 0);
    const totalBilled  = invoices.reduce((acc, inv) => acc + (inv.total  || 0), 0);
    const feeClearancePct = totalBilled > 0
      ? Math.round(((totalBilled - feeBalance) / totalBilled) * 100)
      : 100;

    // ── Lessons / curriculum coverage ────────────────────────
    // A coverage record's mere EXISTENCE means "covered" — lesson_coverage
    // documents never carry a `covered` boolean field (see lessons.js's
    // POST /coverage). The `covered: true` condition previously here never
    // matched anything, so this widget showed 0% for every subject
    // regardless of real progress — found and fixed alongside the
    // streamId work below, since it made that work impossible to verify
    // on this dashboard otherwise.
    // streamOr: this student's OWN stream's coverage (if their class-
    // subject is taught separately per stream) UNION any legacy/whole-
    // class record (no streamId at all) — so a student in one stream
    // never sees a sibling stream's progress credited to them, while a
    // non-subdivided subject still counts normally.
    let lessonsCoverage = [];
    if (student.classId) {
      const streamOr = coverageStreamOr(student.streamId);
      // A subject with no coverage record is still part of the class's
      // syllabus; without this union it disappeared from the checklist and a
      // student could not tell "not started" from "not offered".
      // Both reads depend only on the student, so run them together.
      const [recordedSubjectIds, offered] = await Promise.all([
        Coverage.distinct('subjectId', { schoolId, classId: student.classId, academicYear, $or: streamOr }),
        ClassSubjects.find({ schoolId, classId: student.classId, isActive: { $ne: false } })
          .select('subjectId').lean().catch(() => []),
      ]);
      const subjectIds = [...new Set([...recordedSubjectIds, ...offered.map(s => s.subjectId).filter(Boolean)])];
      const subjectDocs = await Subjects.find({ id: { $in: subjectIds }, schoolId }).select('id name code').lean();
      const subjectMap  = Object.fromEntries(subjectDocs.map(s => [s.id, s]));

      // Class-scoped, same as lessons.js's _topicClassFilterPart (2026-09
      // fix): a pre-migration topic with no classId still counts for every
      // class, but a topic scoped to a DIFFERENT class must not inflate
      // this student's own class total.
      const topicClassOr = [{ classId: student.classId }, { classId: { $exists: false } }];
      // Topic-level completion, not coverage-row count: a topic with two
      // subtopics is one topic and only counts when both are covered. Keep
      // class-only and child-only sets separate for the family insight split.
      const [allTopics, coverageRecords] = await Promise.all([
        Topics.find({ schoolId, $or: topicClassOr })
          .select('id subjectId title order subtopics')
          .sort({ order: 1, createdAt: 1 })
          .lean()
          .catch(() => []),
        // Whole-class marks plus this student's individual ones (v5.277.0).
        Coverage.find({ schoolId, classId: student.classId, $or: streamOr, $and: [{ $or: [{ studentId: { $exists: false } }, { studentId: studentId }] }] })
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
          subjectName: subjectMap[subjectId]?.name || subjectId,
          subjectCode: subjectMap[subjectId]?.code || '',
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

    // ── Today's timetable ────────────────────────────────────
    // Lowercase — matches how timetable.js's own SlotSchema actually
    // stores `day` (confirmed against real data: a query for 'Monday'
    // matches 0 documents, 'monday' matches every one). A capitalized
    // array here silently broke "Today's Timetable" on this dashboard
    // for every student, every day, since this route shipped.
    const DAY_NAMES = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
    const today = DAY_NAMES[new Date().getDay()];

    // Same union as lessonsCoverage's streamOr above: this student's own
    // stream's lessons, plus any genuine whole-class slot (no streamId at
    // all — e.g. Assembly). Without this, a student in one stream saw
    // EVERY stream's lessons for their class merged together — not just a
    // display quirk, a real case of showing a student the wrong stream's
    // subject/teacher/room for today.
    const timetableStreamOr = studentStreamOr(student.streamId);

    // Unpublished timetables are not shown to students (see utils/timetable-publish.js).
    // timetablePublished was resolved in the first wave; the flag itself is
    // returned too: the home hero used to infer "not published" from "no
    // lessons today", so every weekend it announced NOT PUBLISHED YET while
    // the Timetable tab rendered the full week.
    let rawSlots = student.classId && timetablePublished
      ? (await Timetable.find({ schoolId, classId: student.classId, day: today, isActive: true, $or: timetableStreamOr })
          .sort({ startTime: 1 })
          .select('subjectId subject teacherName teacherId coTeacherNames startTime endTime room day period type')
          .lean()
          .then(async rows => withPrivateStudy(tenantContext(req), schoolId, student, await filterElectivesForStudent(tenantContext(req), schoolId, student, rows), rows))   // options they take only (v5.270.0); free periods as private study (v5.356.0)
        // 'timetable' stores the display name as `subject`, not
        // `subjectName` — alias it so this widget's existing contract
        // (StudentDashboard.jsx reads slot.subjectName) is unchanged.
        ).map(s => ({ ...s, subjectName: s.subject }))
      : [];

    // When Emergency Online Learning Mode is active, attach meeting link to each slot
    // so students see a "Join" button with the correct teacher's link.
    const emergencyMode = !!(school?.emergencyOnlineMode);
    let timetableToday = rawSlots;

    if (emergencyMode && rawSlots.length > 0) {
      // Collect unique teacherIds present in today's slots
      const teacherIds = [...new Set(rawSlots.map(s => s.teacherId).filter(Boolean))];
      if (teacherIds.length > 0) {
        const Teachers = tenantModel('teachers', tenantContext(req));
        const teacherDocs = await Teachers.find({
          schoolId,
          $or: [{ id: { $in: teacherIds } }, { userId: { $in: teacherIds } }],
        }).select('id userId zoomPMILink zoomPasscode meetLink').lean();
        // Build map keyed by BOTH id and userId so timetable slots resolve regardless of which was stored
        const teacherMap = {};
        for (const t of teacherDocs) {
          if (t.id)     teacherMap[t.id]     = t;
          if (t.userId) teacherMap[t.userId] = t;
        }

        timetableToday = rawSlots.map(slot => {
          if (!slot.teacherId) return slot;
          const teacher = teacherMap[slot.teacherId];
          if (!teacher) return slot;
          // Prefer Zoom PMI, fall back to Meet link
          const meetingLink     = teacher.zoomPMILink || teacher.meetLink || null;
          const meetingPasscode = teacher.zoomPMILink ? (teacher.zoomPasscode || null) : null;
          const platform        = teacher.zoomPMILink ? 'zoom' : teacher.meetLink ? 'meet' : null;
          if (!meetingLink) return slot;
          return { ...slot, meetingLink, meetingPasscode, platform };
        });
      }
    }

    // ── Published report cards ───────────────────────────────
    // Fetched in the first wave alongside the other independent reads.
    let reportCards = rawReportCards;

    // ── Real per-subject marks — the one place this dashboard can show an
    // actual mark, since family roles have no access to the live Markbook
    // at all (see server/utils/repairPermissions.js — student/parent carry
    // no grades/assessment grant). Sourced only from the most recently
    // published report card's own subjects snapshot, never provisional
    // assessment_marks data — a mark a teacher hasn't finished entering, or
    // one still awaiting moderation, is never shown here. Was previously
    // conflated with lessonsCoverage below (curriculum coverage percentage
    // mislabeled as "My Grades"/"My Average") — this is the real thing.
    // Latest by period, not by publish date (v5.278.0 — see utils/report-order.js).
    reportCards = sortReportsByPeriod(reportCards, academicYears).slice(0, 6);
    const latestSubjects  = reportCards[0]?.subjects || {};
    const markSubjectIds  = Object.keys(latestSubjects);
    const markSubjectDocs = markSubjectIds.length
      ? await Subjects.find({ id: { $in: markSubjectIds }, schoolId }).select('id name').lean()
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
        // data) — the dashboard renders the breakdown for each subject.
        breakdown:    latestSubjects[subjectId]?.breakdown ?? null,
        classAverage: latestSubjects[subjectId]?.classAverage ?? null,
        deviation:    latestSubjects[subjectId]?.deviation ?? null,
      }))
      .sort((a, b) => a.subjectName.localeCompare(b.subjectName));
    // The per-type breakdown stays internal to this computation — the
    // report-card list itself only ever needed the summary fields.
    const reportCardsOut = reportCards.map(({ subjects, ...rc }) => rc);

    // ── Extended data (parallel) ─────────────────────────────
    const [
      bRecords,
      upcomingExamsDocs,
      announcementsDocs,
      upcomingEventsDocs,
      streamDoc,
      nextDueInvoice,
      borrowedBooksDocs,
    ] = await Promise.all([
      Behaviour.find({ schoolId, studentId })
        .sort({ date: -1, createdAt: -1 }).limit(50)
        .select('points type category description date title').lean()
        .catch(() => []),
      student.classId
        ? Exams.find({
            schoolId,
            // Whole-school papers carry no classId; a class paper is this
            // student's own — the same union exams.js scopes for staff.
            $or: [
              { classId: student.classId },
              { classId: { $exists: false } },
              { classId: null },
            ],
            date: { $gte: todayISO },
            // A sitting that is over, or that the office deleted — delete is a
            // soft delete: status 'cancelled' with `deletedAt` stamped, the
            // same leak the staff Exams screen had — is not an exam to look
            // forward to. A mid-sitting exam (in_progress) still shows.
            $and: [
              { $or: [{ status: { $exists: false } }, { status: 'scheduled' }, { status: 'in_progress' }] },
              { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] },
            ],
          })
            .sort({ date: 1 }).limit(4)
            // F4: the detail fields a student acts on. invigilatorId, maxScore,
            // passMark and ownerId are deliberately NOT selected — a student
            // seeing the total before sitting a paper is a leak, and the
            // invigilator is staff data.
            .select('id title subjectName date startTime endTime duration room instructions topics type status')
            .lean()
            .catch(() => [])
        : [],
      // A student sees the notices addressed to students — and only those.
      // The cut is in the query, not a post-filter, because `.limit(3)` below
      // runs at the database: filtering afterwards would let three
      // parents-only posts occupy the whole board.
      Announcements.find({
        schoolId,
        $and: [
          { $or: [{ expiresAt: { $gte: new Date() } }, { expiresAt: { $exists: false } }, { expiresAt: null }] },
          audienceClause('students'),
        ],
      }).sort({ createdAt: -1 }).limit(3)
        .select('title body createdAt priority').lean()
        .catch(() => []),
      // Calendar entries store startDate/endDate, not `date`; the old query
      // silently returned nothing and the Home "Coming up" card stayed empty.
      // The `date` alias keeps the phone's row renderer unchanged.
      Events.find({
        schoolId,
        $and: [
          { $or: [{ startDate: { $gte: todayISO } }, { endDate: { $gte: todayISO } }] },
          audienceClause('students'),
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
      FeeInvoices.findOne({ schoolId, studentId, ...OWED, balance: { $gt: 0 }, dueDate: { $gte: todayISO } })
        .sort({ dueDate: 1 }).select('dueDate').lean().catch(() => null),
      LibraryLoans.find({ schoolId, borrowerId: studentId, status: { $in: ['active', 'overdue', 'lost'] } })
        .sort({ dueDate: 1 })
        .select('id bookId bookTitle status dueDate lostAt')
        .lean().catch(() => []),
    ]);
    // Behaviour summary
    const totalPoints  = bRecords.reduce((sum, r) => sum + (Number(r.points) || 0), 0);
    const latestReward = bRecords.find(r => (Number(r.points) || 0) > 0) || null;
    const latestComment = bRecords[0] || null;
    const badgeLevel   = totalPoints >= 500 ? 'gold' : totalPoints >= 200 ? 'silver' : totalPoints >= 50 ? 'bronze' : null;

    // Class teacher name(s) — main + assistant/co-homeroom teacher
    let classTeacher = null;
    let assistantClassTeacher = null;
    const homeroomTeacherIds = [streamDoc?.formTeacherId, streamDoc?.assistantFormTeacherId].filter(Boolean);
    if (homeroomTeacherIds.length) {
      const ts = await Teachers.find({ id: { $in: homeroomTeacherIds }, schoolId })
        .select('id firstName lastName title').lean().catch(() => []);
      const nameById = Object.fromEntries(ts.map(t => [t.id, `${t.title ? t.title + ' ' : ''}${t.firstName} ${t.lastName}`.trim()]));
      classTeacher          = nameById[streamDoc?.formTeacherId] ?? null;
      assistantClassTeacher = nameById[streamDoc?.assistantFormTeacherId] ?? null;
    }

    return ok(res, {
      student: {
        id:              studentId,
        name:            `${student.firstName} ${student.lastName}`,
        firstName:       student.firstName,
        admissionNumber: student.admissionNumber,
        classId:         student.classId,
        className:       studentClassName,
        photo:           student.photo || null,
        gender:          student.gender,
        dateOfBirth:     student.dateOfBirth || null,
        // Reported directly 2026-10-27 ("will my average and rank work?"):
        // the client's Class Rank stat card (StudentDashboard.jsx) has
        // always read student.classRank/classSize, but this route never
        // set either — the data exists (reportCards[0].rankings.class,
        // written by report-cards.js only when the school has ranking
        // enabled) but was never mapped here, so the card showed "—"
        // unconditionally, even once a report card with real rankings was
        // published. null when no published report card has rankings
        // (ranking disabled for the school, or nothing published yet) —
        // the client already renders "—" for a null classRank.
        classRank:       reportCards[0]?.rankings?.class?.rank   ?? null,
        classSize:       reportCards[0]?.rankings?.class?.outOf  ?? null,
      },
      school: {
        name: school?.name,
        academicYear,
        currentTerm,
        emergencyOnlineMode: emergencyMode,
        portalConfig: school?.portalConfig || null,
        mpesaEnabled,
      },
      attendance:       attSummary,
      // Security Baseline Register, CFG-09 — school.portalConfig.
      // studentCanSeeFees is a real Settings toggle ("When off, students
      // cannot see their fee balance") that was previously read by
      // nothing at all, server or client: this route always returned the
      // fee fields regardless of the setting, and the client never even
      // checked it. Defaults to visible (!== false) unless a school has
      // explicitly turned it off, matching the toggle's own stated
      // default. Gated at the response, not the query, since a school
      // could flip this at any time and every other consumer of these
      // already-computed values in this function is unaffected.
      ...(school?.portalConfig?.studentCanSeeFees !== false ? {
        feeBalance,
        feeClearancePct,
        nextFeeDueDate: nextDueInvoice?.dueDate ?? null,
      } : {
        feeBalance: null,
        feeClearancePct: null,
        nextFeeDueDate: null,
      }),
      lessonsCoverage,
      subjectMarks,
      assignmentLabel: (await snapshotNames(tenantContext(req), schoolId, reportCards[0]?.id)).HW?.label ?? null,
      timetableToday,
      timetablePublished,
      reportCards: reportCardsOut,
      classTeacher,
      assistantClassTeacher,
      behaviourSummary: { totalPoints, badgeLevel, latestReward, latestComment },
      upcomingExams:    upcomingExamsDocs.map(_examForStudent),
      announcements:    announcementsDocs,
      // The next few for the home cards; the calendar lists them all (v5.348.0).
      upcomingEvents:     upcomingEventsDocs.slice(0, 4),
      calendarEvents:     upcomingEventsDocs,
      /* An active loan whose due date has passed IS overdue — derived here so
         Home's badge agrees with the weekly snapshot's own library section,
         which already derives the same way. The stored status stays 'active'
         until the librarian returns it; this is a read view, not a write. */
      borrowedBooks: borrowedBooksDocs.map((doc) => (
        doc.status === 'active' && doc.dueDate
          ? { ...doc, status: (doc.dueDate < todayISO ? 'overdue' : 'active') }
          : doc
      )),
    });
  } catch (err) {
    console.error('[student-portal GET /dashboard]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   GET /api/student-portal/me  — own profile only
   ══════════════════════════════════════════════════════════════ */
router.get('/me', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    const { schoolId, studentId } = req.jwtUser;
    const Students = tenantModel('students', tenantContext(req));
    const student  = await Students.findOne({ id: studentId, schoolId }).lean();
    if (!student) return E.notFound(res, 'Student record not found.');
    const { __v, _id, ...safe } = student;
    return ok(res, safe);
  } catch (err) {
    console.error('[student-portal GET /me]', err);
    return E.serverError(res);
  }
});

/* ===============================================================
   Student messages - the inbox half of the compose route below.

   A student can already SEND (POST /messages), but until now there was
   no route that listed what came back. That made a two-way conversation
   impossible: the teacher's reply existed in the database and nowhere
   on the phone. These routes mirror parent-portal's inbox/thread pair,
   scoped to the student's own JWT identity and the same `_inboxQuery`
   the web inbox uses.
   =============================================================== */

function _counterpartOf(msg, userId) {
  if (msg.senderId === userId) {
    const other = (msg.recipients || []).find(r => r !== userId && r !== 'all');
    return other ? { userId: other, name: null, role: null, outboundOnly: true } : null;
  }
  return { userId: msg.senderId, name: msg.senderName || null, role: msg.senderRole || null, outboundOnly: false };
}

/* GET /api/student-portal/inbox - one row per conversation. */
router.get('/inbox', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const Msg = tenantModel('messages', tenantContext(req));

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
          ...recipientSummary(msg),
        });
      } else {
        existing.unread += unread;
        if (at > existing.lastAt) {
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
    console.error('[student-portal GET /inbox]', err);
    return E.serverError(res);
  }
});

/* GET /api/student-portal/threads/:counterpartUserId - the conversation. */
router.get('/threads/:counterpartUserId', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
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
        ...recipientSummary(m),
        ...messageExtras(m, userId),
        read: m.senderId === userId
          ? Boolean(m.isRead?.[counterpartUserId])
          : Boolean(m.isRead?.[userId]),
      })),
    });
  } catch (err) {
    console.error('[student-portal GET /threads/:id]', err);
    return E.serverError(res);
  }
});

/* POST /api/student-portal/threads/:counterpartUserId/messages - reply. */
router.post('/threads/:counterpartUserId/messages', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    const { schoolId, userId } = req.jwtUser;
    const counterpartUserId = req.params.counterpartUserId;
    const body    = String(req.body?.body || '').trim();
    const subject = String(req.body?.subject || '').trim() || 'Message from student';

    if (!body) return E.badRequest(res, 'Write a message first.');
    if (body.length > 4000) return E.badRequest(res, 'That message is too long.');

    const counterpart = await tenantModel('users', tenantContext(req))
      .findOne({ schoolId, id: counterpartUserId }).select('id name role isActive').lean();
    if (!counterpart || counterpart.isActive === false) {
      return E.badRequest(res, 'That recipient is no longer available - please pick another and try again.');
    }

    const sender = await tenantModel('users', tenantContext(req))
      .findOne({ id: userId, schoolId }).select('name email').lean();

    const msg = await createDirectMessage(req, {
      recipientUserIds: [counterpartUserId],
      subject,
      body,
      senderName: sender?.name || sender?.email || 'Student',
      senderRole: 'student',
    });

    return created(res, { id: msg.id, at: msg.createdAt });
  } catch (err) {
    console.error('[student-portal POST /threads/:id/messages]', err);
    return E.serverError(res);
  }
});

/* ═══════════════════════════════════════════════════════════════
   GET /api/student-portal/message-recipients
   Student-safe compose: the categories a student can message are resolved
   from their own class/stream data — subject teachers, class teacher,
   discipline, administration — never another student or parent.
   ═══════════════════════════════════════════════════════════════ */
router.get('/message-recipients', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    const { studentId } = req.jwtUser;
    const categories = await resolveMessageCategories(req, studentId);
    // Never leak internal recipient userIds to the client — the key is
    // enough to pick from, re-resolved server-side again on send.
    return ok(res, categories.map(c => ({ key: c.key, label: c.label })));
  } catch (err) {
    console.error('[student-portal GET /message-recipients]', err);
    return E.serverError(res);
  }
});

/* ── Full-week timetable ─────────────────────────────────────────────
   The dashboard hands a student `timetableToday`; this route is the read the
   Timetable screen needs for the rest of the week. Same collection, same
   published gate, resolved to the student's own stream, with any substitution
   for that date + period attached as a `change`.

   Per-day shape, not a flat slot list: the screen renders a week, and a flat
   list silently merges the same period across days. */

const WEEK_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'];

/* --- Exam details (F4) --------------------------------------------------
   One projection for both the dashboard tile and the exam list, so a row is
   the same shape wherever a student meets it. invigilatorId, maxScore,
   passMark and ownerId are never selected in the first place -- a student
   should not see the total before sitting the paper. `room` becomes `venue`
   because that is what a student reads it as. */
function _examForStudent(doc) {
  const today = new Date().toISOString().slice(0, 10);
  const daysUntil = doc?.date
    ? Math.round((Date.parse(`${String(doc.date).slice(0, 10)}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000)
    : null;
  return {
    id:            doc?.id ?? null,
    title:         doc?.title ?? '',
    subjectName:   doc?.subjectName ?? null,
    type:          doc?.type ?? 'test',
    date:          doc?.date ?? null,
    startTime:     doc?.startTime ?? null,
    endTime:       doc?.endTime ?? null,
    durationMinutes: typeof doc?.duration === 'number' ? doc.duration : null,
    venue:         doc?.room ?? null,
    instructions:  doc?.instructions ?? null,
    topics:        doc?.topics ?? null,
    status:        doc?.status ?? 'scheduled',
    daysUntil,
  };
}

function _mondayOf(value) {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(String(value ?? ''))
    ? String(value)
    : new Date().toISOString().slice(0, 10);
  const date = new Date(`${base}T00:00:00Z`);
  const delta = (date.getUTCDay() + 6) % 7; // Sunday 0 -> Monday 0
  date.setUTCDate(date.getUTCDate() - delta);
  return date.toISOString().slice(0, 10);
}

/* The period a cover is for, in this class's own bell schedule: classes that
   share a lesson may number the same clock time differently (v5.321.0). */
function _coverPeriod(sub, classId) {
  return (sub?.classPeriods || []).find(c => c.classId === classId)?.period ?? sub?.period;
}

function _addDays(iso, days) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

router.get('/timetable', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    const { schoolId, studentId } = req.jwtUser;

    const student = await tenantModel('students', tenantContext(req))
      .findOne({ id: studentId, schoolId })
      .select('id classId streamId')
      .lean();
    if (!student) return E.notFound(res, 'Student record not found.');

    const monday = _mondayOf(req.query.weekOf);
    const currentMonday = _mondayOf(undefined);
    const weeksApart = Math.round(
      (Date.parse(`${monday}T00:00:00Z`) - Date.parse(`${currentMonday}T00:00:00Z`)) / 604800000,
    );
    if (Math.abs(weeksApart) > 1) {
      return E.validation(res, [
        { field: 'weekOf', message: 'Only the current week and one week either side can be read.' },
      ]);
    }

    const weekEnd = _addDays(monday, 6);
    const dates = WEEK_DAYS.map((day, index) => ({ day, date: _addDays(monday, index) }));

    let termLabel = '';
    try {
      const years = await tenantModel('academic_years', tenantContext(req)).find({ schoolId }).lean();
      const { year, term, termNumber } = resolveCurrentPeriod(years);
      termLabel = [term?.name || (termNumber ? `Term ${termNumber}` : ''), year?.name]
        .filter(Boolean)
        .join(' ');
    } catch { /* a missing year is not a reason to fail the week */ }

    const published = await isTimetablePublished(schoolId);
    if (!published || !student.classId) {
      return ok(res, { weekOf: monday, weekEnd, termLabel, notPublished: !published, days: [] });
    }

    const Timetable = await publishedReader(schoolId, tenantContext(req));
    const streamOr = studentStreamOr(student.streamId);

    const slots = await Timetable
      .find({ schoolId, classId: student.classId, isActive: true, $or: streamOr })
      .sort({ day: 1, periodNumber: 1, startTime: 1 })
      .limit(300)
      .select('subjectId subject teacherId teacherName coTeacherNames room day period periodNumber startTime endTime type')
      .lean()
      .then(async rows => withPrivateStudy(tenantContext(req), schoolId, student, await filterElectivesForStudent(tenantContext(req), schoolId, student, rows), rows));   // options they take only (v5.270.0)

    /* The timetable document carries `teacherId` but its denormalised
       `teacherName` is often blank (the seed writes ids only). A student
       seeing "No teacher" for their own lesson is a data defect they cannot
       fix, so resolve the names here — by id OR userId, the same two forms
       the dashboard's link join uses. */
    const teacherIds = [...new Set(slots.map((s) => s.teacherId).filter(Boolean))];
    const teacherNameById = new Map();
    if (teacherIds.length > 0) {
      const teacherDocs = await tenantModel('teachers', tenantContext(req))
        .find({ schoolId, $or: [{ id: { $in: teacherIds } }, { userId: { $in: teacherIds } }] })
        .select('id userId title firstName lastName name')
        .lean();
      for (const teacher of teacherDocs) {
        const name = teacher.name || [teacher.title, teacher.firstName, teacher.lastName].filter(Boolean).join(' ');
        if (teacher.id) teacherNameById.set(teacher.id, name);
        if (teacher.userId) teacherNameById.set(teacher.userId, name);
      }
    }

    // ONE substitutions query for the whole week, indexed by date|period.
    const subs = await tenantModel('substitutions', tenantContext(req))
      .find({
        schoolId,
        date: { $gte: dates[0].date, $lte: dates[4].date },
        // classIds: cover for a lesson shared by several classes (v5.321.0)
        $or: [{ classId: student.classId }, { classIds: student.classId }, { classId: { $exists: false } }],
      })
      .limit(300)
      .lean();
    const subByKey = new Map();
    for (const sub of subs) {
      const period = _coverPeriod(sub, student.classId);
      if (sub?.date && period) subByKey.set(`${sub.date}|${period}`, sub);
    }

    const days = dates.map(({ day, date }) => {
      const daySlots = slots
        .filter((slot) => String(slot.day || '').toLowerCase() === day)
        .map((slot) => {
          const sub = slot.privateStudy ? null : subByKey.get(`${date}|${slot.period}`);
          const change = sub
            ? {
                kind: 'substitution',
                from: sub.originalTeacherName ?? slot.teacherName ?? '',
                to: sub.substituteTeacherName ?? null,
                note: sub.reason || sub.notes || '',
                at: sub.createdAt ?? null,
              }
            : null;
          return {
            period: slot.period ?? '',
            ...(slot.privateStudy ? { privateStudy: true } : {}),
            periodNumber: Number(slot.periodNumber ?? slot.period) || 0,
            type: slot.type || 'lesson',
            subjectId: slot.subjectId ?? null,
            subjectName: slot.subject ?? slot.subjectName ?? '',
            teacherId: slot.teacherId ?? null,
            teacherName:
              sub?.substituteTeacherName ||
              slot.teacherName ||
              teacherNameById.get(slot.teacherId) ||
              '',
            room: slot.room ?? '',
            startTime: slot.startTime ?? null,
            endTime: slot.endTime ?? null,
            change,
          };
        })
        // By the clock: a period may be named "B", which has no number (v5.356.0).
        .sort((a, b) => (a.startTime && b.startTime ? a.startTime.localeCompare(b.startTime) : 0)
          || a.periodNumber - b.periodNumber || String(a.period).localeCompare(String(b.period)));
      return { date, day, slots: daySlots };
    });

    return ok(res, { weekOf: monday, weekEnd, termLabel, notPublished: false, days });
  } catch (err) {
    console.error('[student-portal GET /timetable]', err);
    return E.serverError(res);
  }
});

/* ═══════════════════════════════════════════════════════════════
   POST /api/student-portal/messages
   Body: { category, subject, body }
   `category` is re-resolved server-side to actual staff userId(s) — a
   student can never reach another student or parent through this route.
   ═══════════════════════════════════════════════════════════════ */
router.post('/messages', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    const { schoolId, userId, studentId } = req.jwtUser;
    const { category, subject, body } = req.body;

    if (!category || !subject?.trim() || !body?.trim()) {
      return E.badRequest(res, 'category, subject, and body are required');
    }

    const recipientUserIds = await resolveOneCategory(req, studentId, category);
    if (!recipientUserIds || recipientUserIds.length === 0) {
      return E.badRequest(res, 'That recipient is no longer available — please pick another and try again.');
    }

    const senderUser = await tenantModel('users', tenantContext(req)).findOne({ id: userId, schoolId }).select('name email').lean();
    const msg = await createDirectMessage(req, {
      recipientUserIds,
      subject: subject.trim(),
      body: body.trim(),
      senderName: senderUser?.name || senderUser?.email || 'Student',
      senderRole: 'student',
    });
    return created(res, msg);
  } catch (err) {
    console.error('[student-portal POST /messages]', err);
    return E.serverError(res);
  }
});

/* ── Timetable changes — next 7 days, for the Home banner ─────────── */
router.get('/timetable/changes', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    const { schoolId, studentId } = req.jwtUser;
    const student = await tenantModel('students', tenantContext(req))
      .findOne({ id: studentId, schoolId })
      .select('classId')
      .lean();
    if (!student?.classId) return ok(res, []);

    const today = new Date().toISOString().slice(0, 10);
    const until = _addDays(today, 7);

    const subs = await tenantModel('substitutions', tenantContext(req))
      .find({
        schoolId,
        date: { $gte: today, $lte: until },
        // classIds: cover for a lesson shared by several classes (v5.321.0)
        $or: [{ classId: student.classId }, { classIds: student.classId }, { classId: { $exists: false } }],
      })
      .sort({ date: 1, period: 1 })
      .limit(10)
      .lean();

    return ok(res, subs.map((sub) => ({
      date: sub.date,
      period: _coverPeriod(sub, student.classId) ?? '',
      kind: 'substitution',
      from: sub.originalTeacherName ?? '',
      to: sub.substituteTeacherName ?? null,
      subjectName: sub.subject ?? '',
      note: sub.reason || sub.notes || '',
    })));
  } catch (err) {
    console.error('[student-portal GET /timetable/changes]', err);
    return E.serverError(res);
  }
});


/* ══════════════════════════════════════════════════════════════
   Weekly Student Snapshot — self-service, bypasses RBAC entirely
   (no rbac()/moduleGate/planGate anywhere in this file, matching every
   other route above). Always self — studentId comes from the JWT, no
   :studentId param, so there's nothing to check ownership against
   other than "is this my own studentId," which the shared helper
   already does via req.jwtUser.studentId.
   ══════════════════════════════════════════════════════════════ */
router.get('/weekly-snapshot/weeks', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    const result = await weeklySnapshotHelpers.getWeeksForStudent(req, req.jwtUser.studentId);
    if (result.error === 'not_found') return E.notFound(res, 'Student record not found.');
    if (result.error === 'forbidden') return E.forbidden(res, 'You can only view your own Weekly Snapshots.');
    return ok(res, result);
  } catch (err) {
    console.error('[student-portal GET /weekly-snapshot/weeks]', err);
    return E.serverError(res);
  }
});

router.get('/weekly-snapshot/:weekStart', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    const result = await weeklySnapshotHelpers.getSnapshotDetail(req, req.jwtUser.studentId, req.params.weekStart);
    if (result.error === 'not_found') return E.notFound(res, 'No snapshot generated for that week');
    if (result.error === 'forbidden') return E.forbidden(res, 'You can only view your own Weekly Snapshots.');
    return ok(res, result);
  } catch (err) {
    console.error('[student-portal GET /weekly-snapshot/:weekStart]', err);
    return E.serverError(res);
  }
});

router.get('/weekly-snapshot/:weekStart/pdf', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    await weeklySnapshotHelpers.streamSnapshotPdf(req, res, req.jwtUser.studentId, req.params.weekStart);
  } catch (err) {
    console.error('[student-portal GET /weekly-snapshot/:weekStart/pdf]', err);
    return E.serverError(res);
  }
});

/* GET /api/student-portal/calendar?month=YYYY-MM — the school calendar. */
router.get('/calendar', authMiddleware, PLAN, async (req, res) => {
  try {
    if (req.jwtUser.role !== 'student') return E.forbidden(res, 'This endpoint is for student accounts only.');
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
          // Only events the office addressed to students.
          audienceClause('students'),
        ],
      })
      .sort({ startDate: 1, title: 1 })
      .limit(200)
      .select('id title description startDate endDate allDay type category location color audience meetingLink meetingPasscode platform')
      .lean();
    return ok(res, events);
  } catch (err) {
    console.error('[student-portal calendar]', err);
    return E.serverError(res, 'Could not load the calendar.');
  }
});

/* GET /api/student-portal/exams?from=&to= - the exam week, in full detail.
   Default window is today to +30 days, capped at 120. `from` in the past is
   allowed (last week's paper is still worth reading back to); only the span
   is clamped, never the books. */
router.get('/exams', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    const { schoolId, studentId } = req.jwtUser;
    const student = await tenantModel('students', tenantContext(req))
      .findOne({ id: studentId, schoolId })
      .select('classId')
      .lean();
    if (!student) return E.notFound(res, 'Student record not found.');

    const today = new Date().toISOString().slice(0, 10);
    const isoOk = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? ''));
    const from = isoOk(req.query.from) ? req.query.from : today;
    let to = isoOk(req.query.to)
      ? req.query.to
      : new Date(Date.parse(`${from}T00:00:00Z`) + 30 * 86400000).toISOString().slice(0, 10);
    // A window past 120 days is a data question, not a browser question.
    const spanDays = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
    if (spanDays > 120) {
      to = new Date(Date.parse(`${from}T00:00:00Z`) + 120 * 86400000).toISOString().slice(0, 10);
    }

    const filter = {
      schoolId,
      date: { $gte: from, $lte: to },
      $and: [
        { $or: [{ status: { $exists: false } }, { status: 'scheduled' }, { status: 'in_progress' }] },
        { $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }] },
      ],
    };
    if (student.classId) {
      filter.$or = [
        { classId: student.classId },
        { classId: { $exists: false } },
        { classId: null },
      ];
    } else {
      filter.$or = [{ classId: { $exists: false } }, { classId: null }];
    }

    const rows = await tenantModel('exams', tenantContext(req))
      .find(filter)
      .sort({ date: 1, startTime: 1 })
      .limit(200)
      .select('id title subjectName date startTime endTime duration room instructions topics type status')
      .lean();

    return ok(res, rows.map(_examForStudent));
  } catch (err) {
    console.error('[student-portal GET /exams]', err);
    return E.serverError(res);
  }
});

/* ══════════════════════════════════════════════════════════════
   GET /api/student-portal/transport
   The bus this student rides — the same read join the parent portal shows a
   parent for their child (utils/transport-ride.js), scoped to the account's
   own record. The dashboard payload does not carry it, so it is its own call
   and only asks for what the screen shows.
   ══════════════════════════════════════════════════════════════ */
router.get('/transport', authMiddleware, PLAN, async (req, res) => {
  if (!_requireStudent(req, res)) return;
  try {
    const { assignments } = await transportRidesFor(req, req.jwtUser.studentId);
    return ok(res, { assignments });
  } catch (err) {
    console.error('[student-portal GET /transport]', err);
    return E.serverError(res);
  }
});

module.exports = router;
