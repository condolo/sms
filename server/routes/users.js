/* ============================================================
   Msingi — User Management Routes
   POST /api/users/invite         — invite single user (sends welcome email)
   POST /api/users/bulk-invite    — invite multiple users from CSV/form
   POST /api/users/:id/role-change — notify user of role/permission change
   All endpoints require authMiddleware + admin role
   ============================================================ */
const express  = require('express');
const mongoose = require('mongoose');
const bcrypt   = require('bcryptjs');
const crypto   = require('crypto');
const rateLimit = require('express-rate-limit');
const { authMiddleware }   = require('../middleware/auth');
const { rbac }             = require('../middleware/rbac');
const { _model }           = require('../utils/model');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { staffRecordFor, readMeetingLinks } = require('../utils/meeting-links');
const { markTimetableChanged } = require('../utils/timetable-publish');
const { revokeUserTokens } = require('../utils/token-version');
const email                = require('../utils/email');
const AuditService         = require('../services/audit');
const { provisionIdentityForUser } = require('../utils/provision-identities');
const { validateAssignableRole } = require('../utils/role-validation');
const { safeUser: _safeUser }    = require('../utils/safe-user');

const router = express.Router();

const inviteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 100,
  message: { error: 'Too many invite requests. Please try again later.' },
  skip: () => process.env.NODE_ENV === 'test',
});

/* ── Helpers ──────────────────────────────────────────────── */

/* Build a user findOne/updateOne filter that works whether the JWT's userId is
   a custom string id OR a MongoDB ObjectId hex string (the fallback for legacy
   users who were created without a custom id field). */
function _meFilter(userId, schoolId) {
  const isOid = /^[a-f\d]{24}$/i.test(userId);
  const idQ   = isOid
    ? { $or: [{ id: userId }, { _id: new mongoose.Types.ObjectId(userId) }] }
    : { id: userId };
  return schoolId ? { ...idQ, schoolId } : idQ;
}

function _genTempPassword() {
  const alpha = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz';
  const nums  = '23456789';
  let chars = '';
  // CSPRNG — crypto.randomInt, never Math.random()
  for (let i = 0; i < 8; i++) chars += alpha[crypto.randomInt(alpha.length)];
  chars += nums[crypto.randomInt(nums.length)];
  chars += nums[crypto.randomInt(nums.length)];
  chars += '!';
  // Fisher-Yates shuffle with CSPRNG
  const arr = chars.split('');
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.join('');
}

function _uid() {
  return Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}

function _isSuperAdmin(req) {
  const r = req.jwtUser?.role || '';
  const rs = req.jwtUser?.roles || [];
  return r === 'superadmin' || rs.includes('superadmin');
}

