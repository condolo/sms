/* ============================================================
   Msingi — Email Utility

   Three sending modes:
   ─ Platform emails  (registration, approval, system notices)
     From: "Msingi Platform" <SMTP_USER>

   ─ School emails via platform SMTP  (default / fallback)
     From: "<School Name> via Msingi" <SMTP_USER>
     Reply-To: school.systemEmail

   ─ School emails via custom SMTP  (Standard plan+, opt-in)
     From: "<smtpFromName>" <smtpFromEmail>
     Authenticated with the school's own SMTP credentials
     Credentials stored encrypted (AES-256-GCM) on school doc.
     Falls back to platform SMTP if custom SMTP fails.

   Custom SMTP requires SMTP_ENCRYPTION_KEY in env.
   ============================================================ */
const nodemailer  = require('nodemailer');
const { _model }  = require('./model');
const { decrypt, smtpEncryptReady } = require('./smtpEncrypt');
const { resolveMessageTemplate } = require('./notificationTemplates');

/* ── Platform SMTP (fixed) ──────────────────────────────── */
const SMTP_USER      = process.env.SMTP_USER;
const SMTP_PASS      = (process.env.SMTP_PASS || '').replace(/\s+/g, '');
const SMTP_READY     = !!(SMTP_USER && SMTP_PASS);
const PLATFORM_EMAIL = process.env.PLATFORM_EMAIL || SMTP_USER || '';
const SUPPORT_EMAIL  = process.env.SUPPORT_EMAIL  || 'support@msingi.io';
const { APP_URL, appUrl } = require('./app-url');

if (!SMTP_READY) {
  console.warn('[EMAIL] ⚠️  SMTP_USER / SMTP_PASS not set — platform emails will be skipped.');
}

/* Platform transporter — created once at module load.
   Host/port configurable via env so switching providers (e.g. Gmail → Zoho)
   never requires a code change — only Render env vars. Defaults preserve
   the historical Gmail behaviour for any deploy that hasn't set SMTP_HOST. */
const SMTP_HOST = process.env.SMTP_HOST || 'smtp.gmail.com';
const SMTP_PORT = Number(process.env.SMTP_PORT) || 587;
const _platformTransporter = nodemailer.createTransport({
  host: SMTP_HOST,
  port: SMTP_PORT,
  secure: false,
  auth: { user: SMTP_USER, pass: SMTP_PASS },
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 20_000,
});

const PLATFORM_FROM = `"Msingi Platform" <${SMTP_USER}>`;

/* ── Per-school transporter cache ───────────────────────────
   Key:   schoolId (string)
   Value: { transporter, fromAddress, expiresAt }
   TTL:   60 minutes — SMTP creds rarely change
   Invalidate via invalidateSmtpCache(schoolId) after save/delete.
*/
const _smtpCache = new Map();
const SMTP_CACHE_TTL = 60 * 60 * 1000;

function invalidateSmtpCache(schoolId) {
  _smtpCache.delete(schoolId);
}

/* ── Per-school branding cache (logo for the email header) ──
   Same shape/TTL/invalidation pattern as _smtpCache directly above —
   a logo changes about as often as SMTP credentials do. Keyed by
   schoolId, value is the absolute logo URL or null (no logo uploaded,
   cached too, so a school that never uploads one isn't re-queried on
   every single email). Invalidate via invalidateLogoCache(schoolId)
   after a logo upload/delete — see settings.js's PUT/DELETE
   /school/logo routes.
*/
const _brandCache = new Map();
const BRAND_CACHE_TTL = 60 * 60 * 1000;

function invalidateLogoCache(schoolId) {
  _brandCache.delete(schoolId);
}

/* Resolves to an absolute, publicly-fetchable logo URL for this school,
   or null when none is configured. `school.logoUrl` is always written as
   a RELATIVE, self-hosted path by settings.js's upload flow
   (`/api/public/school-asset/logo?slug=...`) — fine for a browser <img>
   tag on the app's own pages, but an email is read in a mail client, not
   this app, so it needs the same "make it absolute first" fix already
   applied to the PDF renderers that hit this identical gap (see
   report-cards.js's and lesson-plan-pdf.js's _fetchImageBuf). Returns
   null (not a guess) on any lookup failure — the caller's existing
   "no schoolName" header fallback already handles that gracefully. */
async function _resolveLogoUrl(schoolId) {
  if (!schoolId) return null;
  const cached = _brandCache.get(schoolId);
  if (cached && Date.now() < cached.expiresAt) return cached.value;

  let logoUrl = null;
  try {
    const school = await _model('schools').findOne({ id: schoolId }, { logoUrl: 1 }).lean();
    if (school?.logoUrl) {
      logoUrl = /^https?:\/\//i.test(school.logoUrl) ? school.logoUrl : appUrl(school.logoUrl);
    }
  } catch (err) {
    console.error(`[EMAIL] ⚠️ Failed to resolve logo for school ${schoolId}: ${err.message}`);
  }
  _brandCache.set(schoolId, { value: logoUrl, expiresAt: Date.now() + BRAND_CACHE_TTL });
  return logoUrl;
}

/* ── Custom-SMTP outcome tracking ───────────────────────────
   A school's custom SMTP can be fully configured and still never send a
   single email — a wrong/expired credential, or the server's own
   SMTP_ENCRYPTION_KEY no longer matching what the password was encrypted
   with, both fail silently today: _sendAsSchool's fallback-to-platform
   still returns success to the caller, and the only trace is a
   console.error on the server that nobody (school admin or platform
   admin) ever sees. This persists the outcome on the school doc so
   Settings can show it instead of a badge that only means "a config was
   saved once," never "emails are currently leaving through it."

   Throttled per school — a broken custom SMTP fails on every single send,
   and a school-wide announcement can mean hundreds of those in one batch;
   writing the DB on every one of them would turn one bad credential into
   a write storm. Once every 5 minutes is plenty for an admin-facing status. */
const _smtpOutcomeThrottle = new Map(); // schoolId -> last-recorded Date.now()
const SMTP_OUTCOME_THROTTLE_MS = 5 * 60 * 1000;

async function _recordSmtpOutcome(schoolId, { ok, error } = {}) {  if (!schoolId) return;
  /* A SUCCESS is never throttled. The throttle exists only to stop one bad
     credential from turning a school-wide send into a DB write storm — but
     throttling the recovery meant a school that fixed its SMTP kept showing
     the red "Falling back to platform" badge for up to 5 minutes after emails
     were actually flowing again. Recovery should be immediate. */
  if (!ok) {
    const last = _smtpOutcomeThrottle.get(schoolId) || 0;
    if (Date.now() - last < SMTP_OUTCOME_THROTTLE_MS) return;
    _smtpOutcomeThrottle.set(schoolId, Date.now());
  } else {
    // Any success clears the throttle window so the next failure records again.
    _smtpOutcomeThrottle.delete(schoolId);
  }

  try {
    const Schools = _model('schools');
    if (ok) {
      await Schools.updateOne({ id: schoolId }, {
        $set:   { smtpLastSuccessAt: new Date().toISOString() },
        $unset: { smtpLastError: 1, smtpLastErrorAt: 1 },
      });
    } else {
      await Schools.updateOne({ id: schoolId }, {
        $set: { smtpLastError: String(error?.message || error || 'Unknown error'), smtpLastErrorAt: new Date().toISOString() },
      });
    }
  } catch (err) {
    console.error(`[EMAIL] ⚠️ Failed to record SMTP outcome for school ${schoolId}: ${err.message}`);
  }
}

/* ── Persistent email-failure log ─────────────────────────────
   `smtpLastError` on the school doc only keeps the LATEST failure —
   enough for the Settings badge, useless for "how often is this
   happening / what exactly failed". Every failed send is also upserted
   here, deduped per (scope, subject, error, hour) so a 500-recipient
   blast failing on one bad credential becomes ONE row with count=500,
   not 500 rows. Scope is the schoolId, or '__platform__' for mail that
   never belonged to a school.

   Readers:
   - school admin:  GET /api/settings/school/smtp/failures
   - platform ops:  GET /api/platform/email-failures
   Retention is 30 days, swept lazily on each write (failures are rare,
   so a sweep-per-write is cheaper than a cron). Logging never throws —
   a broken log must never break a send. */
const EMAIL_FAILURE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/* Recipient addresses are PII, and an undelivered alert is exactly when they
   would otherwise be printed in full to Render logs and persisted. Log and
   store only a masked form: `owner@example.test` -> `ow***@example.test`,
   keeping the domain so an operator can still tell which mailbox was used. */
function _maskRecipients(to) {
  return String(to || '').split(',').map(part => {
    const addr = part.trim();
    const at = addr.lastIndexOf('@');
    if (at <= 0) return '***';
    const local = addr.slice(0, at);
    // Keep two characters of a normal local part; a one-character mailbox
    // would otherwise render as `a@***@domain` and leak the separator twice.
    const shown = local.length > 2 ? local.slice(0, 2) : '';
    return `${shown}***${addr.slice(at)}`;
  }).join(', ');
}

async function _logEmailFailure({ schoolId, subject, to, via, error } = {}) {
  try {
    const Log = _model('email_failures');
    const now = new Date();
    await Log.updateOne(
      {
        scope:   schoolId || '__platform__',
        subject: String(subject || '').slice(0, 200),
        error:   String(error?.message || error || 'Unknown error').slice(0, 500),
        hour:    now.toISOString().slice(0, 13),
      },
      {
        $set: {
          lastAt:   now.toISOString(),
          via:      via || 'unknown',
          schoolId: schoolId || null,
        },
        $setOnInsert: {
          id:      require('crypto').randomUUID(),
          firstAt: now.toISOString(),
          to:      _maskRecipients(to).slice(0, 200),
        },
        $inc: { count: 1 },
      },
      { upsert: true },
    );
    if (typeof Log.deleteMany === 'function') {
      Log.deleteMany({
        lastAt: { $lt: new Date(Date.now() - EMAIL_FAILURE_RETENTION_MS).toISOString() },
      }).catch(() => {});
    }
  } catch { /* logging must never break sending */ }
}

/**
 * Resolve the transporter and From address for a school.
 * Returns { transporter, from } — always falls back to platform.
 *
 * Reply-To fallback chain (2026-10-26): opts.schoolEmail (whatever the
 * caller passed — in practice always `school.systemEmail`) wins when
 * given, else the school's own `systemEmail`/`email` fields looked up
 * here, else the platform's. Added after a direct report traced to
 * exactly the gap this closes: `systemEmail` has no Settings UI field
 * and isn't in settings.js's PATCH whitelist, so no school has ever had
 * a way to set it — every caller's `schoolEmail` argument was always
 * empty in production, meaning a reply to ANY email sent through the
 * platform-SMTP fallback path (custom SMTP not configured, or it failed)
 * landed with the platform owner instead of the school, for every school,
 * always. `school.email` (the school's own general contact address) is
 * usually set even when `systemEmail` never was, so this alone fixes most
 * real cases without needing that UI field built too.
 */
