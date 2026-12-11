/* ============================================================
   Msingi — Shareable report links (report sharing, Phase 1)

   A share is an expiring, revocable, public URL to a MINIMISED
   snapshot of something a parent or student owns: a published
   report card, a behaviour achievement, or a Wrapped card. The
   full report PDF is deliberately NOT exposed through a token
   (D2): the PDF endpoint stays authenticated, and the sharer
   shares the file directly.

   Privacy posture (plan §10, PRIVACY HARD RULES):
     • the token is a 32-byte random value, returned to the
       caller ONCE (in the create response) and never again —
       only its sha256 is stored;
     • resolvePublicShare returns a fixed, server-composed
       field list. Fees, demerits, medical notes, rankings,
       other students, DOB and guardian contact details are
       never copied onto the share and never enter the public
       payload — they are simply absent, not filtered later;
     • name is first name + surname initial only; photo is
       included only when the student's sharing consent
       explicitly allows it, and that consent is re-checked at
       RENDER time (resolve), not only at creation (D1);
     • cross-tenant lookups fail by 404 (token hashes are
       globally unique — the same public-by-design exception
       class as report-cards' /verify/:reportId);
     • expired OR revoked OR unknown token all return the same
       uniform 404 — no oracle for token validity.

   Teacher shares are NOT supported in this slice: teachers get
   class-aggregate sharing only (Phase 3), so an individual
   student share from a teacher is refused here, deliberately.
   ============================================================ */
'use strict';

const crypto = require('crypto');

const { _model } = require('../utils/model');
const { tenantModel } = require('../utils/tenant-model');
const { appUrl } = require('../utils/app-url');
const AuditService = require('./audit');

/* ── Constants ─────────────────────────────────────────────── */
const MAX_CARD_BYTES   = 400 * 1024;                 // plan §4.2 — Mongo Buffer MVP cap
const TOKEN_BYTES      = 32;                         // plan §4.3
const DEFAULT_EXPIRY   = '7d';                       // QA locked default

const EXPIRY_MS = {
  '24h': 24 * 60 * 60 * 1000,
  '7d':   7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

/* Only these payloads can leave the tenant. MIME sniffed from the
   decoded bytes' magic numbers, never from the client's header. */
const ALLOWED_CARD_MIME = new Set(['image/png', 'image/jpeg']);

const ENTITY_TYPES = new Set(['report', 'achievement', 'wrapped_student', 'wrapped_parent']);

const PUBLIC_PATH = (token) => `/s/${encodeURIComponent(token)}`;

/* ── Small helpers ─────────────────────────────────────────── */
function _hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function _uid(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function _nowIso() {
  return new Date().toISOString();
}

function _surnameInitial(lastName) {
  const s = String(lastName || '').trim();
  return s ? `${s[0].toUpperCase()}.` : '';
}

/* A typed error the route layer maps onto E.forbidden/E.notFound/
   E.badRequest without leaking which check failed where. */
class ShareError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ShareError';
    this.status = status;
  }
}

/* ── Consent (D1) ────────────────────────────────────────────
   Name sharing is minimised by design (first name + surname
   initial), so no enrolment consent flag is required for the
   snapshot itself — that is the QA-locked D1 default. PHOTO is
   different: a photo identifies a child outright, so it is only
   ever included when the student's own sharing consent flag is
   positive. Read live, at render time, never cached onto the
   share document. */
async function _photoConsentActive(ctx, studentId) {
  if (!studentId) return false;
  try {
    const student = await tenantModel('students', ctx)
      .findOne({ id: studentId })
      .select('sharingConsent')
      .lean();
    return student?.sharingConsent?.photo === true;
  } catch {
    return false;   // fail closed — a broken read must not publish a photo
  }
}

/* ── Ownership ───────────────────────────────────────────────
   One rule, applied to every entity type: a parent may share
   their OWN child, a student may share THEMSELVES, school
   management (admin/superadmin) may share within their own
   school, and a teacher may NOT share an individual student in
   this slice (class aggregates arrive in Phase 3). Every denial
   writes the same GUARDIAN_ACCESS_DENIED-style audit trail
   report-cards' _checkSnapshotAccess established, mirroring it
   one-for-one so a denied share is as visible as a denied
   download. */
