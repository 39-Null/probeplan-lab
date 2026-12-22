/* ShardShift resume independent small-instance audit. Node.js 18+, MIT.
   Run: node resume-audit.cjs next to shardshift.js. No dependencies.
   No model internals, supplied baselines or precomputed schedules. */
'use strict';
const assert=require('node:assert/strict');
const {resume}=require('./shardshift.js');
const totals={feasible:0,complete:0,blocked:0,exactLeaves:0,bounded:0,
  cutoff:0,setupTies:0,improvedSetup:0,redispatched:0,negative:0};
function sorted(a){return [...a].sort();}
function verify(z,limited=false) {
  const before=JSON.stringify(z);
  const done=new Set(z.checkpoints.flatMap(r=>r.done));
  const active=z.checkpoints.filter(r=>r.online);
  const work=z.suite.jobs.filter(j=>!done.has(j.id));
  const fx=new Map(z.suite.fixtures.map(f=>[f.id,f.ms]));
  const allowed=work.map(j=>active.filter(r=>!j.on||j.on.includes(r.runner)));
  if(allowed.some(a=>!a.length)){
    assert.throws(()=>resume(z),/No surviving runner/);
    assert.equal(JSON.stringify(z),before);
    totals.blocked++;return;
  }
  const warm=r=>new Set(r.warm||[]);
  const price=ids=>[...ids].reduce((a,id)=>a+fx.get(id),0);
  const offline=z.suite.runners.filter(name=>!active.some(a=>a.runner===name));
  const orphan=z.matrix.include.filter(r=>offline.includes(r.runner))
     .flatMap(r=>r.jobs).filter(id=>!done.has(id)).length;
  // Use a plain product enumeration of job-to-runner assignments. For each
  // leaf reconstruct fixture sets afresh. Job order cannot alter either cost.
  let best=Infinity,setup=Infinity,global=Infinity,maxTie=-Infinity;
  const choice=[];
  function enumerate(i){
    if(i<work.length){for(const r of allowed[i]){choice[i]=r;enumerate(i+1);}return;}
    totals.exactLeaves++;
    let peak=0,cost=0;
    for(const r of active){
      const missing=new Set(),retained=warm(r);
      let run=0;
      for(let j=0;j<work.length;j++)if(choice[j]===r){
        run+=work[j].ms;
        const id=work[j].fixture;
        if(id&&!retained.has(id))missing.add(id);
      }
      cost+=price(missing);peak=Math.max(peak,run+price(missing));
    }
    global=Math.min(global,cost);
    if(peak<best){best=peak;setup=maxTie=cost;}
    else if(peak===best){setup=Math.min(setup,cost);maxTie=Math.max(maxTie,cost);}
  }
  enumerate(0);
  function replay(a){
    const seen=new Set(done),used=new Set();
    let setupMs=0,workMs=0,peak=0;
    for(const line of a.shards){
      const runner=active.find(r=>r.runner===line.runner);
      assert.ok(runner&&!used.has(runner));used.add(runner);
      const ready=warm(runner),steps=[];
      let t=0;
      function add(kind,id,ms){steps.push({kind,id,startsMs:t,endsMs:t+ms});t+=ms;}
      for(const id of line.jobs){
        const j=z.suite.jobs.find(x=>x.id===id);
        assert.ok(j&&!seen.has(id)&&(!j.on||j.on.includes(line.runner)));
        seen.add(id);
        if(j.fixture&&!ready.has(j.fixture)){
          const v=fx.get(j.fixture);
          add('setup',j.fixture,v);ready.add(j.fixture);setupMs+=v;
        }
        add('job',id,j.ms);workMs+=j.ms;
      }
      assert.deepEqual(line.steps,steps);assert.equal(t,line.finishMs);
      peak=Math.max(t,peak);
    }
    assert.equal(used.size,work.length?active.length:0);
    assert.deepEqual(sorted(seen),sorted(z.suite.jobs.map(j=>j.id)));
    assert.deepEqual([a.finishMs,a.setupMs,a.workMs],[peak,setupMs,workMs]);
  }
  const audit=(budget,exact)=>{
    const result=resume(z,budget);
    assert.equal(JSON.stringify(z),before);
    assert.equal(result.action,work.length?'resume':'complete');
    assert.deepEqual(sorted(result.recovery.confirmed),sorted(done));
    assert.deepEqual(sorted(result.recovery.lost),sorted(offline));
    assert.deepEqual(result.recovery.retained,z.suite.runners.flatMap(r=>{
      const u=active.find(a=>a.runner===r);
      return u&&u.warm?.length?[{runner:r,warm:u.warm}]:[];
    }));
    replay(result);
    assert.deepEqual(result.matrix.include,result.shards.filter(a=>a.jobs.length)
      .map(({runner,jobs})=>({runner,jobs})));
    if(work.length){
      replay(result.current);
      // Recover the old live queues by identifier from the original manifest.
      // Orphan placement is round robin over per-job candidate lists in
      // suite runner order. Check its assignment, not only its total work.
      const sortedActive=z.suite.runners.filter(r=>!offline.includes(r));
      const original=r=>z.matrix.include.find(q=>q.runner===r)?.jobs||[];
      const queue=new Map(sortedActive.map(r=>[r,original(r).filter(job=>!done.has(job))]));
      let cursor=0;
      for(const r of offline)for(const job of original(r)){
        if(done.has(job))continue;
        const def=z.suite.jobs.find(k=>k.id===job);
        const valid=sortedActive.filter(k=>!def.on||def.on.includes(k));
        queue.get(valid[(cursor++)%valid.length]).push(job);
      }
      assert.deepEqual(result.current.shards.map(r=>r.jobs),[...queue.values()]);

      assert.equal(result.recovery.orphan,orphan);
      assert.equal(result.baselineMs,result.current.finishMs);
      assert.equal(result.savedMs,result.current.finishMs-result.finishMs);
      assert.equal(result.setupDeltaMs,result.setupMs-result.current.setupMs);
      assert.ok(result.savedMs>=0&&(result.savedMs||result.setupDeltaMs<=0));
      assert.ok(result.visited<=budget&&result.primaryVisited<=result.visited);
      assert.ok(result.lowerBound.ms<=best&&result.activationBound.ms<=best);
      assert.equal(result.minSetupMs,global);
      assert.ok(result.finishMs-best<=result.gapUpperBoundMs);
      if(!exact&&!result.setupOptimal)totals.cutoff++;
      if(exact&&!result.savedMs&&result.setupDeltaMs<0)totals.improvedSetup++;
    }
    if(exact)assert.ok(result.optimal&&result.setupOptimal);
    if(result.optimal)assert.equal(result.finishMs,best);
    if(result.setupOptimal)assert.deepEqual([result.finishMs,result.setupMs],[best,setup]);
    assert.ok(result.finishMs>best||result.finishMs===best&&result.setupMs>=setup);
  };
  audit(150000,true);
  if(limited)for(const n of [0,1,3]){audit(n,false);totals.bounded++;}
  if(maxTie>setup)totals.setupTies++;
  if(orphan)totals.redispatched++;
  if(work.length)totals.feasible++;else totals.complete++;
}
function testInput(runners,fixtures,active,retained,remaining,owners){
  const list=runners.map(runner=>({runner,jobs:[]}));
  const cp=runners.map((runner,i)=>({runner,online:!!(active>>i&1),done:[],warm:[]}));
  const jobs=[];
  for(let i=0;i<runners.length;i++){
    for(const f of fixtures.filter(x=>retained[i].includes(x.id))){
      const id='retired.'+i+'.'+f.id;
      jobs.push({id,ms:31,fixture:f.id,on:[runners[i]]});
      list[i].jobs.push(id);cp[i].done.push(id);
      if(cp[i].online)cp[i].warm.push(f.id);
    }
  }
  jobs.push(...remaining);
  owners.forEach((owner,i)=>list[owner].jobs.push(remaining[i].id));
  return {suite:{runners,fixtures,jobs},matrix:{include:list.filter(r=>r.jobs.length).reverse()},checkpoints:cp.reverse()};
}
const two=['b','a'],fixtures=[{id:'x',ms:7},{id:'y',ms:3}];
// Exhaust three jobs on two surviving runners. Every job has any nonempty
// eligibility set and any one of {no fixture,x,y}; every runner has any
// subset of the two fixtures already prepared. Old jobs can be reordered.
for(let profile=0;profile<9**3;profile++)for(let live=0;live<16;live++){
  const remaining=[],owners=[];
  for(let j=0;j<3;j++){
    const code=Math.floor(profile/9**j)%9,mask=1+code%3;
    const on=two.filter((_,i)=>mask>>i&1);
    const job={id:'j'+j,ms:[3,5,9][j],on};
    if(code>=3)job.fixture=code>=6?'y':'x';
    remaining.push(job);owners.push(two.indexOf(on[0]));
  }
  const retained=two.map((_,i)=>fixtures.filter((f,k)=>live>>(2*i+k)&1).map(f=>f.id));
  verify(testInput(two,fixtures,3,retained,remaining,owners),live===5);
}
let seed=31739;
function rnd(n){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return (seed>>>7)%n;}
for(let t=0;t<1900;t++){
  const n=2+rnd(3),runners=Array.from({length:n},(_,i)=>'r'+i);
  const large=t%11===0,defs=Array.from({length:large?64:3},(_,i)=>({id:'F'+i,ms:rnd(25)+1}));
  const names=(large?[0,31,32,63]:[0,1,2]).map(i=>defs[i].id);
  const retained=runners.map(()=>names.filter(()=>rnd(2)));
  const jobs=[],owners=[];
  const active=t%3===0?(1<<n)-1:rnd(1<<n);
  const count=3+rnd(5);
  for(let p=0;p<count;p++){
    const mask=1+rnd((1<<n)-1);
    const avail=runners.filter((r,k)=>mask>>k&1);
    const job={id:'next-'+p,ms:1+rnd(21)};
    if(avail.length!==n||rnd(2))job.on=avail.reverse();
    if(rnd(6))job.fixture=names[rnd(names.length)];
    jobs.push(job);owners.push(runners.indexOf(avail[rnd(avail.length)]));
  }
  const input=testInput(runners,defs,active,retained,jobs,owners);
  for(const cp of input.checkpoints)cp.warm=cp.warm.filter(()=>rnd(4)!==0);
  verify(input,true);
}

