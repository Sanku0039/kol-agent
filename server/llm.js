/**
 * LLM client for any OpenAI-compatible chat endpoint (OPENAI_BASE_URL,
 * DeepSeek by default).
 *
 *   complete({ system, messages, maxTokens, temperature, cache, purpose })
 *     → { text, model, usage: { inputTokens, outputTokens }, cached }
 *
 * Every call is written to llm_ledger with its tokens and cost, so the
 * Analytics page can show what the agent spent. Identical prompts are served
 * from llm_cache unless the caller passes cache: false (drafts want variety).
 */
const crypto = require('crypto');
const { nowIso } = require('./util');

// USD per million tokens. Unknown models cost what LLM_PRICE_IN / _OUT say (default 0).
const PRICES = {
  'deepseek-chat': { in: 0.27, out: 1.10 },
  'deepseek-reasoner': { in: 0.55, out: 2.19 },
  'gpt-4o-mini': { in: 0.15, out: 0.60 },
  'gpt-4o': { in: 2.50, out: 10.00 },
  'gpt-4.1-mini': { in: 0.40, out: 1.60 },
};

function priceOf(model, env = process.env) {
  const known = PRICES[String(model || '').toLowerCase()];
  if (known) return known;
  return { in: Number(env.LLM_PRICE_IN) || 0, out: Number(env.LLM_PRICE_OUT) || 0 };
}

/** Cost in USD, unrounded: one review is a small fraction of a cent. */
function costUsd(model, inputTokens, outputTokens) {
  const p = priceOf(model);
  return ((inputTokens || 0) * p.in + (outputTokens || 0) * p.out) / 1e6;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function createLlm({ config, db, fetchImpl = fetch, retryDelayMs = 1500 }) {
  const { apiKey, baseUrl, model: defaultModel } = config.llm;

  const isConfigured = () => !!apiKey;

  async function ledger(row) {
    if (!db) return;
    await db.exec(
      'INSERT INTO llm_ledger (at, purpose, model, input_tokens, output_tokens, cost_usd, cached) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [nowIso(), row.purpose || null, row.model, row.inputTokens, row.outputTokens, row.cost, row.cached ? 1 : 0]
    );
  }

  async function complete({ system, messages, maxTokens = 800, temperature = 0, cache = true, purpose = null, model = defaultModel }) {
    if (!isConfigured()) {
      const e = new Error('No LLM configured (OPENAI_API_KEY)');
      e.code = 'LLM_NOT_CONFIGURED';
      throw e;
    }
    const body = {
      model,
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages],
      max_tokens: maxTokens,
      temperature,
    };
    const key = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');

    if (cache && db) {
      const hit = await db.queryOne('SELECT text, model, input_tokens, output_tokens FROM llm_cache WHERE key = ?', [key]);
      if (hit) {
        await ledger({ purpose, model: hit.model, inputTokens: 0, outputTokens: 0, cost: 0, cached: true });
        return { text: hit.text, model: hit.model, usage: { inputTokens: 0, outputTokens: 0 }, cached: true };
      }
    }

    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(retryDelayMs);
      let res;
      try {
        res = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(90_000),
        });
      } catch (e) {
        lastErr = new Error(`LLM request failed: ${e.message}`);
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        lastErr = new Error(`LLM HTTP ${res.status}: ${text.slice(0, 200)}`);
        // Rate limits and server errors are worth one retry; a 4xx is not.
        if (res.status === 429 || res.status >= 500) continue;
        throw lastErr;
      }
      let data;
      try { data = JSON.parse(text); } catch { throw new Error('LLM returned non-JSON'); }
      const out = String(data.choices?.[0]?.message?.content || '');
      const usage = {
        inputTokens: data.usage?.prompt_tokens || 0,
        outputTokens: data.usage?.completion_tokens || 0,
      };
      const usedModel = data.model || model;
      await ledger({ purpose, model: usedModel, ...usage, cost: costUsd(usedModel, usage.inputTokens, usage.outputTokens), cached: false });
      if (cache && db && out) {
        await db.exec(
          `INSERT OR REPLACE INTO llm_cache (key, text, model, input_tokens, output_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
          [key, out, usedModel, usage.inputTokens, usage.outputTokens, nowIso()]
        );
      }
      return { text: out, model: usedModel, usage, cached: false };
    }
    throw lastErr;
  }

  /** Spend per UTC day for the last `days` days (oldest first). */
  async function dailySpend(days = 30, now = new Date()) {
    const from = new Date(now.getTime() - (days - 1) * 86400000).toISOString().slice(0, 10);
    const rows = (await db.query(
      `SELECT substr(at, 1, 10) AS day, SUM(cost_usd) AS cost_usd, SUM(input_tokens) AS input_tokens,
              SUM(output_tokens) AS output_tokens, COUNT(*) AS calls
       FROM llm_ledger WHERE at >= ? GROUP BY day ORDER BY day`,
      [from]
    )).rows;
    return rows;
  }

  return { isConfigured, complete, costUsd, dailySpend, model: defaultModel };
}

module.exports = { createLlm, costUsd, priceOf, PRICES };