function _checkOwnership(user, studentId) {
  const role = user.role;
  if (role === 'student') {
    if (user.studentId !== studentId) {
      return 'Students can only share their own records.';
    }
    return null;
  }
  if (role === 'parent' || role === 'guardian') {
    const linked = new Set([
      ...(Array.isArray(user.studentIds) ? user.studentIds : []),
      ...(Array.isArray(user.guardianOf)  ? user.guardianOf  : []),
    ]);
    if (!linked.has(studentId)) {
      return 'You can only share a report for a child linked to your account.';
    }
    return null;
  }
  if (role === 'teacher' || role === 'section_head' || role === 'deputy_principal') {
    // Deliberate: teachers share class aggregates only (Phase 3). An
    // individual student's card from a teacher account is refused, not
    // silently downgraded.
    return 'Individual student shares are not available for teaching staff in this release.';
  }
  if (role === 'admin' || role === 'superadmin') return null;
  return 'Your role is not permitted to share this record.';
}

async function _auditDenied({ ctx, user, action, reason, target }) {
  try {
    await tenantModel('mark_audit_log', ctx).create({
      action,
      schoolId: ctx.schoolId,
      requestedBy: user.userId,
      requestedRole: user.role,
      targetStudentId: target?.studentId || null,
      entityType: target?.entityType || null,
      entityId: target?.entityId || null,
      reason,
      route: 'POST /api/shares',
      timestamp: _nowIso(),
    });
  } catch (err) {
    // Same non-fatal posture as report-cards' own guardian denial audit:
    // a failed audit line must never turn a denial into a 500.
    console.error('[shareService] denial audit failed:', err.message);
  }
}

/* ── Entity resolution + PUBLIC payload composition ───────────
   The meta block below is the complete set of fields the public
   page may ever show. It is composed HERE, server-side, from the
   entity itself — the client never supplies external copy. */
