/* ============================================================
   MODULE REGISTRY — Single source of truth for all system modules.

   This file is the authoritative list of every permissioned module
   in the platform.  Every other place that needs a module list
   (onboard, settings, repairPermissions, R&P UI) imports from here.

   Adding a module:  add one entry below, redeploy — it appears
   automatically in Settings → Roles & Permissions with no other
   changes required anywhere else.

   Removing a module: delete the entry — it disappears from R&P
   and from the auto-sync on next deploy.  Existing stored permissions
   for that key are preserved (harmless orphans) but never checked.

   Structure of each entry:
     key       — matches the key used in role_permissions collection
                  and in the Sidebar's moduleConfig list
     label     — human-readable name shown in R&P UI
     section   — grouping header: 'Academic Management' | 'Student Services' |
                  'Operations' | 'Communication' | 'Analytics' | 'Administration'
     subs      — array of { key, label } defining the checkbox rows in R&P
                 sub.key is stored as `${mod.key}__${sub.key}` in modulePermissions

   Optional nav metadata (present only on entries with their own Sidebar
   nav item — 25 of the 29 entries; analytics/settings and the
   exams/assessment pair have no `navRoute` and are excluded from nav
   generation, exactly matching pre-existing Sidebar behaviour):
     icon        — lucide-react export name (string, not a component — this
                   file is plain Node/CommonJS with no JSX) resolved client-side
                   via client/src/config/moduleNav.js's NAV_ICON_MAP
     navRoute    — the Sidebar route path; entries WITHOUT this field render
                   no nav item at all (or share another entry's, see navGroupKey)
     navLabel    — nav-specific label when it must differ from the R&P `label`
                   (e.g. 'grades'/'Grades & Marks' shows as 'Exams' in the nav);
                   omit when it's identical to `label`
     navOrder    — default nav position (0-based) for schools with no custom
                   moduleConfig order; presentation-only, mirrors the exact
                   order Sidebar.jsx used before this file became the source
     navGroupKey — set on permission-only entries (exams, assessment) that
                   share another entry's single nav item instead of having
                   their own; not yet consumed by any generation code, kept
                   as documentation of the relationship

   See client/src/config/moduleNav.js for how the client turns this into
   the actual Sidebar module list (deriveNavModules()).
   ============================================================ */
'use strict';

