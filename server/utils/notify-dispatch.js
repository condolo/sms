/* ============================================================
   Msingi — Notification Dispatch

   Central per-event fan-out: resolves a school's configured channel +
   frequency (notif-settings.js) for each recipient, then:
     - writes an in-app message (existing `messages` collection), and/or
     - sends the email immediately, or
     - queues it into `notification_digests` for the once-daily batch
       (notification-digest-cron.js) — the school's own choice per event,
       never hardcoded per caller.

   One dispatch helper, reused by every trigger site, instead of each
   route re-implementing the enabled/frequency branching independently.

   Usage:
     const { dispatchNotification } = require('../utils/notify-dispatch');
     await dispatchNotification({
       ctx, schoolId, eventKey: 'behaviour_incident', actorUserId,
       recipients: [{ userId, name, email }],
       inAppSubject, inAppBody,
       emailDigestSubject, emailDigestBody,   // used only if frequency='daily_digest'
       sendEmail: (recipient) => email.sendBehaviourIncidentAlert({ ... }),
     });
   ============================================================ */
const { v4: uuidv4 } = require('uuid');
const { tenantModel } = require('./tenant-model');
const notif = require('./notif-settings');
const push  = require('./push');

/* ── System in-app messages: taxonomy + write-time coalescing ──

   Every automated notification used to land as an ordinary
   type:'direct' message indistinguishable from a human's, with no
   link to the student/class/route it is about. A timetable publish
   that moved 15 lessons then wrote 15 separate rows per guardian —
   the "inbox minus the noise" promise broke at the write, not the
   render.

   Two fields fix the taxonomy at the source:
     kind          'system' for automated rows, absent for human ones —
                   an inbox can split or style them without pattern-
                   matching subjects.
     systemEventKey  the notif-settings event that produced the row
                   (timetable_change, attendance_summary, …), plus
                   studentId/classId/entityId linkage when the caller
                   has one.

   And one behaviour: when the caller passes coalesceKey, a second
   event with the SAME key for the SAME recipient on the SAME day
   appends its lines to the existing message instead of creating a
   new row. A day's timetable edits become one message listing every
   change; duplicate daily summaries collapse into the first. The
   body is capped — a run-away key degrades to a new row, never an
   unbounded document. */
const SYSTEM_BODY_CAP = 8_000;

function _dayStartUTC() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

/**
 * Create a system in-app message, or append to today's coalesced one.
 * Returns the document written (the survivor). Callers that need the
 * created row's id for push data get it either way.
 */
async function createSystemMessage({
  ctx, schoolId, eventKey, senderId = 'system',
  recipientUserId, subject, body,
  coalesceKey = null, meta = null,
}) {
  const Msg = tenantModel('messages', ctx);
  const extra = {
    kind: 'system',
    systemEventKey: eventKey,
    ...(meta && typeof meta === 'object' ? meta : {}),
  };

  if (coalesceKey) {
    const dayStart = _dayStartUTC();
    const existing = await Msg.findOne({
      schoolId,
      senderRole: 'system',
      kind: 'system',
      systemEventKey: eventKey,
      coalesceKey,
      recipients: recipientUserId,
      createdAt: { $gte: dayStart },
    }).sort({ createdAt: -1 }).lean();

    if (existing) {
      const combined = existing.body
        ? `${existing.body}\n${body}`
        : body;
      if (combined.length > SYSTEM_BODY_CAP) {
        // Degrade to a fresh row rather than grow without bound; the
        // reader sees a continuation message instead of a truncated one.
      } else {
        await Msg.updateOne(
          { id: existing.id, schoolId },
          { $set: { body: combined, updatedAt: new Date().toISOString() } },
        );
        return { ...existing, body: combined, coalesced: true };
      }
    }
  }

  const doc = await Msg.create({
    id: uuidv4(),
    schoolId,
    senderId,
    senderName: 'System',
    senderRole: 'system',
    recipients: [recipientUserId],
    subject,
    body: body || subject,
    type: 'direct',
    isRead: {},
    ...(coalesceKey ? { coalesceKey } : {}),
    ...extra,
    createdAt: new Date().toISOString(),
  });
  return doc.toObject ? doc.toObject() : doc;
}

