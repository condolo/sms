/* ============================================================
   Mobile platform API — /api/mobile

   Everything the app needs that is NOT school data:
     GET    /bootstrap          public  — force-update gate + maintenance flag
     POST   /devices     authenticated  — register this phone for push
     DELETE /devices/:token     authenticated  — forget it on sign-out

   Bootstrap is public on purpose: the app must be able to learn "you are too
   old, here is the update" BEFORE it can authenticate — otherwise a broken
   build has no way to tell its user what happened.
   ============================================================ */
'use strict';

const crypto = require('crypto');
const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { rbac } = require('../middleware/rbac');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const push = require('../utils/push');

const router = express.Router();

/* ── GET /api/mobile/bootstrap ─────────────────────────────────── */
router.get('/bootstrap', (req, res) => {
  const maintenanceOn = process.env.MOBILE_MAINTENANCE === '1' || process.env.MOBILE_MAINTENANCE === 'true';
  res.json({
    success: true,
    data: {
      minSupportedVersion: process.env.MOBILE_MIN_VERSION || '1.0.0',
      updateUrl: process.env.MOBILE_UPDATE_URL || null,
      serverTime: new Date().toISOString(),
      maintenance: maintenanceOn
        ? { active: true, message: process.env.MOBILE_MAINTENANCE_MESSAGE || 'Msingi is being updated. Please try again shortly.' }
        : { active: false },
    },
  });
});

/* ── POST /api/mobile/devices ──────────────────────────────────── */
router.post('/devices', authMiddleware, async (req, res) => {
  try {
    const { token, platform, appVersion, deviceName } = req.body ?? {};
    if (!token || typeof token !== 'string' || token.length < 20) {
      return res.status(400).json({ success: false, error: { code: 'INVALID_TOKEN', message: 'A device token is required.' } });
    }

    const id = await push.registerDevice({
      userId: req.jwtUser.userId,
      schoolId: req.jwtUser.schoolId,
      token,
      platform: platform === 'ios' ? 'ios' : 'android',
      appVersion: typeof appVersion === 'string' ? appVersion.slice(0, 32) : null,
      deviceName: typeof deviceName === 'string' ? deviceName.slice(0, 64) : null,
    });

    return res.json({ success: true, data: { id } });
  } catch (err) {
    console.error('[mobile POST /devices]', err);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Could not register this device.' },
    });
  }
});

/* ── DELETE /api/mobile/devices/:token ─────────────────────────── */
router.delete('/devices/:token', authMiddleware, async (req, res) => {
  try {
    // Scoped to the caller's own school AND their own tokens: a leaked token
    // string must not let someone unsubscribe another school's parent.
    const removed = await push.unregisterDevice({ schoolId: req.jwtUser.schoolId, token: req.params.token });
    return res.json({ success: true, data: { removed } });
  } catch (err) {
    console.error('[mobile DELETE /devices]', err);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: 'Could not remove this device.' } });
  }
});

/* ── POST /api/mobile/wishlist ────────────────────────────────── */
router.post('/wishlist', authMiddleware, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_EMAIL', message: 'Enter a valid Google email address.' },
      });
    }

    const schoolId = req.jwtUser.schoolId;
    const now = new Date().toISOString();
    const Wishlist = tenantModel('mobile_app_wishlist', tenantContext(req));
    const existing = await Wishlist.findOne({ schoolId, email }).lean();

    await Wishlist.updateOne(
      { schoolId, email },
      {
        $setOnInsert: {
          id: `mobile_wish_${crypto.randomUUID()}`,
          schoolId,
          email,
          createdAt: now,
        },
        $set: {
          status: 'waiting',
          source: 'web_dashboard',
          requestedByUserId: req.jwtUser.userId,
          requestedByEmail: String(req.jwtUser.email || '').toLowerCase() || null,
          lastRequestedAt: now,
          updatedAt: now,
        },
      },
      { upsert: true },
    );

    return res.json({
      success: true,
      data: { email, status: 'waiting', duplicate: Boolean(existing) },
    });
  } catch (err) {
    console.error('[mobile POST /wishlist]', err);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Could not join the Android wishlist.' },
    });
  }
});

/* ── GET /api/mobile/wishlist ─────────────────────────────────── */
router.get('/wishlist', authMiddleware, rbac('settings', 'read'), async (req, res) => {
  try {
    const schoolId = req.jwtUser.schoolId;
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 100) : 50;
    const Wishlist = tenantModel('mobile_app_wishlist', tenantContext(req));
    const [items, total] = await Promise.all([
      Wishlist.find({ schoolId }).sort({ createdAt: -1 }).limit(limit).lean(),
      Wishlist.countDocuments({ schoolId }),
    ]);
    return res.json({ success: true, data: { items, total } });
  } catch (err) {
    console.error('[mobile GET /wishlist]', err);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Could not load the Android wishlist.' },
    });
  }
});

module.exports = router;
