/**
 * Creator deals and their ROI.
 *
 * A deal is entered by hand when it is agreed (creator, cooperation APP ID,
 * date, prepay). Each week the app backend's export is imported: per APP ID,
 * the fee payable and the users brought so far. The agent merges the weeks
 * into the deal and recomputes spend, users and cost per user.
 *
 * Deals run by hand before the agent existed come in once from the old work
 * log (importDeals, one undoable batch). Parsing rules live in deal-import.js.
 *
 * Amounts are in the deal's own currency (`currency`); the `_pkr` field names
 * come from the parser and are kept for every currency.
 *
 * Deals the history import left out (over the cost-per-user line) are
 * stored with excluded = 1 and skipped by every read here, so the ROI page
 * shows what it showed before they were kept. Each deal also stores the
 * channel's tier when it was signed (tier_at_signing).
 */
const crypto = require('crypto');
const { readXlsx } = require('./xlsx-lite');
const di = require('./deal-import');
const { priorityOf } = require('./priority');
const { newId, nowIso, fail, parseJson } = require('./util');

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// import_id of deals entered by hand (no import batch behind them).
const MANUAL = 'manual';
const MARKETS = ['PK', 'IN', 'BD'];
const round2 = (n) => Math.round(n * 100) / 100;

/** A .csv (quoted multi-line cells allowed) as the same shape readXlsx gives. */
function readCsv(text) {
  const rows = [];
  let cells = [];
  let cell = '';
  let quoted = false;
  const src = String(text).replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { cells.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      cells.push(cell); cell = '';
      if (cells.some(c => c !== '')) rows.push({ row: rows.length + 1, cells });
      cells = [];
    } else cell += ch;
  }
  cells.push(cell);
  if (cells.some(c => c !== '')) rows.push({ row: rows.length + 1, cells });
  return [{ name: 'csv', rows }];
}

function readTable(buffer, fileName) {
  return /\.csv$/i.test(fileName || '') ? readCsv(buffer.toString('utf8')) : readXlsx(buffer);
}

/**
 * Link a deal to a channel the agent already found: same handle as the
 * channel name, or the @handle in the channel URL.
 */
