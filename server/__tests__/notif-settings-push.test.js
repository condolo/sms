/* ============================================================
   Push is an explicit, per-event, school-configurable channel.

   Push used to fire for every dispatched event it was asked about,
   because push was the one channel EVENT_REGISTRY never declared.
   isEnabled()'s fail-open (`evtCfg?.[channel] !== false`) reads a
   MISSING key exactly the same way it reads `true`, so push was
   simultaneously un-saveable (the save endpoint stripped it) and
   un-disableable (an omitted key always looked enabled).

   This file pins the fixed contract, roster included:

     a. the invariant — the 29 events that deliver push each carry a
        boolean `push`, so a future entry cannot silently re-open the
        hole; the 5 events that do NOT deliver push carry no push key
        at all, so no toggle is ever promised for a dead option;
     b. the behaviour — the default is unchanged (push on for every
        push-capable event), and a school can now persist push:false;
     c. the UI/dispatch agreement — a saved garbage value reads back
        from GET as the boolean that dispatch will actually use.
   ============================================================ */

let mockSchoolDoc;
jest.mock('../utils/model', () => ({
  _model: jest.fn(() => ({
    findOne: () => {
      const mockChain = { select: () => mockChain, lean: () => Promise.resolve(mockSchoolDoc) };
      return mockChain;
    },
  })),
}));

const { EVENT_REGISTRY, DEFAULTS, isEnabled } = require('../utils/notif-settings');

const SCHOOL = 'school_test_001';

/* The fixed push roster, spelled out rather than derived, so adding an
   event to the registry fails one of these lists by name. */
const PUSH_EVENTS = [
  'new_message',
  'announcement',
  'notice_unread',
  'transport_route_change',
  'report_published',
  'weekly_snapshot_ready',
  'wrapped_ready',        // Wrapped term/year recaps — same push-capable posture
  'exam_upcoming',
  'timetable_change',
  'report_comment_step',
  'invoice_created',
  'payment_received',
  'invoice_due_soon',
  'fee_deadline_staff',
  'invoice_overdue',
  'absence_alert',
  'attendance_summary',
  'attendance_absentee_alert',
  'attendance_conflict',
  'class_register_missing',
  'at_risk_student',
  'attendance_risk',
  'behaviour_incident',
  'council_case_update',
  'council_safety_alert',
  'medical_visit_logged',
  'payroll_status_changed',
  'interview_reminder',
  'platform_impersonation',
];

const NO_PUSH_EVENTS = [
  'assessment_reminder',   // sends email directly from routes/assessment.js
  'exam_results',          // implemented:false — no sender any more
  'welcome_user',          // alwaysOn, email-only (utils/email.js)
  'role_changed',          // alwaysOn, email/in-app
  'password_expiry',       // alwaysOn, email-only
];

beforeEach(() => { mockSchoolDoc = null; });

describe('the invariant: the push roster is exactly the events that deliver push', () => {
  test('the declared-push roster is exactly PUSH_EVENTS — 29 events, no extras, none missing', () => {
    const declared = Object.keys(EVENT_REGISTRY)
      .filter(key => typeof EVENT_REGISTRY[key].channels.push === 'boolean')
      .sort();
    const expected = [...PUSH_EVENTS].sort();

    expect(declared).toEqual(expected);
    expect(declared).toHaveLength(29);
  });

  test('the five non-push events carry NO push key at all', () => {
    const withKey = NO_PUSH_EVENTS.filter(key => 'push' in EVENT_REGISTRY[key].channels);

    expect(withKey).toEqual([]);
    expect(Object.keys(EVENT_REGISTRY)).toHaveLength(NO_PUSH_EVENTS.length + PUSH_EVENTS.length);
  });

  test('every push-capable event declares push:true explicitly', () => {
    const offenders = PUSH_EVENTS.filter(key => EVENT_REGISTRY[key].channels.push !== true);

    expect(offenders).toEqual([]);
  });

  test('no push event has a non-boolean push', () => {
    const offenders = Object.entries(EVENT_REGISTRY)
      .filter(([, ev]) => ev.channels.push !== undefined && typeof ev.channels.push !== 'boolean')
      .map(([key]) => key);

    expect(offenders).toEqual([]);
  });

  test('email and inApp stay boolean on every event', () => {
    const offenders = Object.entries(EVENT_REGISTRY)
      .filter(([, ev]) => typeof ev.channels.email !== 'boolean'
                       || typeof ev.channels.inApp !== 'boolean')
      .map(([key]) => key);

    expect(offenders).toEqual([]);
  });

  test('a brand-new registry event would have to be added to the roster on purpose', () => {
    // Nothing invents an event: this fails if the registry grows and
    // neither list was touched, rather than silently passing.
    const known = new Set([...PUSH_EVENTS, ...NO_PUSH_EVENTS]);
    const unknown = Object.keys(EVENT_REGISTRY).filter(k => !known.has(k));

    expect(unknown).toEqual([]);
  });

  test('attendance_risk — the one entry that already declared push — still does', () => {
    expect(EVENT_REGISTRY.attendance_risk.channels).toEqual(
      { email: false, inApp: true, push: true }
    );
  });

  test('the email-only events keep their original email/inApp values untouched', () => {
    expect(EVENT_REGISTRY.assessment_reminder.channels).toEqual({ email: true,  inApp: false });
    expect(EVENT_REGISTRY.exam_results.channels).         toEqual({ email: true,  inApp: true  });
    expect(EVENT_REGISTRY.welcome_user.channels).         toEqual({ email: true,  inApp: false });
    expect(EVENT_REGISTRY.role_changed.channels).         toEqual({ email: true,  inApp: true  });
    expect(EVENT_REGISTRY.password_expiry.channels).      toEqual({ email: true,  inApp: false });
  });
});