async function dispatchNotification({
  ctx, schoolId, eventKey, actorUserId, recipients,
  inAppSubject, inAppBody, emailDigestSubject, emailDigestBody, sendEmail,
  /* Optional: coalesceKey (see createSystemMessage) and meta linkage
     ({ studentId, classId, entityId }) stamped on the in-app row. */
  coalesceKey, meta,
}) {
  /* The quota probe costs up to four DB reads; a bulk event whose email
     is refused would otherwise repeat it once per recipient. Memoised per
     dispatch call (a single lazy promise). */
  let quotaBlockedProbe = null;
  const isQuotaBlocked = () => (quotaBlockedProbe ??= _platformQuotaBlocked(schoolId));

  for (const r of recipients || []) {
    if (!r?.userId) continue;
    try {
      const [inAppOn, emailOn, pushOn] = await Promise.all([
        notif.isEnabled(schoolId, eventKey, 'inApp'),
        notif.isEnabled(schoolId, eventKey, 'email'),
        notif.isEnabled(schoolId, eventKey, 'push'),
      ]);

      let inAppWritten = false;
      if (inAppOn && inAppSubject) {
        await createSystemMessage({
          ctx, schoolId, eventKey, senderId: actorUserId || 'system',
          recipientUserId: r.userId,
          subject: inAppSubject, body: inAppBody || inAppSubject,
          coalesceKey, meta,
        });
        inAppWritten = true;
      }

      /* Push is its own channel, deliberately independent of inApp and email:
         a school may want a phone buzz for a fee reminder and no email at all
         (that is the common case — most parents have no inbox they check).
         It fires AFTER the in-app record exists, because the notification is
         only a nudge: whatever the parent taps must already be there.
         Demo tenants are suppressed inside push.sendToUsers, never here. */
      let pushed = false;
      if (pushOn && inAppSubject) {
        await push.sendToUsers({
          schoolId,
          userIds: [r.userId],
          title: inAppSubject,
          body:  inAppBody || inAppSubject,
          data:  { type: 'notification', eventKey },
        }).catch(() => {});
        pushed = true;
      }

      if (emailOn && r.email) {
        const frequency = await notif.getFrequency(schoolId, eventKey);
        if (frequency === 'daily_digest') {
          await tenantModel('notification_digests', ctx).create({
            id: uuidv4(),
            schoolId,
            userId:         r.userId,
            recipientEmail: r.email,
            recipientName:  r.name || '',
            eventKey,
            subject: emailDigestSubject || inAppSubject,
            body:    emailDigestBody || inAppBody,
            createdAt: new Date().toISOString(),
          });
        } else if (sendEmail) {
          const sent = await sendEmail(r);
          /* `false` means the message was NOT delivered — an SMTP failure,
             a school's own SMTP that cannot be used, or the platform
             sender's daily cap. The email util already logged the reason;
             this line ties it to the recipient and the event, so a bulk
             send's undelivered messages are visible in the server log and
             not only in the failure collection. */
          if (sent === false) {
            console.error(`[notify-dispatch] ${eventKey} → ${r.email ? _maskEmail(r.email) : r.userId}: email NOT delivered`);

            /* Quota fallback: when the platform-sender allowance is OUT
               (the school's 10/day, the shared 250/day, a kill switch, or
               an unreadable/inconsistent counter), the email was refused
               by design — that must not mean the notification vanishes.
               Deliver it on the app instead: write the in-app message if
               this event had in-app off, and push it if push was off.
               Scoped to the quota-blocked state only: an ordinary SMTP
               failure still honours the school's channel settings. */
            if (await isQuotaBlocked()) {
              const title = inAppSubject || emailDigestSubject;
              const body  = inAppBody || emailDigestBody || title;
              if (title && !inAppWritten) {
                await createSystemMessage({
                  ctx, schoolId, eventKey, senderId: actorUserId || 'system',
                  recipientUserId: r.userId, subject: title, body, meta,
                }).catch(() => {});
              }
              if (title && !pushed) {
                await push.sendToUsers({
                  schoolId, userIds: [r.userId], title, body,
                  data: { type: 'notification', eventKey, quotaFallback: 'true' },
                }).catch(() => {});
              }
            }
          }
        }
      }
    } catch (err) {
      // One recipient failing must never block the others or the
      // caller's own request — same "must never break other work"
      // discipline as AuditService.log().
      console.error(`[notify-dispatch] ${eventKey} → ${r.userId} failed:`, err.message);
    }
  }
}


/* Recipient addresses are PII: keep the domain so an operator can tell
   which mailbox was used, never the full local part (same policy as
   server/utils/email.js _maskRecipients). */
function _maskEmail(addr) {
  const s = String(addr || '');
  const at = s.lastIndexOf('@');
  if (at <= 0) return '***';
  const local = s.slice(0, at);
  return `${local.slice(0, Math.min(2, local.length))}***${s.slice(at)}`;
}

/* True when platform-sender school mail cannot currently be sent at all
   (allowance exhausted/disabled/unreadable/inconsistent, school or shared).
   Lazy require: email.js sits in the route layers above this module, and
   the probe only runs on the already-failed email path. */
async function _platformQuotaBlocked(schoolId) {
  try {
    const { platformQuotaState } = require('./email');
    const s = await platformQuotaState(schoolId);
    return s.remaining === 0 || s.unreadable === true || s.inconsistent === true || s.limit === 0
      || !!s.global?.disabled || !!s.global?.inconsistent || !!s.global?.unreadable
      || s.global?.remaining === 0;
  } catch {
    return false;
  }
}

module.exports = { dispatchNotification, createSystemMessage, SYSTEM_BODY_CAP, _platformQuotaBlocked };
