/**
 * Demo mode: made-up creators, a fake YouTube and a fake LLM, so the whole
 * app runs with no keys and no real data.
 *
 * The fakes sit behind the real clients (they replace `fetch`), so quota and
 * AI spend are booked exactly as in production. Every channel, email, reply
 * and deal here is generated; names are built from word lists plus a number.
 */
const crypto = require('crypto');
const { MARKETS } = require('./outreach-email');
const { TOPICS } = require('./adjacent');

// ---- Deterministic randomness ---------------------------------------------

function rng(seed) {
  let s = crypto.createHash('sha256').update(String(seed)).digest().readUInt32LE(0) || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}
const pick = (r, list) => list[Math.floor(r() * list.length)];
const between = (r, lo, hi) => Math.round(lo + r() * (hi - lo));
const hashNum = (s) => crypto.createHash('md5').update(String(s)).digest().readUInt32LE(0);

// ---- The made-up channels ---------------------------------------------------

const WORDS = {
  PK: { a: ['Kamai', 'Paisa', 'Rozgar', 'Digital', 'Smart', 'Online'], b: ['Point', 'Hub', 'Lab', 'Guru', 'Academy', 'Corner', 'Wala'] },
  IN: { a: ['Paisa', 'Kamao', 'Smart', 'Desi', 'Online', 'Techno'], b: ['Tips', 'Adda', 'Guru', 'Hub', 'Bhai', 'Duniya', 'Zone'] },
  BD: { a: ['Taka', 'Income', 'Smart', 'Digital', 'Online', 'Earning'], b: ['Bangla', 'Point', 'Tips', 'Hub', 'BD', 'Academy', 'Ghor'] },
};

// Titles: mostly earning-app content in each market's language, some
// general tech, and a few gambling-adjacent ones the scoring should punish.
const TITLES = {
  PK: [
    'Real earning app 2026 withdraw proof JazzCash',
    'آن لائن پیسے کمانے کا آسان طریقہ',
    'Easypaisa withdrawal live proof new app',
    'Online earning without investment for students',
    'Mobile se paise kaise kamaye 2026',
    'گھر بیٹھے کمائی کریں',
    'Task complete karo aur paise kamao',
    'Best earning app in Pakistan honest review',
  ],
  IN: [
    'Paise kamane wala app 2026 UPI withdrawal',
    'पैसे कमाने वाला ऐप लाइव प्रूफ',
    'Online paise kaise kamaye students ke liye',
    'Best earning app without investment India',
    'घर बैठे पैसे कैसे कमाएं',
    'Daily ₹200 kamao simple tasks se',
    'Earning app honest review Hindi',
    'New task app UPI payment proof',
  ],
  BD: [
    'টাকা ইনকাম করার সহজ উপায় bKash',
    'Online income app bKash payment proof',
    'মোবাইল দিয়ে টাকা আয় 2026',
    'Nagad withdrawal live proof',
    'Students der jonno online income',
    'ঘরে বসে আয় করুন',
    'Best earning app Bangladesh review',
    'Task kore taka income',
  ],
};
const OFF_TOPIC = ['Phone review under budget', 'Daily vlog with family', 'Cricket highlights reaction', 'Easy recipe at home', 'Free Fire gameplay'];
const RISKY = ['Colour prediction trick 100% win', 'Double your money in 7 days', 'Casino app big win'];

const PHONE = { PK: '+92 300 0000', IN: '+91 90000 0', BD: '+880 1700 000' };

// Keep a separate pool for adjacent searches, with their own uploads.
const ADJACENT_TITLES = {
  games: ['Testing three casual mobile games', 'Puzzle game review', 'Best offline games on Android'],
  android: ['Android storage tips', 'Small apps for older phones', 'Testing free utility apps'],
  study: ['Study tools on a budget', 'Testing mobile flashcards', 'How I organise my study apps'],
};

