#!/usr/bin/env node
/**
 * Run the current draft checks (lintDraft, contact, shared mailbox) on the
 * drafts of one market that nobody has reviewed yet, and say why any is held
 * back. No model calls, sends nothing.
 *
 *   node scripts/recheck-drafts.js --db data/kol-agent.db --market IN
 *   node scripts/recheck-drafts.js --db data/kol-agent.db --market IN --apply
 *
 * --apply stores the result with each draft, so a held-back one shows its
 * reason on the page and is not scheduled. Drafts are printed by name: do
 * not put the output in the repository.
 */
const { openDb } = require('../server/db');
const o = require('../server/outreach-email');
const out = require('../server/outreach');

async function main() {
  const v = (k) => { const i = process.argv.indexOf(k); return i < 0 ? null : process.argv[i + 1]; };
  const file = v('--db');
  const market = v('--market');
  if (!file || !o.MARKETS.includes(market)) throw new Error('Usage: --db <file> --market <PK|IN|BD> [--apply]');
  const db = openDb(file, { migrate: false });
  try {
    const settings = { ...(await out.getOutreachSettings(db)), require_review_by_market: {} };
    const sent = await out.sentAddresses(db);
    let held = 0;
    for (const d of await out.recheckDrafts(db, market)) {
      const why = [...d.issues, ...out.draftBlocks(settings, d), ...(sent.has(String(d.to_email).trim().toLowerCase()) ? ['already_emailed'] : [])];
      if (why.length) held++;
      const bad = o.unverifiedTitles(d.text, d.recent_titles);
      console.log(`${why.length ? 'HELD' : 'ok  '} ${d.name} | quoted: ${o.quotedTitles(d.text).length} | titles known: ${d.recent_titles.length}${why.length ? ` | ${why.join(', ')}` : ''}${bad.length ? ` | not found: ${bad.join(' / ')}` : ''}`);
      if (process.argv.includes('--apply')) await out.setDraftState(db, d.channel_id, { issues: JSON.stringify(d.issues) });
    }
    console.log(`held back: ${held}`);
  } finally {
    db.close();
  }
}

main().catch(e => { console.error(e.message); process.exit(1); });
