/**
 * The creator list (KOL database page) and the paste-import of a creator
 * sheet copied from Excel / Google Sheets.
 */
const express = require('express');
const { handle } = require('./http');
const { fail } = require('../util');
const kolImport = require('../kol-import');
const { commitImport } = require('../kol-import-store');

const MAX_ROWS = 5000;

function resolveMapping(headers, mapping) {
  if (!mapping || typeof mapping !== 'object') return kolImport.autoMapHeaders(headers);
  const valid = new Set(kolImport.FIELDS.map(f => f.key));
  const out = {};
  for (const [i, key] of Object.entries(mapping)) {
    const idx = parseInt(i, 10);
    if (Number.isInteger(idx) && idx >= 0 && idx < headers.length && valid.has(key)) out[idx] = key;
  }
  return out;
}

function importOptions(body) {
  const pick = (v, allowed) => (allowed.includes(v) ? v : null);
  return {
    defaultPlatform: 'youtube',
    defaultCurrency: pick(body.default_currency, ['PKR', 'INR', 'BDT', 'USD', 'CNY']),
    defaultCountry: pick(body.default_country, ['PK', 'IN', 'BD']),
  };
}

function parsePaste(body) {
  const { headers, rows } = kolImport.parseTable(body?.text);
  if (!headers.length) throw fail('EMPTY', 'Nothing to import: paste a table with a header row');
  if (rows.length > MAX_ROWS) throw fail('TOO_MANY_ROWS', `Too many rows (${rows.length}); split into batches of ${MAX_ROWS}`);
  const mapping = resolveMapping(headers, body?.mapping);
  return { headers, rows, mapping, records: kolImport.buildRecords(rows, mapping, headers, importOptions(body || {})) };
}

module.exports = function creatorRoutes({ db }) {
  const r = express.Router();

  // Parse + auto-map, nothing written.
  r.post('/import/preview', handle(async (req) => {
    const { headers, rows, mapping, records } = parsePaste(req.body);
    return {
      headers,
      examples: headers.map((_, i) => (rows.find(x => x[i]) || [])[i] || ''),
      mapping,
      fields: kolImport.FIELDS.map(({ key, group, label }) => ({ key, group, label })),
      summary: kolImport.summarize(records),
      sample: records.slice(0, 50),
      problems: records.filter(x => x.errors.length || x.warnings.length).slice(0, 100)
        .map(x => ({ row: x.rowIndex + 2, errors: x.errors, warnings: x.warnings })),
    };
  }));

  r.post('/import/commit', handle(async (req) => {
    const { mapping, records } = parsePaste(req.body);
    return commitImport(db, { records, mapping });
  }));

  r.get('/imports', handle(async () => ({
    imports: (await db.query("SELECT id, rows, options, created_at FROM import_batches WHERE kind = 'paste' ORDER BY created_at DESC")).rows,
  })));

  return r;
};
