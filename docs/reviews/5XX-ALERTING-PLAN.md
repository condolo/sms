# 5xx Remediation & Alert Delivery Plan

Date: 2026-12-04
Production commit: `2e83ca9` (`fix(mobile): robust device registration against stale unique indexes`, PR #49)
Remediation worktree: `C:\Users\hp\Downloads\Orwa\sms-5xx` (branch `fix/5xx-alerting`, from `origin/main`)

## 1. What happened

The platform Error Log recorded server 500s while users received no 5xx alert emails. The 24h view showed three samples across two fingerprints; the 7d view showed the problem is wider.

| Route | Status | Count | Last seen | Exact diagnostic | Request id | Assessment |
|---|---:|---:|---|---|---|---|
| `/api/auth/login` | 500 | 2 | ~7h | `Expected property name or '}' in JSON at position 1 (line 1 column 2)` | `9f79a9fa-2ece-40f4-9cfe-b1af8cbd990f` | Body-parser SyntaxError misclassified as 500 |
| `/api/auth/reset-password` | 500 | 3 | ~45h | same JSON parse exception | `9b4ddff0-8a27-4a81-99d5-41ec940087b4` | Same global defect |
| `/api/auth/forgot-password` | 500 | 1 | ~45h | same JSON parse exception | `4ec0117b-839f-4e18-940d-0221b9e1b696` | Same global defect |
| `/api/auth/force-change` | 500 | 1 | ~45h | same JSON parse exception | `5e724f81-20ed-4249-8199-58c606581cac` | Same global defect |
| `/api/mobile/devices` | 500 | 1 | ~21h | `SERVER_ERROR — Could not register this device` | `044e3e7f-2250-4610-a64e-42a59efea315` | Pre-dates PR #49; #49 deployed 2026-12-03 22:13 UTC |
| `/api/assessment/marks/bulk` | 500 | 14 | ~94h | `Query was already executed` (PR #42 analysis) | not captured | Cluster pre-dates the main-branch fix; verify |
| `/api/indicator-marks/definitions` | 500 | 14 + 13 | ~106h / ~93h | `Query was already executed` | not captured | Same cluster; verify |
| `/api/indicator-marks/definitions/copy-from-cycle` | 500 | 10 | ~94h | `Query was already executed` | not captured | Same cluster; verify |

**Key finding:** seven of the 5xx samples (login, reset-password, forgot-password, force-change) are one defect: invalid JSON is parsed by `express.json()`, and the resulting `SyntaxError` (`status = 400`, `type = 'entity.parse.failed'`) is turned into a 500 by the global error handler. This is not a v5.297.1 auth regression.

**Separate defect:** zero alert emails were delivered even though the platform Diagnostics test email succeeded (`smtpReady: true`, `PLATFORM_EMAIL=support@msingi.io`). SMTP is healthy; the alert path is suppressed or lost.

## 2. Root-cause map

| # | Root cause | Status | Confidence | Impact |
|---|---|---|---|---|
| 1 | Global error handler maps body-parser `SyntaxError` (400) to 500 | Confirmed: `server/index.js:659-673`, hard-coded 500 at `:672`; parser error carries `status/statusCode = 400`, `type = entity.parse.failed` | High | 7 misclassified 5xx; misleading alerts/metrics |
| 2 | 5xx alert email never delivered despite healthy SMTP | Under investigation (Agent C) | High that it is code/logic | Operators blind to production failures |
| 3 | Mobile device registration 500 | Fixed by PR #49; verify | High | Device registration failed before 2026-12-03 22:13 UTC |
| 4 | Indicator/assessment `Query was already executed` cluster | Fixed on main per PR #42 closure; verify | Medium | Teacher mark/indicator writes failed ~93-106h ago |
| 5 | Auth reset/forgot/force-change regression from v5.297.1 | Ruled out: all four are the same pre-router parser error; auth code never runs | High | No separate auth fix needed |
| 6 | Non-string `newPassword` skips the length guard and bcrypt rejects -> route-level 500 | Confirmed pre-existing (`server/routes/auth.js:1783, 2082`) | High | A malformed client can create a false 5xx/incident |

## 3. Workstreams and ownership

### W0 — Evidence lock (me, in progress)
- Capture exact diagnostics for every 5xx fingerprint before the 7-day retention window closes.
- Correlate timestamps with deploys (PR #47, #48, #49).
- Record recipient/operator configuration from the platform Team page.
- **Done when:** evidence table is complete; key request ids are recorded.

### W1 — Error classification (P0) — COMPLETE
- **Owner (implementation):** `ses_dc05a2322ffeO7MB4QnTx86j5U`
- **Scope:** `server/index.js` global error handler; regression tests.
- **Fix:** `const raw = Number(err && (err.status || err.statusCode)); const status = raw >= 400 && raw <= 599 ? raw : 500;` in the global handler. 4xx answers the app's `{ success:false, error:{ code, message } }` envelope (`INVALID_JSON`, `PAYLOAD_TOO_LARGE`, `BAD_REQUEST`); 5xx keeps the existing `{ error: 'Internal server error' }`. Only 5xx sets `res.locals.errorAlerted`, logs `[SERVER ERROR]`, reaches Sentry and calls `errorAlerts.notify(..., { status })`; `telemetry.recordException` runs for every error so the Error Log retains a 4xx sample. The handler is clamped so a bogus `next({ status: 200 })` cannot become a 2xx response. `server/index.js` now exports `{ app, start }` with `require.main === module` guarding boot; `node server/index.js` and Render's `startCommand` are unchanged.
- **Coverage:** 13 tests drive the real middleware stack; malformed JSON on `/api/auth/login`, `/login-credentials`, `/reset-password`, `/forgot-password`, `/force-change` and `/api/exams` → 400 `INVALID_JSON`, no alert; 413 oversized body; genuine no-status error → 500 with exactly one alert; valid-body controls keep their own 401/400 envelopes; no parser internals or body echo.
- **Result:** focused suite 13/13; full server suite 489 suites / 5404 tests pass.

### W2 — Alert delivery (P0) — COMPLETE
- **Owner (implementation):** `ses_dc063538effeSyiPi8b1qc2ixc`
- **Root causes:** (1) `recipients()` used `PLATFORM_EMAIL`/`SUPPORT_EMAIL`/`SMTP_USER` only in the catch branch, so a successful operator query — even with unmonitored inboxes — excluded `support@msingi.io`; production used exactly two active operator addresses, neither of them `support@msingi.io` (addresses redacted from this document). (2) A resolved-but-empty list was cached for the full 5-minute TTL. (3) `_send` returned `false` with no log when the recipient list was empty and when SMTP returned `false`. The CHANGELOG (v5.294.0) and Diagnostics page both describe `PLATFORM_EMAIL` as an admin-alert recipient, so the old fallback-only reading was a defect, not the design.
- **Fix:** configured platform addresses (`PLATFORM_ERROR_ALERT_FALLBACK_EMAILS`, `PLATFORM_EMAIL`, `SUPPORT_EMAIL`, `SMTP_USER`) are now guaranteed recipients alongside active operators, deduped and valid-email filtered; `PLATFORM_ERROR_ALERT_EMAILS` remains the explicit override. Empty results are cached 30 s, not 5 min. Empty-recipient and undelivered-send paths now log the incident. `ERROR_ALERTS_ENABLED=0` warns at boot. New owner-only canary `GET /api/platform/test-email?alerts=1` runs the real `recipients()` + `_send()` + template + SMTP path, returns the exact recipients and `alertEnabled`, and writes no `platform_incidents` row.
- **Tests:** +11 recipient-resolution tests, +4 canary tests, +5 route tests; focused 32/32, platform/email sweep 338/338, full server suite 489/5404 pass.
- **Production probe after deploy:** `GET https://msingi.io/api/platform/test-email?alerts=1` (owner session). `success:true, alertEnabled:true` proves recipient resolution + SMTP; `alertEnabled:false` means `ERROR_ALERTS_ENABLED=0` in Render.

### W3 — Mobile registration verification (P2) — Agent B — COMPLETE
- **Owner:** `ses_dc06353b1ffengyYRNJbkdNyxe`
- **Result:** pre-#49 `push.js:62-65` let an E11000 duplicate-key error escape into the route catch (`mobile.js:58-64`). PR #49 merged/deployed at 2026-12-03 22:13 UTC, ~13.4h after the last occurrence. The agent reproduced the pre-fix failure and the post-fix pass using #49's regression test. No new code.
- **Residual production checks:** header `X-Msingi-Commit: 2e83ca9`; startup log `[DB] Dropped superseded index mobile_devices.mobiledev_school_user`; `db.mobile_devices.getIndexes()` has no stale unique `{schoolId,userId}`; a second-device `POST /devices` returns 200.

### W4 — Indicator/assessment verification (P2) — Agent E — COMPLETE
- **Owner:** `ses_dc05d9833ffekr51OZz2mnWJuI`
- **Result:** `Query was already executed` cluster is fixed on main by v5.293.0/293.1 (`4330648`, `f6d288e`, `986a407`); current `elective-scope.js` memoizes a Promise, not a Query. Regression tests exist (`no-query-in-memo`, `elective-scope-query-once`, real-Mongo). PR #42 stays closed. No new code.
- **Residual:** verify the production last-seen timestamps against the v5.293.x deploy; capture the method/stack if a row is newer than the fix.

### W5 — Auth cluster verification (P1) — Agent D — COMPLETE
- **Owner:** `ses_dc05d983cffeSIBsEZ3KvHvl3Y`
- **Result:** no v5.297.1 regression. All four auth 500s are the pre-router body-parser error; auth code never runs. Also found a separate pre-existing 500: non-string `newPassword` passes `newPassword.length < 8` and bcrypt rejects (`auth.js:1783, 2082`). Assigned as W8.

### W8 — Password input validation (P3) — COMPLETE
- **Scope:** `server/routes/auth.js` only; reject non-string `newPassword` with the existing 400 before bcrypt; add tests for `/force-change` and `/reset-password`.
- **Result:** 7 guards hardened (force-change, reset-password, change-password, login, login-credentials, org-login). 10 new tests + 206/206 auth-route tests pass. No writes on rejection.
- **Follow-ups (not in this PR):** non-string `identifier` in `_handleLogin` and non-string `email` in `/org-login` can still throw in `.toLowerCase()`; `server/routes/settings.js:336` has the same `newPassword.length` pattern. Flagged for a small hardening follow-up.

### W6 — Verification and release (P0 gate) — verifier + adversarial reviewer + me
- **Verifier:** COMPLETE — `ses_dc01c47a3ffeE7TFYaVufD9svu` reported **PASS**. Focused suites 13/13 (error handler), 32/32 (alerts + canary), 29/29 (auth types); full server suite **489 suites / 5404 tests, 0 failures**, with the raw-jest exit 1 reproduced identically on the pristine `2e83ca9` baseline (485 / 5363, also exit 1 with zero failures), so it is a pre-existing repo condition; `npm test` uses `--forceExit` and exits 0. Independent probes: only the new test requires `server/index.js`; it starts nothing; `node server/index.js` smoke-booted on port 3999 and `/api/health` returned 200; no route sends a 4xx-statused error through `next(err)`; the finish-listener cannot double-send; the canary is owner-gated and writes no incident; tree hygiene clean. Two NOTE-only follow-ups: the canary test's repeated `jest.resetModules()` adds teardown log noise, and the pre-existing untyped `settings.js:336` / `identifier` / org-login `email` paths remain.
- **Adversarial reviewer:** three focused reviews on `nvidia/stepfun-ai/step-5-preview` (reasoning variant `max`), ARTIFACT + CONTRACT only:
  - `ses_dbfd30f6cffeur6YJRdpeyssF8` — error handler.
  - `ses_dbfd30f62ffelx63o8ZOSmMXBC` — alert delivery/canary.
  - `ses_dbfd30f4fffeheibA7f2eF160k` — auth/settings guards.
  All three returned actionable findings; none is noise. Remediation is in progress.
- **Review cycle 1 findings and dispositions:**
  - **CORS blocked origin still 500 + alert (A).** Valid, actionable. A blocked `Origin` is a client refusal, not a server fault; the test enshrined it as the genuine-500 control. Fix: typed `403 CORS_BLOCKED`, no alert; test the real handler separately.
  - **Requiring `server/index.js` still starts telemetry timers, monitoring process handlers and signal handlers (A).** Valid. Fix: gate boot-only setup on `require.main`, correct the comment, restore leaked test env. Module-level route/service requires still run (pre-existing).
  - **No `res.headersSent` guard; already-answered `next(err)` can double-notify (A).** Valid. Fix: standard guard at the top of the handler.
  - **Status clamp accepts non-integers (A).** Valid. Fix: `Number.isInteger`.
  - **4xx branch discards `err.message` (A).** Accepted trade-off: the old handler returned a generic 500, no current producer escapes its local catcher, and echoing arbitrary messages risks leaking internals. Recorded as latent follow-up.
  - **Error Log skips `/api/ops`/`/api/health`; 415 charset is correct HTTP (A).** Contract misreads. The skip list is deliberate; 415 is the correct semantic. Fix comments/changelog, add a 415 test.
  - **Empty list still cached 5 min in the lookup-failure branch (B).** Valid, proven. Fix the catch branch to use the 30 s negative TTL and add a test.
  - **Canary is an uncapped email faucet and writes no audit entry (B).** Valid. Fix: 60 s cooldown, audit entry, cap-remaining disclosure, no incident write.
  - **Canary email indistinguishable from a genuine 500 (B).** Valid. Fix: distinct `kind: 'test'`, `[Msingi] TEST` subject/heading.
  - **Canary success overstates what it proves (cap/Mongo incident store) (B).** Valid. Fix: message/response name the limits; return cap-remaining.
  - **Empty-recipient log names `PLATFORM_EMAIL` even when an invalid override is the cause (B).** Valid. Fix: override-aware hint.
  - **Tests carry production operator addresses, and owner-only is untested (B).** Valid. Fix: replace with `example.test` addresses; add a support-tier 403 test and array/HEAD query tests.
  - **Non-string `identifier`/`email` still 500 on `/login` and `/org-login` (C).** Valid, highest-impact finding. Fix: type-guard the identifier/email before `.toLowerCase()` with the existing 400 envelope.
  - **Same unpatched pattern in `settings.js:336` (C).** Valid. Fix: type-guard `currentPassword`/`newPassword` before bcrypt.
  - **Four of six auth routes have no password-type test; mocks hide the pre-fix mechanism (C).** Valid. Fix: add route coverage and make bcrypt mocks reject non-strings.
  - **Dead guard / inconsistent message in `/change-password` (C).** Valid. Fix: restructure without changing valid-string behavior.
  - **Low findings (guard ordering, test fixture parity, `recipients()` called twice, PII in logs).** Fix the PII log masking and recipient reuse; note the rest.
- **Late reviewer `ses_dbfe52275ffekRVQll7AqdbJHR` (dispatched on the pre-remediation artifact; read the worktree while remediation edits were landing).** Its "artifact is stale" lead finding is a pipeline observation, not a code defect: the four extra `index.js` changes and `settings.js` it lists are the cycle-1 remediation already in flight, and the contradictory CORS test was replaced in the same pass.
  - **Override branch drops active operators (B).** Contract misread. The plan defines `PLATFORM_ERROR_ALERT_EMAILS` as the explicit override, and it is unset in `render.yaml`, so the operator + configured-address path is the production path. Replacement semantics kept; add a test pinning override behavior so the trade-off is visible.
  - **`SMTP_USER` as a recipient risks self-mailing (F).** Contract-mandated trade-off. `PLATFORM_EMAIL` (`support@msingi.io`) and the active operators are included independently, so a no-reply `SMTP_USER` cannot be the only recipient. Note in the changelog that `SMTP_USER` is the last fallback, not the primary.
  - **`_releaseSendSlot` removes by value (L5).** Pre-existing, not a contract violation; a same-millisecond double failure can under-enforce the hourly cap by one. Recorded as a follow-up, not patched in this change.
  - **Error-Log/telemetry test comment and limiter-skip observations (G, L3).** Already covered by cycle-1 comment corrections; the test asserts the handler's call, not a database row, and will say so.
  - **`/login` + `/org-login` non-string identifier/email (J) and missing `/change-password` coverage.** Already in the cycle-1 auth remediation scope above.
  - **Canary bypasses `_capExceeded` (D), real recipient path not exercised (K), unbounded sends.** Covered by the cooldown, audit, labelled `[Msingi] TEST` template and new fallback/override tests in the cycle-1 remediation scope.
- **Remediation cycle 1:** COMPLETE. Two disjoint passes on `nvidia/stepfun-ai/step-5-preview`:
  - Error pipeline/alerts: `IS_MAIN` gating, `403 CORS_BLOCKED`, `headersSent` delegation, integer clamp, 415 handling, catch-branch 30 s cache, masked logs + override-aware hint, canary cooldown/audit/`capRemaining`, distinct `[Msingi] TEST` template/footer. 18 + 33 + 13 + 5 focused tests, 184-test email/platform sweep, all green.
  - Auth/settings: non-string `identifier`/`email`/`orgSlug` guards on `/login` and `/org-login`, `/change-password` cleanup, `PUT /api/settings` guard; 17 new all-route tests, 7 settings tests, faithful bcrypt mocks and zero-write assertions. 111/111 focused, 338-test auth/settings sweep, 3,526-test routes sweep, all green.
  - Reviewer PII finding closed: no production operator addresses remain in the test tree.
  - Negative controls proved the new tests fail when each guard is removed (settings 4/15, auth 9/17, force-change/reset 3 failures including a real 500).
- **Cycle 2 (frozen artifact `C:\Users\hp\AppData\Local\Temp\opencode\5xx-final-artifact.txt` + contract `5xx-final-contract.md`):**
  - **Independent verifier `ses_dbf8ae7bcffeX5ySUcAPJQmHQZ` — PASS WITH TRADE-OFFS.** 8 focused suites **111/111**, exit 0; full server suite **491 suites / 5452 tests**, exit 0, no baseline needed. Live probes: `require('../index')` exports `{app, errorHandler, start}` with no signal listeners, no port, no `monitoring.init`/`telemetry.init`; `node server/index.js` → `/api/health` 200; malformed JSON → 400 with zero `[SERVER ERROR]`/alerts, genuine 500 → exactly one; 403/413/415/fractional statuses classified; real telemetry middleware stored the corrected 400/415 rows; recipient resolution deduped; canary owner-only, throttled, no incident. Mutation tests: removing the 4xx branch failed 10 tests; removing the identifier guard failed 3 with real 500s. Residuals: operator addresses in this doc (redacted), CHANGELOG totals (updated below), the status-comment overstatement (fixed), and CORS 403 only observable under `NODE_ENV=production` (pre-existing).
  - **Reviewer A `ses_dbf8ae7aeffe02500B610PITOb` — BLOCK** on four repairable items: (F1) `email.js` still logged and persisted the full recipient list on an undelivered send — now masked in both the log and `email_failures.to`; (F2) `sendTestAlert` omitted `capRemaining` on the throttled/no-recipient/thrown exits — now returned on every exit and pinned; (F3) `node server.js` became a silent no-op — `IS_MAIN` now recognizes the root entry point; (F4/F5) H1's no-log/no-Sentry branches and H6's store write were unpinned — assertions added and a real telemetry+Mongo test added. Same review: self-send via `SMTP_USER`, per-process throttle and the no-recipient/thrown exits' lack of cooldown recorded as trade-offs; the canary's own 500 opening a genuine incident is inherent to it being a real HTTP 5xx and is noted.
  - **Reviewer B `ses_dbf8ae791ffeKYxjLyNyJ0AQIh` — PASS WITH TRADE-OFFS.** A1–A4 hold, guards load-bearing (21/42 fail on the reverted copy, 13 with real 500s), valid strings unchanged. Two same-class sibling 500s outside the contract's letter: `PUT /api/settings {name:123}` → now 400 `Name must be text.`; `POST /api/auth/verify-otp {otp:654321}` → now 400 `userId and otp required`. `/change-password` message remap, `/org-login` 404→400 for a non-string password and the zero-write assertions' corroborating-only role recorded as noise/trade-off.
  - **Remediation cycle 2:** `email.js` recipient masking on skip/success/failure logs and the failure row; `sendTestAlert` `capRemaining` on all exits; `server/index.js` treats `server.js` as a boot entry; comment corrected; non-string `name` and `otp` guards; `error-handler-status.test.js` now asserts no `[SERVER ERROR]`/no Sentry for 4xx and one of each for 500; new `email-recipient-masking.test.js` and `telemetry-error-status.test.js`; `error-alerts.test.js` pins `capRemaining` on every exit; `settings-password-paths.test.js` +6 name tests; `auth-mobile.test.js` +1 OTP type test.
- **Cycle 3:** re-frozen artifact (`5xx-cycle3-artifact.txt`, 146,814 bytes, SHA256 `49BED828CF77A0B547FC9BA0442D68AC269C45DB32CDD7510D2D3FC0FF335211`) and contract (`5xx-cycle3-contract.md`); the artifact was machine-verified against the live worktree — 14/14 checks (live numstat, live diff verbatim, all eight new test files verbatim, `CHANGELOG.md`/`docs/` excluded, no operator addresses, every changed path represented). The verifier flagged an earlier hash value; the difference was the artifact's embedded generation timestamp only — the verifier's byte-for-byte content comparison against the live tree passed exactly. Reviewer A delta re-check (`ses_dbf8ae7aeffe02500B610PITOb`): **PASS WITH TRADE-OFFS** — all five cycle-2 blockers independently closed with evidence (recipient masking on every transport path and in the persisted row; `capRemaining` on all four `sendTestAlert` exits; `node server.js` boots while a Jest require still does not; the no-log/no-Sentry assertions fail if the branches are removed; the telemetry test reads a stored 400 row). Trade-offs accepted explicitly: **(D1)** `email_failures.to` is masked for *every* failed send, so the school-facing SMTP-failure panel now shows `pa***@school.com` rather than the exact bounced parent/staff address — the row is upserted per scope+subject+error+hour, so the address was already a single representative, but the panel loses some diagnostic value; the alternative (masking only platform-alert sends) would narrow the privacy fix and was not worth another 20-minute suite cycle in this release. **(D2)** the `error-alerts` mask shows a one-character local part in full (`a***@x.test`) where the transport mask hides it (`***@x.test`) — cosmetic inconsistency, both masked. **(D4)** the canary reports `capRemaining: 0` without explaining in prose that real incident alerts are currently suppressed; the field is in the response for the owner panel. **(D7)** the `node server.js` recognition is a case-sensitive path comparison; verified by booting it (health 200 on port 3998), with the residual Windows casing hypothesis noted. Noise, recorded not acted on: the thrown `sendTestAlert` exit is correct but unpinned (D3); the "exactly one `[SERVER ERROR]`" assertion is presence-based (D5 — one call site exists); env vars set by two new test files are not restored (D8 — per-file module registry, no effect). The telemetry test cannot prove the production mount order (code-reading only); the stored-400 claim itself is genuinely proven. Cycle-3 verifier (`ses_dbf8ae7bcffeX5ySUcAPJQmHQZ`): **PASS** — 11 focused suites / 143 tests, exit 0; `node server.js` boots (health 200, PID-scoped stop) while `require('../index')` stays inert (no init, no signal handlers, no port); masking proven on the skip/success/failure paths and in the persisted row; `capRemaining` present on all four canary exits; non-string `name`/`otp`/`userId` → 400 with no write; malformed JSON → 400 `INVALID_JSON` with zero `[SERVER ERROR]`, zero Sentry captures, zero alerts and a stored 4xx telemetry sample, while a genuine 500 in the same process produced exactly one alert; removing either new guard made the new tests fail with real 500s in an isolated copy. Full server suite on the final tree: **493 suites / 5,462 tests, exit 0**.
- **Release:** commit, PR, merge, deploy, production checks, 24h watch.
- **Done when:** production shows 400 for malformed JSON, a real 5xx alert email is received, and no new auth/alert regressions appear.

## 4. Sequence and gates

1. **Gate 1 — Diagnosis (now):** W1/W2/W3/W4/W5 reports return. I reconcile and lock the confirmed causes.
2. **Gate 2 — Implementation:** one implementer works in `C:\Users\hp\Downloads\Orwa\sms-5xx` on W1 + W2 (shared `server/index.js`, so do not parallelize these two). W3/W4 stay read-only unless a residual bug is proven.
3. **Gate 3 — Verification:** independent verifier runs the regression matrix; adversarial reviewer attacks the diff. Actionable findings block the commit.
4. **Gate 4 — Ship:** PR -> merge -> Render deploy. Verify the deploy commit and health.
5. **Gate 5 — Production proof:** malformed JSON returns 400 (no alert); a controlled 5xx produces one alert email; 4xx produces none. Monitor 24h for recurrence.
   - Preferred canary: extend the existing owner-only `GET /api/platform/test-email` with an alert mode that calls the real `errorAlerts` send path and returns the resolved recipient list. This proves recipient resolution + SMTP without creating a fake 500 incident. Fallback: an owner-only synthetic-incident endpoint, removed after verification.
   - Also verify the diagnostic `500` fingerprints that pre-date the fix are not recreated after deploy.

## 5. Acceptance criteria

- [ ] Malformed JSON on the four auth routes returns `400 INVALID_JSON`, never 500, and creates no alert.
- [ ] Genuine 5xx from both the global handler and a route-level `res.status(500)` produces exactly one alert per incident policy.
- [ ] 4xx responses never produce an alert.
- [ ] Alert dedupe, digest, and resolution behavior match the documented policy and are covered by tests.
- [ ] No new `/api/mobile/devices` 500 after #49; the stale-index registration path succeeds or returns a 4xx.
- [ ] No new indicator/assessment `Query was already executed` 500s; or a reproduced residual is fixed with a test.
- [ ] Focused tests and full server suite pass; client build only if client code changes.
- [ ] Adversarial review verdict is PASS or PASS WITH TRADE-OFFS; no unresolved actionable findings.
- [ ] Production receives a real alert email; Error Log shows the corrected 400; 24h watch is clean.

## 6. Risks and constraints

- **Do not connect to the production database.** Use the platform UI, Error Log diagnostics, and Render logs.
- **7-day retention:** the oldest cluster (indicator/assessment) is ~4 days old; capture what is needed before it ages out.
- **Do not reopen PR #42.** It was closed as fixed on main; verify before writing code.
- **Do not parallelize W1 and W2 implementation.** Both touch `server/index.js`; one implementer owns the error pipeline.
- **Alert canary must not create noise.** Prefer an admin-only, feature-flagged synthetic incident or a one-off script; remove/disable it after proof.
- **Auth rate limits:** avoid repeated production login attempts; malformed-JSON probes do not authenticate but still consume the IP bucket.
- **Local runtime:** Node is not on the global PATH. Use `C:\Users\hp\AppData\Local\nvm\v22.22.2` (prepend to PATH). The worktree's `node_modules` and `client/node_modules` are junctions to the main checkout; do not run `npm install`.
