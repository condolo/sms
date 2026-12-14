# Msingi — Changelog

All notable changes to Msingi (formerly InnoLearn) are documented here.  
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).
Versioning follows [Semantic Versioning](https://semver.org/).

---

## [v5.297.6] - 2026-12-14 - fix(deps): audit-fix the dependency tree, migrate to zod 4's patch semantics, and stop the test-mongo cold-start flake

Found by the December 2026 security audit (\`docs/SECURITY-AUDIT-2026-12.md\`, finding P0-1 slice E) — the audit's 18 compatible fixes plus three majors, and the two behavioural regressions the majors surfaced.

### Changed
- **Dependency audit cleared: server 0 vulnerabilities (prod and full).** \`npm audit fix\` (18 compatible) then the majors: **nodemailer 10.6.7**, **uuid 11.1.1**, **zod 4.6.7**, **mongoose 9.13.4**. uuid is 11, not the advisory's 14: uuid@14's \`dist-node\` is ESM-only and broke jest 29's CJS \`require('uuid')\` — 11.1.1 is the advisory's fix version and keeps CJS. mongoose 9 was the only fix path for the critical mongodb SRV advisory (it bundles mongodb ~7.9). Overrides: \`qs ^6.17.2\` (express pins qs exactly), \`rimraf ^6.1.5\` + \`glob ^15\` + \`minimatch ^11\` (gaxios pins rimraf ^5; rimraf 6's glob chain carries the prod advisory fix). Client: **react-router-dom ^7.18.7** (installed with \`--legacy-peer-deps\` — a pre-existing eslint-plugin-react-hooks@4.6.2 vs eslint 9 peer conflict). Vite/esbuild advisories are moderate, dev-server-only: accepted.
- **zod 4 changed \`.partial()\` semantics — every PATCH route was silently clobbering untouched fields.** zod 3's \`ZodObject.partial()\` short-circuited absent keys to \`undefined\`, so a field's \`.default()\` never fired on a merge-into-existing update. zod 4's \`.partial()\` (and \`.optional()\` on a defaulted field) **applies the default**: a notes-only \`PUT /behaviour/incidents/:id\` reset the incident's type to \`'demerit'\`, points to \`-0\`, detention to \`false\` and status to \`'open'\`. New \`server/utils/zod-patch.js\` — \`patchOf(schema)\` rebuilds the object with every field default-stripped and optional (exactly zod 3's \`.partial()\` contract; \`.omit\`/\`.pick\`/\`.extend\`/\`.required\` still compose) — and all 26 route files that patched via \`.partial()\` now use it. Nested \`.partial()\` on default-free inline objects (lessons.js's differentiation blocks) are untouched.
- **\`bell-schedule.js\`: \`.error.errors\` → \`.error.issues\`.** zod 4 removed \`ZodError.errors\` (undefined → the 400 path threw, every bad body surfaced as a 500). The only \`.errors\` use in the server.
- **\`utils/csv.js\` gains \`csvCell()\`** (audit finding 7, pulled forward because the converted files share it): the formula-guarded, always-quoted cell extracted from coverage-report.js — the audit's one guarded writer. assessment.js and lessons.js's exports switch to it here; the remaining writers land in v5.297.7.

### Fixed
- **mongodb-memory-server cold-start flake.** mongod 8.2.6 takes ~7.4s warm on this machine and exceeds the 10s default \`launchTimeout\` under load — the chronic "Instance failed to start within 10000ms" behind the baseline's 9 failures. The four real-mongo suites now pass \`{ instance: { launchTimeout: 60000 } }\`.
- **security-scan violation**: a \`students.js\` comment matched the \`commented-out-auth\` rule (\`//\\s*authMiddleware\`) — reworded; \`node scripts/security-scan.js\` passes.

### Tests
- \`behaviour-totals-consistency.test.js\`: new preservation pin — a PUT touching only a note leaves type, points, detention and status untouched (red before \`patchOf\`: the \`-0\` incident).
- \`server/__tests__/utils/csv.test.js\`: csvCell semantics (formula guard, doubled quotes, always quoted).
- Full-suite evidence at the time of this commit: the mongoose-9 run's 21 failures were all disk exhaustion (C: had ~21MB free) or the MMS cold-start flake — freed to ~1.2GB; no regressions.

---

## [v5.297.5] - 2026-12-14 - fix(mpesa): C2B confirmations are idempotent, the IP allowlist fails closed, PUBLIC_URL warns loudly

Found by the December 2026 security audit (\`docs/SECURITY-AUDIT-2026-12.md\`, findings P0-4/P0-5/P0-6).

### Fixed
- **M-Pesa C2B confirmation had no \`TransID\` idempotency.** Safaricom retries a confirmation (documented behaviour — the same reason the STK path claims its \`checkoutRequestId\` atomically). The handler created \`Transactions\` + \`Payments\` unconditionally on every delivery: a retry made a second Payments row, \`_reconcileInvoice\` re-summed all payments, \`amountPaid\` inflated, the invoice flipped to \`paid\` wrongly, and the ledger double-counted revenue. First delivery now processes; every retry is skipped — a \`findOne\` guard backed by a new **unique partial index** on \`(schoolId, mpesaReceiptNumber)\` for \`type: c2b\` (the E11000 loser skips, exactly like guard 1's \`idempotencyKey\` loser on the STK path).
- **The callback IP allowlist failed open on \`NODE_ENV\`.** \`NODE_ENV !== 'production'\` — unset, misspelled, or \`'staging'\` — accepted callbacks from **any IP**, so a fabricated \`stkCallback\` could mark an invoice paid with no money moving (the same bug class \`utils/corsOrigin.js\` documents having fixed). Only an explicit non-production value (\`development\`/\`test\`/\`sandbox\`) bypasses now, and \`MPESA_SKIP_IP_CHECK=true\` is documented as the global kill-switch — the rejection warn names both.
- **\`PUBLIC_URL\` unprovisioned → scheme-less \`CallbackURL\` and Google \`redirect_uri\`.** Daraja accepted payments whose callback never arrived (invoice \`pending\` forever) and Google answered \`redirect_uri_mismatch\`. The module now warns at startup when the var is unset in production; \`render.yaml\` declares it (v5.297.4).

### Tests
- New \`server/__tests__/routes/mpesa-c2b-idempotency.test.js\` (12 tests): first-delivery / retry / race-loser / unknown-invoice paths; the fail-closed IP matrix (staging, unset, production, published Safaricom IP, skip switch); the PUBLIC_URL startup-warning matrix. Red-first: the retry skip, race skip and two IP tests failed before the fix. Two harness traps pinned down on the way: \`utils/counters.js\` holds a real unconnected Mongoose model whose queries buffer ~10s (stubbed — it is not what these tests exercise), and \`mockRestore()\` clears recorded calls (take the log before restoring).

---

## [v5.297.4] - 2026-12-14 - fix(backup): the nightly backup refuses to run in plaintext, and the blueprint declares its vars

Found by the December 2026 security audit (\`docs/SECURITY-AUDIT-2026-12.md\`, finding P0-3).

### Fixed
- **\`backup-cron.js\` degraded silently.** No \`BACKUP_ENCRYPTION_KEY\` → a \`console.warn\` and then plaintext \`.ndjson.gz\` of **every tenant's full PII** (names, DOBs, guardian contacts, medical notes, invoices) to S3 or Render's ephemeral disk. \`.env.example\` called the key "REQUIRED for KDPA §41" and the S3 vars "REQUIRED for production" — but the cron treated both as optional. The run is now **refused** when the key is unset; \`BACKUP_ALLOW_PLAINTEXT=true\` is the deliberate escape hatch for local development.
- **\`render.yaml\` declared none of the vars the code treats as required.** Added: \`BACKUP_ENCRYPTION_KEY\`, \`BACKUP_S3_BUCKET/REGION/ENDPOINT/FORCE_PATH\`, \`AWS_ACCESS_KEY_ID/SECRET\`, \`PUBLIC_URL\` (the M-Pesa CallbackURL + Google redirect_uri base — scheme-less means Daraja takes the money and the callback never arrives), \`TURNSTILE_SECRET_KEY\` + \`VITE_TURNSTILE_SITE_KEY\`, \`GOOGLE_CLIENT_ID/SECRET\`, \`FIREBASE_SERVICE_ACCOUNT_BASE64\`. A blueprint deploy no longer ships silently degraded.

### Tests
- New \`server/__tests__/backup-cron-refuse.test.js\`: no key → refusal (no file, no log row); \`BACKUP_ALLOW_PLAINTEXT=true\` → plaintext run proceeds; key set → \`.enc\` file + \`encrypted:true\` log. Red-first: the refusal test failed before the fix.

---

## [v5.297.3] - 2026-12-14 - fix(auth): revoked sessions and deactivated portal logins now take effect immediately

Found by the December 2026 security audit (\`docs/SECURITY-AUDIT-2026-12.md\`, finding P0-2).

### Fixed
- **A revoked or terminated session's JWT kept working for the rest of its 8-hour absolute window.** authMiddleware re-checked session liveness only for *impersonated* tokens; a normal session was checked only at \`/auth/ping\` (client-initiated, infrequent). Bearer tokens mobile clients hold in the device keystore had no cookie to clear, so "sign out" did nothing server-side. \`sessionService.isSessionAlive()\` now checks the exact session row on every authenticated request — 30-second cache per session, eagerly invalidated by every terminate/revoke path (\`terminateSession\`, \`terminateCurrentSession\`, \`revokeAllUserSessions\`, \`revokeImpersonationSession\`), so common cases are immediate and the cost is one read per session per 30s. Missing row fails closed; legacy tokens without a \`sessionId\` pass through (same convention as \`tv\`/\`itv\`/\`absoluteExpiry\`).
- **Deactivated student and parent portal logins kept working.** \`isActive: false\` was never re-read per request, so the deactivate cascade (PATCH \`/:id/deactivate\`, DELETE \`/:id\`, status change) and the reactivate cascade now also bump \`tokenVersion\` for every account they flip — including parents orphaned by the sibling-aware rule, and legacy rows deactivated before this fix.
- **An unlinked parent kept seeing the unlinked child.** The parent portal reads \`studentIds\`/\`guardianOf\` from the JWT claims baked in at login, not from the DB, so a guardian whose child was removed by a record correction (\`resolveGuardianEmailChange\`'s unlink) kept seeing that child until the token expired. The unlink branch now bumps \`tokenVersion\`, forcing a re-login with the corrected claim set.

### Tests
- New \`server/__tests__/middleware/auth-session-liveness.test.js\`: revoked session rejected on the very next request, liveness independent of \`tv\`, fail-closed on a missing row, the 30s cache bounded by eager invalidation, impersonated tokens keep their dedicated \`IMPERSONATION_ENDED\` path, and \`terminateSession\` drops the cached answer. Red-first: 4 of 8 failed before the middleware wiring.
- \`students-portal-cascade.test.js\` (+2) and \`students-guardian-email-sync.test.js\` (+1 assertion) now pin the token bumps on deactivate, reactivate and guardian unlink. Written red-first.
- Regression sweep: 11 session/auth suites (129 tests) and 7 students suites (113 tests) green.

---

## [v5.297.2] - 2026-12-14 - fix(users): /me no longer ships credential fields to the browser

Found by the December 2026 security audit (`docs/SECURITY-AUDIT-2026-12.md`, finding P0-1).

### Fixed
- **`GET/PUT /api/users/me` bypassed `safeUser()`.** Both routes built the response with a manual spread that deleted exactly three of the twenty fields `safe-user.js` lists — so `pinHash` (a 4-digit PIN: instant offline crack), `loginOtp` (SHA-256 of a six-digit code: reversible in under a second), `resetToken`, `tempPassword`, `twoFactorSecret`, `mfaSecret` and the rest rode out to every browser that loaded the profile. `safe-user.js` states the contract: "Every auth response must build its user through `safeUser()`; never spread a raw user document into JSON." Both routes now call it; `id`/`photoUrl` assembly is unchanged.
- `POST /api/users/invite` was audited alongside and left as-is deliberately: a freshly-created user document carries none of the other secret fields yet, and its `tempPassword` in the response is intentional (the admin UI shows it once).

### Tests
- New `server/__tests__/routes/users-me-secret-fields.test.js`: asserts the response omits every field in `USER_SECRET_FIELDS` (imported from `safe-user.js`, so a field added there is covered automatically) on both GET and PUT /me, and that the public fields the profile page needs (`id`, `name`, `email`, `photoUrl`) survive. Written red-first: both leak assertions failed on `passwordHash`/`pinHash` before the fix.

---

## [v5.297.1] - 2026-12-02 - fix(auth): reset links from a group portal could not find the school

Reported 2026-12-02: a reset link sent from a group portal (for example TIS Group of Schools at `tis.msingi.io`) opened the "Choose a new password" page, but submitting it answered **"School 'tis' not found"**.

### Fixed
- **The reset link names the school, but the request did not.** `_sendResetLink` builds the link on the school's sign-in host and appends `&school=<school-slug>`. For a school in an organisation that host is the **organisation** portal, so the browser sends `X-School-Slug: tis` — the organisation's slug. `tenantMiddleware` only resolves schools and refused the request before the ticket was read.
- `POST /auth/reset-password` now runs `_pinResetSchool` before `tenantMiddleware`. It reads the `school` slug the link carried (request body, then query), resolves that school, and pins it as the tenant. The ticket remains the only authorization.
- A link that names a school which does not exist or is inactive — or a malformed `school` value, including `null` — now answers the same `401 RESET_LINK_INVALID` as a bad ticket. Falling through produced the organisation-slug 404 the fix exists to remove, and made 404/403-vs-401 a school-slug oracle.
- `ResetPassword.jsx` sends the link's `school` slug in the request body.
- **`/auth/force-change` had the same tenant bug.** A school-in-organisation user whose password expired received a force-change ticket from `/auth/login`, but the browser sent the organisation's subdomain as `X-School-Slug` and `/force-change` 404'd. The login `passwordExpired` response now includes `schoolSlug`, and `Login.jsx` passes it to `forceChange` as the same explicit override `verifyOtp` uses.
- **Fail-closed tickets (security).** `passwordTicket.ticketFilter` returns `null` for a missing or non-string ticket. Both `/auth/reset-password` and `/auth/force-change` spread that result into the user query, so a number/object ticket became `{ schoolId }` and selected the school's first user — an unauthenticated password reset. Both routes now reject a ticket that yields no filter.

### Tests
- New `server/__tests__/routes/auth-reset-password-portal.test.js`: group-portal subdomain plus the link's school slug resets the right account; the organisation slug alone is still 404; unknown, inactive, malformed and `null` link slugs answer the generic 401 without a write; a ticket minted for one school cannot be spent at another; the slug may arrive in the query string and is normalised first; a non-string or expired ticket is 401 with no write.
- `auth-force-change-ticket.test.js`: a non-string ticket is rejected instead of matching the first user.
- `auth-session.test.js`: the `passwordExpired` login response carries the school slug for `/force-change`.

---

## [v5.297.0] - 2026-12-01 - fix(subjects): curriculum changes show at once in the markbook and Subject allocation

Asked to confirm that a change in Subjects → Curriculum reaches the markbook and Timetable → Subject allocation. Both read the class curriculum (`class_subjects`), but the Curriculum and Catalog tabs refreshed only their own list. The markbook keeps a class's curriculum for 5 minutes (`['class-subjects', classId]`), so an admin who changed a class's subjects and went back to the markbook in the same session saw the old list until then; Subject allocation (15 s) was refreshed only on the compulsory switch and "match the Catalog", not on add or remove.

- **New** `client/src/pages/subjects/refreshCurriculumViews.js`: one call refreshes `['class-subjects']`, `['subjects-with-curriculum']`, `['student-subjects-counts']` and `['timetable']`.
- **Curriculum tab**: add, remove, compulsory switch, match the Catalog and bulk add all call it.
- **Catalog tab**: applying a subject's setting to its classes, deactivating and reactivating a subject call it.
- Not changed, by design: a teacher's markbook lists the subjects in their teaching assignments, not the curriculum; Kindergarten classes list only their report template's subjects.
- Tests: `server/__tests__/curriculum-refresh-guard.test.js` reads both tabs and fails if a curriculum write is not followed by the refresh.

---

## [v5.296.0] - 2026-12-01 - fix(timetable): bell schedule rows can be switched between lesson and break

Reported 2026-12-01 (a kindergarten): three class bell schedules, edited from the default template, had "Short Break" and "Lunch" saved as lessons and "Period 4" and "Period 6" saved as breaks. The template's break flag sits on its 4th and 7th rows, and the editor had no way to change it, so typing new names and times over the rows kept the old flag. Lessons could be placed in break and lunch, Periods 4 and 6 could take none, and existing Period 4 lessons were flagged for review with stale times. (The three live schedules were corrected by hand the same day with the school's approval.)

- **Editor** (`BellScheduleSlideOver.jsx`): each row has a **Break** tick. A row whose name and tick disagree ("Short Break" not ticked, "Period 4" ticked) is outlined in amber with a note.
- **Server** (`bell-schedule.js` `PUT /`): the response carries `warnings` naming each such row (`_breakFlagWarnings`). The save still goes through: a lesson may be called "Lunch Club". The editor shows the first warning after saving.
- Tests: `bell-schedule-per-class.test.js` ("a row whose name and break setting disagree").

---

## [v5.295.0] - 2026-11-30 - fix(students): correcting a parent email now unlinks the wrong parent

Reported 2026-11-30 (Trinitas): a father saw another family's child's report. His parent account was linked to that child by "Activate all portals" (2026-10-19), most likely while the child's record carried his email by mistake. The school later corrected the record, but nothing ever removes a child from a parent account, so he kept seeing the child. (The live link was removed by hand the same day with the school's approval.)

### Fixed
- **`PUT /students/:id` assumed every guardian-email change was the same person changing address.** Since v5.277.0 it moved the old parent's *login* to the new email. When the new email already had an account the move was skipped and the old parent stayed linked — the reported leak. When the new email had no account, the old parent's whole account (their own children included) would have been moved to the other family's address.
- New `resolveGuardianEmailChange` (`server/utils/guardian-linking.js`) picks the privacy-safe reading:
  - **move the login** only when the old email is on none of that account's other children's records and the new email has no account (same parent, new address — v5.277.0 kept for this case);
  - otherwise **unlink this child** from the old account: the old email still belongs to the parent of other children, the new email already has an account, or the email was cleared. Logged as `parent.student_unlinked` and reported back as `guardianAccountSync[].status: 'unlinked'`.
  - Then `linkExistingGuardians` links the child to the new email's parent account, if exactly one exists.
  - After a move, `relinkByEmail` links every child whose record lists the new email, so a family edited one child at a time ends with one account holding all its children.
- Student Profile shows the "unlinked" message as a confirmation, not an error.

A wrong guess can now only make a parent temporarily lose a child they should see, never see one they shouldn't.

### Tests
- New `server/__tests__/routes/students-guardian-unlink-real-mongo.test.js`: the real route on an in-memory MongoDB — the reported case, correction to a parent with no account, same parent changing address, a family edited one child at a time, clearing an email, one email in two slots, other school untouched. 5 of 7 fail on the old code.
- `students-guardian-email-sync.test.js`: "new address already used by another account" now expects `unlinked` instead of `skipped`.

---

## [v5.294.0] - 2026-11-30 - feat(ops): 5xx alerts are now incidents, not one email per error

Every HTTP 5xx response now updates a MongoDB incident instead of sending its own email. The first alert still arrives immediately; repeats are counted and digested, and the team is told when the error stops.

### Behaviour
- **One incident per fingerprint** - method + normalized route (ids become `:id`) + status + message. A repeat increments that row; it does not send another email.
- **First occurrence** emails active, non-suspended platform operators immediately.
- **Digest**: while an incident is open, at most one update email every 15 minutes, with the running count ("still failing", 137 occurrences).
- **Resolution**: 30 quiet minutes sends one "Resolved" email. If the same error returns later, the incident reopens and alerts again.
- **Storm cap**: at most 20 alert emails per hour per process. Over the cap, alerts are suppressed, not queued.
- **Multi-instance safety**: `platform_incidents.fingerprint` is unique; an atomic `findOneAndUpdate` upsert decides which Render instance owns the first email, and digest/resolve claims are conditional updates too.
- **Recipients**: active, non-suspended `platform_operators`, cached 5 minutes. `PLATFORM_ERROR_ALERT_EMAILS` overrides. If the operator lookup itself fails, `PLATFORM_ERROR_ALERT_FALLBACK_EMAILS`, `PLATFORM_EMAIL`, `SUPPORT_EMAIL` and `SMTP_USER` are used.
- **No response delay**: sending is fire-and-forget; a failing request never waits for SMTP.
- **Privacy**: method, route, status, count, first/last seen, correlation ID, school/user IDs, role, IP, commit, message and stack. Never bodies, names, recipient addresses or tokens; email addresses, bearer tokens and JWTs inside an error message are redacted.

### Files
- `server/utils/error-alerts.js` - incident service, middleware and quiet-period sweeper.
- `server/utils/email.js` - `sendServerErrorAlert` now renders first/digest/resolved emails.
- `server/index.js` - mounts the middleware, reports unhandled errors once, starts the sweeper.
- `server/utils/indexes.js` - unique fingerprint plus open/recent indexes.
- `server/utils/tenant-model.js`, `server/utils/school-backup.js` - classify the platform collection.

### Tests
- `server/__tests__/error-alerts.test.js` (14): first alert, repeat counting, digest, 4xx ignored, path normalization, manual 500s, failed-send retry, quiet resolution, silent close, reopen, redaction, stack capture, recipient override.

---

## [v5.293.2] - 2026-11-30 - fix(auth): "Forgot password" never sent the reset email

Reported 2026-11-30: parents and a principal at the TIS schools asked for a reset link, saw "If that address is on this school's records, a reset link is on its way", and nothing arrived.

### Fixed
- **`sendPasswordReset` was never exported from `server/utils/email.js`.** It has existed since "Forgot password" was added (c7a38b8, 2026-10-29), but it was missing from `module.exports`. `POST /auth/forgot-password` saved the one-hour reset ticket, then `email.sendPasswordReset(...)` threw "is not a function". The route's catch-all answered with the same generic success message (by design, so the page never reveals which emails exist), so neither the user nor the school saw an error. No reset email has been sent since 2026-10-29, on school pages or the group portal, and the `auth.forgot_password_requested` audit entry (written after the send) was never stored. Reproduced on a local API: the log showed the TypeError; after the fix the email is attempted and the audit entry is written.
- Admin-side resets (Users → reset password) use a different path and were not affected.

Anyone who asked since 2026-10-29 must ask again; their old links were never delivered and have expired.

### Added
- `server/__tests__/email-exports-called.test.js`: loads the real `utils/email.js` and fails if any `email.sendX(…)` call or destructured import in server code has no matching export. Route tests mock the email module, so they could not catch this; the new test fails on the old code naming `sendPasswordReset (routes/auth.js:1862)`.

---

## [v5.293.1] - 2026-11-30 - test: guards so a cached query cannot break the markbook again

Follow-up to v5.293.0. Route tests use stand-in queries that can be awaited many times, so a cache holding a real Mongoose Query (which runs once) passed every test and failed live.

### Added
- `server/__tests__/no-query-in-memo.test.js`: scans all server code and fails CI if a cache stores a bare query (no `await`, `.exec()`, `Promise.resolve` or async wrapper). A sweep of the current code found no other case; the scan does catch the 2026-11-29 code.
- `server/__tests__/utils/elective-scope-real-mongo.test.js`: runs the shared curriculum checks on a real in-memory MongoDB in the orders the routes use. It fails on the 2026-11-29 code with the live error and passes now.

No app code change. `fake-tenant-db.js` and the other test stand-ins are unchanged.

---

## [v5.293.0] - 2026-11-30 - fix(markbook): "Internal server error" for teachers in the Indicator markbook and on mark save

Reported by a school on 2026-11-30, during end-of-term marking: every KG teacher got "Internal server error" in the Indicator markbook (Exams → KG class → subject). It worked on Thursday.

### Fixed
- **A curriculum check made twice in one request crashed it.** c729023 (live 2026-11-29 evening) started caching the class's curriculum row per request in `classSubjectRow` (`server/utils/elective-scope.js`). It cached the Mongoose Query object, not its result. A Query can run only once: the second check in the same request (`isInCurriculum` then `isElective`, or the indicator gate run twice) threw "Query was already executed", which became a 500. The cache now holds a Promise (`Promise.resolve(query)`), so the query runs once and every later check shares its result.
- The same pair of checks runs when a teacher saves an ordinary mark (`POST /assessment/marks`: `isInCurriculum` then `isElective`), so that path was exposed too.

The other elective-scope tests use a fake whose `lean()` returns a plain Promise, which can be awaited any number of times, so they passed. New test `server/__tests__/utils/elective-scope-query-once.test.js` uses a run-once fake like Mongoose; it fails on the old code with "Query was already executed". Checked against real Mongoose 8.23.1 too.

No data change.

---

## [v5.292.0] - 2026-11-27 - fix(attendance): an unmarked student is left unrecorded, never saved as absent

Reported by a school: students the teacher did not mark were recorded as absent.

### Fixed
- **Saving a register sent every unmarked student as Absent.** The register page filled a missing status with `'absent'`. The student was filed absent, their parents got an absence alert, and the absentee officer was alerted, though nobody had marked them. Unmarked students are now not sent at all and stay "not recorded". Marking is still not compulsory, so a past day can be filled in for the rest of the class while leaving out a pupil who joined later.
- **Adding a student to a register already saved today no longer needs an amendment.** If the only change is marking students who have no record yet, Save sends just those students. Nothing already filed changes, so the "amend register" confirmation is not shown. Changing a student who is already saved still goes through it, as before.
- Saving with nobody marked says "Mark at least one student before saving." The Unmarked tile says "Not recorded on save", and the save message says how many students were left unrecorded.

No server or data change. Records already saved as absent are not changed: the database cannot tell which of them came from a skipped student.

### Build fix
- **The web app failed to build since 978ce15, so nothing after 04:57 UTC on 2026-11-27 reached the live site.** `RemindersTab.jsx` used a default import for `Pagination`, which has only a named export. It now uses `import { Pagination } from …`, like the other pages. CI runs the server tests only, so it did not catch this.

Files: new `client/src/pages/attendance/registerSave.js` (`buildRegisterSave`); `AttendancePage.jsx`; `grades/components/RemindersTab.jsx`; test `server/__tests__/client/register-save.test.js`.

---

## [v5.291.0] - 2026-11-26 - fix(marks): a mark must belong to a student of that class

Found while testing v5.290.0: the server saved a mark for a student id that doesn't exist.

### Fixed
- **`POST /assessment/marks` and `/marks/bulk` accepted any student id for any class.** A typo or a stale id created a mark for nobody, or for a pupil of another class. A mark is now saved only for a student of this school who is in that class now, was in it in an earlier year (class history), or already has marks in it (so a correction after a move still works). Student status isn't checked, so a withdrawn student's marks can still be corrected.
- A batch with any such student saves nothing and names the students ("Reload the class list and try again").

No data migration. Existing marks are not changed: a check of the live data found 21 marks at one school, and 5 at an old test school, for students whose records no longer exist; they are left as they are. Imports are not covered by this change.

Files: new `server/utils/mark-students.js` (`studentClassProblems`); `assessment.js` (both mark routes); tests `utils/mark-students.test.js`, `routes/assessment-marks-student-in-class.test.js` (older mark-route tests stub the check).

---

## [v5.290.0] - 2026-11-26 - fix(kindergarten): the Markbook offers only the template's subjects for a Kindergarten class

Reported by a school: in a Kindergarten class, subjects left out of the Kindergarten template (e.g. Christian Religious Education) opened in the Markbook as a numeric score grid, and anything typed there would never appear on the Kindergarten report card.

### Fixed
- **Markbook**: for a class with a Kindergarten template, the Subject list shows only the template's subjects (labelled with the template's name). Other subjects are not offered; if one is still selected, the page explains how to add it to the template instead of showing a score grid.
- **Server**: numeric marks (`POST /assessment/marks`, `/marks/bulk`) are refused for a class with a Kindergarten template, for every role. Indicators were already limited to template subjects.

No data migration. Existing marks are not changed. Imports are not covered by this change.

Files: `ExamsPage.jsx` (template lookup before the subject list, filtered list, explanation panel); `assessment.js` (`_kgClassIds` guard); `HelpPage.jsx`; tests `assessment-kg-class-refuses-scores.test.js`.

---

## [v5.289.0] - 2026-11-26 - fix(hr): deleting staff ends their login and never strands their classes

Reported by a school: a staff member deleted in HR still appeared in Settings → Users and could sign in, and the classes she taught showed "Not current" while her other record showed nothing assigned.

### Fixed
- **HR → Delete Selected found the login only by an exact match on the staff record's email.** A login with a different email, or the same email in different capitals, was left active. The login linked to the record is now found first, then the email ignoring case.
- **Teachers page → Remove never touched the login.** It now ends it too.
- **Deleting staff left their teaching assignments and timetable lessons pointing at the deleted record**, so classes showed "Not current" and the work did not follow the person. A staff member who still teaches a subject, has active timetable lessons, or is form / assistant form teacher of an active stream is now not deleted; the result says what they still have, to hand over first (Timetable → Allocation → Change, which can move the lessons).
- Nothing recorded who deleted staff. Each deletion now writes an audit entry.

### Changed
- The login is **switched off, not deleted**, and signed out everywhere, as Settings → Users → Remove does: it moves to Removed users and can be reactivated. Someone who is also a parent at the school keeps parent access only.
- You can't delete your own staff record, and only an administrator can delete an administrator's.
- HR's result banner lists any staff not deleted, with the reason.

No data migration. Existing data is not changed. One school's stranded assignments and lessons from before this fix were moved to the right record by hand on 2026-11-26.

Files: new `server/utils/staff-removal.js`; `server/routes/teachers.js` (`DELETE /bulk`, `DELETE /:id`); `HRPage.jsx`, `TeacherList.jsx`, `HelpPage.jsx`; tests `teachers-delete-ends-login.test.js`.

---

## [v5.288.0] - 2026-11-26 - feat(lessons): filter coverage on screen; export the whole school, a department or a subject

Asked for by a school: see coverage per class, subject or department on screen without downloading, and download the whole school.

### Added
- **Lessons → Overview filters**: Department, Class, Stream (once a class is chosen), Subject and Teacher. They combine (e.g. Sciences + Form 2). The table shows only the matching rows, with a total ("9 of 16 items covered, 56%"). Each list offers only values that exist with the other filters chosen. A **Department** column is added.
- **Export follows the filters**: with none, it is the **whole school**. PDF or Excel (CSV), with or without every topic. The search box narrows the table only.
- A PDF listing every topic is limited to 150 class-subjects (it is printed by one shared browser on a small server); the page says so and offers CSV, which has no limit.

### Fixed
- **The Overview's department filter used the department copied onto each teaching assignment when it was created**, which most assignments don't have (75 of 76 on the demo school), so it found almost nothing. The department now comes from the subject's current department (Subjects & Departments); the copy is used only when the subject has none.
- Overview filters that aren't plain text are ignored instead of reaching the database query.

No data migration. Nothing is written except the export audit entry.

Files: `coverage-report.js` (`findAssignments`, combinable `assignmentFilter`, department in `fillNames`, Department column); `lessons.js` (`/summary` uses `findAssignments` and returns `departmentId`/`departmentName`; `/coverage-report` takes any mix of filters); `LessonsPage.jsx` (filter bar, `CoverageExport` follows it). Tests: `coverage-report.test.js` (now 18). Checked on a local copy of the demo school: 41 filter combinations (whole school, each department, class, subject and teacher, and a mix) give the same rows and totals on screen and in the export.

---

## [v5.287.0] - 2026-11-26 - feat(lessons): export coverage per teacher or per class / stream

Asked for by schools: share lesson coverage progress outside the platform.

### Added
- **Lessons → Overview → Export coverage**: one teacher, or one class (all streams or one stream), as **PDF** or **Excel (CSV)**. **List every topic** adds each topic and subtopic with Covered / Not yet and the date covered.
- Same people as Overview (admins, deputies, heads of department, section heads), and exactly the Overview's figures: same topics, same stream rules (a whole-class tick counts for every stream unless that stream unticked it; a stream's tick counts for that stream only), whole-class ticks only (marks for individual students are not class progress). The report says so at the bottom.
- A stream's export also lists the subjects taught to the whole class. A subject with no topics shows 0 / 0 with no percentage, not 0%.
- Each export is written to the Audit Log (`lessons.coverage_exported`).
- CSV cells that would run as a spreadsheet formula (starting with = + - @) are made plain text.

### Fixed
- **Lessons → Overview showed no teacher name** for teaching assignments saved without one (imports, seed data). Names now come from the staff, class, subject and stream records, the same way Teaching Assignments already names teachers (v5.270.0). A saved name is never replaced. A class whose record no longer exists shows as "(class not found)" in exports.

No data migration. Nothing is written except the audit entry.

Files: new `server/utils/coverage-report.js`; `lessons.js` (`GET /coverage-report`, `/summary` names); `client.js`, `LessonsPage.jsx` (`CoverageExport`). Tests: new `coverage-report.test.js` (13). Checked on a local copy of the demo school: all 76 Overview rows match the export, by teacher (10) and by class (9); 74 rows that had no teacher name now have one; PDF and CSV download from the page.

---

## [v5.286.0] - 2026-11-25 - fix(backups): every record a school has, checked, and a way to put it back

The nightly backup followed a hand-kept list, and about 60 kinds of record added since were never in it, among them streams, payroll, lesson plans, KG marks, custom roles, published timetables and staff documents. There was no tool to put records back.

### Changed
- **Backups hold every collection with the school's records**, except a short list with reasons (`EXCLUDED`, `utils/school-backup.js`): sign-in data and tokens, job queues, sent-markers, the platform's own records. New features are included by themselves.
- Written as a stream, compressed, encrypted as before; ids, dates and files keep their type (`.ndjson.gz.enc`; plain JSON before turned ids into text, so it could not be restored). A school is never held in memory at once.
- **A file counts only after it is read back and checked.** A failure is logged to `backup_logs` (it was only printed).
- Suspended schools are backed up too; demo copies are not.
- The super admin's JSON download holds the same records.

### Added
- `server/scripts/restore-school-backup.js`: adds the records a school has lost, matched by id. Reports unless `--apply --confirm <schoolId>`; never changes or deletes a record; refuses a damaged file or another school's before writing anything.
- `server/scripts/check-backups.js` (reads only): are backups running, encrypted, stored, and complete.
- A backup suddenly less than half the size of the one before no longer pushes out the older ones.

### Security
- **PIN hashes, temporary passwords and Google access tokens were in the backup files.** No longer.

### Fixed
- **Pruning matched school names by their start**, so "Trinity" could delete "Trinity College"'s backups, and two schools of one name overwrote each other's. Files now carry the school's id.
- Only the first 1,000 stored files were listed when pruning.

Nothing is deleted or changed in the database. v5.285.0 also added clinic visits to `TENANT_COLS` in `platform.js`: that is not a backup list but what is deleted with a school from the platform console.

---

## [v5.285.0] - 2026-11-25 - feat(medical): open a clinic visit; fix(security): who sees medical records

Asked for by a school: the nurse logs a full visit, but Visits showed only the student, complaint, outcome and date.

### Added
- **Medical Centre → Visits: open a visit** for everything logged, who recorded it, when, and the student's other visits. Filter by student and dates. Opening one is written to the Audit Log (`medical.visit_viewed`, once per person and visit in 10 minutes).
- **Clinic-only notes** on a visit: never sent to parents, Weekly Snapshots or alerts.
- **Medical Centre → Settings** (admin, or the new row): parents can read the visit notes (on, as before); name the complaint in the parent's alert (**now off**: it can show on a locked phone).
- **Settings → Roles & Permissions → Medical Centre**, three rows instead of rules in code: **Student Medical Profile**, **Clinic-only Notes** (both follow View / Record Clinic Visit until ticked; the admissions officer keeps the profile) and **Medical Centre Settings** (admin only until ticked).

### Security
- **The student medical profile was sent to anyone who could open a student**, including teachers of other classes. It now needs its own row: in the student record and list, the student export, and the teacher portal (which showed free-text notes). Without it: the emergency contact, plus the condition flags for those with Medical Alerts (own students only). A save by someone who can't see the profile can't change or empty it.
- **Saving a role with only "View Medical Alerts" ticked let it read clinic visits in Weekly Snapshots**, and, where the other rows were never saved, the visits themselves. Alerts alone now opens alerts only (`utils/medical-access.js`).
- **A teacher could open any student's Weekly Snapshot by its address.** Now their own students (data visibility) or a class they are form teacher of.
- **A parent or student whose role was given View Students could open another student's record by its address.** Now only their own.

### Fixed
- Clinic visits were missing from the school's own backups.
- The Medical Centre tabs come from the server's own rights check, so a tab is never shown to be refused.

No data migration. Saved visits are not changed.

---

## [v5.284.0] - 2026-11-25 - feat(report-cards): subject teachers' names are saved when a report is published

The name beside a subject comment was looked up each time a report was opened, so after a change of teacher an old report showed the new teacher's name beside the previous teacher's comment, or no name.

### Added
- **Publishing saves the subject teachers' names** on each report, as it already did the class teacher and principal.
- **Publish Report Cards → Confirm** lists the names that will be saved, by stream where they differ, and subjects with no teacher. Publishing again after a change lists each name that differs and asks: keep the published names, or use the new ones. `GET /report-cards/publish-names`; `keepTeacherNames` on `POST /report-cards/publish`.

### Unchanged
- Reports already published are not edited and still follow the assignments: who taught at the time was not recorded. Publishing them again saves the names.
- A subject with no teacher at publishing shows one assigned later.
- Kindergarten reports have no subject comments, so no names. The verification code is unaffected.

No data migration, no permission change.

---

## [v5.283.0] - 2026-11-25 - feat(lessons): topics ticked for the whole class count for every stream

Topics ticked before a class had streams (or before its teacher was moved to one, v5.282.0) didn't count for the stream: its teacher saw 0%, the HOD overview listed them as behind, and the same topics looked untaught. Students and parents already saw those ticks.

### Changed
- **A whole-class tick counts for every stream of the class**: Topics & Coverage, My Classes, the HOD overview and pending list, the teacher dashboard and reminder emails. A stream's own tick still counts for that stream only.
- **Unticking from a stream affects that stream only.** The whole-class tick is kept for the other streams (`notForStreams` on the record). The page says so first. Any teacher of the subject in that stream can do it, whoever ticked it; their own stream's ticks keep the own-records rule.
- One student's ticks from before streams show in that student's stream, and no other.
- **Lesson plans:** plans made for the whole class stay listed in the stream and count in the weekly "planned" status. A whole-class lesson of a teacher who has only one stream of that class counts as that stream's lesson (it showed as "no matching teaching assignment").

### Fixed
- The HOD overview, pending list and teacher dashboard counted records, not topics, so a topic ticked twice, or at topic level when it has subtopics, could overstate progress. They now count the same way as My Classes, so some percentages may go down.
- Reminder emails added all streams' ticks together (one finished stream could silence another's reminder) and expected topics of other classes.

Saved ticks are not changed. No data migration, no permission change.

---

## [v5.282.1] - 2026-11-25 - fix: report cards name the right subject teacher; v5.282.0 audit fixes

### Fixed
- **Report cards could name another stream's teacher.** They took the first assignment found for the subject in the class and ignored the stream (and a leftover whole-class row could win). Now: the teacher of the student's own stream, else a whole-class teacher, else no name. A published report uses the stream it was published for; an elective's teacher counts for every stream. Single and bulk PDF, on-screen report and both previews use the same rule. Imported assignments with no stored name use the staff record.

Found auditing v5.282.0:
- **Marks, KG marks and registers saved before a class had streams were hidden from a stream's teacher**, so the Markbook or register looked empty. They now see those records for the students in their own stream, and no others. Saved records are not changed.
- **A mark saved before streams can be removed by the stream's teacher** (it was refused).
- **The timetable generator placed a stream's full week on top of whole-class lessons already there.** Those lessons now stay and count towards each stream, as in Lessons to place. The pre-check names whole-class assignments that would be placed twice.
- **Change teacher → move lessons** on a stream row left whole-class lessons with the old teacher. They move too when the class has one stream. With several, they stay: they are also the other streams' lessons.

No data migration, no permission change.

---

## [v5.282.0] - 2026-11-25 - feat(timetable): move a leftover whole-class teacher to their stream

Reported by a school: in KG1 - RUBY, Subject allocation kept refusing the correct CRE teacher. The row being edited was a leftover: its teacher had been assigned to the whole class, and the class now needs one teacher per stream. **Add teacher** there was always refused ("select which stream this teacher covers") with no stream to select, and the row to use, the stream's own, was much further down.

### Added
- **Subject allocation → Move to stream** on leftover rows. The teacher, lessons per week, doubles and room are kept. One stream: one click and a confirmation. Several: choose them, and whether they are taught together. A row linked "taught together", a teacher who has left, and a teacher already on that stream are refused with the reason. `PUT /api/teaching-assignments/:id/streams`.
- **Needs a stream** filter, count and status. The row and its class say why, and how many active students are in no stream (a stream teacher doesn't see those students).
- Adding a stream, making a subject compulsory in a class, and "match the Catalog" list the teachers who will need a stream. Nothing moves automatically.

### Changed
- A leftover row sits just above its stream rows and no longer offers Add teacher or Change (Add was always refused; Change left it a leftover).
- `diagnose-stream-ambiguous-assignments.js` also reports classes with one stream (it skipped them), matches both class id forms and names the teacher when the row is keyed by login id.

### Safety
- Draft lessons, registers, marks and lesson plans are not touched. The teacher's access narrows from the whole class to the chosen streams. All writes are scoped by school; a failed or overtaken move leaves nothing behind.
- Same people as every other allocation change. No data migration, no permission change.

---

## [v5.281.1] - 2026-11-24 - fix(security): the generic collections route is admin only

### Security
- `/api/collections/*` is now limited to admin and super admin, for reading and writing. It returned whole collections and checked only the module grant, so other roles could reach more than their own screens show. Nothing in the web app uses it; messages stay refused for everyone.
- Refusals are written to the audit log (`collections.refused`), once per person, collection and action in 10 minutes.

No data or permissions change.

---

## [v5.281.0] - 2026-11-24 - feat(messages): Read All Messages (Oversight) with reply reminders; fix(security): messages on the generic route

### Security
- **Anyone with View Messages could list every message in their school through `/api/collections/messages`** (parents and students included), and anyone who can send messages passed its check to edit other people's. Messages are now refused on that route for every role. No screen used it. The route's other collections are unchanged by this entry.

### Added
- **Settings → Roles & Permissions → Messages → Read All Messages (Oversight)** (View). Strict and off for every role, admin included, until ticked for a role or a person; an administrator can tick it. A tick on a parent or student role has no effect, and a super admin gets it only once the school has ticked it for someone.
- **Messages → Oversight** for those ticked: conversations between families (parents, guardians, students) and staff, who is waiting for a reply and for how long, search, 7/30/90 days.
- **Remind to reply:** sends the staff member an in-app reminder (push and email follow the school's New message switches) without the message text, at most once per conversation in 12 hours, only while the family is waiting.
- Opening a conversation and sending a reminder are written to the audit log. Nothing is marked as read; it can't reply, edit, delete or open attachments.
- Not included: staff-to-staff messages, announcements, group sends, replies on behaviour entries, conversations with a counsellor, nurse or similar, and conversations with leadership unless the reader is an admin or the principal.
- While a school uses it, staff, parents and students see a line on their Messages screen saying authorised staff can read messages.

### Database
- New index `messages_school_date` on `messages`. No messages are changed.

---

## [v5.280.2] - 2026-11-24 - feat(markbook): comments open with the marks

### Changed
- **No separate lock to open for comments.** In the Markbook, if an assessment takes comments and its marks can be entered for a learner, the comment can be too, whatever was published before.
- **Unlocking marks opens their comments.** When marks are unlocked after a report was published (Exams & Assessment → Review), that report's comments open with them, and lock again when the marks do.
- The refusal now points to unlocking the marks.

No comment that could be written before is locked by this. No data changes; published reports do not change.

---

## [v5.280.1] - 2026-11-24 - fix(markbook): End-Term comments stayed locked for some learners

### Fixed
- **End-Term comments were refused for learners whose Whole Term report was published on or after the day End-Term started.** v5.280.0 opened the box only for an assessment starting after the publish day. It now goes by what the published report contains: the box opens for a scheduled assessment that report has no marks for, once it has started or once the learner has a mark for it. A report that already contains End-Term stays locked, as before.
- The refusal says when comments open again, if a later assessment is scheduled.
- **Comments showed "Not saved yet" for longer than the save took:** each box waited for the whole class list to be refreshed. A saved comment now shows straight away.
- A comment that could not be saved says so, with the reason, under its own box.

No data changes; published reports do not change.

---

## [v5.280.0] - 2026-11-24 - feat(report-cards): Mid-Term and End-Term comments, one box per term and year

### Changed
- **Comments typed in the Markbook print on the report whichever Report Cycle is used.** A Mid-Term or End-Term report read only comments typed in Report Cards with that cycle picked, so Markbook comments printed blank. A comment typed for the cycle still wins, subject by subject.
- **A published cycle report keeps its own comments** when it is published again after the Markbook box has moved on to a later scheduled assessment. A correction made before then still reaches it; later corrections are made in Report Cards with that cycle picked.
- **The Markbook comment box opens again after a Whole Term report is published, by the assessment schedule:** once a later assessment in that term has started. With nothing scheduled later it stays locked, as before (admin unlock unchanged). The published report does not change.
- **The box is empty in a new academic year.** Earlier years' comments stay saved and show when that year is picked. An archived year's comments can be read, not changed.

### Fixed
- Publishing Term 2 could hide Term 1's report from parents in an academic year whose terms were saved without ids.
- Last year's published report locked this year's comments for the same term.
- Report Cards: a card that loaded before its saved remarks stayed empty and could save that emptiness when the class, term, year or cycle was switched; a card also kept the previous term's remarks on screen when switching.

### Unchanged
- A second Whole Term publish in a term still replaces the first for parents; reports under different Report Cycles stay side by side. Parents still see the latest 6.

### Database
- `report_card_draft_comments`: unique index `rcdc_student_term_cycle` replaced by `rcdc_student_term_cycle_year` at startup. No comments, marks or published reports are changed; a comment saved before this version gets its year the next time it is saved.
- `scripts/check-report-comments.js`: read-only check to run on the server.

### Help Centre
- New: Mid-Term and End-Term comments. Corrected: what Edit on Manage Draft Comments lets a teacher do.

---

## [v5.279.3] - 2026-11-23 - fix(report-cards): report card settings follow their own Settings rows

### Fixed
- **Report card settings were open to anyone with Report Cards Edit on any row.** Ticking Edit on "Manage Draft Comments" so teachers can write subject comments also let them change these by calling the server directly (the screens already hid them):
  - the comment approval workflow, which now needs Admin or Edit on **Configure Approval Workflow**;
  - the publication policy, which now needs Admin or Edit on **Configure Publication Policy**;
  - the report label (e.g. "Mid-Term Report"), which now needs Admin or Create on **Generate / Publish Report Cards**, the same right that shows the label box.
- Report Cards → Settings shows the Workflow and Publication Policy tabs only to those allowed to change them.
- Both rows are now strict when one person grants them to another (an admin can still grant them).

### Help Centre
- New article: which row to tick so teachers can save subject comments (Edit on **Manage Draft Comments**).

No data changes. Admins and anyone with these rows ticked keep what they had; the screens already worked this way.

---

## [v5.279.2] - 2026-11-23 - feat(markbook): comment status colours, one Save for marks and comments, progress line

### Changed
- **Markbook comment boxes show their state:** orange when there is no comment yet, amber with "Not saved yet" after editing, green with a tick once saved. Green comes from the saved comment, so it stays after a reload. A characters-left count shows while typing.
- **One button saves marks and comments** ("Save marks & comments"). A comment still saves on its own when the teacher leaves the box; a comment already saving is not sent twice.
- **Progress line above the grid:** "Marks 12/19 · Comments 7/19".
- **Unsaved comments are protected like unsaved marks:** they are saved before switching class, subject or assessment, and leaving the page warns first.

Screen only: no server, data or permission changes. Comments save through the same endpoint as before.

---

## [v5.279.1] - 2026-11-23 - feat(settings, help): search in Per User permissions; Help Centre brought up to date

### Added
- **Settings → Roles & Permissions → Per User: search by name, email or role.** Typing "principal", "head" or a custom role's name lists everyone holding that role. The list shows how many match, and roles show by their display name (a custom role's label, not its key).

### Changed
- **Help Centre** articles now cover the November releases:
  - **Subjects:** why enrolment counts can be lower than expected; enrolling doesn't add a subject to the curriculum; the Catalog's compulsory setting versus a class's own setting.
  - **Students:** class history per year.
  - **Exams:** who can start, complete or cancel an exam.
  - **Grades:** the Markbook's "none scheduled"; importing past years' results; who manages Kindergarten indicators.
  - **Report Cards:** issuing a past year's report cards; parents are not notified for past years; removing empty subjects from Kindergarten reports; the full permission list.
  - **Lessons:** per-student coverage; Manage All Lesson Plans.
  - **HR and Behaviour:** their new rows.
  - **Roles & Permissions:**
    - "I ticked every box, why is something still refused?";
    - the former admin-only actions and their rows;
    - accounts with two roles;
    - setting permissions for one person.
  - **Data:** past results import and its undo.

---

## [v5.279.0] - 2026-11-23 - fix(permissions): what Settings grants is what the system allows
