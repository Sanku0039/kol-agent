/**
 * LLM client for any OpenAI-compatible chat endpoint (OPENAI_BASE_URL,
 * DeepSeek by default).
 *
 *   complete({ system, messages, maxTokens, temperature, cache, purpose })
 *     → { text, model, usage: { inputTokens, outputTokens, cacheHitTokens, cacheMissTokens, costUsd }, cached }
 *
 * Every call is written to llm_ledger with its tokens and cost, so the
 * Analytics page can show what the agent spent, and a call is refused once
 * this month's ledger reaches config.llm.monthlyCapUsd (a hard cap for the
 * unattended schedule). Identical prompts are served
 * from llm_cache unless the caller passes cache: false (drafts want variety).
 */
const crypto = require('crypto');
const {AsyncLocalStorage}=require('node:async_hooks');
const { nowIso } = require('./util');

// USD per million tokens, used when LLM_PRICE_INPUT / LLM_PRICE_OUTPUT are
// not set. Those give your model's price in US cents per million tokens
// (30 / 120 = $0.30 / $1.20) and win when set: DeepSeek, for one, also
// answers as "deepseek-flash", which no table would know. Unlisted and
// unpriced = $0.
//
// Input tokens are billed in two parts, as DeepSeek reports them
// (usage.prompt_cache_hit_tokens / prompt_cache_miss_tokens): a prefix it
// already had cached costs `hit`, the rest `in`. LLM_PRICE_INPUT_CACHE_HIT
// sets the hit price; unset, a hit is billed like a miss (never under-count).
const PRICES = {
  'deepseek-flash': { in: 0.30, hit: 0.006, out: 1.20 },
  'deepseek-chat': { in: 0.27, hit: 0.07, out: 1.10 },
  'deepseek-reasoner': { in: 0.55, hit: 0.14, out: 2.19 },
  'gpt-4o-mini': { in: 0.15, out: 0.60 },
  'gpt-4o': { in: 2.50, out: 10.00 },
  'gpt-4.1-mini': { in: 0.40, out: 1.60 },
};

function priceOf(model, env = process.env) {
  const input = parseFloat(env.LLM_PRICE_INPUT);
  const output = parseFloat(env.LLM_PRICE_OUTPUT);
  if (Number.isFinite(input) && Number.isFinite(output)) {
    const hit = parseFloat(env.LLM_PRICE_INPUT_CACHE_HIT);
    return { in: input / 100, hit: Number.isFinite(hit) && hit >= 0 ? hit / 100 : input / 100, out: output / 100 };
  }
  const p = PRICES[String(model || '').toLowerCase()] || { in: 0, out: 0 };
  return { in: p.in, hit: p.hit ?? p.in, out: p.out };
}

/**
 * Cost in USD, unrounded: one review is a small fraction of a cent.
 * `cacheHitTokens` of the input tokens are billed at the cache-hit price.
 */
