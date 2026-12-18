const test = require('node:test');
const assert = require('node:assert/strict');
const { demoConfig, demoDeps, seed } = require('../demo');
const { createApp } = require('../app');
const { listDeals } = require('../deals');

let deps;

test.before(async () => {
  // A full .env in the environment must not leak into the demo.
  const config = demoConfig({ PORT: '0', YOUTUBE_API_KEY: 'real-key', OPENAI_API_KEY: 'real-key', SMTP_USER: 'me@gmail.com' });
  assert.equal(config.youtube.apiKey, 'demo');
  assert.equal(config.llm.apiKey, 'demo');
  assert.notEqual(config.smtp.user, 'me@gmail.com');
  assert.equal(config.emailDryRun, true);
  deps = demoDeps(config);
  await seed(deps);
});

test.after(() => deps.db.close());

test('demo: every seeded run finishes all six steps; the keyword agent plans from the fourth', async () => {
  const runs = (await deps.db.query('SELECT status, steps FROM agent_runs ORDER BY created_at')).rows;
  assert.equal(runs.length, 7);
  for (const [i, r] of runs.entries()) {
    assert.equal(r.status, 'done');
    const steps = JSON.parse(r.steps);
    assert.deepEqual(steps.map(s => s.key), ['plan', 'search', 'contacts', 'score', 'draft', 'send']);
    assert.equal(steps[0].status, i >= 3 ? 'done' : 'skipped');
    if (i >= 3) {
      assert.equal(steps[0].detail.stop_reason, 'finished');
      assert.ok(steps[0].detail.decisions.length > 0);
      assert.ok(steps[1].detail.arms.fixed.units <= steps[1].detail.arms.fixed.budget);
      assert.ok(steps[1].detail.arms.agent.units <= steps[1].detail.arms.agent.budget);
    }
  }
  const changes = (await deps.db.query("SELECT actor, run_id FROM keyword_changes WHERE actor = 'agent'")).rows;
  assert.ok(changes.length > 0 && changes.every(c => c.run_id), 'agent keyword changes name their run');
  const arms = new Set((await deps.db.query('SELECT DISTINCT arm FROM channels')).rows.map(r => r.arm));
  assert.ok(arms.has('fixed') && arms.has('agent'));
});

test('demo: the latest run has an adjacent audience with scored leads, no drafts for them', async () => {
  const r = await deps.db.queryOne('SELECT id, steps FROM agent_runs ORDER BY created_at DESC LIMIT 1');
  const trial = JSON.parse(r.steps)[0].detail.adjacent;
  assert.equal(trial.status, 'searched');
  const result = await require('../adjacent').outcome(deps.db, r.id, trial.keyword);
  assert.ok(result.qualified.length > 0);
  assert.equal(result.scored, result.new);
  assert.equal((await deps.db.queryOne(
    'SELECT count(*) n FROM drafts d JOIN channels c ON d.channel_id=c.id WHERE c.found_run_id=? AND c.found_keyword=?',
    [r.id, trial.keyword])).n, 0);
});

test('demo: only made-up addresses and names', async () => {
  const emails = (await deps.db.query('SELECT to_email FROM emails')).rows.map(r => r.to_email);
  assert.ok(emails.length > 20);
  assert.ok(emails.every(e => e.endsWith('@demo-creators.test')), 'creator emails');
  const mailboxes = (await deps.db.query('SELECT email FROM mailboxes')).rows.map(r => r.email);
  assert.ok(mailboxes.every(e => e.endsWith('@demo-kol.test')));
  const names = (await deps.db.query('SELECT name FROM channels UNION SELECT name FROM deals')).rows.map(r => r.name);
  assert.ok(names.every(n => /^[A-Z][a-z]+ [A-Z][A-Za-z]+ \d{2}$/.test(n)), names.find(n => !/^[A-Z][a-z]+ [A-Z][A-Za-z]+ \d{2}$/.test(n)));
});

test('demo: sends, replies, deals and spend to look at', async () => {
  const st = (await deps.db.query('SELECT status, COUNT(*) AS n FROM emails GROUP BY status')).rows;
  const n = (s) => st.find(x => x.status === s)?.n || 0;
  assert.ok(n('sent') > 0 && n('replied') > 0 && n('draft') > 0);
  const { deals, imports } = await listDeals(deps.db);
  assert.ok(deals.some(d => d.channel_id), 'deals linked to agent creators');
  assert.ok(deals.some(d => d.estimated), 'estimated deals are flagged');
  assert.ok(imports.some(i => i.options?.kind === 'weekly'));
  const spend = (await deps.db.query('SELECT purpose, SUM(cost_usd) AS c FROM llm_ledger GROUP BY purpose')).rows;
  assert.ok(spend.find(s => s.purpose === 'score')?.c > 0);
});

test('demo: health shows the demo login; a new run works without keys', async () => {
  const app = createApp(deps);
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.demo, true);
    assert.equal(health.demo_login.email, deps.config.admin.email);
    const token = deps.auth.issue(deps.config.admin.email);
    const res = await fetch(`${base}/agent/runs`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
    const { id } = await res.json();
    await deps.tasks.idle();
    const run = await (await fetch(`${base}/agent/runs/${id}`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal(run.status, 'done');
    assert.equal(run.steps.find(s => s.key === 'search').status, 'done');
  } finally {
    server.close();
  }
});

test('demo: never logs in to a real Gmail', async () => {
  let tried = false;
  const app = createApp({ ...deps, mailer: { ...deps.mailer, verifyLogin: async () => { tried = true; return { ok: true }; } } });
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const token = deps.auth.issue(deps.config.admin.email);
    const res = await fetch(`${base}/outreach/mailboxes`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'someone@gmail.com', app_password: 'abcd efgh ijkl mnop' }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'DEMO_NO_MAILBOX');
    assert.equal(tried, false);
  } finally {
    server.close();
  }
});
