# Implicit state machines in the system

Static inventory of domain state encoded as `status`, `stage`, `phase`,
`currentStepOrder`, `markWriteStatus`, `timetableStatus`, and related fields.

## Scope and method

I scanned server routes, services, workers, schemas, constants, and their tests for:

- enum/constant state lists;
- status/stage/phase writes;
- compare-and-set transition filters;
- approval/publish/lock/retry/undo/revoke paths;
- derived states calculated at read time.

HTTP status codes, telemetry health results, and UI-only wizard steps are excluded. UI screens usually mirror these server states; they are not the source of truth.

**Result:** 40 implicit workflow/state groups, 2 existing explicit FSMs, plus several orthogonal sub-state fields and simple lifecycle classifications.

---

## Existing explicit FSMs (reference implementations)

These already define allowed transitions and should be used as the pattern for future work.

| FSM | States / transitions | Source |
|---|---|---|
| Council case | `open → under_review/escalated/resolved/rejected/withdrawn/merged`; rejected/resolved can reopen; merged/withdrawn terminal | `server/utils/council.js:48-63`, enforced in `server/routes/council.js` |
| Exam sitting | `scheduled → in_progress/cancelled`; `in_progress → completed/cancelled`; completed/cancelled terminal | `EXAM_TRANSITIONS` in `server/routes/exams.js:96-105`, enforced at `:178` |

---

## Implicit workflow state machines

### 1. Outreach lead
- **States:** `new`, `contacted`, `replied`, `interested`, `demo_booked`, `not_interested`, `unsubscribed`, `bounced`, `invalid`.
- **Writers:** import, manual update, send outcome, unsubscribe.
- **Guards:** terminal lead statuses and suppression are checked before sending.
- **Risk:** manual update accepts any valid status; no transition graph or ordering.
- **Source:** `server/services/outreachService.js:23-33,467-470,1120-1122,1218`.

### 2. Outreach campaign
- **States:** `draft → launching → running → paused/attention/cancelled/completed`; `launching → draft` on failure; `attention → running`.
- **Writers:** launch, worker recovery, pause/resume/cancel, attention, completion.
- **Guards:** most writes use atomic current-status filters.
- **Risk:** transition rules are spread across launch, worker, retry, and send paths.
- **Source:** `outreachService.js:895-905,938-943,978-1048,1085-1088,1141`.

### 3. Outreach send
- **States:** `queued → sending → sent/failed/skipped/held/needs_review`; retries return to `queued`; provider outcomes add `bounced/replied/unsubscribed`.
- **Writers:** worker claim, provider result, retry, manual outcome, unsubscribe.
- **Guards:** atomic `queued → sending` claim and predecessor/suppression checks.
- **Risk:** no single transition function; late provider callbacks can overwrite newer state.
- **Source:** `outreachService.js:1120-1122,1144,1218,1235-1350`.

### 4. Admissions pipeline
- **States:** `enquiry → application → assessment → interview → offer → acceptance → enrolled`; `withdrawn`/`rejected` side exits.
- **Writers:** create, general update, quick stage PATCH, enroll, withdraw.
- **Guards:** `enrolled` only through the enroll action; enrollment requires an accepted offer.
- **Risk:** quick stage change allows arbitrary forward/backward jumps; history is recorded but ordering is not enforced.
- **Source:** `server/routes/admissions.js:31,107,155,331-465,529,664-669`.

### 5. Assignment publication
- **States:** `DRAFT → PUBLISHED`; scheduled assignments can be created directly as published.
- **Writers:** create/update assignment.
- **Risk:** publication is tied to `scheduledTime`, not a dedicated publish action or transition guard.
- **Source:** `server/routes/assignments.js:111,573-585`.

### 6. Assignment submission
- **States:** `ASSIGNED → TURNED_IN → GRADED → RETURNED`.
- **Writers:** roster publication, student submit, teacher grade, resubmit paths.
- **Guards:** only published assignments accept submissions; graded/returned block ordinary resubmission.
- **Risk:** uppercase states and mark-write status are spread across multiple routes.
- **Source:** `assignments.js:359-365,764-825,893,1231,1317`.

