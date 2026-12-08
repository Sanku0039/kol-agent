/**
 * LLM client for any OpenAI-compatible chat endpoint (OPENAI_BASE_URL,
 * DeepSeek by default).
 *
 *   complete({ system, messages, maxTokens, temperature, cache, purpose })
 *     → { text, model, usage: { inputTokens, outputTokens }, cached }
 *
 * Every call is written to llm_ledger with its tokens and cost, so the
 * Analytics page can show what the agent spent, and a call is refused once
 * this month's ledger reaches config.llm.monthlyCapUsd (a hard cap for the
 * unattended schedule). Identical prompts are served
 * from llm_cache unless the caller passes cache: false (drafts want variety).
 */
const crypto = require('crypto');
const { nowIso } = require('./util');

// USD per million tokens, used when LLM_PRICE_INPUT / LLM_PRICE_OUTPUT are
// not set. Those two give your model's price in US cents per million tokens
// (30 / 120 = $0.30 / $1.20) and win when set: DeepSeek, for one, also
// answers as "deepseek-flash", which no table would know. Unlisted and
// unpriced = $0.
const PRICES = {
  'deepseek-chat': { in: 0.27, out: 1.10 },
  'deepseek-reasoner': { in: 0.55, out: 2.19 },
  'gpt-4o-mini': { in: 0.15, out: 0.60 },
  'gpt-4o': { in: 2.50, out: 10.00 },
  'gpt-4.1-mini': { in: 0.40, out: 1.60 },
};

function priceOf(model, env = process.env) {
  const input = parseFloat(env.LLM_PRICE_INPUT);
  const output = parseFloat(env.LLM_PRICE_OUTPUT);
  if (Number.isFinite(input) && Number.isFinite(output)) return { in: input / 100, out: output / 100 };
  return PRICES[String(model || '').toLowerCase()] || { in: 0, out: 0 };
}

/** Cost in USD, unrounded: one review is a small fraction of a cent. */
function costUsd(model, inputTokens, outputTokens, env = process.env) {
  const p = priceOf(model, env);
  return ((inputTokens || 0) * p.in + (outputTokens || 0) * p.out) / 1e6;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** 'YYYY-MM' of a date in UTC: the month the spending cap counts. */
const monthOf = (d) => d.toISOString().slice(0, 7);

function createLlm({ config, db, fetchImpl = fetch, retryDelayMs = 1500, now = () => new Date() }) {
  const { apiKey, baseUrl, model: defaultModel } = config.llm;
  const monthlyCap = Number(config.llm.monthlyCapUsd) || 0;

  const isConfigured = () => !!apiKey;

  /** Spend booked in llm_ledger this UTC month (USD). */
  async function monthSpend() {
    if (!db) return 0;
    const m = monthOf(now());
    const row = await db.queryOne('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM llm_ledger WHERE substr(at, 1, 7) = ?', [m]);
    return row.usd;
  }

  /**
   * The hard monthly cap (LLM_MONTHLY_CAP_USD), checked before every paid
   * call against the ledger. It fails closed: with a cap set, a model with
   * no known price is refused, since its spend could not be counted.
   * Calls already in flight when the cap is reached still finish.
   */
  async function checkBudget(model) {
    if (!(monthlyCap > 0)) return;
    const p = priceOf(model);
    if (!p.in && !p.out) {
      const e = new Error(`No price for model ${model}: set LLM_PRICE_INPUT / LLM_PRICE_OUTPUT so the monthly cap can count it`);
      e.code = 'LLM_PRICE_UNKNOWN';
      throw e;
    }
    const spent = await monthSpend();
    if (spent >= monthlyCap) {
      const e = new Error(`Monthly LLM spending cap reached: $${spent.toFixed(2)} of $${monthlyCap.toFixed(2)} (LLM_MONTHLY_CAP_USD)`);
      e.code = 'LLM_BUDGET_EXHAUSTED';
      throw e;
    }
  }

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

    await checkBudget(model);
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
        lastErr.status = res.status;
        // 402: the account is out of balance. Like the monthly cap, the model is unavailable, not the call wrong.
        lastErr.code = res.status === 402 ? 'LLM_PAYMENT_REQUIRED' : 'LLM_HTTP_ERROR';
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
      // An endpoint may answer under another name (DeepSeek: "deepseek-flash"):
      // unpriced, it is booked at the price of the model asked for.
      const p = priceOf(usedModel);
      const cost = costUsd(p.in || p.out ? usedModel : model, usage.inputTokens, usage.outputTokens);
      await ledger({ purpose, model: usedModel, ...usage, cost, cached: false });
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

  return { isConfigured, complete, costUsd, dailySpend, monthSpend, monthlyCap, model: defaultModel };
}

/**
 * The model can't be used at all (no balance: HTTP 402, or this month's cap
 * reached), as opposed to one call failing. Runs stop on this instead of
 * scoring the rest with errors.
 */
function isUnavailable(e) {
  return !!e && (e.code === 'LLM_PAYMENT_REQUIRED' || e.code === 'LLM_BUDGET_EXHAUSTED' || e.status === 402);
}

module.exports = { createLlm, costUsd, priceOf, isUnavailable, PRICES };
