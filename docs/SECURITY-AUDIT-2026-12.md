# Msingi — Vulnerability Audit (December 2026)

**Method:** 4 parallel fresh-context reviewers (auth & sessions · IDOR & tenant isolation · injection & data leaks · config/secrets/public surface) on `nvidia/stepfun-ai/step-5-preview`, plus direct verification of every top finding against source, `npm audit` on both installs, and empirical tests (proxy-addr semantics, mongo-sanitize vs prototype pollution, nodemailer CRLF folding). CI gates re-run locally: security-scan ✅, RBAC coverage 100% ✅, tenant ratchet held at 35 ✅.

**Overall:** the codebase is unusually well hardened — the classic IDOR class is closed, CSRF/CORS/helmet/JWT-fail-closed are real, and secret hygiene is clean. What remains clusters in four families:

1. **Revocation & staleness** — tokens outlive the facts that should kill them (sessions, deactivation, guardian links).
2. **Fail-open config** — `render.yaml` omits vars the code treats as required; M-Pesa IP allowlist and backup encryption degrade silently.
3. **Rate-limit keying** — `trust proxy: 1` + proxy topology makes `req.ip` unreliable; the codebase already works around it in places (`cf-connecting-ip`) but not consistently.
4. **Output escaping** — CSV formula injection, unescaped HTML into school-branded email, unescaped `new RegExp(userInput)`.

---

## P0 — Critical / fix first

### 1. `GET/PUT /api/users/me` bypasses `safeUser()` — returns ~16 credential fields
`server/routes/users.js:328` and `:407`:
```js
const safeUser = { ...user, password: undefined, mfaOtp: undefined, mfaExpiry: undefined };
```
`safe-user.js` documents the contract ("never spread a raw user document into JSON") and lists 20 secret fields. The manual spread removes 3. The response still carries `pinHash` (4–6 digit PIN → instant offline crack), `loginOtp` (SHA-256 of a 6-digit code → reversible in <1s), `resetToken`, `tempPassword`, `twoFactorSecret`, `mfaSecret`, `passwordHash`, verification tokens. Any XSS, proxy log, support screenshot or service-worker cache yields a crackable app-lock PIN.
**Fix:** `res.json({ user: safeUser(user) })` — one line each.

### 2. Revocation & staleness family (three related holes)
- **2a. Revoked/logged-out sessions keep working ≤8h.** `sessionService.terminateSession` (`:106`) only flips the DB row; `authMiddleware` re-checks session status only for *impersonated* tokens (`middleware/auth.js:96`). Admin revokes a suspicious session in the UI → the stolen JWT survives on every non-`/ping` route. `/auth/logout` never bumps `tv`, so mobile clients (bearer token in keystore, no cookie to clear) keep a working credential after "sign out".
- **2b. Deactivated portal accounts keep full access.** `_cascadePortalOnDeactivate` (`students.js:1380`) sets `isActive:false` with no `revokeUserTokens()`, and no middleware ever re-reads `users.isActive` per request. A withdrawn student/parent reads portal data for up to 8h.
- **2c. Unlinked guardians keep stale `studentIds` in the JWT.** Unlink (`students.js:1185`) and guardian-email-change mutate arrays with no token revocation — `/api/parent-portal/report/:childId` etc. keep serving the *unlinked* child until expiry.
**Fix:** bump `tv` in `terminateSession` and in the deactivate/unlink cascades (the password-change paths already do this correctly), or add a per-request session-status check for all tokens.

### 3. Backup encryption + cloud storage fail open; `render.yaml` omits their vars
`backup-cron.js:99`: no `BACKUP_ENCRYPTION_KEY` → plaintext `.ndjson.gz` of **every tenant's full PII** (names, DOBs, guardian contacts, medical notes, invoices) uploaded to S3 or written to Render's ephemeral disk, with a `console.warn` as the only signal. `.env.example` calls the key "REQUIRED for KDPA §41" and the S3 vars "REQUIRED for production" — but `render.yaml` declares **neither**, plus not `PUBLIC_URL`, `TURNSTILE_*`, `GOOGLE_CLIENT_*`, `FIREBASE_SERVICE_ACCOUNT*`. A blueprint deploy ships silently degraded.
**Fix:** add the vars to `render.yaml`; make the cron *refuse* to write plaintext when the key is unset (or alert), rather than degrade.

