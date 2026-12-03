#!/usr/bin/env node
/**
 * Import a creator work log (.xlsx) into the ROI board, as one batch.
 *
 *   node scripts/import-deals.js "PK Work Log.xlsx" --market PK \
 *     --month-fix 6:10,7:11,8:11,9:11 --cumulative 3:8-12 --estimate
 *   node scripts/import-deals.js --list
 *   node scripts/import-deals.js --undo <import id>
 *   node scripts/import-deals.js "PK Work Log.xlsx" ... --dry-run   (parse only)
 *
 * --month-fix   written month → real month (the log was written with the
 *               wrong months)
 * --cumulative  row:prefix of a settlement line whose amount is the total
 *               paid so far in its round
 * --drop-over-cny N  remove settled deals costing more than N CNY per user
 *               (with --rate, PKR per 1 CNY; default 41)
 * --estimate    fill deals with no settlement yet with the settled average
 *               (flagged as estimated)
 * --currency    amounts currency (default by market: PK PKR, IN INR, BD BDT)
 * --generated   mark the batch as filled in ahead of the real log; a later
 *               real import of the same market replaces it
 * --db          SQLite file (default: KOL_DB_PATH from .env)
 */
const fs = require('fs');
const path = require('path');

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next == null || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

function pairs(spec, conv) {
  if (!spec || spec === true) return [];
  return String(spec).split(',').map(s => s.trim()).filter(Boolean).map(s => {
    const i = s.indexOf(':');
    return conv(s.slice(0, i), s.slice(i + 1));
  });
}

async function main() {
  const a = args(process.argv.slice(2));
  require('dotenv').config({ quiet: true });
  const { loadConfig } = require('../server/config');
  const { openDb } = require('../server/db');
  const db = openDb(a.db && a.db !== true ? path.resolve(String(a.db)) : loadConfig().dbPath);
  const deals = require('../server/deals');

  if (a.list) {
    const { imports } = await deals.listDeals(db);
    for (const i of imports) console.log(`${i.id}  ${i.created_at}  ${i.kind}  ${i.file_name}  deals=${i.deals} estimated=${i.estimated}`);
    if (!imports.length) console.log('(no imports)');
    return;
  }
  if (a.undo) {
    const ok = await deals.undoImport(db, String(a.undo));
    console.log(ok ? `Undone: ${a.undo}` : `No such import: ${a.undo}`);
    return;
  }

  const file = a._[0];
  if (!file) throw new Error('Usage: node scripts/import-deals.js <file.xlsx> [options]');
  const opts = {
    fileName: path.basename(file),
    buffer: fs.readFileSync(file),
    sheet: a.sheet && a.sheet !== true ? String(a.sheet) : undefined,
    market: a.market && a.market !== true ? String(a.market).toUpperCase() : 'PK',
    monthFix: Object.fromEntries(pairs(a['month-fix'], (k, v) => [parseInt(k, 10), parseInt(v, 10)])),
    cumulative: pairs(a.cumulative, (row, prefix) => ({ row: parseInt(row, 10), startsWith: prefix })),
    estimate: !!a.estimate,
    generated: !!a.generated,
    currency: a.currency && a.currency !== true ? String(a.currency).toUpperCase() : undefined,
    dropOverCny: a['drop-over-cny'] && a['drop-over-cny'] !== true ? Number(a['drop-over-cny']) : null,
    rate: a.rate && a.rate !== true ? Number(a.rate) : undefined,
    today: a.today && a.today !== true ? String(a.today) : new Date().toISOString().slice(0, 10),
  };
  if (a['dry-run']) {
    const { readXlsx } = require('../server/xlsx-lite');
    const di = require('../server/deal-import');
    const sheet = readXlsx(opts.buffer)[0];
    let parsed = di.parseDeals(sheet.rows, opts);
    let dropped = [];
    if (opts.dropOverCny) ({ kept: parsed, dropped } = di.dropOverCostPerUser(parsed, { rate: opts.rate || di.DEFAULT_RATES[opts.currency || di.MARKET_CURRENCY[opts.market]] || 41, maxCny: opts.dropOverCny }));
    let basis = null;
    if (opts.estimate) ({ deals: parsed, basis } = di.estimateMissing(parsed, { today: opts.today }));
    console.log(JSON.stringify({ sheet: sheet.name, deals: parsed.length, estimated: parsed.filter(d => d.estimated).length, dropped, basis }, null, 2));
    return;
  }
  const r = await deals.importDeals(db, opts);
  const linked = await deals.linkDeals(db);
  if (linked) r.linked_later = linked;
  console.log(JSON.stringify(r, null, 2));
}

main().then(() => process.exit(0)).catch((e) => {
  console.error(e.code ? `${e.code}: ${e.message}` : e.message);
  process.exit(1);
});
