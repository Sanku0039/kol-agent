/**
 * The work done on channels after a search, shared by the Discovery page and
 * the Agent: read each channel's public text, review it with the LLM, and
 * translate it for a Chinese-speaking operator.
 */
const crypto = require('crypto');
const { nowIso } = require('./util');
const { inList } = require('./db');
const { fetchChannelEvidence } = require('./youtube-discovery');
const llmFitReview = require('./llm-fit-review');
const evidenceTranslate = require('./evidence-translate');
const scoring = require('./scoring-proposals');
const { isUnavailable } = require('./llm');

const { videoQuality } = require('./video-quality');
const { gamblingReview } = require('./policy-notices');
const CONCURRENCY = 4;

/** llm.complete with a purpose label for the spend ledger. */
const completeFor = (llm, purpose) => (args) => llm.complete({ ...args, purpose });

/**
 * Fetch About text + recent uploads for each channel and store the titles.
 * Hooks in `onEvidence(row, evidence)` let later steps (contacts) use the
 * same fetch.
 * @returns {{ evidence: Record<channelId, object>, enriched: number }}
 */
async function enrichChannels({ db, youtube }, rows, { onEvidence } = {}) {
  const ids = rows.map(r => r.youtube_id).filter(Boolean);
  const byYoutube = ids.length ? await fetchChannelEvidence(youtube, ids) : {};
  const evidence = {};
  for (const row of rows) {
    const ev = byYoutube[row.youtube_id];
    if (!row.youtube_id) continue;
    const ok = ev && !ev.failed;
    const quality = ok && ev.metrics ? videoQuality(ev.metrics) : null;
    require('./creator-reserve').hold(db.raw, row.id, quality);
    await db.exec(`INSERT INTO creator_evidence (channel_id, state, videos, attempts, checked_at)
      VALUES (?, ?, ?, 1, ?) ON CONFLICT(channel_id) DO UPDATE SET state = excluded.state,
      videos = excluded.videos, checked_at = excluded.checked_at, attempts = creator_evidence.attempts + 1`,
    [row.id, ok ? 'ready' : 'failed', quality ? JSON.stringify(quality) : null, nowIso()]);
    if (!ok) continue;
    evidence[row.id] = ev;
    await db.exec('UPDATE channels SET recent_titles = ?, updated_at = ? WHERE id = ?', [JSON.stringify(ev.titles), nowIso(), row.id]);
    gamblingReview(db, row.id);
    if (onEvidence) await onEvidence(row, ev);
  }
  return { evidence, enriched: Object.keys(evidence).length };
}

async function markScoring(db, ids) {
  const at = nowIso();
  for (const id of ids) {
    await db.exec(
      `INSERT INTO scores (channel_id, status, scored_at) VALUES (?, 'pending', ?)
       ON CONFLICT(channel_id) DO UPDATE SET status = 'pending', error = NULL`,
      [id, at]
    );
  }
}

/**
 * Append one scoring to score_history: the full model input, its hash, the
 * raw output. `scores` keeps only the latest; this keeps every one.
 */