### 4. M-Pesa C2B confirmation has no `TransID` idempotency
`mpesa.js:484–560` creates `Transactions` + `Payments` unconditionally on every delivery. The STK path directly above solves the same problem with an atomic claim (`:380`: "a retried/duplicate callback — documented Safaricom behavior"). Safaricom retries a C2B confirmation → second Payments row → `_reconcileInvoice` re-sums all payments → `amountPaid` inflates, invoice flips to `paid` wrongly, ledger double-counts revenue.
**Fix:** atomic-claim `TransID` before inserting, exactly like the STK path.

### 5. M-Pesa callback IP allowlist fails open on `NODE_ENV`
`mpesa.js:62–70`: `if (process.env.NODE_ENV !== 'production') return true;` — unset/misspelled/`'staging'` accepts callbacks **from any IP**, so a fabricated `stkCallback` can mark an invoice paid with no money moving. This is verbatim the bug class `corsOrigin.js` documents having fixed ("FAILS OPEN … for an unset, misspelled, or unexpected value"). Also `MPESA_SKIP_IP_CHECK=true` is an undocumented global kill-switch.
**Fix:** fail closed unless the env var is explicitly an allowed non-prod value; document the skip flag.

### 6. `PUBLIC_URL` unprovisioned → M-Pesa `CallbackURL` and Google `redirect_uri` are relative paths
`mpesa.js:203` (`base = cfg.callbackBaseUrl || process.env.PUBLIC_URL || ''`) and `auth.js:2294`. Daraja rejects a scheme-less CallbackURL → parent enters PIN, money leaves M-Pesa, **no callback ever arrives**, invoice stays `pending` forever. Same root cause silently breaks Google sign-in (`redirect_uri_mismatch`). The codebase already knows this ("PUBLIC_URL is not provisioned in production, which is exactly what made every Google redirect_uri relative") — but `render.yaml` still doesn't set it.
**Fix:** declare `PUBLIC_URL` in `render.yaml`; fail loudly at startup when unset in production.

---

## P1 — High

### 7. Rate-limit keying is unreliable in both directions
`app.set('trust proxy', 1)` (`index.js:66`). Empirically verified against the installed proxy-addr/express:
- client sends `X-Forwarded-For` and the edge **appends** the real IP → `req.ip` = real client ✓
- client-only XFF (edge passes through) → `req.ip` = **attacker-chosen** ✗
- the codebase's own comment (`auth.js:398`) says production `req.ip` resolves to *Cloudflare's edge IP* → every user shares one bucket ✗

Limiters defaulting to `req.ip` (`authLimiter`, `otpLimiter`, `forceChangeLimiter`, `exchangeLimiter`, `orgLoginLimiter`, `switchSchoolLimiter`, `pinLimiter`) are mis-keyed in at least one topology; limiters keying `cf-connecting-ip` (`loginIpLimiter`, `mobileAuthLimiter`, `forgotPasswordLimiter`, `linkCodeLimiter`) are spoofable when CF isn't proxying. Concretely: `/verify-otp`, `/force-change`, `/org-login` and the PIN endpoints lose their intended brute-force ceilings. The audit-trail IP (`securityService.recordFail`, `AuditService`) is attacker-controlled in the spoofable case.
**Fix:** decide the topology once; key every limiter on the same trustworthy value (e.g. `cf-connecting-ip` when CF proxies, else `req.ip` with `trust proxy` set to the real hop count).

### 8. Login enumeration oracle on the primary login door
`auth.js:464–486`: existence (`401`), inactivity (`403 Account inactive`) and school lifecycle (`403 pending_approval` / `rejected`) are all answered **before** the password compare, with no `recordFail` on the inactive branch. The school-less door (`/login-credentials`) implements the opposite intent correctly (dummy-hash constant work, `auth.js:694`). Unauthenticated callers with a known slug get a three-way oracle for free.

### 9. CSV formula injection — 5 of 6 writers unguarded
Only `coverage-report.js:167` (`csvCell`) prefixes `= + - @ \t \r`. `import-export.js:77` (`toCSV` — students, teachers, classes, timetable, finance, payroll, inventory, library exports), `assessment.js:1133`, `lessons.js:667`, `past-results.js:366` do quote-escaping only. A student field carrying `=cmd|'/c powershell …'!A1` runs on the registrar's Excel the moment they open the export. The CHANGELOG claim (v5.287.0) is attached to the one guarded writer — the guard was never shared.
**Fix:** extract `csvCell()` into `utils/csv.js`, use it in all writers.