describe('no default changed: push stays ON everywhere with no saved settings', () => {
  test('DEFAULTS exposes push: true for every push-capable event', () => {
    const off = PUSH_EVENTS.filter(key => DEFAULTS[key].push !== true);

    expect(off).toEqual([]);
  });

  test('DEFAULTS has no push key for the five non-push events', () => {
    const withKey = NO_PUSH_EVENTS.filter(key => 'push' in DEFAULTS[key]);

    expect(withKey).toEqual([]);
  });

  test('isEnabled resolves push to true for a spread of events with no saved setting', async () => {
    mockSchoolDoc = { notificationSettings: {} };

    for (const key of ['new_message', 'report_published', 'invoice_created', 'behaviour_incident', 'payroll_status_changed']) {
      expect(await isEnabled(SCHOOL, key, 'push')).toBe(true);
    }
  });
});

describe('a school can now switch push off per event', () => {
  test('saved { attendance_risk: { push: false } } turns push off and leaves inApp alone', async () => {
    mockSchoolDoc = { notificationSettings: { attendance_risk: { push: false } } };

    expect(await isEnabled(SCHOOL, 'attendance_risk', 'push')).toBe(false);
    expect(await isEnabled(SCHOOL, 'attendance_risk', 'inApp')).toBe(true);
  });

  test('one event\'s saved push:false does not leak into another event', async () => {
    mockSchoolDoc = { notificationSettings: { invoice_created: { push: false } } };

    expect(await isEnabled(SCHOOL, 'invoice_created', 'push')).toBe(false);
    expect(await isEnabled(SCHOOL, 'behaviour_incident', 'push')).toBe(true);
  });

  test('with no saved setting at all, attendance_risk push is on (the pre-change effective default)', async () => {
    mockSchoolDoc = null;
    expect(await isEnabled(SCHOOL, 'attendance_risk', 'push')).toBe(true);
  });
});

describe('a saved garbage value must not read as OFF while dispatch treats it as ON', () => {
  test("null, 'false' and 0 all keep push enabled, matching isEnabled's `!== false`", async () => {
    for (const value of [null, 'false', 0]) {
      mockSchoolDoc = { notificationSettings: { behaviour_incident: { push: value } } };
      expect(await isEnabled(SCHOOL, 'behaviour_incident', 'push')).toBe(true);
    }
  });

  test('an explicit false is the only value that turns push off', async () => {
    mockSchoolDoc = { notificationSettings: { behaviour_incident: { push: false } } };
    expect(await isEnabled(SCHOOL, 'behaviour_incident', 'push')).toBe(false);
  });
});

/* ── The partial-save contract ─────────────────────────────────
   A school saves ONE channel at a time, so the stored event object
   is usually `{ push: false }` — no email key, no inApp key.

   isEnabled() used to read the whole event as one blob
   (`evtCfg?.[channel] !== false`), which silently gave a MISSING key
   the fail-open reading. For attendance_risk that meant: the school
   saved push:false, and dispatch then fired EMAIL — even though the
   registry default for attendance_risk.email is false and Settings
   showed it off (GET merges ...def). Same class for every event whose
   registry default is not `true`:

     attendance_risk, report_comment_step, attendance_summary,
     attendance_conflict  →  email: false by default
     assessment_reminder, welcome_user, password_expiry  →  inApp: false
   ─────────────────────────────────────────────────────────────── */