/** Made-up channels per market. */
function buildPool() {
  const pool = [];
  for (const m of MARKETS) {
    const r = rng(`pool-${m}`);
    const used = new Set();
    const coreSize = 70, perTopic = 12;
    for (let i = 1; used.size < coreSize + TOPICS.length * perTopic; i++) {
      const name = `${pick(r, WORDS[m].a)} ${pick(r, WORDS[m].b)} ${String(between(r, 1, 99)).padStart(2, '0')}`;
      if (used.has(name)) continue;
      used.add(name);
      const topic = TOPICS[Math.floor((used.size - coreSize - 1) / perTopic)]?.id;
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '');
      const kind = r() < 0.12 ? 'risky' : r() < 0.2 ? 'off' : 'fit';
      const titles = [];
      for (let k = 0; k < 6; k++) {
        const list = kind === 'fit' ? TITLES[m] : kind === 'off' ? (r() < 0.7 ? OFF_TOPIC : TITLES[m]) : (r() < 0.5 ? RISKY : TITLES[m]);
        titles.push(`${pick(r, topic ? ADJACENT_TITLES[topic] : list)}${r() < 0.3 ? ` | Part ${k + 1}` : ''}`);
      }
      // About 6 in 10 list a business email; some only WhatsApp.
      const contact = r();
      const email = contact < 0.6 ? `${slug}@demo-creators.test` : null;
      const wa = contact >= 0.6 && contact < 0.8 ? `${PHONE[m]}${String(i).padStart(3, '0')}` : null;
      const about = [
        topic ? ADJACENT_TITLES[topic][0] : kind === 'off' ? 'Vlogs, reviews and daily life.' : 'Online earning tips, app reviews and live withdrawal proofs.',
        'New videos every week.',
        email ? `Business inquiries: ${email}` : '',
        wa ? `WhatsApp: ${wa}` : '',
      ].filter(Boolean).join('\n');
      const subs = Math.round(Math.exp(Math.log(3000) + r() * (Math.log(900000) - Math.log(3000))));
      pool.push({
        id: `UCdemo${m}${String(i).padStart(3, '0')}${slug.slice(0, 8)}`,
        title: name,
        handle: `@${slug}`,
        country: m,
        topic,
        description: about,
        subs,
        videos: between(r, 40, 900),
        views: Math.round(subs * between(r, 30, 260)),
        uploads: titles.map(t => ({ title: t, description: email && r() < 0.3 ? `Contact: ${email}` : 'Download link in the pinned comment.' })),
      });
    }
  }
  return pool;
}

// ---- Fake YouTube (served to the real client through fetch) ----------------

function youtubeFetch(pool) {
  const json = (data) => ({ ok: true, status: 200, json: async () => data });
  return async (url) => {
    const u = new URL(String(url));
    const endpoint = u.pathname.split('/').pop();
    const p = Object.fromEntries(u.searchParams);
    if (endpoint === 'search') {
      // Each keyword "finds" a stable slice of the region's channels, over
      // three pages (tokens p2, p3): each page starts further along.
      const topic = TOPICS.find(t => t[p.regionCode] === p.q)?.id;
      const list = pool.filter(c => (!p.regionCode || c.country === p.regionCode) && c.topic === topic);
      const page = /^p[23]$/.test(p.pageToken || '') ? Number(p.pageToken.slice(1)) : 1;
      const start = (hashNum(p.q) + (page - 1) * 7) % list.length;
      const n = Math.min(list.length, topic ? 6 : 18);
      const items = Array.from({ length: n }, (_, k) => list[(start + k * (topic ? 1 : 3)) % list.length]);
      return json({
        items: [...new Set(items)].map(c => ({ id: { kind: 'youtube#channel', channelId: c.id } })),
        ...(page < 3 ? { nextPageToken: `p${page + 1}` } : {}),
      });
    }
    if (endpoint === 'channels') {
      const ids = String(p.id || '').split(',');
      return json({
        items: pool.filter(c => ids.includes(c.id)).map(c => ({
          id: c.id,
          snippet: { title: c.title, description: c.description, country: c.country, customUrl: c.handle },
          statistics: { subscriberCount: String(c.subs), viewCount: String(c.views), videoCount: String(c.videos) },
          contentDetails: { relatedPlaylists: { uploads: `UU${c.id.slice(2)}` } },
        })),
      });
    }
    if (endpoint === 'videos') {
      const items = String(p.id).split(',').map(id => {
        const [channelId, index] = id.split(':');
        const views = 800 + hashNum(channelId) % 75000 + hashNum(id) % 2500;
        return {
          id, snippet: { channelId, publishedAt: new Date(Date.now() - (3 + index * 5) * 86400000).toISOString() },
          statistics: { viewCount: views, likeCount: Math.round(views * 0.034), commentCount: Math.round(views * 0.002) },
          contentDetails: { duration: 'PT6M' },
        };
      });
      return json({ items });
    }
    if (endpoint === 'playlistItems') {
      const c = pool.find(x => `UU${x.id.slice(2)}` === p.playlistId);
      const day = Date.now() - 86400000;
      return json({
        items: (c?.uploads || []).slice(0, Number(p.maxResults) || 8).map((v, k) => ({
          snippet: { resourceId: { videoId: c.id + ':' + k }, title: v.title, description: v.description, publishedAt: new Date(day - k * 5 * 86400000).toISOString() },
        })),
      });
    }
    return { ok: false, status: 404, json: async () => ({ error: { message: 'not in the demo' } }) };
  };
}

