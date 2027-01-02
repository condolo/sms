/* ============================================================
   Msingi — Database Index Definitions
   Called once at server startup after DB connection.
   Uses MongoDB driver directly (collection.createIndex) so
   indexes are created regardless of Mongoose schema definition.

   All indexes are created with { background: true } so they
   don't block the server during initial creation on a live DB.

   Safe to call multiple times — MongoDB is idempotent on
   createIndex for existing indexes.
   ============================================================ */
const { _model } = require('./model');
const { isConnected } = require('../config/db');

const INDEXES = [
  /* ── part_time_session_marks (v5.339.0) ─────────────────────────
     One mark per learner per session per date: two quick saves can't
     leave two marks for billing (step 3) to count. */
  {
    col: 'part_time_session_marks',
    indexes: [
      { key: { schoolId: 1, sessionId: 1, date: 1, studentId: 1 }, name: 'ptsm_one_per_learner_date', unique: true },
      { key: { schoolId: 1, studentId: 1, date: 1 },                name: 'ptsm_student_date' },
    ],
  },
  /* ── part_time_sessions (v5.338.0) ── */
  {
    col: 'part_time_sessions',
    indexes: [
      { key: { schoolId: 1, day: 1, isActive: 1 }, name: 'pts_day' },
      { key: { schoolId: 1, studentIds: 1 },      name: 'pts_student' },
    ],
  },
  /* ── smart_reminder_runs ────────────────────────────────────────
     The idempotency lock for utils/smart-reminders.js: one row per
     (school, rule, window). The unique index IS the guarantee — two
     ticks racing both try to insert, and the loser gets E11000 instead
     of sending a second copy of the same reminder. */
  {
    col: 'smart_reminder_runs',
    indexes: [
      { key: { schoolId: 1, ruleKey: 1, windowKey: 1 }, name: 'smart_run_window', unique: true },
      { key: { schoolId: 1, ranAt: -1 },                name: 'smart_run_recent' },
    ],
  },
  /* ── report_card_snapshots ──────────────────────────────────
     Primary query pattern: find current snapshots by class/term
     Secondary:            find by student + term
     Also:                 filter superseded, sort by publishedAt */
  {
    col: 'report_card_snapshots',
    indexes: [
      { key: { schoolId: 1, classId: 1, termId: 1, superseded: 1 },   name: 'snap_class_term_superseded' },
      { key: { schoolId: 1, studentId: 1, termId: 1, academicYearId: 1 }, name: 'snap_student_term' },
      // Parent portal report: newest published snapshot for one child.
      { key: { schoolId: 1, studentId: 1, status: 1, superseded: 1, publishedAt: -1 }, name: 'snap_student_published' },
      { key: { id: 1 },                                                name: 'snap_id',       unique: true, sparse: true },
      { key: { batchId: 1 },                                           name: 'snap_batch' },
      { key: { schoolId: 1, publishedAt: -1 },                         name: 'snap_school_published' },
      { key: { schoolId: 1, classId: 1, studentId: 1, version: -1 },   name: 'snap_version_chain' },
      { key: { reportId: 1 },                                           name: 'snap_report_id',    unique: true, sparse: true },
    ],
  },
  /* ── report_card_cycle_labels ────────────────────────────────
     One doc per {school, class, term, year} — the "just a label"
     setting (2026-10-18), looked up on every /generate and /publish. */
  {
    col: 'report_card_cycle_labels',
    indexes: [
      { key: { schoolId: 1, classId: 1, termNumber: 1, academicYearId: 1 }, name: 'cycle_label_lookup' },
    ],
  },
  /* ── report_card_counters ───────────────────────────────────
     One doc per school/year/term combo; seq incremented atomically */
  {
    col: 'report_card_counters',
    indexes: [
      { key: { key: 1 }, name: 'rcc_key', unique: true },
    ],
  },
  /* ── report_card_draft_comments (RC5, extended 2026-11 for `cycle`) ──
     One doc per student/term/CYCLE — PUT /draft-comments/:studentId's
     own upsert key ({schoolId,studentId,termNumber,cycle}), now also the
     batch-read key POST /publish uses to seed a first-ever snapshot's
     comments (docs/audits/REPORT_CARD_COMMENT_LIFECYCLE_REVIEW.md
     "Recommendation 1"). `cycle` (e.g. 'MT'/'ET', null for the default/
     legacy single-report-per-term path) lets a Mid-Term and an
     End-of-Term comment coexist for the same student+term — see
     report-cards.js's PublishSchema comment for the full mechanism.
     Caught in a post-ship audit, not before: the ORIGINAL index below
     (rcdc_student_term, unique on {schoolId,studentId,termNumber} only)
     would have thrown a live E11000 duplicate-key error the first time
     any school actually saved a second cycle's comment for a student who
     already had one for that term — exactly the workflow this feature
     exists for. Dropped via DROP_INDEXES below; this index REPLACES it
     under a new name (same precedent as bell_schedules' own migration
     just above — a same-named createIndex with a different key spec is
     silently skipped by ensureIndexes, not auto-migrated, so the old
     name must be dropped and a new one created, never just edited in
     place). */
  {
    col: 'report_card_draft_comments',
    indexes: [
      // v5.280.0: + academicYearId, so a new year has its own comments. Rows
      // saved before it have none (indexed as null) and stay valid.
      { key: { schoolId: 1, studentId: 1, termNumber: 1, cycle: 1, academicYearId: 1 }, name: 'rcdc_student_term_cycle_year', unique: true },
    ],
  },

  /* ── audit_logs ─────────────────────────────────────────────
     Append-only. Primary query: school + date desc.
     Secondary: filter by action, actor, severity, correlationId
     (C5/MR-002: traces every entry one HTTP request produced), orgId. */
  {
    col: 'audit_logs',
    indexes: [
      { key: { schoolId: 1, createdAt: -1 }, name: 'al_school_date' },
      { key: { action: 1,   createdAt: -1 }, name: 'al_action_date' },
      { key: { 'actor.userId': 1 },          name: 'al_actor' },
      { key: { severity: 1,  createdAt: -1 }, name: 'al_severity_date' },
      { key: { createdAt: -1 },               name: 'al_date_desc' },
      { key: { correlationId: 1 },            name: 'al_correlation' },
      { key: { orgId: 1, createdAt: -1 },     name: 'al_org_date' },
    ],
  },

  /* ── release_certificates ───────────────────────────────────
     Append-only audit trail of every release certification.
     certId is globally unique; version indexed for trend queries. */
  {
    col: 'release_certificates',
    indexes: [
      { key: { certId: 1 },      name: 'rc_cert_id',  unique: true },
      { key: { version: 1 },     name: 'rc_version' },
      { key: { _createdAt: -1 }, name: 'rc_created_desc' },
    ],
  },

  /* ── publish_batches ────────────────────────────────────────
     Primary: list batches for a school/class
     Secondary: find stuck 'running' batches for recovery */
  {
    col: 'publish_batches',
    indexes: [
      { key: { schoolId: 1, classId: 1, startedAt: -1 },  name: 'batch_school_class' },
      { key: { schoolId: 1, status: 1, startedAt: -1 },   name: 'batch_status' },
      { key: { id: 1 },                                   name: 'batch_id',  unique: true, sparse: true },
    ],
  },

  /* ── mark_audit_log ─────────────────────────────────────────
     Primary: per-student audit trail
     Secondary: per-exam, per-editor */
  {
    col: 'mark_audit_log',
    indexes: [
      { key: { schoolId: 1, studentId: 1, timestamp: -1 },  name: 'audit_student' },
      { key: { schoolId: 1, examId: 1, timestamp: -1 },     name: 'audit_exam' },
      { key: { schoolId: 1, editedBy: 1, timestamp: -1 },   name: 'audit_editor' },
      { key: { gradeId: 1, timestamp: -1 },                  name: 'audit_grade', sparse: true },
    ],
  },

  /* ── exams ──────────────────────────────────────────────────
     Primary: list exams for a class/term
     Secondary: status-based filtering (e.g. moderation guard) */
  {
    col: 'exams',
    indexes: [
      { key: { schoolId: 1, classId: 1, termId: 1, status: 1 },  name: 'exams_class_term_status' },
      { key: { schoolId: 1, subjectId: 1, termId: 1 },            name: 'exams_subject_term' },
      { key: { id: 1 },                                            name: 'exams_id',  unique: true, sparse: true },
      { key: { schoolId: 1, date: -1 },                            name: 'exams_date' },
    ],
  },

  /* ── exam_results ───────────────────────────────────────────
     Primary: fetch results for one exam
     Secondary: all results for one student (cross-exam view) */
  {
    col: 'exam_results',
    indexes: [
      { key: { schoolId: 1, examId: 1, studentId: 1 },  name: 'results_exam_student',  unique: true, sparse: true },
      { key: { schoolId: 1, studentId: 1 },              name: 'results_student' },
      { key: { examId: 1, markState: 1 },                name: 'results_exam_state' },
      { key: { id: 1 },                                  name: 'results_id',  unique: true, sparse: true },
    ],
  },

  /* ── grades ─────────────────────────────────────────────────
     Primary: aggregate for class/term report generation
     Secondary: single student report */
  {
    col: 'grades',
    indexes: [
      { key: { schoolId: 1, classId: 1, termId: 1, isPublished: 1 },  name: 'grades_class_term' },
      { key: { schoolId: 1, studentId: 1, subjectId: 1, termId: 1 },   name: 'grades_student_subject' },
      { key: { id: 1 },                                                 name: 'grades_id',  unique: true, sparse: true },
    ],
  },

  /* ── students ───────────────────────────────────────────────
     Primary: list students in a class (used by publish, ranking)
     Secondary: admission number lookup
     Also: per-stream student counts — streams.js's GET / (the stream
     dropdown's own enrichment step) and every attendance/assessment
     roster narrowed to one stream all $match/$group on streamId; with
     no index here, every one of those was a full collection scan.
     Reported directly (2026-10-18): "the stream filter dropdown takes
     time to load" — checked against live data first (small platform-
     wide volume right now, so this specific gap isn't the dominant
     cause of that today), but added since it's a real, zero-risk-to-
     existing-data gap that only gets worse as a school's roll grows. */
  {
    col: 'students',
    indexes: [
      { key: { schoolId: 1, classId: 1 },              name: 'students_class' },
      // Class roster reads filter status and sort by name — without this the
      // class picker/roster sorted in memory on every request.
      { key: { schoolId: 1, classId: 1, status: 1, lastName: 1, firstName: 1 }, name: 'students_roster' },
      { key: { schoolId: 1, streamId: 1, status: 1 },   name: 'students_stream' },
      { key: { schoolId: 1, admissionNumber: 1 },       name: 'students_admission', sparse: true },
      { key: { id: 1 },                                 name: 'students_id',  unique: true, sparse: true },
    ],
  },

  /* ── streams ────────────────────────────────────────────────
     Primary: list a class's streams (every stream/class picker in the
     app — Exams, Attendance, Report Cards, Lessons). Had no index
     beyond the default schoolId one this file's startup query already
     creates implicitly — see the same "stream dropdown is slow" report
     above. */
  {
    col: 'streams',
    indexes: [
      { key: { schoolId: 1, classId: 1 },  name: 'streams_class' },
      { key: { id: 1 },                    name: 'streams_id', unique: true, sparse: true },
    ],
  },

  /* ── classes ────────────────────────────────────────────────
     Primary: list a school's classes (every class picker in the app). */
  {
    col: 'classes',
    indexes: [
      { key: { schoolId: 1, status: 1 },  name: 'classes_status' },
      { key: { id: 1 },                   name: 'classes_id', unique: true, sparse: true },
    ],
  },

  /* ── class_subjects ─────────────────────────────────────────
     Curriculum/elective checks and roster scoping all look up one
     class+subject pair. Previously relied on a schoolId-only index. */
  {
    col: 'class_subjects',
    indexes: [
      { key: { schoolId: 1, classId: 1, subjectId: 1 }, name: 'class_subjects_lookup' },
      { key: { id: 1 },                                name: 'class_subjects_id', unique: true, sparse: true },
    ],
  },

  /* ── users ──────────────────────────────────────────────────
     CRITICAL: login path queries by schoolId + email on every login.
     Also: id lookup used by JWT verification path.

     NOTE: email/username uniqueness uses PARTIAL indexes, not sparse.
     A sparse COMPOUND index still indexes any doc that has schoolId,
     so { email: null } docs collide — only one email-less user per
     school could exist (student accounts have no email, parent
     accounts have no username). Partial indexes enforce uniqueness
     only when the field is an actual string. */
  {
    col: 'users',
    indexes: [
      { key: { schoolId: 1, email: 1 },    name: 'users_school_email_str',    unique: true, partialFilterExpression: { email: { $type: 'string' } } },
      { key: { schoolId: 1, username: 1 }, name: 'users_school_username_str', unique: true, partialFilterExpression: { username: { $type: 'string' } } },
      { key: { studentId: 1 },             name: 'users_student_id',      sparse: true },
      { key: { id: 1 },                    name: 'users_id',              unique: true, sparse: true },      { key: { identityId: 1, schoolId: 1 }, name: 'users_identity_school', sparse: true },
      // Platform-wide, case-insensitive email lookup. The unique
      // {schoolId, email} index above cannot serve it: the console's
      // user search filters on email ALONE (no schoolId), so without this
      // index it was a full collection scan over every account in the
      // platform. Collation strength 2 folds case, matching the
      // case-insensitive search the console performs.
      { key: { email: 1 }, name: 'users_email_ci', partialFilterExpression: { email: { $type: 'string' } }, collation: { locale: 'en', strength: 2 } },
      // Platform-wide username lookup — the credentials-only login
      // (auth.js POST /login-credentials) resolves an admission number
      // before a school is known, so the compound {schoolId, username}
      // index above cannot serve it either.
      { key: { username: 1 }, name: 'users_username_lookup', partialFilterExpression: { username: { $type: 'string' } } },
    ],
  },

  /* ── teachers ───────────────────────────────────────────────
     Primary: list teachers by school (common query on timetable, marks)
     Email: unique per school — mirrors users collection constraint */
  {
    col: 'teachers',
    indexes: [
      { key: { schoolId: 1, status: 1 },  name: 'teachers_school_status' },
      { key: { schoolId: 1, email: 1 },   name: 'teachers_school_email_str', unique: true, partialFilterExpression: { email: { $type: 'string' } } },
      { key: { schoolId: 1, userId: 1 },  name: 'teachers_school_user', sparse: true },
      { key: { id: 1 },                   name: 'teachers_id', unique: true, sparse: true },
    ],
  },

  /* ── auth hot-path lookups ───────────────────────────────────────
     These are read on every successful login (permissions, photo) or
     every failed login (lock key). Generic {schoolId} indexes are not
     selective enough once a school has real volume. */
  {
    col: 'role_permissions',
    indexes: [
      { key: { schoolId: 1, roleKey: 1 }, name: 'roleperms_school_role' },
      { key: { schoolId: 1, userId: 1 },  name: 'roleperms_school_user', sparse: true },
    ],
  },
  {
    col: 'user_photos',
    indexes: [
      { key: { schoolId: 1, userId: 1 }, name: 'userphotos_school_user', sparse: true },
    ],
  },
  {
    col: 'login_failures',
    indexes: [
      { key: { key: 1 }, name: 'loginfail_key_unique', unique: true },
      // Platform Console security stats: "locked now" counts.
      { key: { lockedUntil: 1 }, name: 'loginfail_locked' },
    ],
  },
  {
    /* Platform Console security stats (v5.297.12): 24h/7d failure and
       lockout counts filter type + timestamp; without this the counters
       are a collection scan over up to 90 days of events. */
    col: 'security_events',
    indexes: [
      { key: { type: 1, timestamp: -1 }, name: 'se_type_time' },
      { key: { schoolId: 1, timestamp: -1 }, name: 'se_school_time' },
    ],
  },
  {
    /* Platform Console security stats: active sessions and 24h revocations. */
    col: 'sessions',
    indexes: [
      { key: { status: 1, absoluteExpiry: 1 }, name: 'sess_status_expiry' },
      { key: { status: 1, revokedAt: -1 }, name: 'sess_status_revoked' },
    ],
  },
  {
    col: 'otp_challenges',
    indexes: [
      { key: { expiresAt: 1 }, name: 'otp_challenges_expiry', expireAfterSeconds: 0 },
    ],
  },
  {
    col: 'email_failures',
    indexes: [
      { key: { scope: 1, hour: 1 }, name: 'emailfail_scope_hour' },
      { key: { lastAt: 1 },         name: 'emailfail_lastat' },
    ],
  },
  /* Platform-sender daily cap (v5.297.3). One row per school per UTC day
     holds the number of platform emails that school has used. The UNIQUE
     (schoolId, day) key is what makes the cap exact: the reservation is a
     conditional atomic increment on this row, and without uniqueness two
     concurrent requests could each create a row and each count from zero,
     turning a "10 a day" cap into "10 per row".

     The second index is a TTL: without it the collection grows one row per
     school per UTC day, forever, with nothing to bound it. 90 days is the
     retention window — well clear of the 30-day minimum, and far more than
     the one day a row is ever read for (today's counter), so a counter
     cannot be collected while it is still in use.

     The row carries a `createdAt`. MongoDB only expires BSON DATE
     fields, so this index is real rather than decorative ONLY if that
     field is a date in the database. It is: every _model() schema is
     built with `timestamps: true`, and mongoose writes `createdAt` as a
     Date on insert - replacing any value supplied in $setOnInsert with
     its own Date. utils/email.js also supplies one explicitly, so the
     field is a date under either mechanism.

     (The wording of this comment used to claim the ISO string in
     $setOnInsert was "cast". It is not cast - mongoose DISCARDS that
     value and substitutes its own Date. The stored result is the same,
     but the next person to "simplify" the $setOnInsert would have been
     reading a false premise. The stored type is pinned by
     server/__tests__/email-platform-quota-mongo.test.js.) */
  {
    col: 'email_quota',
    indexes: [
      { key: { schoolId: 1, day: 1 }, name: 'emailquota_school_day', unique: true },
      { key: { createdAt: 1 },           name: 'emailquota_ttl',       expireAfterSeconds: 90 * 24 * 60 * 60 },
    ],
  },

  /* ── messages / notifications ───────────────────────────────
     Primary: inbox query by schoolId + the recipients array */
  /* ── message_groups ───────────────────────────────────────────────
     Saved recipient lists (reusable groups). Primary lookup: a school's
     own groups, newest first; the group detail screen fetches one by id. */
  {
    col: 'message_groups',
    indexes: [
      { key: { schoolId: 1, createdAt: -1 }, name: 'msggroups_school_date' },
      { key: { id: 1 },                    name: 'msggroups_id', unique: true, sparse: true },
    ],
  },

  /* ── tickets (user-facing support) ─────────────────────────────────
     Tenant-owned: a ticket always carries the school that raised it.
     Primary lookup: one school's tickets, newest first. The platform
     console reads across schools (platformModel) - hence no school-scoped
     default index here. */
  {
    col: 'tickets',
    indexes: [
      { key: { schoolId: 1, requesterUserId: 1, updatedAt: -1 }, name: 'tickets_requester' },
      { key: { schoolId: 1, updatedAt: -1 },                     name: 'tickets_school_date' },
      { key: { status: 1, updatedAt: -1 },                        name: 'tickets_status_date' },
      { key: { id: 1 },                                           name: 'tickets_id', unique: true, sparse: true },
      /* The demo bridge re-reads its ticket by the request that created it,
         on every provisioning and every approve — and once per sweep tick. */
      { key: { demoRequestId: 1 },                                name: 'tickets_demo_request', sparse: true },
    ],
  },

  /* ── mpesa_transactions (STK attempts) ────────────────────────────
     The unique key is what makes payment initiation idempotent under a
     genuine double tap: the second insert loses and returns the first
     attempt's checkoutRequestId (see mpesa.js guard 1). Partial, because
     pre-existing rows and the C2B/subscription paths carry no key. */
  {
    col: 'mpesa_transactions',
    indexes: [
      { key: { id: 1 }, name: 'mpesatxn_id', unique: true, sparse: true },
      { key: { checkoutRequestId: 1 }, name: 'mpesatxn_checkout' },
      { key: { idempotencyKey: 1, schoolId: 1 }, name: 'mpesatxn_idem_v2', unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
      // Guard 2's lookup: live prompt for one invoice.
      { key: { schoolId: 1, invoiceId: 1, status: 1, createdAt: -1 }, name: 'mpesatxn_invoice_status' },
      /* P0-4: C2B TransID idempotency — the race backstop for the
         confirmation handler's duplicate check (see mpesa.js). Partial
         to type c2b: STK rows carry MpesaReceiptNumbers, a different
         id space that must not collide with it. */
      { key: { schoolId: 1, mpesaReceiptNumber: 1 }, name: 'mpesatxn_c2b_transid', unique: true, partialFilterExpression: { type: 'c2b' } },
    ],
  },

  /* ── child_link_codes (office-issued guardian access) ─────────────
     Looked up by hash on redemption; listed per school by the office. */
  {
    col: 'child_link_codes',
    indexes: [
      { key: { codeHash: 1, schoolId: 1 }, name: 'linkcode_hash_school' },
      { key: { id: 1 },                    name: 'linkcode_id', unique: true, sparse: true },
      { key: { schoolId: 1, studentId: 1, status: 1 }, name: 'linkcode_school_student_status' },
      { key: { schoolId: 1, issuedAt: -1 }, name: 'linkcode_school_issued' },
    ],
  },

  /* ── outreach (platform sales workspace) ───────────────────────
     Prospect data is platform-level. Queries are by workflow state,
     owner, campaign and normalized email; sends are claimed by the
     durable queue using status + runAt. */
  {
    col: 'outreach_leads',
    indexes: [
      { key: { id: 1 },                         name: 'outreach_leads_id', unique: true, sparse: true },
      { key: { email: 1 },                      name: 'outreach_leads_email', unique: true, sparse: true },
      { key: { status: 1, updatedAt: -1 },       name: 'outreach_leads_status_date' },
      { key: { ownerId: 1, updatedAt: -1 },      name: 'outreach_leads_owner_date' },
    ],
  },
  {
    col: 'outreach_templates',
    indexes: [
      { key: { id: 1 },                       name: 'outreach_templates_id', unique: true, sparse: true },
      { key: { key: 1 },                      name: 'outreach_templates_key', unique: true, sparse: true },
      { key: { category: 1, name: 1 },        name: 'outreach_templates_category' },
    ],
  },
  {
    col: 'outreach_campaigns',
    indexes: [
      { key: { id: 1 },                    name: 'outreach_campaigns_id', unique: true, sparse: true },
      { key: { status: 1, createdAt: -1 }, name: 'outreach_campaigns_status_date' },
    ],
  },
  {
    col: 'outreach_sends',
    indexes: [
      { key: { id: 1 },                              name: 'outreach_sends_id', unique: true, sparse: true },
      { key: { campaignId: 1, leadId: 1, stepIndex: 1 }, name: 'outreach_sends_recipient_step', unique: true },
      { key: { campaignId: 1, status: 1, runAt: 1 }, name: 'outreach_sends_queue' },
      { key: { campaignId: 1, runAt: 1 },           name: 'outreach_sends_campaign_date' },
      { key: { status: 1, updatedAt: 1 },           name: 'outreach_sends_lease' },
      { key: { campaignId: 1, status: 1, sentAt: -1 }, name: 'outreach_sends_daily_count' },
      { key: { email: 1, status: 1 },               name: 'outreach_sends_suppression' },
      { key: { leadId: 1, createdAt: -1 },          name: 'outreach_sends_lead_date' },
    ],
  },
  {
    col: 'outreach_suppressions',
    indexes: [
      { key: { id: 1 },    name: 'outreach_suppressions_id', unique: true, sparse: true },
      { key: { email: 1 }, name: 'outreach_suppressions_email', unique: true, sparse: true },
    ],
  },

  {
    col: 'outreach_reservations',
    indexes: [
      { key: { id: 1 },       name: 'outreach_reservations_id', unique: true, sparse: true },
      { key: { email: 1 },    name: 'outreach_reservations_email', unique: true, sparse: true },
      { key: { campaignId: 1 }, name: 'outreach_reservations_campaign' },
      { key: { leadId: 1 }, name: 'outreach_reservations_lead' },
    ],
  },

  /* ── mobile_devices (the app's push registry) ─────────────────────
     One row per device token. A token is looked up by value on register
     (upsert) and by school+user on send, so it needs both. */
  {
    col: 'mobile_devices',
    indexes: [
      { key: { token: 1 },              name: 'mobiledev_token', unique: true, sparse: true },
      { key: { id: 1 },                 name: 'mobiledev_id', unique: true, sparse: true },
      /* v5.282.0: renamed from mobiledev_school_user after a unique
         variant of that name could 500 a user's second device. Same key,
         now guaranteed non-unique under a fresh name. */
      { key: { schoolId: 1, userId: 1 }, name: 'mobiledev_school_user_v2' },
      { key: { schoolId: 1, lastSeenAt: -1 }, name: 'mobiledev_school_seen' },
    ],
  },

  /* ── demo_requests (platform console) ─────────────────────────────
     Platform-level request registry (a request to create a demo school);
     read across every school, so it is indexed by its own lifecycle
     fields rather than by schoolId. */
  {
    col: 'demo_requests',
    indexes: [
      { key: { status: 1, createdAt: -1 }, name: 'demoreq_status_date' },
      { key: { id: 1 },                     name: 'demoreq_id', unique: true, sparse: true },
      /* The self-serve abuse caps: "has this email already requested in the
         last 24h?" and "how many requests from this IP today?". Without
         these two, every public POST /api/demo/request scanned the whole
         collection twice before doing any work. */
      { key: { email: 1, createdAt: -1 },   name: 'demoreq_email_date' },
      { key: { ip: 1, createdAt: -1 },      name: 'demoreq_ip_date' },
      /* The hourly sweep (and extend/expire/purge) look a demo tenant's
         request up by the tenant it produced, once per demo school. */
      { key: { tenantId: 1 },               name: 'demoreq_tenant', sparse: true },
    ],
  },

  /* ── platform_operators ───────────────────────────────────────────
     Named SaaS operator accounts (platform console login). */
  {
    col: 'platform_operators',
    indexes: [
      { key: { email: 1 }, name: 'platform_ops_email', unique: true, sparse: true },
      { key: { id: 1 },    name: 'platform_ops_id', unique: true, sparse: true },
      { key: { status: 1 }, name: 'platform_ops_status' },
      { key: { template: 1 }, name: 'platform_ops_template' },
    ],
  },

  /* ── platform_incidents ─────────────────────────────────────
     One row per 5xx fingerprint. The unique index is what prevents two
     Render instances from opening/sending two incidents for one error. */
  {
    col: 'platform_incidents',
    indexes: [
      { key: { fingerprint: 1 },            name: 'incident_fingerprint', unique: true },
      { key: { status: 1, lastSeenAt: 1 },  name: 'incident_open_recent' },
      { key: { lastSeenAt: -1 },            name: 'incident_recent' },
    ],
  },

  {
    col: 'messages',
    indexes: [
      /* Inbox/unread queries filter schoolId + recipients (a multikey array
         of userIds and audience keys) and sort by createdAt. The old
         messages_inbox index keyed `recipientId`, a field this collection
         has not written for years, so every bell poll was a school-wide
         scan. Kept out of the way of the sent-tab index below. */
      { key: { schoolId: 1, recipients: 1, createdAt: -1 }, name: 'messages_recipients_date' },
      { key: { schoolId: 1, senderId: 1, createdAt: -1 },    name: 'messages_sent' },
      // Oversight list (message-oversight.js): a school's recent messages.
      { key: { schoolId: 1, createdAt: -1 },                 name: 'messages_school_date' },
      { key: { id: 1 },                                       name: 'messages_id', unique: true, sparse: true },
    ],
  },

  /* ── behaviour_incidents ────────────────────────────────────
     Primary: list incidents per student */
  {
    col: 'behaviour_incidents',
    indexes: [
      { key: { schoolId: 1, studentId: 1, date: -1 }, name: 'beh_student_date' },
      { key: { schoolId: 1, status: 1 },               name: 'beh_status' },
      { key: { id: 1 },                                 name: 'beh_id', unique: true, sparse: true },
    ],
  },

  /* ── admissions ─────────────────────────────────────────────
     Primary: filter by stage in the pipeline */
  {
    col: 'admissions',
    indexes: [
      { key: { schoolId: 1, stage: 1, createdAt: -1 }, name: 'adm_stage_date' },
      { key: { id: 1 },                                 name: 'adm_id', unique: true, sparse: true },
    ],
  },

  /* ── timetable ──────────────────────────────────────────────
     Primary: class timetable view + conflict detection
     Note: field is 'day' (lowercase string), NOT 'dayOfWeek' */
  {
    col: 'bell_schedules',
    indexes: [
      // Many schedules may share a section. Only a section's default (no classes) is unique.
      { key: { schoolId: 1, section: 1 }, name: 'bell_school_section' },
      { key: { schoolId: 1, section: 1 }, name: 'bell_section_default', unique: true, partialFilterExpression: { isDefault: true } },
    ],
  },
  {
    col: 'timetable_published',
    indexes: [
      { key: { schoolId: 1, versionId: 1, classId: 1, day: 1 },   name: 'ttp_class_day' },
      { key: { schoolId: 1, versionId: 1, teacherId: 1, day: 1 }, name: 'ttp_teacher_day' },
    ],
  },
  {
    col: 'timetable',
    indexes: [
      { key: { schoolId: 1, classId: 1, day: 1, period: 1 },        name: 'tt_class_day_period' },
      { key: { schoolId: 1, teacherId: 1, day: 1, startTime: 1 },   name: 'tt_teacher_day_time' },
      { key: { schoolId: 1, room: 1, day: 1, startTime: 1 },        name: 'tt_room_day_time' },
      { key: { schoolId: 1, section: 1 },                            name: 'tt_school_section', sparse: true },
      { key: { schoolId: 1, sharedLessonId: 1 },                     name: 'tt_shared_lesson', partialFilterExpression: { sharedLessonId: { $type: 'string' } } },
      { key: { id: 1 },                                              name: 'tt_id', unique: true, sparse: true },
    ],
  },

  /* ── bell_schedule ──────────────────────────────────────────
     One document per (school, section).
     section: 'all' | 'kg' | 'primary' | 'secondary' | 'alevel'
     Primary: fetch by schoolId + section for the grid.
     Unique constraint: one schedule per school per section. */
  {
    col: 'bell_schedule',
    indexes: [
      { key: { schoolId: 1, section: 1 }, name: 'bsched_school_section', unique: true, sparse: true },
      { key: { id: 1 },                   name: 'bsched_id', unique: true, sparse: true },
    ],
  },

  /* ── invoices ───────────────────────────────────────────────
     Primary: student balance query, status filter */
  {
    col: 'invoices',
    indexes: [
      { key: { schoolId: 1, studentId: 1, status: 1 }, name: 'inv_student_status' },
      { key: { schoolId: 1, status: 1, dueDate: 1 },   name: 'inv_status_due' },
      // Every invoice-number filing checks whether this school already holds a
      // number (see nextInvoiceNumber's isTaken walk). Not unique: a school
      // whose history already contains a repeat — which is what the drift
      // produces — must still be able to build its indexes.
      { key: { schoolId: 1, invoiceNumber: 1 },        name: 'inv_school_number' },
      { key: { id: 1 },                                 name: 'inv_id', unique: true, sparse: true },
      // One term-billing invoice per student per term. Two runs at the same time
      // cannot both create one: the second insert fails and is reported as skipped.
      { key: { schoolId: 1, studentId: 1, termBillingTermId: 1 }, name: 'inv_term_billing_unique',
        unique: true, partialFilterExpression: { termBillingTermId: { $exists: true } } },
      // One live part-time invoice per learner for the same period (v5.322.0).
      // Voiding an invoice removes its partTimeKey, so the period can be billed again.
      { key: { schoolId: 1, studentId: 1, partTimeKey: 1 }, name: 'inv_part_time_unique',
        unique: true, partialFilterExpression: { partTimeKey: { $exists: true } } },
    ],
  },

  /* ── learner_rates ─ what a part-time learner pays (Finance only) ── */
  {
    col: 'learner_rates',
    indexes: [
      { key: { schoolId: 1, studentId: 1 },     name: 'lrate_student' },
      { key: { schoolId: 1, applicationId: 1 }, name: 'lrate_application' },
    ],
  },

  /* ── payments ───────────────────────────────────────────────
     Primary: sum payments for an invoice */
  {
    col: 'payments',
    indexes: [
      { key: { schoolId: 1, invoiceId: 1 }, name: 'pay_invoice' },
      { key: { id: 1 },                      name: 'pay_id', unique: true, sparse: true },
      // Every receipt-number filing checks whether this school's ledger already
      // holds a number (see nextReceiptNumber's isTaken walk). Not unique: a
      // school that imported or hand-numbered receipts may already hold two of
      // one number, and a unique index would then fail to build — and stop the
      // next legitimate receipt — over a problem that only the generator fixes.
      { key: { schoolId: 1, receiptNumber: 1 }, name: 'pay_school_receipt' },
      // GET /api/finance/payments sorts on paidAt and range-filters it, and the
      // startup backfill asks for `paidAt: null` — all three read this one.
      { key: { schoolId: 1, paidAt: -1 }, name: 'pay_school_paid_at' },
      // What is still unmatched of an M-Pesa payment (utils/mpesa-unmatched.js).
      { key: { schoolId: 1, mpesaCode: 1 }, name: 'pay_school_mpesa' },
    ],
  },

  /* ── Income and Accounts (v5.329.0) ─ see routes/finance-income.js ── */
  { col: 'finance_config',    indexes: [{ key: { schoolId: 1 }, name: 'fincfg_school', unique: true }] },
  { col: 'finance_items',     indexes: [{ key: { schoolId: 1, id: 1 }, name: 'finitem_id', unique: true }, { key: { schoolId: 1, name: 1 }, name: 'finitem_name' }] },
  { col: 'finance_customers', indexes: [{ key: { schoolId: 1, id: 1 }, name: 'fincust_id', unique: true }, { key: { schoolId: 1, name: 1 }, name: 'fincust_name' }] },
  { col: 'finance_accounts',  indexes: [{ key: { schoolId: 1, id: 1 }, name: 'finacc_id', unique: true }] },
  { col: 'finance_transfers', indexes: [{ key: { schoolId: 1, id: 1 }, name: 'fintr_id', unique: true }, { key: { schoolId: 1, date: -1 }, name: 'fintr_date' }] },
  /* Expenses (v5.330.0) ─ see routes/finance-expenses.js */
  { col: 'budgets', indexes: [{ key: { schoolId: 1, id: 1 }, name: 'budget_id', unique: true }, { key: { schoolId: 1, dateFrom: -1 }, name: 'budget_from' }] },
  { col: 'finance_ticks', indexes: [{ key: { schoolId: 1, accountId: 1, key: 1 }, name: 'fintick_line', unique: true }] },
  /* Uploaded statements (v5.333.0) ─ see routes/finance-statements.js. `mark` keeps one bank line from being kept twice. */
  { col: 'finance_statements', indexes: [{ key: { schoolId: 1, id: 1 }, name: 'finstm_id', unique: true }, { key: { schoolId: 1, accountId: 1, createdAt: -1 }, name: 'finstm_account' }] },
  { col: 'finance_statement_lines', indexes: [{ key: { schoolId: 1, id: 1 }, name: 'finstl_id', unique: true }, { key: { schoolId: 1, accountId: 1, mark: 1 }, name: 'finstl_mark', unique: true }, { key: { schoolId: 1, statementId: 1, row: 1 }, name: 'finstl_statement' }, { key: { schoolId: 1, 'done.key': 1 }, name: 'finstl_done' }] },
  { col: 'finance_suppliers', indexes: [{ key: { schoolId: 1, id: 1 }, name: 'finsup_id', unique: true }, { key: { schoolId: 1, name: 1 }, name: 'finsup_name' }] },
  {
    col: 'expenses',
    indexes: [
      { key: { schoolId: 1, id: 1 },            name: 'exp_id', unique: true },
      { key: { schoolId: 1, expenseNumber: 1 }, name: 'exp_number', unique: true },
      { key: { schoolId: 1, status: 1, dueDate: 1 }, name: 'exp_status_due' },
      { key: { schoolId: 1, supplierId: 1 },    name: 'exp_supplier' },
      { key: { schoolId: 1, payrollPeriod: 1 }, name: 'exp_payroll_period' },
      { key: { schoolId: 1, date: 1 },          name: 'exp_date' },
      { key: { schoolId: 1, budgetId: 1 },      name: 'exp_budget' },
    ],
  },
  {
    col: 'expense_payments',
    indexes: [
      { key: { schoolId: 1, id: 1 },            name: 'exppay_id', unique: true },
      { key: { schoolId: 1, receiptNumber: 1 }, name: 'exppay_number', unique: true },
      { key: { schoolId: 1, paidAt: -1 },       name: 'exppay_paid_at' },
      { key: { schoolId: 1, invoiceId: 1 },     name: 'exppay_expense' },
    ],
  },
  {
    col: 'income_invoices',
    indexes: [
      { key: { schoolId: 1, id: 1 },            name: 'incinv_id', unique: true },
      { key: { schoolId: 1, invoiceNumber: 1 }, name: 'incinv_number', unique: true },
      { key: { schoolId: 1, status: 1, dueDate: 1 }, name: 'incinv_status_due' },
      { key: { schoolId: 1, customerId: 1 },    name: 'incinv_customer' },
    ],
  },
  {
    col: 'income_receipts',
    indexes: [
      { key: { schoolId: 1, id: 1 },            name: 'increc_id', unique: true },
      { key: { schoolId: 1, receiptNumber: 1 }, name: 'increc_number', unique: true },
      { key: { schoolId: 1, invoiceId: 1 },     name: 'increc_invoice' },
      { key: { schoolId: 1, paidAt: -1 },       name: 'increc_paid_at' },
      { key: { schoolId: 1, mpesaCode: 1 },     name: 'increc_mpesa' },
    ],
  },

  /* ── message_attachments ────────────────────────────────────
     The bytes behind a message's document card. This collection holds
     multi-megabyte rows, so a lookup without an index is a collection scan
     over the heaviest documents in the database — the download route asks
     for { schoolId, id } on every click (see routes/messages.js), and
     deleting a message sweeps its attachments by messageId. */
  {
    col: 'message_attachments',
    indexes: [
      { key: { schoolId: 1, id: 1 },        name: 'att_school_id', unique: true, sparse: true },
      { key: { schoolId: 1, messageId: 1 }, name: 'att_message' },
    ],
  },

  /* ── academic_config ────────────────────────────────────────
     One document per school — already indexed by schoolId via _model() base schema.
     Extra: id field */
  {
    col: 'academic_config',
    indexes: [
      { key: { schoolId: 1 }, name: 'aconfig_school', unique: true, sparse: true },
    ],
  },

  /* ── departments ────────────────────────────────────────────
     Primary: list departments for a school */
  {
    col: 'departments',
    indexes: [
      { key: { schoolId: 1, order: 1, name: 1 }, name: 'dept_school_order' },
      { key: { schoolId: 1, code: 1 },            name: 'dept_school_code', unique: true, sparse: true },
      { key: { id: 1 },                            name: 'dept_id', unique: true, sparse: true },
    ],
  },

  /* ── subjects ────────────────────────────────────────────────
     Primary: list subjects per department; secondary: by section */
  {
    col: 'subjects',
    indexes: [
      { key: { schoolId: 1, departmentId: 1, order: 1 }, name: 'sub_dept_order' },
      { key: { schoolId: 1, code: 1 },                   name: 'sub_school_code', unique: true, sparse: true },
      { key: { schoolId: 1, sections: 1 },               name: 'sub_school_sections' },
      { key: { id: 1 },                                  name: 'sub_id', unique: true, sparse: true },
    ],
  },

  /* ── student_subjects ──────────────────────────────────────
     Primary: list students in a subject (enrollment slide-over)
     Secondary: list subjects per student (timetable / grade filter)
     Unique: prevent duplicate enrollments */
  {
    col: 'student_subjects',
    indexes: [
      { key: { schoolId: 1, subjectId: 1, studentId: 1 }, name: 'ss_sub_student', unique: true, sparse: true },
      { key: { schoolId: 1, studentId: 1 },               name: 'ss_student' },
      { key: { schoolId: 1, subjectId: 1 },               name: 'ss_subject' },
      { key: { id: 1 },                                   name: 'ss_id', unique: true, sparse: true },
    ],
  },

  /* ── attendance ─────────────────────────────────────────────
     Primary: count present/absent for report card attendance summary */
  {
    col: 'attendance',
    indexes: [
      { key: { schoolId: 1, studentId: 1, termId: 1, status: 1 },  name: 'att_student_term_status' },
      { key: { schoolId: 1, classId: 1, date: 1 },                  name: 'att_class_date' },
      // Student portal dashboard's date-range attendance read.
      { key: { schoolId: 1, studentId: 1, date: 1 },                name: 'att_student_date' },
    ],
  },

  /* ── library_books ──────────────────────────────────────────
     Primary: catalogue list by school; text search on title/author/isbn */
  {
    col: 'library_books',
    indexes: [
      { key: { schoolId: 1, title: 1 },     name: 'lb_school_title' },
      { key: { schoolId: 1, category: 1 },  name: 'lb_school_category' },
      { key: { schoolId: 1, isbn: 1 },      name: 'lb_school_isbn', sparse: true },
      { key: { id: 1 },                     name: 'lb_id', unique: true, sparse: true },
    ],
  },

  /* ── library_loans ──────────────────────────────────────────
     Primary: active loans per borrower; secondary: all loans for a book */
  {
    col: 'library_loans',
    indexes: [
      { key: { schoolId: 1, borrowerId: 1, status: 1 },    name: 'll_borrower_status' },
      { key: { schoolId: 1, bookId: 1, status: 1 },         name: 'll_book_status' },
      { key: { schoolId: 1, status: 1, dueDate: 1 },        name: 'll_status_due' },
      { key: { id: 1 },                                     name: 'll_id', unique: true, sparse: true },
    ],
  },

  /* ── transport_routes ───────────────────────────────────────
     Primary: list routes for a school */
  {
    col: 'transport_routes',
    indexes: [
      { key: { schoolId: 1, name: 1 },  name: 'tr_school_name' },
      { key: { id: 1 },                 name: 'tr_id', unique: true, sparse: true },
    ],
  },

  /* ── transport_assignments ──────────────────────────────────
     Primary: assignments per route; secondary: per student */
  {
    col: 'transport_assignments',
    indexes: [
      { key: { schoolId: 1, routeId: 1, status: 1 },    name: 'ta_route_status' },
      { key: { schoolId: 1, studentId: 1, status: 1 },  name: 'ta_student_status' },
      { key: { id: 1 },                                  name: 'ta_id', unique: true, sparse: true },
    ],
  },

  /* ── transport_vehicles / transport_drivers ─────────────────
     The fleet and the drivers. A registration is unique per school (the route
     enforces it too — the index is what makes that hold under a double-click),
     and both collections are listed by name/status and resolved by id when a
     route points at one. */
  {
    col: 'transport_vehicles',
    indexes: [
      { key: { schoolId: 1, registration: 1 }, name: 'tv_school_reg', unique: true, sparse: true },
      { key: { schoolId: 1, status: 1 },       name: 'tv_school_status' },
      { key: { id: 1 },                        name: 'tv_id', unique: true, sparse: true },
    ],
  },
  {
    col: 'transport_drivers',
    indexes: [
      { key: { schoolId: 1, name: 1 },   name: 'td_school_name' },
      { key: { schoolId: 1, status: 1 }, name: 'td_school_status' },
      { key: { id: 1 },                  name: 'td_id', unique: true, sparse: true },
    ],
  },

  /* ── activity_enrolments (extra-curricular billing reads active rows per school) ── */
  {
    col: 'activity_enrolments',
    indexes: [
      { key: { schoolId: 1, status: 1 },                 name: 'ae_school_status' },
      { key: { schoolId: 1, studentId: 1, activityId: 1 }, name: 'ae_student_activity' },
      { key: { id: 1 },                                  name: 'ae_id', unique: true, sparse: true },
    ],
  },

  /* ── hostels ────────────────────────────────────────────────
     Primary: list hostels for a school */
  {
    col: 'hostels',
    indexes: [
      { key: { schoolId: 1, name: 1 },    name: 'h_school_name' },
      { key: { schoolId: 1, gender: 1 },  name: 'h_school_gender' },
      { key: { id: 1 },                   name: 'h_id', unique: true, sparse: true },
    ],
  },

  /* ── hostel_rooms ───────────────────────────────────────────
     Primary: list rooms within a hostel; unique room number per hostel.
     IMPORTANT: this is 'hostel_rooms' — NOT 'rooms' (owned by timetable). */
  {
    col: 'hostel_rooms',
    indexes: [
      { key: { schoolId: 1, hostelId: 1, roomNumber: 1 },  name: 'hr_hostel_room', unique: true, sparse: true },
      { key: { schoolId: 1, hostelId: 1 },                 name: 'hr_hostel' },
      { key: { id: 1 },                                    name: 'hr_id', unique: true, sparse: true },
    ],
  },

  /* ── hostel_assignments ─────────────────────────────────────
     Primary: active assignments per room; secondary: per student */
  {
    col: 'hostel_assignments',
    indexes: [
      { key: { schoolId: 1, roomId: 1, status: 1 },     name: 'ha_room_status' },
      { key: { schoolId: 1, studentId: 1, status: 1 },  name: 'ha_student_status' },
      { key: { schoolId: 1, hostelId: 1, status: 1 },   name: 'ha_hostel_status' },
      { key: { id: 1 },                                  name: 'ha_id', unique: true, sparse: true },
    ],
  },

  /* ── syllabus_topics ─────────────────────────────────────────
     Shared curriculum per subject per school per academic year.
     Primary: list topics for a subject/year.
     Note: topics are shared — all teachers of a subject see the same list. */
  {
    col: 'syllabus_topics',
    indexes: [
      { key: { schoolId: 1, subjectId: 1, academicYear: 1, order: 1 },  name: 'st_school_sub_year_order' },
      // Student portal dashboard reads topics by class and sorts by order.
      { key: { schoolId: 1, classId: 1, order: 1, createdAt: 1 },       name: 'st_school_class_order' },
      { key: { id: 1 },                                                  name: 'st_id', unique: true, sparse: true },
    ],
  },

  /* ── lesson_coverage ─────────────────────────────────────────
     Per-teacher per-class coverage records.
     Primary: coverage for a class-subject pair.
     Unique: prevent duplicate coverage for same class+subject+topic+subtopic.
     Note: co-teachers sharing a class see the same coverage pool. */
  /* ── mpesa_transactions ─────────────────────────────────────
     Primary: STK callback lookup by Safaricom's checkoutRequestId.
     Secondary: school + status + date for transaction listing. */
  {
    col: 'mpesa_transactions',
    indexes: [
      { key: { checkoutRequestId: 1 }, name: 'mpesa_checkout_id',    unique: true, sparse: true },
      { key: { schoolId: 1, status: 1, createdAt: -1 }, name: 'mpesa_school_status' },
      { key: { schoolId: 1, invoiceId: 1 },             name: 'mpesa_invoice' },
      { key: { id: 1 },                                  name: 'mpesa_id', unique: true, sparse: true },
    ],
  },

  /* ── billing_snapshots ───────────────────────────────────────
     Platform subscription invoices (one per school per term).
     Primary lookup: school + year + term (unique per billing period). */
  {
    col: 'billing_snapshots',
    indexes: [
      { key: { schoolId: 1, academicYear: 1, term: 1 }, name: 'bs_school_year_term', unique: true },
      { key: { schoolId: 1, status: 1 },                name: 'bs_school_status' },
      { key: { status: 1, generatedAt: -1 },             name: 'bs_status_date' },
      { key: { id: 1 },                                  name: 'bs_id', unique: true },
    ],
  },

  /* ── referral program ─────────────────────────────────────
     Code and email are the two public lookup keys and must be unique:
     the unique index is the final authority behind createPartner()'s
     retry loop. The hub token is stored only as a SHA-256 hash, and its
     unique index stops two partners colliding. Conversions are one per
     school (a school converts once), and the reward-status index serves
     the console's "what is still payable" query. */
  {
    col: 'referral_partners',
    indexes: [
      { key: { code: 1 },         name: 'referral_code_unique',  unique: true },
      { key: { email: 1 },        name: 'referral_email_unique', unique: true },
      { key: { hubTokenHash: 1 }, name: 'referral_hub_token',    unique: true, sparse: true },
      { key: { status: 1, createdAt: -1 }, name: 'referral_status_created' },
    ],
  },
  {
    col: 'referral_conversions',
    indexes: [
      { key: { schoolId: 1 },              name: 'referral_school_unique', unique: true },
      { key: { partnerId: 1, createdAt: -1 }, name: 'referral_partner_created' },
      { key: { rewardStatus: 1, createdAt: -1 }, name: 'referral_reward_status' },
      { key: { payoutRequestId: 1 },        name: 'referral_conversion_request', sparse: true },
      { key: { id: 1 },                    name: 'referral_conv_id', unique: true, sparse: true },
    ],
  },
  {
    col: 'referral_payout_requests',
    indexes: [
      { key: { id: 1 },                    name: 'referral_request_id', unique: true, sparse: true },
      { key: { partnerId: 1, createdAt: -1 }, name: 'referral_request_partner' },
      { key: { status: 1, requestedAt: 1 }, name: 'referral_request_status' },
      // One open request per partner: a second concurrent request gets
      // E11000 instead of locking the same conversions twice.
      { key: { partnerId: 1 },             name: 'referral_one_open_request', unique: true, partialFilterExpression: { status: 'requested' } },
    ],
  },

  {
    col: 'medical_visits',
    indexes: [
      { key: { schoolId: 1, date: -1, createdAt: -1 },  name: 'mv_school_date' },
      { key: { schoolId: 1, studentId: 1, date: -1 },   name: 'mv_school_student_date' },
    ],
  },
  {
    col: 'lesson_coverage',
    indexes: [
      { key: { schoolId: 1, classId: 1, subjectId: 1, academicYear: 1, topicId: 1, subtopicId: 1 }, name: 'lc_class_sub_year_topic', sparse: true },
      { key: { schoolId: 1, teacherId: 1, academicYear: 1 },           name: 'lc_teacher_year' },
      { key: { schoolId: 1, classId: 1, subjectId: 1, academicYear: 1 }, name: 'lc_class_sub_year' },
      { key: { id: 1 },                                                 name: 'lc_id', unique: true, sparse: true },
    ],
  },

  /* ── assignments (2026-11) ──────────────────────────────────
     Native assignments. Primary: a teacher's list is class+subject,
     sorted by due date. Secondary: the student/parent portals read a
     class's published work. */
  {
    col: 'assignments',
    indexes: [
      { key: { schoolId: 1, classId: 1, subjectId: 1, createdAt: -1 }, name: 'asg_class_sub_created' },
      { key: { schoolId: 1, classId: 1, status: 1, dueDate: 1 },        name: 'asg_class_status_due' },
      { key: { schoolId: 1, teacherId: 1, createdAt: -1 },              name: 'asg_teacher_created' },
      // Partial, not sparse: native assignments may carry null gc fields,
      // and sparse still indexes explicit nulls. Only real GC ids collide.
      {
        key: { schoolId: 1, gcCourseId: 1, gcCourseWorkId: 1 },
        name: 'asg_gc_coursework',
        unique: true,
        partialFilterExpression: { gcCourseWorkId: { $type: 'string' } },
      },
      { key: { id: 1 },                                                  name: 'asg_id', unique: true, sparse: true },
    ],
  },

  /* ── assignment_submissions (2026-11) ───────────────────────
     One row per (assignment, student, attempt). The unique key is what
     makes a double submit idempotent; the assignmentId+status key feeds
     the roster and the submitted/graded counters. */
  {
    col: 'assignment_submissions',
    indexes: [
      { key: { schoolId: 1, assignmentId: 1, studentId: 1, attemptNo: 1 }, name: 'asub_assignment_student_attempt', unique: true },
      { key: { schoolId: 1, assignmentId: 1, status: 1 },                  name: 'asub_assignment_status' },
      { key: { schoolId: 1, studentId: 1, createdAt: -1 },                 name: 'asub_student_created' },
      { key: { id: 1 },                                                    name: 'asub_id', unique: true, sparse: true },
    ],
  },

  /* ── assignment_sync_exceptions (2026-11) ───────────────────
     A grade that could not reach the Markbook, kept visible instead of
     vanishing into a console warning. Unresolved rows drive the
     "Review exceptions" panel. */
  {
    col: 'assignment_sync_exceptions',
    indexes: [
      { key: { schoolId: 1, resolvedAt: 1, createdAt: -1 }, name: 'asex_school_open_created' },
      { key: { schoolId: 1, assignmentId: 1, studentId: 1 }, name: 'asex_assignment_student' },
      { key: { id: 1 },                                       name: 'asex_id', unique: true, sparse: true },
    ],
  },

  /* ── assignment_attachments (2026-11) ───────────────────────
     Metadata only; bytes live in S3 or server/uploads. The student
     submission references these ids so access can be checked per file. */
  {
    col: 'assignment_attachments',
    indexes: [
      { key: { schoolId: 1, assignmentId: 1, studentId: 1 }, name: 'aatt_assignment_student' },
      { key: { schoolId: 1, key: 1 },                          name: 'aatt_key' },
      { key: { id: 1 },                                         name: 'aatt_id', unique: true, sparse: true },
    ],
  },

  /* ── assignment_question_bank (2026-11) ─────────────────────
     Reusable questions a teacher can pull into a quiz. Embedded questions
     stay on the assignment so a later bank edit cannot rewrite history. */
  {
    col: 'assignment_question_bank',
    indexes: [
      { key: { schoolId: 1, subjectId: 1, createdAt: -1 }, name: 'aqb_subject_created' },
      { key: { id: 1 },                                     name: 'aqb_id', unique: true, sparse: true },
    ],
  },

  /* ── assessment_schedule ───────────────────────────────────
     Reminders reads every schedule for a school, optionally narrowed by
     academic year. Had no explicit index at all. */
  {
    col: 'assessment_schedule',
    indexes: [
      { key: { schoolId: 1, academicYearId: 1 }, name: 'as_school_year' },
      { key: { id: 1 },                          name: 'as_id', unique: true, sparse: true },
    ],
  },

  /* ── teaching_assignments ──────────────────────────────────
     Reminders, class scope and elective checks all filter by teacher or
     by class+subject. Relied on a generic schoolId-only index. */
  {
    col: 'teaching_assignments',
    indexes: [
      { key: { schoolId: 1, teacherId: 1 },                name: 'ta_school_teacher' },
      { key: { schoolId: 1, classId: 1, subjectId: 1 },    name: 'ta_school_class_subject' },
      { key: { id: 1 },                                   name: 'ta_id', unique: true, sparse: true },
    ],
  },

  /* ── assessment_marks ───────────────────────────────────────
     High-volume CA marks collection (replaces legacy grades for new CA system).
     Primary: mark entry grid loads by class+subject+term simultaneously.
     Secondary: report card aggregation per student.
     Tertiary: lock guard $or query uses isLocked. */
  {
    col: 'assessment_marks',
    indexes: [
      { key: { schoolId: 1, classId: 1, subjectId: 1, termNumber: 1 }, name: 'am_class_sub_term' },
      { key: { schoolId: 1, studentId: 1, termNumber: 1 },             name: 'am_student_term' },
      { key: { schoolId: 1, academicYearId: 1, isPublished: 1 },       name: 'am_year_published' },
      { key: { schoolId: 1, isLocked: 1 },                             name: 'am_locked', sparse: true },
      { key: { id: 1 },                                                 name: 'am_id', unique: true, sparse: true },
      // Past-results import (v5.278.0): undo finds a batch's marks by this.
      { key: { schoolId: 1, importBatchId: 1 },                         name: 'am_import_batch', sparse: true },
    ],
  },

  /* ── marks_set_aside (v5.319.0) ─────────────────────────────
     Marks of students no longer enrolled in the subject
     (utils/subject-enrolment.js). Read when a student is enrolled. */
  {
    col: 'marks_set_aside',
    indexes: [
      { key: { schoolId: 1, subjectId: 1, studentId: 1 }, name: 'msa_sub_student' },
      { key: { id: 1 },                                    name: 'msa_id', unique: true, sparse: true },
    ],
  },

  /* ── student_class_history (v5.278.0) ───────────────────────
     One row per student per academic year: the class they were in.
     Written by promotion and the past-results import. */
  {
    col: 'student_class_history',
    indexes: [
      { key: { schoolId: 1, studentId: 1, academicYearId: 1 }, name: 'sch_student_year', unique: true },
      { key: { schoolId: 1, academicYearId: 1, classId: 1 },   name: 'sch_year_class' },
      { key: { id: 1 },                                         name: 'sch_id', unique: true, sparse: true },
    ],
  },

  /* ── indicator_definitions (2026-10-19) ─────────────────────
     Kindergarten/competency indicators, teacher-authored per
     class+subject+term — not a static admin-template field, since
     indicators vary with whatever content was actually taught that
     term. Primary: the Markbook loads/manages this list by exactly
     that key every time it opens a subject. */
  {
    col: 'indicator_definitions',
    indexes: [
      { key: { schoolId: 1, classId: 1, subjectId: 1, termNumber: 1 }, name: 'indef_class_sub_term' },
      // Markbook list: same key plus cycle/year, returned in display order.
      { key: { schoolId: 1, classId: 1, subjectId: 1, termNumber: 1, cycle: 1, academicYearId: 1, order: 1, createdAt: 1 }, name: 'indef_markbook_list' },
      { key: { id: 1 },                                                 name: 'indef_id', unique: true, sparse: true },
    ],
  },

  /* ── assessment_config ──────────────────────────────────────
     One config doc per school (academicYearId: null = global config).
     Queried by { schoolId, academicYearId } on every mark operation. */
  {
    col: 'assessment_config',
    indexes: [
      { key: { schoolId: 1, academicYearId: 1 }, name: 'acfg_school_year', unique: true, sparse: true },
      { key: { id: 1 },                          name: 'acfg_id', unique: true, sparse: true },
    ],
  },

  /* ── grade_boundaries ───────────────────────────────────────
     Grading scale docs. Primary lookup: default scale for school.
     Secondary: list all scales for school (admin config page). */
  {
    col: 'grade_boundaries',
    indexes: [
      { key: { schoolId: 1, isDefault: 1 }, name: 'gb_school_default', sparse: true },
      { key: { schoolId: 1 },               name: 'gb_school' },
      { key: { id: 1 },                     name: 'gb_id', unique: true, sparse: true },
    ],
  },

  /* ── report_card_templates (RC11) ─────────────────────────────
     Registry + resolution chain metadata only (no layout content —
     see server/routes/report-card-templates.js header). Same shape
     as grade_boundaries' own indexes: primary lookup is resolveTemplate()'s
     {schoolId, sectionId, isDefault} / {schoolId, isDefault} pair. */
  {
    col: 'report_card_templates',
    indexes: [
      { key: { schoolId: 1, sectionId: 1, isDefault: 1 }, name: 'rct_school_section_default', sparse: true },
      { key: { schoolId: 1, isDefault: 1 },               name: 'rct_school_default', sparse: true },
      { key: { id: 1 },                                   name: 'rct_id', unique: true, sparse: true },
    ],
  },

  /* ── mark_submissions ───────────────────────────────────────
     Approval workflow. Unique composite = one submission per
     class/subject/term/type/instance combination.
     List view filtered by status for admin review queue. */
  {
    col: 'mark_submissions',
    indexes: [
      { key: { schoolId: 1, classId: 1, subjectId: 1, termNumber: 1, assessmentType: 1, instance: 1 }, name: 'mksub_composite', unique: true, sparse: true },
      { key: { schoolId: 1, status: 1, createdAt: -1 }, name: 'mksub_status_date' },
      { key: { id: 1 },                                  name: 'mksub_id', unique: true, sparse: true },
    ],
  },

  /* ── exam_series ────────────────────────────────────────────
     Named groupings of formal exams. Filtered by status and term. */
  {
    col: 'exam_series',
    indexes: [
      { key: { schoolId: 1, status: 1 },  name: 'exs_school_status' },
      { key: { schoolId: 1, termId: 1 },  name: 'exs_school_term', sparse: true },
      { key: { id: 1 },                   name: 'exs_id', unique: true, sparse: true },
    ],
  },

  /* ── comment_banks ──────────────────────────────────────────
     Pre-written remark templates. Filtered by category and subject. */
  {
    col: 'comment_banks',
    indexes: [
      { key: { schoolId: 1, category: 1 },  name: 'cb_school_category' },
      { key: { schoolId: 1, subjectId: 1 }, name: 'cb_school_subject', sparse: true },
      { key: { id: 1 },                     name: 'cb_id', unique: true, sparse: true },
    ],
  },

  /* ── growth_* ───────────────────────────────────────────────
     All growth portfolio collections share the same access pattern:
     list/count by schoolId + studentId, used by the profile summary
     and individual record pages. */
  {
    col: 'growth_projects',
    indexes: [
      { key: { schoolId: 1, studentId: 1, createdAt: -1 }, name: 'gp_student_date' },
      { key: { id: 1 },                                    name: 'gp_id', unique: true, sparse: true },
    ],
  },
  {
    col: 'growth_leadership',
    indexes: [
      { key: { schoolId: 1, studentId: 1, createdAt: -1 }, name: 'gl_student_date' },
      { key: { id: 1 },                                    name: 'gl_id', unique: true, sparse: true },
    ],
  },
  {
    col: 'growth_activities',
    indexes: [
      { key: { schoolId: 1, studentId: 1, createdAt: -1 }, name: 'ga_student_date' },
      { key: { id: 1 },                                    name: 'ga_id', unique: true, sparse: true },
    ],
  },
  {
    col: 'growth_service',
    indexes: [
      { key: { schoolId: 1, studentId: 1, createdAt: -1 }, name: 'gs_student_date' },
      { key: { id: 1 },                                    name: 'gs_id', unique: true, sparse: true },
    ],
  },
  {
    col: 'growth_awards',
    indexes: [
      { key: { schoolId: 1, studentId: 1, createdAt: -1 }, name: 'gaw_student_date' },
      { key: { id: 1 },                                    name: 'gaw_id', unique: true, sparse: true },
    ],
  },
  {
    col: 'growth_recommendations',
    indexes: [
      { key: { schoolId: 1, studentId: 1, createdAt: -1 }, name: 'gr_student_date' },
      { key: { id: 1 },                                    name: 'gr_id', unique: true, sparse: true },
    ],
  },
  {
    col: 'growth_aspirations',
    indexes: [
      // One aspirations doc per student; profile summary does a findOne by schoolId+studentId
      { key: { schoolId: 1, studentId: 1 }, name: 'gasp_student', unique: true, sparse: true },
      { key: { id: 1 },                     name: 'gasp_id', unique: true, sparse: true },
    ],
  },

  /* ── elearning_* ────────────────────────────────────────────
     elearning_tokens: looked up by userId (no schoolId in _getToken helper).
     elearning_course_links: unique per school+gcCourseId (Google Classroom course).
     elearning_coursework_links: callback uses gcCourseId+gcCourseWorkId (no schoolId).
     elearning_sessions: listed by school+date; Zoom webhook lookup by zoomMeetingId. */
  {
    col: 'elearning_tokens',
    indexes: [
      { key: { userId: 1 },   name: 'elt_user',   unique: true, sparse: true },
      { key: { schoolId: 1 }, name: 'elt_school' },
    ],
  },
  {
    col: 'elearning_course_links',
    indexes: [
      { key: { schoolId: 1, gcCourseId: 1 }, name: 'elcl_school_course', unique: true, sparse: true },
      { key: { id: 1 },                      name: 'elcl_id', unique: true, sparse: true },
    ],
  },
  {
    col: 'elearning_coursework_links',
    indexes: [
      // Webhook callback has only gcCourseId + gcCourseWorkId — no schoolId available at that point
      { key: { gcCourseId: 1, gcCourseWorkId: 1 }, name: 'elcwl_course_work', unique: true, sparse: true },
      { key: { schoolId: 1 },                       name: 'elcwl_school' },
    ],
  },
  {
    col: 'elearning_sessions',
    indexes: [
      { key: { schoolId: 1, scheduledAt: -1 }, name: 'els_school_date' },
      { key: { schoolId: 1, teacherId: 1 },    name: 'els_teacher' },
      { key: { zoomMeetingId: 1 },             name: 'els_zoom', sparse: true },
      { key: { id: 1 },                        name: 'els_id', unique: true, sparse: true },
    ],
  },

  /* ── queue_jobs (C11 Phase 1 / ADR-0006) ────────────────────
     Platform-level (no schoolId — not every job is school-scoped, e.g.
     platform-operator security alerts). Primary query: the worker's
     due-job claim (status + nextAttemptAt). */
  {
    col: 'queue_jobs',
    indexes: [
      { key: { status: 1, nextAttemptAt: 1 }, name: 'qj_status_next' },
      { key: { type: 1, createdAt: -1 },      name: 'qj_type_created' },
      { key: { id: 1 },                       name: 'qj_id', unique: true, sparse: true },
      { key: { dedupeKey: 1 },                name: 'qj_dedupe', unique: true, sparse: true },
      { key: { status: 1, updatedAt: 1 },     name: 'qj_lease' },
    ],
  },

  /* ── organizations (Phase A · C1) ───────────────────────────
     Platform/org-level (no schoolId). One org per customer; 1:1 with a
     school today, one-to-many once multi-school activates.
     provisionedFromSchoolId is the 1:1 provenance key used by the
     provisioning migration for interruption-safe upserts. */
  {
    col: 'organizations',
    indexes: [
      { key: { id: 1 },                      name: 'org_id',               unique: true, sparse: true },
      { key: { slug: 1 },                    name: 'org_slug',             unique: true, sparse: true },
      { key: { provisionedFromSchoolId: 1 }, name: 'org_provisioned_from', unique: true, sparse: true },
    ],
  },

  /* ── schools (Phase A · C2, slug uniqueness added for the org-shared-
     slug feature) ─────────────────────────────────────────────
     schools was previously unindexed here (relied on _id). The
     organizationId FK is sparse, since it is null until a school is
     provisioned — non-unique, one org may own many schools. `slug` is
     newly indexed here too: platform.js's POST /schools always checked
     uniqueness via a `findOne` before insert, but with no DB-level
     constraint backing it, two concurrent requests could both pass that
     check before either insert lands (TOCTOU). This closes that race —
     app-level checks in platform.js remain the primary UX (they return a
     clean 409 with a message; a raw duplicate-key error is the backstop,
     not the normal path). Sparse because system/seed schools may
     legitimately lack a slug. */
  {
    col: 'schools',
    indexes: [
      { key: { organizationId: 1 }, name: 'schools_org', sparse: true },
      { key: { slug: 1 },           name: 'schools_slug', unique: true, sparse: true },
      { key: { customDomain: 1 },   name: 'schools_custom_domain', sparse: true },
      { key: { referralPartnerId: 1 }, name: 'schools_referral_partner', sparse: true },
    ],
  },

  /* ── memberships (Phase 1 · C7) ─────────────────────────────
     Platform/org-level shadow collection — records who has access to
     which school(s). NON-AUTHORITATIVE: auth.js/rbac.js/scopeMiddleware
     still read role straight off the JWT; nothing reads this collection
     yet. {userId,schoolId} is the real-world invariant and the
     idempotency key used by provision-memberships.js's upsert. */
  {
    col: 'memberships',
    indexes: [
      { key: { id: 1 },                  name: 'mem_id',          unique: true, sparse: true },
      { key: { userId: 1, schoolId: 1 }, name: 'mem_user_school', unique: true },
      { key: { schoolId: 1 },            name: 'mem_school' },
      { key: { orgId: 1 },               name: 'mem_org', sparse: true },
      { key: { userId: 1 },              name: 'mem_user' },
    ],
  },

  /* ── entitlements (C3) ───────────────────────────────────────
     Platform-level registry of per-school capability grants, independent
     of plan tier (PLATFORM_ARCHITECTURE_EVOLUTION_v1.md §8: "plans and
     features must never be coupled"). Consulted by plan.js's
     planGate() as an additive override (ADR-0004, C10) — only checked
     when plan tier alone would deny a feature. {schoolId,key} is the
     idempotency key: granting an already-revoked key re-activates the
     same doc rather than duplicating it, preserving the audit trail. */
  {
    col: 'entitlements',
    indexes: [
      { key: { id: 1 },               name: 'ent_id',          unique: true, sparse: true },
      { key: { schoolId: 1, key: 1 }, name: 'ent_school_key',  unique: true },
      { key: { schoolId: 1 },         name: 'ent_school' },
    ],
  },

  /* ── identities (C8/MR-001 Phase 0 · shadow) ──────────────────
     Platform/org-level. Owns credentials only (passwordHash, MFA) per
     ADR-0003 — NOT YET CONSULTED by auth.js; `users.password` remains
     the sole credential source until the Dual-write/Cutover phases.
     `users` is NOT restructured — this collection is purely additive,
     linked via a new `users.identityId` FK (added at the application
     layer). Originally looked up FROM a resolved identity only — the
     reverse-direction query (given an identityId, which schools can it
     log into) is now real, backing school-switching and org-first login
     (`users_identity_school`, users block above).
     {orgId,email} partial-unique (not sparse — a collision_pending
     identity has email:null, which the partial filter, not sparse,
     correctly excludes from the uniqueness constraint, mirroring the
     existing users_school_email_str idiom at the top of this file). */
  {
    col: 'identities',
    indexes: [
      { key: { id: 1 },              name: 'idt_id',            unique: true, sparse: true },
      { key: { orgId: 1, email: 1 }, name: 'idt_org_email',     unique: true, partialFilterExpression: { email: { $type: 'string' } } },
      { key: { collisionKey: 1 },    name: 'idt_collision_key', unique: true, partialFilterExpression: { status: 'collision_pending' } },
      { key: { orgId: 1 },           name: 'idt_org' },
    ],
  },

  /* ── workflow_configs (Governance Spec §0) ─────────────────────
     School-authored, school-scoped approval chains — e.g. leave
     approval, marks-unlock. Same tenant-isolation posture as
     role_permissions. One doc per {schoolId, workflowKey}; steps[]
     store only stable references (roleKey/users.id), never a copied
     display name — see GOVERNANCE_WORKFLOW_SPECIFICATION_v1.md §0. */
  {
    col: 'workflow_configs',
    indexes: [
      { key: { id: 1 },                    name: 'wfc_id',              unique: true, sparse: true },
      { key: { schoolId: 1, workflowKey: 1 }, name: 'wfc_school_key',   unique: true },
    ],
  },

  /* ── payroll / staff_documents / leave_requests (HR & Payroll
     Architectural Review, Payroll Phase 1 §1) ────────────────────
     Previously had NO index blocks at all — found during the review.
     `payroll`'s unique index backs the exact upsert key POST /payroll
     already relies on ({schoolId,staffId,payPeriod}, hr.js) — that
     upsert was previously enforced only by application logic, with no
     DB-level backstop against a race creating two records for the same
     staff member/period (contrast with billing_snapshots, which already
     has this unique index for its equivalent key). */
  {
    col: 'payroll',
    indexes: [
      { key: { id: 1 },                                     name: 'pay_id',                 unique: true, sparse: true },
      { key: { schoolId: 1, staffId: 1, payPeriod: 1 },      name: 'pay_school_staff_period', unique: true },
      { key: { schoolId: 1, payPeriod: 1 },                  name: 'pay_school_period' },
    ],
  },
  {
    col: 'staff_documents',
    indexes: [
      { key: { id: 1 },                    name: 'sdoc_id',           unique: true, sparse: true },
      { key: { schoolId: 1, staffId: 1 },  name: 'sdoc_school_staff' },
    ],
  },
  /* Staff Performance & Development (v5.357.0): role, department, contract and manager changes. */
  {
    col: 'staff_role_history',
    indexes: [
      { key: { id: 1 },                                   name: 'srh_id', unique: true, sparse: true },
      { key: { schoolId: 1, staffId: 1, changedAt: -1 },  name: 'srh_school_staff_changed' },
    ],
  },
  /* Expectations and growth (v5.358.0). One draft and one published version of each set. */
  ...['perf_objectives', 'staff_plans', 'staff_checkins', 'staff_recognition'].map(col => ({
    col,
    indexes: [
      { key: { id: 1 },                     name: `${col}_id`, unique: true, sparse: true },
      { key: { schoolId: 1, staffId: 1 },   name: `${col}_school_staff` },
    ],
  })),
  {
    col: 'perf_frameworks',
    indexes: [
      { key: { id: 1 },                           name: 'perf_fw_id', unique: true, sparse: true },
      { key: { schoolId: 1, key: 1, version: 1 }, name: 'perf_fw_school_key_version', unique: true },
    ],
  },
  {
    col: 'leave_requests',
    indexes: [
      { key: { id: 1 },                    name: 'lr_id',             unique: true, sparse: true },
      { key: { schoolId: 1, staffId: 1 },  name: 'lr_school_staff' },
      { key: { schoolId: 1, status: 1 },   name: 'lr_school_status' },
    ],
  },
  /* ── payroll_config (Payroll Phase 1, Step 4) ───────────────────
     One doc per school — allowance/deduction type catalogues +
     payroll policy defaults. Same shape/cardinality as
     academic_config, one level up in this same block. */
  {
    col: 'payroll_config',
    indexes: [
      { key: { schoolId: 1 }, name: 'pc_school', unique: true },
    ],
  },
  /* ── payroll_history (Payroll Phase 1, Step 7) ───────────────────
     Written only when an admin edits a locked confirmed/paid payroll
     record — preserves the pre-edit snapshot (mirrors report_card_
     snapshots' supersede-never-delete discipline, scoped to this one
     case). {schoolId,payrollId} backs GET /payroll-history's filter;
     {schoolId,staffId} backs the same list filtered per-employee. */
  {
    col: 'payroll_history',
    indexes: [
      { key: { id: 1 },                      name: 'payh_id',              unique: true, sparse: true },
      { key: { schoolId: 1, payrollId: 1 },  name: 'payh_school_payroll' },
      { key: { schoolId: 1, staffId: 1 },    name: 'payh_school_staff' },
    ],
  },

  /* ── behaviour_points_resets (Governance Spec §2) ──────────────
     One doc per manual reset. Never touches behaviour_incidents —
     /incidents/summary's live aggregation reads the most recent
     reset's date as the floor for the current running total. */
  {
    col: 'behaviour_points_resets',
    indexes: [
      { key: { id: 1 },                  name: 'bpr_id',          unique: true, sparse: true },
      { key: { schoolId: 1, resetAt: -1 }, name: 'bpr_school_date' },
    ],
  },

  /* ── resources / resource_groups (Governance Spec §5) ──────────
     Shared-links repository, multi-dimensional visibility. */
  {
    col: 'resources',
    indexes: [
      { key: { id: 1 },                 name: 'res_id',       unique: true, sparse: true },
      { key: { schoolId: 1, createdAt: -1 }, name: 'res_school_date' },
      { key: { schoolId: 1, category: 1 }, name: 'res_school_category' },
    ],
  },
  {
    col: 'resource_groups',
    indexes: [
      { key: { id: 1 },       name: 'resgrp_id',     unique: true, sparse: true },
      { key: { schoolId: 1 }, name: 'resgrp_school' },
      { key: { schoolId: 1, memberUserIds: 1 }, name: 'resgrp_school_member' },
    ],
  },

  /* ── notification_digests ──────────────────────────────────────
     A school configures an event's email to send as a daily digest
     instead of immediately (notif-settings.js's getFrequency()) —
     each occurrence lands here instead of triggering an email right
     away; notification-digest-cron.js groups by {schoolId,userId}
     once a day and sends one combined email, then clears the rows. */
  {
    col: 'notification_digests',
    indexes: [
      { key: { id: 1 },                          name: 'ndig_id', unique: true, sparse: true },
      { key: { schoolId: 1, userId: 1, createdAt: 1 }, name: 'ndig_school_user_date' },
    ],
  },

  /* ── content_shares (report sharing — Phase 1) ────────────────
     Shareable report/achievement/wrapped links. Primary query:
     resolvePublicShare() looks up by tokenHash ALONE, with no
     schoolId — an intentional public-by-design lookup, the same
     ADR-0001 §4 exception class as report-cards' /verify/:reportId
     (the token is globally unique, so a single-argument query is
     safe). The index is UNIQUE so two shares can never collide on a
     token, sparse for the same reason every `id` index here is
     sparse. Secondary: listMine by school+creator; TTL on expiresAt
     so an expired link is removed rather than merely rejected.
     revokeShare writes revokedAt (soft revoke) while the link is
     live; resolvePublicShare rejects on revokedAt OR expiresAt. The
     expiresAt TTL then removes the share and its card bytes — the
     durable record is the share.created audit entry, not the row. */
  {
    col: 'content_shares',
    indexes: [
      { key: { tokenHash: 1 },                                name: 'share_token_hash',  unique: true, sparse: true },
      { key: { schoolId: 1, createdBy: 1, createdAt: -1 },     name: 'share_mine' },
      { key: { expiresAt: 1 },                                 name: 'share_expiry_ttl',  expireAfterSeconds: 0 },
    ],
  },

  /* ── share_cards (report sharing — Phase 1) ────────────────────
     The PNG captured client-side (≤400 KB) lives in Mongo for the
     MVP (plan §4.2). Read once per public view by shareId; TTL on
     expiresAt mirrors content_shares so the card bytes die with the
     link instead of outliving it. */
  {
    col: 'share_cards',
    indexes: [
      { key: { shareId: 1 },  name: 'sharecard_share' },
      { key: { expiresAt: 1 }, name: 'sharecard_expiry_ttl', expireAfterSeconds: 0 },
    ],
  },

  /* ── wrapped_snapshots (Wrapped — Phase 2) ─────────────────────
     One cached deck per {school, period type, year, term, audience,
     subject} — getOrBuild() reads by exactly that key, so it is
     UNIQUE: two concurrent first-fetches must not both compute and
     insert a deck for the same subject/period. A year-scoped deck
     carries termId:null (one year deck per subject, not one per
     term-of-that-year). generatedAt backs staleness rebuilds; notifiedAt
     (reset to null on every rebuild, claimed atomically by
     notifyWrappedReady) is the once-only marker for wrapped_ready. */
  {
    col: 'wrapped_snapshots',
    indexes: [
      { key: { schoolId: 1, periodType: 1, academicYearId: 1, termId: 1, audience: 1, subjectId: 1 }, name: 'wrap_lookup', unique: true },
      { key: { schoolId: 1, generatedAt: -1 }, name: 'wrap_recent' },
    ],
  },

  /* ── Recruitment (v5.318.0) ────────────────────────────────────
     Vacancies are listed newest-first per school and resolved publicly
     by their token (unique per school so a token can never address two
     vacancies). Applications are always read per vacancy, sorted by
     match score; the UNIQUE {schoolId,vacancyId,email} index is the race
     backstop behind the route's own friendly duplicate check. Resume
     bytes live in their own collection, one file per application. */
  {
    col: 'job_vacancies',
    indexes: [
      { key: { schoolId: 1, status: 1, createdAt: -1 }, name: 'jobvac_school_status' },
      { key: { schoolId: 1, publicToken: 1 },           name: 'jobvac_school_token', unique: true, sparse: true },
      { key: { id: 1 },                                 name: 'jobvac_id', unique: true, sparse: true },
    ],
  },
  {
    col: 'job_applications',
    indexes: [
      { key: { schoolId: 1, vacancyId: 1, email: 1 },                 name: 'jobapp_vacancy_email', unique: true, partialFilterExpression: { email: { $type: 'string' } } },
      { key: { schoolId: 1, vacancyId: 1, matchScore: -1, createdAt: -1 }, name: 'jobapp_vacancy_score' },
      { key: { schoolId: 1, id: 1 },                                    name: 'jobapp_school_id', unique: true, sparse: true },
    ],
  },
  {
    col: 'job_application_files',
    indexes: [
      { key: { schoolId: 1, applicationId: 1 }, name: 'jobfile_application', unique: true, sparse: true },
    ],
  },
];

/* ── One-time index migrations ──────────────────────────────────
   Old indexes that must be DROPPED before their replacements can be
   created. MongoDB rejects createIndex when an index with the same
   key pattern exists with different options (error 85), so simply
   redefining an index above is not enough — the stale one wins.

   users_school_email / users_school_username / teachers_school_email:
   were unique+sparse compound indexes. Sparse compound indexes still
   index docs that have ANY of the keys, so every user (all have
   schoolId) was indexed — meaning only one email-less user could
   exist per school. Student portal accounts (no email) and parent
   accounts (no username) hit E11000 from the second one onward.
   Replaced by partial indexes that only apply to string values.     */
const DROP_INDEXES = [
  { col: 'users',    name: 'users_school_email' },
  { col: 'users',    name: 'users_school_username' },
  { col: 'teachers', name: 'teachers_school_email' },
  // Earlier bell schedule design: one schedule per (school, section). Replaced by the indexes below.
  { col: 'bell_schedules', name: 'bs_school_section' },
  // Pre-`cycle` design: one draft-comment doc per {schoolId,studentId,
  // termNumber}, full stop. Replaced by rcdc_student_term_cycle above —
  // see that block's own comment for why this HAD to be a drop, not an
  // in-place edit of the same index name.
  { col: 'report_card_draft_comments', name: 'rcdc_student_term' },
  // v5.280.0: one row per academic year too (rcdc_student_term_cycle_year).
  { col: 'report_card_draft_comments', name: 'rcdc_student_term_cycle' },
  // Messages inbox was keyed on `recipientId`, a field the route stopped
  // writing when it moved to the `recipients` array. Replaced by
  // messages_recipients_date; dropping it removes a write-amplification tax
  // on every message insert for an index nothing can use.
  { col: 'messages', name: 'messages_inbox' },
  // mobile_devices: an older unique variant of {schoolId,userId} would
  // 500 a user's second device. Drop the old name; the non-unique
  // replacement is mobiledev_school_user_v2 (same key, new name) so
  // createIndex() cannot silently no-op against the old definition.
  { col: 'mobile_devices', name: 'mobiledev_school_user' },
  // The first auth-hot-path index was sparse but not unique. Concurrent first
  // failures could still insert duplicate rows, so replace it after dedupe.
  { col: 'login_failures', name: 'loginfail_key' },
  // v5.329.0: unique+sparse on (idempotencyKey, schoolId) still indexed every
  // row, so a school's second Paybill payment (no key) was refused and lost.
  { col: 'mpesa_transactions', name: 'mpesatxn_idem' },
];

async function _dedupeLoginFailures() {
  const collection = _model('login_failures').collection;
  const duplicates = await collection.aggregate([
    { $sort: { updatedAt: -1 } },
    { $group: {
      _id: '$key',
      keep: { $first: '$_id' },
      ids: { $push: '$_id' },
      count: { $sum: 1 },
    } },
    { $match: { count: { $gt: 1 } } },
  ]).toArray();
  for (const group of duplicates) {
    await collection.deleteMany({ _id: { $in: group.ids, $ne: group.keep } });
  }
  return duplicates.length;
}

/* Reviewer reconciliation F2: the C2B unique partial index
   (schoolId, mpesaReceiptNumber) type:'c2b' is the race backstop for the
   mpesa.js confirmation handler. Legacy rows can predate it with
   duplicate receipt numbers, which would make createIndex fail with
   11000 and leave the guarantee silently absent. Dedupe first, keeping
   the OLDEST row per key (the delivery the reconciled Payments row
   references). Same shape as _dedupeLoginFailures above. */
async function _dedupeC2bReceipts() {
  const collection = _model('mpesa_transactions').collection;
  const duplicates = await collection.aggregate([
    { $match: { type: 'c2b' } },
    { $sort: { createdAt: 1 } },
    { $group: {
      _id: { schoolId: '$schoolId', mpesaReceiptNumber: '$mpesaReceiptNumber' },
      keep:  { $first: '$_id' },
      ids:   { $push: '$_id' },
      count: { $sum: 1 },
    } },
    { $match: { count: { $gt: 1 } } },
  ]).toArray();
  for (const group of duplicates) {
    const doomed = group.ids.filter(id => String(id) !== String(group.keep));
    console.log(`[DB] _dedupeC2bReceipts: deleting ${doomed.length} duplicate C2B transaction row(s) for ${JSON.stringify(group._id)}: ${doomed.slice(0, 100).join(', ')}${doomed.length > 100 ? ' ...' : ''}`);
    await collection.deleteMany({ _id: { $in: group.ids, $ne: group.keep } });
  }
  return duplicates.length;
}

/**
 * Create all defined indexes.
 * Safe to call on every startup — MongoDB ignores already-existing indexes.
 * Logs each collection's result and any errors (non-fatal).
 */
async function ensureIndexes() {
  const results = { created: 0, skipped: 0, errors: [] };

  if (!isConnected()) {
    console.warn('[DB] Skipping index creation — no MongoDB connection (MONGODB_URI not set).');
    return results;
  }

  try {
    const deduped = await _dedupeLoginFailures();
    if (deduped) console.log(`[DB] Deduplicated ${deduped} login failure key(s) before unique-index creation.`);
  } catch (err) {
    results.errors.push({ col: 'login_failures', name: 'dedupe', message: err.message });
  }

  try {
    const dedupedC2b = await _dedupeC2bReceipts();
    if (dedupedC2b) console.log(`[DB] Deduplicated ${dedupedC2b} duplicate C2B receipt row(s) before unique-index creation.`);
  } catch (err) {
    results.errors.push({ col: 'mpesa_transactions', name: 'dedupe-c2b', message: err.message });
  }

  // Drop superseded indexes first — ignore "index not found" (already migrated)
  for (const { col, name } of DROP_INDEXES) {
    try {
      await _model(col).collection.dropIndex(name);
      console.log(`[DB] Dropped superseded index ${col}.${name}`);
    } catch (err) {
      // 27 = IndexNotFound — already dropped on a previous startup; anything else is logged
      // 26 = NamespaceNotFound (fresh DB), 27 = IndexNotFound (already dropped)
      // - both mean "nothing to drop"; anything else is logged (PR59 review).
      if (err.code !== 26 && err.code !== 27 && !/index not found/i.test(err.message || '')) {
        results.errors.push({ col, name: `drop:${name}`, message: err.message });
      }
    }
  }

  for (const { col, indexes } of INDEXES) {
    try {
      const model = _model(col);      for (const { key, name, unique = false, sparse = false, partialFilterExpression, collation, expireAfterSeconds } of indexes) {
        try {
          const opts = { name, unique, background: true };
          if (expireAfterSeconds !== undefined) opts.expireAfterSeconds = expireAfterSeconds;
          // sparse and partialFilterExpression are mutually exclusive in MongoDB
          if (partialFilterExpression) opts.partialFilterExpression = partialFilterExpression;
          else if (sparse)             opts.sparse = true;
          // A collation on the index makes the stored keys case-folded, so a
          // query that passes the SAME collation can use it for a
          // case-insensitive lookup. A query without it cannot - which is
          // why the platform console's email search now passes it too.
          if (collation) opts.collation = collation;

          await model.collection.createIndex(key, opts);
          results.created++;
        } catch (err) {
          // Code 85 = IndexOptionsConflict, 86 = IndexKeySpecsConflict — already exists with different options
          // Code 11000 = duplicate key — not relevant here
          if (err.code === 85 || err.code === 86) {
            results.skipped++;  // index exists — no action needed
          } else if (unique && err.code === 11000) {
            /* Reviewer reconciliation F2: a unique index that fails on
               duplicates means the guarantee is NOT in place - say so
               loudly instead of burying it in the summary warnings. */
            console.error(`[DB] !! Unique index ${col}.${name} FAILED on duplicate keys: ${err.message}`);
            results.errors.push({ col, name, message: `${err.message} — unique guarantee NOT in place` });
          } else {
            results.errors.push({ col, name, message: err.message });
          }
        }
      }
    } catch (err) {
      results.errors.push({ col, name: '_model', message: err.message });
    }
  }

  if (results.errors.length) {
    console.warn(`[DB] Index creation: ${results.created} created, ${results.skipped} skipped, ${results.errors.length} error(s):`);
    results.errors.forEach(e => console.warn(`  ✗ ${e.col}.${e.name}: ${e.message}`));
  } else {
    console.log(`[DB] Indexes: ${results.created} created / confirmed, ${results.skipped} skipped.`);
  }

  return results;
}

// INDEXES/DROP_INDEXES also exported (read-only, for tests) — the
// 2026-11 audit that caught rcdc_student_term's missing `cycle` found
// this file had zero test coverage at all, which is exactly how a
// same-named index silently skipping its own migration slipped through.
module.exports = { ensureIndexes, INDEXES, DROP_INDEXES };