### 7. Mark submission
- **States:** `draft → submitted → approved/rejected → locked`; `submitted → draft` recall; `locked → approved` unlock; `approved → locked` manual/auto-relock.
- **Writers:** submit/recall/review, report-card publish, unlock/lock, auto-relock job.
- **Guards:** strong per-route checks and atomic mark locking.
- **Risk:** the file header says the pre-publish review flow was removed, but submitted/approved/rejected states and routes still exist. This is documentation/workflow drift.
- **Source:** `server/routes/mark-submissions.js:4-23,57,373-483,558-583,596-602,683,753`.

### 8. Mark unlock request (orthogonal)
- **States:** absent → `pending` → `approved`/`rejected`.
- **Writers:** request-unlock, reject-unlock, unlock.
- **Risk:** approver resolution depends on optional workflow configuration; state can diverge from submission status if config changes mid-request.
- **Source:** `mark-submissions.js:596-602,648,729-753`.

### 9. Exam series
- **States:** `draft`, `open`, `moderation`, `closed`.
- **Writers:** create/update/delete/add exam.
- **Guards:** closed series are immutable; only draft can be deleted.
- **Risk:** no explicit transition map or dedicated status action.
- **Source:** `server/routes/exam-series.js:25,37,110-177`.

### 10. Behaviour incident
- **States:** `open`, `resolved`, `escalated`, `appealed`.
- **Writers:** soft delete/resolve, appeal submission, appeal decision.
- **Risk:** transitions are scattered and not centrally guarded.
- **Source:** `server/routes/behaviour.js:111,880-890,1143-1175`.

### 11. Growth project
- **States:** `planning → in_progress → completed → published`.
- **Writers:** create/update.
- **Risk:** generic PATCH can jump between any states.
- **Source:** `server/routes/growth-projects.js:43,69`.

### 12. Growth record verification
- **States:** `pending_verification → staff_verified → institution_verified`; `rejected` side exit.
- **Writers:** create/update verification.
- **Guards:** staff cannot set `institution_verified`.
- **Risk:** no transition graph; verification status is separate from record publication.
- **Source:** `server/routes/growth-records.js:51,208-217`; `growth-projects.js:50,169-177`.

### 13. HR leave request
- **States:** `pending → approved/rejected`, plus `currentStepOrder` approval chain.
- **Writers:** create, step advance, HR resolve.
- **Guards:** only pending requests advance; configured approver checked.
- **Risk:** workflow configuration can change mid-flight; chain position and final status can diverge.
- **Source:** `server/routes/hr.js:406,422-550`.

### 14. HR payroll
- **States:** `draft → confirmed → paid`; editing confirmed/paid resets to `draft`; approval chain runs before confirmation.
- **Writers:** create/update, status PATCH, chain advance.
- **Guards:** paid is admin/release-only; confirmed/paid edits invalidate approval.
- **Risk:** direct status endpoint and chain endpoint can both mutate lifecycle state; reversal rules are implicit.
- **Source:** `hr.js:765-891,922-1024,1029-1105`.

### 15. Inventory requisition
- **States:** `pending → approved → fulfilled`; `rejected` side exit; approval chain via `currentStepOrder`.
- **Writers:** create, advance, fulfill.
- **Guards:** atomic `approved → fulfilled` claim; rollback to approved if stock mutation fails.
- **Risk:** chain state and requisition status can diverge; rollback is a hidden reverse transition.
- **Source:** `server/routes/inventory.js:521,563-686,714-720`.

### 16. Platform school approval
- **States:** `pending → active/rejected`; `isActive` is a second flag.
- **Writers:** onboarding create, platform approve/reject, generic school PATCH.
- **Guards:** approve/reject routes do not verify current status.
- **Risk:** an active school can be rejected, a rejected school can be approved, and generic PATCH can make `status` and `isActive` disagree.
- **Source:** `server/routes/onboard.js:249-270`; `server/routes/platform.js:1847-1925,1928-1983`.