### 10. HTML injection into school-branded email
`email.js:986–994` interpolates `${subject}`, `${preview}`, `${senderName}`, `${schoolName}` unescaped into the message HTML while `_escapeHtml` exists in the same file and is used by ~60 sibling templates. `parent-portal.js:795,1774` accept subjects with **no length cap or sanitisation**. A parent (lowest-privilege role) phishes any staff member from the school's own domain, with `replyTo` set to the real school address.

### 11. Unescaped `new RegExp(userInput)` → ReDoS + 500-storms
`library.js:184`, `transport.js:161,291,398`, `auth.js:2353,2484`. `q=(a+)+$` pins one event-loop tick (catastrophic backtracking); `q=[` throws `SyntaxError` → one 500 per request → the error-alert middleware emails every operator. `escape-regex.js` exists and is used by ~8 other routes.

### 12. Unauthenticated `/report-cards/verify/:reportId` returns student PII
`report-cards.js:2158`: no auth, no rate limit, returns `studentName`, `admissionNo`, `className`, `schoolName`. New report ids embed a school code (safe), but the route's own comment admits pre-fix ids "can still collide across schools" — legacy tenants have an enumerable cross-tenant PII path.

### 13. Dependency vulnerabilities
**Server (prod):** 21 vulns — 5 critical (`cross-spawn` cmd-injection, `mongodb` SRV redirect, `mongoose` prototype pollution, `proxy-addr` IP spoofing, `websocket-driver` DoS), 7 high (`body-parser`, `puppeteer`/`chromium-bidi`, `ws`, `zod`, `nodemailer` CRLF). **18 of 21 fix with compatible versions** (`npm audit fix`); `nodemailer`→10, `uuid`→14, `zod`→4 need majors.
**Client:** 20 vulns (1 critical `cross-spawn`, 13 high) — mostly build-time (vite, esbuild, postcss, browserslist) + `react-router`.
Note: the `mongoose` prototype-pollution advisory is **neutralised in practice** — `express-mongo-sanitize` strips `__proto__` keys (empirically verified), and CSV string-assignment to `__proto__` is a no-op.

### 14. `/verify-otp` has no per-account attempt counter
`auth.js:972–986`: a wrong MFA code increments nothing and clears nothing. The sibling `otpChallengeService` caps at 5 attempts per challenge — the 2FA door has no equivalent, and its only bound (10/5min per IP) is bypassable via finding 7.

---

## P2 — Medium (condensed)

| # | Finding | Location |
|---|---------|----------|
| 15 | Password policy = min-length-8 only; no complexity, no reuse history; cost-10 hashes on 4 provisioning paths vs cost-12 elsewhere | `auth.js:1783,2082,2564`; `settings.js:1187`; `students.js:1610`; `import-export.js:1212`; `demoService.js:319` |
| 16 | Anti-enumeration dummy hash is cost-10 vs real cost-12 → measurable timing oracle on `/login-credentials` | `auth.js:714,794` |
| 17 | Password tickets survive other change channels: `/change-password`, settings & platform resets never clear them → 1h takeover window after victim "fixed" the leak | `auth.js:2586`; `settings.js:1552`; `platform.js:1071` |
| 18 | Invite paths never set `mustChangePassword`; settings admin-reset `$unset`s it (platform reset keeps it) → emailed temp password can live forever | `users.js:128`; `settings.js:1065,1556` |
| 19 | `/switch-school` skips force-change, 90-day rotation and MFA (latent — inert until an org enables `multiSchoolEnabled`) | `auth.js:2811–2823` |
| 20 | `/force-change` issues a session with no MFA step-up for the 5 MFA roles that `/login` enforces | `auth.js:1779–1893` |
| 21 | Google sign-in trusts any email-string match (no `googleId` binding, no org boundary); web callback drops `email_verified`; unsigned `state` → login CSRF; attacker slug flows into `RegExp` | `auth.js:1544–1665,2346,2353` |
| 22 | `platformSecrets` key = `SHA-256(JWT_SECRET)` when dedicated key unset — rotating JWT_SECRET silently bricks every stored platform credential | `platformSecrets.js:18–37` |
| 23 | Child link codes: unsalted SHA-256 over a 32⁶ space + limiter bypassable via #7 → offline recovery minutes; each code = guardian access to one child | `link-codes.js:38–56` |
| 24 | `POST /api/collections/:col/bulk` GLOBAL branch writes client-supplied `schoolId` into shared platform collections (`system_announcements`, `behaviour_matrix`) — any school admin writes into every tenant's UI | `collections.js:76,267,405,421` |
| 25 | Branding fields (`primaryColor`, `accentColor`, `themePreset`, `loginBgUrl`) stored unvalidated; interpolated raw into the login-page CSS gradient → attacker `url()` = per-login tracker on the unauthenticated surface (`platform.js:1443` already has the validating regex) | `settings.js:273–295,561`; `Login.jsx:833` |
| 26 | Students list & class roster return the **whole document** unless `?view=list` — medical notes, guardian arrays, import leftovers leak to single-class teachers; `LIST_FIELDS` is opt-in, not default | `students.js:824`; `classes.js:408`; `teachers.js:159` |
| 27 | CORS subdomain check fails open while the slug cache is cold (every restart); `localhost` origins allowlisted in production | `corsOrigin.js:106–110,67` |
| 28 | Turnstile captcha silently disabled on all public forms when unset — and `render.yaml` declares neither key | `public.js:485`; `demoService.js:61` |
| 29 | Lockout fails open on DB read **and** write errors; `recordFail` is fire-and-forget (`.catch(()=>{})`) — a degraded `login_failures` collection removes the only per-account brute-force bound | `securityService.js:64`; `auth.js:466,513` |
| 30 | Puppeteer `setContent` renders with no request interception / network allowlist — no exploitable sink today (all producers escape; colours are constants) but latent SSRF if an unvalidated `logoUrl` ever reaches an `<img src>` | `html-to-pdf.js:79–101` |

