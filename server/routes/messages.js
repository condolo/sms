/* ============================================================
   Msingi — Messages Route
   /api/messages — In-app messaging & announcements
   Stored in MongoDB so messages persist across devices/sessions.
   Notification emails sent to recipients on every new message.
   ============================================================ */
const express        = require('express');
const { v4: uuidv4 } = require('uuid');
const { authMiddleware }   = require('../middleware/auth');
const { tenantMiddleware } = require('../middleware/tenant');
const { rbac, hasPermission, hasExplicitSubGrant } = require('../middleware/rbac');
const { moduleGate }       = require('../middleware/module-gate');
const email = require('../utils/email');
const notif = require('../utils/notif-settings');
const push  = require('../utils/push');
const { enqueueBatch } = require('../utils/email-queue');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { leaverIds } = require('../utils/student-status');
const { schoolLoginUrl } = require('../utils/school-url');
const { _model } = require('../utils/model');
const { ROLE_GROUPS, AUDIENCE_KEYS, namedRecipients, recipientSummary } = require('../utils/message-audience');
const { pollView } = require('../utils/message-extras');

const router = express.Router();
router.use(authMiddleware, tenantMiddleware, moduleGate('messages'));

/* Read All Messages (Oversight) — its own strict permission; before /:id. */
router.use('/oversight', require('./message-oversight'));


/* Portal roles: they may only message staff directly (never another
   parent/student they were not explicitly linked to), and they cannot
   create saved groups or broadcast announcements. Staff roles are every
   role outside this set, including custom roles built on a staff base. */
const PORTAL_ROLES = new Set(['parent', 'guardian', 'student']);

/* A portal CONTEXT is broader than the role name: the JWT carries
   guardianOf/studentIds only for parent-shaped tokens and studentId for
   student tokens (routes/auth.js _buildTokenPayload). A custom role that
   reuses that identity shape is treated as portal too, so the
   "parents may only message staff" invariant does not silently depend
   on the literal role string. A staff token carries none of these. */
function _isPortalContext(jwtUser) {
  if (!jwtUser) return false;
  if (PORTAL_ROLES.has(jwtUser.role)) return true;
  const guardianOf = jwtUser.guardianOf ?? jwtUser.studentIds;
  if (Array.isArray(guardianOf) && guardianOf.length) return true;
  if (Array.isArray(jwtUser.roles) && jwtUser.roles.some(r => PORTAL_ROLES.has(r))) return true;
  return Boolean(jwtUser.studentId);
}

/* School-wide ('all') broadcasts are an administration action, not a
   classroom one: any teacher could previously fan out to every account
   in the school with no cap. Group audiences (teachers/parents/…) stay
   open to every BROADCAST_ROLES member. */
const SCHOOLWIDE_BROADCAST_ROLES = new Set([
  'superadmin', 'admin', 'principal', 'deputy_principal', 'deputy',
]);

const BROADCAST_ROLES = new Set([
  'superadmin', 'admin', 'principal', 'deputy_principal', 'deputy',
  'section_head', 'teacher', 'hr',
]);

/* Roles that may manage a saved group they did not create. */
const GROUP_MANAGER_ROLES = new Set([
  'superadmin', 'admin', 'principal', 'deputy_principal', 'deputy',
]);

function _cleanIdList(value) {
  const list = Array.isArray(value) ? value : [value];
  return [...new Set(
    list
      .filter(v => typeof v === 'string' && v.trim())
      .map(v => v.trim()),
  )];
}

