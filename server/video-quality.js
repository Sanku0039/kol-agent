// A duration band is a comparison aid, not a Shorts classification.
// All ratios are per video, never likes on one video / views on another.
const DAY = 86400000;
function median(values) {
  const a = values.filter(Number.isFinite).sort((x, y) => x - y);
  const n = a.length;
  return n ? (a[Math.floor(n / 2)] + a[Math.floor((n - 1) / 2)]) / 2 : null;
}
const clamp = x => Math.max(0, Math.min(100, Math.round(x)));

function videoQuality(items, now = Date.now()) {
  const groups = new Map();
  for (const v of [...items].sort((a, b) => Date.parse(b.published) - Date.parse(a.published))) {
    const days = (now - Date.parse(v.published)) / DAY;
    const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(v.duration);
    if (!match || v.live || !(days >= 2 && days <= 90)) continue;
    const seconds = Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
    if (!seconds) continue;
    const band = seconds <= 180 ? 'short' : 'long';
    if (!groups.has(band)) groups.set(band, []);
    groups.get(band).push({ ...v, days: Math.floor(days) });
  }
  // Prefer a full sample with the newest uploads in a 30-day window.
  const sets = [...groups.values()].flatMap(group => group.map((v, i) =>
    group.slice(i, i + 5).filter(x => x.days - v.days <= 30)));
  const sample = sets.sort((a, b) => b.length - a.length || a[0].days - b[0].days)[0] || [];
  return sampleQuality(sample);
}

// Weekly observations already contain the five uploads shown on the watchlist.
// Apply the same per-video checks without selecting a different age window.
function sampleQuality(sample) {
  const rate = (v, k) => v.views > 0 && Number.isFinite(v[k]) ? v[k] / v.views : null;
  const views = median(sample.map(v => v.views));
  const likes = median(sample.map(v => rate(v, 'likes')));
  const comments = median(sample.map(v => rate(v, 'comments')));
  const full = sample.length === 5 && sample.every(v => Number.isFinite(v.views) &&
    rate(v, 'likes') != null && rate(v, 'comments') != null);
  const alerts = [];
  if (sample.length >= 3 && views > 0 && sample.some(v => v.views >= views * 4 &&
    (rate(v, 'likes') != null && rate(v, 'likes') < likes / 3 ||
     rate(v, 'comments') != null && rate(v, 'comments') < comments / 3))) alerts.push('spike');
  if (full && views >= 10000 && likes < 0.001 && comments < 0.0001) alerts.push('low_engagement');
  if (sample.some(v => v.views != null && v.likes > v.views)) alerts.push('inconsistent');
  // Initial hypotheses. Missing counts do not become zero or imputed engagement.
  const quality = full ? clamp(50 * Math.min(1, Math.log10(views + 1) / 5) +
    30 * Math.min(1, likes / 0.05) + 20 * Math.min(1, comments / 0.005)) : null;
  const stability = full ? median(sample.map(v => Math.abs(v.views - views))) / views : null;
  const confidence = full ? clamp(100 - 45 * Math.min(1, stability) - 30 * alerts.length) : null;
  return { sample, views, likes, comments, quality, confidence, alerts };
}

module.exports = { videoQuality, sampleQuality, median };