// ---- Fake LLM (OpenAI-shaped answers for each of our prompts) --------------

const field = (text, key) => (new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(text) || [])[1] || '';

function reviewAnswer(user) {
  const name = field(user, 'name');
  const r = rng(`review-${name}`);
  const risky = /colour prediction|double your money|casino/i.test(user);
  const fit = (user.match(/earning|withdraw|kamai|kamao|paise|income|taka|টাকা|पैसे|پیسے|کمائی/gi) || []).length;
  let score = risky ? between(r, 8, 30) : Math.min(95, 30 + Math.min(fit, 8) * 5 + between(r, -22, 14));
  if (!fit && !risky) score = between(r, 15, 40);
  const adjacent = /casual mobile games|Android storage tips|Study tools on a budget/i.test(user);
  if (adjacent && !risky) score = between(r, 32, 72);
  const verdict = score >= 70 ? 'strong' : score >= 45 ? 'maybe' : 'reject';
  return {
    score,
    verdict,
    reasons: risky
      ? ['近期视频涉及博彩类内容']
      : adjacent ? ['受众可能愿意尝试新应用，需人工核实'] : fit >= 4 ? ['内容集中在赚钱 App 测评和提现证明', '观众是想在手机上赚钱的人'] : ['偶尔讲赚钱 App', '主要内容与赚钱无关'],
    risks: risky ? ['品牌风险：赌博/翻倍类内容'] : score < 45 ? ['受众不匹配'] : [],
    audience_language: /[؀-ۿ]/.test(user) ? 'urdu' : /[ऀ-ॿ]/.test(user) ? 'hindi' : /[ঀ-৿]/.test(user) ? 'regional' : 'mixed',
    pitch_angle: risky ? '不建议合作' : '以“提现快、任务简单”为切入点，请他做一期实测视频',
  };
}

function translateAnswer(user) {
  const titles = [...user.matchAll(/^\d+\.\s+(.*)$/gm)].map(m => `（演示译文）${m[1]}`);
  const desc = /<description>\n([\s\S]*?)\n<\/description>/.exec(user)?.[1] || '';
  return { description: desc === '(empty)' ? '' : `（演示译文）${desc.slice(0, 200)}`, titles };
}

function draftAnswer(user) {
  const name = field(user, 'channel_name') || 'there';
  const r = rng(`draft-${name}-${Date.now()}`);
  const opener = pick(r, [
    'your recent withdrawal proof videos are clear and easy to follow',
    'the way you test each earning app step by step before recommending it stands out',
    'your honest app reviews clearly help people who are new to earning online',
  ]);
  const body = [
    `Hi ${name},`,
    '',
    `I have been watching your channel and ${opener}. Your viewers clearly trust you to tell them what really works.`,
    '',
    'DemoEarn is a simple task app: people complete short tasks such as trying an app or answering a survey, and withdraw what they earn to their mobile wallet.',
    '',
    'Would you be open to making one dedicated video about DemoEarn, with our download link in the description? If it sounds interesting, just reply to this email or message us on WhatsApp or Telegram and we can share the details there.',
    '',
    'Thank you for your time, and keep up the great work.',
  ].join('\n');
  return {
    subject: `${name} x DemoEarn: a video idea`,
    body,
    whatsapp: `Hi ${name}, we run DemoEarn, a simple task app. Would you make one video about it? Happy to share details here.`,
  };
}

function replyAnswer(user) {
  const intent = /not interested|no thanks/i.test(user) ? 'decline' : /how much|details|what/i.test(user) ? 'question' : 'willing';
  return { intent, summary_zh: intent === 'willing' ? '愿意合作，让我们加 WhatsApp 细聊' : intent === 'question' ? '想先了解细节' : '暂时不合作' };
}

// The scoring-proposal author: one added line of guidance, the rest of the prompt as it was.
function proposerAnswer(user) {
  const base = /<prompt>\n([\s\S]*)\n<\/prompt>/.exec(user)?.[1] || '';
  const add = '7. Recent titles with live withdrawal proofs are a strong sign of an audience that installs earning apps.';
  return {
    title: 'Weigh withdrawal proofs higher',
    rationale: 'In the analysis half, P1 channels that show withdrawal proofs replied more often (demo).',
    system_prompt: base.replace('\n\nScore bands', `\n${add}\n\nScore bands`),
  };
}

