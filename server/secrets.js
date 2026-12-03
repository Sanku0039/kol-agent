/**
 * Encrypts mailbox credentials at rest with AES-256-GCM.
 * Stored form: "v1:" + base64(iv | tag | ciphertext) of the JSON value.
 * The key is MAILBOX_ENCRYPTION_KEY (32 bytes, base64).
 */
const crypto = require('crypto');

function createSecrets(keyB64) {
  const key = keyB64 ? Buffer.from(keyB64, 'base64') : null;
  const usable = !!key && key.length === 32;

  function need() {
    if (!usable) {
      const e = new Error('MAILBOX_ENCRYPTION_KEY is not set (32 bytes, base64)');
      e.code = 'NO_ENCRYPTION_KEY';
      throw e;
    }
  }

  function encrypt(value) {
    need();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return 'v1:' + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  }

  function decrypt(stored) {
    need();
    const s = String(stored || '');
    if (!s.startsWith('v1:')) throw new Error('Unknown credential format');
    const buf = Buffer.from(s.slice(3), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    const out = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
    return JSON.parse(out);
  }

  return { usable, encrypt, decrypt };
}

module.exports = { createSecrets };
