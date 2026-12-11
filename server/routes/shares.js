/* ============================================================
   Msingi — /api/shares  (report sharing, Phase 1)

   Authenticated:
     POST   /api/shares          — mint an expiring, revocable link
     POST   /api/shares/:id/card — attach the captured PNG (max 400 KB)
     GET    /api/shares?mine=1   — my links, views, expiry
     DELETE /api/shares/:id      — instant revoke

   Public (mounted at /s by server/index.js — BEFORE the SPA
   fallback, so a browser hitting a shared link is served this
   router's HTML, never index.html):
     GET /s/:token         — standalone HTML page, noindex, no-store
     GET /s/:token/card.png — the card image, private cache headers

   Privacy invariants enforced HERE and in shareService:
     - the public page renders ONLY the server-composed share
       payload (shareService.resolvePublicShare) — no entity ids,
       no fees/demerits/medical/rankings, ever;
     - unknown, malformed, expired and revoked tokens all return
       the same uniform 404 — validity is not an oracle;
     - no Open Graph/Twitter tags at all: a shared link must not
       leak a child's identity into a chat-app link preview;
     - token lookups are rate-limited per IP AND per token.
   ============================================================ */
'use strict';

const express   = require('express');
const rateLimit = require('express-rate-limit');
const { z }     = require('zod');

const { authMiddleware } = require('../middleware/auth');
const { ok, created, fail, E } = require('../utils/response');
const share = require('../services/shareService');
const { appUrl } = require('../utils/app-url');

const router = express.Router();

/* The bmax size of a base64 payload carrying a 400 KB image
   (4/3 expansion, plus slack for a data-URL prefix). */
const CARD_BODY_MAX = Math.ceil(400 * 1024 * 4 / 3) + 1024;

/* ---------------- Validation ---------------- */
const CreateShareSchema = z.object({
  entityType: z.enum(['report', 'achievement', 'wrapped_student', 'wrapped_parent']),
  entityId:   z.string().min(1).max(100),
  audience:   z.enum(['external_link', 'family']).optional(),
  /* D2: no full-report-link option exists in this slice — the PDF is a
     direct file share through the authenticated endpoint only. */
  expiresIn:  z.enum(['24h', '7d', '30d']).optional(),
  /* include is an OBJECT of booleans (mobile + web contract):
     { name?: boolean, photo?: boolean }. Sent only when present;
     absent means the defaults — name ON (minimised to first name +
     surname initial, D1), photo OFF unless the student's live
     sharing consent also allows it. photo:true with consent off
     is simply not honoured, never an error. */
  include:    z.object({
    name:  z.boolean().optional(),
    photo: z.boolean().optional(),
  }).optional(),
  /* meta — free-form echo bag for caller context. The one key the
     server acts on is cardKey (which Wrapped card inside a deck this
     link points at); everything else is stored and echoed back so a
     client can correlate a link with the screen that minted it
     without the server inventing per-client fields. */
  meta:       z.object({
    cardKey: z.string().max(100).optional(),
  }).passthrough().optional(),
  cardKey:    z.string().max(100).optional(),
});

const AttachCardSchema = z.object({
  pngBase64: z.string().min(1).max(CARD_BODY_MAX),
  width:     z.number().int().min(0).max(10000).optional(),
  height:    z.number().int().min(0).max(10000).optional(),
});

/* ---------------- Rate limits (QA matrix) ----------------
   Shares CREATE per authenticated user (IP fallback); token LOOKUP
   per IP and per token — two independent limiters on the public
   routes so one person hammering one link and one person probing
   many links are both bounded. Skipped outside production, same
   convention as apiLimiter/authLimiter in server/index.js. */
const shareCreateLimiter = rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             40,
  standardHeaders: true,
  legacyHeaders:   false,
  keyGenerator:    (req) => req.jwtUser && req.jwtUser.userId ? 'user:' + req.jwtUser.userId : 'ip:' + req.ip,
  message:         { success: false, error: { code: 'RATE_LIMIT', message: 'Too many shares created — please wait a few minutes.' } },
  skip:            () => process.env.NODE_ENV !== 'production',
});

const shareUploadLimiter = rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             30,
  standardHeaders: true,
  legacyHeaders:   false,
  keyGenerator:    (req) => req.jwtUser && req.jwtUser.userId ? 'user:' + req.jwtUser.userId : 'ip:' + req.ip,
  message:         { success: false, error: { code: 'RATE_LIMIT', message: 'Too many card uploads — please wait a few minutes.' } },
  skip:            () => process.env.NODE_ENV !== 'production',
});