/* ── POST /api/users/invite — invite a single user ─────────
   Body: { name, email, role, phone?, staffId?, nationality? }
   Creates user in MongoDB with temp password, sends welcome email.
   Returns: { user (no password), tempPassword (shown once to admin) }
*/
// RBAC fix (2026-09): now checks {resource: 'settings', action: 'create'}.
// 'users' was previously passed as the ACTION (2nd arg), but _deriveApiPerms
// (settings.js) can only ever write 'read'/'create'/'update'/'delete' into
// a role's permission array — 'users' could never match for any role
// except superadmin (which bypasses RBAC entirely), no matter how much
// "Settings" access an admin granted via Roles & Permissions. Matches the
// already-correct sibling implementation of the same "invite user"
// operation at server/routes/settings.js's own POST /users/invite.
router.post('/invite', authMiddleware, inviteLimiter, rbac('settings', 'create', 'users'), async (req, res) => {

  const { name, email: userEmail, role, phone, staffId, ...extra } = req.body;
  if (!name || !userEmail) return res.status(400).json({ error: 'name and email are required' });
  if (!userEmail.match(/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/)) return res.status(400).json({ error: 'Invalid email address' });

  // ROOT CAUSE this closes (staffType/role separation audit): this route
  // is a second, independent implementation of "create a login account
  // with a role" — mounted live at /api/users/invite, separate from
  // /api/settings/users/invite (already validated). It previously did
  // `const safeRole = role || 'teacher'` with no validation beyond
  // blocking 'superadmin' — any other string, including free-text HR
  // staffType values, was accepted verbatim, creating the exact same
  // locked-out-ghost-account failure mode as the bulk-invite bug fixed
  // earlier. Unreachable from the current product UI (nothing in
  // client/src calls this path), but live, mounted, and directly
  // callable by anyone who clears its rbac() gate — a real gap, not a
  // hypothetical one. Now the same shared validator every other
  // role-assigning route uses, including its superadmin-only admin-role
  // guard (previously this route also never blocked self-granting
  // 'admin', only 'superadmin').
  const safeRole = role || 'teacher';
  const roleCheck = await validateAssignableRole(req, safeRole, tenantModel, tenantContext, _isSuperAdmin);
  if (!roleCheck.ok) {
    return res.status(roleCheck.status).json({ error: roleCheck.message });
  }

  try {
    const User   = tenantModel('users', tenantContext(req));
    const School = _model('schools');

    const schoolId = req.jwtUser.schoolId;
    const school   = await School.findOne({ id: schoolId }).lean();

    // Check email uniqueness within school
    const existing = await User.findOne({ email: userEmail.toLowerCase(), schoolId }).lean();
    if (existing) return res.status(409).json({ error: 'A user with this email already exists in your school.' });

    const tempPassword = _genTempPassword();
    const hashed       = await bcrypt.hash(tempPassword, 12);
    const now          = new Date().toISOString();

    const user = await User.create({
      id:               _uid(),
      schoolId,
      name:             name.trim(),
      email:            userEmail.toLowerCase().trim(),
      password:         hashed,
      role:             safeRole,
      primaryRole:      safeRole,
      roles:            [safeRole],
      phone:            phone || '',
      staffId:          staffId || '',
      isActive:         true,
      passwordChangedAt:  now,
      createdAt:          now,
      createdBy:          req.jwtUser.userId,
      ...extra
    });

    // C8/MR-001 Phase 0 (ADR-0003, Shadow) — non-blocking, self-healing.
    try {
      await provisionIdentityForUser(user);
    } catch (err) {
      console.error('[users/invite] identity provisioning failed (will self-heal at next restart):', err.message);
    }

    const userObj = user.toObject();
    delete userObj.password;
    delete userObj.mfaOtp;
    delete userObj.mfaExpiry;

    // Send welcome email with temp credentials (non-blocking)
    email.sendWelcomeCredentials({
      name:         name.trim(),
      email:        userEmail.toLowerCase(),
      tempPassword,
      schoolName:   school?.name || '',
      schoolEmail:  school?.systemEmail || '',
      schoolId,
      role:         safeRole,
      slug:         school?.slug,
    }).catch(err => console.error('[invite email]', err.message));

    console.log(`[USERS] Invited: ${name} (${userEmail}) as ${safeRole} to school ${schoolId}`);
    res.status(201).json({ user: userObj, tempPassword });
  } catch (err) {
    console.error('[users/invite]', err);
    res.status(500).json({ error: 'Failed to create user' });
  }
});