## P3 — Low (summary)

- `secure` cookie flag gated on `NODE_ENV === 'production'` literal only (`auth.js:53`, `csrf.js:59`) — staging/fork sends session + CSRF cookies over plaintext.
- School deactivation (`platform.js:1947`) revokes no sessions/tokens (mitigated by tenantMiddleware 403 on tenant routes; school-less routes exposed ≤8h).
- `_exchangeCodes` / `_orgPickCodes` hold full JWTs, never purged on logout; in-memory only — a second instance breaks OAuth exchange (availability).
- `revokeUserTokens`/`getTokenVersion` not school-scoped — cross-tenant revocation primitive reachable from inside one school (`token-version.js:44,56`).
- 1-hour single-use reset ticket travels in a URL query string — history, mail-gateway logs, `Referer`, scanner prefetch burns it (`auth.js:1936`).
- JWT `verify()` doesn't pin `algorithms: ['HS256']` — no exploitable path (string secret ⇒ HMAC family only), defence-in-depth item.
- `DELETE /api/platform/schools/:id` does `deleteMany({ email: adminEmail })` across all tenants — legal `(schoolId,email)` duplicate data means deleting school X can delete school Y's user (`platform.js:2495`).
- Impersonation `resolvedSchoolId` falls back to `req.params.id` (SUSPECTED — needs two falsy fields to reach).
- `/api/health` publishes commit SHA + version + node unauthenticated, and reports `status:'ok'` even when `db:'disconnected'` (Render healthcheck passes during a DB outage).
- `apiLimiter`/`platformLimiter` skip outside `NODE_ENV==='production'`; startup log misreports "auth: 20/15min" while `authLimiter.max` is 300.
- Sentry: no `beforeSend` PII scrub, no `sendDefaultPii:false`; the "rotating" log file has no rotation/retention (`monitoring.js:45,78`).
- STK `amount` capped only when `invoice.balance` is a number — legacy invoices accept arbitrary overpayment; `Amount: 0` callbacks write zero-value payments (`mpesa.js:167,372`).
- `Demo2025!` hardcoded in tracked seed files (properly gated in prod, not served over HTTP — but every self-serve demo tenant clones it).
- PII in plaintext logs (student names, orphaned-user emails, raw subjects) while `telemetry.js` has a proper redactor that those sites don't use.
- Message detail returns the full `isRead` map (data minimisation; queries correctly scoped).
- `backup_logs` raw docs include `storageRef` (S3 key / absolute path) — own-school superadmin only.

## Gate blind spots (informational)