async function _resolveEntity({ ctx, user, entityType, entityId, cardKey, meta = null }) {
  if (entityType === 'report') {
    const snap = await tenantModel('report_card_snapshots', ctx)
      .findOne({ id: entityId })
      .select('id schoolId studentId studentName className classId academicYear academicYearId termName termNumber termId status publishedAt averageScore subjects reportLabel')
      .lean();
    if (!snap) throw new ShareError(404, 'That report card could not be found.');
    if (snap.status !== 'published') {
      throw new ShareError(409, 'Only a published report card can be shared.');
    }
    const denial = _checkOwnership(user, snap.studentId);
    if (denial) {
      await _auditDenied({ ctx, user, action: 'SHARE_ACCESS_DENIED', reason: denial, target: { studentId: snap.studentId, entityType, entityId } });
      throw new ShareError(403, denial);
    }
    const student = await tenantModel('students', ctx).findOne({ id: snap.studentId }).select('firstName lastName').lean();
    const firstName = student?.firstName || String(snap.studentName || '').split(' ')[0] || '';
    const lastName  = student?.lastName  || String(snap.studentName || '').split(' ').slice(1).join(' ');
    const subjectsCount = Object.keys(snap.subjects || {}).length;
    return {
      studentId: snap.studentId,
      entity: {
        entityType,
        entityId: snap.id,
        studentId: snap.studentId,
        childFirstName: firstName,
        childSurnameInitial: _surnameInitial(lastName),
        className: snap.className || null,
        termLabel: [snap.academicYear, snap.termName || (snap.termNumber ? `Term ${snap.termNumber}` : '')].filter(Boolean).join(' · ') || null,
        title: 'Term report card',
        subtitle: 'Shared from Msingi',
        headlineStats: {
          averageScore: typeof snap.averageScore === 'number' ? snap.averageScore : null,
          subjectsCount: subjectsCount || null,
        },
      },
    };
  }

  if (entityType === 'achievement') {
    // Behaviour merits only. Demerits, medical notes and every other
    // incident class are refused outright — an achievement share that
    // could resolve onto a demerit row would defeat the whole filter.
    const incident = await tenantModel('behaviour_incidents', ctx)
      .findOne({ id: entityId, type: 'merit' })
      .select('id studentId studentName title itemLabel category points date academicYearId termId')
      .lean();
    if (!incident) throw new ShareError(404, 'That achievement could not be found.');
    const denial = _checkOwnership(user, incident.studentId);
    if (denial) {
      await _auditDenied({ ctx, user, action: 'SHARE_ACCESS_DENIED', reason: denial, target: { studentId: incident.studentId, entityType, entityId } });
      throw new ShareError(403, denial);
    }
    const student = await tenantModel('students', ctx).findOne({ id: incident.studentId }).select('firstName lastName').lean();
    return {
      studentId: incident.studentId,
      entity: {
        entityType,
        entityId: incident.id,
        studentId: incident.studentId,
        childFirstName: student?.firstName || String(incident.studentName || '').split(' ')[0] || '',
        childSurnameInitial: _surnameInitial(student?.lastName || String(incident.studentName || '').split(' ').slice(1).join(' ')),
        className: null,
        termLabel: incident.date ? String(incident.date).slice(0, 10) : null,
        title: incident.itemLabel || incident.title || 'Achievement',
        subtitle: incident.category || 'Behaviour achievement',
        headlineStats: {
          points: typeof incident.points === 'number' ? incident.points : null,
        },
      },
    };
  }

  if (entityType === 'wrapped_student' || entityType === 'wrapped_parent') {
    const snap = await tenantModel('wrapped_snapshots', ctx)
      .findOne({ id: entityId, audience: entityType === 'wrapped_student' ? 'student' : 'parent' })
      .select('id schoolId audience subjectId periodType academicYearId termId periodLabel data cards generatedAt status')
      .lean();
    if (!snap) throw new ShareError(404, 'That recap card could not be found.');
    let studentId = null;
    if (entityType === 'wrapped_parent') {
      if (snap.subjectId !== user.userId) {
        await _auditDenied({ ctx, user, action: 'SHARE_ACCESS_DENIED', reason: 'You can only share your own family recap.', target: { entityType, entityId } });
        throw new ShareError(403, 'You can only share your own family recap.');
      }
    } else {
      const denial = _checkOwnership(user, snap.subjectId);
      if (denial) {
        await _auditDenied({ ctx, user, action: 'SHARE_ACCESS_DENIED', reason: denial, target: { studentId: snap.subjectId, entityType, entityId } });
        throw new ShareError(403, denial);
      }
      studentId = snap.subjectId;
    }
    const cards = Array.isArray(snap.cards) ? snap.cards : (snap.data?.cards || []);
    // Parent snapshots store flat suffixed keys (attendance_<childId>) while
    // the client sends the child's unsuffixed key. Resolve safely: exact
    // key first, then the requesting child's suffixed key (meta.studentId),
    // then ONLY a unique prefix match — stu_1 vs stu_11 must never be guessed.
    let card = null;
    if (cardKey) {
      card = cards.find(c => c.key === cardKey) || null;
      const wantedStudentId = meta && typeof meta.studentId === 'string' ? meta.studentId : null;
      if (!card && wantedStudentId) {
        card = cards.find(c => String(c.key) === `${cardKey}_${wantedStudentId}`
          && (!c.studentId || c.studentId === wantedStudentId)) || null;
      }
      if (!card) {
        const prefixed = cards.filter(c => String(c.key).startsWith(cardKey + '_'));
        if (prefixed.length === 1) card = prefixed[0];
      }
    } else {
      card = cards[0];
    }
    if (!card) throw new ShareError(404, 'That recap card could not be found.');
    /* Private cards (cover, closing, fees_cleared, messages_school) must
       never become a public link — the flag is the contract, not a hint. */
    if (card.shareable !== true) throw new ShareError(403, 'That recap card is private.');
    // A parent-deck card is about ONE child; take the name from that card.
    const cardStudentId = card.studentId || studentId || null;
    /* The resolved card's child must be linked to THIS caller — a stale
       family deck can still hold a since-unlinked child's card, and
       meta.studentId / prefix resolution must never widen access to it. */
    if (cardStudentId) {
      const denial = _checkOwnership(user, cardStudentId);
      if (denial) {
        await _auditDenied({ ctx, user, action: 'SHARE_ACCESS_DENIED', reason: denial, target: { studentId: cardStudentId, entityType, entityId } });
        throw new ShareError(403, denial);
      }
    }
    let childFirstName = card.childFirstName || '';
    let childSurnameInitial = card.childSurnameInitial || '';
    if (cardStudentId && (!childFirstName || !childSurnameInitial)) {
      const student = await tenantModel('students', ctx).findOne({ id: cardStudentId }).select('firstName lastName').lean();
      childFirstName = childFirstName || student?.firstName || '';
      childSurnameInitial = childSurnameInitial || _surnameInitial(student?.lastName);
    }
    return {
      studentId: cardStudentId,
      entity: {
        entityType,
        entityId: snap.id,
        studentId: cardStudentId,
        cardKey: card.key,
        childFirstName,
        childSurnameInitial,
        className: card.className || null,
        termLabel: snap.periodLabel || null,
        title: String(card.title || 'Msingi recap'),
        subtitle: String(card.subtitle || 'Shared from Msingi'),
        headlineStats: card.value != null ? { value: String(card.value) } : {},
      },
    };
  }

  throw new ShareError(400, 'Unsupported share type.');
}

