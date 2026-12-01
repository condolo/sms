# Cycle 4 — review on the owner's behalf

Date: 2026-12-01
Reviewer: the agent, asked to "review all these on my behalf".
Scope: the cycle-3 findings, the fixes applied after the loop, and the
trade-offs in CYCLE-3-REVIEW-GUIDE.md — checked against the real schema,
not against the artifact's own contract.

## Verdict

The attendance slice is sound and clears the gate.
The `missing_marks` slice was a blocker and has been removed from this change.

## Blocker found (missed by cycles 1–3)

`missing_marks` could never fire in production. Its smoke test passed only
because the fixture invented a data shape that does not exist.

Evidence:

- the cron read `tenantModel('marks')`; real marks live in
  `assessment_marks` (`server/routes/assessment.js:1252`)
- the rule joined on `m.assessmentId`; real marks have no such field. The
  natural key is `{ schoolId, studentId, subjectId, termNumber,
  assessmentType, instance }` (`assessment.js:1253-1259`)
- the cron filtered `assessment_schedule` by `published: true`; schedule
  documents have no `published` field. They carry `isLocked`, `dateFrom`,
  `dateTo`, and are school-wide per `(termNumber, assessmentType, instance)`
  (`assessment.js:326`) — there is no class or subject on the schedule
- therefore `assessments` was always `[]`, `missingIds` always `[]`, and no
  alert was ever sent
- had it fired, it would have sent one alert per student to every teacher and
  admin in the school, because the schedule has no class/subject scope

Decision: remove `missing_marks` from this change. Rebuilding it correctly
needs the current term, `class_subjects`, `teaching_assignments`, and a
policy for which windows are due. That is a separate feature and must not be
smuggled in after the review loop closed. The correct data model is recorded
under "Deferred" below.

## Second blocker (cycle-3 residual, now fixed)

`claim()` was read-then-write: two concurrent runs, or two app processes,
could both claim the same `(school, kind, student, month)` and double-send.
Fixed with:

- a unique index on `smart_alert_state.key` (`ensureStateIndex`)
- a conditional
  `updateOne({ key, periodKey: { $ne: periodKey } }, …, { upsert: true })`
- E11000 treated as "someone else claimed it"

Verified by the real-DB smoke test: the first run sends, the second sends
nothing.

## Third finding: the card and the alert disagreed

The parent/student dashboards computed attendance with a third formula:
`present / every record`, which counts holidays and excluded days in the
denominator and leaves `late` out of the numerator. The mobile card helper
used a fourth: holidays and excluded days in the denominator, `partial`
ignored.

Result: a parent could see one percentage on the card and a different
threshold decision behind the alert.

Fixed by routing all three through `attendanceRate()` from
`server/services/student-insights.js`:

- `parent-portal.js` and `student-portal.js` now return `authorisedAbsence`
  and compute `total`/`percentage` with the shared rule
- `msingi-mobile/src/utils/insights.ts` now uses the same counting set,
  rejects unknown statuses/keys as "unknown", and no longer counts holidays
- the dashboard passes `authorisedAbsence` through the mapper so the
  interpretation line and the big number use the same denominator

## Latent bugs fixed while verifying

- `_count` rejected decimals, so a 2dp invoice balance silently dropped the
  "totalling …" clause. Money now uses `_amount`; counts stay strict integers.
- `authorisedAbsence` + `authorised_absence` in one object double-counted the
  same status. Duplicate status aliases now return "unknown".
- `average: ''` rendered as "Average is 0". Empty strings are ignored.
- flat-field holiday/excluded/partial returned "unknown" instead of being
  skipped; they are now skipped, matching the records shape.

## Trade-off decisions

| Item | Decision | Reason |
|---|---|---|
| A4 unknown vs no-data indistinguishable | accept | both suppress the alert; the failure mode is "no alert", never a false one |
| B4 hand-maintained status enum | accept | adding a status later degrades to "unknown", which suppresses rather than inflates |
| C1 denominator = register rows | accept | copy says "recorded statuses"; calendar-day attendance needs a school-day model the product does not have |
| E5 no version tag in dedupe key | accept | internal key; a shape change is a one-time reset, not a migration |
| F4 unescaped school labels | accept | in-app text, not HTML; same posture as existing notification copy |
| F5 empty data: unknown vs 0% | accept | different questions; changing the growth profile touches report cards |
| F6 third rounding style | accept | display-only 1dp; the threshold uses the unrounded ratio |
| 80% hardcoded | accept for now | no configurable threshold exists; separate product decision |
| no unique index on state key | reject → fixed | double-send is the one thing this feature must not do |
| missing_marks overlap with assessment_reminder | resolved by removal | no second producer to reconcile |

## Evidence

- 73 targeted server tests pass: `student-insights`, `smart-alert-rules`,
  `smart-alert-cron`, `notif-settings`, parent-portal attendance,
  student-portal dashboard
- all parent/student portal suites pass except the pre-existing
  `parent-portal-mobile-screens` invoice-status failure (99/100; unrelated)
- real-DB smoke: `attendance_risk` produced from real reads; second run
  deduped; body reads "Attendance is 10% — 1 of 10 recorded statuses present,
  below 80%. Window: last 30 days."
- mobile: `tsc --noEmit` clean; 392 tests pass
- live-system run on port 3015 (earlier): in-app message + FCM `sent: 1` to a
  real Chrome token

## Deferred: missing_marks (do not ship until rebuilt)

Correct model:

- schedule windows are `(termNumber, assessmentType, instance)` for the school
- a student's mark is `assessment_marks` keyed by
  `(studentId, subjectId, termNumber, assessmentType, instance)`
- expected subjects come from `class_subjects` (plus electives/enrolment)
- route one alert per `(class, subject, window)` to the subject teacher
  (`teaching_assignments`), not one per student to all staff
- reuse `assessment_reminder` or define a single owner for the event

## Gate

CLEARED for a commit scoped to the attendance slice and the fixes above.
`missing_marks` is not part of that commit.
