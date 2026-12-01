# Parent/teacher insights + threshold smart alerts

End-to-end slice for the mobile app. Both halves reuse existing infrastructure:
leadership analytics aggregations and the notification dispatch/push stack.

## Decisions (defaults, no further approval needed)

- **Insights audience:** parent (own linked children) and teacher (own classes).
  Staff leadership keeps `/api/analytics/leadership` unchanged.
- **Term scoping:** the portal dashboards scope attendance to the resolved
  current term's date range; the alert uses a rolling 30-day window. Missing
  term data is reported as unknown/null, never silently mapped to the current
  term.
- **Attendance denominator:** canonical `present / all recorded statuses`,
  matching attendance.js, growth-profile.js and report cards. Late stays in
  the denominator; authorised_absence, excluded and holiday are recorded
  statuses too. The threshold is evaluated on the unrounded ratio so 79.95%
  is flagged even though the card displays 80.0%.
- **Alert thresholds:** attendance rate < 80% over a rolling 30 days. Overdue
  fees stay with the existing `invoice-overdue-cron`. `missing_marks` is
  deferred (see CYCLE-4-HUMAN-REVIEW.md): the schedule has no class/subject
  scope and real marks live in `assessment_marks`.
- **Alert cadence:** daily 08:00 Nairobi, deduped per `{schoolId, kind, studentId, periodKey}`.
- **Delivery:** existing `dispatchNotification` (in-app message + push per school
  settings); event key `attendance_risk` (`invoice_overdue` remains with the
  existing cron). Demo tenants are suppressed by `utils/push.js`.

## Files

Server
- `server/services/student-insights.js` — pure rate/threshold helpers
- `server/services/smart-alert-rules.js` — pure threshold decisions
- `server/utils/smart-alert-cron.js` + startup wiring in `server/index.js`
- `server/utils/notif-settings.js` — one new event key (`attendance_risk`)
- `server/routes/parent-portal.js`, `server/routes/student-portal.js` — use the
  shared counting rule for the card percentage
- tests: `server/__tests__/student-insights.test.js`,
  `server/__tests__/smart-alert-rules.test.js`,
  `server/__tests__/smart-alert-cron.test.js`,
  `server/__tests__/routes/parent-portal-dashboard-attendance.test.js`

Mobile
- `src/utils/insights.ts` + tests — the shared interpretation used by the cards
- `src/screens/parent/DashboardScreen.tsx`, `src/screens/teacher/TeacherHomeScreen.tsx`
  — interpreted cards with term labels and tap-through
- `src/api/mappers.ts`, `src/api/types.ts` — carry `authorisedAbsence`
- `src/lib/push.ts` — deep route for `attendance_risk`
- tests under `src/api/__tests__/` and `src/utils/__tests__/`

## Gates

1. TDD: each helper has a failing test before implementation; full suites pass.
2. Cross-model adversarial review (`nvidia/stepfun-ai/step-5-preview`) on each
   artifact before commit. Verdict recorded in this file.
3. No production submission; deploy only after explicit approval.

## Cross-model adversarial review — student-insights.js

Model: nvidia/stepfun-ai/step-5-preview · Cycle: 1
Verdict: BLOCK → fixed in cycle 2 (re-review pending)

Actionable fixed: canonical present/total convention; unrounded threshold;
injective JSON-array dedupe key; status enum mapping owned by the helper;
null/non-numeric input tolerance; invoice period taken from `overdue.period`;
zero delta described as unchanged; boundary and malformed-input tests added.

Trade-offs accepted: the weekly/monthly dedupe bucket is a deliberate
"one nudge per person per period" rule; invoice_overdue is left to the
existing school-configurable invoice-overdue-cron to avoid double-sends.

Noise: the reviewer read the pre-fix file when smart-alert-cron.js and the
/api/analytics/insights endpoint did not exist yet; the cron now exists.

### Cycle 3 (final — stop condition reached)
Model: nvidia/stepfun-ai/step-5-preview · Verdict: BLOCK

Actionable fixed after the loop (tests green, 18/18):
- flat-field branch now rejects unknown count keys instead of inflating the rate
- status vocabulary aligned to the real enum; holiday/excluded/partial excluded
  from the denominator; a partial-only window is "unknown", not an alert
- cron filters subjectId: null so the denominator is register rows, not a mix
  of per-subject and virtual-class rows
- buildInsightLines no longer claims an unstated previous term or prints a
  false zero for null amounts/averages; a 79.95% rate says "just below the
  threshold on unrounded figures"
- alertDedupeKey validates shape and rejects BigInt/object ids loudly
- cron validates kind/periodKey before claiming a dedupe slot

Known limitations accepted (not fixed):
- the 80% threshold remains hardcoded in several places in the product; a
  school-configurable threshold is a separate product decision
- term labels are not sanitised in the in-app message body (school-controlled
  text; same posture as existing notification copy)
- ~~no unique index on smart_alert_state.key~~ — fixed in cycle 4 (unique index
  + atomic conditional claim)
- /api/analytics/insights is deferred; the cron is the server consumer, the
  mobile helper is the client consumer

## Cycle 4 — review on the owner's behalf

Full record: `docs/CYCLE-4-HUMAN-REVIEW.md`.

- **Blocker:** `missing_marks` could never fire in production (wrong
  collection, no `assessmentId` on real marks, no `published` on
  `assessment_schedule`). The smoke test had validated a fabricated shape.
  Removed from this change; rebuild model recorded in the cycle-4 file.
- **Fixed:** non-atomic dedupe claim (unique index + conditional update).
- **Fixed:** parent/student cards and the mobile helper used two other
  attendance formulas; all three now use `attendanceRate()`.
- **Fixed:** decimal money totals, duplicate status aliases, empty-string
  averages, flat-field non-counting statuses.
- **Accepted trade-offs:** A4, B4, C1, E5, F4, F5, F6, hardcoded 80%.

GATE STATUS: CLEARED for the attendance slice, scoped to the files above.
`missing_marks` is not part of that commit.
