#!/usr/bin/env node
/**
 * Put a market's own contact (settings page, "contact per country") into its
 * unsent drafts. No model calls: the signature block is replaced and
 * "WhatsApp or Telegram" names only the chats that are set; every other
 * character stays. Reviewed marks are kept. Stop the server first.
 *
 *   node scripts/update-draft-contacts.js --db data/kol-agent.db --market IN --report migration/out.md
 *   node scripts/update-draft-contacts.js --db data/kol-agent.db --market IN --report migration/out.md --apply
 *
 * Without --apply nothing is written. --apply backs the database up first,
 * and writes all drafts or, if any cannot be changed safely, none. The report
 * holds real drafts: keep it in migration/ (git-ignored).
 */
const fs = require('fs');
const path = require('path');
const { openDb } = require('../server/db');
const o = require('../server/outreach-email');
const { getOutreachSettings } = require('../server/outreach');
const { nowIso } = require('../server/util');

function args(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--db') out.db = argv[++i];
    else if (argv[i] === '--market') out.market = argv[++i];
    else if (argv[i] === '--report') out.report = argv[++i];
    else if (argv[i] === '--apply') out.apply = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  if (!out.db || !o.MARKETS.includes(out.market)) throw new Error('Usage: --db <file> --market <PK|IN|BD> [--report <file>] [--apply]');
  return out;
}

async function main() {
  const a = args(process.argv);
  const db = openDb(a.db, { migrate: false });
  try {
    const settings = await getOutreachSettings(db);
    if (!settings.contacts_by_market[a.market]) throw new Error(`${a.market} has no contact of its own in the settings`);
    const brief = o.briefForMarket(settings.brief, settings.contacts_by_market, a.market);
    const rows = (await db.query(
      "SELECT e.id, e.subject, e.body, c.name, c.country FROM emails e JOIN channels c ON c.id = e.channel_id WHERE e.status = 'draft' ORDER BY e.created_at, e.id"
    )).rows.filter(r => o.marketOf(r.country) === a.market);
    const changed = [];
    const failed = [];
    for (const r of rows) {
      try {
        const body = o.replaceContact(r.body, brief);
        if (o.wrongContact(body, settings.brief, settings.contacts_by_market, a.market)) throw new Error('another contact is still in the text');
        if (body !== r.body) changed.push({ ...r, after: body });
      } catch (e) {
        failed.push(`${r.name}: ${e.message}`);
      }
    }
    console.log(JSON.stringify({ market: a.market, drafts: rows.length, to_change: changed.length, failed }));
    if (a.report) {
      fs.writeFileSync(a.report, changed.map((r, i) => `## ${i + 1}. ${r.name}\n\n主题：${r.subject}\n\n改前：\n\n\`\`\`\n${r.body}\n\`\`\`\n\n改后：\n\n\`\`\`\n${r.after}\n\`\`\`\n`).join('\n'));
    }
    if (failed.length) process.exitCode = 2;
    if (!a.apply || failed.length || !changed.length) return;
    const dir = path.join(path.dirname(a.db), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const backup = path.join(dir, `kol-agent-pre-contacts-${a.market}-${nowIso().replace(/[-:]/g, '').slice(0, 15)}.db`);
    db.raw.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
    const upd = db.raw.prepare("UPDATE emails SET body = ?, updated_at = ? WHERE id = ? AND status = 'draft' AND body = ?");
    db.raw.transaction(() => {
      for (const r of changed) if (upd.run(r.after, nowIso(), r.id, r.body).changes !== 1) throw new Error(`${r.name}: the draft changed meanwhile`);
    })();
    console.log(JSON.stringify({ applied: changed.length, backup }));
  } finally {
    db.close();
  }
}

main().catch(e => { console.error(e.message); process.exit(1); });