### 17. Platform operator
- **States:** `invited → active`; `active → suspended → active`; `removed` terminal.
- **Writers:** invite acceptance, suspend, reactivate, remove.
- **Guards:** self-suspend and last-owner guards exist.
- **Risk:** `status` and `isActive` duplicate each other.
- **Source:** `platform.js:435-447,3912-3931`.

### 18. Support/platform ticket
- **States:** `open`, `in_progress`, `waiting`, `resolved`, `closed`.
- **Writers:** create, reply, operator PATCH.
- **Guards:** enum validation only; replies on closed tickets are blocked.
- **Risk:** arbitrary status jumps are allowed; no transition map or reopen rules.
- **Source:** `server/routes/platform.js:3294,3408,3445-3459`; `server/routes/support.js:131,245-261`.

### 19. System announcement
- **States:** `active`, plus ad-hoc `completed`/`cancelled` values implied by the route comment.
- **Writers:** create, generic PATCH.
- **Risk:** status is not enum-validated; any string can be stored.
- **Source:** `platform.js:2826,2864-2877`.

### 20. Demo request provisioning
- **States:** `pending_otp → verified → pending_review/provisioning → provisioned`; `failed`, `rejected`, `purged` side exits.
- **Writers:** request, OTP verify, approve, worker, reject, purge.
- **Guards:** stale provisioning recovery and atomic claim exist.
- **Risk:** provisioning has many external side effects; failure can leave partially provisioned tenants.
- **Source:** `server/services/demoService.js:120,150-205,247-311,451,488-519,594`.

### 21. Report publish batch
- **States:** `running → completed/partial/failed`.
- **Writers:** numeric and Kindergarten publish flows.
- **Guards:** failures are recorded; partial success is explicit.
- **Risk:** no retry transition from failed/partial.
- **Source:** `server/routes/report-cards.js:1013-1065,1414-1494,1789-1828,1958-2017`.

### 22. Report card snapshot
- **States:** `draft → published`; published snapshots become `superseded` when replaced.
- **Writers:** preview/publish/versioning.
- **Risk:** `status` and `superseded` are orthogonal; readers must combine both correctly.
- **Source:** `report-cards.js:1355,1636-1680,1918,2236,2835`.

### 23. Timetable generation run
- **States:** `generated → applying → applied`; `applying → generated` on failure; `applied → undone`.
- **Writers:** generate, apply, undo.
- **Guards:** atomic apply claim.
- **Risk:** if rollback itself fails, the run remains `applying`; the code comments call this out.
- **Source:** `server/routes/timetable-generate.js:167,249-281,355`.

### 24. Past-results import batch
- **States:** `imported → undone`.
- **Writers:** import, undo.
- **Risk:** no retry/reprocess state; undo is one-way.
- **Source:** `server/routes/past-results.js:457,493,529`.

### 25. Invoice
- **States:** `draft → unpaid → partial → paid`; `unpaid/partial → voided`.
- **Writers:** issue, payment recording, M-Pesa callback, edit/void.
- **Guards:** paid cannot edit/void; payments recompute status from totals.
- **Risk:** stored status is partly derived; `overdue` is read-time derived, not stored.
- **Source:** `server/routes/finance.js:42-44,196,222-296,314-324,390-497`.

### 26. M-Pesa transaction
- **States:** `pending → completed/failed`.
- **Writers:** STK initiation, callback, C2B confirmation, status query.
- **Guards:** duplicate callback protection with atomic current-status filter.
- **Risk:** external callbacks can arrive late/out of order; live provider status can differ from local status.
- **Source:** `server/routes/mpesa.js:182,245,362,383-384,516,716,761,777-778`.

