/**
 * The Express app. Everything it needs comes in through `deps`, so tests
 * build an app on an in-memory database with fake YouTube / LLM / mail.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');

function createApp(deps) {
  const { config, auth } = deps;
  const app = express();
  app.disable('x-powered-by');
  // Weekly exports arrive as base64 in JSON; a pasted sheet can be large too.
  app.use(express.json({ limit: '10mb' }));

  app.get('/api/health', (req, res) => res.json({
    ok: true,
    demo: !!config.demo,
    // The demo shows its throwaway login on the login page.
    demo_login: config.demo ? { email: config.admin.email, password: config.admin.password } : null,
  }));
  app.use('/api/auth', require('./routes/auth')(deps));

  const api = express.Router();
  api.use(auth.requireAuth);
  api.use('/blind',require('./routes/blind')(deps));
  api.use((req,res,next) => req.user.role === 'negotiator'
    ? res.status(403).json({code:'FORBIDDEN',error:'Negotiations only'}) : next());
  for (const mount of deps.routes || []) api.use(mount.path, mount.router);
  app.use('/api', api);
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' }));

  // The built React app, with client-side routes falling back to index.html.
  const dist = config.clientDist;
  if (dist && fs.existsSync(path.join(dist, 'index.html'))) {
    app.use(express.static(dist, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(dist, 'index.html')));
  }
  return app;
}

module.exports = { createApp };
