#!/usr/bin/env node
/**
 * Infer, per country mailbox (PK / IN / BD), the period whose reply data is
 * taken as complete, and (with --write) store it as the 'reply_completeness'
 * setting that reply rates and R1 read (server/reply-completeness.js).
 *
 *   node scripts/reply-completeness.js --db data/kol-agent.db            (print only)
 *   node scripts/reply-completeness.js --db data/kol-agent.db --write    (backup, then store)
 *
 * THIS IS AN ASSUMPTION, NOT A CHECK. The history has no record of when its
 * inboxes were read, so the period is inferred from the reply data itself:
 * for each mailbox, the single change point in the 7-day reply indicator of
 * first emails (likelihood ratio, at a day boundary, at least 20 emails each
 * side), with a permutation p-value. Taken as "replies stopped being read
 * completely from here". A real drop in replies would look the same: the
 * period is to be replaced once the inboxes are read again.
 *   p < 0.05  complete = [first email, change point)
 *   else      complete = [first email, earliest significant change point of
 *             the other mailboxes), the conservative choice
 *
 * Prints totals only (no creator). Stored in the database, not in git.
 */
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DAY = 86400000;
const WINDOW = 7;
const MIN_SIDE = 20;
const PERMUTATIONS = 2000;

function args(argv) {
  const a = { db: null, write: false };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--db') a.db = argv[++i];
    else if (argv[i] === '--write') a.write = true;
    else throw new Error(`Unknown option ${argv[i]}`);
  }
  if (!a.db) throw new Error('Usage: node scripts/reply-completeness.js --db <file> [--write]');
  return a;
}

const ms = (s) => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(String(s)) ? s : `${String(s).replace(' ', 'T')}Z`);
const ll = (k, n) => (n ? (k ? k * Math.log(k / n) : 0) + (n - k ? (n - k) * Math.log((n - k) / n) : 0) : 0);

/** The best single change point of a 0/1 series in time, and its permutation p-value. */
function changePoint(xs, { seed = 20261208, permutations = PERMUTATIONS } = {}) {
  const n = xs.length;
  const k = xs.reduce((s, x) => s + x.y, 0);
  const base = ll(k, n);
  const cuts = [...new Set(xs.map(x => new Date(x.t).toISOString().slice(0, 10)))].map(d => [d, Date.parse(`${d}T00:00:00Z`)]);
  const stat = (ys) => {
    let best = null;
    for (const [d, cut] of cuts) {
      let na = 0;
      let ka = 0;
      xs.forEach((x, j) => { if (x.t < cut) { na++; ka += ys[j]; } });
      if (na < MIN_SIDE || n - na < MIN_SIDE) continue;
      const g = 2 * (ll(ka, na) + ll(k - ka, n - na) - base);
      if (!best || g > best.g) best = { day: d, g, before: [ka, na], after: [k - ka, n - na] };
    }
    return best;
  };
  const best = stat(xs.map(x => x.y));
  if (!best) return null;
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  let ge = 0;
  for (let i = 0; i < permutations; i++) {
    const ys = xs.map(x => x.y);
    for (let j = ys.length - 1; j > 0; j--) { const r = Math.floor(rnd() * (j + 1)); [ys[j], ys[r]] = [ys[r], ys[j]]; }
    if ((stat(ys)?.g ?? 0) >= best.g) ge++;
  }
  return { ...best, p: (ge + 1) / (permutations + 1) };
}

function infer(raw) {
  const rows = raw.prepare(
    'SELECT e.channel_id, e.sent_at, e.reply_at, c.country FROM emails e JOIN channels c ON c.id = e.channel_id WHERE e.sent_at IS NOT NULL ORDER BY e.sent_at'
  ).all();
  const end = Math.max(...rows.map(r => ms(r.sent_at)), ...rows.filter(r => r.reply_at).map(r => ms(r.reply_at)));
  const seen = new Set();
  const first = rows.filter(r => !seen.has(r.channel_id) && seen.add(r.channel_id));
  const out = {};
  for (const m of ['PK', 'IN', 'BD']) {
    const xs = first.filter(r => r.country === m && ms(r.sent_at) + WINDOW * DAY <= end)
      .map(r => ({ t: ms(r.sent_at), y: r.reply_at && ms(r.reply_at) - ms(r.sent_at) <= WINDOW * DAY ? 1 : 0 }));
    out[m] = { n: xs.length, first: xs.length ? new Date(xs[0].t).toISOString().slice(0, 10) : null, cp: xs.length >= 2 * MIN_SIDE ? changePoint(xs) : null };
  }
  const significant = Object.values(out).filter(o => o.cp && o.cp.p < 0.05).map(o => o.cp.day).sort();
  for (const [m, o] of Object.entries(out)) {
    if (!o.first) { o.complete = []; o.note = 'no emails'; continue; }
    if (o.cp && o.cp.p < 0.05) {
      o.complete = [{ from: o.first, to: o.cp.day }];
      o.note = `change point ${o.cp.day}: ${o.cp.before[0]}/${o.cp.before[1]} replied before, ${o.cp.after[0]}/${o.cp.after[1]} from it (permutation p ${o.cp.p < 0.001 ? "< 0.001" : o.cp.p.toFixed(3)})`;
    } else if (significant.length) {
      o.complete = [{ from: o.first, to: significant[0] }];
      o.note = `no significant change point${o.cp ? ` (best ${o.cp.day}, p ${o.cp.p.toFixed(3)})` : ''}: cut at the earliest other mailbox's, ${significant[0]}`;
    } else {
      o.complete = [];
      o.note = 'no significant change point anywhere: nothing declared';
    }
  }
  return { out, end: new Date(end).toISOString() };
}

function main() {
  const a = args(process.argv);
  const file = path.resolve(a.db);
  const raw = new Database(file, { readonly: !a.write });
  const { out, end } = infer(raw);
  console.log(`replies stored up to ${end}`);
  for (const [m, o] of Object.entries(out)) {
    console.log(`${m}: ${o.n} first emails with a full ${WINDOW}-day window; complete ${o.complete.map(p => `[${p.from}, ${p.to})`).join(' ') || 'none'} — ${o.note}`);
  }
  if (!a.write) { raw.close(); return; }
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15);
  const bk = path.join(path.dirname(file), 'backups', `${path.basename(file, '.db')}-pre-reply-completeness-${stamp}.db`);
  fs.mkdirSync(path.dirname(bk), { recursive: true });
  raw.exec(`VACUUM INTO '${bk.replace(/'/g, "''")}'`);
  const now = new Date().toISOString();
  const value = {
    assumption: true,
    basis: 'Inferred from the reply data (per-mailbox change point in the 7-day reply rate of first emails), not verified against the inboxes: the history has no record of when they were read. Replace once the inboxes are read again.',
    decided_at: now,
    mailboxes: Object.fromEntries(Object.entries(out).map(([m, o]) => [m, { complete: o.complete, note: o.note }])),
  };
  raw.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('reply_completeness', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(JSON.stringify(value), now);
  raw.close();
  console.log(`backup ${path.basename(bk)}; stored setting reply_completeness`);
}

if (require.main === module) {
  try { main(); } catch (e) { console.error('FAILED', e.message); process.exit(1); }
}

module.exports = { changePoint, infer };