- `verify-tenant-coverage.js` counts `_model()` call sites, never inspects query **filters** — a route can `findById(req.params.id)` unscoped and stay green. Dynamic `_model(<var>)` hits are collected but **never counted**. `audit_logs` is platform-exempt, so `audit.js`'s manual `schoolId` pinning is unmeasured.
- `verify-rbac-coverage.js` allowlists 13 route files out of `total` (including the portals, mpesa, platform, sync — where IDOR lives) and counts 18 routes "protected" purely because the URL matches a self-account regex; it detects token *presence*, never ownership logic. Two allowlist entries reference files that no longer exist.
- Neither gate would have caught findings 1, 2, 24 or the P2 portal-staleness family.

## Verified clean (checked, no finding)

- **IDOR class closed:** 19 sampled route files — every tenant-collection lookup carries `schoolId` or runs through `tenantModel`; parent/student/teacher portals re-check family links per route; `sync.js` write path disabled (410); `import-export.js` builds every inserted doc server-side with `schoolId`.
- **No SSRF** (every outbound fetch targets hardcoded provider hosts); **no open redirects**.
- **No `dangerouslySetInnerHTML`/`innerHTML`** in `client/src`; `platform.html` has an `_esc()` helper and uses it.
- **Prototype pollution neutralised:** mongo-sanitize strips `__proto__` (empirically verified); CSV `__proto__` headers are string-assignment no-ops.
- **`tenantModel().aggregate()` force-prepends `$match:{schoolId}`** and throws on conflicting caller `$match` — structural defence.
- **Secrets hygiene:** `.env`/`client/.env` untracked & gitignored; no secrets in tracked files (only `.env.example` placeholders); `JWT_SECRET` fails closed with `process.exit`; local JWT_SECRET is 64 bytes.
- **CSRF double-submit** design is sound (host-only cookie asymmetry); `timingSafeEqual` used consistently; OTP hashed at rest; tickets single-use, purpose-scoped, school-scoped, 32-byte CSPRNG.
- **PIN flow:** weak-PIN rejection, 5-attempt/15-min server-side lock, bcrypt hash, rate limiter.
- **Token payload** carries no secrets; `safe-user.js` list exhaustive (violated only by `users/me`).
- **CRLF header injection disproved** empirically: nodemailer 8 folds subject CRLF into the header — the support-ticket subject cannot smuggle `Bcc`.
- **Aggregation pipelines:** every dynamic `$group._id`/`$set` key traces to compile-time literals or an allowlist.

## Suggested fix order

1. `users.js:328,407` → `safeUser(user)` (two lines; worst credential leak).
2. `terminateSession` + deactivate/unlink cascades → bump `tv` (closes the whole staleness family).
3. `render.yaml` → declare `BACKUP_ENCRYPTION_KEY`, `BACKUP_S3_*`, `AWS_*`, `PUBLIC_URL`, `TURNSTILE_*`, `GOOGLE_CLIENT_*`, `FIREBASE_SERVICE_ACCOUNT_BASE64`; backup cron refuses plaintext when key unset.
4. `mpesa.js` c2b → atomic `TransID` claim (copy the STK pattern); IP allowlist fails closed; startup warn when `PUBLIC_URL` unset in production.
5. `npm audit fix` (18 compatible) + majors: nodemailer 10, uuid 14, zod 4; client `npm audit fix`.
6. `email.js:986–994` → `_escapeHtml(subject/preview/senderName)`; cap parent-portal subject length.
7. `csvCell()` → `utils/csv.js`; use in all 5 unguarded writers.
8. `escapeRegex()` at the 5 `new RegExp` sites.
9. `settings.js:561` → validate branding fields with `platform.js:1443`'s regex; default the Students list projection to `LIST_FIELDS`.
10. Pick one rate-limit keying strategy and apply it to every limiter + audit IP.

---
*Audit run 2026-12-13. Reviewers: explore agents on nvidia/stepfun-ai/step-5-preview (4/4 completed).*

## Test suite evidence (run 2026-12-13, local)

```
Test Suites: 2 failed, 482 passed, 484 total
Tests:       9 failed, 5349 passed, 5358 total
Time:        1554 s
```

All 9 failures share one cause: `Instance failed to start within 10000ms` from mongodb-memory-server in the two `*-real-mongo.test.js` suites (`otpChallengeService.test.js`, `elective-scope-real-mongo.test.js`) — in-memory mongod startup timeouts while the machine was running four parallel audit reviewers, not assertion failures. No test asserts a behaviour this audit flagged as broken.

CI gates re-run locally, all green: `scripts/security-scan.js` ✅ · `verify-rbac-coverage.js` 100% (696/696) ✅ · `verify-tenant-coverage.js` ratchet held at 35 ✅.
