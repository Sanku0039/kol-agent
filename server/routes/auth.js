const express = require('express');
const { handle } = require('./http');

module.exports = function authRoutes({ auth, config }) {
  const r = express.Router();

  r.post('/login', handle(async (req, res) => {
    const out = auth.login(req.body?.email, req.body?.password);
    if (out.ok) return { token: out.token, user: out.user };
    if (out.code === 'NOT_CONFIGURED') {
      return res.status(503).json({ error: 'Set ADMIN_EMAIL and ADMIN_PASSWORD in .env', code: out.code });
    }
    return res.status(401).json({ error: 'Wrong email or password', code: out.code });
  }));

  r.get('/me', auth.requireAuth, (req, res) => res.json({ user: req.user, demo: !!config.demo }));

  return r;
};