/* ── POST /api/users/bulk-invite — invite multiple users ───
   Body: [{ name, email, role, phone?, staffId? }, ...]
   Processes each sequentially, skips duplicates.
   Returns: { created, skipped, errors }
*/
// RBAC fix: same as POST /invite above — checks {settings, create}.
router.post('/bulk-invite', authMiddleware, inviteLimiter, rbac('settings', 'create', 'users'), async (req, res) => {

  const rows = req.body;
  if (!Array.isArray(rows) || !rows.length) {
    return res.status(400).json({ error: 'Body must be a non-empty array of user objects' });
  }
  if (rows.length > 200) {
    return res.status(400).json({ error: 'Maximum 200 users per bulk invite' });
  }

  const User   = tenantModel('users', tenantContext(req));
  const School = _model('schools');
  const schoolId = req.jwtUser.schoolId;
  const school   = await School.findOne({ id: schoolId }).lean();

  const results = { created: [], skipped: [], errors: [] };

  for (const row of rows) {
    const { name, email: userEmail, role, phone, staffId } = row;
    if (!name || !userEmail) { results.errors.push({ email: userEmail, reason: 'Missing name or email' }); continue; }
    if (!userEmail.match(/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/)) { results.errors.push({ email: userEmail, reason: 'Invalid email' }); continue; }

    // Same shared validator as POST /invite above — previously this row
    // silently downgraded an unauthorized 'superadmin' request to 'teacher'
    // rather than rejecting it, and never validated any other role string
    // at all (including never blocking self-granting 'admin').
    const safeRole = role || 'teacher';
    const roleCheck = await validateAssignableRole(req, safeRole, tenantModel, tenantContext, _isSuperAdmin);
    if (!roleCheck.ok) { results.errors.push({ email: userEmail, reason: roleCheck.message }); continue; }

    try {
      const existing = await User.findOne({ email: userEmail.toLowerCase(), schoolId }).lean();
      if (existing) { results.skipped.push({ email: userEmail, reason: 'Already exists' }); continue; }

      const tempPassword = _genTempPassword();
      const hashed       = await bcrypt.hash(tempPassword, 12);
      const now          = new Date().toISOString();

      const user = await User.create({
        id: _uid(), schoolId,
        name: name.trim(),
        email: userEmail.toLowerCase().trim(),
        password: hashed,
        role: safeRole, primaryRole: safeRole, roles: [safeRole],
        phone: phone || '', staffId: staffId || '',
        isActive: true,
        passwordChangedAt: now,
        createdAt: now,
        createdBy: req.jwtUser.userId
      });

      // C8/MR-001 Phase 0 (ADR-0003, Shadow) — non-blocking, self-healing.
      try {
        await provisionIdentityForUser(user);
      } catch (err) {
        console.error('[users/bulk-invite] identity provisioning failed (will self-heal at next restart):', err.message);
      }

      results.created.push({ name, email: userEmail, role: safeRole, id: user.id });

      // Send welcome email (non-blocking, fire-and-forget)
      email.sendWelcomeCredentials({
        name:         name.trim(),
        email:        userEmail.toLowerCase(),
        tempPassword,
        schoolName:   school?.name || '',
        schoolEmail:  school?.systemEmail || '',
        schoolId,
        role:         safeRole,
        slug:         school?.slug,
      }).catch(() => {});

    } catch (e) {
      results.errors.push({ email: userEmail, reason: e.message });
    }
  }

  console.log(`[USERS] Bulk invite: ${results.created.length} created, ${results.skipped.length} skipped, ${results.errors.length} errors`);
  res.status(201).json(results);
});

/* ── POST /api/users/:id/role-change — manual role-change notification ──
   Body: { newRole, oldRole?, note? }
   Sends role-change email to the user.
*/
// RBAC fix: same class as POST /invite above ('users' was never a valid
// action string). Checks {settings, update} — this route updates the
// user's account state via a role-change notification.
router.post('/:id/role-change', authMiddleware, rbac('settings', 'update', 'users'), async (req, res) => {

  const { newRole, oldRole, note } = req.body;
  if (!newRole) return res.status(400).json({ error: 'newRole is required' });

  try {
    const User   = tenantModel('users', tenantContext(req));
    const School = _model('schools');
    const user   = await User.findOne({ id: req.params.id, schoolId: req.jwtUser.schoolId }).lean();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const school = await School.findOne({ id: req.jwtUser.schoolId }).lean();

    // Revoke all outstanding tokens for this user so the role change takes effect immediately.
    await revokeUserTokens(user.id);

    await email.sendRoleChanged({
      name:        user.name,
      email:       user.email,
      schoolName:  school?.name || '',
      schoolEmail: school?.systemEmail || '',
      schoolId:    req.jwtUser.schoolId,
      oldRole:     oldRole || user.role,
      newRole,
      changedBy:   req.jwtUser.email
    });

    AuditService.log({ action: 'user.role_changed', actor: req.jwtUser, schoolId: req.jwtUser.schoolId, target: { type: 'user', id: user.id, label: user.email }, details: { oldRole: oldRole || user.role, newRole, note }, req });
    res.json({ success: true });
  } catch (err) {
    console.error('[users/role-change]', err);
    res.status(500).json({ error: 'Failed to send notification' });
  }
});

/* ══════════════════════════════════════════════════════════════
   SELF-SERVICE PROFILE ENDPOINTS
   GET  /api/users/me                  — fetch own profile (+ photoUrl)
   PUT  /api/users/me                  — update own name / phone / bio
   PUT  /api/users/me/meeting-links    — save Zoom PMI / Meet links (all roles)
   PUT  /api/users/me/photo            — upload / replace profile photo (non-students)
   DELETE /api/users/me/photo          — remove profile photo
   GET  /api/users/:id/photo  — serve photo as image/* (tenant-scoped)
   ══════════════════════════════════════════════════════════════ */

