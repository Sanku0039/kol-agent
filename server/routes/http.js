/**
 * Route helpers: async handlers with one place that turns errors into JSON.
 * An error with a `code` (see util.fail) is the caller's fault → its status
 * (default 400). Anything else is ours → 500 with the message only.
 */
function handle(fn) {
  return async (req, res) => {
    try {
      const out = await fn(req, res);
      if (out !== undefined && !res.headersSent) res.json(out);
    } catch (e) {
      if (res.headersSent) return;
      if (e.code && typeof e.code === 'string') {
        return res.status(e.status || 400).json({ error: e.message, code: e.code });
      }
      console.warn('[api]', req.method, req.path, e.message);
      res.status(500).json({ error: String(e.message || e).slice(0, 300) });
    }
  };
}

module.exports = { handle };
