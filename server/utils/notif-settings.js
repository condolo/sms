/* ============================================================
   server/utils/notif-settings.js

   Central registry of notification events and helpers for
   checking whether a specific event + channel is enabled
   for a given school.

   Usage in route handlers:
     const notif = require('../utils/notif-settings');
     if (await notif.isEnabled(schoolId, 'new_message', 'email')) {
       await email.sendMessageNotification({ ... });
     }
   ============================================================ */
const { _model } = require('./model');

/* ── Canonical event registry ─────────────────────────────────
   Each event:
     label      — human-readable name
     desc       — short description shown in settings UI
     group      — UI grouping
     audience   — which roles typically receive this
     channels   — which channels have defaults
     alwaysOn   — if true: cannot be disabled (security/critical)
     implemented — if false: shown as "Coming soon" in UI
─────────────────────────────────────────────────────────────── */
const EVENT_REGISTRY = {
  /* ── Communication ──────────────────────────────────────── */
  new_message: {
    label:       'New Message',
    desc:        'When a user receives a direct message',
    group:       'communication',
    audience:    ['staff', 'parents'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  announcement: {
    label:       'School Announcement',
    desc:        'When a school-wide announcement is posted',
    group:       'communication',
    audience:    ['staff', 'parents', 'students'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  /* Sent by utils/smart-reminders.js, weekly, to whoever still has not opened
     an announcement from the last seven days. Deliberately separate from
     `announcement` itself: the first delivery and the follow-up are different
     decisions, and a school may want one without the other. */
  notice_unread: {
    label:       'Notice Not Opened',
    desc:        'Weekly nudge to anyone who has not opened an announcement posted in the last week',
    group:       'communication',
    audience:    ['staff', 'parents', 'students'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  /* Sent by utils/change-alerts.js when a route\'s departure, arrival or stops move. */
  transport_route_change: {
    label:       'Transport Route Changed',
    desc:        'Sent to the guardians of students on a bus route when its times or stops change',
    group:       'communication',
    audience:    ['parents'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },

  /* ── Academic ────────────────────────────────────────────── */
  assessment_reminder: {
    label:       'Assessment Reminder',
    desc:        'Reminder for upcoming or overdue teacher assessments',
    group:       'academic',
    audience:    ['staff'],
    channels:    { email: true, inApp: false },
    implemented: true,
  },
  report_published: {
    label:       'Report Cards Published',
    desc:        'When report cards are released for a term',
    group:       'academic',
    audience:    ['parents', 'students'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  weekly_snapshot_ready: {
    label:       'Weekly Student Snapshot Ready',
    desc:        "When a student's weekly digest (topics, assignments, attendance, behaviour, and more) is generated",
    group:       'academic',
    audience:    ['parents', 'students'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  exam_results: {
    label:       'Exam Results Released',
    desc:        'When exam results are published for a class',
    group:       'academic',
    audience:    ['parents', 'students'],
    channels:    { email: true, inApp: true },
    // No sender since the Exams → Results retirement (v5.168.0). Disabled in
    // Settings until a publish path exists again; kept so saved preferences
    // still resolve.
    implemented: false,
  },
  /* Sent by utils/smart-reminders.js — 7 days out and again the day before.
     A separate event from exam_results on purpose: one is a date, the other
     is a grade, and a school may want to say "your exam is tomorrow" while
     still publishing marks without an email. */
  exam_upcoming: {
    label:       'Exam Coming Up',
    desc:        'Sent to students and guardians a week before a scheduled exam, and again the day before',
    group:       'academic',
    audience:    ['parents', 'students'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  /* Sent by utils/change-alerts.js the moment a slot is edited. */
  timetable_change: {
    label:       'Timetable Changed',
    desc:        'Sent to a class\'s guardians — and the incoming teacher — when a lesson\'s day, period, time, room or teacher changes',
    group:       'academic',
    audience:    ['parents', 'students', 'staff'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  report_comment_step: {
    label:       'Report Comment Ready For You',
    desc:        'Sent to the next approver in a school\'s report-level remark chain (RC8) once the previous step writes their remark',
    group:       'academic',
    audience:    ['staff'],
    channels:    { email: false, inApp: true },
    implemented: true,
  },

  /* ── Finance ─────────────────────────────────────────────── */
  invoice_created: {
    label:       'Invoice Generated',
    desc:        'When a new fee invoice is created for a student',
    group:       'finance',
    audience:    ['parents'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  payment_received: {
    label:       'Payment Received',
    desc:        'Payment receipt sent after a fee payment is recorded',
    group:       'finance',
    audience:    ['parents'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  invoice_due_soon: {
    label:       'Fee Due Soon Reminder',
    desc:        'Reminder sent before a fee invoice\'s due date (schedule set in Finance → Fee Settings)',
    group:       'finance',
    audience:    ['parents'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  /* Staff-facing counterpart to invoice_due_soon (utils/smart-reminders.js):
     the office hears the count and the total two days before the date. */
  fee_deadline_staff: {
    label:       'Fees Falling Due (Office)',
    desc:        'Sent to finance, admin and principal staff two days before invoices fall due, with the amount still owing',
    group:       'finance',
    audience:    ['staff'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  invoice_overdue: {
    label:       'Overdue Invoice Reminder',
    desc:        'Reminder for unpaid invoices due today or past due (schedule set in Finance → Fee Settings)',
    group:       'finance',
    audience:    ['parents'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },

  /* ── Attendance ──────────────────────────────────────────── */
  absence_alert: {
    label:       'Absence Alert',
    desc:        'Sent to parents when a student is marked absent',
    group:       'attendance',
    audience:    ['parents'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  attendance_summary: {
    label:       'Daily Attendance Summary',
    desc:        'End-of-day attendance summary report for administrators',
    group:       'attendance',
    audience:    ['staff'],
    channels:    { email: false, inApp: true },
    implemented: true,
  },
  attendance_absentee_alert: {
    label:       'Student Marked Absent (Staff Alert)',
    desc:        'Sent to the assigned Absentee Alert Recipient (see Attendance → Settings) whenever a student is marked absent — real-time, per absence, not the end-of-day summary above',
    group:       'attendance',
    audience:    ['staff'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  attendance_conflict: {
    label:       'Attendance Conflict Flagged',
    desc:        'Sent to the assigned Attendance Conflict Resolver when a student is marked both present and absent on the same day',
    group:       'attendance',
    audience:    ['staff'],
    channels:    { email: false, inApp: true },
    implemented: true,
  },
  /* Sent by utils/smart-reminders.js at 15:00 school time, and as an office
     rollup after 16:00. Distinct from attendance_summary ("what happened") —
     this one is "what nobody recorded". */
  class_register_missing: {
    label:       'Register Not Marked',
    desc:        'Sent to a teacher when today\'s classes still have no register, then to the office after 16:00',
    group:       'attendance',
    audience:    ['staff'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  /* Weekly, from utils/smart-reminders.js: the form teacher hears about the
     children who stopped turning up or started collecting incidents. */
  at_risk_student: {
    label:       'Student Needs a Check-in',
    desc:        'Weekly note to a form teacher about students with repeated absences or incidents in the last seven days',
    group:       'attendance',
    audience:    ['staff'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },

  /* ── Smart alerts (threshold-driven) ───────────────────── */
  attendance_risk: {
    label:       'Attendance Below 80%',
    desc:        'Daily check: a child whose attendance falls below 80% for the period',
    group:       'attendance',
    audience:    ['parents'],
    channels:    { email: false, inApp: true, push: true },
    implemented: true,
  },

  /* ── Behaviour ───────────────────────────────────────────── */
  behaviour_incident: {
    label:       'Student Wellbeing & Behaviour Record',
    desc:        'Sent to parents/guardians when a behaviour incident is recorded for their child',
    group:       'behaviour',
    audience:    ['parents'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },

  /* ── Student Council ─────────────────────────────────────── */
  /* Every update on a filed case (reply, status, staff note). Students
     receive these through the in-app inbox first; email is optional. */
  council_case_update: {
    label:       'Student Council Case Update',
    desc:        'Sent to a student when their council case is replied to or its status changes',
    group:       'council',
    audience:    ['students'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },
  /* A safeguarding disclosure. Always on �� a school cannot silence the one
     notification that must reach an adult. */
  council_safety_alert: {
    label:       'Safeguarding Case Alert',
    desc:        'Sent to school leaders when a safety-related council case is filed or escalated',
    group:       'council',
    audience:    ['staff'],
    channels:    { email: true, inApp: true },
    implemented: true,
    alwaysOn:    true,
  },

  /* ── Medical Centre ──────────────────────────────────────── */
  medical_visit_logged: {
    label:       'Clinic Visit Logged',
    desc:        'Sent to parents/guardians when their child visits the school clinic',
    group:       'medical',
    audience:    ['parents'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },

  /* ── HR & Payroll ────────────────────────────────────────── */
  payroll_status_changed: {
    label:       'Payroll Status Changed',
    desc:        'Sent to a staff member when their payroll record for a period is confirmed or marked as paid',
    group:       'hr',
    audience:    ['staff'],
    channels:    { email: true, inApp: true },
    implemented: true,
  },

  /* ── Account / Security ──────────────────────────────────── */
  welcome_user: {
    label:       'Welcome / Account Created',
    desc:        'Login credentials email sent to newly invited users',
    group:       'account',
    audience:    ['staff', 'parents'],
    channels:    { email: true, inApp: false },
    alwaysOn:    true,
    implemented: true,
  },
  role_changed: {
    label:       'Role or Permission Changed',
    desc:        'Notifies a user when their role or access level is updated',
    group:       'account',
    audience:    ['staff'],
    channels:    { email: true, inApp: true },
    alwaysOn:    true,
    implemented: true,
  },
  password_expiry: {
    label:       'Password Expiry Warning',
    desc:        'Security reminder sent before a user\'s password expires',
    group:       'account',
    audience:    ['staff'],
    channels:    { email: true, inApp: false },
    alwaysOn:    true,
    implemented: true,
  },
  platform_impersonation: {
    label:       'Msingi Support Access',
    desc:        'Notifies your school\'s administrator when a Msingi platform operator signs in as their account for support',
    group:       'account',
    audience:    ['staff'],
    channels:    { email: true, inApp: true },
    // PLAT-01 remediation — a school must never be able to silence this.
    // Same reasoning as role_changed/password_expiry above, for the same
    // "you should always know this happened to your own account" class of
    // event, just for platform-operator access instead of a role change.
    alwaysOn:    true,
    implemented: true,
  },
};

/* ── Default channel state when school has no saved setting ── */
const DEFAULTS = Object.fromEntries(
  Object.entries(EVENT_REGISTRY).map(([key, ev]) => [key, { ...ev.channels }])
);

/* ── Always-on events cannot be disabled ─────────────────── */
const ALWAYS_ON = new Set(
  Object.entries(EVENT_REGISTRY)
    .filter(([, ev]) => ev.alwaysOn)
    .map(([key]) => key)
);

/* ── Group display order ─────────────────────────────────── */
const GROUPS = [
  { key: 'communication', label: 'Communication' },
  { key: 'academic',      label: 'Academic'      },
  { key: 'finance',       label: 'Finance'       },
  { key: 'attendance',    label: 'Attendance'    },
  { key: 'behaviour',     label: 'Behaviour'     },
  { key: 'council',       label: 'Student Council' },
  { key: 'medical',       label: 'Medical Centre' },
  { key: 'hr',            label: 'HR & Payroll'  },
  { key: 'account',       label: 'Account & Security' },
];

const DEFAULT_FREQUENCY = 'immediate';

/* ── isEnabled ───────────────────────────────────────────────
   Returns true if the given event + channel combo should fire
   for the given schoolId.

   Fails open: unknown events, DB errors → return true so no
   notifications are silently swallowed.
─────────────────────────────────────────────────────────────── */
async function isEnabled(schoolId, eventKey, channel = 'email') {
  // Always-on events cannot be suppressed
  if (ALWAYS_ON.has(eventKey)) return true;

  // Unknown event key → allow (forward-compatible)
  if (!EVENT_REGISTRY[eventKey]) return true;

  try {
    const School   = _model('schools');
    const school   = await School.findOne({ id: schoolId }, { notificationSettings: 1 }).lean();
    const saved    = school?.notificationSettings ?? {};
    const evtCfg   = saved[eventKey] ?? DEFAULTS[eventKey];
    return evtCfg?.[channel] !== false;
  } catch {
    // Fail open — never suppress a notification due to a DB error
    return true;
  }
}

/* ── getFrequency ────────────────────────────────────────────
   'immediate' (default) sends the email as the event happens.
   'daily_digest' batches it into notification_digests for the
   once-daily summary email (see notification-digest-cron.js) —
   only meaningful for the email channel; in-app messages are
   always immediate. Fails open to 'immediate' on any error, same
   posture as isEnabled().
─────────────────────────────────────────────────────────────── */
async function getFrequency(schoolId, eventKey) {
  if (!EVENT_REGISTRY[eventKey]) return DEFAULT_FREQUENCY;
  try {
    const School = _model('schools');
    const school = await School.findOne({ id: schoolId }, { notificationSettings: 1 }).lean();
    const saved  = school?.notificationSettings?.[eventKey];
    return saved?.frequency === 'daily_digest' ? 'daily_digest' : DEFAULT_FREQUENCY;
  } catch {
    return DEFAULT_FREQUENCY;
  }
}

module.exports = { isEnabled, getFrequency, DEFAULTS, ALWAYS_ON, EVENT_REGISTRY, GROUPS, DEFAULT_FREQUENCY };