function _roleLabel(role) {
  if (!role) return '';
  return role.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

/* Resolve a group's memberIds into display-ready members. Groups are
   intentionally small (a class, a department, a committee), so one
   lookup per listing is cheaper and clearer than a populate that would
   bypass tenantModel's scoping. */
async function _hydrateGroups(req, groups) {
  const ids = [...new Set(groups.flatMap(g => g.memberIds ?? []))];
  const User = tenantModel('users', tenantContext(req));
  const users = ids.length
    ? await User.find({ id: { $in: ids } }).select('id name role isActive').lean()
    : [];
  const byId = Object.fromEntries(users.map(u => [u.id, u]));
  return groups.map(g => ({
    ...g,
    members: (g.memberIds ?? []).map(id => ({
      id,
      name: byId[id]?.name ?? 'Removed user',
      role: byId[id]?.role ?? '',
      roleLabel: _roleLabel(byId[id]?.role),
      isActive: byId[id]?.isActive !== false,
    })),
    memberCount: (g.memberIds ?? []).length,
  }));
}

function _canManageGroup(group, { userId, role }) {
  return group.createdBy === userId || GROUP_MANAGER_ROLES.has(role);
}

/* Validate explicit direct recipients against the tenant's active users
   and the sender's role. Returns { users } on success or { status, error }
   so callers can return a precise 4xx instead of creating a message that
   is invisible to everyone (an arbitrary/stale user id). */
async function _resolveDirectRecipients(req, rawRecipients) {
  const { userId, role } = req.jwtUser;
  const ids = _cleanIdList(rawRecipients).filter(id => id !== userId);
  if (!ids.length) {
    return { status: 400, error: 'Choose at least one recipient other than yourself.' };
  }

  const User = tenantModel('users', tenantContext(req));
  const users = await User.find({
    id: { $in: ids },
    isActive: { $ne: false },
  }).select('id name role email').lean();

  const byId = Object.fromEntries(users.map(u => [u.id, u]));
  const missing = ids.filter(id => !byId[id]);
  if (missing.length) {
    return { status: 400, error: 'One or more recipients are invalid or inactive.' };
  }

  if (_isPortalContext(req.jwtUser)) {
    const disallowed = users.find(u => _isPortalContext({ role: u.role }));
    if (disallowed) {
      return { status: 403, error: 'Parents and students can only message staff members.' };
    }
  }

  return { users: ids.map(id => byId[id]), ids };
}

/* Inbox membership — a message addressed to 'all', this user's role
   group, or directly to them. Shared by GET / and GET /unread-count so
   the two can never drift on what "in my inbox" means. */
function _inboxQuery({ schoolId, userId, role }) {
  const groups = Object.entries(ROLE_GROUPS)
    .filter(([, roles]) => roles.includes(role))
    .map(([group]) => group);
  return {
    schoolId,
    /* One $in, not an $or of three shapes. Mongo can turn this into a
       SORT_MERGE over the recipients multikey index, so the inbox list
       keeps its createdAt order without an in-memory sort, and the
       unread count touches the index entries for this user rather than
       every message in the school. Semantically identical: an array
       field matches when any element is in the list, and a scalar field
       matches when its value is. */
    recipients: { $in: ['all', ...groups, userId] },
  };
}

/* ── GET /api/messages/unread-count — bell badge count ───────
   Registered before GET /:id-shaped routes would matter — there are
   none in this file today (only PATCH /:id/read and DELETE /:id), so
   no path-shadowing risk, but kept right next to GET / since both
   share _inboxQuery().
   No in-process cache here on purpose: Render runs more than one
   instance, so a read handled by instance A cannot invalidate
   instance B's cached count. The badge then sat stale for the whole
   TTL after the user read a message — worse than the load the cache
   saved. The recipients index makes the count cheap enough. */
router.get('/unread-count', rbac('messages', 'read'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const Msg = tenantModel('messages', tenantContext(req));
    const count = await Msg.countDocuments({
      ..._inboxQuery({ schoolId, userId, role }),
      [`isRead.${userId}`]: { $ne: true },
    });
    res.json({ data: { count } });
  } catch (err) {
    console.error('[messages/unread-count]', err);
    res.status(500).json({ error: 'Failed to load unread count' });
  }
});

/* ── GET /api/messages/recipients — compose-time people directory ──
   Deliberately separate from Settings → Users (which requires settings
   read): a teacher or parent composing a message needs name/role only,
   never emails, account flags or credentials. Portal roles are always
   restricted to staff, regardless of what scope they ask for. */