function costUsd(model, inputTokens, outputTokens, env = process.env, cacheHitTokens = 0) {
  const p = priceOf(model, env);
  const hit = Math.min(Math.max(cacheHitTokens || 0, 0), inputTokens || 0);
  return (((inputTokens || 0) - hit) * p.in + hit * p.hit + (outputTokens || 0) * p.out) / 1e6;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** 'YYYY-MM' of a date in UTC: the month the spending cap counts. */
const monthOf = (d) => d.toISOString().slice(0, 7);

function createLlm({ config, db, fetchImpl = fetch, retryDelayMs = 1500, now = () => new Date() }) {
  const { apiKey, baseUrl, model: defaultModel } = config.llm;
  const monthlyCap = Number(config.llm.monthlyCapUsd) || 0;
  const tags=new AsyncLocalStorage();
  const tagged=(values,fn)=>tags.run({...tags.getStore(),...values},fn);

  async function reserveBudget(model,body) {
    if(!db || !(monthlyCap>0))return null;
    const input=Buffer.byteLength(JSON.stringify(body),'utf8')+1024;
    const estimate=2*costUsd(model,input,body.max_tokens);
    const id=crypto.randomUUID();
    const tag=tags.getStore() || {};
    const month=monthOf(now());
    await db.transaction(async()=>{
      const spent=db.raw.prepare("SELECT COALESCE(SUM(cost_usd),0) n FROM llm_ledger WHERE substr(at,1,7)=?").get(month).n;
      const held=db.raw.prepare("SELECT COALESCE(SUM(usd),0) n FROM llm_reservations WHERE substr(at,1,7)=?").get(month).n;
      const share=tag.market && require('./dispatch').allocation(db).find(row=>row.market===tag.market)?.share;
      const marketSpent=tag.market ? db.raw.prepare("SELECT COALESCE(SUM(cost_usd),0) n FROM llm_ledger WHERE substr(at,1,7)=? AND market=?").get(month,tag.market).n : 0;
      const marketHeld=tag.market ? db.raw.prepare("SELECT COALESCE(SUM(usd),0) n FROM llm_reservations WHERE substr(at,1,7)=? AND market=?").get(month,tag.market).n : 0;
      if(spent+held+estimate>monthlyCap || (share && marketSpent+marketHeld+estimate>monthlyCap*share))
        throw Object.assign(Error('LLM budget includes concurrent reservations'),{code:'LLM_BUDGET_EXHAUSTED'});
      db.raw.prepare('INSERT INTO llm_reservations VALUES(?,?,?,?,?)')
        .run(id,now().toISOString(),tag.market || null,tag.runId || null,estimate);
    });
    return id;
  }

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
      `INSERT INTO llm_ledger (at, purpose, model, input_tokens, output_tokens, cost_usd, cached, cache_hit_tokens, cache_miss_tokens,market,run_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [nowIso(), row.purpose || null, row.model, row.inputTokens, row.outputTokens, row.cost, row.cached ? 1 : 0,
        row.cacheHitTokens ?? null, row.cacheMissTokens ?? null,tags.getStore()?.market || null,tags.getStore()?.runId || null]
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
        return { text: hit.text, model: hit.model, usage: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, costUsd: 0 }, cached: true };
      }
    }

    await checkBudget(model);
    const reservation=await reserveBudget(model,body);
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
      const inputTokens = data.usage?.prompt_tokens || 0;
      // DeepSeek: how much of the prompt came from its prefix cache. Other
      // endpoints don't say: all of it counts as a miss.
      const reportedHit = Number(data.usage?.prompt_cache_hit_tokens);
      const cacheHitTokens = Number.isFinite(reportedHit) ? Math.min(Math.max(reportedHit, 0), inputTokens) : 0;
      const reportedMiss = Number(data.usage?.prompt_cache_miss_tokens);
      const usage = {
        inputTokens,
        outputTokens: data.usage?.completion_tokens || 0,
        cacheHitTokens,
        cacheMissTokens: Number.isFinite(reportedMiss) ? reportedMiss : inputTokens - cacheHitTokens,
      };
      const usedModel = data.model || model;
      // An endpoint may answer under another name (DeepSeek: "deepseek-flash"):
      // unpriced, it is booked at the price of the model asked for.
      const p = priceOf(usedModel);
      const cost = costUsd(p.in || p.out ? usedModel : model, usage.inputTokens, usage.outputTokens, process.env, usage.cacheHitTokens);
      usage.costUsd = cost;
      await ledger({ purpose, model: usedModel, ...usage, cost, cached: false });
      if(reservation) await db.exec('DELETE FROM llm_reservations WHERE id=?',[reservation]);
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

  const cost = (m, inputTokens, outputTokens, cacheHitTokens = 0) => costUsd(m, inputTokens, outputTokens, process.env, cacheHitTokens);
  return { isConfigured, complete, costUsd: cost, dailySpend, monthSpend, monthlyCap, model: defaultModel,tagged };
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