const tokenLookupIpLimiter = rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             300,
  standardHeaders: true,
  legacyHeaders:   false,
  keyGenerator:    (req) => 'ip:' + req.ip,
  message:         { success: false, error: { code: 'RATE_LIMIT', message: 'Too many requests from this network — please try again shortly.' } },
  skip:            () => process.env.NODE_ENV !== 'production',
});

const tokenLookupTokenLimiter = rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             120,
  standardHeaders: true,
  legacyHeaders:   false,
  keyGenerator:    (req) => 'ip:' + req.ip + ':tok:' + String(req.params.token || ''),
  message:         { success: false, error: { code: 'RATE_LIMIT', message: 'This link has been opened too many times — please try again shortly.' } },
  skip:            () => process.env.NODE_ENV !== 'production',
});

/* ============================================================
   Authenticated routes
   ============================================================ */

router.post('/', authMiddleware, shareCreateLimiter, async (req, res) => { /* rbac: ownership + consent enforced in shareService (linked-child / self / admin) */
  try {
    const parsed = CreateShareSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return E.validation(res, parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })));
    }
    const d = parsed.data;
    const result = await share.createShare({
      user: req.jwtUser,
      entityType: d.entityType,
      entityId: d.entityId,
      audience: d.audience,
      expiresIn: d.expiresIn,
      include: d.include,
      cardKey: d.cardKey,
      meta: d.meta,
    });
    return created(res, result);
  } catch (err) {
    if (err instanceof share.ShareError) return fail(res, 'SHARE_ERROR', err.message, err.status);
    console.error('[shares POST]', err);
    return E.serverError(res);
  }
});

router.post('/:id/card', authMiddleware, shareUploadLimiter, async (req, res) => { /* rbac: ownership + consent enforced in shareService (linked-child / self / admin) */
  try {
    const parsed = AttachCardSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return E.validation(res, parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })));
    }
    const d = parsed.data;
    const result = await share.attachCard({
      user: req.jwtUser,
      shareId: req.params.id,
      pngBase64: d.pngBase64,
      width: d.width,
      height: d.height,
    });
    return created(res, result);
  } catch (err) {
    if (err instanceof share.ShareError) return fail(res, 'SHARE_ERROR', err.message, err.status);
    console.error('[shares POST /:id/card]', err);
    return E.serverError(res);
  }
});

router.get('/', authMiddleware, async (req, res) => { /* rbac: ownership + consent enforced in shareService (linked-child / self / admin) */
  try {
    const mine = req.query.mine === '1' || req.query.mine === 'true';
    if (!mine) return E.badRequest(res, 'Use ?mine=1 to list your own shares.');
    const rows = await share.listMine({ user: req.jwtUser });
    return ok(res, rows);
  } catch (err) {
    if (err instanceof share.ShareError) return fail(res, 'SHARE_ERROR', err.message, err.status);
    console.error('[shares GET]', err);
    return E.serverError(res);
  }
});

router.delete('/:id', authMiddleware, async (req, res) => { /* rbac: ownership + consent enforced in shareService (linked-child / self / admin) */
  try {
    const result = await share.revokeShare({ user: req.jwtUser, shareId: req.params.id, reason: req.body && req.body.reason });
    return ok(res, result);
  } catch (err) {
    if (err instanceof share.ShareError) return fail(res, 'SHARE_ERROR', err.message, err.status);
    console.error('[shares DELETE]', err);
    return E.serverError(res);
  }
});

/* ============================================================
   Public router — mounted at /s. NO auth by design (ADR-0001 §4
   exception): the token is the credential.
   ============================================================ */
const publicRouter = express.Router();

/* Escaping — every value that reaches the page passes through here.
   Payload fields are server-composed from school data, but a school's
   own text (a remark, a subject name) must not become an XSS vector
   on a public page. */
function esc(value) {
  const s = String(value == null ? '' : value);
  return s
    .split(String.fromCharCode(38)).join(String.fromCharCode(38) + 'amp;')
    .split(String.fromCharCode(60)).join(String.fromCharCode(60) + 'lt;')
    .split(String.fromCharCode(62)).join(String.fromCharCode(62) + 'gt;')
    .split(String.fromCharCode(34)).join(String.fromCharCode(34) + 'quot;')
    .split(String.fromCharCode(39)).join(String.fromCharCode(38) + '#39;');
}

