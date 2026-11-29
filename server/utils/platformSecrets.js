/* ============================================================
   Platform secret encryption — AES-256-GCM.

   Used for credentials entered in Platform Console and stored in MongoDB.
   The plaintext never leaves the server process.

   Key preference:
     1. PLATFORM_SECRETS_KEY (base64 32 bytes, or any passphrase)
     2. SMTP_ENCRYPTION_KEY    (base64 32 bytes, or any passphrase)
     3. JWT_SECRET            (domain-separated SHA-256 fallback)

   Stored format: <iv_hex>:<authTag_hex>:<ciphertext_hex>
   ============================================================ */
const crypto = require('crypto');

const ALG = 'aes-256-gcm';
let _key = null;

function getKey() {
  if (_key) return _key;
  const configured = process.env.PLATFORM_SECRETS_KEY || process.env.SMTP_ENCRYPTION_KEY;
  if (configured) {
    const decoded = Buffer.from(configured, 'base64');
    _key = decoded.length === 32
      ? decoded
      : crypto.createHash('sha256').update(configured).digest();
    return _key;
  }
  if (process.env.JWT_SECRET) {
    _key = crypto.createHash('sha256')
      .update(`msingi-platform-secrets:${process.env.JWT_SECRET}`)
      .digest();
    return _key;
  }
  throw new Error('No platform encryption key is configured.');
}

function encrypt(plaintext) {
  const key = getKey();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(ALG, key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('hex'), tag.toString('hex'), encrypted.toString('hex')].join(':');
}

function decrypt(stored) {
  const key = getKey();
  const parts = String(stored).split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted platform secret.');
  const [ivHex, tagHex, ciphertextHex] = parts;
  const decipher = crypto.createDecipheriv(ALG, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextHex, 'hex')),
    decipher.final(),
  ]).toString('utf8');
}

module.exports = { encrypt, decrypt };
