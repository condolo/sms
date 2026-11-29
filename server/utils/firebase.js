/* ============================================================
   Firebase Admin — one initialisation for the whole server.

   Two features hang off the same service account:
     - the mobile app's Google sign-in  (auth.js: verifyIdToken)
     - push notifications               (utils/push.js: messaging)

   Credentials, in order of preference:
     1. FIREBASE_SERVICE_ACCOUNT / FIREBASE_SERVICE_ACCOUNT_BASE64
     2. platform_settings.firebaseServiceAccountEnc (Platform Console)
     3. GOOGLE_APPLICATION_CREDENTIALS (ADC)

   The database value is encrypted with platformSecrets.js. It is never
   returned by the public Platform Settings API.
   ============================================================ */
'use strict';

const { _model } = require('./model');
const { decrypt } = require('./platformSecrets');

let _app = null;
let _tried = false;

function _parseCredential(raw, source) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed.private_key) parsed.private_key = String(parsed.private_key).replace(/\\n/g, '\n');
    if (parsed.type !== 'service_account' || !parsed.project_id || !parsed.client_email || !parsed.private_key) {
      throw new Error('missing service-account fields');
    }
    return parsed;
  } catch (err) {
    console.error(`[firebase] ${source} is not a valid service-account JSON —`, err.message);
    return null;
  }
}

function _credentialFromEnv() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64
    ? Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_BASE64, 'base64').toString('utf8')
    : process.env.FIREBASE_SERVICE_ACCOUNT;
  return _parseCredential(raw, 'FIREBASE_SERVICE_ACCOUNT');
}

async function _credentialFromDb() {
  try {
    const Settings = _model('platform_settings');
    const doc = await Settings.findOne({ id: 'global' }).select('firebaseServiceAccountEnc').lean();
    if (!doc?.firebaseServiceAccountEnc) return null;
    return _parseCredential(decrypt(doc.firebaseServiceAccountEnc), 'platform_settings.firebaseServiceAccountEnc');
  } catch (err) {
    console.error('[firebase] could not read the Platform Settings credential —', err.message);
    return null;
  }
}

/** True when a service account is configured. Never creates the app. */
async function isFirebaseConfigured() {
  if (_credentialFromEnv() || process.env.GOOGLE_APPLICATION_CREDENTIALS) return true;
  return Boolean(await _credentialFromDb());
}

/**
 * The lazily-initialised admin app, or null when Firebase is not configured.
 * Never throws: a misconfiguration is logged and returns null.
 */
async function getFirebaseAdmin() {
  if (_app) return _app;
  if (_tried) return null;
  _tried = true;

  const credential = _credentialFromEnv() || await _credentialFromDb();
  if (!credential && !process.env.GOOGLE_APPLICATION_CREDENTIALS) return null;

  let admin;
  try {
    admin = require('firebase-admin');
  } catch {
    console.warn('[firebase] firebase-admin is not installed — Google sign-in and push are off.');
    return null;
  }

  try {
    const existing = admin.apps?.length ? admin.app() : null;
    _app = existing || admin.initializeApp({
      credential: credential ? admin.cert(credential) : admin.applicationDefault(),
    });
    return _app;
  } catch (err) {
    console.error('[firebase] initialiseApp failed:', err.message);
    return null;
  }
}

/** Call after Platform Settings changes so the next request uses the new key. */
async function resetFirebaseAdmin() {
  _tried = false;
  if (!_app) return;
  try {
    const admin = require('firebase-admin');
    await admin.deleteApp(_app);
  } catch {
    // The old app may already be gone; clearing the local reference is enough.
  }
  _app = null;
}

/** Verify a Firebase ID token from the app. Throws when unconfigured or invalid. */
async function verifyIdToken(idToken) {
  const admin = await getFirebaseAdmin();
  if (!admin) {
    const err = new Error('Google sign-in is not configured on this server.');
    err.code = 'GOOGLE_NOT_CONFIGURED';
    throw err;
  }
  const { getAuth } = require('firebase-admin/auth');
  return getAuth(admin).verifyIdToken(idToken);
}

module.exports = { getFirebaseAdmin, isFirebaseConfigured, resetFirebaseAdmin, verifyIdToken };