const HEADLINE_LABELS = {
  averageScore:  'Average',
  subjectsCount: 'Subjects',
  points:        'Merit points',
  value:         'Result',
};

function _headlineHtml(stats) {
  const rows = [];
  for (const key of Object.keys(HEADLINE_LABELS)) {
    const v = stats && stats[key];
    if (v == null || v === '') continue;
    rows.push(
      '<div class="stat"><span class="stat-v">' + esc(v) + '</span>' +
      '<span class="stat-l">' + esc(HEADLINE_LABELS[key]) + '</span></div>'
    );
  }
  return rows.join('');
}

/* The standalone page. Deliberately framework-free: it must render
   perfectly on a cold connection, in any browser, with no JS.
   No Open Graph / Twitter tags (QA matrix) — a shared link must not
   leak a child's identity into a chat-app link preview. */
function _safeColor(value, fallback = '#4f46e5') {
  return /^#[0-9a-fA-F]{3,8}$/.test(String(value || '')) ? String(value) : fallback;
}

function _safeLogo(value) {
  const raw = String(value || '').trim();
  if (/^https:\/\//i.test(raw)) return raw;
  if (/^\/[^/]/.test(raw)) return raw;   // single-slash relative only, never protocol-relative
  return null;
}

const PUBLIC_CSP = "default-src 'none'; img-src 'self' https: data:; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

function _renderPublicPage(resolved) {
  const school = resolved.school || {};
  const accent = _safeColor(school.primaryColor);
  const logo = _safeLogo(school.schoolLogoUrl);
  const name = [resolved.childFirstName, resolved.childSurnameInitial].filter(Boolean).join(' ');
  const cardImg = resolved.card
    ? '<img class="card-img" src="card.png" alt="Shared recap card for ' + esc(name || 'this student') + '" width="360" height="640" loading="eager" decoding="async">'
    : '';
  const stats = _headlineHtml(resolved.headlineStats);
  const expiryNote = resolved.expiresAt
    ? '<p class="expiry">This link expires on ' + esc(new Date(resolved.expiresAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })) + '.</p>'
    : '';
  const subtitle = resolved.subtitle ? '<p class="sub">' + esc(resolved.subtitle) + '</p>' : '';
  const classTerm = [resolved.className, resolved.termLabel].filter(Boolean).join(' · ');

  return '<!doctype html>'
    + '<html lang="en">'
    + '<head>'
    + '<meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>' + esc(school.schoolShortName) + ' — shared via Msingi</title>'
    + '<meta name="robots" content="noindex, nofollow, noarchive, noimageindex">'
    + '<meta name="description" content="A shared school update, delivered privately through Msingi.">'
    + '<style>'
    + ':root { color-scheme: light; }'
    + '* { box-sizing: border-box; }'
    + 'body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px 16px; background: #f4f5fb; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; color: #1e2235; }'
    + '.sheet { width: 100%; max-width: 460px; background: #fff; border-radius: 20px; overflow: hidden; box-shadow: 0 18px 50px rgba(30, 34, 53, .14); }'
    + '.band { padding: 18px 24px; background: ' + esc(accent) + '; color: #fff; display: flex; align-items: center; gap: 12px; }'
    + '.crest { width: 42px; height: 42px; border-radius: 12px; background: rgba(255,255,255,.18); display: flex; align-items: center; justify-content: center; overflow: hidden; }'
    + '.crest img { width: 34px; height: 34px; object-fit: contain; background: #fff; border-radius: 8px; padding: 3px; }'
    + '.school { font-size: 15px; font-weight: 650; line-height: 1.25; }'
    + '.term { font-size: 12.5px; opacity: .85; margin-top: 2px; }'
    + 'main { padding: 26px 24px 8px; text-align: center; }'
    + 'h1 { margin: 0 0 4px; font-size: 21px; line-height: 1.3; }'
    + '.who { margin: 0 0 2px; font-size: 15px; color: #565b76; }'
    + '.sub { margin: 0 0 18px; font-size: 13px; color: #7a7f9b; }'
    + '.card-img { max-width: 100%; width: 360px; height: auto; border-radius: 14px; border: 1px solid #e7e8f2; display: block; margin: 0 auto 18px; }'
    + '.stats { display: flex; flex-wrap: wrap; gap: 10px; justify-content: center; margin: 0 0 18px; }'
    + '.stat { min-width: 96px; padding: 10px 14px; border-radius: 12px; background: #f4f5fb; }'
    + '.stat-v { display: block; font-size: 19px; font-weight: 700; color: #1e2235; }'
    + '.stat-l { display: block; font-size: 11.5px; color: #7a7f9b; margin-top: 2px; }'
    + 'footer { padding: 16px 24px 22px; text-align: center; border-top: 1px solid #eef0f7; }'
    + '.from { margin: 0 0 6px; font-size: 13px; color: #565b76; }'
    + '.from a { color: ' + esc(accent) + '; font-weight: 650; text-decoration: none; }'
    + '.expiry { margin: 6px 0 0; font-size: 11.5px; color: #9aa0b8; }'
    + '@media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }'
    + '</style>'
    + '</head>'
    + '<body>'
    + '<div class="sheet">'
    + '<div class="band">'
    + (logo ? '<div class="crest"><img src="' + esc(logo) + '" alt=""></div>' : '')
    + '<div>'
    + '<div class="school">' + esc(school.schoolName) + '</div>'
    + (classTerm ? '<div class="term">' + esc(classTerm) + '</div>' : '')
    + '</div>'
    + '</div>'
    + '<main>'
    + '<h1>' + esc(resolved.title) + '</h1>'
    + (name ? '<p class="who">' + esc(name) + '</p>' : '')
    + subtitle
    + cardImg
    + (stats ? '<div class="stats">' + stats + '</div>' : '')
    + '</main>'
    + '<footer>'
    + '<p class="from">Shared from <a href="https://play.google.com/apps/testing/io.msingi.app" rel="noopener">Msingi</a> — school management, made simple.</p>'
    + expiryNote
    + '</footer>'
    + '</div>'
    + '</body>'
    + '</html>';
}