async function appendHistory(db, channelId, { status, score = null, model = null, promptVersion = null, input = null, raw = null, error = null, inputTokens = 0, outputTokens = 0, arm = null, experimentId = null, at }) {
  const inputJson = input ? JSON.stringify(input) : null;
  await db.exec(
    `INSERT INTO score_history (channel_id, prompt_version, model, status, score, arm, experiment_id, input, input_hash, output, error,
       input_tokens, output_tokens, scored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [channelId, promptVersion, model, status, score, arm, experimentId, inputJson,
      inputJson ? crypto.createHash('sha256').update(inputJson).digest('hex') : null,
      raw, error ? String(error).slice(0, 500) : null, inputTokens || 0, outputTokens || 0, at]
  );
}

async function saveScore(db, channelId, r, { arm = null, experimentId = null } = {}) {
  const at = nowIso();
  await appendHistory(db, channelId, {
    status: 'done', score: r.score, model: r.model, promptVersion: r.prompt_version, input: r.input, raw: r.raw,
    inputTokens: r.input_tokens, outputTokens: r.output_tokens, arm, experimentId, at,
  });
  await db.exec(
    `INSERT INTO scores (channel_id, status, score, verdict, reasons, risks, pitch, language, model, prompt_version,
       input_tokens, output_tokens, error, scored_at)
     VALUES (?, 'done', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT(channel_id) DO UPDATE SET status = 'done', score = excluded.score, verdict = excluded.verdict,
       reasons = excluded.reasons, risks = excluded.risks, pitch = excluded.pitch, language = excluded.language,
       model = excluded.model, prompt_version = excluded.prompt_version, input_tokens = excluded.input_tokens,
       output_tokens = excluded.output_tokens, error = NULL, scored_at = excluded.scored_at`,
    [channelId, r.score, r.verdict, JSON.stringify(r.reasons), JSON.stringify(r.risks), r.pitch_angle || null,
      r.audience_language || null, r.model || null, r.prompt_version, r.input_tokens || 0, r.output_tokens || 0, at]
  );
}

async function saveScoreError(db, channelId, e, { arm = null, experimentId = null } = {}) {
  const message = e?.message || String(e);
  const at = nowIso();
  await appendHistory(db, channelId, {
    status: 'error', model: e?.model || null, promptVersion: e?.prompt_version || null, input: e?.input || null, raw: e?.raw || null, error: message, arm, experimentId, at,
  });
  await db.exec(
    `INSERT INTO scores (channel_id, status, error, scored_at) VALUES (?, 'error', ?, ?)
     ON CONFLICT(channel_id) DO UPDATE SET status = 'error', error = excluded.error`,
    [channelId, String(message).slice(0, 500), at]
  );
}

/**
 * LLM review of each channel. Uses evidence already fetched in this run,
 * else fetches it. Each channel is scored with the prompt in force, or,
 * while a scoring experiment runs, with its arm's (scoring-proposals.js).
 * @returns {{ reviewed, errors, input_tokens, output_tokens, model, arms }}
 */
async function reviewChannels(deps, rows, { evidence = null } = {}) {
  const { db, llm } = deps;
  const ids = rows.map(r => r.id);
  // What each row's score was before, to put back if the model turns out to be unavailable.
  const before = new Map(ids.length
    ? (await db.query(`SELECT channel_id, status FROM scores WHERE channel_id IN (${inList(ids)})`, ids)).rows.map(r => [r.channel_id, r.status])
    : []);
  await markScoring(db, ids);
  const ev = evidence || (await (deps.enrich ? deps.enrich(rows) : enrichChannels(deps, rows))).evidence;
  const out = { reviewed: 0, errors: 0, input_tokens: 0, output_tokens: 0, cache_hit_tokens: 0, cost_usd: 0, model: null, arms: {}, unavailable: null, not_scored: [] };
  const state = await scoring.getState(db);
  await llmFitReview.mapLimit(rows, CONCURRENCY, async (row) => {
    if (row.youtube_id && !ev[row.id] && db.raw.prepare("SELECT 1 FROM creator_evidence WHERE channel_id=? AND state='failed'").get(row.id)) {
      out.not_scored.push(row.id);
      return;
    }
    // No balance or over the monthly cap: every call after the first would fail the same way.
    if (out.unavailable) { out.not_scored.push(row.id); return; }
    const recent = ev[row.id]?.titles || row.recent_titles || [];
    const { prompt, arm, experiment_id: experimentId } = await scoring.promptForChannel(db, row.id, state);
    try {
      const r = await llmFitReview.reviewCandidate({ ...row, recent_titles: recent }, { complete: completeFor(llm, 'score'), prompt });
      await db.transaction(async tx => {
        await saveScore(tx, row.id, r, { arm, experimentId });
        gamblingReview(tx, row.id);
      });
      if (arm) out.arms[arm] = (out.arms[arm] || 0) + 1;
      out.reviewed++;
      out.input_tokens += r.input_tokens || 0;
      out.output_tokens += r.output_tokens || 0;
      out.cache_hit_tokens += r.cache_hit_tokens || 0;
      out.cost_usd += r.cost_usd ?? (llm.costUsd ? llm.costUsd(r.model, r.input_tokens, r.output_tokens) : 0);
      out.model = r.model || out.model;
    } catch (e) {
      if (isUnavailable(e)) {
        // Not this channel's fault: no error row (an error would fall back to
        // the rule score's tier), the channel just isn't scored yet.
        out.unavailable = out.unavailable || { code: e.code || `HTTP_${e.status}`, message: String(e.message).slice(0, 300) };
        out.not_scored.push(row.id);
        return;
      }
      if (arm) out.arms[arm] = (out.arms[arm] || 0) + 1;
      out.errors++;
      await saveScoreError(db, row.id, e, { arm, experimentId });
    }
  });
  // Rows left unscored go back to how they were: no row, or the earlier status.
  for (const id of out.not_scored) {
    if (!before.has(id)) await db.exec("DELETE FROM scores WHERE channel_id = ? AND status = 'pending'", [id]);
    else await db.exec("UPDATE scores SET status = ? WHERE channel_id = ? AND status = 'pending'", [before.get(id), id]);
  }
  return out;
}

/** Faithful Chinese translation of each channel's description + recent titles. */
async function translateChannels({ db, llm }, rows) {
  if (rows.length) {
    await db.exec(
      `UPDATE channels SET evidence_zh_status = 'pending', evidence_zh_error = NULL WHERE id IN (${inList(rows.map(r => r.id))})`,
      rows.map(r => r.id)
    );
  }
  let done = 0;
  await llmFitReview.mapLimit(rows, CONCURRENCY, async (row) => {
    try {
      const r = await evidenceTranslate.translateEvidence(
        { description: row.description, titles: row.recent_titles || [] },
        { complete: completeFor(llm, 'translate') }
      );
      await db.exec(
        "UPDATE channels SET evidence_zh = ?, evidence_zh_status = 'done', evidence_zh_error = NULL WHERE id = ?",
        [JSON.stringify({ description: r.description, titles: r.titles }), row.id]
      );
      done++;
    } catch (e) {
      await db.exec("UPDATE channels SET evidence_zh_status = 'error', evidence_zh_error = ? WHERE id = ?", [String(e.message).slice(0, 500), row.id]);
    }
  });
  return { translated: done };
}

module.exports = { CONCURRENCY, completeFor, enrichChannels, reviewChannels, translateChannels, markScoring, appendHistory };
