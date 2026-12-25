const {nowIso,newId,parseJson,fail}=require('./util');
const {notify}=require('./policy-notices');
const DAY=86400000;
const median=values=>{
  const sorted=[...values].sort((a,b)=>a-b);
  if(!sorted.length)return null;
  const middle=Math.floor(sorted.length/2);
  return sorted.length%2 ? sorted[middle] : (sorted[middle-1]+sorted[middle])/2;
};
const count=value=>Number.isSafeInteger(value)&&value>=0&&value<=1e9;
const date=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\d$/.test(value)&&
  Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;

function rules(db,market) {
  const stored=db.raw.prepare('SELECT * FROM quality_rules WHERE market=?').get(market);
  const inherited=db.raw.prepare("SELECT stage FROM loss_rules WHERE market=? AND goal='growth'").get(market)?.stage || 'launch';
  return {stage:stored?.stage || 'auto',effective:stored?.stage && stored.stage!=='auto'?stored.stage:inherited,
    minimum:stored?.minimum || 20};
}

function configure(db,market,input) {
  if(!['auto','launch','growth','mature'].includes(input.stage) || !Number.isInteger(input.minimum) ||
    input.minimum<5 || input.minimum>10000)throw fail('QUALITY_RULE','Check product stage and minimum peer count');
  db.raw.prepare(`INSERT INTO quality_rules VALUES(?,?,?) ON CONFLICT(market) DO UPDATE SET
    stage=excluded.stage,minimum=excluded.minimum`).run(market,input.stage,input.minimum);
}