router.get('/recipients', rbac('messages', 'read'), async (req, res) => {
  try {
    const { userId, role } = req.jwtUser;
    const User = tenantModel('users', tenantContext(req));
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
    const scope = _isPortalContext(req.jwtUser) ? 'staff' : (req.query.scope || 'all');
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 30));

    const filter = {
      isActive: { $ne: false },
      id: { $ne: userId },
    };

    if (scope === 'staff') {
      filter.role = { $nin: [...PORTAL_ROLES] };
    } else if (scope === 'parents') {
      filter.role = { $in: ['parent', 'guardian'] };
    } else if (scope === 'students') {
      filter.role = 'student';
    }

    // Students who have left, and parents whose every child has left (v5.320.0).
    if (scope !== 'staff') {
      const gone = await leaverIds(tenantContext(req), req.jwtUser.schoolId);
      if (gone.length) filter.$nor = [
        { role: 'student', studentId: { $in: gone } },
        { role: { $in: ['parent', 'guardian'] }, 'studentIds.0': { $exists: true }, 'guardianOf.0': { $exists: false }, studentIds: { $not: { $elemMatch: { $nin: gone } } } },
      ];
    }

    if (q) {
      const { escapeRegex } = require('../utils/escape-regex');
      filter.name = new RegExp(escapeRegex(q), 'i');
    }

    const users = await User.find(filter)
      .select('id name role email')
      .sort({ name: 1 })
      .limit(limit)
      .lean();

    /* Duplicate account records (the same person entered twice — one row
       per role) render as two identical compose targets, and a sender
       cannot tell whether choosing both sends twice. Merge server-side
       by email — the client never sees the address, only the merged row:
       one id (the canonical account), every matching id under `ids`, and
       all roles shown on one line. Accounts with no email cannot be
       merged safely, so they stay distinct rows. */
    const byEmail = new Map();
    const merged = [];
    for (const u of users) {
      const key = typeof u.email === 'string' && u.email.includes('@')
        ? u.email.trim().toLowerCase()
        : null;
      if (!key) {
        merged.push({
          id: u.id,
          name: u.name || 'Unnamed user',
          role: u.role,
          roleLabel: _roleLabel(u.role),
        });
        continue;
      }
      const existing = byEmail.get(key);
      if (existing) {
        existing.ids.push(u.id);
        if (u.role && !existing.roles.includes(u.role)) existing.roles.push(u.role);
        existing.roleLabel = existing.roles.map(_roleLabel).join(' · ');
        continue;
      }
      const person = {
        id: u.id,
        ids: [u.id],
        name: u.name || 'Unnamed user',
        role: u.role,
        roles: [u.role].filter(Boolean),
        roleLabel: _roleLabel(u.role),
      };
      byEmail.set(key, person);
      merged.push(person);
    }

    res.json({ data: merged });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ── Saved groups ─────────────────────────────────────────────
   A group is a reusable recipient list, not a chat room: sending to it
   stamps each message with groupId/groupName so the inbox can show the
   group badge, while recipients still get an ordinary direct message
   addressed to their userId (which keeps email + unread semantics
   identical to every other direct message in the app). */

/* GET /api/messages/groups — groups I belong to or created */
router.get('/groups', rbac('messages', 'read'), async (req, res) => {
  try {
    const { userId } = req.jwtUser;
    const Groups = tenantModel('message_groups', tenantContext(req));
    const groups = await Groups.find({
      $or: [{ createdBy: userId }, { memberIds: userId }],
    }).sort({ updatedAt: -1, createdAt: -1 }).lean();
    res.json({ data: await _hydrateGroups(req, groups) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* POST /api/messages/groups — create a reusable group */
router.post('/groups', rbac('messages', 'create', 'send'), async (req, res) => {
  try {
    const { userId, role } = req.jwtUser;
    if (PORTAL_ROLES.has(role)) {
      return res.status(403).json({ error: 'Only staff can create saved groups. You can still message several people directly.' });
    }

    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'Group name is required.' });
    if (name.length > 80) return res.status(400).json({ error: 'Group name must be 80 characters or fewer.' });

    const memberIds = _cleanIdList(req.body.memberIds).filter(id => id !== userId);
    if (!memberIds.length) {
      return res.status(400).json({ error: 'Add at least one member to the group.' });
    }

    const User = tenantModel('users', tenantContext(req));
    const members = await User.find({
      id: { $in: memberIds },
      isActive: { $ne: false },
    }).select('id').lean();
    if (members.length !== memberIds.length) {
      return res.status(400).json({ error: 'One or more group members are invalid or inactive.' });
    }

    const sender = await User.findOne({ id: userId }).select('name').lean();
    const Groups = tenantModel('message_groups', tenantContext(req));
    const now = new Date().toISOString();
    const group = await Groups.create({
      id: uuidv4(),
      createdBy: userId,
      createdByName: sender?.name ?? 'Staff member',
      name,
      memberIds,
      createdAt: now,
      updatedAt: now,
    });

    const [hydrated] = await _hydrateGroups(req, [group.toObject()]);
    res.status(201).json({ data: hydrated });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* PATCH /api/messages/groups/:id — rename or change membership */
router.patch('/groups/:id', rbac('messages', 'update', 'send'), async (req, res) => {
  try {
    const { userId, role } = req.jwtUser;
    const Groups = tenantModel('message_groups', tenantContext(req));
    const group = await Groups.findOne({ id: req.params.id }).lean();
    if (!group) return res.status(404).json({ error: 'Group not found.' });
    if (!_canManageGroup(group, { userId, role })) {
      return res.status(403).json({ error: 'Only the group creator or an administrator can edit this group.' });
    }

    const patch = { updatedAt: new Date().toISOString() };
    if (req.body.name !== undefined) {
      const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
      if (!name) return res.status(400).json({ error: 'Group name is required.' });
      if (name.length > 80) return res.status(400).json({ error: 'Group name must be 80 characters or fewer.' });
      patch.name = name;
    }

    if (req.body.memberIds !== undefined) {
      const memberIds = _cleanIdList(req.body.memberIds).filter(id => id !== userId);
      if (!memberIds.length) {
        return res.status(400).json({ error: 'A group needs at least one member.' });
      }
      const User = tenantModel('users', tenantContext(req));
      const members = await User.find({
        id: { $in: memberIds },
        isActive: { $ne: false },
      }).select('id').lean();
      if (members.length !== memberIds.length) {
        return res.status(400).json({ error: 'One or more group members are invalid or inactive.' });
      }
      patch.memberIds = memberIds;
    }

    const updated = await Groups.findOneAndUpdate(
      { id: req.params.id },
      { $set: patch },
      { new: true },
    ).lean();
    const [hydrated] = await _hydrateGroups(req, [updated]);
    res.json({ data: hydrated });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* DELETE /api/messages/groups/:id */
router.delete('/groups/:id', rbac('messages', 'delete', ['delete', 'moderate']), async (req, res) => {
  try {
    const { userId, role } = req.jwtUser;
    const Groups = tenantModel('message_groups', tenantContext(req));
    const group = await Groups.findOne({ id: req.params.id }).lean();
    if (!group) return res.status(404).json({ error: 'Group not found.' });
    if (!_canManageGroup(group, { userId, role })) {
      return res.status(403).json({ error: 'Only the group creator or an administrator can delete this group.' });
    }
    await Groups.deleteOne({ id: req.params.id });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ── GET /api/messages — list messages visible to this user ─ */
router.get('/', rbac('messages', 'read'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const { tab = 'inbox' } = req.query;
    const Msg = tenantModel('messages', tenantContext(req));

    /* Clamp both knobs: an unbounded `limit` (or a NaN from ?page=abc)
       used to reach Mongo as-is, turning a malformed URL into a slow or
       failing scan instead of a cheap 400-shaped list. */
    const pageNum  = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));

    const query = tab === 'sent'
      ? { schoolId, senderId: userId }
      : _inboxQuery({ schoolId, userId, role });

    const skip = (pageNum - 1) * limitNum;

    /* count + find are independent; running them together removes one
       full round-trip from the list's critical path. The recipients
       index (server/utils/indexes.js) covers both. */
    const [total, msgs] = await Promise.all([
      Msg.countDocuments(query),
      Msg.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
    ]);

    /* One directory lookup for both jobs below: legacy senders missing
       senderName, and the real user ids behind `recipients`. They used
       to be two sequential User.find() calls on every list request. */
    const senderIds = [...new Set(msgs.filter(m => !m.senderName && m.senderId).map(m => m.senderId))];
    const directIds = [...new Set(msgs.flatMap(m => namedRecipients(m)))];
    const directoryIds = [...new Set([...senderIds, ...directIds])];
    const directory = directoryIds.length
      ? await tenantModel('users', tenantContext(req))
          .find({ id: { $in: directoryIds } })
          .select('id name role isActive')
          .lean()
      : [];
    const byId = Object.fromEntries(directory.map(u => [u.id, u]));

    msgs.forEach(m => {
      if (!m.senderName && m.senderId) m.senderName = byId[m.senderId]?.name ?? null;
      Object.assign(m, recipientSummary(m), {
        recipientUsers: namedRecipients(m).map(id => ({
          id,
          name: byId[id]?.name ?? 'Removed user',
          role: byId[id]?.role ?? '',
          roleLabel: _roleLabel(byId[id]?.role),
          isActive: byId[id]?.isActive !== false,
        })),
        /* The web badge means "went out via a saved group" specifically, and
           a plain multi-person send is labelled there from recipientCount;
           `multiRecipient` is the wider question the portal/mobile rows ask —
           three people is multi-person even when no group exists. */
        isGroup: Boolean(m.groupId),
      });
    });

    res.json({
      data: msgs,
      pagination: { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) },
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ── POST /api/messages — create message + send email notifications ─ */
router.post('/', rbac('messages', 'create', 'send'), async (req, res) => {
  try {
    const { schoolId, userId, role: senderRole } = req.jwtUser;
    const senderUser = await tenantModel('users', tenantContext(req)).findOne({ id: userId, schoolId }).select('name email').lean();
    const senderName = req.jwtUser.name || senderUser?.name || senderUser?.email || 'School staff';
    const subject = typeof req.body.subject === 'string' ? req.body.subject.trim() : '';
    const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
    const type = req.body.type === 'announcement' ? 'announcement' : 'direct';
    const groupId = typeof req.body.groupId === 'string' ? req.body.groupId.trim() : '';

    if (!subject || !body) {
      return res.status(400).json({ error: 'A subject and message body are required.' });
    }
    if (subject.length > 200) {
      return res.status(400).json({ error: 'Subject must be 200 characters or fewer.' });
    }
    if (body.length > 10_000) {
      return res.status(400).json({ error: 'Message must be 10,000 characters or fewer.' });
    }

    const Msg  = tenantModel('messages', tenantContext(req));
    const User = tenantModel('users', tenantContext(req));

    let recipientList = [];
    let group = null;
    let directRecipientUsers = [];

    if (groupId) {
      /* A group send is a direct message to each current member — never a
         broadcast. Membership is re-read at send time so a renamed or
         re-scoped group cannot keep sending to stale recipients. */
      const Groups = tenantModel('message_groups', tenantContext(req));
      group = await Groups.findOne({ id: groupId }).lean();
      if (!group) return res.status(404).json({ error: 'Group not found.' });
      if (!_canManageGroup(group, { userId, role: senderRole }) && !(group.memberIds ?? []).includes(userId)) {
        return res.status(403).json({ error: 'You are not a member of this group.' });
      }
      const resolved = await _resolveDirectRecipients(req, group.memberIds ?? []);
      if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
      directRecipientUsers = resolved.users;
      recipientList = resolved.ids;
    } else if (type === 'announcement') {
      if (!BROADCAST_ROLES.has(senderRole)) {
        return res.status(403).json({ error: 'Only staff members may send announcements.' });
      }
      recipientList = _cleanIdList(req.body.recipients);
      if (!recipientList.length) {
        return res.status(400).json({ error: 'Choose an audience for the announcement.' });
      }
      const invalid = recipientList.find(r => !AUDIENCE_KEYS.has(r));
      if (invalid) {
        return res.status(400).json({ error: `Unknown audience "${invalid}". Choose Everyone, Teachers, Parents, Students, or Staff.` });
      }
      if (recipientList.includes('all') && !SCHOOLWIDE_BROADCAST_ROLES.has(senderRole)) {
        return res.status(403).json({ error: 'School-wide announcements are limited to administrators. You can still announce to Teachers, Parents, Students, or Staff.' });
      }
    } else {
      const resolved = await _resolveDirectRecipients(req, req.body.recipients);
      if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
      directRecipientUsers = resolved.users;
      recipientList = resolved.ids;
    }

    if (!recipientList.length) {
      return res.status(400).json({ error: 'Choose at least one recipient.' });
    }

    /* Thread identity: a 1:1 reply is a continuation of the conversation
       with that person, not a new unrelated row. Stamp `inReplyTo` (the
       prior message) and `threadId` (the conversation root) so the inbox
       can group without pattern-matching subjects, and every later reply
       points at the same root. Multi-recipient, group and announcement
       sends are their own conversations and stay unstamped. */
    let thread = null;
    if (!group && type === 'direct' && recipientList.length === 1) {
      const otherId = recipientList[0];
      if (!AUDIENCE_KEYS.has(otherId)) {
        thread = await Msg.findOne({
          schoolId,
          $or: [
            { senderId: userId, recipients: otherId },
            { senderId: otherId, recipients: userId },
          ],
        })
          .sort({ createdAt: -1 })
          .select('id threadId childId childName')
          .lean();
      }
    }

    const msg = await Msg.create({
      id:         uuidv4(),
      schoolId,
      senderId:   userId,
      senderName,
      senderRole,
      recipients: recipientList,
      subject,
      body,
      type, // 'direct' | 'announcement'
      ...(group ? { groupId: group.id, groupName: group.name } : {}),
      ...(thread
        ? {
            inReplyTo: thread.id,
            threadId: thread.threadId || thread.id,
            // A reply keeps the family context the parent's first message
            // carried, so the teacher always knows which child is meant.
            ...(thread.childId ? { childId: thread.childId } : {}),
            ...(thread.childName ? { childName: thread.childName } : {}),
          }
        : {}),
      isRead: {},
      createdAt: new Date().toISOString(),
    });

    /* ── Send email notifications to recipients ──────────── */
    const school      = req.school;
    const schoolEmail = school.systemEmail || '';
    const preview     = body.length > 160 ? body.substring(0, 157) + '…' : body;
    const isDirect    = type === 'direct';
    const notifyJobs  = [];
    // Links go to this school's own sign-in (or its organisation's), not the marketing site.
    const loginUrl    = await schoolLoginUrl(schoolId);

    // Check once whether email notifications are enabled for this school —
    // announcements and direct messages are separately configurable events
    // (each has its own toggle in Settings), so the check must key off the
    // actual event, not always 'new_message' regardless of type.
    const notifEventKey = isDirect ? 'new_message' : 'announcement';
    const emailEnabled = await notif.isEnabled(schoolId, notifEventKey, 'email');
    const pushEnabled  = await notif.isEnabled(schoolId, notifEventKey, 'push');
    /* Collected separately from notifyJobs: that list is gated on the
       recipient having an email address, and push must not inherit that. */
    const pushTargetIds = new Set();

    /* Resolve every audience ONCE into a person map, then notify each
       person exactly one time. The old per-audience loop resolved each
       key independently, so ['all','teachers'] emailed every teacher
       twice and push deduped only by luck of being a Set. */
    const people = new Map(); // userId → { name, email }
    const addPerson = (u) => {
      if (!u?.id || u.id === userId || people.has(u.id)) return;
      people.set(u.id, { name: u.name || '', email: u.email || '' });
    };
    for (const recipient of recipientList) {
      if (recipient === 'all') {
        const targets = await User.find({
          schoolId, isActive: true, id: { $ne: userId },
        }).select('id name email').lean();
        for (const u of targets) addPerson(u);
      } else if (ROLE_GROUPS[recipient]) {
        const targets = await User.find({
          schoolId, isActive: true,
          role: { $in: ROLE_GROUPS[recipient] },
          id:   { $ne: userId },
        }).select('id name email').lean();
        for (const u of targets) addPerson(u);
      } else {
        addPerson(directRecipientUsers.find(u => u.id === recipient));
      }
    }

    /* One email per person, one push per person — collected from the same
       map so a person reached by two audiences still gets one of each. */
    const emailedIds = new Set();
    const emailFailedIds = new Set();
    for (const u of people.values()) {
      pushTargetIds.add(u.id);
      if (u.email && emailEnabled) {
        emailedIds.add(u.id);
        notifyJobs.push(async () => {
          const ok = await email.sendMessageNotification({
            recipientName:  u.name,
            recipientEmail: u.email,
            senderName,
            subject,
            preview,
            schoolName:  school.name,
            schoolEmail,
            schoolId,
            isDirect,
            appUrl:      loginUrl,
          });
          if (ok === false) emailFailedIds.add(u.id);
          return ok;
        });
      }
    }

    // Fire emails non-blocking in batches of EMAIL_BATCH_SIZE (default 20)
    // with EMAIL_BATCH_DELAY_MS (default 1500 ms) between batches.
    // Prevents bursting into Gmail's sending limits on school-wide announcements.
    enqueueBatch(notifyJobs)
      .then(async () => {
        /* Quota fallback: the message itself is already in the app
           (created above), but when push is off for this event and the
           platform-sender allowance is OUT, nobody is nudged. Push the
           message to everyone the email did not reach (refused sends
           plus recipients with no email address) — only in that state,
           and only when the normal push above did not already go out. */
        if (pushEnabled || !pushTargetIds.size) return;
        const unreached = [...pushTargetIds].filter(id => !emailedIds.has(id) || emailFailedIds.has(id));
        if (!unreached.length) return;
        const { _platformQuotaBlocked } = require('../utils/notify-dispatch');
        if (!(await _platformQuotaBlocked(schoolId))) return;
        await push.sendToUsers({
          schoolId,
          userIds: unreached,
          title:   isDirect ? (subject || 'New message') : (subject || school?.name || 'Notice from school'),
          body:    preview,
          data:    { type: isDirect ? 'message' : 'notice', messageId: msg.id, quotaFallback: 'true' },
        }).catch(err => console.error('[messages] quota-fallback push error:', err.message));
      })
      .catch(err => console.error('[messages] email queue error:', err));

    /* One push per recipient, not one per message: sendToUsers takes the whole
       list and does a single FCM multicast. A school-wide announcement to 600
       parents is one request to FCM, not 600. */
    if (pushEnabled && pushTargetIds.size) {
      push.sendToUsers({
        schoolId,
        userIds: [...pushTargetIds],
        title:   isDirect ? (subject || 'New message') : (subject || school?.name || 'Notice from school'),
        body:    preview,
        data:    { type: isDirect ? 'message' : 'notice', messageId: msg.id },
      }).catch(err => console.error('[messages] push error:', err.message));
    }

    res.status(201).json(msg.toObject());
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ── Shared helper: create a message + notify a small, explicit list of
   direct recipients by email. Extracted for parent-portal.js's own
   send route (parent-message-recipients.js resolves a category to a
   short, real userId list — never 'all'/a role group, so only this
   "direct" notification shape ever applies there) rather than
   duplicating the create+notify logic a second time. */
async function createDirectMessage(req, { recipientUserIds, subject, body, senderName, senderRole, type = 'direct', groupId = null, groupName = null, extra = null }) {
  const { schoolId, userId } = req.jwtUser;
  const Msg  = tenantModel('messages', tenantContext(req));
  const User = tenantModel('users', tenantContext(req));

  /* Same thread stitching as POST /: a one-to-one message continues the
     existing conversation with that person. Shared here so every portal
     reply route (parent thread, student thread, teacher thread,
     behaviour replies) gets conversation identity for free instead of
     each route re-deriving it. Multi-recipient and group sends stay
     unstamped — they are their own conversations. `extra` (if it ever
     carries these fields itself) wins over the stitched ones. */
  let thread = null;
  if (!groupId && recipientUserIds.length === 1) {
    const otherId = recipientUserIds[0];
    thread = await Msg.findOne({
      schoolId,
      $or: [
        { senderId: userId, recipients: otherId },
        { senderId: otherId, recipients: userId },
      ],
    })
      .sort({ createdAt: -1 })
      .select('id threadId childId childName')
      .lean();
  }

  /* ONE subject cap for every creator (reviewer reconciliation F9):
     parent-portal trims+caps its own subject at 200 chars and POST /
     rejects longer ones, but the teacher/student/behaviour routes handed
     whatever the client sent straight into the messages collection and
     the notification email. Cap here so every route inherits the budget. */
  const cappedSubject = typeof subject === 'string' ? subject.trim().slice(0, 200) : subject;

  const msg = await Msg.create({
    id: uuidv4(), schoolId, senderId: userId, senderName, senderRole,
    recipients: recipientUserIds, subject: cappedSubject, body, type, isRead: {},
    // A saved-group send stays an ordinary direct message to every member;
    // the stamp is only what lets the inbox show the group badge.
    ...(groupId ? { groupId, groupName } : {}),
    ...(thread
      ? {
          inReplyTo: thread.id,
          threadId: thread.threadId || thread.id,
          ...(thread.childId ? { childId: thread.childId } : {}),
          ...(thread.childName ? { childName: thread.childName } : {}),
        }
      : {}),
    // kind / dueAt / context / attachment / poll / childId — absent on a plain message.
    ...(extra || {}),
    createdAt: new Date().toISOString(),
  });

  const school = req.school ?? await _model('schools').findOne({ id: schoolId }).lean();
  const schoolEmail = school?.systemEmail || '';
  const preview = body.length > 160 ? body.substring(0, 157) + '…' : body;
  const loginUrl = await schoolLoginUrl(schoolId);
  const emailEnabled = await notif.isEnabled(schoolId, 'new_message', 'email');

  const targets = await User.find({ schoolId, id: { $in: recipientUserIds } }).select('id name email').lean();
  const notifyJobs = [];
  for (const u of targets) {
    if (u.id === userId || !u.email || !emailEnabled) continue;
    notifyJobs.push(() => email.sendMessageNotification({
      recipientName: u.name, recipientEmail: u.email, senderName, subject: cappedSubject, preview,
      schoolName: school?.name, schoolEmail, schoolId, isDirect: true, appUrl: loginUrl,
    }));
  }
  enqueueBatch(notifyJobs).catch(err => console.error('[messages] email queue error:', err));

  /* Push for a direct message. Kept OUT of the email loop above on purpose:
     that loop skips anyone without an email address, and a parent with no
     inbox is exactly who a push serves. Non-blocking, like the email queue. */
  const pushOn = await notif.isEnabled(schoolId, 'new_message', 'push');
  if (pushOn) {
    push.sendToUsers({
      schoolId,
      userIds: recipientUserIds.filter(id => id !== userId),
      title:   cappedSubject || 'New message',
      body:    preview,
      data:    { type: 'message', senderId: userId, senderRole: senderRole || 'parent' },
    }).catch(err => console.error('[messages] push error:', err.message));
  }

  return msg.toObject();
}

/* ── Mark read / unread — PATCH /read-all and POST /read-all ──
   "Mark all read" used to fire one PATCH /:id/read per row from the
   browser: 100 unread messages meant 100 requests, 100 findOneAndUpdate
   round-trips and 100 cache invalidations. One updateMany is both
   cheaper and atomic from the reader's point of view.
   RBAC is read, not update: marking a message you can already read as
   read is part of reading it. The messages module has no 'update' sub,
   so the old update check 403'd every parent/student holding View
   Messages but not Send Messages — their badge could never clear.

   The body is optional for backward compatibility (a bare call marks
   the whole inbox read, as before). `{ ids, read: false }` is the undo
   path behind "Mark all read": the client snapshots which rows were
   unread, and one updateMany puts exactly those back — no N-request
   undo, no touching rows the reader never saw. */
async function _setReadState(req, res) {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const Msg = tenantModel('messages', tenantContext(req));
    const wantRead = req.body?.read !== false; // absent → true (legacy shape)

    /* Marking unread is opt-in per row: a bare `{read:false}` would
       otherwise un-read the whole inbox on one stray call. */
    if (!wantRead && !Array.isArray(req.body?.ids)) {
      return res.status(400).json({ error: 'Pass the message ids to mark unread.' });
    }

    const query = {
      ..._inboxQuery({ schoolId, userId, role }),
      [`isRead.${userId}`]: wantRead ? { $ne: true } : true,
    };
    const ids = Array.isArray(req.body?.ids)
      ? _cleanIdList(req.body.ids).slice(0, 200)
      : null;
    if (ids) {
      if (!ids.length) return res.json({ success: true, updated: 0 });
      query.id = { $in: ids };
    }

    const result = await Msg.updateMany(query, { $set: { [`isRead.${userId}`]: wantRead } });
    res.json({ success: true, updated: result.modifiedCount ?? 0 });
  } catch (err) {
    console.error('[messages/read-all]', err);
    res.status(500).json({ error: 'Failed to update read state' });
  }
}
router.patch('/read-all', rbac('messages', 'read'), _setReadState);
router.post('/read-all', rbac('messages', 'read'), _setReadState);

/* ── PATCH /api/messages/:id/read — mark read, or unread ───
   `read` defaults to true (the legacy shape). `{ read: false }` is the
   per-row "mark unread" action. Membership is enforced the same way the
   inbox list is — a sender may also mark their own message (the read
   map on a sent row tracks the OTHER party's read in some surfaces),
   but a message outside this user's inbox is a 404, not a write. */
router.patch('/:id/read', rbac('messages', 'read'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const wantRead = req.body?.read !== false;
    const Msg = tenantModel('messages', tenantContext(req));
    const msg = await Msg.findOneAndUpdate(
      {
        id: req.params.id,
        schoolId,
        $or: [{ senderId: userId }, _inboxQuery({ schoolId, userId, role })],
      },
      { $set: { [`isRead.${userId}`]: wantRead } },
      { new: true }
    ).lean();
    if (!msg) return res.status(404).json({ error: 'Message not found' });
    res.json(msg);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ── GET /api/messages/:id — one message, same membership ───
   The detail endpoint the inbox list's pagination and any future
   preview-only payload lean on: the list can stay small because a
   reader who deep-links (or reloads with ?msg=) can fetch the row
   directly. Same membership as the inbox — the sender or a recipient
   of the message; anyone else gets a 404 indistinguishable from a
   message that does not exist. */
router.get('/:id', rbac('messages', 'read'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const Msg = tenantModel('messages', tenantContext(req));
    const msg = await Msg.findOne({
      id: req.params.id,
      schoolId,
      $or: [{ senderId: userId }, _inboxQuery({ schoolId, userId, role })],
    }).lean();
    if (!msg) return res.status(404).json({ error: 'Message not found' });
    /* Same enrichment the list applies, so a detail fetched standalone
       renders identically to one picked from a list row. */
    const directIds = namedRecipients(msg);
    const directory = directIds.length
      ? await tenantModel('users', tenantContext(req))
          .find({ id: { $in: directIds } })
          .select('id name role isActive').lean()
      : [];
    const byId = Object.fromEntries(directory.map(u => [u.id, u]));
    Object.assign(msg, recipientSummary(msg), {
      recipientUsers: directIds.map(id => ({
        id,
        name: byId[id]?.name ?? 'Removed user',
        role: byId[id]?.role ?? '',
        roleLabel: _roleLabel(byId[id]?.role),
        isActive: byId[id]?.isActive !== false,
      })),
      isGroup: Boolean(msg.groupId),
    });
    res.json({ data: msg });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ── DELETE /api/messages/:id — own message, or moderation grant ─ */
// MODERATE_FLOOR mirrors the exact set the old hardcoded check let through
// (['superadmin','admin','deputy_principal']) — zero regression for those
// three. Any OTHER role can now be granted the same moderation power
// explicitly via Settings → Roles & Permissions ("Delete Any Message"),
// enforced with hasExplicitSubGrant (no coarse-grant fallback) — holding
// 'Delete Own Messages' alone must not silently imply it.
const MODERATE_FLOOR = new Set(['superadmin', 'admin', 'deputy_principal']);
router.delete('/:id', rbac('messages', 'delete'), async (req, res) => {
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const Msg = tenantModel('messages', tenantContext(req));
    const msg = await Msg.findOne({ id: req.params.id, schoolId }).lean();
    if (!msg) return res.status(404).json({ error: 'Message not found' });

    const canDelete = (msg.senderId === userId && await hasPermission(req, 'messages', 'delete', 'delete')) ||
                      MODERATE_FLOOR.has(role) ||
                      await hasExplicitSubGrant(req, 'messages', 'moderate', 'delete');
    if (!canDelete) return res.status(403).json({ error: 'You cannot delete this message' });

    await Msg.deleteOne({ id: req.params.id, schoolId });
    /* The bytes live in their own collection, so deleting the message must
       take them with it — otherwise every deleted document with an
       attachment leaves a multi-megabyte row nobody references (and the
       collection is the one place a school's storage grows without bound).
       Best-effort by design: the message is already gone, so a sweep that
       cannot run (a database without the collection yet, a transient error)
       must not turn a successful delete into a 500. */
    try {
      await tenantModel('message_attachments', tenantContext(req))
        .deleteMany({ schoolId, messageId: req.params.id });
    } catch (err) {
      console.error('[messages DELETE] attachment sweep failed:', err.message);
    }
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

/* ── GET /api/messages/attachments/:attachmentId ────────────
   The bytes behind a document card. The blob lives in
   message_attachments so every thread/inbox read stays small; access is
   the same membership as the message itself — its SENDER, a named
   recipient, or a role-group audience. An attachment id alone is not a key
   to the file, and someone who is neither is a 404 either way.

   The sender is included because they are the one person guaranteed to have
   put the file there: without it, a document on your own Sent bubble — the
   teacher's thread read and the inbox detail both render one — answered
   404 and the card looked broken. */
router.get('/attachments/:attachmentId', async (req, res) => { // rbac: member-scoped — sender or recipient of the message, enforced inline below
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const att = await tenantModel('message_attachments', tenantContext(req))
      .findOne({ schoolId, id: req.params.attachmentId }).lean();
    if (!att) return res.status(404).json({ error: 'Attachment not found.' });

    const msg = await tenantModel('messages', tenantContext(req))
      .findOne({
        id: att.messageId,
        $or: [{ senderId: userId }, _inboxQuery({ schoolId, userId, role })],
      })
      .select('id').lean();
    if (!msg) return res.status(404).json({ error: 'Attachment not found.' });

    const bytes = Buffer.from(att.data || '', 'base64');
    const safeName = String(att.name || 'document').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
    res.set('Content-Type', att.mimeType || 'application/octet-stream');
    res.set('Content-Length', String(bytes.length));
    res.set('Content-Disposition', `attachment; filename="${safeName}"`);
    res.set('Cache-Control', 'private, max-age=300');
    return res.send(bytes);
  } catch (err) {
    console.error('[messages GET /attachments/:id]', err);
    return res.status(500).json({ error: 'The document could not be read.' });
  }
});

/* ── POST /api/messages/:id/vote — one choice per recipient ──
   The vote map lives on the message, so there is no poll collection to
   keep in sync. Re-voting replaces the caller's choice; a closed poll
   refuses. Any recipient of the message may vote — that is the same
   membership _inboxQuery() already defines. */
router.post('/:id/vote', async (req, res) => { // rbac: recipient-scoped — the same _inboxQuery membership the message itself uses
  try {
    const { schoolId, userId, role } = req.jwtUser;
    const optionId = typeof req.body?.optionId === 'string' ? req.body.optionId.trim() : '';
    if (!optionId) return res.status(400).json({ error: 'Choose an option.' });

    const Msg = tenantModel('messages', tenantContext(req));
    const msg = await Msg.findOne({ id: req.params.id, ..._inboxQuery({ schoolId, userId, role }) }).lean();
    if (!msg || !msg.poll) return res.status(404).json({ error: 'Poll not found.' });
    if (msg.poll.closesAt && Date.parse(msg.poll.closesAt) < Date.now()) {
      return res.status(400).json({ error: 'This poll has closed.' });
    }
    if (!(msg.poll.options || []).some(o => o.id === optionId)) {
      return res.status(400).json({ error: 'That option is not on this poll.' });
    }

    const poll = { ...msg.poll, votes: { ...(msg.poll.votes || {}), [userId]: optionId } };
    await Msg.updateOne(
      { id: msg.id, schoolId },
      { $set: { [`poll.votes.${userId}`]: optionId } },
    );
    return res.json({ success: true, data: pollView(poll, userId) });
  } catch (err) {
    console.error('[messages POST /:id/vote]', err);
    return res.status(500).json({ error: 'Your vote could not be saved.' });
  }
});

module.exports = router;
// Reused by parent-portal.js's family-summary unread count — same
// inbox-membership definition, not a second one that can drift from
// this one (see that file's own fix note, 2026-10-13: it previously
// queried recipientId/readAt, fields this collection has never had —
// messages actually use `recipients` + `isRead.${userId}`).
module.exports._inboxQuery = _inboxQuery;
// Reused by parent-portal.js's parent-safe compose route — see
// createDirectMessage's own header comment for why this is shared
// rather than reimplemented.
module.exports.createDirectMessage = createDirectMessage;