function matchChannel(deal, channels) {
  const key = deal.handle_key;
  if (!key || key.length < 3) return null;
  for (const c of channels) {
    if (norm(c.name) === key) return c.id;
    const at = /\/@([^/?#]+)/.exec(c.url || '');
    if (at && norm(at[1]) === key) return c.id;
  }
  return null;
}

/** Channels with the tier each one has now (P1 / P2 / P3). */
const allChannels = async (db) => (await db.query(
  `SELECT c.id, c.name, c.url, c.rule_score AS relevance_score, s.status AS llm_status, s.score AS llm_score
   FROM channels c LEFT JOIN scores s ON s.channel_id = c.id`
)).rows.map(c => ({ ...c, tier: priorityOf(c).priority, tier_source: priorityOf(c).priority_source }));
const tierOfChannel = (channels, id) => (id ? channels.find(c => c.id === id)?.tier || null : null);
const tierSourceOf = (channels, id) => (id ? channels.find(c => c.id === id)?.tier_source || null : null);

async function insertWeeks(tx, dealId, weeks) {
  for (const p of weeks) {
    await tx.exec(
      `INSERT INTO deal_weeks (id, deal_id, seq, round, raw, pay_date, amount_pkr, counted, users_cumulative, share_earning, note, estimated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [newId(), dealId, p.seq, p.round || 1, p.raw || null, p.pay_date, p.amount_pkr || 0, p.counted ? 1 : 0,
        p.users_cumulative ?? null, p.share_earning ?? null, p.note || null, p.estimated ? 1 : 0]
    );
  }
}

/**
 * The one-time import of a work log kept by hand before the agent.
 * @param opts { fileName, buffer, sheet?, market, currency?, rate?, monthFix, cumulative,
 *               dropOverCny?, estimate, generated?, today }
 */
async function importDeals(db, opts) {
  const sha = crypto.createHash('sha256').update(opts.buffer).digest('hex');
  const dup = await db.queryOne("SELECT id FROM import_batches WHERE kind = 'deals' AND file_sha256 = ?", [sha]);
  if (dup) {
    const e = fail('ALREADY_IMPORTED', `This file was already imported (batch ${dup.id}); undo that batch first`, 409);
    e.import_id = dup.id;
    throw e;
  }
  const sheets = readXlsx(opts.buffer);
  const sheet = opts.sheet ? sheets.find(s => s.name === opts.sheet) : sheets[0];
  if (!sheet) throw fail('SHEET_NOT_FOUND', `Sheet not found: ${opts.sheet || '(first)'}`);

  const market = opts.market || 'PK';
  const currency = opts.currency || di.MARKET_CURRENCY[market] || 'PKR';
  const rate = opts.rate || di.DEFAULT_RATES[currency] || 41;
  let deals = di.parseDeals(sheet.rows, { market, currency, monthFix: opts.monthFix || {}, cumulative: opts.cumulative || [] });
  const flagged = opts.dropOverCny ? di.dropOverCostPerUser(deals, { rate, maxCny: opts.dropOverCny }).dropped : [];
  let basis = null;
  if (opts.estimate) ({ deals, basis } = di.estimateMissing(deals, { today: opts.today }));

  const channels = await allChannels(db);

  // A real log replaces what was filled in ahead of it for the same market.
  const replaced = [];
  if (!opts.generated) {
    const prev = (await db.query("SELECT id, options FROM import_batches WHERE kind = 'deals'")).rows;
    for (const p of prev) {
      const o = parseJson(p.options, {});
      if (o.generated && (o.market || 'PK') === market) {
        await undoImport(db, p.id);
        replaced.push(p.id);
      }
    }
  }

  const importId = newId();
  let matched = 0;
  const options = {
    market, currency, monthFix: opts.monthFix || {}, cumulative: opts.cumulative || [], estimate: !!opts.estimate, today: opts.today || null,
    cost_flags: flagged.length ? { max_cny: opts.dropOverCny, rate, deals: flagged } : null,
    generated: !!opts.generated,
  };
  await db.transaction(async (tx) => {
    await tx.exec(
      `INSERT INTO import_batches (id, kind, file_name, file_sha256, sheet, rows, estimated, options, estimate_basis, created_at)
       VALUES (?, 'deals', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [importId, opts.fileName || null, sha, sheet.name, deals.length, deals.filter(d => d.estimated).length,
        JSON.stringify(options), basis ? JSON.stringify(basis) : null, nowIso()]
    );
    for (const d of deals) {
      const id = newId();
      const channelId = matchChannel(d, channels);
      if (channelId) matched++;
      const o = di.dealOutcome(d, { rate, target: di.TARGET_CNY });
      await tx.exec(
        `INSERT INTO deals (id, import_id, source_row, market, name, handle_key, app_id, deal_date, deal_status, link,
           currency, prepay_pkr, prepay_note, exposure, paid_pkr, total_cost_pkr, users, share_earning, outcome, estimated,
           estimate_note, channel_id, notes, excluded, excluded_reason, tier_at_signing, priority_source_at_signing, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, importId, d.source_row, d.market, d.name, d.handle_key, d.app_id, d.deal_date, d.deal_status, d.link,
          d.currency || currency, d.prepay_pkr, d.prepay_note, d.exposure, d.paid_pkr, o.total_cost_pkr, d.users, d.share_earning,
          d.dead && !d.payments.length ? 'dead' : null, d.estimated ? 1 : 0, d.estimate_note || null,
          channelId, d.notes, 0, null, tierOfChannel(channels, channelId), tierSourceOf(channels, channelId), nowIso()]
      );
      await insertWeeks(tx, id, d.payments);
    }
  });
  return {
    import_id: importId,
    sheet: sheet.name,
    deals: deals.length,
    estimated: deals.filter(d => d.estimated).length,
    matched,
    dropped: [], flagged,
    replaced,
    basis,
  };
}

/** Remove one import batch and everything it created. */
async function undoImport(db, importId) {
  const imp = await db.queryOne('SELECT id, kind FROM import_batches WHERE id = ?', [importId]);
  if (!imp) return false;
  if (imp.kind === 'weekly') throw fail('WEEKLY_NOT_UNDOABLE', 'A weekly import cannot be undone; import a corrected file to overwrite those weeks');
  if (imp.kind !== 'deals') throw fail('NOT_A_DEAL_IMPORT', 'Not a deal import');
  await db.transaction(async (tx) => {
    await tx.exec('DELETE FROM deal_weeks WHERE deal_id IN (SELECT id FROM deals WHERE import_id = ?)', [importId]);
    await tx.exec('DELETE FROM deals WHERE import_id = ?', [importId]);
    await tx.exec('DELETE FROM import_batches WHERE id = ?', [importId]);
  });
  return true;
}

/** Deals with their weekly settlements, plus the import batches. */
async function listDeals(db) {
  const imports = (await db.query(
    `SELECT id, kind, file_name, sheet, rows AS deals, estimated, options, estimate_basis, created_at
     FROM import_batches WHERE kind IN ('deals', 'weekly') ORDER BY created_at DESC`
  )).rows.map(i => ({ ...i, options: { ...(parseJson(i.options, {}) || {}), ...(i.kind === 'weekly' ? { kind: 'weekly' } : {}) }, estimate_basis: parseJson(i.estimate_basis, null) }));
  const deals = (await db.query(
    `SELECT d.*, (SELECT cash_delta FROM placements WHERE deal_id=d.id) cash_delta,c.name AS matched_channel, c.url AS matched_url,
            s.status AS m_llm_status, s.score AS m_llm_score, c.rule_score AS m_relevance_score
     FROM deals d
     LEFT JOIN channels c ON c.id = d.channel_id
     LEFT JOIN scores s ON s.channel_id = d.channel_id
     WHERE d.excluded = 0
     ORDER BY d.deal_date, d.source_row`
  )).rows;
  const weeks = (await db.query('SELECT w.* FROM deal_weeks w JOIN deals d ON d.id = w.deal_id WHERE d.excluded = 0 ORDER BY w.deal_id, w.seq')).rows;
  const byDeal = new Map();
  for (const p of weeks) {
    const list = byDeal.get(p.deal_id) || [];
    list.push({ ...p, counted: !!p.counted, estimated: !!p.estimated });
    byDeal.set(p.deal_id, list);
  }
  return {
    imports,
    deals: deals.map(({ m_llm_status: llmStatus, m_llm_score: llmScore, m_relevance_score: relevance, ...d }) => ({
      ...d,
      // The AI priority of the matched channel, to check P1/P2/P3 against real cost.
      matched_priority: d.matched_channel
        ? priorityOf({ llm_status: llmStatus, llm_score: llmScore, relevance_score: relevance }).priority
        : null,
      estimated: !!d.estimated,
      payments: byDeal.get(d.id) || [],
    })),
  };
}

/** Link deals that have no channel yet to ones found since the import. */
async function linkDeals(db) {
  const channels = await allChannels(db);
  const open = (await db.query('SELECT id, handle_key FROM deals WHERE channel_id IS NULL AND excluded = 0')).rows;
  let linked = 0;
  for (const d of open) {
    const id = matchChannel(d, channels);
    if (!id) continue;
    // Linked after signing: the tier now is the closest record there is.
    await db.exec(
      `UPDATE deals SET channel_id = ?, tier_at_signing = COALESCE(tier_at_signing, ?),
         priority_source_at_signing = COALESCE(priority_source_at_signing, ?) WHERE id = ?`,
      [id, tierOfChannel(channels, id), tierSourceOf(channels, id), d.id]
    );
    linked++;
  }
  return linked;
}

/** Recompute a deal's spend, users and flags from its weeks. */
async function recompute(db, dealId) {
  const deal = await db.queryOne('SELECT * FROM deals WHERE id = ?', [dealId]);
  if (!deal) return null;
  const pays = (await db.query('SELECT * FROM deal_weeks WHERE deal_id = ? ORDER BY seq', [dealId])).rows
    .map(p => ({ ...p, counted: !!p.counted, estimated: !!p.estimated }));
  const paid = round2(pays.filter(p => p.counted).reduce((a, p) => a + (p.amount_pkr || 0), 0));
  const users = di.usersOf(pays);
  // Only the prepay can still be an estimate once real weeks are in.
  const prepayEstimated = /prepay: average/.test(deal.estimate_note || '');
  const estimated = pays.some(p => p.estimated) || prepayEstimated;
  const note = pays.some(p => p.estimated) ? deal.estimate_note : prepayEstimated ? 'prepay: average' : null;
  await db.exec(
    'UPDATE deals SET paid_pkr = ?, users = ?, share_earning = ?, total_cost_pkr = ?, estimated = ?, estimate_note = ? WHERE id = ?',
    [paid, users, di.shareOf(pays), round2((deal.prepay_pkr || 0) + paid), estimated ? 1 : 0, note, dealId]
  );
  return { paid, users };
}

async function appIdTaken(db, appId, exceptId = null) {
  const rows = (await db.query('SELECT id, name, app_id FROM deals WHERE app_id IS NOT NULL AND excluded = 0')).rows;
  return rows.find(d => d.id !== exceptId && di.normAppId(d.app_id) === di.normAppId(appId)) || null;
}

function cleanPrepay(v) {
  if (v === '' || v == null) return 0;
  const n = Number(v);
  if (!(n >= 0 && n < 1e9)) throw fail('BAD_PREPAY', 'Prepay must be a positive number');
  return round2(n);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A deal entered by hand when it is agreed. */
async function createDeal(db, { channelId, appId, dealDate, prepay }) {
  const c = await db.queryOne(
    `SELECT c.id, c.name, c.url, c.country, c.rule_score AS relevance_score, s.status AS llm_status, s.score AS llm_score
     FROM channels c LEFT JOIN scores s ON s.channel_id = c.id WHERE c.id = ?`, [channelId]);
  if (!c) throw fail('CREATOR_NOT_FOUND', 'Creator not found', 404);
  const app = String(appId || '').trim();
  if (!app) throw fail('APP_ID_REQUIRED', 'Enter the cooperation APP ID');
  const taken = await appIdTaken(db, app);
  if (taken) throw fail('APP_ID_TAKEN', `APP ID ${app} is already used by ${taken.name}`, 409);
  const date = DATE.test(String(dealDate || '')) ? dealDate : new Date().toISOString().slice(0, 10);
  const amount = cleanPrepay(prepay);
  const market = MARKETS.includes(c.country) ? c.country : 'PK';
  const id = newId();
  await db.exec(
    `INSERT INTO deals (id, import_id, market, name, handle_key, app_id, deal_date, link, currency,
       prepay_pkr, paid_pkr, total_cost_pkr, users, estimated, channel_id, tier_at_signing, priority_source_at_signing, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0, ?, ?, ?, ?)`,
    [id, MANUAL, market, c.name, di.handleKey(c.name), app, date, c.url, di.MARKET_CURRENCY[market],
      amount, amount, c.id, priorityOf(c).priority, priorityOf(c).priority_source, nowIso()]
  );
  return { id };
}

/** Fix a deal's APP ID, date or prepay (any deal, imported or manual). */
async function updateDeal(db, dealId, { appId, dealDate, prepay }) {
  const deal = await db.queryOne('SELECT * FROM deals WHERE id = ?', [dealId]);
  if (!deal) throw fail('DEAL_NOT_FOUND', 'Deal not found', 404);
  const set = {};
  if (appId !== undefined) {
    const app = String(appId || '').trim();
    if (!app) throw fail('APP_ID_REQUIRED', 'Enter the cooperation APP ID');
    const taken = await appIdTaken(db, app, dealId);
    if (taken) throw fail('APP_ID_TAKEN', `APP ID ${app} is already used by ${taken.name}`, 409);
    set.app_id = app;
  }
  if (dealDate !== undefined) {
    if (!DATE.test(String(dealDate))) throw fail('BAD_DATE', 'Bad date');
    set.deal_date = dealDate;
  }
  if (prepay !== undefined) {
    set.prepay_pkr = cleanPrepay(prepay);
    // A typed prepay is a real one.
    if (/prepay: average/.test(deal.estimate_note || '')) {
      set.estimate_note = String(deal.estimate_note).replace(/;?\s*prepay: average/, '').trim() || null;
    }
  }
  const keys = Object.keys(set);
  if (keys.length) {
    await db.exec(`UPDATE deals SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map(k => set[k]), dealId]);
  }
  await recompute(db, dealId);
  return { ok: true };
}

/** Only deals entered by hand can be deleted; imported ones go with their batch. */
async function deleteDeal(db, dealId) {
  const deal = await db.queryOne('SELECT import_id FROM deals WHERE id = ?', [dealId]);
  if (!deal) throw fail('DEAL_NOT_FOUND', 'Deal not found', 404);
  if (deal.import_id !== MANUAL) throw fail('DEAL_IMPORTED', 'This deal came from an import; undo its batch instead');
  await db.transaction(async (tx) => {
    await tx.exec('DELETE FROM deal_weeks WHERE deal_id = ?', [dealId]);
    await tx.exec('DELETE FROM deals WHERE id = ?', [dealId]);
  });
  return { ok: true };
}

/**
 * The weekly export from the app backend. With apply=false only reports
 * what would change (the preview); with apply=true merges the weeks into the
 * matched deals, recomputes them and records the batch. The same week
 * imported again overwrites, it is never counted twice.
 */
async function importWeekly(db, options) {
  return options.apply ? db.transaction(tx=>mergeWeekly(tx,options)) : mergeWeekly(db,options);
}

async function mergeWeekly(db, { fileName, buffer, apply = false }) {
  const sha = crypto.createHash('sha256').update(buffer).digest('hex');
  const sheets = readTable(buffer, fileName);
  const sheet = sheets.find(s => s.rows.length > 1) || sheets[0];
  if (!sheet) throw fail('EMPTY_FILE', 'The file has no rows');
  const parsed = di.parseWeekly(sheet.rows);
  if (!parsed.columns || parsed.columns.app_id < 0) throw fail('NO_APP_ID_COLUMN', 'No APP ID column found in the first row');
  if (parsed.columns.weeks < 0) throw fail('NO_WEEKS_COLUMN', 'No weekly settlement column found');

  const deals = (await db.query('SELECT id, name, app_id, deal_date, currency FROM deals WHERE app_id IS NOT NULL AND excluded = 0')).rows;
  // A restored high-CPA deal may share an ID with a later manual entry.
  // Keep the weekly row unmatched until its owner can be distinguished.
  const byApp = new Map();
  for (const deal of deals) {
    const key = di.normAppId(deal.app_id);
    byApp.set(key,byApp.has(key) ? null : deal);
  }
  const unmatched = new Set();
  const plan = new Map(); // deal id -> { deal, list, added, updated }
  let emptyRows = 0;

  const seen = new Set(db.raw.prepare('SELECT deal_id FROM weekly_revisions WHERE file_hash=?').all(sha).map(r=>r.deal_id));
  for (const row of parsed.rows) {
    const deal = byApp.get(row.app_id);
    if (!deal) { unmatched.add(row.shown || row.app_id); continue; }
    if (seen.has(deal.id)) continue;
    const { payments } = di.parsePayments(row.text, { dealDate: deal.deal_date });
    if (!payments.length) { emptyRows++; continue; }
    let cur = plan.get(deal.id);
    if (!cur) {
      const existing = (await db.query('SELECT * FROM deal_weeks WHERE deal_id = ? ORDER BY seq', [deal.id])).rows
        .map(p => ({ ...p, counted: !!p.counted, estimated: !!p.estimated }));
      cur = { deal, before: existing, list: existing, added: 0, updated: 0 };
    }
    const m = di.mergeWeeks(cur.list, payments);
    plan.set(deal.id, { deal, before:cur.before, list: m.list, added: cur.added + m.added, updated: cur.updated + m.updated });
  }

  const matched = [...plan.values()].map(({ deal, list, added, updated }) => ({
    deal_id: deal.id,
    name: deal.name,
    app_id: deal.app_id,
    currency: deal.currency,
    weeks: list.length,
    added,
    updated,
    users: di.usersOf(list),
    paid: round2(list.filter(p => p.counted).reduce((a, p) => a + p.amount_pkr, 0)),
  }));
  const report = {
    sheet: sheet.name,
    rows: parsed.rows.length,
    matched,
    unmatched: [...unmatched],
    skipped: parsed.no_app_id + emptyRows,
  };
  if (!apply) return report;

  const importId = newId();
  if (!plan.size && seen.size) return {...report,replayed:true};
  await db.transaction(async (tx) => {
    const revision = tx.raw.prepare('INSERT INTO weekly_revisions(deal_id,file_hash,before_json,after_json,at) VALUES(?,?,?,?,?)');
    for (const { deal, before, list } of plan.values()) {
      revision.run(deal.id,sha,JSON.stringify(before),JSON.stringify(list),nowIso());
      await tx.exec('DELETE FROM deal_weeks WHERE deal_id = ?', [deal.id]);
      await insertWeeks(tx, deal.id, list.map(p => ({ ...p, estimated: false })));
    }
    await tx.exec(
      `INSERT INTO import_batches (id, kind, file_name, file_sha256, sheet, rows, estimated, options, created_at)
       VALUES (?, 'weekly', ?, ?, ?, ?, 0, ?, ?)`,
      [importId, fileName || null, sha, sheet.name, matched.length,
        JSON.stringify({ weeks_added: matched.reduce((a, m) => a + m.added, 0), weeks_updated: matched.reduce((a, m) => a + m.updated, 0), unmatched: report.unmatched }),
        nowIso()]
    );
    for (const id of plan.keys()) await recompute(tx, id);
    for (const { market } of tx.raw.prepare('SELECT DISTINCT market FROM placements WHERE deal_id IS NOT NULL AND (settled_at IS NULL OR settled_week IS NOT NULL OR cash_delta<>0) UNION SELECT market FROM cash_payments').all()) {
      await require('./cost-policy').cycle(tx, market);
    }
  });
  return { ...report, import_id: importId };
}

module.exports = {
  MANUAL, importDeals, undoImport, listDeals, matchChannel, linkDeals,
  createDeal, updateDeal, deleteDeal, importWeekly, recompute, readCsv,
};