/* ── School branding for the public page ─────────────────────
   Public-safe fields only, projected server-side. */
async function _schoolBranding(schoolId) {
  const school = await _model('schools')
    .findOne({ id: schoolId })
    .select('name shortName logoUrl primaryColor accentColor')
    .lean()
    .catch(() => null);
  return {
    schoolName: school?.name || school?.shortName || 'School',
    schoolShortName: school?.shortName || school?.name || 'School',
    schoolLogoUrl: school?.logoUrl || null,
    // Public-safe brand colours — the same fields /api/public/school-info
    // already returns unauthenticated.
    primaryColor: school?.primaryColor || null,
    accentColor:  school?.accentColor  || null,
  };
}

/* ══════════════════════════════════════════════════════════════
   createShare — ownership + consent snapshot + token hash
   Returns the plain token ONCE. Callers must persist nothing
   but what is returned here.
   ══════════════════════════════════════════════════════════════ */
async function createShare({
  user, entityType, entityId, audience = 'external_link', expiresIn = DEFAULT_EXPIRY,
  include = {}, cardKey = null, meta = null,
}) {
  if (!user?.userId || !user?.schoolId) throw new ShareError(401, 'Authentication required.');
  if (!ENTITY_TYPES.has(entityType)) throw new ShareError(400, 'Unsupported share type.');
  const expiry = EXPIRY_MS[expiresIn] ? expiresIn : DEFAULT_EXPIRY;
  const ctx = { schoolId: user.schoolId };

  /* cardKey may arrive top-level or inside meta (mobile sends it in
     meta); top-level wins when both are present. */
  const metaObj = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : null;
  const cardKeyResolved = cardKey || (metaObj && typeof metaObj.cardKey === 'string' ? metaObj.cardKey : null) || null;

  const { studentId, entity } = await _resolveEntity({ ctx, user, entityType, entityId, cardKey: cardKeyResolved, meta: metaObj });

  /* Consent snapshot (plan §5). `include` is an OBJECT of booleans —
     { name?: boolean, photo?: boolean }, sent only when present and
     absent meaning the defaults (mobile + web contract). Name defaults
     IN (minimised to first name + surname initial — D1); a caller may
     pass { name: false } to strip even that. Photo is never a default
     and is honoured only when the caller asks AND the student's live
     consent flag is positive — an unanswered request is simply a share
     without a photo, never an error. */
  const includeObj = include && typeof include === 'object' && !Array.isArray(include) ? include : {};
  const includeName  = includeObj.name !== false;
  const includePhoto = includeObj.photo === true && (await _photoConsentActive(ctx, studentId));

  const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + EXPIRY_MS[expiry]);

  const doc = {
    id: _uid('share'),
    schoolId: ctx.schoolId,
    entityType: entity.entityType,
    entityId: entity.entityId,
    studentId: entity.studentId || null,
    cardKey: entity.cardKey || null,
    // Caller-supplied context, stored and echoed verbatim (never read
    // for anything but cardKey above, and never rendered publicly).
    meta: metaObj,
    createdBy: user.userId,
    audience: audience === 'family' ? 'family' : 'external_link',
    tokenHash: _hashToken(token),
    expiresAt,
    revokedAt: null,
    title: entity.title,
    subtitle: entity.subtitle,
    childFirstName: includeName ? entity.childFirstName : '',
    childSurnameInitial: includeName ? entity.childSurnameInitial : '',
    className: entity.className,
    termLabel: entity.termLabel,
    consentSnapshot: { name: includeName, photo: includePhoto },
    headlineStats: entity.headlineStats || {},
    cardId: null,
    createdAt: _nowIso(),
    viewCount: 0,
    lastViewedAt: null,
    revokeReason: null,
  };

  const created = await tenantModel('content_shares', ctx).create(doc);

  await AuditService.log({
    action: 'share.created',
    actor: { userId: user.userId, role: user.role },
    schoolId: ctx.schoolId,
    target: { type: entity.entityType, id: entity.entityId },
    details: { entityType, audience: doc.audience, expiresIn: expiry, includePhoto },
  });

  /* The plain token is returned HERE and never again — listMine does
     not return it, and the DB holds only its sha256. */
  return {
    id: created.id,
    token,
    url: appUrl(PUBLIC_PATH(token)),
    expiresAt: doc.expiresAt,
    entityType: doc.entityType,
    consentSnapshot: doc.consentSnapshot,
    meta: doc.meta,
  };
}

