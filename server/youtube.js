/**
 * The YouTube Data API v3 calls the agent uses, each booked against
 * the daily quota before it goes out:
 *
 *   search        search.list (type=channel)          100 units
 *                 (searchPage: one page of it, with the token for the next)
 *   channels      channels.list, up to 50 ids          1 unit
 *   playlistItems playlistItems.list (recent uploads)  1 unit
 *   videos        videos.list, up to 50 IDs           1 unit
 *
 * A call that would overrun the quota is refused with code QUOTA_EXHAUSTED
 * instead of being sent.
 */
const API = 'https://www.googleapis.com/youtube/v3';

function ytError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function createYouTube({ apiKey, quota, fetchImpl = fetch }) {
  const isConfigured = () => !!apiKey;

  // Retry a transient metadata read once. Each attempt has its own quota
  // check and ledger entry. Do not replay a costly search page.
  async function call(endpoint, params) {
    try {
      return await attempt(endpoint, params);
    } catch (e) {
      if (endpoint === 'search' || !e.transient) throw e;
      await new Promise(resolve => setTimeout(resolve, 300));
      return attempt(endpoint, params);
    }
  }

  async function attempt(endpoint, params) {
    if (!apiKey) throw ytError('YOUTUBE_NOT_CONFIGURED', 'YOUTUBE_API_KEY not configured');
    const check = quota.canCall(endpoint, 1);
    if (!check.allowed) {
      throw ytError('QUOTA_EXHAUSTED', `YouTube quota for today is used up (${check.used}/${check.dailyLimit})`);
    }
    const url = new URL(`${API}/${endpoint}`);
    for (const [k, v] of Object.entries({ ...params, key: apiKey })) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    // Booked before the response: Google charges the call either way.
    if(quota.reserve) await quota.reserve(endpoint,1);
    else quota.record(endpoint,1);
    let res;
    try {
      res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      const transient = e.name === 'TimeoutError' || ['EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'UND_ERR_CONNECT_TIMEOUT'].includes(e.cause?.code || e.code);
      throw Object.assign(ytError('YOUTUBE_ERROR', 'YouTube metadata request failed'), { transient });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) {
      const msg = data.error?.message || `HTTP ${res.status}`;
      const reason = data.error?.errors?.[0]?.reason || '';
      const code = res.status === 403 && /quota/i.test(msg) ? 'QUOTA_EXHAUSTED'
        // A stored page token YouTube no longer takes (expired, or the results changed).
        : params.pageToken && (res.status === 400 || /pagetoken/i.test(reason + msg)) ? 'INVALID_PAGE_TOKEN'
          : 'YOUTUBE_ERROR';
      throw Object.assign(ytError(code, `YouTube ${endpoint}: ${msg}`), { transient: [502, 503, 504].includes(res.status) });
    }
    return data;
  }

  /**
   * One page of channel results for a keyword, optionally biased to a region
   * and language. `pageToken` continues an earlier search where it stopped.
   * @returns {{ ids: string[], nextPageToken: string|null }}
   */
  async function searchPage({ q, regionCode, relevanceLanguage, maxResults = 50, pageToken }) {
    const data = await call('search', {
      part: 'snippet', type: 'channel', q, regionCode, relevanceLanguage, maxResults: Math.min(50, maxResults), pageToken,
    });
    return {
      ids: (data.items || []).map(it => it.id?.channelId || it.snippet?.channelId).filter(Boolean),
      nextPageToken: data.nextPageToken || null,
    };
  }

  /** Channel ids of a keyword's first page. */
  async function search(p) {
    return (await searchPage(p)).ids;
  }

  /** Channel details for up to 50 ids per call. */
  async function channels(ids, parts = ['snippet', 'statistics']) {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      const data = await call('channels', { part: parts, id: ids.slice(i, i + 50), maxResults: 50 });
      out.push(...(data.items || []));
    }
    return out;
  }

  async function channelByHandle(handle) {
    const data = await call('channels', { part: 'statistics,contentDetails', forHandle: handle });
    return data.items?.[0] || null;
  }

  /** Newest uploads in a playlist (title + description per video). */
  async function playlistItems(playlistId, maxResults = 8) {
    const data = await call('playlistItems', { part: 'snippet', playlistId, maxResults: Math.min(50, maxResults) });
    return (data.items || []).map(it => ({
      ...(it.snippet?.resourceId?.videoId ? { id: it.snippet.resourceId.videoId } : {}),
      title: it.snippet?.title || '',
      description: it.snippet?.description || '',
      published_at: it.snippet?.publishedAt || null,
    }));
  }

  async function videoStats(ids) {
    const out = new Map();
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += 50) {
      const data = await call('videos', { part: 'snippet,statistics,contentDetails', id: unique.slice(i, i + 50), maxResults: 50 });
      for (const v of data.items || []) {
        const value = k => v.statistics?.[k] == null ? null : Number(v.statistics[k]);
        out.set(v.id, {
          id: v.id, channelId: v.snippet?.channelId, published: v.snippet?.publishedAt, duration: v.contentDetails?.duration,
          live: !!v.snippet?.liveBroadcastContent && v.snippet.liveBroadcastContent !== 'none',
          views: value('viewCount'), likes: value('likeCount'), comments: value('commentCount'),
        });
      }
    }
    return out;
  }

  /** Which channel posted each video (id → channel id), up to 50 ids per call. */
  async function videoChannels(ids) {
    const out = {};
    for (let i = 0; i < ids.length; i += 50) {
      const data = await call('videos', { part: 'snippet', id: ids.slice(i, i + 50), maxResults: 50 });
      for (const it of data.items || []) if (it.snippet?.channelId) out[it.id] = it.snippet.channelId;
    }
    return out;
  }

  return { isConfigured, search, searchPage, channels, channelByHandle, playlistItems, videoChannels, videoStats, quota };
}

module.exports = { createYouTube };
