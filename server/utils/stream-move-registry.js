/* ============================================================
   Moving a stream to its own class: what every collection holds
   (v5.307.0). Read by utils/stream-class-move.js.

   Every collection the server uses is in exactly ONE list below.
   __tests__/stream-move-registry.test.js fails when a new collection is
   in none of them, so a new module cannot be forgotten.

   A collection in NO_LINK, or in no list at all (an old or new one found
   only in the database), is still searched for the class's and stream's
   ids before every move. If one is found there the move is refused: the
   tool never leaves a record behind that it does not understand.
   ============================================================ */
'use strict';

/* One row per student. The row goes where the student goes.
   date: what tells its year when it has no academicYearId. */
const STUDENT_ROWS = Object.freeze({
  attendance:                 { label: 'Register entries', date: 'date', fields: 'studentId classId className streamId streamName date period subjectId academicYearId createdAt' },
  indicator_marks:            { label: 'Indicator marks', fields: 'id studentId classId streamId subjectId indicatorId termNumber cycle academicYearId createdAt' },
  assessment_marks:           { label: 'Markbook marks', fields: 'studentId classId className streamId streamName subjectId termNumber assessmentType instance academicYearId createdAt' },
  marks_set_aside:            { label: 'Marks set aside', fields: 'id studentId classId className streamId streamName subjectId indicatorId termNumber assessmentType instance cycle academicYearId createdAt' },
  student_subjects:           { label: 'Subject enrolments', current: true },
  report_card_draft_comments: { label: 'Report card comments', fields: 'studentId classId className streamId streamName termNumber cycle academicYearId createdAt' },
  report_card_snapshots:      { label: 'Published report cards', date: 'publishedAt' },
  weekly_snapshots:           { label: 'Weekly snapshots', date: 'weekStart', fields: 'studentId classId className streamId streamName weekStart academicYearId createdAt' },
  behaviour_incidents:        { label: 'Behaviour records', date: 'date' },
  medical_visits:             { label: 'Clinic visits', date: 'date' },
  student_class_history:      { label: 'Class history', fields: 'studentId classId className streamId streamName academicYearId createdAt' },
  assignment_submissions:     { label: 'Homework submissions', fields: 'studentId classId className streamId streamName academicYearId createdAt' },
  grades:                     { label: 'Grades' },
  exam_results:               { label: 'Exam results' },
});

/* One row per stream, or per whole class when it has no streamId.
   whole: what happens to a whole-class row (see stream-class-move.js). */
const STREAM_ROWS = Object.freeze({
  teaching_assignments: { label: 'Teacher assignments', whole: 'ask', current: true },
  timetable:            { label: 'Timetable lessons', whole: 'timetable', current: true },
  timetable_published:  { label: 'Published timetable lessons', whole: 'timetable', current: true },
  lesson_plans:         { label: 'Lesson plans', whole: 'owner', date: 'date' },
  lesson_coverage:      { label: 'Topics covered', whole: 'owner', date: 'coveredAt' },
  assignments:          { label: 'Homework', whole: 'block' },
  mark_submissions:     { label: 'Mark submissions', whole: 'submission' },
});

/* Settings of the class the new class also needs. */
const CLASS_ROWS = Object.freeze({
  class_subjects:           { label: 'Curriculum subjects' },
  indicator_definitions:    { label: 'Indicators' },
  syllabus_topics:          { label: 'Syllabus topics' },
  report_card_cycle_labels: { label: 'Report card labels' },
});

/* Lists of classes: the new class is added wherever the old one is. */
const CLASS_LISTS = Object.freeze({
  bell_schedules:    { label: 'Bell schedules', field: 'classIds', exclusive: true },
  rc_templates:      { label: 'Report card templates', field: 'classIds', exclusive: true },
  exam_series:       { label: 'Exam series', field: 'classIds' },
  fee_structures:    { label: 'Fee structures', field: 'classIds' },
  library_books:     { label: 'Library books', field: 'classIds' },
  resources:         { label: 'Shared resources', field: 'visibility.classIds' },
  council_elections: { label: 'Council elections', field: 'eligibleClassIds' },
});

/* Only the class's NAME, kept beside the student. */
const STUDENT_LABELS = Object.freeze({
  hostel_assignments:    { label: 'Hostel places', field: 'studentClass' },
  transport_assignments: { label: 'Transport places', field: 'studentClass' },
  council_memberships:   { label: 'Council members', field: 'className' },
});

/* Handled one by one in stream-class-move.js. */
const SPECIAL = Object.freeze({
  classes: 'the class itself', streams: 'the stream itself', students: 'the children',
  teachers: 'form class', rooms: 'home room of a stream', admissions: 'applications for this stream',
  exams: 'set for a whole class: refused, cannot be split', substitutions: 'cover lessons still to come: refused',
  publish_batches: 'a publish that is running: refused. Finished ones are history',
  timetable_generation_runs: 'a generated timetable holding this stream can no longer be applied or undone',
  subject_rules: 'a rule matched by class id: refused when only the old class matches',
});

/* A record of what happened at the time. It keeps naming the class it
   happened in, so it is neither changed nor searched. */