async function _resolveTransporter(schoolId, { schoolName, schoolEmail } = {}) {
  const platformFrom = schoolName ? `"${schoolName} via Msingi" <${SMTP_USER}>` : PLATFORM_FROM;

  if (!schoolId) {
    return { transporter: _platformTransporter, from: platformFrom, replyTo: schoolEmail || PLATFORM_EMAIL, isCustom: false };
  }

  /* Check cache first — schoolEmail, if this call supplied one, still wins
     over the cached school-level fallback (but never overrides a cached
     custom-SMTP result, which deliberately carries no Reply-To at all). */
  const cached = _smtpCache.get(schoolId);
  if (cached && Date.now() < cached.expiresAt) {
    if (schoolEmail && !cached.value.isCustom) return { ...cached.value, replyTo: schoolEmail };
    return cached.value;
  }

  let school = null;
  try {
    const Schools = _model('schools');
    school = await Schools.findOne(
      { id: schoolId },
      { email:1, systemEmail:1, smtpEnabled:1, smtpHost:1, smtpPort:1, smtpSecure:1, smtpUser:1, smtpPassEnc:1, smtpFromName:1, smtpFromEmail:1 }
    ).lean();
  } catch (err) {
    console.error(`[EMAIL] ⚠️ Failed to load school ${schoolId} for email resolution: ${err.message} — falling back to platform`);
  }

  const platformReplyTo = schoolEmail || school?.systemEmail || school?.email || PLATFORM_EMAIL;
  const platformResult  = { transporter: _platformTransporter, from: platformFrom, replyTo: platformReplyTo, isCustom: false };

  if (!smtpEncryptReady() || !school?.smtpEnabled || !school?.smtpHost || !school?.smtpUser || !school?.smtpPassEnc) {
    /* A school that SAVED a full custom-SMTP config (host+user+password all
       present) but is falling back here is NOT "not configured" — either
       `smtpEnabled` was turned off, or the server cannot decrypt the saved
       password (SMTP_ENCRYPTION_KEY missing/rotated). Without recording that,
       the Settings badge stays GREEN ("Custom SMTP active") while every email
       silently leaves through the platform account, and the admin cannot
       re-save (the save route 503s without the key). Reported directly. */
    const configSaved = !!(school?.smtpHost && school?.smtpUser && school?.smtpPassEnc);
    if (configSaved && !smtpEncryptReady()) {
      _recordSmtpOutcome(schoolId, {
        ok: false,
        error: new Error('SMTP_ENCRYPTION_KEY is not set on the server — saved credentials cannot be decrypted, emails are using the platform sender.'),
      }).catch(() => {});
      // Never cache a key-missing fallback: the env var may be restored on the
      // next deploy and a 60-minute stale entry would keep the school on
      // platform SMTP long after the real cause was fixed.
      return platformResult;
    }
    _smtpCache.set(schoolId, { value: platformResult, expiresAt: Date.now() + SMTP_CACHE_TTL });
    return platformResult;   // custom SMTP not configured (or decryption unavailable) — use platform
  }

  try {
    const pass = decrypt(school.smtpPassEnc);
    const t    = nodemailer.createTransport({
      host:   school.smtpHost,
      port:   school.smtpPort  || 587,
      secure: school.smtpSecure || false,
      auth:   { user: school.smtpUser, pass },
      connectionTimeout: 10_000,
      greetingTimeout:   10_000,
      socketTimeout:     15_000,
    });

    const fromName  = school.smtpFromName  || schoolName || 'School';
    const fromEmail = school.smtpFromEmail || school.smtpUser;
    const result    = {
      transporter: t,
      from:        `"${fromName}" <${fromEmail}>`,
      replyTo:     null,   // when using custom SMTP, From IS the school — no Reply-To needed
      isCustom:    true,
    };
    _smtpCache.set(schoolId, { value: result, expiresAt: Date.now() + SMTP_CACHE_TTL });
    return result;
  } catch (err) {
    console.error(`[EMAIL] ⚠️ Failed to load custom SMTP for school ${schoolId}: ${err.message} — falling back to platform`);
    _recordSmtpOutcome(schoolId, { ok: false, error: err }).catch(() => {});
    // Do NOT cache a decrypt-failure fallback. A rotated/restored key is fixed
    // out-of-band; caching the failure for 60 minutes kept every school on
    // platform SMTP long after the key was correct again.
    return platformResult;
  }
}

/* ── Core send helper ───────────────────────────────────────
   opts.fromName  — display name (platform SMTP path only)
   opts.replyTo   — Reply-To address
   opts.transporter — explicit transporter override
   opts.from      — explicit From header override
   opts.schoolId  — owner of this send; the failure log's scope
*/
async function _send(to, subject, html, opts = {}) {
  const t    = opts.transporter ?? _platformTransporter;
  const from = opts.from ?? (opts.fromName ? `"${opts.fromName}" <${SMTP_USER}>` : PLATFORM_FROM);

  /* Platform SMTP path: skip entirely if not configured */
  if (!opts.transporter && !SMTP_READY) {
    console.warn(`[EMAIL] SKIPPED (no platform SMTP): "${subject}" → ${_maskRecipients(to)}`);
    _logEmailFailure({ schoolId: opts.schoolId, subject, to, via: 'platform-unconfigured', error: new Error('Platform SMTP (SMTP_USER/SMTP_PASS) is not configured') }).catch(() => {});
    return false;
  }

  try {
    const mailOpts = { from, to, subject, html };
    if (opts.text) mailOpts.text = opts.text;
    if (opts.replyTo) mailOpts.replyTo = opts.replyTo;
    if (opts.headers && typeof opts.headers === 'object') mailOpts.headers = opts.headers;
    const info = await t.sendMail(mailOpts);
    if (opts.onSuccess) opts.onSuccess({ messageId: info?.messageId || null });
    console.log(`[EMAIL] ✅ Sent "${subject}" → ${_maskRecipients(to)}${opts.isCustom ? ' [custom SMTP]' : ''}`);
    return true;
  } catch (err) {
    console.error(`[EMAIL] ❌ Failed "${subject}" → ${_maskRecipients(to)}: ${err.message}`);
    _logEmailFailure({ schoolId: opts.schoolId, subject, to, via: opts.isCustom ? 'custom' : 'platform', error: err }).catch(() => {});
    if (opts.onFailure) opts.onFailure(err);
    return false;
  }
}

/* ── Prospect outreach sender ─────────────────────────────────
   Uses the same configured SMTP account, but with a human display
   name, a monitored Reply-To and conversation-appropriate headers.
   Operational settings come from platform_settings; only SMTP
   credentials remain environment configuration. */
function outreachReady(settings) {
  const replyTo = String(settings?.replyTo || '').trim();
  return SMTP_READY
    && settings?.enabled === true
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo);
}

async function sendOutreach({ to, subject, html, text, fromName, replyTo, headers, onSuccess, settings } = {}) {
  if (!outreachReady(settings)) {
    const error = new Error('Outreach is disabled in platform settings or the Reply-To address is invalid.');
    _logEmailFailure({ subject, to, via: 'outreach-disabled', error }).catch(() => {});
    return false;
  }
  return _send(to, subject, html, {
    fromName: fromName || settings?.fromName || 'Msingi Schools Team',
    replyTo: replyTo || settings?.replyTo,
    text,
    headers,
    onSuccess,
  });
}

/* ── School email sender ────────────────────────────────────
   Uses custom SMTP when schoolId is provided and configured.
   Falls back to platform SMTP transparently on any failure.

   opts:
     schoolName   — display name
     schoolEmail  — systemEmail (Reply-To for platform SMTP path)
     schoolId     — if provided, enables custom SMTP lookup
*/
async function _sendAsSchool(to, subject, html, { schoolName, schoolEmail, schoolId } = {}) {
  /* Demo sandbox: never let a demo tenant send real mail to third parties.
     Platform-level mail (credentials, lifecycle) goes through _send and is
     unaffected. Lazy require avoids a circular import at module load. */
  if (schoolId) {
    const { isDemoSchool } = require('./demo');
    if (await isDemoSchool(schoolId)) {
      console.warn(`[EMAIL] Demo tenant ${schoolId}: outbound "${subject}" suppressed.`);
      return false;
    }
  }

  const resolved = await _resolveTransporter(schoolId, { schoolName, schoolEmail });

  let customError = null;
  const result = await _send(to, subject, html, {
    transporter: resolved.transporter,
    from:        resolved.from,
    replyTo:     resolved.replyTo,
    isCustom:    resolved.isCustom,
    schoolId,
    onFailure:   resolved.isCustom ? (err) => { customError = err; } : undefined,
  });

  if (resolved.isCustom) {
    _recordSmtpOutcome(schoolId, result ? { ok: true } : { ok: false, error: customError }).catch(() => {});
  }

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

  return result;
}

/* HTML-escape — every other template below interpolates admin/staff-
   entered strings (already a trusted path); sendContactEnquiry is the
   one function fed directly by an anonymous public visitor, so its own
   fields get escaped before going into the template. */
function _escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ── Shared HTML wrapper ───────────────────────────────────
   schoolName — if provided, shown in the header (alongside the school's
     own logo when one is configured — see schoolId below).
   schoolId   — when given, the header shows THIS SCHOOL's own uploaded
     logo (Settings → School Profile) instead of the generic Msingi
     mark. Reported directly: every school-facing email showed the
     Msingi wordmark in the header regardless of the school's own
     identity — the "via Msingi"/"Powered by Msingi" framing belongs in
     the footer (still there, see below), not standing in for the
     school's own brand the parent/teacher/admin actually recognizes.
     A school that hasn't uploaded a logo yet keeps the exact previous
     fallback (🎓 Msingi + school name as a subtitle) — this never
     makes a branding-less school's email look broken or blank.
   Async (resolves the logo via the cached _resolveLogoUrl lookup) —
   every caller already runs inside an async function, so this is an
   `await` away, not a structural change to how these are called.
*/
async function _wrap(body, schoolName, schoolId) {
  const logoUrl = await _resolveLogoUrl(schoolId);
  const header = logoUrl
    ? `<img src="${logoUrl}" alt="${_escapeHtml(schoolName || 'School')}" style="max-height:56px;max-width:240px;display:block;margin:0 auto 10px;border:0">
       <p style="color:#fff;margin:0;font-size:17px;font-weight:700;letter-spacing:-.2px">${_escapeHtml(schoolName || '')}</p>`
    : schoolName
      ? `<h1 style="color:#fff;margin:0;font-size:22px;font-weight:700;letter-spacing:-.3px">🎓 Msingi</h1>
         <p style="color:rgba(255,255,255,.75);margin:4px 0 0;font-size:13px">${_escapeHtml(schoolName)}</p>`
      : `<h1 style="color:#fff;margin:0;font-size:22px;font-weight:700;letter-spacing:-.3px">🎓 Msingi</h1>
         <p style="color:rgba(255,255,255,.8);margin:6px 0 0;font-size:13px">School Management Platform</p>`;
  return `<!DOCTYPE html><html><head><meta charset="UTF-8">
  <style>
    body{font-family:Inter,Arial,sans-serif;background:#f8fafc;margin:0;padding:0}
    .wrap{max-width:580px;margin:32px auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.08)}
    .hd{background:linear-gradient(135deg,#4f46e5,#7c3aed);padding:32px;text-align:center}
    .hd h1{color:#fff;margin:0;font-size:22px;font-weight:700;letter-spacing:-.3px}
    .bd{padding:32px}
    .bd p{color:#374151;font-size:15px;line-height:1.6;margin:0 0 16px}
    .bd h2{color:#1e1b4b;font-size:17px;margin:0 0 12px}
    .info{background:#f1f5f9;border-radius:8px;padding:16px 20px;margin:16px 0}
    .info p{margin:4px 0;font-size:14px;color:#374151}
    .info strong{color:#1e1b4b}
    /* Decorative only — many mail clients (especially native mobile mail
       apps) strip head/style blocks entirely. Every .btn anchor below
       now also carries this same look as an inline style attribute,
       which survives everywhere; a capable client just sees the
       identical result twice. Reported directly, with a screenshot: a
       welcome-credentials email's Sign-In button rendered as a blank
       gap with no visible text or color at all — the anchor had no
       styling left once this block was stripped, nothing else to fall
       back to. */
    .btn{display:inline-block;background:linear-gradient(135deg,#4f46e5,#7c3aed);color:#fff!important;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0}
    .ft{padding:20px 32px;background:#f8fafc;text-align:center;font-size:12px;color:#9ca3af;border-top:1px solid #e5e7eb}
    .badge{display:inline-block;padding:3px 10px;border-radius:20px;font-size:12px;font-weight:600}
    .badge.pending{background:#fef3c7;color:#92400e}
    .badge.approved{background:#d1fae5;color:#065f46}
    .badge.rejected{background:#fee2e2;color:#991b1b}
  </style></head><body>
  <div class="wrap">
    <div class="hd">${header}</div>
    <div class="bd">${body}</div>
    <div class="ft">Powered by <a href="${APP_URL}" style="color:#4f46e5;text-decoration:none;font-weight:600">Msingi</a><br>
    This is an automated message — please do not reply directly to this address.</div>
  </div></body></html>`;
}

