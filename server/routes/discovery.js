/**
 * Discovery: search YouTube by hand for the three markets, review the
 * results with the LLM, and translate them for checking.
 */
const express = require('express');
const { handle } = require('./http');
const { fail } = require('../util');
const ch = require('../channels');
const work = require('../channel-work');
const priority = require('../priority');
const { KEYWORD_PRESETS } = require('../offerwall-fit');
const { searchChannels, splitKeywords, estimateSearchQuota } = require('../youtube-discovery');

const MARKETS = ['PK', 'IN', 'BD'];
const REVIEW_MAX = 200;

function searchSummary(results, llm) {
  const reviewed = results.filter(r => r.llm_status === 'done');
  const tokIn = reviewed.reduce((a, r) => a + (r.llm_input_tokens || 0), 0);
  const tokOut = reviewed.reduce((a, r) => a + (r.llm_output_tokens || 0), 0);
  const model = reviewed.find(r => r.llm_model)?.llm_model || null;
  const contacts = { whatsapp: 0, email: 0, phone: 0, dm: 0, none: 0, unchecked: 0 };
  for (const r of results) {
    if (!r.contacts) contacts.unchecked++;
    else contacts[r.contacts.primary?.channel || 'none'] = (contacts[r.contacts.primary?.channel || 'none'] || 0) + 1;
  }
  return {
    priorities: priority.summarizePriorities(results),
    contacts,
    review: {
      reviewed: reviewed.length,
      pending: results.filter(r => r.llm_status === 'pending').length,
      errors: results.filter(r => r.llm_status === 'error').length,
      translating: results.filter(r => r.evidence_zh_status === 'pending').length,
      model,
      input_tokens: tokIn,
      output_tokens: tokOut,
      cost_usd: model ? llm.costUsd(model, tokIn, tokOut) : 0,
    },
  };
}

module.exports = function discoveryRoutes(deps) {
  const { db, youtube, llm, tasks, quota } = deps;
  const r = express.Router();

  async function loadSearch(id) {
    const s = ch.searchRow(await db.queryOne('SELECT * FROM searches WHERE id = ?', [id]));
    if (!s) throw fail('SEARCH_NOT_FOUND', 'Search not found', 404);
    return s;
  }

  r.get('/presets', handle(async () => ({
    markets: MARKETS,
    keyword_presets: KEYWORD_PRESETS,
    quota: quota.status(),
    youtube: youtube.isConfigured(),
    llm: llm.isConfigured(),
  })));

  r.get('/searches', handle(async () => ({
    searches: (await db.query('SELECT * FROM searches ORDER BY created_at DESC LIMIT 30')).rows.map(ch.searchRow),
  })));

  r.post('/searches', handle(async (req) => {
    if (!youtube.isConfigured()) throw fail('YOUTUBE_NOT_CONFIGURED', 'YOUTUBE_API_KEY not configured');
    const keywords = splitKeywords(req.body?.keywords);
    if (!keywords.length) throw fail('NO_KEYWORDS', 'Enter at least one keyword');
    const markets = (Array.isArray(req.body?.markets) ? req.body.markets : []).filter(m => MARKETS.includes(m));
    if (!markets.length) throw fail('NO_MARKET', 'Pick at least one market');
    const minSubscribers = Math.max(0, parseInt(req.body?.min_subscribers, 10) || 1000);
    const strictCountry = req.body?.strict_country !== false;
    const estimate = estimateSearchQuota(keywords, markets);
    if (quota.status().remaining < estimate) {
      throw fail('QUOTA_LOW', `This search needs about ${estimate} quota units; ${quota.status().remaining} left today`);
    }
    const id = await ch.createSearch(db, { source: 'manual', markets, keywords });
    tasks.run(`search ${id}`, async () => {
      const before = quota.status().used;
      try {
        const res = await searchChannels(youtube, { keywords, markets, minSubscribers, strictCountry });
        const saved = await ch.upsertChannels(db, { searchId: id, channels: res.channels });
        await ch.finishSearch(db, id, {
          status: res.stopped === 'quota' ? 'partial' : 'complete',
          found: res.channels.length,
          newChannels: saved.inserted.length,
          dropped: res.dropped_outside_market,
          quotaUsed: quota.status().used - before,
          error: [res.stopped === 'quota' ? 'quota used up' : null, ...res.errors].filter(Boolean).join('; ').slice(0, 500) || null,
        });
      } catch (e) {
        await ch.finishSearch(db, id, { status: 'error', error: e.message, quotaUsed: quota.status().used - before });
      }
    });
    return { id, estimate_quota: estimate };
  }));

  r.get('/searches/:id', handle(async (req) => {
    const search = await loadSearch(req.params.id);
    const hits = new Map((await db.query('SELECT channel_id, MAX(was_new) AS was_new FROM search_hits WHERE search_id = ? GROUP BY channel_id', [search.id])).rows
      .map(h => [h.channel_id, !!h.was_new]));
    const results = (await priority.rankLive(db, await ch.searchCandidates(db, search.id)))
      .map(row => ({ ...row, was_new: hits.get(row.id) || false }));
    return { search, results, summary: searchSummary(results, llm) };
  }));

  // LLM review of a search's channels (all unreviewed, or the ids given).
  r.post('/searches/:id/review', handle(async (req) => {
    const search = await loadSearch(req.params.id);
    if (!llm.isConfigured()) throw fail('LLM_NOT_CONFIGURED', 'No LLM configured');
    const all = await ch.searchCandidates(db, search.id);
    if (all.some(x => x.llm_status === 'pending')) throw fail('REVIEW_RUNNING', 'A review is already running', 409);
    const ids = Array.isArray(req.body?.channel_ids) ? new Set(req.body.channel_ids.map(String)) : null;
    const force = req.body?.force === true;
    const rows = all
      .filter(x => (ids ? ids.has(x.id) : force || !x.llm_status || x.llm_status === 'error'))
      .sort((a, b) => (b.relevance_score || 0) - (a.relevance_score || 0))
      .slice(0, REVIEW_MAX);
    if (!rows.length) return { queued: 0 };
    await work.markScoring(db, rows.map(x => x.id));
    tasks.run(`review ${search.id}`, () => deps.reviewChannels(rows));
    return { queued: rows.length };
  }));

  r.post('/searches/:id/translate', handle(async (req) => {
    const search = await loadSearch(req.params.id);
    if (!llm.isConfigured()) throw fail('LLM_NOT_CONFIGURED', 'No LLM configured');
    const all = await ch.searchCandidates(db, search.id);
    if (all.some(x => x.evidence_zh_status === 'pending')) throw fail('TRANSLATE_RUNNING', 'A translation is already running', 409);
    const rows = all.filter(x => x.recent_titles.length && (!x.evidence_zh_status || x.evidence_zh_status === 'error'));
    if (!rows.length) return { queued: 0 };
    tasks.run(`translate ${search.id}`, () => work.translateChannels(deps, rows));
    return { queued: rows.length };
  }));

  return r;
};