/* ══════════════════════════════════════════════════════════════
   attachCard — validate PNG/JPEG magic + ≤400 KB, store Mongo
   Buffer (plan §4.2). Card expires with its share.
   ══════════════════════════════════════════════════════════════ */
async function attachCard({ user, shareId, pngBase64, width, height }) {
  if (!user?.userId || !user?.schoolId) throw new ShareError(401, 'Authentication required.');
  const ctx = { schoolId: user.schoolId };

  const share = await tenantModel('content_shares', ctx).findOne({ id: shareId }).lean();
  if (!share) throw new ShareError(404, 'Share not found.');
  if (share.createdBy !== user.userId && !['admin', 'superadmin'].includes(user.role)) {
    throw new ShareError(403, 'You can only attach a card to your own share.');
  }
  if (share.revokedAt || new Date(share.expiresAt) < new Date()) {
    throw new ShareError(410, 'This share link has expired or been revoked.');
  }

  /* Accept either a raw base64 body or a data-URL the client pasted in. */
  let b64 = String(pngBase64 || '');
  const dataUrl = b64.match(/^data:image\/(png|jpe?g);base64,(.+)$/i);
  if (dataUrl) b64 = dataUrl[2];
  let bytes;
  try {
    bytes = Buffer.from(b64, 'base64');
  } catch {
    throw new ShareError(400, 'Card image could not be read.');
  }
  if (!bytes.length) throw new ShareError(400, 'Card image is empty.');
  if (bytes.length > MAX_CARD_BYTES) {
    throw new ShareError(413, `Card image is too large — ${Math.round(bytes.length / 1024)} KB. The limit is 400 KB.`);
  }
  const mime = _sniffMime(bytes);
  if (!mime) throw new ShareError(415, 'Card image must be a PNG or JPEG.');

  const card = {
    id: _uid('card'),
    schoolId: ctx.schoolId,
    shareId: share.id,
    mime,
    bytes,
    sizeBytes: bytes.length,
    width: Number.isFinite(width) ? Math.max(0, Math.round(width)) : null,
    height: Number.isFinite(height) ? Math.max(0, Math.round(height)) : null,
    createdAt: _nowIso(),
    expiresAt: share.expiresAt,   // card bytes die with the link
  };
  const created = await tenantModel('share_cards', ctx).create(card);
  await tenantModel('content_shares', ctx).updateOne({ id: share.id }, { $set: { cardId: created.id } });
  if (share.cardId && share.cardId !== created.id) {
    await tenantModel('share_cards', ctx).deleteMany({ id: share.cardId, schoolId: ctx.schoolId }).catch(() => {});
  }
  // Sweep any concurrent-upload loser for this share (TTL would reclaim it,
  // but there is no reason to wait for expiry).
  await tenantModel('share_cards', ctx)
    .deleteMany({ shareId: share.id, schoolId: ctx.schoolId, id: { $ne: created.id } })
    .catch(() => {});
  return { cardId: created.id, sizeBytes: bytes.length, mime };
}

