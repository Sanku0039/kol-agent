#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const {TARGET_CNY} = require('../server/deal-import');

function publicUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && ['youtube.com','www.youtube.com','m.youtube.com'].includes(url.hostname) &&
        /^\/(?:@[^/]+|channel\/[\w-]+|c\/[^/]+|user\/[^/]+)\/?$/.test(url.pathname)) {
      return url.origin + url.pathname;
    }
  } catch {}
  return null;
}

// A separate read-only connection lets the running service keep its database version.
// Only the fields listed here can reach the exported document.
function readShowcase(file, now = new Date()) {
  const db = new Database(file,{readonly:true,fileMustExist:true});
  try {
    const rows = db.prepare(`SELECT d.id,d.market,d.name,d.deal_date,d.users,d.tier_at_signing,
      c.url, c.youtube_id,
      EXISTS(SELECT 1 FROM deal_weeks w WHERE w.deal_id=d.id AND w.counted=1 AND w.estimated=0) has_week
      FROM deals d LEFT JOIN channels c ON c.id=d.channel_id
      LEFT JOIN import_batches b ON b.id=d.import_id
      WHERE d.estimated=0 AND (d.excluded=0 OR d.excluded_reason GLOB 'over_cost_per_user:*')
      AND COALESCE(json_extract(CASE WHEN json_valid(b.options) THEN b.options ELSE '{}' END,'$.generated'),0)<>1
      ORDER BY d.deal_date DESC,d.id`).all();
    return {
      at:now.toISOString(), limit:TARGET_CNY,
      creators:rows.map((r,i)=>({
        number:i+1,market:r.market || '未知',name:r.name || '频道名称待补充',date:r.deal_date || null,
        tier:['P1','P2','P3'].includes(r.tier_at_signing)?r.tier_at_signing:'待核实',
        users:r.has_week && Number.isSafeInteger(r.users) && r.users>=0 ? r.users : null,
        url:publicUrl(r.url) || (/^[\w-]{10,64}$/.test(r.youtube_id || '') ? 'https://www.youtube.com/channel/'+r.youtube_id:null),
        status:r.has_week?'已回传':'待回传'
      }))
    };
  } finally {db.close();}
}

function render(data) {
  const template=fs.readFileSync(path.join(__dirname,'showcase.html'),'utf8');
  const payload=JSON.stringify(data).replace(/</g,'\\u003c').replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029');
  return template.replace('/* SHOWCASE_DATA */',()=>payload);
}

function main(args) {
  const get=(key,fallback)=>args.includes(key)?args[args.indexOf(key)+1]:fallback;
  if (args.includes('--help')) {
    console.log('node scripts/export-showcase.js --db data/kol-agent.db --out migration/kol-showcase.html');
    return;
  }
  const source=path.resolve(get('--db','data/kol-agent.db'));
  const target=path.resolve(get('--out','migration/kol-showcase.html'));
  if (source===target || path.extname(target).toLowerCase()!=='.html') throw Error('Choose a separate HTML output file');
  const data=readShowcase(source);
  fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.writeFileSync(target,render(data),'utf8');
  console.log('Showcase ready '+target+' · '+data.creators.length+' records');
}
if (require.main===module) {
  try {main(process.argv.slice(2));} catch(e) {console.error(e.message);process.exitCode=1;}
}
module.exports={readShowcase,render,publicUrl};
