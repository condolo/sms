# STRICT-SMTP-PLAN — school SMTP is the school's only sender (v5.297.3)

> Companion to [`5XX-ALERTING-PLAN.md`](./5XX-ALERTING-PLAN.md) (v5.297.2).
> That cycle fixed *why the alerts were not arriving* (a malformed JSON body
> was reported as a 500, and the alert recipient list was wrong). This cycle
> fixes the reason **no platform email can arrive at all**: Zoho blocked the
> platform mailbox, and the code was re-triggering the block every day.

- **Branch:** `fix/strict-school-smtp`
- **Base:** `origin/main` @ `9fefa09` (`feat(settings): make push an explicit, per-event, school-configurable channel (#51)`)
- **Reviewer model:** `nvidia/stepfun-ai/step-5-preview` (provider `nvidia`, status `active`)
- **Status:** see the cycle table at the bottom.

---

## 1. The report

Directly:

> prevent the email from falling back to the platform email if they have their own email — strictly use their smtp
> only use platform smtp if the school has no smtp and limit it to 8 emails a day
> then have well error handling

---

## 2. Diagnosis (before any code changed)

### 2.1 What production actually contained

`GET /api/platform/email-failures?limit=200` on `school-management-ecosystem.onrender.com`
returned **155 rows**, oldest `2026-11-16T09:35:08.964Z`:

| group | rows | what it was |
|---|---|---|
| `via: custom` | 105 | the school's own SMTP failing |
| `via: platform` | 50 | sent through `support@msingi.io` |
| — of those, Zoho-blocked `550 5.4.6` | 49 | the provider refusing the platform account |
| `schoolId: null` | 20 | genuine platform mail (5xx alerts, `/assets/*` 500s) |

Platform-sender volume by day: **43** on 2026-11-16, then 1–16 a day through 2026-12-04.

### 2.2 Root cause 1 — the silent platform backstop

`server/utils/email.js` `_sendAsSchool` contained this block (still on `origin/main`):

```js
/* If custom SMTP failed, retry once with platform SMTP */
if (!result && resolved.isCustom && SMTP_READY) {
  console.warn(`[EMAIL] ⚠️ Custom SMTP failed — retrying with platform SMTP`);
  const platformFrom = schoolName ? `"${schoolName} via Msingi" <${SMTP_USER}>` : PLATFORM_FROM;
  return _send(to, subject, html, {
    from:    platformFrom,
    replyTo: schoolEmail || PLATFORM_EMAIL,
    schoolId,
  });
}
```

Two things are wrong with it:

1. **It sends from the platform account.** The parent receives a mail that looks
   like it came from their school but was actually sent by Msingi's own mailbox.
2. **The retry omits `isCustom`.** `_logEmailFailure` therefore labelled the row
   `via: 'platform'` — *identical* to the label used for "this school has no SMTP
   of its own". The failure feed could not tell the two cases apart.

**The smoking gun** — two rows, **151 ms apart**, same subject:

```
2026-12-03T05:31:13.660Z  via: custom    error "Timeout"
2026-12-03T05:31:14.811Z  via: platform  error "550 5.4.6 Unusual sending activity detected"
```

**The affected schools were all schools with a *working* custom SMTP:**

| school | id | custom error |
|---|---|---|
| Trinitas International School | `sch_trinitas-tis_mrrikecu` | `Timeout` |
| Trinity International Kindergarten | `sch_trinity-tis_mrrim4jd` | `Timeout`, `Invalid login: 454-4.7.0 Too many login attempts` |
| Mascit Lab Academy | `sch_mla_mps8f40a` | `Data command failed: 421-4.3.0 Temporary System Problem` |

All three showed a green **"Custom SMTP active"** badge in Settings while their
parents were being mailed from `support@msingi.io`.

A third defect fell out of the same code: a `Timeout` is an **ambiguous** outcome
(the message may or may not have been delivered), so retrying it through a second
sender could deliver the same message **twice**.

### 2.3 Root cause 2 — the shared demo tenant was never suppressed

Every demo suppression keyed on `school.isDemo`. But `server/scripts/seed-demo.js`
never set that flag on the **shared** demo template — only the per-request clones
carry it (`server/services/demoService.js:389`):

- `sch_demo` — `id: 'sch_demo'`, `slug: 'demo'`, `smtpEnabled: false`
- `sch_demo_21f6e3`, `sch_demo_b84cca` — clones, `isDemo: true`

`server/routes/auth.js` already special-cased `slug === 'demo'` in three places
(lines 592 / 1140 / 3123); `server/utils/demo.js:95-97` did not. So the shared
template sent **25** platform-sender emails (overdue-invoice reminders, weekly
guardian snapshots) — **24 of them rejected by Zoho**. That is a large share of
the volume that got the platform mailbox blocked.

The recurring jobs had the same gap: `billing-cron.js`, `weekly-snapshot-cron.js`
and `plan-cron.js` all queried schools without excluding demo tenants.

### 2.4 Root cause 3 — the platform account is blocked, and only a human can clear it

`550 5.4.6 Unusual sending activity detected` — Zoho's anti-abuse block, with a
link to `mail.zoho.com/UnblockMe`. **No code change can clear this.** It is
recorded here so it is not mistaken for something the fix delivers.

### 2.5 Ruled out (audited, not assumed)

| hypothesis | verdict |
|---|---|
| a call site passes the wrong school id | **ruled out** — `attendance.js:1106` selects by `{ id: schoolId }`, `:1122-1125` calls `email.sendAbsenteeStaffAlert({...schoolId})`, `email.js:1455` forwards to `_sendAsSchool`. No `_id`-vs-`id` mismatch in the mail path. |
| the encrypted password leaks through the API | **ruled out** — `settings.js:465-467` exposes `smtpPassSaved`, never `smtpPassEnc` |
| the demo school was flagged but the flag was lost | **ruled out** — `seed-demo.js` never wrote it (root cause 2) |
| `server/utils/lesson-email.js` | **known, separate** — it has its own hard-coded Gmail transporter and bypasses school SMTP entirely. Not touched by this change; flagged to the user. |

---

## 3. The decisions

| decision | why |
|---|---|
| **No platform fallback at all** — not even behind an env flag | A timeout is an ambiguous outcome. A retry through a second sender risks duplicate delivery. A flag would also be a silent way back to the defect. |
| **`smtpEnabled` is the school's declaration of ownership** | Once on, mail goes through that server **or nowhere**. An incomplete config, a missing/rotated `SMTP_ENCRYPTION_KEY` and an undecryptable password are all *visible failures*, never platform. |
| **The cap is durable, not in-process** | An in-process `Map` re-granted the allowance on every deploy — which is how the account got blocked in the first place. |
| **The slot is reserved BEFORE the send** | A conditional atomic increment (`count: {$lt: limit}`) means two sends cannot both observe `count: 7`. |
| **The cap fails closed** | If the counter cannot be read or written, the send is refused (`via: 'platform-quota-error'`). An unverifiable cap must not become an unlimited bypass. |
| **The cap is per school** | The platform account is shared, so a *global* cap would protect it better. Raised with the user; not silently built. |
| **Platform-level mail is exempt** | 5xx alerts, registration and prospect outreach carry no `schoolId`. They must keep working, and they are the platform's own traffic. |

