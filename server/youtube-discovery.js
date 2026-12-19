/**
 * Finding channels on YouTube for the three markets.
 *
 * searchChannels: one search.list per (keyword × market), biased to the
 *   market's region and language, then channels.list for the numbers. Each
 *   channel gets the rule score from offerwall-fit.js; the best come first.
 *
 * fetchChannelEvidence: what the AI review and the contact finder read —
 *   the full About text and the newest uploads' titles and descriptions.
 *   Uses channels.list (1 unit per 50) + playlistItems.list (1 unit per
 *   channel), never search.list, so 30 channels cost about 31 units.
 */
const { scoreChannel } = require('./offerwall-fit');

// Search results lean towards videos in the market's own language.
const REGION_LANGUAGE = { PK: 'ur', IN: 'hi', BD: 'bn' };

function splitKeywords(keywords) {
  const list = Array.isArray(keywords) ? keywords : String(keywords || '').split(/[,\n]/);
  return [...new Set(list.map(k => String(k).trim()).filter(Boolean))].slice(0, 20);
}

/** One channels.list item → the row we keep, scored for the given markets. */
function channelRecord(item, { markets, foundBy }) {
  const s = item.snippet || {};
  const st = item.statistics || {};
  const subscribers = parseInt(st.subscriberCount, 10) || 0;
  const videoCount = parseInt(st.videoCount, 10) || 0;
  const views = parseInt(st.viewCount, 10) || 0;
  const avgViews = videoCount > 0 ? Math.round(views / videoCount) : null;
  const country = (s.country || '').toUpperCase() || null;
  const fit = scoreChannel({ title: s.title, description: s.description, country, subscribers, avgViews }, { markets });
  return {
    youtube_id: item.id,
    url: `https://www.youtube.com/channel/${item.id}`,
    name: s.title || item.id,
    country,
    subscribers,
    avg_views: avgViews,
    video_count: videoCount,
    description: String(s.description || '').slice(0, 2000),
    rule_score: fit.score,
    fit_reasons: fit.reasons,
    fit_flags: fit.flags,
    found_by: foundBy,
  };
}

/**
 * @param youtube  client from youtube.js
 * @param {object} p
 * @param {string[]|string} p.keywords
 * @param {string[]} p.markets        e.g. ['PK']
 * @param {number} [p.minSubscribers]
 * @param {boolean} [p.strictCountry] drop channels whose country is set to
 *                                    something outside the markets (blank is kept:
 *                                    most creators never fill it in)
 * @param {object} [p.cursors]        agent runs (search-cursors.js forSearch): each
 *                                    keyword fetches the page its cursor points at.
 *                                    Without it (Discovery page): the first page
 * @returns {{channels, searched, dropped_outside_market, below_min, errors, stopped, pages}}
 *          each channel has `hits`: [{ keyword, market }] in search order, the
 *          first being the keyword that found it. `pages`: with cursors, one
 *          { keyword, market, page, next_token } per keyword whose page was
 *          fetched and looked up in full: the cursor moves to apply when its
 *          hits are stored (search-cursors.js advance)
 */