const MODULE_REGISTRY = [
  /* ── Academic ─────────────────────────────────────────── */
  { key: 'students', label: 'Students', section: 'Academic Management', icon: 'GraduationCap', navRoute: '/students', navOrder: 0, subs: [
    { key: 'list',    label: 'View Student List', boxes: 'V' },
    { key: 'profile', label: 'View Student Profile', boxes: 'V' },
    { key: 'create',  label: 'Add Student', boxes: 'E' },
    { key: 'edit',    label: 'Edit Student', boxes: 'E' },
    // Relabeled (2026-09) — this key's real effect (DELETE /students/:id)
    // is a soft, reversible deactivation (status: 'inactive'), not a
    // permanent delete; a real school avoided granting it to an
    // Admissions Officer specifically because the OLD label ("Delete
    // Student") read as destructive. Key unchanged (already persisted
    // for every school) — only the label changed.
    { key: 'delete',  label: 'Deactivate Student', boxes: 'D' },
    { key: 'export',  label: 'Export Students (CSV)', boxes: 'V' },
    { key: 'import',  label: 'Import Students (CSV)', boxes: 'E' },
    // The 4 subs below are genuinely distinct, more sensitive capabilities
    // that used to be bundled behind a client-side `role === 'admin' ||
    // 'superadmin'` check with NO Settings equivalent at all — no amount
    // of configuration could ever grant them to another role. Each is now
    // independently grantable, enforced with hasExplicitSubGrant (no
    // coarse-grant fallback): holding students:update (routine editing)
    // or students:delete (deactivate) must NOT silently also unlock
    // these — same reasoning as report-card publishing / mark-submissions
    // review / the Attendance School-Wide Report earlier this session.
    { key: 'promote',         label: 'Promote Students to Next Class', boxes: 'E' },
    // Relabeled (2026-10) — reported directly as hard to find under its
    // old name ("Manage Student Portal Accounts") when looking for the
    // permission behind the "Activate All Portals" button. Also now
    // covers bulk PARENT portal-account creation (students.js's
    // bulk-portal-accounts route), not just the student side — the old
    // label didn't mention parents at all. Key unchanged (already
    // persisted for every school); only the label changed.
    { key: 'portal_accounts', label: 'Activate / Manage Student & Parent Portal Accounts', boxes: 'E' },
    { key: 'duplicates',      label: 'Resolve Duplicate Student Records', boxes: 'D' },
    { key: 'purge',           label: 'Permanently Delete Students', boxes: 'D' },
    // Separate from portal_accounts on purpose (2026-10) — that one gates
    // routine, idempotent account activation (safe to re-run; never
    // touches an already-active account); this gates a genuinely more
    // disruptive action — regenerating EVERY active student's and
    // parent's password in a class at once, logging them all out
    // immediately. Someone trusted to activate missing accounts is not
    // automatically trusted to mass-invalidate a whole class's working
    // passwords. Enforced with hasExplicitSubGrant against
    // students.js's SENSITIVE_FLOOR (admin/superadmin only unconditionally
    // — narrower than portal_accounts's floor, which also includes
    // principal/deputy_principal), matching purge/duplicates/promote's
    // severity rather than portal_accounts's.
    { key: 'reset_passwords', label: 'Bulk Reset Student & Parent Passwords (by Class)', boxes: 'E' },
  ]},
  { key: 'teachers', label: 'Teachers', section: 'Academic Management', icon: 'Users', navRoute: '/teachers', navOrder: 1, subs: [
    { key: 'list',   label: 'View Teacher List', boxes: 'V' },
    { key: 'detail', label: 'View Teacher Profile', boxes: 'V' },
    { key: 'create', label: 'Add Teacher', boxes: 'E' },
    { key: 'edit',   label: 'Edit Teacher', boxes: 'E' },
    { key: 'delete', label: 'Delete Teacher', boxes: 'D' },
    { key: 'export', label: 'Export Teachers (CSV)', boxes: 'V' },
    { key: 'import', label: 'Import Teachers (CSV)', boxes: 'E' },
  ]},
  { key: 'classes', label: 'Classes & Streams', section: 'Academic Management', icon: 'BookOpen', navRoute: '/classes', navLabel: 'Classes', navOrder: 2, subs: [
    { key: 'view',    label: 'View Classes', boxes: 'V' },
    { key: 'create',  label: 'Create Class', boxes: 'E' },
    { key: 'edit',    label: 'Edit Class', boxes: 'E' },
    { key: 'delete',  label: 'Delete Class', boxes: 'D' },
    { key: 'export',  label: 'Export Classes (CSV)', boxes: 'V' },
    { key: 'import',  label: 'Import Classes (CSV)', boxes: 'E' },
    { key: 'section', label: 'Streams: create and edit (D = delete)', boxes: 'ED' },
    // Strict: hasExplicitSubGrant, admin/superadmin floor (routes/streams.js).
    { key: 'move_stream', label: 'Move a Stream to Its Own Class', boxes: 'E' },
  ]},
  { key: 'attendance', label: 'Attendance', section: 'Academic Management', icon: 'CheckSquare', navRoute: '/attendance', navOrder: 4, subs: [
    { key: 'view',   label: 'View Register', boxes: 'V' },
    { key: 'mark',   label: 'Mark and Correct Attendance', boxes: 'E' },
    { key: 'export', label: 'Export / Print Register', boxes: 'V' },
    // Deliberately NOT like the 4 subs above — those are grouped display
    // labels only (attendance.js's routes never check a subKey for them,
    // only the coarse module grant these all union into). This one is the
    // first Attendance sub that's actually independently enforced: server
    // uses hasExplicitSubGrant (no coarse-grant fallback), so checking it
    // is the ONLY way to grant the whole-school report — it is NOT implied
    // by View Register/Mark Attendance the way the other 3 subs are today.
    { key: 'report', label: 'School-Wide Report', boxes: 'V' },
    // Both below use hasExplicitSubGrant (no coarse-grant fallback), same
    // reasoning as 'report' — each reveals cross-class data (absentees'
    // guardian contact details; a same-day present/absent mismatch for a
    // student in classes the caller may not otherwise have access to),
    // not just the caller's own register.
    { key: 'absentees', label: 'View Absent Students & Contact Details', boxes: 'V' },
    { key: 'conflicts', label: 'Attendance Conflicts (Present/Absent Mismatch)', boxes: 'VE' },
    // Strict like the 3 above (hasExplicitSubGrant in scopeEngine.js's
    // resolveAttendanceScope): widens WHICH classes this role/person can
    // see and mark from "their teaching assignments + form-teacher
    // streams" to every class. Never implied by the coarse grant.
    { key: 'all_classes', label: 'All Classes (not just assigned)', boxes: 'VE' },
  ]},
  { key: 'timetable', label: 'Timetable', section: 'Academic Management', icon: 'Calendar', navRoute: '/timetable', navOrder: 3, subs: [
    { key: 'view',          label: 'View Timetable', boxes: 'V' },
    { key: 'rooms',         label: 'Manage Rooms', boxes: 'ED' },
    { key: 'bell_schedule', label: 'Configure Bell Schedule', boxes: 'ED' },
    { key: 'import',        label: 'Import Timetable (CSV)', boxes: 'E' },
    { key: 'export',        label: 'Export Timetable (CSV)', boxes: 'V' },
    // Raised directly: a school's `timetable` coarse grant (view/edit/etc.
    // above ALL union into it) is easy to over-grant by accident — e.g.
    // ticking Edit+Delete on the "View Timetable" row itself, which reads
    // as harmless but actually hands full CRUD via the coarse array every
    // other route in this module falls back to. This sub is hasExplicitSub
    // Grant-gated (no coarse-grant fallback, timetable.js's own
    // timetableManageAccess), so the whole-school admin Scheduling Engine
    // (Class Grid/Teacher View/Institution/Rooms/Cover-Subs, and every
    // create/update/delete route) is reachable ONLY by the real scheduling-
    // admin floor roles by default, or a role this is explicitly granted to
    // — never by an accidental coarse-array over-grant on any OTHER sub-key.
    // Everyone else always gets the separate, already-correctly-self-scoped
    // Portal (their own timetable / their children's / their section's —
    // see GET /timetable/my, /my-children, both deliberately outside this
    // gate).
    { key: 'manage', label: 'Manage Whole-School Timetable (Admin Console)', boxes: 'VED' },
    // Automatic timetable (v5.269.0, routes/timetable-generate.js). Same
    // posture as `manage`: hasExplicitSubGrant-gated, no coarse fallback —
    // replacing a section's draft is never handed out by accident.
    { key: 'generate', label: 'Generate Timetable (automatic; also needs Manage Whole-School Timetable)', boxes: 'E' },
  ]},
  { key: 'subjects', label: 'Subjects', section: 'Academic Management', icon: 'Library', navRoute: '/subjects', navOrder: 7, subs: [
    { key: 'view',   label: 'View Subjects & Departments', boxes: 'V' },
    { key: 'create', label: 'Create Subject / Department', boxes: 'E' },
    { key: 'edit',   label: 'Edit Subjects, Departments, Curriculum and Enrollment', boxes: 'E' },
    { key: 'delete', label: 'Delete Subject', boxes: 'D' },
  ]},
  { key: 'lessons', label: 'Lesson Plan', section: 'Academic Management', icon: 'BookCheck', navRoute: '/lessons', navOrder: 14, subs: [
    // These 4 subs govern BOTH syllabus topics/subtopics (lessons.js's
    // original curriculum-coverage tracker) AND, since 2026-09, real
    // per-lesson lesson-plan documents (lessons.js's /plans routes,
    // Trinitas + Trinity's requested template) — both reuse the same
    // coarse read/create/update/delete actions rather than a second,
    // parallel permission surface, since a role that may author the
    // curriculum outline should also be able to plan lessons against it.
    { key: 'view',     label: 'View Lesson Plans', boxes: 'V' },
    { key: 'create',   label: 'Create Lesson Plan', boxes: 'E' },
    { key: 'edit',     label: 'Edit Lesson Plan', boxes: 'E' },
    { key: 'delete',   label: 'Delete Lesson Plan', boxes: 'D' },
    { key: 'coverage', label: 'Mark (and Unmark) Lesson Coverage', boxes: 'E' },
    // Deliberately NOT covered by the plain 'edit' grant above — enforced
    // with hasExplicitSubGrant (no coarse-grant fallback), same mechanism
    // as hr__workflow: configuring which fields every teacher in the
    // school sees on every future lesson plan is a materially more
    // sensitive, school-wide action than editing one's own lesson plan.
    { key: 'template', label: 'Configure Lesson Plan Template', boxes: 'E' },
    // Also hasExplicitSubGrant-gated, not covered by plain 'create' — a
    // teacher who can create ONE lesson plan through the form doesn't
    // automatically get to bulk-create many at once from an uploaded
    // document (2026-09 lesson-plan import feature). Same admin-floor
    // bypass as 'template' above (this school is mid historical-import
    // project — admin importing on a teacher's behalf is a real case).
    { key: 'import', label: 'Bulk Import Lesson Plans', boxes: 'E' },
    // v5.279.0: rows for things that used to be decided by role name only.
    // Checked strictly (hasExplicitSubGrant): only an explicit tick grants
    // them; the roles that had them before keep them by role.
    { key: 'plans_all', label: 'Manage All Lesson Plans (any teacher)', boxes: 'VED' },
  ]},
  { key: 'grades', label: 'Grades & Marks', section: 'Academic Management', icon: 'FileText', navRoute: '/exams', navLabel: 'Exams', navOrder: 5, subs: [
    /* `card` and `order` (v5.354.0): Settings shows every row of the Exams page in
       one "Exams" card, in the order of its tabs, whichever module the key belongs to.
       `boxes`: the only boxes that do something; the others are neither shown nor saved.
       Keys are unchanged, so what schools have ticked still applies. */
    { key: 'view_grades',      label: 'Markbook: see marks',                                  card: 'exams', order: 4,  boxes: 'V' },
    { key: 'enter_marks',      label: 'Markbook: enter and edit marks (D = delete marks)',    card: 'exams', order: 5,  boxes: 'ED' },
    { key: 'mark_list',        label: 'Mark List: their own classes and subjects',            card: 'exams', order: 6,  boxes: 'V' },
    { key: 'export',           label: 'Mark List: download (CSV)',                            card: 'exams', order: 8,  boxes: 'V' },
    { key: 'mark_submissions', label: 'Review: approve, return, lock and unlock marks',       card: 'exams', order: 9,  boxes: 'E' },
    { key: 'reminders',        label: 'Reminders: see deadlines (E = send reminders to teachers)', card: 'exams', order: 10, boxes: 'VE' },
    { key: 'past_results',     label: 'Past Results: import earlier results',                 card: 'exams', order: 12, boxes: 'E' },
    // Used on the Report Cards settings page.
    { key: 'comment_banks',    label: 'Manage Comment Banks (also needs Settings: Academic setup)', card: 'report_cards', order: 99, boxes: 'ED' },
  ]},
  { key: 'exams', label: 'Exams', section: 'Academic Management', navGroupKey: 'grades', subs: [
    { key: 'view',    label: 'Exams: see the exam list',      card: 'exams', order: 1, boxes: 'V' },
    { key: 'create',  label: 'Exams: create and edit exams',  card: 'exams', order: 2, boxes: 'E' },
    { key: 'delete',  label: 'Exams: cancel or delete exams', card: 'exams', order: 3, boxes: 'D' },
  ]},
  { key: 'assessment', label: 'Assessment Scheduling', section: 'Academic Management', navGroupKey: 'grades', subs: [
    { key: 'kg_templates', label: 'Kindergarten Templates: create, edit and delete', card: 'exams', order: 11, boxes: 'E' },
    { key: 'lock', label: 'Configuration: assessment types, weights, grade scales, schedule and locking', card: 'exams', order: 13, boxes: 'E' },
  ]},
  { key: 'report_cards', label: 'Report Card Settings', section: 'Academic Management', icon: 'FileBarChart2', navRoute: '/report-cards', navLabel: 'Report Cards', navOrder: 6, subs: [
    // Moved here from 'grades' (2026-10-26) — reported directly: a
    // principal given "full access" under Report Cards still couldn't
    // publish, because this row actually lived under the separate
    // Grades & Marks module the whole time, invisible to anyone granting
    // access from the Report Cards side. hasExplicitSubGrant-gated (no
    // coarse-grant fallback) — same posture as every other row that uses
    // this check — so granting broad report_cards access alone still
    // never silently includes this. server/routes/report-cards.js's
    // /publish and /kg/publish now check THIS key, falling back to the
    // legacy 'grades__report_generate' key so no already-granted role
    // (several real ones, across real schools) silently loses publish
    // rights — see that file's own comment for the fallback.
    { key: 'report_generate',    label: 'Generate / Publish Report Cards', boxes: 'E' },
    { key: 'draft_comments',      label: 'Manage Draft Comments', boxes: 'E' },
    { key: 'workflow',            label: 'Configure Approval Workflow', boxes: 'E' },
    { key: 'publication_policy',  label: 'Configure Publication Policy', boxes: 'E' },
    // v5.279.0: rows for things that used to be decided by role name only.
    // Checked strictly (hasExplicitSubGrant): only an explicit tick grants
    // them; the roles that had them before keep them by role.
    { key: 'principal_remark',    label: "Write the Principal's Remark", boxes: 'E' },
    { key: 'unlock_comments',     label: 'Unlock Published Comments', boxes: 'E' },
  ]},
  { key: 'elearning', label: 'eLearning', section: 'Academic Management', icon: 'MonitorPlay', navRoute: '/elearning', navOrder: 15, subs: [
    { key: 'view',   label: 'View Courses & Resources', boxes: 'V' },
    { key: 'create', label: 'Create / Upload Content', boxes: 'E' },
    { key: 'edit',   label: 'Edit, Grade and Delete Assignments; Edit Sessions', boxes: 'E' },
    { key: 'delete', label: 'Delete Courses, Coursework and Sessions', boxes: 'D' },
  ]},

  /* ── Operations ───────────────────────────────────────── */
  { key: 'admissions', label: 'Admissions', section: 'Student Services', icon: 'ClipboardList', navRoute: '/admissions', navOrder: 8, subs: [
    { key: 'view',   label: 'View Pipeline', boxes: 'V' },
    { key: 'create', label: 'Add Applicant', boxes: 'E' },
    { key: 'edit',   label: 'Edit Applicant Details', boxes: 'E' },
    { key: 'move',   label: 'Move Pipeline Stage', boxes: 'E' },
    { key: 'export', label: 'Export Applicants (CSV)', boxes: 'V' },
  ]},
  { key: 'behaviour', label: 'Behaviour (BPS)', section: 'Student Services', icon: 'Scale', navRoute: '/behaviour', navLabel: 'Behaviour', navOrder: 9, subs: [
    { key: 'view',   label: 'View Incidents & BPS', boxes: 'V' },
    { key: 'create', label: 'Record Incident / Award Points', boxes: 'E' },
    { key: 'edit',   label: 'Edit Records; Add and Edit Categories', boxes: 'E' },
    { key: 'delete', label: 'Delete Records and Categories; Reset Points', boxes: 'D' },
    // v5.279.0: rows for things that used to be decided by role name only.
    // Checked strictly (hasExplicitSubGrant): only an explicit tick grants
    // them; the roles that had them before keep them by role.
    { key: 'export', label: 'Export Incident Log (PDF)', boxes: 'V' },
  ]},
  /* Student Council — grievances and suggestions filed by students, triaged
     by elected/appointed council members, overseen by a staff patron.
     Safeguarding cases are staff-only to close (see routes/council.js).
     Granting a non-patron role only "View Cases" gives it the read-only
     staff feed (identities masked, safeguarding excluded); the identity-
     revealing patron console additionally needs a patron role or the
     "Triage" grant. navOrder sits beside Behaviour because both are
     student-services desks. */
  { key: 'council', label: 'Student Council', section: 'Student Services', icon: 'Megaphone', navRoute: '/council', navLabel: 'Student Council', navOrder: 9, subs: [
    { key: 'view',      label: 'View Cases & Council Queue', boxes: 'V' },
    { key: 'manage',    label: 'Triage, Resolve or Escalate Cases', boxes: 'VE' },
    { key: 'elections', label: 'Elections: see them (E = run, vet candidates, close)', boxes: 'VE' },
    { key: 'members',   label: 'Council Members: see them (E = appoint and end seats)', boxes: 'VE' },
  ]},
  { key: 'finance', label: 'Finance', section: 'Operations', icon: 'Wallet', navRoute: '/finance', navOrder: 10, subs: [
    { key: 'invoices',       label: 'View Invoices', boxes: 'V' },
    { key: 'create_invoice', label: 'Create Invoice', boxes: 'E' },
    { key: 'void_invoice',   label: 'Void Invoice', boxes: 'D' },
    { key: 'payments',       label: 'View Payments', boxes: 'V' },
    { key: 'record_payment', label: 'Record Payment', boxes: 'E' },
    { key: 'print',          label: 'Print Receipts / Invoices', boxes: 'V' },
    { key: 'fee_structure',  label: 'Manage Fee Structures', boxes: 'VED' },
    { key: 'import',         label: 'Import Finance Data (CSV)', boxes: 'E' },
    { key: 'mpesa',          label: 'Configure M-Pesa Integration', boxes: 'E' },
    // Explicit grants: a general finance right does NOT cover these (see
    // middleware/explicit-sub.js). Existing roles were given them by the backfill.
    { key: 'term_billing',   label: 'Run Term Billing', boxes: 'VE' },
    { key: 'early_payment',  label: 'Confirm Early Payment', boxes: 'E' },
    { key: 'activities',     label: 'Manage Extra-Curricular Activities & Enrolments', boxes: 'E' },
    // v5.329.0, strict: off for everyone but Admin until ticked. The screen never
    // ticks these by itself, and shows only the boxes that do something.
    { key: 'reverse_payment', label: 'Reverse or Refund Payments', strict: true, boxes: 'E' },
    { key: 'income',         label: 'Income: Extra Invoices, Items, Customers, Other Income', strict: true, boxes: 'VED' },
    { key: 'accounts',       label: 'Money Accounts & Transfers', strict: true, boxes: 'VED' },
    // v5.330.0, strict like the rows above. Approving needs no row: the school's approval rules name the people.
    { key: 'expenses',       label: 'Expenses: Bills, Suppliers, Categories, Payroll Totals', strict: true, boxes: 'VED' },
    { key: 'pay_expenses',   label: 'Record Payments of Expenses', strict: true, boxes: 'E' },
    // v5.331.0, strict too. Reports hold totals of everything in Finance.
    { key: 'budgets',        label: 'Budgets', strict: true, boxes: 'VE' },
    { key: 'reports',        label: 'Finance Reports', strict: true, boxes: 'V' },
  ]},
  { key: 'messages', label: 'Messages', section: 'Communication', icon: 'MessageSquare', navRoute: '/messages', navOrder: 11, subs: [
    { key: 'view',   label: 'View Messages', boxes: 'V' },
    { key: 'send',   label: 'Send Messages', boxes: 'E' },
    { key: 'delete', label: 'Delete Own Messages and Saved Groups', boxes: 'D' },
    // Deliberately NOT covered by 'delete' above (which only ever gated a
    // sender deleting their OWN message) — deleting someone ELSE's message
    // was a second, separate capability that used to be a hardcoded
    // ['superadmin','admin','deputy_principal'] array in both messages.js
    // and MessagesPage.jsx, invisible to Roles & Permissions. Enforced with
    // hasExplicitSubGrant (no coarse-grant fallback), same mechanism as
    // students__promote — holding 'Delete Own Messages' must not silently
    // imply moderation power over everyone else's messages.
    { key: 'moderate', label: 'Delete Any Message (Moderation)', boxes: 'D' },
    // View only, strict, off for everyone until ticked — message-oversight.js.
    { key: 'oversight', label: 'Read All Messages (Oversight)', boxes: 'V' },
  ]},
  { key: 'events', label: 'Events & Calendar', section: 'Communication', icon: 'Calendar', navRoute: '/events', navLabel: 'Events', navOrder: 12, subs: [
    { key: 'view',   label: 'View Events', boxes: 'V' },
    { key: 'create', label: 'Create Event', boxes: 'E' },
    { key: 'edit',   label: 'Edit Event', boxes: 'E' },
    { key: 'delete', label: 'Delete Event', boxes: 'D' },
    { key: 'export', label: 'Export Events (CSV)', boxes: 'V' },
  ]},
  { key: 'hr', label: 'HR & Payroll', section: 'Operations', icon: 'UserCog', navRoute: '/hr', navLabel: 'HR & Staff', navOrder: 13, subs: [
    // 'staff' (View Staff Records) removed 2026-09-29: had zero references
    // anywhere in server or client code. Staff-record visibility is actually
    // gated by the Teachers module's own teachers:read permission
    // (server/routes/teachers.js) — a second toggle over the same data would
    // only create ambiguity about which one governs.
    { key: 'leave_view',     label: 'View Leave Requests', boxes: 'V' },
    { key: 'leave_approve',  label: 'Approve / Reject Leave', boxes: 'E' },
    { key: 'payroll_view',   label: 'View Payroll', boxes: 'VED' },
    { key: 'payroll_export', label: 'Export Payroll (CSV)', boxes: 'V' },
    { key: 'documents',      label: 'Manage Staff Documents', boxes: 'VED' },
    // 'workflow' — Configure Leave/Payroll Approval Workflow. Special-cased
    // in settings.js's _deriveApiPerms (2026-09 fix): hr.js's 4 workflow-
    // config routes check the literal string 'manage_workflow' in the
    // coarse 'hr' array — a genuinely separate, more restrictive grant
    // from general hr:update by design (Governance Spec §0), never
    // reachable from Settings → Roles & Permissions before this sub
    // existed. Deliberately NOT using the standard mod__sub subKey check
    // (rbac('hr', action, 'workflow')) for this one — that mechanism falls
    // back to the coarse module grant when no sub-specific array exists,
    // which would have silently handed every hr:update-holding role
    // workflow-config access the moment this shipped, before any role was
    // individually re-saved. See settings.js's _deriveApiPerms for the
    // exact (narrow, deliberate) special case this sub triggers.
    { key: 'workflow',      label: 'Configure Leave/Payroll Approval Workflow', boxes: 'E' },
    // v5.279.0: rows for things that used to be decided by role name only.
    // Checked strictly (hasExplicitSubGrant): only an explicit tick grants
    // them; the roles that had them before keep them by role.
    { key: 'staff_overview',  label: 'Staff Tab & HR Overview (all staff)', boxes: 'V' },
    { key: 'payroll_release', label: 'Release Payroll (mark paid; edit or delete once confirmed)', boxes: 'ED' },
    // Recruitment (v5.318.0): view the vacancy/applicant pipeline, or manage
    // vacancies, interview rounds and the hire link. The public application
    // page itself needs no permission at all.
    { key: 'recruitment_view',   label: 'View Recruitment (vacancies & applicants)', boxes: 'V' },
    { key: 'recruitment_manage', label: 'Manage Recruitment (vacancies, interviews, hire)', boxes: 'E' },
  ]},
  /* v5.357.0: inside HR, so no menu entry of its own. Listed in Settings only while the
     school has it switched on (GET /settings/modules). Each later part adds its own row. */
  { key: 'staff_performance', label: 'Staff Performance & Development', section: 'Operations', subs: [
    { key: 'structure', label: 'Line Managers, Job Descriptions & Role History', strict: true, boxes: 'VE' },
    { key: 'frameworks', label: 'Role Expectations (write & publish)', strict: true, boxes: 'VE' },
    { key: 'people', label: 'People & Growth (progress; open a record with a reason)', strict: true, boxes: 'V' },
    { key: 'recognition', label: 'Recognition (see all; recognise any colleague)', strict: true, boxes: 'VE' },
  ]},
  { key: 'resources', label: 'Resources', section: 'Communication', icon: 'Link2', navRoute: '/resources', navOrder: 17, subs: [
    { key: 'read',   label: 'View Resources', boxes: 'V' },
    { key: 'create', label: 'Share a Resource', boxes: 'E' },
    { key: 'update', label: 'Edit a Resource', boxes: 'E' },
    { key: 'delete', label: 'Delete a Resource', boxes: 'D' },
  ]},
  { key: 'library', label: 'Library', section: 'Operations', icon: 'BookMarked', navRoute: '/library', navOrder: 16, subs: [
    { key: 'view',     label: 'View Catalogue & Records', boxes: 'V' },
    { key: 'issue',    label: 'Issue / Return Books', boxes: 'E' },
    { key: 'manage',   label: 'Add / Edit Catalogue Items', boxes: 'E' },
    { key: 'delete',   label: 'Delete Catalogue Items', boxes: 'D' },
    { key: 'reports',  label: 'View Library Reports', boxes: 'V' },
  ]},
  { key: 'transport', label: 'Transport', section: 'Operations', icon: 'Bus', navRoute: '/transport', navOrder: 18, subs: [
    { key: 'view',     label: 'View Routes & Vehicles', boxes: 'V' },
    { key: 'manage',   label: 'Add / Edit Routes & Stops', boxes: 'E' },
    { key: 'assign',   label: 'Assign Students to Routes', boxes: 'ED' },
    { key: 'delete',   label: 'Delete Routes / Vehicles', boxes: 'D' },
  ]},
  { key: 'hostel', label: 'Hostel', section: 'Student Services', icon: 'BedDouble', navRoute: '/hostel', navOrder: 19, subs: [
    { key: 'view',     label: 'View Rooms & Allocations', boxes: 'V' },
    { key: 'manage',   label: 'Add / Edit Rooms & Blocks', boxes: 'E' },
    { key: 'assign',   label: 'Assign Students to Rooms', boxes: 'E' },
    { key: 'delete',   label: 'Delete Rooms / Blocks', boxes: 'D' },
  ]},
  { key: 'medical', label: 'Medical Centre', section: 'Student Services', icon: 'HeartPulse', navRoute: '/medical', navOrder: 20, subs: [
    { key: 'view',    label: 'View Clinic Visits', boxes: 'V' },
    { key: 'record',  label: 'Record Clinic Visit', boxes: 'E' },
    { key: 'delete',  label: 'Delete Clinic Visit', boxes: 'D' },
    { key: 'alerts',  label: 'View Medical Alerts (condition flags only, not full profile)', boxes: 'V' },
    { key: 'reports', label: 'View Medical Reports', boxes: 'V' },
    // v5.285.0, utils/medical-access.js: profile and clinic_notes follow View /
    // Record until ticked; settings is strict (an explicit tick, or admin).
    { key: 'profile',      label: 'Student Medical Profile (View / Edit)', boxes: 'VE' },
    { key: 'clinic_notes', label: 'Clinic-only Notes (never shown to parents)', boxes: 'VE' },
    { key: 'settings',     label: 'Medical Centre Settings', boxes: 'E' },
  ]},
  { key: 'inventory', label: 'Inventory', section: 'Operations', icon: 'Boxes', navRoute: '/inventory', navOrder: 21, subs: [
    { key: 'view',        label: 'View Inventory & Categories', boxes: 'V' },
    { key: 'manage',      label: 'Add / Edit Items & Categories', boxes: 'ED' },
    { key: 'transact',    label: 'Record Stock Transactions (Receive/Issue/Return/Adjust)', boxes: 'E' },
    { key: 'requisition', label: 'Raise Requisitions', boxes: 'VE' },
    { key: 'workflow',    label: 'Configure Requisition Approval Workflow', boxes: 'E' },
  ]},

  { key: 'growth_profile', label: 'Growth Profile', section: 'Student Services', icon: 'Sprout', navRoute: '/growth-profile', navOrder: 10, subs: [
    { key: 'view',            label: 'View Growth Profiles', boxes: 'V' },
    { key: 'add_records',     label: 'Add Records (Leadership / Activities / Service / Awards)', boxes: 'E' },
    { key: 'edit_records',    label: 'Edit Own Records', boxes: 'E' },
    { key: 'delete_records',  label: 'Delete Records', boxes: 'D' },
    { key: 'projects',        label: 'Add / Edit Projects', boxes: 'ED' },
    { key: 'recommendations', label: "Recommendations: write, and remove one's own (D = remove anyone's)", boxes: 'ED' },
    { key: 'aspirations',     label: 'Edit Aspirations', boxes: 'VE' },
    { key: 'verify',          label: 'Verify / Approve Records', boxes: 'E' },
  ]},
  { key: 'weekly_snapshot', label: 'Weekly Student Snapshot', section: 'Student Services', icon: 'CalendarCheck', navRoute: '/weekly-snapshot', navOrder: 11, subs: [
    { key: 'view',   label: 'View Weekly Snapshots', boxes: 'V' },
  ]},
  { key: 'reports', label: 'Reports & Analytics', section: 'Analytics', icon: 'TrendingUp', navRoute: '/reports', navOrder: 22, subs: [
    { key: 'view',   label: 'View Reports (Overview Tab)', boxes: 'V' },
    { key: 'export', label: 'Export Reports (CSV)', boxes: 'V' },
    // New 2026-10-25 — split the dashboard's own tabs apart so granting
    // a role the Reports & Analytics module doesn't silently hand it
    // every domain's analytics at once (raised directly: a role should
    // be grantable e.g. Finance analytics without also exposing
    // Behaviour/Attendance data in the same dashboard). Checked with
    // ReportsPage.jsx's own useAuthStore.can('reports','read','<key>'),
    // which falls back to the coarse 'reports' grant only for a role
    // never re-saved since these keys were added — see auth.js's can()
    // comment — so no existing role loses a tab it already had until an
    // admin actually dials it down here. Each tab's underlying DATA is
    // still fetched from, and independently gated by, that domain's own
    // existing endpoint (attendance/finance/behaviour/students) — these
    // rows only control whether the tab appears in THIS dashboard, not a
    // new data boundary; that domain's own rbac('<mod>','read') remains
    // the real backstop.
    { key: 'attendance_analytics', label: 'View Attendance Analytics Tab', boxes: 'V' },
    { key: 'finance_analytics',    label: 'View Finance Analytics Tab', boxes: 'V' },
    { key: 'behaviour_analytics',  label: 'View Behaviour Analytics Tab', boxes: 'V' },
    { key: 'enrollment_analytics', label: 'View Enrollment Analytics Tab', boxes: 'V' },
    // hasExplicitSubGrant-gated (no coarse-grant fallback) — a role or
    // person who already sees Assessment Analytics scoped to their own
    // section/assigned classes (via grades:read + their normal scope
    // level, e.g. section_head's 'section' level) can be additionally
    // granted the WHOLE SCHOOL view here, without touching their base
    // grades access at all. Ticking this ONE row is the only thing that
    // widens it — same posture as timetable__manage's admin console sub.
    // See GET /api/assessment/analytics.
    { key: 'academic_analytics_school_wide', label: 'View Whole-School Assessment Analytics', boxes: 'V' },
    // Raised directly: an exam officer checking mark-entry completeness
    // across every subject had no way to see beyond their own teaching
    // assignments (assessment's own ASSESSMENT_FLOOR_ROLES is narrower
    // than this role's otherwise-unrestricted 'school' scope level).
    // Same posture as academic_analytics_school_wide right above —
    // hasExplicitSubGrant-gated, no coarse-grant fallback, widens only.
    // See GET /api/assessment/mark-list.
    { key: 'mark_list_school_wide', label: 'Mark List: whole school (with the row above)', card: 'exams', order: 7, boxes: 'V' },
  ]},
  { key: 'analytics', label: 'Analytics Dashboard', section: 'Analytics', subs: [
    { key: 'view', label: 'View Leadership Analytics', boxes: 'V' },
    // v5.279.0: rows for things that used to be decided by role name only.
    // Checked strictly (hasExplicitSubGrant): only an explicit tick grants
    // them; the roles that had them before keep them by role.
    { key: 'group', label: 'Group Analytics (all schools in the organisation)', boxes: 'V' },
  ]},

  /* ── System ───────────────────────────────────────────── */
  // One row per Settings section (v5.275.0, direct request 2026-11-16: "have the
  // settings module into sub modules so that I can assign some sections"). Each
  // row is checked by its own routes (rbac('settings', action, '<sub>')), so a
  // role can be given, say, Users or Smart reminders without the rest of
  // Settings. A role never re-saved since a row existed falls back to its coarse
  // 'settings' grant (rbac.js), so nothing changes until an admin edits the role.
  // `permissions` and `audit_log` are strict (hasExplicitSubGrant, no coarse
  // fallback). Subscription/billing stays admin-only and is not listed.
  { key: 'settings', label: 'Settings', section: 'Administration', subs: [
    { key: 'school',            label: 'School (profile, branding, regional, portals, admissions, email/SMTP)' },
    { key: 'academics',         label: 'Academic setup (grading & report settings, report-card templates)' },
    { key: 'users',             label: 'Users & invites (and parent link codes)' },
    { key: 'permissions',       label: 'Manage Roles & Permissions' },
    { key: 'modules',           label: 'Modules (turn modules on/off)' },
    { key: 'notifications',     label: 'Notifications (which alerts are sent, and how)' },
    { key: 'reminders',         label: 'Smart reminders' },
    { key: 'message_templates', label: 'Message templates' },
    { key: 'system',            label: 'View System Info' },
    { key: 'audit_log',         label: 'View Audit Log' },
  ]},
];