/* GET /api/users/me */
router.get('/me', authMiddleware, async (req, res) => {
  try {
    const { userId, schoolId } = req.jwtUser;
    const User   = tenantModel('users', tenantContext(req));
    const Photos = tenantModel('user_photos', tenantContext(req));
    const user   = await User.findOne(_meFilter(userId, schoolId)).lean();
    if (!user) return res.status(404).json({ error: 'User not found' });

    const uid     = user.id || user._id?.toString();
    const photo   = await Photos.findOne({ userId: uid, schoolId }).lean();
    // Security audit 2026-12 (P0-1): the manual spread removed 3 of safe-user.js's
    // 20 secret fields — pinHash, loginOtp, resetToken and the rest rode out to the
    // browser. safeUser() is the one contract for what leaves the server.
    const safeUser = _safeUser(user);
    safeUser.id       = uid;
    safeUser.photoUrl = photo ? `/api/users/${uid}/photo?schoolId=${encodeURIComponent(schoolId)}` : null;

    res.json({ user: safeUser });
  } catch (err) {
    console.error('[users/me GET]', err);
    res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

/* PUT /api/users/me — update name, phone, bio */
router.put('/me', authMiddleware, async (req, res) => {
  try {
    const allowed = ['name', 'phone', 'bio'];
    const updates = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) updates[key] = String(req.body[key]).trim();
    }
    if (updates.name !== undefined && !updates.name) return res.status(400).json({ error: 'Name cannot be empty' });
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields to update' });

    updates.updatedAt = new Date().toISOString();
    const { userId, schoolId } = req.jwtUser;
    const User = tenantModel('users', tenantContext(req));
    await User.updateOne(_meFilter(userId, schoolId), { $set: updates });

    // Cascade name change to the teachers record and all denormalized teacherName fields.
    // This ensures timetable, lesson plans, substitutions etc. all reflect the new name.
    if (updates.name) {
      const nameParts   = updates.name.split(' ');
      const newFirst    = nameParts[0];
      const newLast     = nameParts.slice(1).join(' ') || '';
      const newFullName = updates.name;
      const now         = updates.updatedAt;

      const Teachers = tenantModel('teachers', tenantContext(req));
      const teacherExists = await Teachers.findOne({ schoolId, userId }).lean();
      if (teacherExists) {
        await Teachers.updateOne({ schoolId, userId }, { $set: { firstName: newFirst, lastName: newLast, updatedAt: now } });
      }

      // Cascade to every collection that denormalises teacherName. A renamed teacher on the draft timetable is a change to publish.
      await markTimetableChanged(schoolId);
      // Lessons they co-teach (v5.270.0) keep names in coTeacherNames, parallel to coTeacherIds.
      const coTaught = await tenantModel('timetable', tenantContext(req))
        .find({ schoolId, coTeacherIds: userId }).select('id coTeacherIds coTeacherNames').lean().catch(() => []);
      await Promise.all(coTaught.filter(l => l.id).map(l => tenantModel('timetable', tenantContext(req)).updateOne(
        { schoolId, id: l.id },
        { $set: { coTeacherNames: (l.coTeacherIds || []).map((id, i) => (id === userId ? newFullName : (l.coTeacherNames || [])[i] || '')) } },
      )));
      await Promise.all([
        tenantModel('timetable', tenantContext(req)).updateMany(
          { schoolId, teacherId: userId },
          { $set: { teacherName: newFullName } }
        ),
        tenantModel('lesson_plans', tenantContext(req)).updateMany(
          { schoolId, teacherId: userId },
          { $set: { teacherName: newFullName } }
        ),
        tenantModel('substitutions', tenantContext(req)).updateMany(
          { schoolId, originalTeacherId: userId },
          { $set: { originalTeacherName: newFullName } }
        ),
        tenantModel('substitutions', tenantContext(req)).updateMany(
          { schoolId, substituteTeacherId: userId },
          { $set: { substituteTeacherName: newFullName } }
        ),
        tenantModel('lesson_coverage', tenantContext(req)).updateMany(
          { schoolId, teacherId: userId },
          { $set: { teacherName: newFullName } }
        ),
      ]);
    }

    const Photos  = tenantModel('user_photos', tenantContext(req));
    const user    = await User.findOne(_meFilter(userId, schoolId)).lean();
    if (!user) return res.status(404).json({ error: 'User not found' });
    const uid     = user?.id || user?._id?.toString() || userId;
    const photo   = await Photos.findOne({ userId: uid, schoolId }).lean();
    // Security audit 2026-12 (P0-1): the manual spread removed 3 of safe-user.js's
    // 20 secret fields — pinHash, loginOtp, resetToken and the rest rode out to the
    // browser. safeUser() is the one contract for what leaves the server.
    const safeUser = _safeUser(user);
    safeUser.id       = uid;
    safeUser.photoUrl = photo ? `/api/users/${uid}/photo?schoolId=${encodeURIComponent(schoolId)}` : null;

    res.json({ success: true, user: safeUser });
  } catch (err) {
    console.error('[users/me PUT]', err);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

/* GET /api/users/me/meeting-links — the caller's own saved links (all roles).
   Read by Profile and Online Sessions, so both show what is really saved. */
router.get('/me/meeting-links', authMiddleware, async (req, res) => { // rbac: self-scoped to the caller's own account
  try {
    const { userId, schoolId } = req.jwtUser;
    const ctx  = tenantContext(req);
    const user = await tenantModel('users', ctx).findOne(_meFilter(userId, schoolId)).lean();
    if (!user) return res.status(404).json({ success: false, error: { message: 'User not found.' } });
    return res.json({ success: true, data: await readMeetingLinks(ctx, schoolId, user) });
  } catch (err) {
    console.error('[users/me/meeting-links GET]', err);
    return res.status(500).json({ success: false, error: { message: 'Failed to load meeting links.' } });
  }
});

/* PUT /api/users/me/meeting-links — save Zoom PMI / Google Meet links (all roles) */
router.put('/me/meeting-links', authMiddleware, async (req, res) => {
  try {
    const { userId, schoolId } = req.jwtUser;
    const { zoomPMILink = '', zoomPasscode = '', meetLink = '' } = req.body ?? {};
    if (![zoomPMILink, zoomPasscode, meetLink].every(v => typeof v === 'string')) {
      return res.status(400).json({ success: false, error: { message: 'Meeting links must be text.' } });
    }

    // Validate: if a URL is provided it must start with https://
    for (const [label, val] of [['Zoom PMI link', zoomPMILink], ['Google Meet link', meetLink]]) {
      if (val && !val.trim().startsWith('https://')) {
        return res.status(400).json({ success: false, error: { message: `${label} must start with https://` } });
      }
    }

    const updates = {
      zoomPMILink:  zoomPMILink.trim(),
      zoomPasscode: zoomPasscode.trim(),
      meetLink:     meetLink.trim(),
      updatedAt:    new Date().toISOString(),
    };

    const User = tenantModel('users', tenantContext(req));
    const saved = await User.updateOne(_meFilter(userId, schoolId), { $set: updates });
    // Never report "saved" when no login was found to save on.
    if (!saved?.matchedCount) {
      return res.status(404).json({ success: false, error: { message: 'Your account was not found, so the links were not saved.' } });
    }

    // Mirror onto teacher record if one exists (keeps emergency timetable logic working)
    const Teachers = tenantModel('teachers', tenantContext(req));
    const user  = await User.findOne(_meFilter(userId, schoolId)).lean();
    const staff = await staffRecordFor(tenantContext(req), schoolId, user);
    if (staff) {
      await Teachers.updateOne(
        { _id: staff._id, schoolId },
        { $set: { zoomPMILink: updates.zoomPMILink, zoomPasscode: updates.zoomPasscode, meetLink: updates.meetLink, updatedAt: updates.updatedAt } }
      );
    }

    return res.json({ success: true, data: updates });
  } catch (err) {
    console.error('[users/me/meeting-links PUT]', err);
    return res.status(500).json({ success: false, error: { message: 'Failed to save meeting links.' } });
  }
});

/* PUT /api/users/me/photo — upload profile photo (non-students only) */
router.put('/me/photo', authMiddleware, async (req, res) => {
  try {
    const role = req.jwtUser.role || '';
    if (role === 'student') {
      return res.status(403).json({ error: 'Student photos are managed through student records.' });
    }

    const { photoBase64 } = req.body;
    if (!photoBase64) return res.status(400).json({ error: 'photoBase64 is required' });

    if (!/^data:image\/(jpeg|jpg|png|webp);base64,/.test(photoBase64)) {
      return res.status(400).json({ error: 'Invalid image. Use JPEG, PNG, or WebP.' });
    }

    const base64Data = photoBase64.split(',')[1] || '';
    const sizeBytes  = Math.ceil(base64Data.length * 0.75);
    if (sizeBytes > 300 * 1024) {
      return res.status(400).json({ error: 'Image too large. Please upload under 300 KB after resizing.' });
    }

    // Resolve the same canonical uid used everywhere else (user.id preferred over _id)
    const { userId, schoolId } = req.jwtUser;
    const User = tenantModel('users', tenantContext(req));
    const user = await User.findOne(_meFilter(userId, schoolId)).lean();
    const uid  = user?.id || user?._id?.toString() || userId;

    const Photos = tenantModel('user_photos', tenantContext(req));
    await Photos.updateOne(
      { userId: uid, schoolId },
      { $set: { userId: uid, schoolId, photoBase64, updatedAt: new Date().toISOString() } },
      { upsert: true }
    );

    res.json({ success: true, photoUrl: `/api/users/${uid}/photo?schoolId=${encodeURIComponent(schoolId)}` });
  } catch (err) {
    console.error('[users/me/photo PUT]', err);
    res.status(500).json({ error: 'Failed to upload photo' });
  }
});

/* DELETE /api/users/me/photo */
router.delete('/me/photo', authMiddleware, async (req, res) => {
  try {
    const { userId, schoolId } = req.jwtUser;
    const User = tenantModel('users', tenantContext(req));
    const user = await User.findOne(_meFilter(userId, schoolId)).lean();
    const uid  = user?.id || user?._id?.toString() || userId;

    const Photos = tenantModel('user_photos', tenantContext(req));
    await Photos.deleteOne({ userId: uid, schoolId });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove photo' });
  }
});

/* GET /api/users/:id/photo — serve photo as binary image
   authMiddleware, not the ?schoolId= query param, is what actually scopes
   this now. It previously had neither: no auth middleware (on the belief
   that "auth tokens cannot be sent by browser <img> tags", which is wrong
   for this app's cookie-based auth — a same-origin <img> DOES send the
   HttpOnly cookie, SameSite=Strict only blocks cross-SITE requests, not
   same-origin embedded resources) and the actual query filter below used
   the client-supplied req.query.schoolId verbatim rather than the
   authenticated caller's own school, which didn't "prevent cross-tenant
   enumeration" as its old comment claimed — any logged-in user could pass
   a different school's id and enumerate its users' photos. Both are fixed
   by scoping to req.jwtUser.schoolId, the same tenant model every other
   route in this file already trusts. The unauthenticated ?schoolId= param
   is left in the URL shape only for backward compatibility with URLs the
   upload route already handed out — it's no longer read for authorization. */
router.get('/:id/photo', authMiddleware, async (req, res) => { // rbac: no module gate by design —
  // same trust model as viewing a colleague's name in a staff directory or
  // class roster (both already render this photo with no 'users' RBAC grant,
  // and no such module exists in this app; user MANAGEMENT is its own
  // separate gate under 'settings'). authMiddleware + the schoolId scope
  // above are the real protection here, not a role permission.
  try {
    const { schoolId } = req.jwtUser;

    const Photos = tenantModel('user_photos', tenantContext(req));
    const photo  = await Photos.findOne({ userId: req.params.id, schoolId }).lean();

    /* No photo is the normal case for most accounts, not a missing
       resource. A 404 here turned every avatar render into an "error"
       (62/24h in the platform error table) and made real 404s harder to
       spot. 204 is cacheable, keeps <img> on its onError path, and does
       not pollute the 4xx signal. */
    if (!photo?.photoBase64) {
      res.set('Cache-Control', 'private, max-age=300');
      return res.status(204).end();
    }

    const [header, data] = photo.photoBase64.split(',');
    const mimeMatch = header?.match(/data:(image\/[\w+]+);base64/);
    const mime = mimeMatch?.[1] || 'image/jpeg';

    res.set('Content-Type', mime);
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(Buffer.from(data, 'base64'));
  } catch {
    res.status(500).end();
  }
});

module.exports = router;