### 27. Billing snapshot
- **States:** `pending → paid`.
- **Writers:** billing snapshot creation, subscription callback.
- **Risk:** manual generation and payment confirmation can race.
- **Source:** `server/routes/billing.js:96`; `mpesa.js:819-820`.

### 28. Library loan
- **States:** `active → overdue → returned/lost`.
- **Writers:** issue, return, lost, overdue sync.
- **Guards:** atomic return/lost claims; only active/overdue can close.
- **Risk:** overdue is both stored and derived in dashboard views.
- **Source:** `server/routes/library.js:419,452-484,505-522,541-550`.

### 29. E-learning live session
- **States:** `scheduled → live → ended`; `scheduled → cancelled`.
- **Writers:** create, Zoom webhooks, cancel.
- **Risk:** webhook order/duplicates are not guarded by a transition map.
- **Source:** `server/routes/elearning.js:1160,1243,1376,1489,1548`.

### 30. Lesson plan
- **States:** `planned → delivered`.
- **Writers:** create, deliver.
- **Guards:** delivered is idempotently rejected.
- **Risk:** low; simple two-state workflow.
- **Source:** `server/routes/lesson-plans.js:158,228-233`.

### 31. Parent link code
- **States:** `issued → used/expired/superseded`.
- **Writers:** settings issue, parent claim, expiry.
- **Guards:** atomic `issued → used` claim.
- **Risk:** low; supersession is a separate bulk transition.
- **Source:** `server/routes/settings.js:2293-2321`; `parent-portal.js:1897-1914,1980-1987`.

### 32. Job queue job
- **States:** `pending → processing → completed`; `processing → pending` retry; `pending/processing → dead_letter`.
- **Writers:** enqueue, worker claim, success/failure, lease recovery.
- **Guards:** atomic claim and lease timeout.
- **Risk:** low; robust but still encoded procedurally.
- **Source:** `server/utils/job-queue.js:61-99,118-162`.

### 33. Auth session / impersonation session
- **States:** `active → revoked`; expiry via TTL.
- **Writers:** create, logout, admin revoke, impersonation revoke.
- **Guards:** atomic active→revoked.
- **Risk:** low; status and time-based expiry are separate.
- **Source:** `server/services/sessionService.js:57,74-78,108-109,120-124,184,216-217`.

### 34. Referral partner
- **States:** `active ↔ blocked`.
- **Writers:** registration, operator PATCH.
- **Risk:** no transition guard or reason requirement for blocking.
- **Source:** `server/services/referralService.js:402,1203-1204`.

### 35. Referral payout request
- **States:** `requested → paid/rejected`.
- **Writers:** partner request, operator pay/reject.
- **Guards:** atomic requested→settled claim.
- **Risk:** low; side effects touch multiple conversions.
- **Source:** `referralService.js:815,919-937,998-1015`.

### 36. Referral conversion reward
- **States:** `pending → paid`.
- **Writers:** payout settlement.
- **Risk:** derived from payout request but stored separately; partial failure can diverge.
- **Source:** `referralService.js:649-650,944-945`.

### 37. Identity provisioning
- **States:** `active` / `collision_pending`; migration health is separately `complete`.
- **Writers:** provisioning and startup reconciliation.
- **Risk:** collision_pending is a permanent safe fallback; global cutover flag changes behavior for every identity at once.
- **Source:** `server/utils/provision-identities.js:22,67,217`; `server/routes/qa-health.js:302-320`.

### 38. Entitlement
- **States:** `active → revoked`.
- **Writers:** grant, revoke.
- **Risk:** no explicit reactivation transition; a new grant may be required.
- **Source:** `server/routes/platform.js:2050,2097`.

### 39. Hostel allocation
- **States:** `active → discharged`.
- **Writers:** assign, discharge.
- **Risk:** low; simple allocation lifecycle.
- **Source:** `server/routes/hostel.js:387,419`.

### 40. Resource assignments
- **States:** generally `active → inactive/removed` for transport assignments and activity enrolments.
- **Writers:** assign, bulk assign, remove.
- **Risk:** simple CRUD status; no workflow semantics beyond membership.
- **Source:** `server/routes/transport.js:638,767,803`; `server/routes/extracurricular.js:158,223`.

