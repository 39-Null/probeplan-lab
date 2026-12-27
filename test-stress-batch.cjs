// Paired replay against the ordinary scheduler. Every duration here is synthetic.
'use strict';
const A=require('node:assert/strict');
const {schedule,stress}=require('./shardshift.js');
let state=9183411;
function rand(n){state=(Math.imul(1664525,state)+1013904223)>>>0;return Math.floor(n*state/4294967296);}
const stats=[0,5].map(allowancePercent=>({allowancePercent,better:0,same:0,proven:0,
  normalIncreased:0,moreSetup:0,changes:[],ordinaryTotal:0,robustTotal:0}));
let modeled=0;
for(let run=0;run<256;run++){
  const runners=Array.from({length:2+rand(3)},(_,i)=>'r'+i);
  const jobs=[],overruns=[];
  const fixtures=[{id:'web',ms:250+rand(500)},{id:'db',ms:300+rand(400)}];
  const count=8+rand(6);
  for(let i=0;i<count;i++){
    const id='test-'+i;
    const j={id,ms:100+rand(1101)};
    if(rand(5)===0)j.on=[runners[rand(runners.length)]];
    if(rand(2))j.fixture=fixtures[rand(2)].id;
    jobs.push(j);
    if(i<2||rand(2))overruns.push({id,extraMs:20+rand(1501)});
  }
  const suite={runners,jobs,fixtures};
  const normal=schedule(suite,12000);
  const maxSlow=1+rand(2);
  // Enumerate all possible most damaging subsets even for the paired
  // incumbent. Compute times directly, without using the engine's replay.
  function evaluate(matrix){
    const lookup=new Map(),times=[];
    for(const entry of matrix.include){
      const loaded=new Set();let time=0;
      for(const key of entry.jobs){
        const job=jobs.find(j=>j.id===key);
        A(job&&(!job.on||job.on.includes(entry.runner))&&!lookup.has(key));
        lookup.set(key,times.length);
        time+=job.ms;
        if(job.fixture&&!loaded.has(job.fixture)){
          loaded.add(job.fixture);
          time+=fixtures.find(f=>f.id===job.fixture).ms;
        }
      }
      times.push(time);
    }
    A.equal(lookup.size,count);
    let worst=0;
    for(let i=0;i<overruns.length;i++){
      const a=overruns[i];
      const x=times.slice();x[lookup.get(a.id)]+=a.extraMs;
      worst=Math.max(worst,...x);modeled++;
      if(maxSlow===2)for(let k=0;k<i;k++){
        const b=overruns[k];
        const y=x.slice();y[lookup.get(b.id)]+=b.extraMs;
        worst=Math.max(worst,...y);modeled++;
      }
    }
    return [Math.max(...times),worst];
  }
  const start=evaluate(normal.matrix);
  for(const s of stats){
    const slackMs=Math.floor(normal.finishMs*s.allowancePercent/100);
    const q=stress({suite,matrix:normal.matrix,maxSlow,overruns,slackMs},12000);
    A.deepEqual(evaluate(q.matrix),[q.finishMs,q.worstMs]);
    A.deepEqual(start,[q.current.finishMs,q.current.worstMs]);
    A(q.worstMs<=q.current.worstMs&&q.finishMs<=q.current.finishMs+slackMs);
    s.ordinaryTotal+=start[1];s.robustTotal+=q.worstMs;
    s.changes.push(q.savedWorstMs/start[1]);
    if(q.savedWorstMs)s.better++;else s.same++;
    if(q.optimal)s.proven++;
    if(q.finishMs>q.current.finishMs)s.normalIncreased++;
    if(q.setupMs>q.current.setupMs)s.moreSetup++;
  }
}
for(const s of stats){
  s.changes.sort((a,b)=>a-b);
  s.medianChangePercent=Number((50*(s.changes[127]+s.changes[128])).toFixed(3));
  delete s.changes;
  A.equal(s.better+s.same,256);
}
console.log(JSON.stringify({runs:256,modeled,stats}));