function llmFetch() {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    const system = body.messages.find(m => m.role === 'system')?.content || '';
    const user = body.messages.filter(m => m.role === 'user').map(m => m.content).join('\n');
    let out;
    if (system.includes('You screen YouTube creators')) out = reviewAnswer(user);
    else if (system.includes('You are a translator')) out = translateAnswer(user);
    else if (system.includes('first outreach message')) out = draftAnswer(user);
    else if (system.includes('reply to a brand')) out = replyAnswer(user);
    else if (system.includes('YouTube search keywords for an influencer-marketing agent')) out = keywordAgentAnswer(body.messages);
    else if (system.includes('You propose a new version of the scoring prompt')) out = proposerAnswer(user);
    else out = {};
    const text = JSON.stringify(out);
    const usage = { prompt_tokens: 700 + (user.length >> 1), completion_tokens: 60 + (text.length >> 2) };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ model: body.model, choices: [{ message: { role: 'assistant', content: text } }], usage }),
    };
  };
}

// ---- Fake keyword agent -------------------------------------------------------

// Made-up new phrasings per market, in Latin or the market's own script.
const EXPLORE = {
  PK: ['mobile se paise kamao', 'roz ki kamai app', 'روزانہ کمائی ایپ', 'easypaisa withdraw app'],
  IN: ['mobile se paisa kamao', 'task earning app india', 'रोज पैसे कमाने वाला ऐप', 'paytm cash earning app'],
  BD: ['mobile income bd', 'task income app bangladesh', 'প্রতিদিন টাকা ইনকাম', 'nagad income app'],
};
const unescape = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/**
 * A fixed script, decided only by the conversation so far: from the stats
 * in the first message, search the best keyword outside the fixed list, try one
 * new phrasing, keep the search that brought the most new channels, finish.
 */
function keywordAgentAnswer(messages) {
  const turn = messages.filter(m => m.role === 'assistant').length;
  const users = messages.filter(m => m.role === 'user');
  const market = (/Market: (PK|IN|BD)/.exec(users[0]?.content || '') || [])[1] || 'PK';
  const results = users.slice(1).map(m => /^RESULT (\w+): <data>([\s\S]*)<\/data>$/.exec(m.content)).filter(Boolean)
    .map(r => ({ tool: r[1], out: JSON.parse(r[2]) }));
  // The stats come with the first message (STATS get_keyword_stats: <data>…</data>).
  const stats = /STATS get_keyword_stats: <data>(.*)<\/data>/.exec(users[0]?.content || '');
  const rows = stats ? JSON.parse(stats[1]).rows : [];
  const searches = results.filter(r => r.tool === 'search' && !r.out.refused).map(r => r.out);
  const known = new Set(rows.map(r => unescape(r.keyword).toLowerCase()));
  const act = (tool, args, reason) => ({ tool, args, reason });
  const options = /^ADJACENT options: <data>(.*)<\/data>$/m.exec(users[0]?.content || '');
  if (turn === 0 && options) {
    const [topic] = JSON.parse(options[1]);
    return act('search_adjacent', { topic: topic.id }, `${topic.audience} may also try a short, rewarded app task.`);
  }
  if (results.some(r => r.tool === 'search_adjacent')) {
    return act('finish', { summary: 'Wait for trial scoring before expanding.' }, 'Review this audience first.');
  }
  // The code has searched the keywords with history; the model proposes new ones.
  if (turn <= 1) {
    const idea = EXPLORE[market].find(k => !known.has(k.toLowerCase()) && !searches.some(s => unescape(s.keyword) === k));
    if (idea) return act('search', { keyword: idea }, 'Try one new phrasing creators use in titles.');
  }
  if (turn <= 2) {
    const onList = (k) => rows.some(r => r.list !== 'history' && unescape(r.keyword) === k);
    const good = searches.filter(s => s.new_per_100 >= 2 && !onList(unescape(s.keyword))).sort((a, b) => b.new_per_100 - a.new_per_100)[0];
    if (good) {
      return act('add_keyword', { keyword: unescape(good.keyword), reason: `${good.new} new channels for ${good.units} units this run.` }, 'Keep the search that brought the most new channels.');
    }
  }
  return act('finish', { summary: `Searched ${searches.length} keyword(s).` }, 'Nothing more worth the quota this run.');
}

module.exports = { buildPool, youtubeFetch, llmFetch, rng, pick, between, keywordAgentAnswer };