function _sniffMime(bytes) {
  if (bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

/* ══════════════════════════════════════════════════════════════
   revokeShare — instant, permanent
   ══════════════════════════════════════════════════════════════ */
async function revokeShare({ user, shareId, reason = '' }) {
  if (!user?.userId || !user?.schoolId) throw new ShareError(401, 'Authentication required.');
  const ctx = { schoolId: user.schoolId };
  const share = await tenantModel('content_shares', ctx).findOne({ id: shareId }).lean();
  if (!share) throw new ShareError(404, 'Share not found.');
  if (share.createdBy !== user.userId && !['admin', 'superadmin'].includes(user.role)) {
    throw new ShareError(403, 'You can only revoke your own share.');
  }
  if (share.revokedAt) return { id: share.id, revokedAt: share.revokedAt, alreadyRevoked: true };

  const revokedAt = _nowIso();
  await tenantModel('content_shares', ctx).updateOne({ id: share.id }, {
    $set: { revokedAt, revokeReason: String(reason || '').slice(0, 200) || null },
  });
  await AuditService.log({
    action: 'share.revoked',
    actor: { userId: user.userId, role: user.role },
    schoolId: ctx.schoolId,
    target: { type: share.entityType, id: share.entityId },
    details: { shareId: share.id, reason: String(reason || '').slice(0, 200) },
  });
  return { id: share.id, revokedAt, alreadyRevoked: false };
}

/* ══════════════════════════════════════════════════════════════
   revokeSharesForStudent — consent withdrawal (QA MUST-FIX)

   When a student's name/photo sharing consent is withdrawn, every
   still-active share for that child is revoked immediately, so a
   link minted minutes ago stops resolving at once. Each revoked
   link emits a share.revoked audit event naming the actor who
   withdrew consent.
   ══════════════════════════════════════════════════════════════ */
async function revokeSharesForStudent({ ctx, studentId, actorUserId, actorRole, reason = 'sharing_consent_withdrawn' }) {
  if (!ctx?.schoolId || !studentId) return { revoked: 0 };
  const active = await tenantModel('content_shares', ctx)
    .find({ studentId, revokedAt: null })
    .select('id entityType entityId title')
    .lean();
  if (!active.length) return { revoked: 0 };

  const revokedAt = _nowIso();
  await tenantModel('content_shares', ctx).updateMany(
    { studentId, revokedAt: null },
    { $set: { revokedAt, revokeReason: reason } },
  );
  for (const share of active) {
    await AuditService.log({
      action: 'share.revoked',
      actor: { userId: actorUserId || 'system', role: actorRole || 'system' },
      schoolId: ctx.schoolId,
      target: { type: share.entityType, id: share.entityId },
      details: { shareId: share.id, reason, auto: true, trigger: 'consent_withdrawn' },
    });
  }
  return { revoked: active.length };
}

/* ══════════════════════════════════════════════════════════════
   resolvePublicShare — the ONLY door from the internet in.
   Uniform 404 for unknown/expired/revoked/malformed. View count
   is bumped best-effort; a failed counter never fails the view.
   ══════════════════════════════════════════════════════════════ */
async function resolvePublicShare({ token }) {
  const clean = String(token || '').trim();
  // base64url alphabet check — a malformed token fails here, before
  // any DB work, with the same 404 an expired token gets.
  if (!clean || clean.length < 20 || clean.length > 60 || !/^[A-Za-z0-9_-]+$/.test(clean)) {
    throw new ShareError(404, 'This link is not available.');
  }

  /* Public-by-design cross-tenant lookup (ADR-0001 §4 exception,
     same class as report-cards /verify/:reportId): token hashes are
     globally unique, so the single-argument query is safe — and a
     hash collision is impossible without the plaintext token. */
  const share = await _model('content_shares').findOne({ tokenHash: _hashToken(clean) }).lean();
  if (!share) throw new ShareError(404, 'This link is not available.');
  if (share.revokedAt) throw new ShareError(404, 'This link is not available.');
  if (new Date(share.expiresAt).getTime() <= Date.now()) {
    throw new ShareError(404, 'This link is not available.');
  }

  /* Photo consent is re-read at render time (D1): a flag withdrawn
     after the share was created strips the photo from the payload
     immediately — the auto-revoke hook makes this belt-and-braces. */
  let includePhoto = share.consentSnapshot?.photo === true;
  if (includePhoto && share.studentId) {
    includePhoto = await _photoConsentActive({ schoolId: share.schoolId }, share.studentId);
  }

  const card = share.cardId
    ? await _model('share_cards').findOne({ id: share.cardId }).select('id mime sizeBytes width height').lean().catch(() => null)
    : null;

  /* Count the view here, once per HTML render. The card image route
     must not bump it again. */
  await bumpViewCount(share.id);

  /* Fixed public field list. Everything else on the share doc
     (entityId, studentId, tokenHash, createdBy, revokeReason …)
     stays server-side, by construction. */
  return {
    entityType: share.entityType,
    title: share.title,
    subtitle: share.subtitle,
    childFirstName: share.childFirstName || '',
    childSurnameInitial: share.childSurnameInitial || '',
    className: share.className || null,
    termLabel: share.termLabel || null,
    headlineStats: share.headlineStats || {},
    consentSnapshot: { name: share.consentSnapshot?.name !== false, photo: includePhoto },
    school: await _schoolBranding(share.schoolId),
    card: card && card.mime ? { mime: card.mime } : null,
    createdAt: share.createdAt,
    expiresAt: share.expiresAt,
    viewCount: (share.viewCount || 0) + 1,
  };
}

/* The card bytes for the public page image. Same gate as resolve —
   404 uniform on expired/revoked/unknown. */
async function resolvePublicCard({ token }) {
  const clean = String(token || '').trim();
  if (!clean || clean.length < 20 || clean.length > 60 || !/^[A-Za-z0-9_-]+$/.test(clean)) {
    throw new ShareError(404, 'This link is not available.');
  }
  const share = await _model('content_shares').findOne({ tokenHash: _hashToken(clean) }).lean();
  if (!share || share.revokedAt) throw new ShareError(404, 'This link is not available.');
  if (new Date(share.expiresAt).getTime() <= Date.now()) throw new ShareError(404, 'This link is not available.');
  const card = share.cardId
    ? await _model('share_cards').findOne({ id: share.cardId }).lean().catch(() => null)
    : null;
  if (!card || !card.bytes) throw new ShareError(404, 'This link is not available.');
  return { mime: card.mime, bytes: card.bytes };
}

async function bumpViewCount(shareId) {
  try {
    await _model('content_shares').updateOne(
      { id: shareId },
      { $set: { lastViewedAt: _nowIso() }, $inc: { viewCount: 1 } },
    );
  } catch (err) {
    console.error('[shareService] view count bump failed:', err.message);
  }
}

/* ══════════════════════════════════════════════════════════════
   listMine — the sharer's own links, with views + expiry.
   Tokens are NEVER returned again after creation.
   ══════════════════════════════════════════════════════════════ */
async function listMine({ user }) {
  if (!user?.userId || !user?.schoolId) throw new ShareError(401, 'Authentication required.');
  const ctx = { schoolId: user.schoolId };
  const rows = await tenantModel('content_shares', ctx)
    .find({ createdBy: user.userId })
    .sort({ createdAt: -1 })
    .limit(100)
    .select('id entityId entityType title subtitle childFirstName childSurnameInitial className termLabel createdAt expiresAt revokedAt revokeReason cardId viewCount lastViewedAt audience consentSnapshot meta')
    .lean();

  /* Owner-only view (the sharer themselves). The plain token is NOT
     here and never will be — it exists once, in the create response.
     The share id/entityId let the client re-attach a card or revoke. */
  return rows.map(r => ({
    id: r.id,
    entityId: r.entityId,
    entityType: r.entityType,
    meta: r.meta || null,
    title: r.title,
    subtitle: r.subtitle,
    childLabel: [r.childFirstName, r.childSurnameInitial].filter(Boolean).join(' '),
    className: r.className || null,
    termLabel: r.termLabel || null,
    audience: r.audience,
    consentSnapshot: r.consentSnapshot || {},
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    revokedAt: r.revokedAt || null,
    revokeReason: r.revokeReason || null,
    hasCard: !!r.cardId,
    viewCount: r.viewCount || 0,
    lastViewedAt: r.lastViewedAt || null,
    status: r.revokedAt ? 'revoked' : (new Date(r.expiresAt) < new Date() ? 'expired' : 'active'),
  }));
}

module.exports = {
  createShare,
  attachCard,
  revokeShare,
  revokeSharesForStudent,
  resolvePublicShare,
  resolvePublicCard,
  bumpViewCount,
  listMine,
  ShareError,
  // exported for tests / route guards
  EXPIRY_MS,
  DEFAULT_EXPIRY,
  MAX_CARD_BYTES,
  ENTITY_TYPES,
};