---

## 4. The change

| file | what |
|---|---|
| `server/utils/email.js` | strict `_resolveTransporter` (returns `{transporter:null, error}` when custom SMTP is enabled but unusable); the retry block **removed**; `_reservePlatformQuota` / `_utcDayKey` / `_quotaUsed` / `platformQuotaState`; `PLATFORM_DAILY_LIMIT` (default 8, env `PLATFORM_SMTP_DAILY_LIMIT`, `0` = platform sender off for school email); `_logEmailFailure` `via` values `custom` / `platform` / `platform-quota` / `platform-quota-error`. |
| `server/utils/indexes.js` | `email_quota` collection, UNIQUE `{schoolId:1, day:1}`. |
| `server/utils/demo.js` | `DEMO_SLUG`; the **canonical** `isDemoSchoolDoc` (true for `isDemo` **or** `slug === 'demo'` — deliberately **not** `id === DEMO_TEMPLATE_SCHOOL_ID`, which is an env var and could blackhole a live school); the tri-state sandbox (`DEMO_SANDBOX`, `demoSandboxVerdict`, `demoSandboxAllows`) that **fails closed**; `isSharedDemoTemplate` / `notSharedDemoTemplateFilter` / `demoLifecycleFilter`. |
| `server/scripts/seed-demo.js` | the shared template is written as `isDemo: false` (which also **repairs** a deployment the earlier flagged seed touched). The clones stay flagged. |
| `server/utils/billing-cron.js`, `weekly-snapshot-cron.js`, `plan-cron.js` | the query filters are **removed**: a demo school keeps its snapshot rows, its plan markers and its audit rows; only the **mail** is suppressed, at the send boundary. |
| `server/services/demoService.js`, `server/utils/backup-cron.js`, `server/routes/auth.js`, `server/routes/platform.js`, `server/utils/push.js` | the template can never be extended, expired or purged and stays in the backup set; `auth.js` delegates all six of its demo decisions to `utils/demo.js`; `email_quota` is in `CLONE_DENY` and `TENANT_COLS`; push fails closed too. |
| `server/utils/error-alerts.js`, `server/routes/platform.js` | the Diagnostics canary carries the transport error out of the send and `classifyPlatformSendError` names the cause (Zoho's `550 5.4.6` block, an auth failure, a `421`, a plain `550`, an unconfigured deployment, or an unrecognised error). |
| `server/routes/settings.js` | `GET /api/settings/school` additionally returns `platformQuota` (in its own `try/catch` — it is an enrichment and must never break the page); the `via` values documented on the failures route. |
| `server/utils/notify-dispatch.js` | a `false` return from `sendEmail` is now logged against the recipient and the event, so a bulk send's undelivered messages are visible in the server log and not only in the failure collection. |
| `client/src/pages/settings/SettingsPage.jsx` | the badge tells the truth ("Custom SMTP failed — sends blocked"), the description no longer promises a fallback, the daily allowance is shown, every failure row is labelled by sender. |

---

## 5. Verification

### 5.1 The focused suites

```
server/__tests__/email-platform-fallback.test.js      (new, 20 tests)
server/__tests__/email-routing-guards.test.js          (new,  6 tests)
server/__tests__/email-queue-refused-sends.test.js     (new,  4 tests)
server/__tests__/email-platform-quota-mongo.test.js    (new,  7 tests, REAL mongod)
server/__tests__/email-platform-limit-env.test.js      (new,  5 tests)
server/__tests__/email-platform-error-classify.test.js (new, 15 tests)
server/__tests__/email-alert-failure-forwarding.test.js(new,  6 tests, the hop chain)
server/__tests__/email-failure-sweep-throttle.test.js  (new)
server/__tests__/demo-suppression.test.js             (new, 68 tests)
server/__tests__/demo-clone-and-referral.test.js      (new, 22 tests)
server/__tests__/demo-expiry-enforcement.test.js      (new, 27 tests)
server/__tests__/demo-lifecycle-template.test.js      (new)
server/__tests__/billing-cron-demo.test.js            (new, 14 tests)
server/__tests__/weekly-snapshot-cron-demo.test.js    (new)
server/__tests__/plan-cron-demo.test.js               (new)
server/__tests__/routes/platform-test-email-alert-canary.test.js (16 tests)
server/__tests__/routes/platform-support-reply-sandbox.test.js (new, 5 tests)
server/__tests__/routes/settings-platform-quota.test.js
server/__tests__/routes/settings-smtp-test-demo.test.js
server/__tests__/routes/platform-impersonate.test.js
server/__tests__/routes/platform-school-deletion-audit.test.js
server/__tests__/tenant-school-shape.test.js
server/__tests__/email-smtp-outcome.test.js           (1 test inverted)
server/__tests__/email-school-routing.test.js
server/__tests__/email-resolve-transporter.test.js    (2 tests inverted, 2 added)
server/__tests__/error-alerts.test.js
server/__tests__/push-suppression.test.js
server/__tests__/demo-utils.test.js
server/__tests__/notify-dispatch.test.js
```

All green. The two **inverted** tests are the ones that used to pin the
defect as correct: `email-resolve-transporter.test.js` asserted that a
failed school lookup "fails open to the platform address, never throws",
and `email-smtp-outcome.test.js` asserted that a decrypt failure still
sends. Both asserted the OPPOSITE of the contract.

### 5.2 The real-MongoDB proof

`mongodb-memory-server` with a real `mongod` (cached binary
`%USERPROFILE%\.cache\mongodb-binaries\mongod-x64-win32-8.2.6.exe`):

- **20 concurrent sends → exactly 8 granted**, exactly **one** quota row, `count === 8`
- the blocked sends are persisted with `via: 'platform-quota'`, scoped to the school
- a second school has its own allowance of 8
- a new UTC day starts fresh
- the unique `(schoolId, day)` index is declared in `server/utils/indexes.js` as the real code creates it

### 5.3 The load-bearing proof — `scripts/load-bearing-proof.js`

A test that passes **with and without** the guard proves nothing. Each guard is
therefore removed in turn, and the **named** regression test must go **red**.
Every file is restored byte-for-byte afterwards (verified in the script, and
confirmed by `git diff --stat` before and after).

| id | guard removed | named test that must go red | result |
|---|---|---|---|
| M1 | the `if (resolved.error)` guard in `_sendAsSchool` | a school whose SMTP password cannot be decrypted does NOT use the platform sender; a school whose server SMTP_ENCRYPTION_KEY is missing does NOT use the platform sender | **LOAD-BEARING** |
| M2 | the original `retry via platform` block restored verbatim | a failed custom-SMTP send is NOT retried through the platform sender; a failed custom-SMTP send is recorded as via:custom (never as a platform send) | **LOAD-BEARING** |
| M3 | the platform quota gate | the 9th platform email of the day for the same school is blocked; a blocked 9th email is recorded as via:platform-quota | **LOAD-BEARING** |
| M4 | `isDemoSchoolDoc` reverted to flag-only | the shared demo template IS a demo (it is the school that sent 25 real emails); the shared demo template is suppressed even when isDemo was never set | **LOAD-BEARING** |
| M5 | the "one counter per school-day" fail-closed guard | a duplicated quota counter (a missing unique index) fails the cap closed instead of sending | **LOAD-BEARING** |
| M6 | the "school settings could not be read" guard | a school whose settings cannot be READ does NOT use the platform sender; school lookup fails (DB error) — the platform sender is NOT used, and it never throws | **LOAD-BEARING** |
| M6b | the "the school does not exist" guard | a school that does not exist is a visible failure, not a platform send | **LOAD-BEARING** |
| M7 | the negative-limit clamp (`PLATFORM_SMTP_DAILY_LIMIT < 0` -> 0) | a NEGATIVE limit also means disabled — it must not silently become the default 8 | **LOAD-BEARING** |
| M8 | the sender from the `email_failures` dedupe key | two failures with the same text but different senders are two different rows | **LOAD-BEARING** |
| M9 | the demo sandbox's fail-closed verdict | a school whose demo status cannot be verified does NOT send (the sandbox fails closed) | **LOAD-BEARING** |
| M10 | the "platform sender is not configured" guard | no mail is attempted, no quota slot is taken, and the failure says "unconfigured" | **LOAD-BEARING** |
| M11 | the `custom-unresolved` label on an unreadable school | the failure is filed as custom-unresolved, not custom | **LOAD-BEARING** |
| M12 | the persisted `sandbox-unknown` trace | the refusal is recorded as sandbox-unknown | **LOAD-BEARING** |
| M13 | the `platform-quota-error` label on an unreadable counter | the refusal says platform-quota-error | **LOAD-BEARING** |
| M14 | the "duplicate counters report no allowance" guard in `platformQuotaState` | duplicate counters report NO allowance, not a live number | **LOAD-BEARING** |
| M15 | `enqueueBatch` counting a resolved `false` as a delivery | a thunk that resolves with FALSE is counted as a failure | **LOAD-BEARING** |
| M16 | the Zoho fingerprint requirement in the classifier | a 5.4.6 from a provider we CANNOT identify is NOT attributed to Zoho | **LOAD-BEARING** |
| M17 | the throwing canary answering with the normal envelope | a throwing canary answers with the NORMAL envelope, never a 500 | **LOAD-BEARING** |
| M18 | the `onFailure` hop out of `sendServerErrorAlert` | HOP 1: email.sendServerErrorAlert forwards opts.onFailure to the transport failure | **LOAD-BEARING** |
| M19 | deriving the "unconfigured" matcher from the producer constant | the unconfigured message is recognised however the producer words it | **LOAD-BEARING** |
| M20 | stamping `emailSentAt` for a send that was never attempted (channel off / daily digest) | a school whose EMAIL channel is switched off gets NO emailSentAt stamp; a school on a daily_digest frequency gets NO emailSentAt stamp | **LOAD-BEARING** |
| M21 | letting a demo tenant consume the referee's first-invoice discount | a demo CLONE gets NO first-invoice discount; the shared TEMPLATE gets NO first-invoice discount either | **LOAD-BEARING** |
| M22 | letting the shared demo template be attributed to a referral partner | the shared TEMPLATE cannot be attributed to a partner at all | **LOAD-BEARING** |
| M23 | recording nothing when a support reply is refused for an unverifiable demo status | an unverifiable demo status: the refusal is recorded as sandbox-unknown | **LOAD-BEARING** |
| M24 | claiming a support reply was emailed when the demo sandbox suppressed it | a confirmed demo tenant: the response says the requester was NOT emailed | **LOAD-BEARING** |
| M25 | classifying by list order instead of the primary reply code | the PRIMARY reply code decides when several codes appear in one message | **LOAD-BEARING** |
| M26 | letting a throwing `onSuccess` hook turn a delivered mail into a failure | a THROWING onSuccess callback cannot turn a delivered mail into a reported failure | **LOAD-BEARING** |
| M27 | dropping the `error` key from the normal canary answer | the error key is present on EVERY canary answer, with one meaning | **LOAD-BEARING** |

**Verdict: PASS** — all 28 mutations `LOAD-BEARING`, every file restored
byte-for-byte. Report: `test-results/load-bearing-proof.json`.

> **Two further holes this exercise found and closed.**
>
> 1. The retention sweep's throttle was guarded by `_lastFailureSweep` and
>    `FAILURE_SWEEP_INTERVAL_MS`, and **neither was ever declared**. The
>    condition evaluated to `NaN`, which is never greater than anything, so
>    the 30-day sweep **silently never ran** and the failure store grew without
>    bound. Both are declared now, and
>    `server/__tests__/email-failure-sweep-throttle.test.js` pins the
>    *behaviour* (the first write sweeps; a 25-write burst sweeps once).
> 2. M4's anchor was **stale** after the demo remediation changed
>    `isDemoSchoolDoc`. The harness reports `MUTATION-NOT-APPLIED` and exits
>    non-zero when an anchor is missing, so a stale anchor cannot be mistaken
>    for a pass.

> **A hole this exercise found and closed.** The first run of the proof
> reported M2 and M4 as *not* load-bearing. Both were **harness** faults, not
> code faults: Jest's `-t` argument is a **regex**, and those test names contain
> parentheses — so the filter matched **nothing** and Jest reported
> "14 skipped", which looks exactly like a pass. The harness now escapes the
> pattern and treats "zero tests ran" as a **failure of the proof**.
>
> The second, genuine hole: `a failed custom-SMTP send is recorded as via:custom`
> used to make the **platform retry succeed** in the mock, so no second failure
> row was ever written and the test could not see the mislabelling. It now fails
> **both** senders with the production shape (custom `Timeout`, platform
> `550 5.4.6`), so the second, differently-labelled row would be caught.

### 5.4 The full server suite

`514 suites / 5,772 tests` — **all passing** on the final tree.

Two earlier runs on intermediate trees each stopped at 513/514, and both
stops are recorded here rather than silently re-run away:

1. `weekly-snapshot-cron.test.js` failed deterministically: its notify mock
   never invoked `sendEmail`, so under the D-A honesty rule (6.8.3) no send
   counted as attempted and `emailSentAt` correctly stayed null. The mock
   now dispatches like the real `notify-dispatch` (one `sendEmail` call per
   guardian); the suite is green.
2. `telemetry-error-status.test.js` timed out starting its in-memory mongod
   under full-run load; it passes in isolation on the same tree (35 s cold
   start). A third run on a cleaned disk was fully green.

An early run in cycle 1 also caught two settings suites whose `utils/email`
mocks lacked `platformQuotaState`; the route now reads the quota in its own
`try/catch`, and both mocks match the real contract.

### 5.5 The UI — real browser evidence

`scripts/ui-review-smtp-panel.js` boots the **real** server on an in-memory
MongoDB, the **real** production client build and headless Chrome, and captures
the SMTP card in each of its three states at **1280** and **390**:

| state | badge | measured |
|---|---|---|
| A — no SMTP of its own | `Platform sender · 8 of 8 left today` | card `overflowX: 0`, `docOverflowX: 0` |
| B — custom SMTP, last send failed | `Custom SMTP failed — sends blocked` + the red banner | card `overflowX: 0`, `docOverflowX: 0` |
| C — custom SMTP healthy | `Custom SMTP active` | card `overflowX: 0`, `docOverflowX: 0` |

Screenshots: `test-results/ui-review-smtp/`.

**Cycle-3 re-verification (same reviewer, same setup, fresh build): PASS.**
All six cycle-3 UI findings (6.8.4) re-driven and closed with measured
evidence — draft survives the top-level tab switch, post-remove form is
blank with Test disabled, inconsistent vs unknown quotas are textually
distinct, the exhausted state carries consequence + remedy banners, the
toast dismiss is named "Dismiss" with the card's 2 px focus ring, and the
retry button reads "Re-check connection". Regression sweep: 8 states × 4
viewports, 0 overflow / clipping / contrast / labelling violations.
Screenshots: `test-results/cycle2/`.

---

## 6. Review cycles

Every reviewer ran on `nvidia/stepfun-ai/step-5-preview`, in a fresh child
session, with the **artifact + contract** only — never my own conclusion —
and was asked to **disprove**, not to approve.

| cycle | reviewer | scope | verdict |
|---|---|---|---|
| 1 | routing reviewer | `server/utils/email.js` — strict routing + quota | **BLOCK** (1 blocker, 5 should-fix, 3 trade-off, 1 noise) |
| 1 | demo reviewer | demo suppression + crons + seed + indexes + settings route | **BLOCK** (2 blockers, 7 should-fix, 3 trade-off) |
| 1 | independent verifier | reproduce the routing blocker + audit the regression tests | **BLOCK** (reproduced the blocker; 2 tests pinned the wrong behaviour) |
| 1 | UI reviewer | **browser-first** review of the SMTP panel, 4 viewports × 8 states | **BLOCK** (7 blockers, 6 should-fix) |
| 2 | routing reviewer (delta) | the changed regions only | **BLOCK** (2 blockers + 12 should-fix; see 6.4) |
| 2 | canary reviewer (delta) | the error-forwarding chain | **BLOCK** (see 6.5) |
| 2 | demo reviewer (delta) | demo lifecycle + crons + referrals | **BLOCK** (see 6.6) |
| 2 | UI reviewer (delta) | browser-first, SMTP panel | **BLOCK** (see 6.7) |
| 3 | routing reviewer | `email.js` routing/quota/classifier (final tree) | **BLOCK** (1 actionable: dead negative-limit clamp; rest trade-off/noise — see 6.8.1) |
| 3 | canary reviewer | alert-failure chain + classifier + canary envelope | **BLOCK** (4 actionable — see 6.8.2) |
| 3 | demo reviewer | demo lifecycle, referrals, support-reply sandbox | **BLOCK** (3 actionable — see 6.8.3) |
| 3 | UI reviewer (browser) | SMTP panel, 4 viewports × 8 states | **BLOCK** (5 actionable + 1 trade-off — see 6.8.4); **cycle-2 re-verification PASS** |

### 6.1 Routing review — dispositions

| # | finding | severity | disposition |
|---|---|---|---|
| 1 | A **transient `schools` read failure** left `school = null`, which read as "no SMTP of its own": the mail went out from Msingi's mailbox, the school's quota was burned, and the platform decision was cached for 60 minutes. | **BLOCKER** | **Fixed.** A read failure and a school that does not exist are now visible failures (`via: 'custom'`) and are deliberately **not** cached. Regression test + proof mutation **M6**. |
| 2 | A failed send never released its quota slot, so 8 failures blocked the school with a false diagnosis. | should-fix | **Accepted trade-off.** The cap counts **attempts**, not successes — a provider rejection is still an attempt, and the reason text now says so explicitly ("Every send attempt counts, including ones the provider rejected"). Releasing the slot would let a failing provider be retried without limit, which is exactly what got the account blocked. |
| 3 | The read blip also burned quota and cached the platform for an hour. | should-fix | **Fixed** by the same change as #1. |
| 4 | `PLATFORM_SMTP_DAILY_LIMIT=-1` silently meant 8. | should-fix | **Fixed.** A negative value means **0** (disabled). Regression test + proof mutation **M7**. |
| 5 | `countDocuments` added a 4th round trip; a 500-recipient announcement became 1,500–2,500 queries. | should-fix | **Fixed.** The counter is read once per send (`findOne(...).lean()`) instead of four times, and the exhausted case is refused on that single indexed read without touching the counter at all. |
| 6 | `email_failures` fired an unbounded collection-wide `deleteMany` on every write. | should-fix | **Fixed.** The 30-day sweep is throttled to once a minute per process. (The throttle's own variables were found **undeclared**, which had made the sweep never run at all — also fixed and pinned.) |
| 7 | The demo sandbox failed **open** on a read error. | should-fix | **Fixed.** The sandbox is tri-state and fails closed — in email, in push and in the SMTP test route. Proof mutation **M9**. |
| 8 | `platform-quota-error` is a 4th `via` value, and the dedupe key omitted `via`. | trade-off | **Accepted** (a distinct value is the point: "the cap blocked it" and "the cap could not be checked" are different problems). The dedupe-key half is **fixed** — `via` is now part of the key. Proof mutation **M8**. |
| 9 | A cached platform resolution froze the `From` display name for 60 minutes. | trade-off | **Fixed.** The cached platform path rebuilds `from` from the current caller. |
| 10 | A nonexistent/typo'd `schoolId` still burns a quota row; no TTL on `email_quota`. | noise / should-fix | **Fixed.** A school that does not exist is a visible failure **before** the quota is touched, and `email_quota` now has a 90-day TTL index. |

### 6.2 Demo review — dispositions

| # | finding | severity | disposition |
|---|---|---|---|
| F1 | `isDemo: true` on the shared template exposed it to `extendDemo` → `expiresAt` → `403 DEMO_EXPIRED` → `sweep()`/`purgeDemo`, which would have **deleted the whole demo school** irreversibly. | **BLOCKER** | **Fixed.** The template is written as `isDemo: false` (which also repairs a flagged deployment), and `extendDemo`, `expireDemo`, `purgeDemo`, `isExpired` and `isPurgeDue` all refuse it by slug. The clones stay flagged. |
| F2 | Consequence of F1: `backup-cron.js` and `check-backups.js` select `isDemo: { $ne: true }`, so the template left the backup set. | **BLOCKER** | **Fixed** via F1 + one exported `BACKUP_SCHOOL_FILTER` so the two files cannot drift. |
| F3 | `POST /api/settings/school/smtp/test` built its own transporter and sent to a caller-supplied destination, bypassing the sandbox, the quota and the failure log — reachable by the demo admin, whose credentials are published. | **BLOCKER** | **Fixed.** The route now returns `403 DEMO_SANDBOX` for a demo tenant, and the guard fails closed for an unreadable school. |
| F4 | The weekly-snapshot `$nor` stopped snapshot **generation** and the in-app guardian messages, not just the mail. | should-fix | **Fixed.** The filter is removed; the decision lives at the send boundary. |
| F5 | Five divergent "is this a demo?" rules, and `id === DEMO_TEMPLATE_SCHOOL_ID` could blackhole a real school. | should-fix | **Fixed.** `utils/demo.js` is the single canonical implementation; all six `auth.js` sites delegate to it; the id clause is gone. |
| F6 | The plan cron's `$nor` excluded the school from the whole loop, so plan state and audit rows were never written. | should-fix | **Fixed.** The filter is removed; only the mail is suppressed. |
| F7 | The demo sandbox failed open. | should-fix | **Fixed.** Tri-state, fails closed — email, push and the SMTP test route. |
| F8 | `email_quota` was in neither `CLONE_DENY` nor `TENANT_COLS`, and had no TTL, so rows accumulated forever. | should-fix | **Fixed.** Added to both lists, plus a 90-day TTL index on `createdAt` (on the field the row actually carries, verified to be cast to a Date by the shared model factory). |
| F9 | `lesson-email.js`'s header claimed it used `_sendAsSchool`; it hard-codes `smtp.gmail.com`. | should-fix | **Fixed** (comment only, per the user's decision that the sender is separate work). The header now states plainly what it bypasses and why. |
| F10 | `lesson-email.js` also bypasses the sandbox and the cap. | trade-off | **Accepted.** The user chose to leave the sender alone. The exact follow-up (threading `schoolId` through `utils/lesson-reminders.js`) is documented in the file rather than half-implemented. |

### 6.3 Independent verification — dispositions

| finding | disposition |
|---|---|
| The routing blocker was **reproduced independently**, with a live probe (`PLATFORM USED: true / SENT VIA: "B via Msingi" <platform@example.com> / QUOTA ROWS: [["sch_b3\|2026-12-04",{count:1}]]`). | **Fixed** (same change as routing #1). |
| `email-resolve-transporter.test.js` asserted that a failed school lookup "fails open to the platform address, never throws" — it **pinned the defect as correct**, and its mock was too weak to notice. | **Inverted.** The test now asserts the opposite, and two more were added (not cached; school not found). |
| `email-smtp-outcome.test.js` had a "a decrypt failure is not cached" test whose `decrypt` mock **never threw** — false assurance. | **Fixed.** The mock can now throw, and the test asserts the send failed, that the platform sender was **not** used, and that the next send succeeds once the key is restored. |
| `platformQuotaState` had no test against a real model layer. | **Fixed.** Added to the real-MongoDB file. |
| No route test for `GET /api/settings/school`. | **Fixed.** New `routes/settings-platform-quota.test.js` (7 tests): the quota shape, no `smtpPassEnc`, `smtpPassSaved`, the pre-existing fields, a failed read degrading to `null`, an unknown counter, a non-admin, and a 404. |
| The proof's scope was narrower than its header claimed ("every guard" vs 5 mutations). | **Fixed.** Now 9 mutations, covering every guard, and the header matches. |
| Another session was editing the same working tree during verification. | **Noted.** Verification is now pinned: the proof restores every file byte-for-byte and asserts it, and the focused suites are run as one batch. |


### 6.4 Cycle 2 — routing review (delta) dispositions

Fourteen findings. Each was re-read against the artifact before it was
acted on; the disposition column says what actually happened.

| # | finding | severity | disposition |
|---|---|---|---|
| R1 | `PLATFORM_SMTP_DAILY_LIMIT` was parsed with `parseInt`, so `'0x10'` meant **16** — the deployment's kill switch silently DOUBLED the allowance instead of using it. | **BLOCKER** | **Fixed.** The value is now accepted only if it matches `/^\d+$/`; anything else (including `'0x10'`, `'8.5'`, `''`) falls back to the default 8, and a negative number means 0 (disabled). |
| R2 | `enqueueBatch` counted only *rejected* promises as failures and counted a resolved `false` as a **delivery**. Every sender in this codebase reports a refused send by returning `false`, so a batch where the daily cap refused all 40 messages logged "0 of 40 failed". | **BLOCKER** | **Fixed.** A resolved `false` is now a failure. `enqueueBatch` returns `{ sent, failed, total }`. |
| R3 | Two transactional call sites **discarded** the send result: the teacher import and the guardian email-change notice. An account whose welcome email was refused was reported as a clean import. | should-fix | **Fixed.** The import now awaits the batch (bounded by a 30s timeout) and reports `data.welcomeEmails = { sent, failed, total }`; the guardian notice logs how many addresses were NOT told. The account itself is still created — the cap semantics did not change. |
| R4 | The "platform sender is not configured" guard ran **after** the quota gate, so an unconfigured deployment burned a daily slot on every send and then failed inside nodemailer. | should-fix | **Fixed.** The guard now runs first: `via: 'platform-unconfigured'`, no slot consumed. Proof mutation **M10**. |
| R5 | A school whose record could not be READ was filed as `via: 'custom'` — "the school's own SMTP is misconfigured" — which is the wrong instruction for a database blip. | should-fix | **Fixed.** `via: 'custom-unresolved'`, and the reason text distinguishes "could not be read" from "was not found". Proof mutations **M11**, **M6**, **M6b**. |
| R6 | The demo sandbox's UNKNOWN verdict left **no persisted trace** — a log line and nothing else. | should-fix | **Fixed.** `via: 'sandbox-unknown'`. Proof mutation **M12**. |
| R7 | The "not configured" wording was written in two places (the producer and the matcher) and could drift. | should-fix | **Fixed.** One constant, `PLATFORM_SMTP_UNCONFIGURED_MESSAGE`, and the matcher is derived from it. Proof mutation **M19**. |
| R8 | The classifier attributed **every** `550 5.4.6` to Zoho. | should-fix | **Fixed.** `provider: 'zoho'` requires a Zoho fingerprint; a bare 5.4.6 is `blocked: true, provider: null` with provider-agnostic guidance. Proof mutation **M16**. |
| R9 | `450/451/452` were all reported as one generic "temporary problem", losing the code the provider actually sent. | should-fix | **Fixed.** The actual code is reported. |
| R10 | A **throwing** `onFailure` callback could turn a transport failure into an unrelated crash and hide the diagnosis. | should-fix | **Fixed.** `_notifyFailure` guards the callback; the failure chain still reports the transport error. |
| R11 | `sendTestAlert()` omitted the `error` key on some exits, so the canary's response shape changed between calls. | should-fix | **Fixed.** `error` is present on every exit (`null` when there is none). |
| R12 | A counter that could not be READ after a failed increment was reported as `platform-quota` — "the allowance is used up" — which sends the admin to configure SMTP for a data-integrity fault. | should-fix | **Fixed.** `via: 'platform-quota-error'`. Proof mutation **M13**. |
| R13 | `platformQuotaState` showed a live allowance while every send was refused because the counters were duplicated. | should-fix | **Fixed.** It now returns `{ used: null, remaining: null, inconsistent: true, counters }`. Proof mutation **M14**. |
| R14 | The `email_quota` TTL comment claimed mongoose **casts** the `$setOnInsert.createdAt` ISO string to a BSON date. It does not — mongoose 8 **deletes** that value and substitutes its own `Date`. | noise | **Fixed (comment).** The stored type is the same either way, so the index is real; but the comment stated a false premise, and the next person to "simplify" the `$setOnInsert` would have been reasoning from it. The stored type is pinned by `email-platform-quota-mongo.test.js`. |

### 6.5 Cycle 2 — canary review (delta) dispositions

Fifteen findings. The cluster they described was one bug seen from
several sides: **the transport error did not survive the trip out of the
sender**, so every diagnosis collapsed into "no email".

| # | finding | severity | disposition |
|---|---|---|---|
| C1 | `sendServerErrorAlert` dropped `opts.onFailure`, so the transport error stopped at the first hop. | **BLOCKER** | **Fixed.** Proof mutation **M18**; new `email-alert-failure-forwarding.test.js` pins hop 1. |
| C2 | `error-alerts._send` dropped `opts.onFailure` too — hop 2. | **BLOCKER** | **Fixed.** Pinned by hop 3 of the same file. |
| C3 | `sendTestAlert()` did not return the error — hop 3. | **BLOCKER** | **Fixed.** Pinned by hop 4. |
| C4 | The platform canary never classified the error it was given. | **BLOCKER** | **Fixed.** `classifyPlatformSendError` + the canary's `providerBlock` / `providerError`. |
| C5 | The unconfigured-deployment branch inside `_send` reported no reason at all. | should-fix | **Fixed.** Pinned by hop 2. |
| C6 | A bare `550 5.4.6` was attributed to Zoho. | should-fix | **Fixed** (R8 above). |
| C7 | The Zoho block's guidance did not say that only a human can clear it, or where. | should-fix | **Fixed.** The unblock URL and the human-only statement are in the message. |
| C8 | `450/451/452` lost the actual code. | should-fix | **Fixed** (R9 above). |
| C9 | The "not configured" wording was duplicated. | should-fix | **Fixed** (R7 above). |
| C10 | A throwing `onFailure` could corrupt the diagnosis. | should-fix | **Fixed** (R10 above). Pinned by the fifth test of the hop-chain file. |
| C11 | `sendTestAlert()`'s response shape varied. | should-fix | **Fixed** (R11 above). |
| C12 | The canary answered **500** when the transport threw, so the diagnostics endpoint itself failed at the moment it was needed most. | should-fix | **Fixed.** HTTP 200 with the normal envelope. Proof mutation **M17**. |
| C13 | The canary's own "is the platform sender configured?" check used a different password definition than the sender's (whitespace, placeholders such as `NOT SET`). | should-fix | **Fixed.** The same definition, the same whitespace-stripped value; the placeholders are gone and an unconfigured deployment is reported as "NOT CONFIGURED", not "rejected the canary with". |
| C14 | A generic 4xx from the provider is reported with a generic message. | trade-off | **Accepted** (carried from v5.297.2). A 4xx is a per-message rejection, not a provider fault; naming it further would leak recipient content into a log. |
| C15 | Every alert carries `SMTP_USER` as the recipient, and the canary is throttled per process. | trade-off | **Accepted** (carried from v5.297.2). The alert list is operator-configured; the throttle is per process and the canary is a manual, on-demand action. |

### 6.6 Cycle 2 — demo review (delta) dispositions

Fourteen findings, fixed in three parallel remediation passes with
non-overlapping file ownership.

| # | finding | severity | disposition |
|---|---|---|---|
| D1 | `billing-cron.js`'s demo guard ran `continue` **before** `createBillingSnapshot`, so suppressing the mail deleted the demo school's billing rows — the opposite of what its own comment claimed. | **BLOCKER** | **Fixed.** The guard moved to the send boundary: the snapshot is still written, only the mail is suppressed. |
| D2 | `scripts/check-backups.js` re-typed the exported `BACKUP_SCHOOL_FILTER`, so the audit tool and the cron could drift. | should-fix | **Fixed.** The script imports the one declaration. The textual drift guard in `demo-suppression.test.js` was **replaced by a structural one** — it had been pinning the string of the copy, not equality with the declaration, so it would have passed on the old duplicate forever. |
| D3 | `weekly-snapshot-cron.js` stamped `notified.emailSentAt` even when the mail was suppressed, so the record claimed an email went out. | should-fix | **Fixed.** The stamp now follows the send's actual outcome (the send callback's return value), which covers the demo sandbox, an unusable SMTP, an unconfigured platform sender and the cap — with no demo knowledge in the cron. |
| D4 | `referralService.js` refused demos by **flag only**, so a conversion was credited to the shared template. | should-fix | **Fixed** via the canonical `demo.isDemoSchoolDoc`. |
| D5 | The referral console mislabelled the template (`isDemo: false`, `signed_up`). | should-fix | **Fixed** via the canonical rule. |
| D6 | The referral school picker used a hand-written filter. | should-fix | **Fixed.** The hand-written filter was in `routes/platform.js` (not in `referralService.js`); it now uses the canonical helper **and** keeps the reserved `msingi` slug, which the helper does not know about. |
| D7 | `email_failures` was missing from `CLONE_DENY`, so a clone inherited the template's failure history and showed a red "Custom SMTP failed — sends blocked" banner it had not earned. | should-fix | **Fixed.** |
| D8 | `expireDemo` / `purgeDemo` checked the **flag** before the slug. The template carries no flag, so the refusal depended on the wrong predicate — one reorder away from a live hole. | should-fix | **Fixed.** Slug first, flag second, in both. |
| D9 | `middleware/auth.js` **failed OPEN**: if the schools read failed, the demo-expiry gate read "not expired" and the request continued. | should-fix | **Fixed.** An unverifiable state is refused with **503 `DEMO_STATE_UNAVAILABLE`** — retryable, and it does not claim the demo ended. |
| D10 | `middleware/tenant.js` re-implemented the expiry rule and did not refuse the shared template, so a template with a stale `expiresAt` was bricked out of `/login`, `/verify-otp` and the rest. | should-fix | **Fixed.** It now calls `demo.isExpired`, which refuses the template. |
| D11 | `/force-change` and `/switch-school` minted tokens **without the school document**, so the token carried no demo claim and the expiry gate never ran. | should-fix | **Fixed.** Both call sites pass the document they already fetched (no extra query). |
| D12 | A school document that could not be resolved at mint time produced a token with no claim — an un-gated token. | should-fix | **Fixed.** The payload carries `demoUnverified: true`, and the middleware treats `payload.demo || payload.demoUnverified` as requiring the state lookup. The token is not refused (a transient read failure must not become a login outage), but it can no longer bypass the gate. |
| D13 | `getDemoState`'s catch did not carry `slug`, so the state shape differed between the success and failure paths. | noise | **Fixed.** The shape is now identical on every path. |
| D14 | Deleting a school left its cached SMTP transporter (60-minute TTL) and cached demo state alive, so a purged school kept sending through its orphaned credentials. | should-fix | **Fixed.** Both delete routes (single and bulk wipe) invalidate the caches, and `demoService.purgeDemo` does too. |

### 6.7 Cycle 2 — UI review (delta) dispositions

Thirteen findings, each measured in a real browser (headless Chrome, the
production client build, the real server on an in-memory MongoDB plus a
second server booted with `PLATFORM_SMTP_DAILY_LIMIT=0`).

| # | finding | severity | disposition |
|---|---|---|---|
| F1 | The action row did not wrap at 320px: the "Remove" button's box ran to x=341 in a 230px column and 21px past the viewport — unreachable. | **BLOCKER** | **Fixed.** The row wraps; card and document `overflowX` are 0 at 320/390/768/1280, and every button sits inside the card. |
| F2 | Switching Settings sub-tabs **silently discarded** unsaved SMTP edits (the card unmounted). | **BLOCKER** | **Fixed.** The card stays mounted (hidden, not unmounted), and a visible "Unsaved changes" row appears while the form is dirty. |
| F3 | With `limit: 0` the badge read "Platform sender" — a healthy label for a disabled sender — because the check was truthiness. | **BLOCKER** | **Fixed.** The allowance is shown whenever the limit is a number (0 included), and a red banner states that no school email can be sent until the school configures its own SMTP. |
| F4 | The failure pills read like outcomes, not failures ("platform sender", "platform not configured" on a grey fallback). | should-fix | **Fixed.** Every failure pill uses one failure treatment and names the sender *and* the outcome; the quota cases stay distinct. |
| F5 | The repeat-count badge was 3.86:1. | **BLOCKER** | **Fixed** — 8.4:1. |
| F6 | The failure timestamps were 2.45:1. | **BLOCKER** | **Fixed** — 7.24:1. |
| F7 | The banner body was 4.41:1. | should-fix | **Fixed** — 5.91:1. |
| F8 | The header badge squeezed the section title onto three lines at 320px. | should-fix | **Fixed.** The header wraps; the title is one line at every viewport in every state. |
| F9 | Every input had no accessible name (the password field had no label at all) and the toggle exposed no state. | **BLOCKER** | **Fixed.** 8/8 controls have a real `label[for]` ↔ `id` association; the toggle is a `role="switch"` with `aria-checked`. The shared `FField` primitive was left byte-identical — the association logic lives in a card-local wrapper, so no other caller's markup changed. |
| F10 | Every focus indicator was `outlineColor: rgba(0,0,0,0)` — invisible. | **BLOCKER** | **Fixed.** A real 2px `rgb(15,23,42)` outline with a 2px offset at all 13 tab stops. |
| F11 | The "Remove" confirmation understated the cost ("Emails will revert to the Msingi platform sender"). | should-fix | **Fixed.** It now names what is deleted, that it cannot be recovered, and where the mail goes afterwards — including the blocked case when the platform sender is disabled. |
| F12 | The banner pointed at a button that does not exist ("Send Test Email") and promised an outcome the client cannot deliver. | should-fix | **Fixed.** It names the real button ("Test"), and says the banner clears when the settings are saved. |
| F13 | A failed quota read rendered as "8 of 8 left today". | should-fix | **Fixed.** "allowance unknown today" — the card never invents a number, and never presents a stale allowance as live. |

Three further problems were found by the remediation pass itself and are
recorded here for completeness: the card description was 2.56:1, the
"Custom SMTP is currently off" note was 2.76:1, and the shared
`FField` primitive silently dropped the `className` it was given.
All three are fixed.

### 6.8 Cycle 3 — final review dispositions

Four fresh-context reviewers on the near-final tree, each **BLOCK** with
actionable findings. Every actionable finding below was fixed and pinned by
a regression test proven load-bearing (M20–M27) before this section was
written; the UI findings were additionally re-verified in a real browser.

#### 6.8.1 Routing reviewer

| # | finding | severity | disposition |
|---|---|---|---|
| R3-1 | The cycle-1 negative-limit fix was **dead code**: `PLATFORM_SMTP_DAILY_LIMIT` was matched with `/^\d+$/`, so `'-1'` never parsed as a number, the `< 0 ? 0 :` clamp was unreachable, and the limit silently became the default 8. The cycle-3 reviewer also caught `email-platform-limit-env.test.js` red on the tree. | **ACTIONABLE** | **Fixed.** The pattern is `/^-?\d+$/`; a negative value means 0 (disabled). Proof mutation **M7** now covers the real path. |
| — | Remaining cycle-3 routing findings (cache-staleness on save, duplicate-counter race window, unique-index build failure mode, `enqueueBatch` non-boolean values, guardian-notice fire-and-forget) | trade-off / noise | **Verified and accepted.** `routes/settings.js` does call `emailUtil.invalidateSmtpCache(schoolId)` on save/remove/test, which closes the staleness concern; the rest are bounded races or cosmetic, each re-read against source before disposition. |

#### 6.8.2 Canary reviewer

| # | finding | severity | disposition |
|---|---|---|---|
| C3-1 | The canary's normal answer omitted the `error` key while its throw path set `error: 'Alert canary failed.'` — the same "same key, two meanings" defect fixed one layer down in `error-alerts.js`, reintroduced in the route. A panel reading `if (r.error)` stayed blank on the ordinary failed-send case. | **ACTIONABLE** | **Fixed.** The normal answer carries `error: alert.error \|\| null` (“null means no error”, as everywhere else in this API). Regression test + **M27**. |
| C3-2 | `opts.onSuccess` ran inside `_send`'s try block, so a throwing hook (forwarded by `sendOutreach` from its caller) was caught as a transport failure, filed against the provider, and returned `false` for a mail the provider had accepted. | **ACTIONABLE** | **Fixed.** The hook is guarded exactly like `onFailure`; its failure is logged and swallowed. Regression test + **M26**. |
| C3-3 | `_PROVIDER_FAILURES` was a top-down `find` with the 5.4.6 block entries first, so **any** message mentioning 5.4.6 classified as a block: `450 … 550 5.4.6` reported a block, `421 … 450` reported 421 only by ordering luck, and the 450/451/452 “report the actual code” entry was unreachable for such messages. | **ACTIONABLE** | **Fixed.** The **primary** (first) reply code decides: pass 1 only accepts entries whose code matches the leading reply code, pass 2 is the content scan for codeless messages. Zoho's message leads with 550, so the production diagnosis is unchanged. Regression test + **M25**. |
| C3-4 | Two `error-alerts.test.js` expectations omitted `error: null` and were red on the tree. | **ACTIONABLE** | **Fixed.** Expectations updated to the every-exit shape; suite green (35 tests). |
| C3-5 | `classifyPlatformSendError` has no explicit input contract; a future hop returning a non-Error object would stringify to `"[object Object]"` | trade-off | **Accepted.** The only caller passes a string and every hop in the chain stringifies; no hop produces an object today. |
| C3-6 | The 450/451/452 entry's `codeFrom` fallback can yield the literal range label | trade-off | **Accepted (dead code).** `test` and `codeFrom` use the same regex, so the fallback is unreachable. |
| C3-7 | A non-numeric `ERROR_ALERT_TEST_COOLDOWN_MS` makes the canary throttle silently never engage (`NaN` comparisons) | noise | **Accepted.** Owner-tier endpoint; the throttle is a relay-abuse guard, not part of the diagnosis chain. |

#### 6.8.3 Demo reviewer

| # | finding | severity | disposition |
|---|---|---|---|
| DA | `weekly-snapshot-cron.js` stamped `notified.emailSentAt` for sends that were **never attempted** — email channel off, `daily_digest` frequency, guardian with no email, student with no linked parent. The cycle-2 stamp was outcome-driven only for attempts that happened. | **ACTIONABLE** | **Fixed.** An `emailAttempted` set records actual callback invocations; the stamp requires attempted *and* not refused. Two new regression tests (channel off, daily digest) + **M20**. The pre-existing `weekly-snapshot-cron.test.js` mock, which never invoked `sendEmail`, was aligned with real dispatch (see 5.4). |
| DB | `POST /tickets/:id/messages` resolved the tri-state sandbox but acted only on ALLOW: SUPPRESS/UNKNOWN fell through to a silent no-op and the route still answered `200 {success:true}` — the operator was told a reply went out when the requester was not emailed and nothing was recorded. | **ACTIONABLE** | **Fixed.** The response carries `emailSent`/`emailReason` on every exit; UNKNOWN is persisted via `_logEmailFailure` (`via: 'sandbox-unknown'`); SUPPRESS is labelled `demo-sandbox` with deliberately no failure row (a confirmed demo is working as designed). New `platform-support-reply-sandbox.test.js` (5 tests) + **M23/M24**. |
| DC-1 | `firstInvoiceDiscount` had no demo guard: a demo clone carries the referral code from its demo request and `createBillingSnapshot` runs for demo tenants, so the demo's first snapshot consumed the referee discount — and after conversion (`priorSnapshotCount ≥ 1`) the real first paid invoice was no longer eligible. | **ACTIONABLE** | **Fixed.** Returns `null` for a demo tenant under the canonical rule (flag or template slug); `routes/billing.js` now selects `slug`/`isDemo`. Regression tests + **M21**. |
| DC-2 | `attachToSchool` had no template guard: the referral picker filtered the shared template out of the UI, but a direct API call could attribute it, polluting a partner's signup count for a school that can never convert. | **ACTIONABLE** | **Fixed.** The shared template is refused with `DEMO_TEMPLATE` by slug at the service boundary; demo clones remain attributable (they convert by clearing the flag). Regression test + **M22**. |
| — | No audit entry when a support reply is withheld (console lines + response fields only) | trade-off | **Accepted.** The operator sees `emailReason` in the response, the ticket records the message, and UNKNOWN additionally persists a failure row. |
| — | `lesson-email.js` bypass re-flagged: promoting a demo clone to a paid tier would reproduce the provider-block incident from a path no guard here can see | trade-off | **Accepted per the user's decision** (separate sender, separate work; see §7). The exposure is real and is documented in the file header; the only barrier today is a data property (demo schools carry the `family` plan). |

#### 6.8.4 UI reviewer (browser-first)

Cycle-3 browser review: **BLOCK** — five actionable findings, each with a
measured browser observation, plus one trade-off. All fixed, then
re-verified in cycle 2 of that review: **PASS**, every finding CLOSED, zero
regressions across 32 state×viewport measurements (see 5.5).

| # | finding | severity | disposition |
|---|---|---|---|
| U1 | A live unsaved SMTP edit was silently discarded on a top-level Settings tab switch (the hidden-wrapper fix covered School sub-tabs only; `SchoolTab` itself unmounts). | **ACTIONABLE** | **Fixed.** Per-school in-memory draft cache (deliberately not web storage — a typed password is never persisted), written only while dirty, cleared on save/remove. Re-verified. |
| U2 | After Remove, the card still displayed the deleted credentials with an “Unsaved changes” warning and Test enabled — `setF(init())` read the stale `school` prop, and the id-only resync effect never corrected it. | **ACTIONABLE** | **Fixed.** Remove resets to an explicit blank form (school name only); a one-shot echo guard suppresses the phantom dirty warning until the refetch lands. Re-verified against the DB. |
| U3 | The quota-**inconsistent** state (duplicate counters ⇒ every platform send refused) rendered byte-identical to a transient read failure: grey “allowance unknown today”, `inconsistent` never read. | **ACTIONABLE** | **Fixed.** Distinct red “Platform sender blocked” badge + banner naming the refusal and the remedy. (The unique `(schoolId, day)` index makes this state reachable only if index creation fails — measured `E11000` on a duplicate insert during re-verification — which is precisely when an operator most needs to see it.) |
| U4 | The exhausted allowance was only a number (`0 of 8 left today`, grey) with no consequence or remedy stated. | **ACTIONABLE** | **Fixed.** Red banner: no further school email today, resets at midnight UTC, custom SMTP removes the cap. |
| U5 | The card toast's dismiss button had no accessible name and only the UA-default 1 px focus ring; the shared `Toast` primitive had the same defect. | **ACTIONABLE** | **Fixed.** `aria-label`/`title` “Dismiss” plus the 2 px slate-900 focus ring, on both the card toast and the shared primitive. |
| U6 | “Retry now” explained itself only via `title`. | trade-off | **Fixed anyway.** Visible label is now “Re-check connection”. |
| U7/U8 | 320 px badge wraps to two lines in three states; busy-state card is tall | noise | **Accepted.** Nothing clips or overflows at any viewport in either cycle; the title stays one line. |

---

## 7. Not fixed here (explicitly out of scope)

- **Zoho has blocked the platform account** (`550 5.4.6`, `mail.zoho.com/UnblockMe`).
  Only a human can clear it. This change stops the code re-triggering it; it
  cannot unblock the mailbox, so **no** platform email — including the 5xx
  alerts — can be delivered until that is done.
- **`server/utils/lesson-email.js`** still uses its own hard-coded Gmail
  transporter for lesson reminders, bypassing school SMTP entirely.
- **The cap is per school, not global.** A global cap would protect the shared
  platform account better. Raised with the user.