/* Convenience: flat list of module keys — used by permission helpers */
const MODULE_KEYS = MODULE_REGISTRY.map(m => m.key);

/* The strict rows of Finance (`strict` above). Ticking one opens
   that row alone: in the module-wide list it counts as 'read' at most, so the
   menu opens. A right to add budgets must not become a right to add invoices
   through a check that falls back to the module. */
const _financeKeys = strict => MODULE_REGISTRY.find(m => m.key === 'finance').subs.filter(s => !!s.strict === strict).map(s => `finance__${s.key}`);
const STRICT_KEYS = new Set(_financeKeys(true));
const ORDINARY_FINANCE_KEYS = _financeKeys(false);
/* Staff Performance rows never count for the module as a whole: only the named row opens anything. */
const moduleActions = (key, actions) => (key.startsWith('staff_performance__') ? [] : STRICT_KEYS.has(key) ? actions.filter(a => a === 'read') : actions);

/* mod__sub -> its boxes, for the ordinary (not strict) rows that show only some. */
const ROW_BOXES = Object.fromEntries(MODULE_REGISTRY.flatMap(m => m.subs.filter(s => s.boxes && (!s.strict || m.key === 'staff_performance')).map(s => [`${m.key}__${s.key}`, s.boxes])));

/* Rows that did nothing anywhere and were taken out of Settings (v5.355.0). */
const RETIRED_ROWS = new Set(['attendance__edit', 'timetable__edit', 'timetable__assignments', 'elearning__enroll', 'admissions__delete', 'weekly_snapshot__manage']);

/* Rows of the Exams card that were retired (exams__lock, grades__create_exam...). Saved roles
   still hold their ticks; nobody can see or untick them, so they count for nothing.
   One exception: routes/report-cards.js still honours the old publishing row
   (_canPublishReportCards), and real roles publish with nothing else. Saving must keep it. */
const EXAM_MODULES = ['exams', 'grades', 'assessment'];
const _examKeys = new Set(MODULE_REGISTRY.filter(m => EXAM_MODULES.includes(m.key)).flatMap(m => m.subs.map(s => `${m.key}__${s.key}`)));
const isRetiredRow = key => RETIRED_ROWS.has(key)
  || (EXAM_MODULES.includes(key.split('__')[0]) && !_examKeys.has(key) && key !== 'grades__report_generate');

module.exports = { ROW_BOXES, isRetiredRow, MODULE_REGISTRY, MODULE_KEYS, STRICT_KEYS, ORDINARY_FINANCE_KEYS, moduleActions };
