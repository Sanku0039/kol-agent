/**
 * Offerwall-fit scoring for YouTube channels in Pakistan / India / Bangladesh.
 *
 * Deterministic, explainable first-pass score (0–100) computed from data the
 * YouTube API already returns — no LLM call, no extra quota. It decides the
 * ranking in discovery results; an LLM re-rank can sit on top later, and this
 * score is the baseline that re-rank gets evaluated against.
 *
 * Every point awarded or removed comes with a reason string, so a human
 * reviewer can see *why* a channel ranks where it does (and disagree).
 *
 * Weights (max 100 before penalties):
 *   market       30  channel country is a target market (unknown → partial)
 *   language     10  Urdu / Hindi / Bengali script, or Roman Urdu/Hindi/Bangla
 *   topic        30  content matches offerwall audiences (online earning,
 *                    reward/earning apps, mobile/tech, gaming top-ups)
 *   size         15  sweet spot for CPI cost-efficiency (10K–500K)
 *   activity     15  lifetime avg views per video vs subscribers
 *   brand safety −40 hacks / scams etc. Gambling gets a separate review.
 */

const TARGET_MARKETS_DEFAULT = ['PK', 'IN', 'BD'];

// Roman Urdu / Hindi function words. Two hits required — single words like
// "hai" appear in plenty of non-target text.
const ROMAN_URDU_HINDI = /\b(kaise|kaisay|kamaye|kamayen|kamao|paise|paisay|rupay|rupaye|bhai|aap|apne|apna|kya|nahi|hai|hain|karein|kare|sath|wala|wali|ghar|baith|kar)\b/gi;
const URDU_SCRIPT = /[؀-ۿ]/;
const DEVANAGARI = /[ऀ-ॿ]/;
const BENGALI = /[ঀ-৿]/;
// Romanised Bangla, same two-hit rule as above.
const ROMAN_BANGLA = /\b(taka|income|kivabe|kibhabe|kori|korun|kora|ami|apni|apnar|amar|ache|hobe|diye|theke|sobai|bhai)\b/gi;

// Topic groups: [label, weight, regex]. Capped at 30 in total.
const TOPICS = [
  ['online earning', 15, /online\s*earning|earn(ing)?\s*money|make\s*money|paise?\s*kama|paisay\s*kama|earning\s*app|ghar\s*baith|work\s*from\s*home|side\s*income|passive\s*income|withdraw(al)?|payment\s*proof|real\s*or\s*fake|legit/i],
  ['wallets / payouts', 10, /jazz\s*cash|easy\s*paisa|easypaisa|jazzcash|paytm|phone\s*pe|phonepe|google\s*pay|\bupi\b|sadapay|nayapay|b\s*kash|\bnagad\b/i],
  ['rewards / gaming top-ups', 10, /free\s*fire|diamonds?|\buc\b|pubg|bgmi|redeem\s*code|gift\s*card|google\s*play\s*(credit|balance|redeem)|reward|giveaway/i],
  ['apps / mobile tech', 8, /\bapps?\b|android|mobile|smartphone|tech|tips\s*(and|&)\s*tricks|tutorial|review/i],
  ['students / youth', 5, /student|college|university|matric|fsc|class\s*\d+|exam/i],
];

const GAMBLING = /博彩|赌博|下注|赌钱|赌场|赌球|彩票|betting|\bbet\b|casino|gambl|satta|matka|1xbet|teen\s*patti\s*(real|cash)|rummy\s*cash|aviator|colou?r\s*prediction/i;
const UNSAFE = /mod\s*apk|\bhack(s|ed|ing)?\b|crack(ed)?\b|scam|ponzi|double\s*money|adult|18\+/i;

function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

/**
 * @param {object} ch
 * @param {string} ch.title
 * @param {string} [ch.description]
 * @param {string|null} [ch.country]      ISO-2 from snippet.country (often empty)
 * @param {number} [ch.subscribers]
 * @param {number|null} [ch.avgViews]     lifetime viewCount / videoCount
 * @param {object} [opts]
 * @param {string[]} [opts.markets]       target ISO-2 markets, default PK + IN
 * @returns {{ score: number, reasons: string[], flags: string[], breakdown: object }}
 */
