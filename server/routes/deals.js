/**
 * ROI: deals entered by hand, the weekly backend export, the one-time
 * history import batches, and the exchange rates. The pay-off line
 * (¥20 per user) is fixed in deal-import.js and cannot be changed here.
 */
const express = require('express');
const { handle } = require('./http');
const { fail } = require('../util');
const deals = require('../deals');
const di = require('../deal-import');
const { getSetting, setSetting } = require('../settings');
const fx = require('../fx');

const RATE_CURRENCIES = ['PKR', 'INR', 'BDT'];

async function getRoiSettings(db) {
  // Units of each local currency per 1 CNY.
  const rates = await fx.currentRates(db);
  return { rates, cny_rate: rates.PKR, target_cny: di.TARGET_CNY };
}

module.exports = function dealRoutes({ db }) {
  const r = express.Router();
  const withFeedback = fn => db.transaction(async tx => {
    const result = await fn(tx);
    for (const { market } of tx.raw.prepare('SELECT DISTINCT market FROM placements WHERE deal_id IS NOT NULL AND (settled_at IS NULL OR settled_week IS NOT NULL) UNION SELECT market FROM cash_payments').all()) {
      await require('../cost-policy').cycle(tx, market);
    }
    return result;
  });

  r.get('/', handle(async () => ({ ...(await deals.listDeals(db)), settings: await getRoiSettings(db) })));

  r.put('/settings', handle(async (req) => {
    const b = req.body || {};
    if (b.target_cny !== undefined) throw fail('TARGET_FIXED', 'The pay-off line is fixed');
    const cur = (await getSetting(db, 'roi', {})) || {};
    const before = (await getRoiSettings(db)).rates;
    const rates = { ...(cur.rates || {}) };
    const incoming = { ...(b.rates && typeof b.rates === 'object' ? b.rates : {}), ...(b.cny_rate !== undefined ? { PKR: b.cny_rate } : {}) };
    for (const [c, v] of Object.entries(incoming)) {
      const n = Number(v);
      if (!RATE_CURRENCIES.includes(c) || !(n > 0 && n < 10000)) throw fail('BAD_RATE', `Bad rate for ${c}`);
      rates[c] = n;
    }
    await db.transaction(async (tx) => {
      await setSetting(tx, 'roi', { ...cur, rates });
      // A new rate applies from today on; earlier weeks keep theirs.
      for (const [c, n] of Object.entries(rates)) if (before[c] !== n) await fx.recordRate(tx, c, n, { note: 'changed in settings' });
    });
    return getRoiSettings(db);
  }));

  // A deal entered by hand when it is agreed: creator, APP ID, date, prepay.
  r.post('/', handle(async (req) => {
    const b = req.body || {};
    return deals.createDeal(db, { channelId: b.channel_id, appId: b.app_id, dealDate: b.deal_date, prepay: b.prepay });
  }));

  // Weekly export from the app backend (base64 .xlsx / .csv). apply=false
  // is the preview; apply=true merges the weeks and recomputes.
  r.post('/weekly', handle(async (req) => {
    const b = req.body || {};
    if (!b.data) throw fail('NO_FILE', 'No file');
    const buffer = Buffer.from(String(b.data), 'base64');
    return deals.importWeekly(db, { fileName: b.file_name, buffer, apply: !!b.apply });
  }));

  // Link deals with no channel to channels found since.
  r.post('/link', handle(async () => ({ linked: await deals.linkDeals(db) })));

  r.delete('/imports/:id', handle(async (req) => {
    if (!(await withFeedback(tx => deals.undoImport(tx, req.params.id)))) throw fail('IMPORT_NOT_FOUND', 'Import not found', 404);
    return { ok: true };
  }));

  r.put('/:id', handle(async (req) => {
    const b = req.body || {};
    return withFeedback(tx => deals.updateDeal(tx, req.params.id, { appId: b.app_id, dealDate: b.deal_date, prepay: b.prepay }));
  }));

  r.delete('/:id', handle(async (req) => withFeedback(tx => deals.deleteDeal(tx, req.params.id))));

  return r;
};

module.exports.getRoiSettings = getRoiSettings;