// Eight workers, high-bit fixture aliases, delays above the signed 32-bit
// range, retained but unused fixtures and the full 128-job input boundary.
const workers=Array.from({length:8},(_,i)=>'runner'+i);
const big=Array.from({length:64},(_,k)=>({id:'f'+k,ms:1e9}));
const hot=workers.map((_,i)=>['f'+[0,31,32,63][i%4]]);
const locked=Array.from({length:120},(_,i)=>({
  id:'t'+i,ms:1e9-i,fixture:'f'+[0,31,32,63][(i%8)%4],
  on:i<118?[workers[i%8]]:[workers[7],workers[2],workers[0]]
}));
verify(testInput(workers,big,255,hot,locked,locked.map((_,i)=>i<118?i%8:2)),true);
for(const live of [0,1,2,3]){
  const x=testInput(two,fixtures,live,[['x'],['y']],[],[]);
  verify(x,true);
}
const clean=testInput(['constructor','toString','r'],fixtures,3,[['x'],[],['y']],
   [{id:'p',ms:1,fixture:'x'},{id:'q',ms:3,fixture:'y'},{id:'r',ms:1},{id:'s',ms:9}],
   [0,2,2,0]);
verify(clean,true);
const duplicate=structuredClone(clean);
delete duplicate.checkpoints[2].warm;
verify(duplicate,true);
function invalid(change,budget=15){
  const x=structuredClone(clean);
  const rows=x.matrix.include, cp=x.checkpoints;
  change(x,rows,cp);
  assert.throws(()=>resume(x,budget),TypeError);
  totals.negative++;
}
for(const edit of [
 (x,q,c)=>x.extra=1,(x,q,c)=>delete x.matrix,(x,q,c)=>delete x.checkpoints,
 (x,q,c)=>x.checkpoints={},(x,q,c)=>c.pop(),(x,q,c)=>c.splice(1,1),
 (x,q,c)=>c[1]=structuredClone(c[0]),(x,q,c)=>c[1].runner='new',
 (x,q,c)=>c[0].online=0,(x,q,c)=>delete c[2].online,(x,q,c)=>c[1].survives=true,
 (x,q,c)=>c[1].warm=['x'],(x,q,c)=>c[0].warm=['y'],
 (x,q,c)=>c[2].warm=['y'],(x,q,c)=>c[2].warm=['x','x'],(x,q,c)=>c[2].warm=null,
 (x,q,c)=>c[2].done=['s'],(x,q,c)=>c[2].done.push('s'),
 (x,q,c)=>c[2].done.push(c[2].done[0]),(x,q,c)=>delete c[1].done,
 (x,q,c)=>c[0].done=[c[2].done[0]],(x,q,c)=>c[2].done='p',
 (x,q,c)=>c[1].done=['r'],(x,q,c)=>x.matrix.include=[],
 (x,q,c)=>q[0].jobs.pop(),(x,q,c)=>q[1].jobs.pop(),
 (x,q,c)=>q[1].jobs.splice(1,1,'q'),(x,q,c)=>q[0].jobs.splice(1,1,'unknown'),
 (x,q,c)=>q[0].jobs=[],(x,q,c)=>q.push(structuredClone(q[1])),
 (x,q,c)=>q[0].jobs.push('s'),(x,q,c)=>q[0].runner='lost',
 (x,q,c)=>q[0].claimedFinish=0,(x,q,c)=>x.suite.jobs.push({id:'omitted',ms:1}),
 (x,q,c)=>x.suite.jobs[2].on=['toString'],(x,q,c)=>x.suite.jobs[1].on=['constructor'],
 (x,q,c)=>x.suite.jobs[1].ms=0,(x,q,c)=>x.suite.jobs[0].ms=1e9+1,
 (x,q,c)=>x.suite.jobs[0].fixture='missing',(x,q,c)=>x.suite.jobs[0].id='p',
 (x,q,c)=>x.suite.jobs[0].command='none',(x,q,c)=>x.suite.runners.push('extra')
])invalid(edit);
for(const bad of [-1,0.1,NaN,150001,Infinity,'0',null])invalid(()=>{},bad);


assert.equal(totals.feasible,12728);
assert.equal(totals.complete,4);
assert.equal(totals.blocked,839);
assert.equal(totals.exactLeaves,52710);
assert.equal(totals.bounded,5391);
assert.equal(totals.setupTies,225);
assert.equal(totals.improvedSetup,33);
assert.equal(totals.redispatched,177);
assert.equal(totals.negative,49);

console.log(JSON.stringify(totals));