const HISTORY = Object.freeze({
  stream_moves: 'this tool\'s own record', stream_move_items: 'this tool\'s restore copy',
  audit_logs: 'audit trail', audit_log: 'audit trail', mark_audit_log: 'audit trail', assessment_audit_log: 'audit trail', security_events: 'audit trail',
  attendance_conflicts: 'both registers as they were when they disagreed',
  past_result_imports: 'import log', timetable_versions: 'version list (its lessons are in timetable_published)',
  notifications: 'already sent', notification_digests: 'already written', messages: 'already sent', email_failures: 'delivery log',
  smart_alert_state: 'alert already sent', smart_reminder_runs: 'reminder already sent', birthday_sent: 'already sent',
  queue_jobs: 'jobs hold record ids, not classes', council_cases: 'class named when the case was raised',
  backup_logs: 'backup log', behaviour_appeals: 'belongs to its incident',
  /* Derived, regenerable recap caches (wrapped decks per period/audience). They
     name the class as it was when the deck was built, but they are computed
     output, not source data: never rewritten on a move (a stale deck simply
     regenerates), and never a reason to refuse one. */
  wrapped_snapshots: 'derived recap cache for a period (regenerable)',
  content_shares: 'share links name the class as it was when minted (TTL-bounded)',
});

/* Files, with the link on another record. Not searched: large. */
const FILES = Object.freeze({
  user_photos: 'photos', message_attachments: 'files', assignment_attachments: 'files', staff_documents: 'files',
  share_cards: 'files', job_application_files: 'files',
});

/* No class or stream id today. Still searched before every move. */
const NO_LINK = Object.freeze([
  'academic_config', 'academic_years', 'activities', 'activity_enrolments', 'announcements', 'app_migrations', 'assessment_config',
  'assessment_schedule', 'assignment_question_bank', 'assignment_sync_exceptions', 'attendance_records', 'behaviour_categories',
  'behaviour_points_resets', 'billing_snapshots', 'child_link_codes', 'comment_banks', 'council_candidates', 'council_counters',
  'council_votes', 'custom_roles', 'demo_requests', 'departments', 'discount_policies', 'elearning_course_links',
  'elearning_coursework_links', 'elearning_sessions', 'elearning_tokens', 'email_quota', 'entitlements', 'events', 'expense_payments', 'expenses', 'fee_config',
  'finance_accounts', 'finance_config', 'finance_customers', 'finance_items', 'finance_statement_lines', 'finance_statements', 'finance_suppliers', 'finance_ticks', 'finance_transfers', 'budgets', 'income_invoices', 'income_receipts',
  'grade_boundaries', 'grade_entries', 'growth_activities', 'growth_aspirations', 'growth_awards', 'growth_leadership',
  'growth_projects', 'growth_recommendations', 'growth_service', 'hostel_rooms', 'hostels', 'identities', 'inventory_categories',
  'inventory_items', 'inventory_requisitions', 'inventory_transactions', 'invoice_reminder_config', 'invoices', 'job_applications',
  'job_vacancies', 'landing_content', 'learner_rates', 'part_time_session_marks', 'part_time_sessions',
  'leave_requests', 'library_config', 'library_loans', 'login_failures', 'memberships', 'message_groups', 'mobile_app_wishlist',
  'mpesa_transactions', 'organizations', 'payments', 'payroll', 'payroll_config', 'payroll_history', 'platform_error_samples',
  'platform_health_samples', 'platform_incidents', 'platform_operators', 'platform_school_day', 'platform_school_hour',
  'platform_settings', 'platform_traffic_day', 'platform_traffic_hour', 'platform_traffic_min', 'platform_user_days',
  'report_card_counters', 'report_card_templates', 'resource_groups', 'resources_config', 'role_permissions', 'schools', 'sections',
  'perf_frameworks', 'perf_objectives', 'staff_checkins', 'staff_plans', 'staff_recognition',
  'sessions', 'staff_role_history', 'subjects', 'system_announcements', 'teacher_availability', 'tickets', 'transport_drivers', 'transport_routes',
  'transport_vehicles', 'users', 'workflow_configs',
]);

/* Plain names for a collection found holding the class when it should not. */
const FOUND_LABELS = Object.freeze({
  elearning_course_links: 'Google Classroom course links', elearning_sessions: 'E-learning sessions', assignment_sync_exceptions: 'Google Classroom sync items',
  events: 'Calendar events', invoices: 'Invoices', message_groups: 'Message groups',
});

const HANDLED = Object.freeze([
  ...Object.keys(STUDENT_ROWS), ...Object.keys(STREAM_ROWS), ...Object.keys(CLASS_ROWS),
  ...Object.keys(CLASS_LISTS), ...Object.keys(STUDENT_LABELS), ...Object.keys(SPECIAL),
]);

/** Searched for a left-over class or stream id before a move. */
const isSearched = (name) => !HANDLED.includes(name) && !HISTORY[name] && !FILES[name] && !name.startsWith('system.');

module.exports = { STUDENT_ROWS, STREAM_ROWS, CLASS_ROWS, CLASS_LISTS, STUDENT_LABELS, SPECIAL, HISTORY, FILES, NO_LINK, FOUND_LABELS, HANDLED, isSearched };