---

## Orthogonal sub-state fields

These are state machines embedded alongside a primary status and are easy to miss:

| Field | Values / role | Source |
|---|---|---|
| `currentStepOrder` | leave, payroll, inventory approval-chain position | `hr.js`, `inventory.js` |
| `unlockRequestStatus` | absent/pending/approved/rejected for mark unlock | `mark-submissions.js` |
| `markWriteStatus` | assignment mark write result, e.g. pending/written/skipped | `assignments.js`, `elearning.js` |
| `timetableStatus` | published, version id, draft revision, hasChanges, canPublish | `server/utils/timetable-publish.js` |
| `superseded` + `version` | report snapshot replacement chain | `report-cards.js` |
| `earlyPaymentApplied` / `earlyPaymentConfirmedAt` | invoice discount confirmation sub-state | `finance.js` |
| `isActive` | duplicates school/operator status in several places | `platform.js`, `onboard.js` |
| `expiresAt` / `absoluteExpiry` | time-based session and code expiry alongside status | `sessionService.js`, `settings.js` |
| `IDENTITY_CUTOVER_ENABLED` | global feature flag changing identity auth behavior | `server/utils/identity-cutover.js` |

---

## Simple lifecycle/classification statuses

These are state-like but not multi-step workflows. They still deserve enum validation and explicit allowed values.

| Entity | States | Source |
|---|---|---|
| Student | active, inactive, suspended, graduated, transferred, withdrawn | `students.js:148,159` |
| Teacher | active, inactive, on_leave, terminated | `teachers.js:48` |
| Class / stream | active, inactive | `classes.js:30`, `streams.js:38` |
| Inventory item | active, inactive, discontinued | `inventory.js:131` |
| Vehicle | active, maintenance, retired | `transport.js:115` |
| Driver | active, suspended, left | `transport.js:127` |
| HR contract | active, expired, archived | `hr.js:220` |
| Academic year | draft, active, archived, cancelled | `academic-config.js:321-322,575,817` |
| RC template | draft, active | `rc-templates.js:114` |
| Attendance record | present, absent, late, authorised_absence, excluded, holiday | `attendance.js:116,141` |
| Markbook mark state | present, ABS, MIS, EXM, INC | `server/utils/mark-states.js:11` |
| Council candidacy | pending, approved, rejected | `council.js:915,1390` |
| Council election phase | upcoming/voting/closed, date-derived except stored closed | `council.js:1312,1457`, `server/utils/council.js:83-99` |

---

## Cross-cutting risks

1. **No central transition contract.** Most workflows validate the target state but not the current→target edge.
2. **Duplicate state fields.** `status` + `isActive`, `status` + `superseded`, and stored + derived overdue states can diverge.
3. **Hidden reverse transitions.** Payroll edit resets to draft; inventory fulfillment rolls back to approved; timetable apply failure returns to generated.
4. **Workflow configuration drift.** Approval chains store both status and step position; changing configuration mid-flight can strand records.
5. **Documentation drift.** Mark submission docs say review was removed while review states/routes remain.
6. **Race sensitivity.** Outreach, M-Pesa, library, referral payouts, and job queue use atomic filters, but many admissions/ticket/school paths do not.
7. **Weak enum validation.** System announcements and several generic PATCH routes accept arbitrary status strings.

## Recommended next steps

1. Add explicit transition maps for admissions, tickets, school approval, mark submissions, outreach campaign/send, and exam series.
2. Require atomic compare-and-set filters on current status for every transition.
3. Split orthogonal flags into named sub-state objects or derive them instead of duplicating.
4. Add invalid-transition and concurrent-transition tests for each high-risk workflow.
5. Generate this inventory in CI from schema/constants so new state machines cannot appear unnoticed.
6. Treat the council and exam transition maps as the reference pattern.
