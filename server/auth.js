/**
 * One operator, one account. The email and password come from the
 * environment (ADMIN_EMAIL / ADMIN_PASSWORD); a login returns a signed,
 * expiring token, so there is no session table to keep.
 *
 * Token: base64url(JSON {sub, exp}) + "." + base64url(HMAC-SHA256).
 */
const crypto = require('crypto');

const TTL_MS = 14 * 24 * 3600 * 1000;

const b64 = (buf) => Buffer.from(buf).toString('base64url');

function sameString(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

function createAuth({ email, password, secret }) {
  // Without a configured secret, tokens are good until the server restarts.
  const key = secret || crypto.randomBytes(32).toString('hex');
  const sign = (payload) => b64(crypto.createHmac('sha256', key).update(payload).digest());

  function issue(sub, now = Date.now()) {
    const payload = b64(JSON.stringify({ sub, exp: now + TTL_MS }));
    return `${payload}.${sign(payload)}`;
  }

  function verify(token, now = Date.now()) {
    const [payload, sig] = String(token || '').split('.');
    if (!payload || !sig || !sameString(sig, sign(payload))) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return data.exp > now ? data : null;
    } catch {
      return null;
    }
  }

  function login(inputEmail, inputPassword) {
    if (!email || !password) return { ok: false, code: 'NOT_CONFIGURED' };
    const okEmail = sameString(String(inputEmail || '').trim().toLowerCase(), email);
    const okPass = sameString(String(inputPassword || ''), password);
    if (!okEmail || !okPass) return { ok: false, code: 'BAD_LOGIN' };
    return { ok: true, token: issue(email), user: { email } };
  }

  /** Express middleware: Bearer token required. */
  function requireAuth(req, res, next) {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    const data = m && verify(m[1]);
    if (!data) return res.status(401).json({ error: 'Login required', code: 'UNAUTHORIZED' });
    req.user = { email: data.sub };
    next();
  }

  return { issue, verify, login, requireAuth };
}

module.exports = { createAuth, TTL_MS };
