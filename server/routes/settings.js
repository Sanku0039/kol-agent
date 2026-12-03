const express = require('express');
const { handle } = require('./http');

/** What is configured on this server (no secret values, only yes / no). */
module.exports = function settingsRoutes({ config, secrets }) {
  const r = express.Router();

  r.get('/status', handle(async () => ({
    demo: !!config.demo,
    youtube: !!config.youtube.apiKey,
    llm: !!config.llm.apiKey,
    llm_model: config.llm.model,
    llm_base_url: config.llm.baseUrl,
    env_sender: config.smtp.user ? config.smtp.user : null,
    encryption: !!secrets.usable,
    email_dry_run: !!config.emailDryRun,
  })));

  return r;
};
