// Independent exhaustive check for a small two-wave CI manifest.
// No calls to the scheduler's matrix replay, cost model or search internals.
'use strict';
const assert = require('node:assert/strict');
const {journal} = require('./shardshift.js');
const runners=['alpha','beta'], db={id:'db',ms:6};
const jobs=[{id:'a',ms:9,fixture:'db'},{id:'b',ms:2},{id:'c',ms:3,fixture:'db'},{id:'d',ms:8}];
const suite={jobs,runners,fixtures:[db]};
const run='check', revision='change-18';
const stats={histories:0,complete:0,withRetainedSetup:0,afterGap:0,costChecks:0};
function split(work,n) {
  return runners.map((runner,i)=>({runner,jobs:work.filter((_,k)=>((n>>k)&1)===i).map(j=>j.id)})).filter(row=>row.jobs.length);
}
function receipts(matrix,mask,wave){
  return matrix.flatMap(({runner,jobs:list})=>list.flatMap(job=>{
    const bit=1<<jobs.findIndex(t=>t.id===job);
    if(mask&bit)return [{run,revision,wave,runner,job,status:'passed'}];
    if((bit&10)!==0)return [{run,revision,wave,runner,job,status:'cancelled'}];
    return [];
  }));
}
function cost(rows,retained){
  let finish=0,setup=0;
  for(const row of rows){
    const active=retained.some(v=>v.runner===row.runner);
    const tasks=row.jobs.map(id=>jobs.find(j=>j.id===id));
    const charge=!active&&tasks.some(t=>t.fixture)?6:0;
    finish=Math.max(finish,charge+tasks.reduce((a,t)=>a+t.ms,0));setup+=charge;
  }
  return [finish,setup];
}
function verify(first,second,accepted,all,live,retained) {
  const completed=jobs.filter((_,k)=>accepted&(1<<k)).map(t=>t.id);
  const todo=jobs.filter(t=>!completed.includes(t.id));
  const log={suite,run,revision,retrySafe:true,receipts:all.slice().reverse(),waves:[first,{stopped:true,online:live,matrix:{include:second},retained}]};
  if(log.receipts.length)log.receipts.push({...log.receipts[0]});
  const plan=journal(log);
  assert.deepEqual(plan.recovery.confirmed,completed);
  const rows=plan.matrix.include;
  assert.deepEqual(rows.flatMap(row=>row.jobs).sort(),todo.map(j=>j.id));
  assert(rows.every(r=>live.includes(r.runner)));
  assert.equal(new Set(rows.map(r=>r.runner)).size,rows.length);
  assert.deepEqual(cost(rows,retained),[plan.finishMs,plan.setupMs]);
  let best=[Infinity,Infinity];
  for(let n=0;n<(1<<todo.length);n++){
    const next=split(todo,n);
    if(next.some(r=>!live.includes(r.runner)))continue;
    const c=cost(next,retained);
    stats.costChecks++;
    if(c[0]<best[0]||(c[0]===best[0]&&c[1]<best[1]))best=c;
  }
  assert.deepEqual([plan.finishMs,plan.setupMs],best);
  stats.histories++;
  if(!todo.length)stats.complete++;
  if(retained.length&&todo.length)stats.withRetainedSetup++;
  if(plan.journal.extra.length)stats.afterGap++;
}
for(const original of [0,3,5,6]){
  const initial=split(jobs,original);
  for(let a=0;a<15;a++){
    const past=receipts(initial,a,1);
    const left=jobs.filter((_,i)=>!(a&(1<<i)));
    for(let b=0;b<16;b++){
      if(a&b)continue;
      for(let j=0;j<(1<<left.length);j++){
        const second=split(left,j);
        const all=past.concat(receipts(second,b,2));
        const kept=events=>runners.filter(r=>events.some(e=>e.runner===r&&e.status==='passed'&&['a','c'].includes(e.job))).map(runner=>({runner,warm:['db']}));
        for(const online of [runners,[runners[0]],[runners[1]]]){
          const first={matrix:{include:initial},online:runners,stopped:true,retained:kept(past)};
          const warm=kept(all).filter(v=>online.includes(v.runner));
          verify(first,second,a|b,all,online,[]);
          if(warm.length)verify(first,second,a|b,all,online,warm);
        }
      }
    }
  }
}
assert(stats.histories>10000&&stats.complete>0&&stats.withRetainedSetup>0&&stats.afterGap>0);
console.log(JSON.stringify(stats));