function scoreChannel(ch, opts = {}) {
  const markets = (opts.markets && opts.markets.length) ? opts.markets : TARGET_MARKETS_DEFAULT;
  const text = `${ch.title || ''}\n${ch.description || ''}`;
  const reasons = [];
  const flags = [];
  const breakdown = { market: 0, language: 0, topic: 0, size: 0, activity: 0, safety: 0 };

  // Market
  const country = (ch.country || '').toUpperCase() || null;
  if (country && markets.includes(country)) {
    breakdown.market = 30;
    reasons.push(`country ${country}`);
  } else if (!country) {
    breakdown.market = 12;
    reasons.push('country not set');
  } else {
    flags.push(`outside_market:${country}`);
    reasons.push(`country ${country} (not a target market)`);
  }

  // Language
  const romanHits = new Set((text.match(ROMAN_URDU_HINDI) || []).map(w => w.toLowerCase()));
  if (URDU_SCRIPT.test(text)) { breakdown.language = 10; reasons.push('Urdu script'); }
  else if (DEVANAGARI.test(text)) { breakdown.language = 10; reasons.push('Hindi script'); }
  else if (BENGALI.test(text)) { breakdown.language = 10; reasons.push('Bengali script'); }
  else if (romanHits.size >= 2) { breakdown.language = 8; reasons.push('Roman Urdu/Hindi'); }
  else if (new Set((text.match(ROMAN_BANGLA) || []).map(w => w.toLowerCase())).size >= 2) { breakdown.language = 8; reasons.push('Roman Bangla'); }

  // Topic
  let topic = 0;
  for (const [label, weight, re] of TOPICS) {
    if (re.test(text)) { topic += weight; reasons.push(label); }
  }
  breakdown.topic = clamp(topic, 0, 30);

  // Size
  const subs = ch.subscribers || 0;
  if (subs >= 10_000 && subs <= 500_000) { breakdown.size = 15; reasons.push('10K–500K subs'); }
  else if (subs > 500_000 && subs <= 2_000_000) { breakdown.size = 10; reasons.push('500K–2M subs'); }
  else if (subs > 2_000_000) { breakdown.size = 5; reasons.push('2M+ subs (expensive)'); }
  else if (subs > 0) { breakdown.size = 3; reasons.push('<10K subs'); }

  // Activity: lifetime average views per video relative to subscribers.
  if (ch.avgViews && subs > 0) {
    const ratio = ch.avgViews / subs;
    // Lifetime averages on Shorts-heavy channels can be many times the sub
    // count; past 100% the exact multiple carries no extra signal.
    if (ratio >= 1) { breakdown.activity = 15; reasons.push('avg views ≥ subs'); }
    else if (ratio >= 0.15) { breakdown.activity = 15; reasons.push(`avg views ${Math.round(ratio * 100)}% of subs`); }
    else if (ratio >= 0.05) { breakdown.activity = 9; reasons.push(`avg views ${Math.round(ratio * 100)}% of subs`); }
    else if (ratio >= 0.02) { breakdown.activity = 4; reasons.push(`low views (${Math.round(ratio * 100)}% of subs)`); }
    else { flags.push('low_views'); reasons.push(`very low views (${(ratio * 100).toFixed(1)}% of subs)`); }
  }

  // Brand safety
  if (GAMBLING.test(text)) flags.push('gambling_review');
  const unsafe = text.match(UNSAFE);
  if (unsafe) {
    breakdown.safety = -40;
    flags.push('brand_safety');
    reasons.push(`brand-safety risk: "${unsafe[0].trim()}"`);
  }

  const score = clamp(Object.values(breakdown).reduce((a, b) => a + b, 0), 0, 100);
  return { score, reasons, flags, breakdown };
}

/** Starter keyword sets for the discovery form. */
const KEYWORD_PRESETS = {
  // Local script and Roman script / English side by side (see kol-agent).
  PK: [
    'earning app pakistan',
    'jazzcash earning app',
    'free fire diamond app',
    'آن لائن پیسے کمانے والی ایپ',
    'گھر بیٹھے پیسے کمائیں',
    'جاز کیش ارننگ ایپ',
  ],
  IN: [
    'earning app india',
    'paytm cash earning app',
    'free fire diamond app',
    'पैसे कमाने वाला ऐप',
    'ऑनलाइन पैसे कैसे कमाएं',
    'घर बैठे पैसे कमाएं',
  ],
  BD: [
    'bkash earning app',
    'online income bangla',
    'free fire diamond app',
    'টাকা ইনকাম অ্যাপ',
    'মোবাইল দিয়ে টাকা ইনকাম',
    'বিকাশে টাকা ইনকাম',
  ],
};

module.exports = { scoreChannel, KEYWORD_PRESETS, TARGET_MARKETS_DEFAULT, GAMBLING, UNSAFE };