/* ══════════════════════════════════════════════════════════════
   PLATFORM EMAILS — sent from Msingi Platform identity
   (school registration flow, system notices, platform alerts)
   ══════════════════════════════════════════════════════════════ */
/* Platform team invite — a named operator account was created for
   this person; they must set their own password to activate it. The
   token is single-use and expires; only its hash is stored server-side. */
async function sendPlatformOperatorInvite({ name, email: toEmail, inviterName, templateLabel, inviteUrl, expiresAt }) {
  const expires = expiresAt ? new Date(expiresAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : null;
  const html = await _wrap(`
    <h2>You've been invited to the Msingi platform team</h2>
    <p>Hi ${_escapeHtml(name || 'there')},${inviterName ? ` <strong>${_escapeHtml(inviterName)}</strong> has` : ' you have been'} invited you to a Msingi platform operator account${templateLabel ? ` with the role <strong>${_escapeHtml(templateLabel)}</strong>` : ''}.</p>
    <p>Choose a password to activate your account:</p>
    <p style="text-align:center"><a href="${inviteUrl}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Set your password &rarr;</a></p>
    <div class="info">
      <p><strong>Sign-in:</strong> ${_escapeHtml(toEmail)}</p>
      ${expires ? `<p><strong>Invite expires:</strong> ${expires}</p>` : ''}
    </div>
    <p style="font-size:13px;color:#6b7280">If you weren't expecting this, you can safely ignore this email — the invite expires on its own and nothing is activated until a password is set.</p>
  `);
  return _send(toEmail, '[Msingi] Your platform team invitation', html);
}

/* 2. School registered — pending review */
async function sendRegistrationPending({ adminName, adminEmail, schoolName, plan }) {
  const html = await _wrap(`
    <h2>Your application is under review 👋</h2>
    <p>Hi ${adminName},</p>
    <p>Thank you for registering <strong>${schoolName}</strong> on Msingi. We have received your application and our team is reviewing it.</p>
    <div class="info">
      <p><strong>School:</strong> ${schoolName}</p>
      <p><strong>Plan:</strong> ${plan}</p>
      <p><strong>Status:</strong> <span class="badge pending">⏳ Pending Review</span></p>
    </div>
    <p>You will receive another email within <strong>24 hours</strong> once your account has been reviewed. If approved, you will receive your login credentials and can start setting up your school immediately.</p>
    <p>If you have any questions, contact us at <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
    <p>Thank you for choosing Msingi!</p>
  `);
  return _send(adminEmail, `Application Received — ${schoolName} | Msingi`, html);
}

/* 2. New school registered — alert to platform admin */
async function sendAdminNewSchoolAlert({ schoolName, slug, adminName, adminEmail, plan, country, city, curriculum, sections }) {
  const html = await _wrap(`
    <h2>🏫 New School Registration</h2>
    <p>A new school has registered and is awaiting your approval.</p>
    <div class="info">
      <p><strong>School:</strong> ${schoolName}</p>
      <p><strong>Slug:</strong> ${slug}</p>
      <p><strong>Admin:</strong> ${adminName} (${adminEmail})</p>
      <p><strong>Plan:</strong> ${plan}</p>
      <p><strong>Location:</strong> ${city}, ${country}</p>
      <p><strong>Curriculum:</strong> ${(curriculum || []).join(', ')}</p>
      <p><strong>Sections:</strong> ${(sections || []).join(', ')}</p>
      <p><strong>Status:</strong> <span class="badge pending">⏳ Pending Approval</span></p>
    </div>
    <p style="text-align:center">
      <a href="${APP_URL}/platform" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Review in Platform Dashboard →</a>
    </p>
  `);
  return _send(PLATFORM_EMAIL, `[Msingi] New School Registration — ${schoolName}`, html);
}

/* Server-error alert to the platform team. Sent through the platform
   transporter; the caller has already deduplicated/rate-limited it.
   kind:'test' is the Diagnostics canary (error-alerts.sendTestAlert): the
   same rows and footer, but a heading, summary and [Msingi] TEST subject
   that make it unmistakable in an inbox — a probe that read like a real
   500 is a probe that gets treated as one. Every other kind renders
   byte-identical to before. */
async function sendServerErrorAlert({
  kind = 'first', to, method, route, status, message, count,
  firstSeenAt, lastSeenAt, correlationId, schoolId, userId, role, ip,
  userAgent, commit, occurredAt, stack,
}) {
  const row = (label, value) => value
    ? `<p><strong>${_escapeHtml(label)}:</strong> <code>${_escapeHtml(value)}</code></p>`
    : '';
  const heading = kind === 'test'
    ? `TEST ALERT: alert delivery is working — ${_escapeHtml(method)} ${_escapeHtml(route)}`
    : kind === 'resolved'
      ? `Resolved: ${_escapeHtml(status)} ${_escapeHtml(method)} ${_escapeHtml(route)}`
      : kind === 'digest'
        ? `Still failing: ${_escapeHtml(status)} ${_escapeHtml(method)} ${_escapeHtml(route)}`
        : `${_escapeHtml(status)} Internal Server Error: ${_escapeHtml(method)} ${_escapeHtml(route)}`;
  const summary = kind === 'test'
    ? 'This is a synthetic delivery test, not a real server error. Recipient resolution and SMTP are working.'
    : kind === 'resolved'
      ? `No occurrences for 30 minutes. Total occurrences: <strong>${_escapeHtml(count)}</strong>.`
      : kind === 'digest'
        ? `This incident is still open. Occurrences so far: <strong>${_escapeHtml(count)}</strong>.`
        : `A new server error was recorded. Occurrences so far: <strong>${_escapeHtml(count)}</strong>.`;
  /* Injected only for the canary, and concatenated rather than interpolated
     on its own line, so a first/digest/resolved email renders byte-for-byte
     what it rendered before this branch existed. */
  const testNote = kind === 'test'
    ? `\n    <p style="font-size:13px;color:#6b7280">No server error occurred and no incident was recorded — this email only proves that alert delivery works.</p>`
    : '';
  /* A canary must not end with a footer saying "Repeats update this incident":
     that is the one sentence a reader would quote to conclude a real incident
     exists. Every non-test kind keeps the original footer. */
  const footer = kind === 'test'
    ? 'Automated alert-delivery test from Msingi. This message was sent by the Diagnostics canary; no incident was recorded.'
    : 'Automated incident alert from Msingi. Repeats update this incident and are digested every 15 minutes.';
  const html = await _wrap(`
    <h2>${heading}</h2>
    <p>${summary}</p>${testNote}
    <div class="info">
      ${row('Message', message)}
      ${row('Count', count)}
      ${row('First seen', firstSeenAt)}
      ${row('Last seen', lastSeenAt)}
      ${row('Correlation ID', correlationId)}
      ${row('School ID', schoolId)}
      ${row('User ID', userId)}
      ${row('Role', role)}
      ${row('IP', ip)}
      ${row('Commit', commit)}
      ${row('Occurred', occurredAt)}
      ${row('User agent', userAgent)}
    </div>
    ${stack ? `<p><strong>Stack</strong></p><pre style="white-space:pre-wrap;font-size:12px;background:#f8fafc;padding:12px;border-radius:8px;overflow:auto">${_escapeHtml(stack)}</pre>` : ''}
    <p style="font-size:13px;color:#6b7280">${footer}</p>
  `);
  const prefix = kind === 'test'
    ? '[Msingi] TEST'
    : kind === 'resolved' ? '[Msingi] Resolved' : `[Msingi] ${status}`;
  return _send(to, `${prefix} ${method} ${String(route).slice(0, 120)}`, html);
}

/* Build a school's dedicated subdomain login URL from its slug.
   APP_URL might be "https://school-management-ecosystem.onrender.com" or
   "https://msingi.io" — extract the base host and prepend the slug.
   Every "here's how to sign in" email needs this; centralised so a caller
   can't accidentally pass the bare marketing-site URL instead (this
   happened at every sendWelcomeCredentials call site before it was
   centralised — see CHANGELOG). Falls back to a path-based, no-slug URL
   for localhost/raw-IP APP_URLs, or when slug is missing/falsy. */
function _buildSchoolLoginUrl(slug) {
  let loginUrl = `${APP_URL}/login`;
  if (!slug) return loginUrl;
  try {
    const u     = new URL(APP_URL);
    const parts = u.hostname.split('.');
    // If the host already has 3+ parts it has a subdomain — strip it to get base
    const base  = parts.length >= 3 ? parts.slice(1).join('.') : u.hostname;
    // localhost / raw IPs → keep the path-based fallback
    if (!u.hostname.match(/^\d+\.\d+/) && u.hostname !== 'localhost') {
      loginUrl = `${u.protocol}//${slug}.${base}`;
    }
  } catch { /* keep default */ }
  return loginUrl;
}

/* Absolute link to a specific page on a school's own address, e.g.
   _buildSchoolPageUrl('greenwood', '/parent-dashboard', { child: 'stu_1' })
   → https://greenwood.msingi.io/parent-dashboard?child=stu_1&school=greenwood
   Same host rule as _buildSchoolLoginUrl. `school` is always added so the
   page can send a signed-out reader to the right school's login even on a
   host without subdomains (localhost / raw IP), and the web app remembers
   the page across login (client/src/utils/postLoginRedirect.js) — so a
   notification link lands on the item itself, never on the msingi.io
   homepage (reported 2026-11-12: "on receiving the notification on a
   weekly snapshot, when going to the site there's nothing"). */
function _buildSchoolPageUrl(slug, pathname, params = {}) {
  const loginUrl = _buildSchoolLoginUrl(slug);
  const origin   = loginUrl.replace(/\/login$/, '');
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') qs.set(k, String(v));
  if (slug) qs.set('school', slug);
  const q = qs.toString();
  return `${origin}${pathname.startsWith('/') ? pathname : `/${pathname}`}${q ? `?${q}` : ''}`;
}

/* 3. School approved — welcome email with credentials */
async function sendApprovalWelcome({ adminName, adminEmail, schoolName, slug, plan, tempPassword }) {
  const loginUrl = _buildSchoolLoginUrl(slug);
  const hasPassword = !!tempPassword;
  const html = await _wrap(`
    <h2>🎉 Your school is approved!</h2>
    <p>Hi ${adminName},</p>
    <p>Great news! <strong>${schoolName}</strong> has been approved on Msingi. Your account is now active and ready to use.</p>
    <div class="info">
      <p><strong>School:</strong> ${schoolName}</p>
      <p><strong>Plan:</strong> ${plan}</p>
      <p><strong>Status:</strong> <span class="badge approved">✓ Approved</span></p>
      <p><strong>Your dedicated portal:</strong> <a href="${loginUrl}" style="color:#4f46e5;font-weight:600">${loginUrl}</a></p>
    </div>
    <div style="background:#ede9fe;border-radius:8px;padding:14px 18px;margin:16px 0">
      <p style="margin:0;font-size:13px;color:#4c1d95">
        📌 <strong>Bookmark this URL</strong> — it's your school's permanent home on Msingi.
        Share it with your staff so they can log in directly.
      </p>
    </div>
    <h2>Your Login Credentials</h2>
    <div class="info">
      <p><strong>Email:</strong> ${adminEmail}</p>
      ${hasPassword ? `<p><strong>Temporary Password:</strong> <span style="font-family:monospace;font-size:16px;font-weight:700;color:#4f46e5;background:#ede9fe;padding:4px 10px;border-radius:4px;letter-spacing:1px">${tempPassword}</span></p>` : ''}
    </div>
    ${hasPassword ? `<div style="background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;padding:14px 18px;margin:16px 0">
      <p style="margin:0;font-size:13px;color:#92400e"><strong>⚠️ Important:</strong> You will be asked to set a new password on your first login. Choose something strong — this temporary password will no longer work after you change it.</p>
    </div>` : ''}
    <p style="text-align:center">
      <a href="${loginUrl}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Log In to Msingi →</a>
    </p>
    <p style="font-size:13px;color:#6b7280">Need help? Contact us at <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
    <p style="font-size:12px;color:#9ca3af">⚠️ Never share your password with anyone — Msingi will never ask for it by email.</p>
  `);
  return _send(adminEmail, `✅ Your Msingi account is approved — ${schoolName}`, html);
}

/* 4. School rejected */
async function sendRejectionEmail({ adminName, adminEmail, schoolName, reason }) {
  const html = await _wrap(`
    <h2>Application Update — ${schoolName}</h2>
    <p>Hi ${adminName},</p>
    <p>Thank you for your interest in Msingi. After reviewing your application for <strong>${schoolName}</strong>, we are unable to approve it at this time.</p>
    ${reason ? `<div class="info"><p><strong>Reason:</strong> ${reason}</p></div>` : ''}
    <p>If you believe this is an error or would like to discuss further, please contact us at <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
    <p style="font-size:13px;color:#6b7280">You are welcome to re-apply after addressing any concerns raised.</p>
  `);
  return _send(adminEmail, `Msingi Application Update — ${schoolName}`, html);
}

/* 5. Platform admin approved alert (internal cc) */
async function sendAdminApprovalAlert({ schoolName, adminEmail, plan }) {
  const html = await _wrap(`
    <h2>✅ School Approved</h2>
    <p>You approved <strong>${schoolName}</strong>.</p>
    <div class="info">
      <p><strong>Admin email:</strong> ${adminEmail}</p>
      <p><strong>Plan:</strong> ${plan}</p>
      <p><strong>Status:</strong> <span class="badge approved">✓ Active</span></p>
    </div>
    <p style="text-align:center">
      <a href="${APP_URL}/platform" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">View in Platform Dashboard →</a>
    </p>
  `);
  return _send(PLATFORM_EMAIL, `[Msingi] Approved: ${schoolName}`, html);
}

/* 5b. Security alert — repeated login failures on a school account */
async function sendSecurityAlert({ adminEmail, adminName, schoolName, schoolEmail, schoolId = null, loginId, count, ip }) {
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'security_alert', { name: adminName || 'Administrator', schoolName, count });
  const html = await _wrap(`
    <h2>⚠️ Security Alert — Repeated Login Failures</h2>
    ${bodyHtml}
    <div class="info">
      <p><strong>School:</strong> ${schoolName}</p>
      <p><strong>Account:</strong> ${loginId}</p>
      <p><strong>Failed attempts:</strong> ${count}</p>
      <p><strong>Source IP:</strong> ${ip}</p>
      <p><strong>Status:</strong> <span style="color:#dc2626;font-weight:600">Locked 24 hours</span></p>
    </div>
    <p style="font-size:13px;color:#6b7280">This is an automated security alert from Msingi. Do not reply.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(adminEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 6. Trial expiry reminder (platform → school admin).
   Goes through _sendAsSchool like every other school-addressed mail, so a
   school with working custom SMTP hears about its own trial from its own
   address; without one it falls back to the platform sender as before. */
async function sendTrialReminder({ adminName, adminEmail, schoolName, schoolEmail, schoolId = null, plan, daysLeft, trialEnds }) {
  const urgency = daysLeft === 0 ? '🚨 Today is your last day' : daysLeft === 1 ? '⚠️ 1 day left' : `⏰ ${daysLeft} days left`;
  const support = schoolEmail || SUPPORT_EMAIL;
  const html = await _wrap(`
    <h2>${urgency} on your free trial</h2>
    <p>Hi ${adminName},</p>
    <p>Your 30-day free trial for <strong>${schoolName}</strong> ${daysLeft === 0 ? 'ends <strong>today at midnight</strong>' : `ends in <strong>${daysLeft} day${daysLeft !== 1 ? 's' : ''}</strong>`}.</p>
    <div class="info">
      <p><strong>School:</strong> ${schoolName}</p>
      <p><strong>Current Plan:</strong> ${plan}</p>
      <p><strong>Trial Ends:</strong> ${trialEnds}</p>
    </div>
    <p>To keep your school running smoothly with no interruption, please confirm your subscription before the trial expires.</p>
    <p style="text-align:center">
      <a href="${APP_URL}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Manage My Subscription →</a>
    </p>
    <p style="font-size:13px;color:#6b7280">Questions? Contact us at <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(adminEmail, `${urgency} — Msingi trial for ${schoolName}`, html, { schoolName, schoolEmail, schoolId });
}

/* 12. System-wide update / maintenance notice to school admins.
   Addressed to a school, so it goes through _sendAsSchool — a school with
   working custom SMTP gets the notice from its own address, without one
   from the platform sender as before. */
async function sendSystemUpdateNotice({ adminName, adminEmail, schoolName, schoolEmail = null, schoolId = null, title, description, type, scheduledAt, affectsAt }) {
  const typeIcons  = { maintenance:'🔧', update:'🚀', security:'🔒', info:'ℹ️' };
  const typeLabels = { maintenance:'Scheduled Maintenance', update:'Platform Update', security:'Security Notice', info:'Platform Notice' };
  const icon   = typeIcons[type]  || 'ℹ️';
  const label  = typeLabels[type] || 'Platform Notice';
  const urgent = type === 'maintenance' || type === 'security';

  const scheduledLine = scheduledAt
    ? `<p><strong>Scheduled:</strong> ${new Date(scheduledAt).toLocaleString('en-GB', { dateStyle:'long', timeStyle:'short' })}</p>`
    : '';
  const affectsLine = affectsAt
    ? `<p><strong>Maintenance window:</strong> ${new Date(affectsAt).toLocaleString('en-GB', { dateStyle:'long', timeStyle:'short' })}</p>`
    : '';

  const html = await _wrap(`
    <h2>${icon} ${label}</h2>
    <p>Hi ${adminName},</p>
    <p>You are receiving this notice as the administrator of <strong>${schoolName}</strong> on Msingi.</p>
    <div class="info">
      <p><strong>Notice:</strong> ${title}</p>
      ${scheduledLine}
      ${affectsLine}
    </div>
    <p style="white-space:pre-line">${description}</p>
    ${urgent ? `
    <div style="background:#fef3c7;border:1px solid #fde68a;border-radius:8px;padding:16px;margin:16px 0">
      <p style="margin:0;font-size:13px;color:#92400e"><strong>⚠️ Action recommended:</strong> Before this update, please log in and create a data backup. This takes less than a minute and ensures your data is safe.</p>
    </div>
    <p style="text-align:center">
      <a href="${APP_URL}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Log In & Back Up Now →</a>
    </p>` : `
    <p style="text-align:center">
      <a href="${APP_URL}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Visit Your Dashboard →</a>
    </p>`}
    <p style="font-size:13px;color:#6b7280">Questions about this notice? Contact us at <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(adminEmail, `${icon} Msingi — ${label}: ${title}`, html, { schoolName, schoolEmail, schoolId });
}

/* ══════════════════════════════════════════════════════════════
   SCHOOL EMAILS — sent from the school's identity
   From:     "<School Name> via Msingi" <SMTP_USER env var>
   Reply-To: school.systemEmail  (falls back to PLATFORM_EMAIL)

   All school-level functions accept schoolEmail as the last
   destructured param. Callers pass school.systemEmail.
   ══════════════════════════════════════════════════════════════ */

/* 7. Two-factor authentication OTP */
async function sendLoginOTP({ name, email, otp, schoolName, schoolEmail, schoolId = null, ttlMinutes = 5 }) {
  const support = schoolEmail || SUPPORT_EMAIL;
  const html = await _wrap(`
    <h2>Your sign-in code 🔐</h2>
    <p>Hi ${name},</p>
    <p>Someone (hopefully you!) is signing in to <strong>${schoolName}</strong> on Msingi. Use the code below to complete your login.</p>
    <div style="text-align:center;margin:24px 0">
      <div style="display:inline-block;background:#f1f5f9;border:2px dashed #c7d2fe;border-radius:12px;padding:18px 36px">
        <div style="font-size:36px;font-weight:800;letter-spacing:10px;color:#4f46e5;font-family:monospace">${otp}</div>
      </div>
    </div>
    <p style="font-size:13px;color:#6b7280">This code expires in <strong>${ttlMinutes} minutes</strong>. If you did not attempt to sign in, please change your password immediately and contact <a href="mailto:${support}">${support}</a>.</p>
    <p style="font-size:12px;color:#9ca3af">Do not share this code with anyone — Msingi will never ask for it.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(email, `${otp} — Your ${schoolName} sign-in code`, html, { schoolName, schoolEmail, schoolId });
}

/* 7b. Password reset — the link a user follows from "Forgot password?".
   `resetUrl` is built by the CALLER (auth.js) from schoolLoginUrl(), never
   from PUBLIC_URL: PUBLIC_URL is not provisioned in production and a relative
   or wrong-host reset link is useless. ttlMinutes is passed in for the same
   reason sendLoginOTP takes one — the email must state the real window. */
async function sendPasswordReset({ name, email, resetUrl, schoolName, schoolEmail, schoolId = null, ttlMinutes = 60 }) {
  const support = schoolEmail || SUPPORT_EMAIL;
  const html = await _wrap(`
    <h2>Reset your password 🔑</h2>
    <p>Hi ${name},</p>
    <p>Someone asked to reset the password for your <strong>${schoolName}</strong> account. If that was you, choose a new password below.</p>
    <p style="text-align:center"><a href="${resetUrl}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Choose a new password &rarr;</a></p>
    <p style="font-size:13px;color:#6b7280">This link expires in <strong>${ttlMinutes} minutes</strong> and can only be used once. If it expires, just ask for another from the sign-in page.</p>
    <p style="font-size:13px;color:#6b7280">If you did not ask for this, you can ignore this email — your password stays exactly as it is. If it keeps happening, contact <a href="mailto:${support}">${support}</a>.</p>
    <p style="font-size:12px;color:#9ca3af">For your safety, never forward this link to anyone.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(email, `Reset your ${schoolName} password`, html, { schoolName, schoolEmail, schoolId });
}

/* 8. New user welcome — sends login credentials
   `slug` builds the school's own subdomain login URL (via
   _buildSchoolLoginUrl) — every call site used to build/pass a raw
   `loginUrl` string instead, and every one of them got it wrong (bare
   APP_URL, no slug), sending new users to the public marketing site
   instead of their school's login page. Deriving it here, from the one
   piece of data every caller already has (the school), closes the door
   on that whole class of mistake rather than trusting each call site to
   get the URL construction right individually. */
async function sendWelcomeCredentials({ name, email, tempPassword, schoolName, schoolEmail, schoolId = null, role, slug }) {
  const loginUrl  = _buildSchoolLoginUrl(slug);
  const roleLabel = (role || 'staff').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  const support   = schoolEmail || PLATFORM_EMAIL;
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'welcome_user', { name, schoolName, role: roleLabel });
  const html = await _wrap(`
    <h2>Welcome to ${schoolName}! 🎉</h2>
    ${bodyHtml}
    <div class="info">
      <p><strong>School:</strong> ${schoolName}</p>
      <p><strong>Role:</strong> ${roleLabel}</p>
      <p><strong>Email:</strong> ${email}</p>
      <p><strong>Password:</strong> <span style="font-family:monospace;font-size:15px;font-weight:700;color:#4f46e5;background:#ede9fe;padding:3px 8px;border-radius:4px">${tempPassword}</span></p>
    </div>
    <p style="text-align:center">
      <a href="${loginUrl || APP_URL}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Sign In Now →</a>
    </p>
    <p style="font-size:13px;color:#6b7280">If you did not expect this email, contact your school administrator at <a href="mailto:${support}">${support}</a>.</p>
    <p style="font-size:12px;color:#9ca3af">⚠️ Never share your password with anyone — Msingi will never ask for it.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(email, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 9. Password expiry reminder */
async function sendPasswordExpirySoon({ name, email, schoolName, schoolEmail, schoolId = null, daysLeft }) {
  const urgency      = daysLeft <= 1 ? '🚨 Urgent' : daysLeft <= 3 ? '⚠️ Action needed' : '🔑 Reminder';
  const expiryWhen   = daysLeft <= 0 ? 'today' : `in ${daysLeft} day${daysLeft !== 1 ? 's' : ''}`;
  const expiryMessage = daysLeft <= 0 ? 'has expired' : `will expire in ${daysLeft} day${daysLeft !== 1 ? 's' : ''}`;
  const support = schoolEmail || SUPPORT_EMAIL;
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'password_expiry', { name, schoolName, expiryMessage, urgency, expiryWhen });
  const html = await _wrap(`
    <h2>${urgency}: Your password expires ${expiryWhen}</h2>
    ${bodyHtml}
    <p style="text-align:center">
      <a href="${APP_URL}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Update Password Now →</a>
    </p>
    <p style="font-size:13px;color:#6b7280">Need help? Contact your school administrator at <a href="mailto:${support}">${support}</a>.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(email, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 10. Password changed — security confirmation */
async function sendPasswordChanged({ name, email, schoolName, schoolEmail, schoolId = null }) {
  const support = schoolEmail || SUPPORT_EMAIL;
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'password_changed', { name, schoolName });
  const html = await _wrap(`
    <h2>✅ Password updated successfully</h2>
    ${bodyHtml}
    <p style="font-size:13px;color:#6b7280">If you did not make this change, contact your school administrator immediately at <a href="mailto:${support}">${support}</a>.</p>
    <p style="text-align:center">
      <a href="${APP_URL}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Sign In →</a>
    </p>
  `, schoolName, schoolId);
  return _sendAsSchool(email, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 11. Role / permission change notification */
/* Parent login email moved (v5.277.0) — sent to BOTH the old and new
   address when a guardian email edit on the student profile moves the
   parent's login (students.js PUT /:id). Fixed wording, no editable
   template: it is a security notice like a password change. */
async function sendLoginEmailChanged({ name, email, newEmail, schoolName, schoolEmail, schoolId = null }) {
  const support = schoolEmail || SUPPORT_EMAIL;
  const subject = `Your ${schoolName || 'school'} sign-in email has changed`;
  const html = await _wrap(`
    <h2>Your sign-in email has changed</h2>
    <p>Hello ${name || ''},</p>
    <p>The school updated the email on your parent account. From now on, sign in and receive school notifications at <strong>${newEmail}</strong>. Your password has not changed.</p>
    <p style="font-size:13px;color:#6b7280">If you did not expect this change, contact the school at <a href="mailto:${support}">${support}</a>.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(email, subject, html, { schoolName, schoolEmail, schoolId });
}

async function sendRoleChanged({ name, email, schoolName, schoolEmail, schoolId = null, oldRole, newRole, changedBy }) {
  const fmt    = r => (r || 'staff').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  const support = schoolEmail || SUPPORT_EMAIL;
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'role_changed', { name, schoolName });
  const html = await _wrap(`
    <h2>🔄 Your account permissions have changed</h2>
    ${bodyHtml}
    <div class="info">
      <p><strong>School:</strong> ${schoolName}</p>
      <p><strong>Previous role:</strong> ${fmt(oldRole)}</p>
      <p><strong>New role:</strong> <span style="font-weight:700;color:#4f46e5">${fmt(newRole)}</span></p>
      ${changedBy ? `<p><strong>Changed by:</strong> ${changedBy}</p>` : ''}
    </div>
    <p style="text-align:center">
      <a href="${APP_URL}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Sign In →</a>
    </p>
    <p style="font-size:13px;color:#6b7280">If you believe this change was made in error, contact your school administrator at <a href="mailto:${support}">${support}</a>.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(email, subject, html, { schoolName, schoolEmail, schoolId });
}

/* PLAT-01 remediation — impersonation notice, sent to the impersonated
   admin's own account the moment a platform operator's session is
   granted (not after the fact) — see server/routes/platform.js's
   impersonate route, which calls this via notify-dispatch.js the same
   way every other event in this file is triggered. */
async function sendImpersonationNotice({ name, email, schoolName, schoolEmail, schoolId = null, operatorName, reason, startedAt, expiresAt }) {
  const support = schoolEmail || SUPPORT_EMAIL;
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'platform_impersonation', { name, schoolName });
  const html = await _wrap(`
    <h2>🔐 Msingi support accessed your account</h2>
    ${bodyHtml}
    <div class="info">
      <p><strong>Accessed by:</strong> ${operatorName}</p>
      <p><strong>Reason given:</strong> ${reason}</p>
      <p><strong>Started:</strong> ${startedAt}</p>
      <p><strong>Access ends by:</strong> ${expiresAt}</p>
    </div>
    <p>This access is recorded in your school's Audit Log (Settings → Audit Log) and ends automatically at the time above — sooner if you end it yourself from that same entry.</p>
    <p style="font-size:13px;color:#6b7280">If you did not expect this, contact us immediately at <a href="mailto:${support}">${support}</a>.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(email, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 13. In-app message / announcement notification */
async function sendMessageNotification({ recipientName, recipientEmail, senderName, subject, preview, schoolName, schoolEmail, schoolId = null, isDirect, appUrl }) {
  const url   = appUrl || APP_URL;
  const icon  = isDirect ? '✉️' : '📢';
  const label = isDirect ? 'New Message' : 'School Announcement';
  const templateKey = isDirect ? 'new_message' : 'announcement';
  const { subject: emailSubject, bodyHtml } = await resolveMessageTemplate(schoolId, templateKey, { recipientName, senderName, schoolName, subject });
  const html = await _wrap(`
    <h2>${icon} ${label}</h2>
    ${bodyHtml}
    <div class="info">
      <p><strong>Subject:</strong> ${subject}</p>
      <p><strong>Preview:</strong> ${preview}</p>
      ${!isDirect ? `<p><strong>From:</strong> ${senderName} · ${schoolName}</p>` : ''}
    </div>
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Open ${schoolName} →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You are receiving this because you are a member of <strong>${schoolName}</strong>. Log in to manage your notification preferences.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, emailSubject, html, { schoolName, schoolEmail, schoolId });
}

/* 13. Assessment reminder — sent to teachers */
async function sendAssessmentReminder({
  name, email: toEmail, assessment, termNumber, dateFrom, dateTo,
  status, schoolName, schoolEmail, schoolId = null,
}) {
  const statusDetails = {
    upcoming: { icon: '📅', title: 'Upcoming Assessment', color: '#4f46e5', msg: `opens on ${dateFrom} and closes on ${dateTo}` },
    open:     { icon: '✏️',  title: 'Assessment Open',    color: '#16a34a', msg: `is currently open and closes on ${dateTo}` },
    overdue:  { icon: '⚠️',  title: 'Overdue Assessment', color: '#dc2626', msg: `closed on ${dateTo} — please enter marks as soon as possible` },
  }[status] || { icon: '📋', title: 'Assessment Reminder', color: '#4f46e5', msg: '' };

  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'assessment_reminder', {
    name, schoolName, assessment, termNumber, status, statusMessage: statusDetails.msg,
  });
  const html = await _wrap(`
    <h2>${statusDetails.icon} ${statusDetails.title}</h2>
    ${bodyHtml}
    <div class="info">
      <p><strong>Assessment:</strong> ${assessment}</p>
      <p><strong>Term:</strong> Term ${termNumber}</p>
      <p><strong>Period:</strong> ${dateFrom} → ${dateTo}</p>
      <p><strong>Status:</strong> <span style="color:${statusDetails.color};font-weight:700">${status.toUpperCase()}</span></p>
    </div>
    <p style="text-align:center">
      <a href="${APP_URL}/exams" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Open Gradebook →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You are receiving this as a teacher at <strong>${schoolName}</strong>.</p>
  `, schoolName, schoolId);

  return _sendAsSchool(toEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 13b. Platform invoice — school admin/principal */
async function sendInvoiceEmail({
  name, email, schoolName, schoolEmail, schoolId = null,
  invoiceRef, academicYear, term, activeCount, ratePerStudent, totalAmount,
}) {
  const html = await _wrap(`
    <h2>🧾 Platform Invoice — ${schoolName}</h2>
    <p>Hi ${name || 'Administrator'},</p>
    <p>A new billing invoice has been generated for <strong>${schoolName}</strong>.</p>
    <div class="info">
      <p><strong>Invoice ref:</strong> ${invoiceRef}</p>
      <p><strong>Academic year:</strong> ${academicYear} — Term ${term}</p>
      <p><strong>Active students:</strong> ${activeCount}</p>
      <p><strong>Rate:</strong> KSh ${ratePerStudent} / student</p>
      <p><strong>Total due:</strong> <span style="font-weight:700;color:#4f46e5">KSh ${totalAmount.toLocaleString()}</span></p>
    </div>
    <p>Log in to your school portal, go to <strong>Settings → Subscription</strong>, and pay via M-Pesa STK Push. Your platform access continues uninterrupted while your invoice is pending.</p>
    <p style="text-align:center">
      <a href="${APP_URL}/platform" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Open Subscription Settings →</a>
    </p>
  `, schoolName, schoolId);
  return _sendAsSchool(email, `[Msingi] Invoice ${invoiceRef} — ${schoolName}`, html, { schoolName, schoolEmail, schoolId });
}

/* 14. Birthday wish — student (direct) */
async function sendBirthdayWishToStudent({
  firstName, toEmail, age, schoolName, schoolEmail, schoolId = null,
}) {
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'birthday_student', { firstName, age, schoolName });
  const html = await _wrap(`
    <h2>🎂 Happy Birthday, ${firstName}!</h2>
    ${bodyHtml}
    <p style="font-size:12px;color:#9ca3af;margin-top:24px">
      Log in to your student portal to see messages from your school community.
    </p>
  `, schoolName, schoolId);
  return _sendAsSchool(toEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 15. Birthday notification — parent */
async function sendBirthdayWishToParent({
  parentName, toEmail, studentFirstName, age,
  schoolName, schoolEmail, schoolId = null,
}) {
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'birthday_parent', {
    parentName: parentName || 'Parent/Guardian', studentFirstName, age, schoolName,
  });
  const html = await _wrap(`
    <h2>🎂 Happy Birthday to ${studentFirstName}!</h2>
    ${bodyHtml}
  `, schoolName, schoolId);
  return _sendAsSchool(toEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 16. Behaviour incident — parent/guardian */
async function sendBehaviourIncidentAlert({
  recipientName, recipientEmail, studentName, type, title, description, points,
  schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url  = appUrl || APP_URL;
  const icon = type === 'merit' ? '⭐' : type === 'demerit' ? '⚠️' : '📋';
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'behaviour_incident', {
    recipientName: recipientName || 'Parent/Guardian', studentName, schoolName,
  });
  const html = await _wrap(`
    <h2>${icon} Student Wellbeing & Behaviour Record</h2>
    ${bodyHtml}
    <div class="info">
      <p><strong>Type:</strong> ${type}</p>
      <p><strong>Title:</strong> ${title}</p>
      ${description ? `<p><strong>Details:</strong> ${description}</p>` : ''}
      ${typeof points === 'number' ? `<p><strong>Points:</strong> ${points > 0 ? '+' : ''}${points}</p>` : ''}
    </div>
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Open ${schoolName} →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You are receiving this because you are a parent/guardian at <strong>${schoolName}</strong>. Log in to manage your notification preferences.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

async function sendPayrollStatusEmail({
  recipientName, recipientEmail, payPeriod, status, netSalary, currency,
  schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url   = appUrl || APP_URL;
  const label = status === 'paid' ? 'Payment Processed' : 'Payroll Confirmed';
  const icon  = status === 'paid' ? '💰' : '✅';
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'payroll_status_changed', {
    recipientName: recipientName || 'Colleague', schoolName, payPeriod, status,
  });
  const html = await _wrap(`
    <h2>${icon} ${label}</h2>
    ${bodyHtml}
    <div class="info">
      <p><strong>Pay period:</strong> ${payPeriod}</p>
      <p><strong>Net pay:</strong> ${currency || 'KES'} ${Number(netSalary || 0).toLocaleString()}</p>
    </div>
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">View in ${schoolName} →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You are receiving this because you are a staff member at <strong>${schoolName}</strong>. Log in to manage your notification preferences.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 17. Daily digest — batches every queued event for one recipient into one email */
async function sendDigestSummary({
  recipientName, recipientEmail, items, schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url  = appUrl || APP_URL;
  const rows = items.map(it => `
    <div class="info" style="margin-bottom:8px">
      <p style="margin:0"><strong>${it.subject}</strong></p>
      <p style="margin:4px 0 0;color:#6b7280;font-size:13px">${it.body}</p>
    </div>
  `).join('');
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'daily_digest', {
    recipientName: recipientName || 'there', schoolName, itemCount: items.length,
  });
  const html = await _wrap(`
    <h2>📬 Your Daily Summary</h2>
    ${bodyHtml}
    ${rows}
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Open ${schoolName} →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You're receiving this as a daily digest instead of individual emails. Change this anytime in your notification preferences.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 18. Report card published — parent/guardian */
async function sendReportCardPublishedAlert({
  recipientName, recipientEmail, studentName, termName, academicYear,
  schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url = appUrl || APP_URL;
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'report_published', {
    recipientName: recipientName || 'Parent/Guardian', schoolName,
    termName: termName || 'This term',
    studentName: studentName + (academicYear ? ` (${academicYear})` : ''),
  });
  const html = await _wrap(`
    <h2>📄 Report Card Published</h2>
    ${bodyHtml}
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">View Report Card →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You are receiving this because you are a parent/guardian at <strong>${schoolName}</strong>. Log in to manage your notification preferences.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 18b. Weekly Student Snapshot ready — parent/guardian */
async function sendWeeklySnapshotReady({
  recipientName, recipientEmail, studentName, weekStart, weekEnd,
  schoolName, schoolEmail, schoolId = null, appUrl, schoolSlug = null, studentId = null,
}) {
  // Was `appUrl || APP_URL` — the bare msingi.io homepage, so parents who
  // tapped "View Snapshot" saw the marketing site and no snapshot. Now opens
  // the parent portal on this child with the snapshot card in view.
  const url = appUrl || _buildSchoolPageUrl(schoolSlug, '/parent-dashboard', {
    child: studentId, focus: 'snapshot', week: weekStart,
  });
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'weekly_snapshot_ready', {
    recipientName: recipientName || 'Parent/Guardian', studentName, schoolName, weekStart, weekEnd,
  });
  const html = await _wrap(`
    <h2>📅 Weekly Student Snapshot Ready</h2>
    ${bodyHtml}
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">View Snapshot →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You are receiving this because you are a parent/guardian at <strong>${schoolName}</strong>. Log in to manage your notification preferences.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 19. Exam results published — parent/guardian */
async function sendExamResultsAlert({
  recipientName, recipientEmail, studentName, examName,
  schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url = appUrl || APP_URL;
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'exam_results', {
    recipientName: recipientName || 'Parent/Guardian', studentName, schoolName, examName,
  });
  const html = await _wrap(`
    <h2>📝 Exam Results Published</h2>
    ${bodyHtml}
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">View Results →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You are receiving this because you are a parent/guardian at <strong>${schoolName}</strong>. Log in to manage your notification preferences.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 20. Fee invoice created — parent/guardian (distinct from platform billing's sendInvoiceEmail) */
async function sendFeeInvoiceCreatedAlert({
  recipientName, recipientEmail, studentName, invoiceNumber, total, currency, dueDate,
  schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url = appUrl || APP_URL;
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'invoice_created', {
    recipientName: recipientName || 'Parent/Guardian', studentName, schoolName, invoiceNumber,
    amountDue: `${currency} ${total}${dueDate ? ` (due ${dueDate})` : ''}`,
  });
  const html = await _wrap(`
    <h2>🧾 New Invoice</h2>
    ${bodyHtml}
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">View Invoice →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You are receiving this because you are a parent/guardian at <strong>${schoolName}</strong>. Log in to manage your notification preferences.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 21. Fee payment received — parent/guardian receipt */
async function sendFeePaymentReceivedAlert({
  recipientName, recipientEmail, studentName, receiptNumber, amount, currency, balance,
  schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url = appUrl || APP_URL;
  const balanceMessage = balance > 0 ? `Remaining balance: ${currency} ${balance}.` : 'This invoice is now fully paid.';
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'payment_received', {
    recipientName: recipientName || 'Parent/Guardian', studentName, schoolName, balanceMessage,
    receiptNumber: `${receiptNumber} (${currency} ${amount})`,
  });
  const html = await _wrap(`
    <h2>✅ Payment Received</h2>
    ${bodyHtml}
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">View Receipt →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You are receiving this because you are a parent/guardian at <strong>${schoolName}</strong>. Log in to manage your notification preferences.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 22. Absence alert — parent/guardian */
async function sendAbsenceAlert({
  recipientName, recipientEmail, studentName, date,
  schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url = appUrl || APP_URL;
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'absence_alert', {
    recipientName: recipientName || 'Parent/Guardian', studentName, schoolName, date,
  });
  const html = await _wrap(`
    <h2>🚸 Absence Alert</h2>
    ${bodyHtml}
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">View Attendance →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You are receiving this because you are a parent/guardian at <strong>${schoolName}</strong>. Log in to manage your notification preferences.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 23. Overdue invoice reminder — parent/guardian */
async function sendInvoiceOverdueAlert({
  recipientName, recipientEmail, studentName, invoiceNumber, balance, currency, dueDate,
  schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url = appUrl || APP_URL;
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'invoice_overdue', {
    recipientName: recipientName || 'Parent/Guardian', studentName, schoolName, invoiceNumber,
  });
  const html = await _wrap(`
    <h2>⏰ Overdue Invoice Reminder</h2>
    ${bodyHtml}
    <div class="info">
      <p><strong>Due date:</strong> ${dueDate}</p>
      <p><strong>Outstanding balance:</strong> ${currency} ${balance}</p>
    </div>
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Pay Now →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You are receiving this because you are a parent/guardian at <strong>${schoolName}</strong>. Log in to manage your notification preferences.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 23b. Fee due soon reminder — parent/guardian, before the due date */
async function sendInvoiceDueSoonAlert({
  recipientName, recipientEmail, studentName, invoiceNumber, balance, currency, dueDate, daysRemaining,
  schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url = appUrl || APP_URL;
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'invoice_due_soon', {
    recipientName: recipientName || 'Parent/Guardian', studentName, schoolName, invoiceNumber,
    daysRemaining: `${daysRemaining} day${daysRemaining === 1 ? '' : 's'}`,
  });
  const html = await _wrap(`
    <h2>📅 Fee Due Soon</h2>
    ${bodyHtml}
    <div class="info">
      <p><strong>Due date:</strong> ${dueDate}</p>
      <p><strong>Outstanding balance:</strong> ${currency} ${balance}</p>
    </div>
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Pay Now →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">You are receiving this because you are a parent/guardian at <strong>${schoolName}</strong>. Log in to manage your notification preferences.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 24. Daily attendance summary — admin/principal staff */
async function sendAttendanceSummaryAlert({
  recipientName, recipientEmail, date, total, present, absent, late,
  schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url = appUrl || APP_URL;
  const { subject, bodyHtml } = await resolveMessageTemplate(schoolId, 'attendance_summary', {
    recipientName: recipientName || 'there', schoolName, date,
  });
  const html = await _wrap(`
    <h2>📊 Daily Attendance Summary</h2>
    ${bodyHtml}
    <div class="info" style="margin:12px 0">
      <p style="margin:0">✅ Present: <strong>${present}</strong></p>
      <p style="margin:4px 0 0">🚸 Absent: <strong>${absent}</strong></p>
      <p style="margin:4px 0 0">⏰ Late: <strong>${late}</strong></p>
      <p style="margin:4px 0 0">Total records: <strong>${total}</strong></p>
    </div>
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">View Attendance →</a>
    </p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

/* 25. Real-time absentee alert — one email per marking action (not per
   student, to avoid spamming the recipient when a whole class is marked
   at once), to the assigned Absentee Alert Recipient (Attendance →
   Settings). Distinct from sendAttendanceSummaryAlert above (a single
   end-of-day rollup, cron-driven) and from sendAbsenceAlert (the parent/
   guardian's own copy) — this is the staff-facing "someone needs to
   follow up now" alert. */
/* 26. Smart reminder — the generic body for anything the Smart Reminders
   engine decides to send (utils/smart-reminders.js). The rule supplies the
   headline and its own lines; this only dresses them, so a new rule never
   needs a new email function. Wording stays out of the school's editable
   templates registry on purpose: these are operational nudges, not the
   school's own voice, and the rule's copy is already reviewed in code. */
async function sendSmartReminder({
  recipientName, recipientEmail, title, lines = [], schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url = appUrl || APP_URL;
  const safeLines = (Array.isArray(lines) ? lines : []).slice(0, 12).map(l => _escapeHtml(String(l)));
  const html = await _wrap(`
    <h2>${_escapeHtml(title || 'Reminder')}</h2>
    <p>Hi ${_escapeHtml(recipientName || 'there')},</p>
    <div class="info" style="margin:12px 0">
      ${safeLines.map(l => `<p style="margin:4px 0">${l}</p>`).join('')}
    </div>
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Open Msingi →</a>
    </p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, title || 'Reminder', html, { schoolName, schoolEmail, schoolId });
}

async function sendAbsenteeStaffAlert({
  recipientName, recipientEmail, studentNames, date,
  schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url = appUrl || APP_URL;
  const summaryPhrase = studentNames.length === 1 ? `${studentNames[0]} marked absent` : `${studentNames.length} students marked absent`;
  const { subject: emailSubject, bodyHtml } = await resolveMessageTemplate(schoolId, 'attendance_absentee_alert', {
    recipientName: recipientName || 'there', schoolName, date, subject: summaryPhrase,
  });
  const html = await _wrap(`
    <h2>🚸 Student${studentNames.length === 1 ? '' : 's'} Marked Absent</h2>
    ${bodyHtml}
    <ul>${studentNames.map(n => `<li>${n}</li>`).join('')}</ul>
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">View Absentees →</a>
    </p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, emailSubject, html, { schoolName, schoolEmail, schoolId });
}

/* 26. Marketing-site contact form — public enquiry, no school/user context.
   `to` is the platform-configured contact address (platform_settings.contactEmail,
   resolved by the caller — this util has no DB context of its own), falling
   back to SUPPORT_EMAIL. Sent with the visitor's own address as Reply-To, so
   a reply from that inbox goes straight back to them. */
async function sendContactEnquiry({ name, institution, role, email, phone, inquiry, message, to }) {
  const esc = _escapeHtml;
  const html = await _wrap(`
    <h2>📬 New Contact Enquiry</h2>
    <p>A visitor submitted the contact form on msingi.io.</p>
    <div class="info">
      <p><strong>Name:</strong> ${esc(name)}</p>
      <p><strong>School:</strong> ${esc(institution)}</p>
      ${role ? `<p><strong>Role:</strong> ${esc(role)}</p>` : ''}
      <p><strong>Email:</strong> ${esc(email)}</p>
      ${phone ? `<p><strong>Phone:</strong> ${esc(phone)}</p>` : ''}
      ${inquiry ? `<p><strong>Interested in:</strong> ${esc(inquiry)}</p>` : ''}
    </div>
    ${message ? `<p style="white-space:pre-line">${esc(message)}</p>` : ''}
    <p style="font-size:13px;color:#6b7280">Reply directly to this email to respond to ${esc(name)}.</p>
  `);
  // institution feeds the Subject line — strip CR/LF so it can never smuggle extra mail headers.
  const safeSubjectInstitution = String(institution).replace(/[\r\n]+/g, ' ');
  return _send(to || SUPPORT_EMAIL, `Msingi Enquiry — ${safeSubjectInstitution}`, html, { replyTo: email });
}

/* 27. Contact-form auto-reply — confirms receipt directly to the visitor's
   own address, the one piece of this flow that actually needs a verified-
   format email to be worth sending at all (the route validates it first). */
async function sendContactConfirmation({ name, email, institution, contactPhone }) {
  const esc   = _escapeHtml;
  const phone = (contactPhone || '').replace(/\D/g, '');
  const html  = await _wrap(`
    <h2>We've received your enquiry 👋</h2>
    <p>Hi ${esc(name)},</p>
    <p>Thanks for reaching out about <strong>${esc(institution)}</strong>. Our team has received your message and will respond within one business day.</p>
    ${phone ? `<p>Need a faster response? Message us on WhatsApp: <a href="https://wa.me/${phone}">${esc(contactPhone)}</a>.</p>` : ''}
    <p style="font-size:13px;color:#6b7280">This confirms your enquiry was received — no action needed from you right now.</p>
  `);
  return _send(email, `We've received your enquiry — Msingi`, html);
}

/* 25b. Student Council — one case update to the reporter (or a member).
   Deliberately small: the case body is NEVER echoed back into email. It
   carries the ref, the new status and the council's note, so a parent who
   shares the inbox sees the progress without reopening a private grievance. */
async function sendCouncilUpdate({
  recipientName, recipientEmail, caseRef: ref, caseTitle, statusLabel, note,
  schoolName, schoolEmail, schoolId = null, appUrl,
}) {
  const url = appUrl || APP_URL;
  const html = await _wrap(`
    <h2>Student Council update</h2>
    <p>Hi ${_escapeHtml(recipientName || 'there')},</p>
    <p>There is an update on case <strong>${_escapeHtml(ref)}</strong>${caseTitle ? ` — ${_escapeHtml(caseTitle)}` : ''}.</p>
    <div class="info">
      <p><strong>Status:</strong> ${_escapeHtml(statusLabel || 'Updated')}</p>
      ${note ? `<p><strong>Message:</strong> ${_escapeHtml(note)}</p>` : ''}
    </div>
    <p style="text-align:center">
      <a href="${url}" class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0">Open the Council →</a>
    </p>
    <p style="font-size:12px;color:#9ca3af">This update was sent by your school's student council. Reply inside the app to keep the conversation in one place.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(recipientEmail, `[${ref}] Student Council update`, html, { schoolName, schoolEmail, schoolId });
}

/* ══════════════════════════════════════════════════════════════
   DEMO TENANT EMAILS — request OTP, credentials, lifecycle
   ══════════════════════════════════════════════════════════════ */

const _fmtDate = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

async function sendDemoOtp({ to, name, code, schoolName }) {
  const html = await _wrap(`
    <h2>Verify your demo request</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p>Use the code below to confirm your email for the <strong>${_escapeHtml(schoolName || 'your school')}</strong> demo.</p>
    <div class="info" style="text-align:center">
      <p style="font-size:34px;letter-spacing:10px;font-weight:700;color:#1e1b4b;margin:6px 0">${code}</p>
      <p style="font-size:13px;color:#6b7280">Valid for 10 minutes · one use only</p>
    </div>
    <p>If you didn't request this, you can safely ignore the email — no account is created without the code.</p>
  `);
  return _send(to, `Your Msingi demo code: ${code}`, html);
}

async function sendDemoCredentials({ to, name, schoolName, slug, password, expiresAt, trialDays }) {
  const url = `${String(APP_URL).replace(/\/$/, '')}/login?school=${encodeURIComponent(slug)}`;
  const html = await _wrap(`
    <h2>Your demo is ready 🎉</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p><strong>${_escapeHtml(schoolName)}</strong> is set up and ready to explore for the next <strong>${trialDays} days</strong>.</p>
    <div class="info">
      <p><strong>Login page:</strong> <a href="${url}" style="color:#4f46e5">${url}</a></p>
      <p><strong>Works until:</strong> ${_fmtDate(expiresAt)}</p>
    </div>
    <h2 style="margin-top:24px">Role logins</h2>
    <div class="info">
      <p><strong>Administrator:</strong> admin — full access</p>
      <p><strong>Deputy Principal:</strong> principal</p>
      <p><strong>Teacher:</strong> teacher</p>
      <p><strong>Finance Officer:</strong> finance</p>
      <p><strong>Parent:</strong> parent</p>
      <p><strong>Student:</strong> student</p>
      <p style="margin-top:10px"><strong>Password (all roles):</strong> <code style="background:#eef2ff;padding:2px 6px;border-radius:4px">${password}</code></p>
    </div>
    <p style="margin-top:8px"><a class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0" href="${url}">Open the demo →</a></p>
    <p style="font-size:13px;color:#6b7280">This demo uses fictional school data and a sandbox payment environment. It expires automatically — reply to this email if you need more time or want a walkthrough.</p>
  `);
  return _send(to, `Your ${schoolName} demo is ready — login details inside`, html);
}

async function sendDemoLifecycle({ to, name, schoolName, kind, daysLeft, loginUrl }) {
  const copy = {
    nudge:   { subject: `Getting started with your ${schoolName} demo`, heading: 'Make the demo yours',
               body: 'A quick win: open Students → add a learner, then mark the register for today. Everything you change is isolated to your demo tenant.' },
    warning: { subject: `${schoolName} demo: ${daysLeft} day(s) left`, heading: 'Your demo is ending soon',
               body: `You have <strong>${daysLeft} day(s)</strong> left. Reply to this email if you would like a walkthrough, pricing, or more time.` },
    final:   { subject: `${schoolName} demo expires tomorrow`, heading: 'Last day of your demo',
               body: 'Your demo expires in less than 24 hours. After that the workspace freezes for 30 days, then it is deleted.' },
  }[kind] || { subject: `Update on your ${schoolName} demo`, heading: 'Demo update', body: '' };

  const html = await _wrap(`
    <h2>${copy.heading}</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p>${copy.body}</p>
    ${loginUrl ? `<p><a class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0" href="${loginUrl}">Open ${_escapeHtml(schoolName)} →</a></p>` : ''}
  `);
  return _send(to, copy.subject, html);
}

async function sendDemoExtended({ to, name, schoolName, expiresAt }) {
  const html = await _wrap(`
    <h2>Your demo was extended</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p><strong>${_escapeHtml(schoolName)}</strong> now stays open until <strong>${_fmtDate(expiresAt)}</strong>.</p>
    <p>When you are ready, we can convert this workspace to a paid school without re-entering anything.</p>
  `);
  return _send(to, `${schoolName} demo extended`, html);
}

async function sendDemoExpired({ to, name, schoolName }) {
  const html = await _wrap(`
    <h2>Your demo has ended</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p>The <strong>${_escapeHtml(schoolName)}</strong> demo has expired and its workspace is now read-locked. Your data stays available for 30 days.</p>
    <p>Reply to this email to reopen it, extend it, or move to a paid school — nothing you entered is lost.</p>
  `);
  return _send(to, `${schoolName} demo has ended`, html);
}

async function sendDemoRejected({ to, name, schoolName, reason }) {
  const html = await _wrap(`
    <h2>About your demo request</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p>We could not approve the demo for <strong>${_escapeHtml(schoolName)}</strong> right now.</p>
    ${reason ? `<div class="info"><p><strong>Reason:</strong> ${_escapeHtml(reason)}</p></div>` : ''}
    <p>Reply to this email and our team will help you find another way to see the platform.</p>
  `);
  return _send(to, `Update on your Msingi demo request`, html);
}

async function sendPlanExpiryReminder({ adminName, adminEmail, schoolName, schoolEmail = null, schoolId = null, plan, daysLeft, expiresAt }) {
  const isExpired = !daysLeft || daysLeft <= 0;
  const subject = isExpired
    ? `${schoolName}: your Msingi subscription has expired`
    : `${schoolName}: your Msingi plan expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;
  const html = await _wrap(`
    <h2>${isExpired ? 'Your subscription has expired' : 'Your subscription is ending soon'}</h2>
    <p>Hi ${_escapeHtml(adminName || 'there')},</p>
    ${isExpired
      ? `<p><strong>${_escapeHtml(schoolName)}</strong>'s <strong>${_escapeHtml(plan)}</strong> plan ended on <strong>${_escapeHtml(expiresAt)}</strong>.</p>
         <p>Your school data and all staff (admin / teacher) features remain available. Student and parent portal access pauses after the grace period until the subscription is renewed.</p>`
      : `<p><strong>${_escapeHtml(schoolName)}</strong>'s <strong>${_escapeHtml(plan)}</strong> plan is active until <strong>${_escapeHtml(expiresAt)}</strong> — ${daysLeft} day${daysLeft === 1 ? '' : 's'} left.</p>
         <p>Renew from Settings → Subscription (M-Pesa) to keep every portal open without interruption.</p>`}
    <p>Reply to this email if you need an invoice, a different tier, or more time.</p>
  `, schoolName, schoolId);
  return _sendAsSchool(adminEmail, subject, html, { schoolName, schoolEmail, schoolId });
}

async function sendSupportReply({ to, name, ref, subject, body, schoolName }) {
  const url = `${String(APP_URL).replace(/\/$/, '')}/support`;
  const html = await _wrap(`
    <h2>Your support ticket has a reply</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p><strong>${_escapeHtml(ref)} · ${_escapeHtml(subject)}</strong></p>
    <div class="info"><p style="white-space:pre-wrap">${_escapeHtml(body)}</p></div>
    <p><a class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0" href="${url}/support">Open the ticket →</a></p>
    <p style="font-size:13px;color:#6b7280">Reply from the same page to keep the conversation in one place.</p>
  `);
  return _send(to, `[${ref}] Reply to your support ticket`, html);
}

/**
 * New-ticket notice, fanned out to every platform team member who can read
 * tickets (capability `tickets.view` or `*`). Sent by the two ticket-create
 * routes — the platform operator route (ad-hoc / on-behalf) and the school
 * user route (a signed-in school user opening their own ticket).
 *
 * `to` is a single address per call; the caller fans out one call per
 * recipient so one bad address never sinks the rest.
 */
async function sendTicketNotice({ to, ref, subject, priority, source, schoolName, slaDueAt, requesterName }) {
  const url = `${String(APP_URL).replace(/\/$/, '')}/platform`;
  const prio = priority === 'urgent' ? 'urgent' : (priority === 'high' ? 'high' : 'normal');
  const sla = slaDueAt ? new Date(slaDueAt).toLocaleString() : '24h';
  const sourceLabel = source === 'user'
    ? `opened by a school user${requesterName ? ` (${_escapeHtml(requesterName)})` : ''}`
    : 'opened by a platform operator';
  const html = await _wrap(`
    <h2>New support ticket</h2>
    <p><strong>${_escapeHtml(ref)}</strong> · ${_escapeHtml(subject)}</p>
    <table style="width:100%;border-collapse:collapse;margin:12px 0">
      <tr>
        <td style="padding:6px 0;color:#6b7280;font-size:13px">Priority</td>
        <td style="padding:6px 0;text-align:right"><strong>${prio}</strong></td>
      </tr>
      <tr>
        <td style="padding:6px 0;color:#6b7280;font-size:13px">Source</td>
        <td style="padding:6px 0;text-align:right;font-size:13px">${sourceLabel}</td>
      </tr>
      ${schoolName ? `<tr>
        <td style="padding:6px 0;color:#6b7280;font-size:13px">School</td>
        <td style="padding:6px 0;text-align:right;font-size:13px">${_escapeHtml(schoolName)}</td>
      </tr>` : ''}
      <tr>
        <td style="padding:6px 0;color:#6b7280;font-size:13px">SLA due</td>
        <td style="padding:6px 0;text-align:right;font-size:13px">${sla}</td>
      </tr>
    </table>
    <p><a class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0" href="${url}/tickets">Open the ticket →</a></p>
    <p style="font-size:13px;color:#6b7280">Claim it, or leave it in the unassigned queue for a colleague.</p>
  `);
  return _send(to, `New support ticket ${ref} — ${subject}`, html);
}

/* ──────────────────────────────────────────────────────────────
   REFERRAL PROGRAM — partner welcome, conversion, payout
   ────────────────────────────────────────────────────────────── */

async function sendReferralPartnerWelcome({ name, email: toEmail, code, onboardUrl, demoUrl, hubUrl, bountyAmount, currency, payoutMethodLabel, payout }) {
  const money = `${currency || 'KES'} ${Number(bountyAmount || 0).toLocaleString()}`;
  const html = await _wrap(`
    <h2>You're a Msingi referral partner</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p>Share your code with a school. When they sign up and become a paying customer, you earn <strong>${money}</strong>.</p>
    <div class="info" style="text-align:center">
      <p style="font-size:13px;color:#6b7280;margin:0 0 4px">Your referral code</p>
      <p style="font-size:28px;letter-spacing:3px;font-weight:700;color:#1e1b4b;margin:0">${_escapeHtml(code)}</p>
    </div>
    <p><strong>Two ways to share it:</strong></p>
    <p>• New school onboarding: <a href="${_escapeHtml(onboardUrl)}" style="color:#4f46e5">${_escapeHtml(onboardUrl)}</a></p>
    <p>• Book a demo: <a href="${_escapeHtml(demoUrl)}" style="color:#4f46e5">${_escapeHtml(demoUrl)}</a></p>
    <div class="info">
      <p><strong>Payout method on file</strong></p>
      <p>${_escapeHtml(payoutMethodLabel || 'M-Pesa')}</p>
      ${payout?.method === 'bank' && payout?.bankAccountName ? `<p><strong>Account name:</strong> ${_escapeHtml(payout.bankAccountName)}</p>` : ''}
      <p style="font-size:12px;color:#6b7280">You can change this from your dashboard before requesting a payout.</p>
    </div>
    <div class="info">
      <p><strong>How it works</strong></p>
      <p>1. The school enters your code when it signs up.</p>
      <p>2. We record the referral against that school.</p>
      <p>3. After their first subscription payment, the reward appears in your dashboard.</p>
      <p>4. Request a payout; our team reviews it, settles it manually and emails you the reference.</p>
    </div>
    ${hubUrl ? `<p style="text-align:center"><a class="btn" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;padding:13px 28px;border-radius:8px;font-weight:600;font-size:15px;margin:8px 0" href="${_escapeHtml(hubUrl)}">Open your referral dashboard →</a></p>
    <p style="font-size:12px;color:#9ca3af">Keep this link private. Anyone with it can view your referral activity and payout settings.</p>` : ''}
  `);
  return _send(toEmail, `Your Msingi referral code: ${code}`, html);
}

async function sendReferralConversion({ name, email: toEmail, schoolName, bountyAmount, currency, hubUrl }) {
  const money = `${currency || 'KES'} ${Number(bountyAmount || 0).toLocaleString()}`;
  const html = await _wrap(`
    <h2>Your referral converted 🎉</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p><strong>${_escapeHtml(schoolName || 'A school you referred')}</strong> has made its first subscription payment.</p>
    <div class="info">
      <p><strong>Reward:</strong> ${money}</p>
      <p><strong>Status:</strong> Pending payout</p>
    </div>
    <p>Our team will settle this by M-Pesa and send you the reference. No action is needed from you.</p>
    ${hubUrl ? `<p><a href="${_escapeHtml(hubUrl)}" style="color:#4f46e5">View your referral dashboard →</a></p>` : ''}
  `);
  return _send(toEmail, `Referral converted — ${schoolName || 'a school'} joined Msingi`, html);
}

async function sendReferralPayout({ name, email: toEmail, amount, currency, method, reference, schoolNames = [] }) {
  const money = `${currency || 'KES'} ${Number(amount || 0).toLocaleString()}`;
  const html = await _wrap(`
    <h2>Your referral reward has been paid</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p>We have settled <strong>${money}</strong> for the referral${schoolNames.length > 1 ? 's' : ''} below.</p>
    <div class="info">
      <p><strong>Amount:</strong> ${money}</p>
      <p><strong>Method:</strong> ${_escapeHtml(method || 'M-Pesa')}</p>
      ${reference ? `<p><strong>Reference:</strong> ${_escapeHtml(reference)}</p>` : ''}
      ${schoolNames.length ? `<p><strong>Referred school${schoolNames.length > 1 ? 's' : ''}:</strong> ${schoolNames.map(_escapeHtml).join(', ')}</p>` : ''}
    </div>
    <p>Thank you for helping more schools run on Msingi. Keep sharing your code.</p>
  `);
  return _send(toEmail, `Referral reward paid — ${money}`, html);
}

async function sendReferralPayoutRequested({ name, email: toEmail, amount, currency, methodLabel }) {
  const money = `${currency || 'KES'} ${Number(amount || 0).toLocaleString()}`;
  const html = await _wrap(`
    <h2>Payout request received</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p>Your request for <strong>${money}</strong> has been received.</p>
    <div class="info">
      <p><strong>Amount:</strong> ${money}</p>
      <p><strong>Payout to:</strong> ${_escapeHtml(methodLabel || 'your saved payout details')}</p>
      <p><strong>Status:</strong> Under review</p>
    </div>
    <p>Payouts are reviewed and settled manually. We will email you the M-Pesa or bank reference once it is paid.</p>
    <p>If your payout details are wrong, contact support before the payout is settled.</p>
  `);
  return _send(toEmail, `Payout request received — ${money}`, html);
}

async function sendReferralPayoutRequestAlert({ partnerName, partnerEmail, amount, currency, methodLabel, payout, requestId }) {
  const money = `${currency || 'KES'} ${Number(amount || 0).toLocaleString()}`;
  const to = PLATFORM_EMAIL || SUPPORT_EMAIL;
  const detailLine = payout?.method === 'bank'
    ? `<p><strong>Bank:</strong> ${_escapeHtml(payout.bankName || '')}</p>
       <p><strong>Account name:</strong> ${_escapeHtml(payout.bankAccountName || '')}</p>
       <p><strong>Account number:</strong> ${_escapeHtml(payout.bankAccountNumber || '')}</p>
       ${payout.bankBranch ? `<p><strong>Branch:</strong> ${_escapeHtml(payout.bankBranch)}</p>` : ''}`
    : `<p><strong>M-Pesa:</strong> ${_escapeHtml(payout?.phone || '')}</p>`;

  const html = await _wrap(`
    <h2>Referral payout request</h2>
    <p>A partner has requested a manual payout.</p>
    <div class="info">
      <p><strong>Amount:</strong> ${money}</p>
      <p><strong>Partner:</strong> ${_escapeHtml(partnerName || '')}</p>
      <p><strong>Email:</strong> ${_escapeHtml(partnerEmail || '')}</p>
      <p><strong>Method:</strong> ${_escapeHtml(methodLabel || '')}</p>
      ${detailLine}
      <p><strong>Request ID:</strong> ${_escapeHtml(requestId || '')}</p>
    </div>
    <p>Open Platform → Referrals, review the request, then mark it paid with the M-Pesa or bank reference.</p>
  `);
  return _send(to, `Referral payout request — ${money}`, html);
}

async function sendReferralPayoutDetailsUpdated({ name, email: toEmail, methodLabel }) {
  const html = await _wrap(`
    <h2>Your payout details changed</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p>Your payout destination was updated to:</p>
    <div class="info">
      <p><strong>${_escapeHtml(methodLabel || 'Saved payout details')}</strong></p>
    </div>
    <p>If you did not make this change, reply to this email immediately and do not request a payout.</p>
  `);
  return _send(toEmail, 'Your Msingi payout details changed', html);
}

async function sendReferralPayoutDetailsAlert({ partnerName, partnerEmail, previousLabel, methodLabel }) {
  const to = PLATFORM_EMAIL || SUPPORT_EMAIL;
  const html = await _wrap(`
    <h2>Referral payout details changed</h2>
    <p>A partner changed where their rewards should be paid. Payouts are manual, so please confirm the new destination with the partner before settling anything.</p>
    <div class="info">
      <p><strong>Partner:</strong> ${_escapeHtml(partnerName || '')}</p>
      <p><strong>Email:</strong> ${_escapeHtml(partnerEmail || '')}</p>
      <p><strong>Was:</strong> ${_escapeHtml(previousLabel || 'nothing on file')}</p>
      <p><strong>Now:</strong> ${_escapeHtml(methodLabel || '')}</p>
    </div>
    <p>If this was not the partner themselves, treat the dashboard link as compromised and block the partner.</p>
  `);
  return _send(to, `Referral payout details changed — ${partnerName || 'partner'}`, html);
}

async function sendReferralPayoutRejected({ name, email: toEmail, amount, currency, reason }) {
  const money = `${currency || 'KES'} ${Number(amount || 0).toLocaleString()}`;
  const html = await _wrap(`
    <h2>Payout request needs attention</h2>
    <p>Hi ${_escapeHtml(name || 'there')},</p>
    <p>Your payout request for <strong>${money}</strong> was not settled.</p>
    ${reason ? `<div class="info"><p><strong>Reason:</strong> ${_escapeHtml(reason)}</p></div>` : ''}
    <p>Update your payout details in the dashboard or reply to this email, then request the payout again.</p>
  `);
  return _send(toEmail, 'Your referral payout request was not settled', html);
}

module.exports = {
  sendServerErrorAlert,
  sendLoginEmailChanged,
  invalidateSmtpCache,
  invalidateLogoCache,
  _resolveTransporter, // test-only access — see students-bulk-welcome-email-fix.test.js's sibling email-resolve-transporter.test.js
  _wrap, // test-only access — see email-branding.test.js
  _logEmailFailure, // test-only access — see email-school-routing.test.js
  _buildSchoolPageUrl, // test-only access — see notification-deep-link.test.js
  sendContactEnquiry,
  sendContactConfirmation,
  outreachReady,
  sendOutreach,
  sendDemoOtp,
  sendDemoCredentials,
  sendDemoLifecycle,
  sendDemoExtended,
  sendDemoExpired,
  sendDemoRejected,
  sendPlanExpiryReminder,
  sendSupportReply,
  sendTicketNotice,
  sendRegistrationPending,
  sendAdminNewSchoolAlert,
  sendApprovalWelcome,
  sendRejectionEmail,
  sendAdminApprovalAlert,
  sendSecurityAlert,
  sendLoginOTP,
  sendTrialReminder,
  sendWelcomeCredentials,
  sendPasswordExpirySoon,
  sendPasswordChanged,
  sendPasswordReset, // v5.293.2: was defined but never exported, so "Forgot password" crashed before sending (since c7a38b8, 2026-10-29)
  sendRoleChanged,
  sendImpersonationNotice,
  sendSystemUpdateNotice,
  sendMessageNotification,
  sendInvoiceEmail,
  sendAssessmentReminder,
  sendBirthdayWishToStudent,
  sendBirthdayWishToParent,
  sendBehaviourIncidentAlert,
  sendDigestSummary,
  sendReportCardPublishedAlert,
  sendWeeklySnapshotReady,
  sendExamResultsAlert,
  sendFeeInvoiceCreatedAlert,
  sendFeePaymentReceivedAlert,
  sendInvoiceDueSoonAlert,
  sendAbsenceAlert,
  sendInvoiceOverdueAlert,
  sendAttendanceSummaryAlert,
  sendSmartReminder,
  sendAbsenteeStaffAlert,
  sendPayrollStatusEmail,
  sendCouncilUpdate,
  sendPlatformOperatorInvite,
  sendReferralPartnerWelcome,
  sendReferralConversion,
  sendReferralPayout,
  sendReferralPayoutRequested,
  sendReferralPayoutRequestAlert,
  sendReferralPayoutDetailsUpdated,
  sendReferralPayoutDetailsAlert,
  sendReferralPayoutRejected,
};