async function searchChannels(youtube, { keywords, markets = [], minSubscribers = 1000, strictCountry = true, cursors = null }) {
  const queries = splitKeywords(keywords);
  const regions = markets.length ? markets : [null];
  const byId = new Map();
  const out = { channels: [], searched: 0, dropped_outside_market: 0, below_min: 0, errors: [], stopped: null, pages: [] };
  // Quota calls are booked under the keyword and market they were made for.
  const tagged = (t, fn) => (youtube.quota?.tagged ? youtube.quota.tagged(t, fn) : fn());

  // One keyword in one market. Every channel it returns that we keep gets
  // a hit, also when an earlier keyword found it first.
  async function one(q, region, cursor) {
    const hit = { keyword: q, market: region || '' };
    let ids;
    let next = null;
    try {
      const p = { q, regionCode: region || undefined, relevanceLanguage: region ? REGION_LANGUAGE[region] : undefined };
      if (cursor) {
        const r = await youtube.searchPage({ ...p, pageToken: cursor.token || undefined });
        ids = r.ids;
        next = r.nextPageToken || null;
      } else {
        ids = await youtube.search(p);
      }
      out.searched++;
    } catch (e) {
      if (e.code === 'QUOTA_EXHAUSTED') return 'quota';
      // The stored token is no good: the next search starts from the first page.
      if (e.code === 'INVALID_PAGE_TOKEN' && cursors) await cursors.reset(q, region);
      out.errors.push(`${q}: ${e.message}`);
      return null;
    }
    const done = () => { if (cursor) out.pages.push({ keyword: q, market: region || '', page: cursor.page, next_token: next }); };
    for (const id of ids) if (byId.has(id)) byId.get(id).hits.push(hit);
    const fresh = ids.filter(id => !byId.has(id));
    if (!fresh.length) { done(); return null; }
    let items;
    try {
      items = await youtube.channels(fresh);
    } catch (e) {
      if (e.code === 'QUOTA_EXHAUSTED') return 'quota';
      out.errors.push(`${q}: ${e.message}`);
      return null;
    }
    for (const item of items) {
      if (byId.has(item.id)) continue;
      const rec = channelRecord(item, { markets, foundBy: region ? `${q} [${region}]` : q });
      if (rec.subscribers < minSubscribers) { out.below_min++; continue; }
      if (strictCountry && markets.length && rec.country && !markets.includes(rec.country)) {
        out.dropped_outside_market++;
        continue;
      }
      rec.hits = [hit];
      byId.set(item.id, rec);
    }
    done();
    return null;
  }

  for (const q of queries) {
    for (const region of regions) {
      const cursor = cursors ? await cursors.get(q, region) : null;
      const t = { keyword: q, market: region || null, ...(cursor ? { page: cursor.page } : {}) };
      if ((await tagged(t, () => one(q, region, cursor))) === 'quota') {
        out.stopped = 'quota';
        break;
      }
    }
    if (out.stopped) break;
  }
  out.channels = [...byId.values()].sort((a, b) => b.rule_score - a.rule_score || b.subscribers - a.subscribers);
  return out;
}

/**
 * @param {string[]} youtubeIds  UC… ids
 * @returns {Record<string, {about, titles:string[], videoDescriptions:string[]}>}
 *          (a channel is missing when its lookup failed or the quota ran out)
 */
async function fetchChannelEvidence(youtube, youtubeIds, { perChannel = 8, concurrency = 6 } = {}) {
  const out = {};
  if (!youtubeIds.length) return out;
  let items = [];
  try {
    items = await youtube.channels(youtubeIds, ['snippet', 'contentDetails']);
  } catch (e) {
    if (e.code !== 'QUOTA_EXHAUSTED') console.warn('[discovery] channel lookup failed:', e.message);
    return out;
  }
  const uploads = [];
  for (const it of items) {
    out[it.id] = { about: it.snippet?.description || '', titles: [], videoDescriptions: [] };
    const pl = it.contentDetails?.relatedPlaylists?.uploads;
    if (pl) uploads.push([it.id, pl]);
  }
  let next = 0;
  let quotaGone = false;
  const worker = async () => {
    while (next < uploads.length && !quotaGone) {
      const [id, playlist] = uploads[next++];
      try {
        const videos = await youtube.playlistItems(playlist, perChannel);
        out[id].ids = videos.map(v => v.id).filter(Boolean);
        out[id].titles = videos.map(v => v.title).filter(Boolean);
        out[id].videoDescriptions = videos.map(v => v.description).filter(Boolean);
      } catch (e) {
        out[id].failed = true;
        if (e.code === 'QUOTA_EXHAUSTED') quotaGone = true;
        else console.warn(`[discovery] uploads failed for ${id}:`, e.message);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, uploads.length) }, worker));
  for (const [id] of uploads) if (!out[id].ids) out[id].failed = true;
  const rows = Object.values(out).filter(ev => ev.ids?.length);
  if (rows.length && youtube.videoStats) {
    try {
      const stats = await youtube.videoStats(rows.flatMap(ev => ev.ids));
      for (const ev of rows) ev.metrics = ev.ids.map(id => stats.get(id)).filter(Boolean);
    } catch {
      // A failed statistics request is not evidence of poor engagement.
      for (const ev of rows) ev.failed = true;
    }
  }
  return out;
}

/** Quota a search will use: 100 per keyword per market, plus the lookups. */
const estimateSearchQuota = (keywords, markets) => splitKeywords(keywords).length * Math.max(1, markets.length) * 101;

module.exports = { REGION_LANGUAGE, splitKeywords, channelRecord, searchChannels, fetchChannelEvidence, estimateSearchQuota };
