const {newId,nowIso}=require('./util');
const dispatch=require('./dispatch');
const {AsyncResource}=require('node:async_hooks');

function createStageQueue(db) {
  const owner=newId();
  const waiting=new Map();
  const requests=new Map();
  let pumping=false;
  let timer=null;

  async function drain() {
    if(pumping || !db.raw.open) return;
    pumping=true;
    try {
      while(waiting.size) {
        for(const [id,handler] of waiting) {
          const saved=await db.queryOne('SELECT status,result,error FROM stage_jobs WHERE id=?',[id]);
          if(saved?.status==='done') {
            waiting.delete(id);
            handler.resolve(JSON.parse(saved.result));
          }
          if(saved?.status==='error') {
            waiting.delete(id);
            handler.reject(Error(saved.error || 'Stage job failed'));
          }
        }
        const claimed=await db.transaction(async()=>{
          const rule=dispatch.rules(db);
          const now=nowIso();
          const active=db.raw.prepare("SELECT stage,COUNT(*) n FROM stage_jobs WHERE status='running' AND lease_until>? GROUP BY stage").all(now);
          if(active.reduce((sum,row)=>sum+row.n,0)>=rule.workers) return null;
          const jobs=db.raw.prepare("SELECT * FROM stage_jobs WHERE status='queued' ORDER BY priority DESC,queued_at,id").all();
          const job=jobs.find(row=>waiting.has(row.id) && (active.find(item=>item.stage===row.stage)?.n || 0)<rule.stages[row.stage]);
          if(!job)return null;
          const saved=db.raw.prepare(`UPDATE stage_jobs SET status='running',owner=?,started_at=?,lease_until=?,attempts=attempts+1
            WHERE id=? AND status='queued'`).run(owner,now,new Date(Date.now()+60000).toISOString(),job.id);
          return saved.changes ? job : null;
        });
        if(!claimed)break;
        const handler=waiting.get(claimed.id);
        waiting.delete(claimed.id);
        execute(claimed,handler);
      }
    } finally {
      pumping=false;
      if(waiting.size && !timer) {
        timer=setTimeout(()=>{timer=null;drain().catch(error=>console.error('Dispatch failed',error.message));},100);
      }
    }
  }

  async function execute(job,handler) {
    const heartbeat=setInterval(()=>{
      if(db.raw.open) db.raw.prepare("UPDATE stage_jobs SET lease_until=? WHERE id=? AND status='running' AND owner=?")
        .run(new Date(Date.now()+60000).toISOString(),job.id,owner);
    },20000);
    heartbeat.unref();
    try {
      const result=(await handler.fn()) || {};
      const saved=await db.exec(`UPDATE stage_jobs SET status='done',result=?,finished_at=?,lease_until=NULL
        WHERE id=? AND owner=? AND status='running'`,[JSON.stringify(result),nowIso(),job.id,owner]);
      if(!saved.changes)throw Error('Stage job ownership changed');
      handler.resolve(result);
    } catch(error) {
      await db.exec(`UPDATE stage_jobs SET status='error',error=?,finished_at=?,lease_until=NULL
        WHERE id=? AND owner=? AND status='running'`,[String(error.message).slice(0,500),nowIso(),job.id,owner]);
      handler.reject(error);
    } finally {
      clearInterval(heartbeat);
      drain().catch(error=>console.error('Dispatch failed',error.message));
    }
  }

  async function enqueue(runId,market,stage,fn) {
    const id=runId+':'+stage;
    const existing=await db.queryOne('SELECT status,result,lease_until FROM stage_jobs WHERE id=?',[id]);
    if(existing?.status==='done') return JSON.parse(existing.result);
    const share=dispatch.allocation(db).find(row=>row.market===market)?.share || 1;
    await db.exec(`INSERT INTO stage_jobs(id,run_id,market,stage,status,priority,queued_at)
      VALUES(?,?,?,?,'queued',?,?) ON CONFLICT(id) DO UPDATE SET status='queued',priority=excluded.priority,
      queued_at=excluded.queued_at,error=NULL,owner=NULL,lease_until=NULL WHERE stage_jobs.status IN ('error','queued')`,
      [id,runId,market,stage,share,nowIso()]);
    return new Promise((resolve,reject)=>{
      waiting.set(id,{fn:AsyncResource.bind(fn),resolve,reject});
      drain().catch(reject);
    });
  }
  function run(runId,market,stage,fn) {
    const id=runId+':'+stage;
    if(requests.has(id))return requests.get(id);
    const promise=enqueue(runId,market,stage,fn).finally(()=>requests.delete(id));
    requests.set(id,promise);
    return promise;
  }
  return {run};
}
module.exports={createStageQueue};