function importSamples(db,market,items) {
  if(!Array.isArray(items)||!items.length||items.length>1000)throw fail('QUALITY_INPUT','Provide 1–1000 quality observations');
  let inserted=0;
  for(const input of items) {
    if(!input || typeof input.placement_id!=='string')throw fail('QUALITY_INPUT','Choose a placement for each observation');
    const p=db.raw.prepare('SELECT * FROM placements WHERE id=? AND market=?').get(input.placement_id,market);
    const values=['activated','eligible7','retained7','repeat_users'];
    if(!p || p.goal!=='growth' || !date(input.as_of) || input.as_of>nowIso().slice(0,10) ||
      input.as_of<p.signed_at.slice(0,10) ||
      input.as_of>new Date(Date.parse(p.due_at)+7*DAY).toISOString().slice(0,10) ||
      values.some(key=>!count(input[key])) || input.retained7>input.eligible7 ||
      input.eligible7>input.activated || input.repeat_users>input.activated ||
      (p.settled_at && input.activated>p.users) ||
      (input.eligible7>0 && Date.parse(input.as_of)<Date.parse(p.signed_at.slice(0,10))+7*DAY))
      throw fail('QUALITY_INPUT','Check cohort counts, attribution and observation dates');
    const source=typeof input.source==='string'?input.source.trim():'manual';
    if(!source || source.length>80)throw fail('QUALITY_INPUT','Use a short source reference');
    const old=db.raw.prepare('SELECT * FROM quality_samples WHERE placement_id=? AND as_of=? ORDER BY id DESC LIMIT 1')
      .get(p.id,input.as_of);
    if(old && values.every(key=>old[key]===input[key]))continue;
    db.raw.prepare(`INSERT INTO quality_samples(placement_id,as_of,activated,eligible7,retained7,repeat_users,source,received_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(p.id,input.as_of,input.activated,input.eligible7,input.retained7,input.repeat_users,source,nowIso());
    inserted++;
  }
  return {inserted};
}

function samples(db,market) {
  return db.raw.prepare(`SELECT p.*,q.id sample_id,q.as_of,q.activated,q.eligible7,q.retained7,q.repeat_users,q.received_at,
    q.source,c.name FROM placements p JOIN channels c ON c.id=p.channel_id
    JOIN quality_samples q ON q.placement_id=p.id
    WHERE p.market=? AND q.id=(SELECT id FROM quality_samples WHERE placement_id=p.id ORDER BY as_of DESC,id DESC LIMIT 1)
    ORDER BY p.signed_at DESC,p.id`).all(market).map(row=>{
    const cohort_ready=!row.recon_hold && !row.attribution_fault && !!row.settled_at && row.settled_at>=row.due_at && row.settled_at<=nowIso() &&
      row.as_of>=row.due_at.slice(0,10) && row.activated===row.users && row.eligible7===row.activated &&
      row.activated>0 && row.cost>0;
    const mature=cohort_ready && row.contribution!=null;
    const status=row.settled_at && row.users===0 ? 'empty' : mature?'mature':'provisional';
    return {...row,mature,cohort_ready,status,weeks:Math.round((Date.parse(row.due_at)-Date.parse(row.signed_at))/(7*DAY)),
      retention:row.eligible7 ? row.retained7/row.eligible7 : null,
      repeat:row.activated ? row.repeat_users/row.activated : null,
      net_per_user:row.contribution!=null && row.users>0 ? (row.contribution-row.cost)/row.users : null};
  });
}

function unique(rows) {
  const seen=new Set();
  return rows.filter(row=>!seen.has(row.channel_id)&&seen.add(row.channel_id));
}
const baseline=rows=>({n:rows.length,retention:median(rows.map(row=>row.retention)),
  repeat:median(rows.map(row=>row.repeat)),net:median(rows.map(row=>row.net_per_user).filter(value=>value!=null))});
const below=(row,peer)=>row.retention<peer.retention && row.repeat<peer.repeat && row.net_per_user<peer.net;
const recovered=(row,peer)=>row.retention>=peer.retention && row.repeat>=peer.repeat && row.net_per_user>=peer.net;

function productTrend(rows,minimum) {
  const comparisons=[];
  for(const tier of ['P1','P2','P3']) {
    const peers=unique(rows.filter(row=>row.tier===tier));
    const weeks=peers[0]?.weeks;
    const sameWindow=peers.filter(row=>row.weeks===weeks);
    if(sameWindow.length<2*minimum)continue;
    const recent=baseline(sameWindow.slice(0,minimum));
    const previous=baseline(sameWindow.slice(minimum,2*minimum));
    comparisons.push({tier,weeks,recent,previous,declining:recent.retention<previous.retention && recent.repeat<previous.repeat});
  }
  return {suspected:comparisons.length>=2 && comparisons.every(row=>row.declining),comparisons};
}

function reader(db,market) {
  const rule=rules(db,market);
  const observations=samples(db,market);
  const mature=observations.filter(row=>row.mature);
  const product=productTrend(observations.filter(row=>row.cohort_ready),rule.minimum);
  const previous=new Map(db.raw.prepare('SELECT * FROM quality_decisions WHERE market=?').all(market)
    .map(row=>[row.channel_id+':'+row.tier,row]));

  function evaluate(channelId,tier,goal='growth',weeks=4) {
    const normal={mode:'insufficient',factor:1,cap:null,peers:0,stage:rule.effective};
    if(goal!=='growth')return {...normal,mode:'reach'};
    if(rule.effective==='launch')return {...normal,mode:'explore'};
    if(product.suspected)return {...normal,mode:'check_product'};
    const own=observations.filter(row=>!row.recon_hold && !row.attribution_fault && row.channel_id===channelId && row.tier===tier && row.weeks===weeks).slice(0,3);
    const peers=unique(mature.filter(row=>row.channel_id!==channelId && row.tier===tier && row.weeks===weeks)).slice(0,100);
    if(peers.length<rule.minimum)return normal;
    const peer=baseline(peers);
    const evidence={peers:peers.length,baseline:peer,samples:own.map(row=>row.sample_id),stage:rule.effective,weeks};
    if(own.length===3 && own.every(row=>row.mature && below(row,peer))) {
      const retention=median(own.map(row=>row.retention));
      const repeat=median(own.map(row=>row.repeat));
      const factor=Math.max(0.25,Math.min(0.75,(retention/peer.retention+repeat/peer.repeat)/2));
      return {mode:'reduced',factor,cap:Math.max(1,Math.floor(median(own.map(row=>row.cost))*factor)),...evidence};
    }
    const prior=previous.get(channelId+':'+tier);
    if(prior?.mode==='reduced' && parseJson(prior.evidence)?.weeks===weeks &&
      !(own.length>=2 && own.slice(0,2).every(row=>row.mature&&recovered(row,peer))))
      return {mode:'reduced',factor:prior.factor,cap:prior.cap,...evidence};
    return {...normal,mode:own.length?'normal':'insufficient',...evidence};
  }
  return {rule,observations,product,evaluate};
}

function refresh(db,market) {
  const view=reader(db,market);
  const pairs=new Map([...view.observations].reverse().map(row=>[row.channel_id+':'+row.tier,row]));
  const upsert=db.raw.prepare(`INSERT INTO quality_decisions VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(market,channel_id,tier) DO UPDATE SET mode=excluded.mode,factor=excluded.factor,
    cap=excluded.cap,evidence=excluded.evidence,at=excluded.at`);
  for(const row of pairs.values()) {
    const decision=view.evaluate(row.channel_id,row.tier,'growth',row.weeks);
    upsert.run(market,row.channel_id,row.tier,decision.mode,decision.factor,decision.cap,JSON.stringify(decision),nowIso());
  }
  const stateKey='quality_product_state_'+market;
  const oldState=parseJson(db.raw.prepare('SELECT value FROM settings WHERE key=?').get(stateKey)?.value,{});
  if(view.product.suspected && !oldState.suspected) {
    notify(db,market,'medium','多个档位的七日留存和复任务率下降，请检查产品体验、奖励和任务供给。当前暂停按单个博主的低留存缩减复投。',
      'quality-product:'+market+':'+newId());
  }
  db.raw.prepare(`INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
    .run(stateKey,JSON.stringify({suspected:view.product.suspected}),nowIso());
  return view;
}
module.exports={rules,configure,importSamples,reader,refresh};