/* Uniform 404 page — same body for unknown/malformed/expired/revoked
   so a prober learns nothing about which tokens exist. */
function _public404(res) {
  res.status(404).set('Cache-Control', 'no-store').set('Content-Security-Policy', PUBLIC_CSP).type('html').send(
    '<!doctype html>'
    + '<html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>Link not available — Msingi</title>'
    + '<meta name="robots" content="noindex, nofollow, noarchive">'
    + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f5fb;'
    + 'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#1e2235;padding:24px}'
    + '.c{max-width:420px;text-align:center;background:#fff;border-radius:18px;padding:36px 28px;box-shadow:0 14px 40px rgba(30,34,53,.12)}'
    + 'h1{font-size:20px;margin:0 0 10px}p{font-size:14px;color:#565b76;margin:0 0 6px}</style></head>'
    + '<body><div class="c"><h1>This link isn&rsquo;t available</h1>'
    + '<p>The shared report you&rsquo;re looking for has expired, was revoked, or never existed.</p>'
    + '<p>Ask the person who shared it to send a new link.</p></div></body></html>'
  );
}

/* Both public handlers funnel EVERY failure into the same 404 — no
   status oracle for expired vs revoked vs unknown. */
publicRouter.get('/:token', tokenLookupIpLimiter, tokenLookupTokenLimiter, async (req, res) => {
  try {
    const resolved = await share.resolvePublicShare({ token: req.params.token });
    const html = _renderPublicPage(resolved);
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', PUBLIC_CSP);
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.type('html').send(html);
  } catch (err) {
    if (err instanceof share.ShareError && err.status === 404) return _public404(res);
    console.error('[shares public GET]', err);
    return _public404(res);
  }
});

publicRouter.get('/:token/card.png', tokenLookupIpLimiter, tokenLookupTokenLimiter, async (req, res) => {
  try {
    const card = await share.resolvePublicCard({ token: req.params.token });
    res.set('Cache-Control', 'private, no-cache');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.type(card.mime).send(card.bytes);
  } catch (err) {
    if (err instanceof share.ShareError && err.status === 404) return _public404(res);
    console.error('[shares public card.png]', err);
    return _public404(res);
  }
});

router.publicRouter = publicRouter;
router.shareCreateLimiter = shareCreateLimiter;
router.shareUploadLimiter = shareUploadLimiter;
router.tokenLookupIpLimiter = tokenLookupIpLimiter;
router.tokenLookupTokenLimiter = tokenLookupTokenLimiter;

module.exports = router;