describe('a partial save must not flip an untouched channel against its registry default', () => {
  test('saved { attendance_risk: { push: false } } → email false, inApp true, push false', async () => {
    mockSchoolDoc = { notificationSettings: { attendance_risk: { push: false } } };

    expect(await isEnabled(SCHOOL, 'attendance_risk', 'email')).toBe(false);   // was true before the fix
    expect(await isEnabled(SCHOOL, 'attendance_risk', 'inApp')).toBe(true);    // default
    expect(await isEnabled(SCHOOL, 'attendance_risk', 'push')).toBe(false);   // saved
  });

  test('the same holds for every other event whose email default is false', async () => {
    mockSchoolDoc = { notificationSettings: { report_comment_step: { push: false } } };
    expect(await isEnabled(SCHOOL, 'report_comment_step', 'email')).toBe(false);

    mockSchoolDoc = { notificationSettings: { attendance_summary: { push: false } } };
    expect(await isEnabled(SCHOOL, 'attendance_summary', 'email')).toBe(false);

    mockSchoolDoc = { notificationSettings: { attendance_conflict: { push: false } } };
    expect(await isEnabled(SCHOOL, 'attendance_conflict', 'email')).toBe(false);
  });

  test('assessment_reminder keeps its false inApp default when only email is saved', async () => {
    mockSchoolDoc = { notificationSettings: { assessment_reminder: { email: false } } };

    expect(await isEnabled(SCHOOL, 'assessment_reminder', 'inApp')).toBe(false);   // was true before the fix
    expect(await isEnabled(SCHOOL, 'assessment_reminder', 'email')).toBe(false);
  });

  test('welcome_user/password_expiry are alwaysOn, so the default is never consulted', async () => {
    // Their registry inApp default is also false, but ALWAYS_ON short-circuits
    // isEnabled() before any channel is read — that rule outranks the default.
    for (const key of ['welcome_user', 'password_expiry']) {
      mockSchoolDoc = { notificationSettings: { [key]: { email: false } } };
      expect(await isEnabled(SCHOOL, key, 'inApp')).toBe(true);
    }
    expect(EVENT_REGISTRY.welcome_user.alwaysOn).toBe(true);
    expect(EVENT_REGISTRY.password_expiry.alwaysOn).toBe(true);
  });

  test('a saved email:true explicitly overrides a false registry default', async () => {
    mockSchoolDoc = { notificationSettings: { attendance_risk: { email: true, push: false } } };

    expect(await isEnabled(SCHOOL, 'attendance_risk', 'email')).toBe(true);   // explicit save wins
    expect(await isEnabled(SCHOOL, 'attendance_risk', 'push')).toBe(false);
  });

  test('an event with all-true defaults is unaffected by a partial save', async () => {
    mockSchoolDoc = { notificationSettings: { behaviour_incident: { push: false } } };

    expect(await isEnabled(SCHOOL, 'behaviour_incident', 'email')).toBe(true);
    expect(await isEnabled(SCHOOL, 'behaviour_incident', 'inApp')).toBe(true);
    expect(await isEnabled(SCHOOL, 'behaviour_incident', 'push')).toBe(false);
  });
});

describe('the fail-open rules are untouched', () => {
  test('an unknown event key still fails open', async () => {
    expect(await isEnabled(SCHOOL, 'not_a_real_event', 'push')).toBe(true);
  });

  test('an alwaysOn event stays on even with a saved push:false', async () => {
    mockSchoolDoc = {
      notificationSettings: { council_safety_alert: { push: false, email: false } },
    };

    expect(await isEnabled(SCHOOL, 'council_safety_alert', 'push')).toBe(true);
    expect(await isEnabled(SCHOOL, 'council_safety_alert', 'email')).toBe(true);
  });

  test('a saved garbage value still reads as enabled, exactly as GET normalisation shows it', async () => {
    for (const value of [null, 'false', 0]) {
      mockSchoolDoc = { notificationSettings: { behaviour_incident: { email: value } } };
      expect(await isEnabled(SCHOOL, 'behaviour_incident', 'email')).toBe(true);
    }
  });

  test('a DB error still fails open to true, not to the registry default', async () => {
    const model = require('../utils/model');
    model._model.mockImplementationOnce(() => { throw new Error('db down'); });

    expect(await isEnabled(SCHOOL, 'attendance_risk', 'email')).toBe(true);
  });
});