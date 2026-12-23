// Local dispatch benchmark. No API clients or mail transport are created.
const {performance}=require('node:perf_hooks');
const {openDb}=require('../server/db');
const {createStageQueue}=require('../server/stage-queue');
const {configure,report}=require('../server/dispatch');

async function measure(workers,count=1000,delayMs=2) {
  const db=openDb(':memory:');
  configure(db,{workers,minimum:20,stages:{plan:1,search:1,contacts:workers,score:workers,draft:workers,send:1}});
  const insert=db.raw.prepare(`INSERT INTO agent_runs(id,status,market,keywords,max_new,steps,created_at)
    VALUES(?,'done',?,'[]',5,'[]',?)`);
  for(let index=0;index<count;index++)insert.run('load-'+index,'M'+index%10,new Date().toISOString());
  const queue=createStageQueue(db);
  let active=0,peak=0,completed=0;
  const started=performance.now();
  await Promise.all(Array.from({length:count},(_,index)=>queue.run('load-'+index,'M'+index%10,'score',async()=>{
    active++;peak=Math.max(peak,active);
    await new Promise(resolve=>setTimeout(resolve,delayMs));
    active--;completed++;
    return {count:1};
  })));
  const elapsed=performance.now()-started;
  const stats=report(db).jobs.find(row=>row.stage==='score');
  const result={workers,markets:10,jobs:count,completed,peak,elapsed_ms:Math.round(elapsed),
    jobs_per_second:Math.round(count*1000/elapsed),average_wait_seconds:stats.wait_seconds,failures:count-completed};
  db.close();
  return result;
}
if(require.main===module)(async()=>{
  const serial=await measure(1);
  const parallel=await measure(4);
  console.log(JSON.stringify({serial,parallel,speedup:Number((serial.elapsed_ms/parallel.elapsed_ms).toFixed(2))},null,2));
})().catch(error=>{console.error(error.message);process.exitCode=1;});
module.exports={measure};
