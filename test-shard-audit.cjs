// Node 18+. Optional argument: a trusted previous ShardShift module.
// No writes or dependencies. All inputs and costs are synthetic.
'use strict';
const assert=require('node:assert/strict');
const {join,resolve}=require('node:path');
const {spawnSync}=require('node:child_process');
const api=require('./shardshift.js');
const suite=require('./audit-suite.json');
const matrix=require('./audit-matrix.json');
const old=process.argv[2]?require(resolve(process.argv[2])):null;
assert(process.argv.length<=3,'Only one prior module may be supplied');
const stats={small:0,assignments:0,medium:0,audits:0,keep:0,replace:0,certified:0,
  rejected:0,cli:0,comparisons:{}};
const list=(n,f)=>Array.from({length:n},(_,i)=>f(i));
const allowed=(s,t)=>t.on||s.runners;
const canonical=(s,m)=>s.runners.map(name=>m.include.find(x=>x.runner===name)?.jobs||[]);
const toMatrix=(s,rows)=>({include:rows.map((jobs,i)=>({runner:s.runners[i],jobs}))
  .filter(row=>row.jobs.length).reverse()});

// Reconstruct two timelines without calling replay or using the solver's
// preprocessed jobs. Cold starts are determined by first use in each row.
function independent(s,m){
  const remaining=new Set(s.jobs.map(j=>j.id));
  assert.equal(new Set(m.include.map(x=>x.runner)).size,m.include.length);
  for(const row of m.include)assert(s.runners.includes(row.runner)&&row.jobs.length);
  let workMs=0,setupMs=0;
  const shards=canonical(s,m).map((jobs,i)=>{
    const runner=s.runners[i],steps=[],hot=new Set();
    let finishMs=0;
    function step(kind,id,cost){
      steps.push({kind,id,startsMs:finishMs,endsMs:finishMs+cost});
      finishMs+=cost;
    }
    for(const id of jobs){
      const job=s.jobs.find(j=>j.id===id);
      assert(remaining.delete(id)&&allowed(s,job).includes(runner));
      if(job.fixture&&!hot.has(job.fixture)){
        const ms=s.fixtures.find(f=>f.id===job.fixture).ms;
        step('setup',job.fixture,ms);
        setupMs+=ms;hot.add(job.fixture);
      }
      step('job',id,job.ms);workMs+=job.ms;
    }
    return {runner,jobs,steps,finishMs};
  });
  assert.equal(remaining.size,0);
  return {shards,workMs,setupMs,finishMs:Math.max(...shards.map(x=>x.finishMs))};
}

// Mixed ownership: a job contributes its duration and a setup only if
// no earlier job on the same machine has requested the fixture.
function enumerate(s){
  const owner=[],loads=s.runners.map(()=>0);
  let best=Infinity;
  function visit(k){
    if(k===s.jobs.length){
      stats.assignments++;
      best=Math.min(best,Math.max(...loads));
      return;
    }
    const job=s.jobs[k];
    for(const runner of allowed(s,job)){
      const i=s.runners.indexOf(runner);
      let cost=job.ms;
      if(job.fixture&&!owner.some((r,j)=>r===runner&&s.jobs[j].fixture===job.fixture))
        cost+=s.fixtures.find(f=>f.id===job.fixture).ms;
      owner.push(runner);loads[i]+=cost;
      visit(k+1);
      owner.pop();loads[i]-=cost;
    }
  }
  visit(0);
  return best;
}
function review(s,m,budget,optimum){
  const snapshot=JSON.stringify([s,m]);
  const x=api.audit(s,m,budget);
  assert.equal(JSON.stringify([s,m]),snapshot);
  assert.deepEqual(x.current,independent(s,m));
  const dispatch=independent(s,x.matrix);
  for(const k of Object.keys(dispatch))assert.deepEqual(x[k],dispatch[k]);
  assert.equal(x.baselineMs,x.current.finishMs);
  assert.equal(x.savedMs,x.baselineMs-x.finishMs);
  assert.equal(x.setupDeltaMs,x.setupMs-x.current.setupMs);
  assert(x.savedMs>=0&&(x.savedMs>0||x.setupDeltaMs<=0));
  assert.equal(x.action,x.savedMs||x.setupDeltaMs<0?'replace':'keep');
  assert.equal(x.gapUpperBoundMs,x.optimal?0:x.finishMs-x.lowerBound.ms);
  assert(x.gapUpperBoundMs>=0&&x.visited<=budget);
  if(x.action==='keep')assert.deepEqual(canonical(s,m),canonical(s,x.matrix));
  if(optimum!==undefined){
    assert(x.lowerBound.ms<=optimum&&optimum<=x.finishMs);
    assert(x.finishMs-optimum<=x.gapUpperBoundMs);
    if(x.optimal||budget===150000){
      assert(x.optimal);
      assert.equal(x.finishMs,optimum);
    }
  }
  stats.audits++;stats[x.action]++;
  if(x.optimal)stats.certified++;
  return x;
}
function compare(s,budget,group){
  const next=api.schedule(s,budget);
  assert.equal(independent(s,next.matrix).finishMs,next.finishMs);
  if(!old)return next;
  const prior=old.schedule(s,budget);
  const key=group+'-'+budget;
  const c=stats.comparisons[key]??={runs:0,faster:0,slower:0,lessSetupAtTie:0,
    moreSetupAtTie:0,oldTotalMs:0,newTotalMs:0};
  c.runs++;c.oldTotalMs+=prior.finishMs;c.newTotalMs+=next.finishMs;
  if(next.finishMs<prior.finishMs)c.faster++;
  else if(next.finishMs>prior.finishMs)c.slower++;
  else if(next.setupMs<prior.setupMs)c.lessSetupAtTie++;
  else if(next.setupMs>prior.setupMs)c.moreSetupAtTie++;
  assert(next.finishMs<=prior.finishMs);
  return next;
}

// The old rotation and single-job seeds can pair big bundles together.
// Two (7,1) and two (5,3) pairs meet the capacity lower bound exactly.
const sizes=[1,3,5,7,1,3,5,7];
const packed={runners:list(4,i=>'r'+i),fixtures:sizes.map((_,i)=>({id:'f'+i,ms:1000})),
  jobs:sizes.flatMap((n,i)=>list(n,j=>({id:'j'+i+'_'+j,ms:100,fixture:'f'+i})))};
for(const budget of [0,35000,150000]){
  const x=api.schedule(packed,budget);
  assert(x.optimal&&x.finishMs===2800&&x.lowerBound.ms===2800&&x.visited===0);
  assert.deepEqual(api.audit(packed,x.matrix,budget).action,'keep');
  if(old)stats['oldPackedMs'+budget]=old.schedule(packed,budget).finishMs;
}
const tie=review(suite,matrix,0,700);
assert.equal(tie.setupDeltaMs,-500);
assert.equal(tie.savedMs,0);
assert.equal(tie.action,'replace');
assert.equal(tie.matrix.include.length,2);
assert.equal(review(suite,tie.matrix,0,700).action,'keep');
const balanced={runners:['a','b'],jobs:[3,3,2,2,2].map((ms,i)=>({id:'t'+i,ms}))};
const good=toMatrix(balanced,[['t1','t0'],['t3','t4','t2']]);
assert.equal(api.schedule(balanced,0).finishMs,7);
assert.equal(review(balanced,good,0,6).action,'keep');
assert.equal(review(balanced,toMatrix(balanced,[balanced.jobs.map(t=>t.id),[]]),0,6).gapUpperBoundMs,1);
const split={runners:['a','b'],fixtures:[{id:'f',ms:10}],
  jobs:['x','y'].map(id=>({id,ms:100,fixture:'f'}))};
const faster=review(split,toMatrix(split,[['x','y'],[]]),0,110);
assert.equal(faster.savedMs,100);
assert.equal(faster.setupDeltaMs,10);
if(old)assert.deepEqual(api.schedule(api.sample).matrix,old.schedule(old.sample).matrix);

let state=0x6b2d95a4;
const draw=n=>((state=(Math.imul(1664525,state)+1013904223)>>>0)>>>7)%n;
function workload(large){
  const runners=list(large?3+draw(5):2+draw(3),i=>'r'+i);
  const fixtures=list(large?3+draw(9):1+draw(4),i=>({id:'f'+i,ms:1+draw(400)}));
  const rows=runners.map(()=>[]);
  const jobs=list(large?16+draw(30):2+draw(7),i=>{
    const job={id:'j'+i,ms:1+draw(100)};
    if(draw(8))job.fixture=fixtures[draw(fixtures.length)].id;
    if(draw(3)===0){
      const on=runners.filter(()=>draw(2));
      job.on=on.length?on.reverse():[runners[draw(runners.length)]];
    }
    const eligible=job.on||runners;
    rows[runners.indexOf(eligible[draw(eligible.length)])].unshift(job.id);
    return job;
  });
  const s={runners,fixtures,jobs};
  return [s,toMatrix(s,rows)];
}
for(let i=0;i<500;i++){
  const [s,m]=workload(false);
  const min=enumerate(s);
  stats.small++;
  for(const budget of [0,5,150000]){
    const x=compare(s,budget,'small');
    const a=review(s,m,budget,min);
    assert(a.finishMs<=x.finishMs);
    if(budget===150000)assert.equal(x.finishMs,min);
  }
}
for(let i=0;i<80;i++){
  const [s,m]=workload(true);
  stats.medium++;
  for(const budget of [0,35000]){
    const x=compare(s,budget,'medium');
    const a=review(s,m,budget);
    assert(a.finishMs<=x.finishMs);
  }
}

const [mac,b,a]=matrix.include;
for(const bad of [null,{},[{runner:'x'}],{include:[]},{include:[null]},
  {include:[mac,,a]},{include:[mac,b,b]},{include:[mac,a]},{...matrix,run:'x'},
  {include:[mac,b,{...a,elapsed:1}]},{include:[mac,b,{...a,jobs:[]}]},
  {include:[mac,b,{...a,jobs:[,]}]},{include:[mac,b,{...a,jobs:['invoices']}]},
  {include:[mac,b,{...a,jobs:['missing']}]},{include:[mac,b,{...a,jobs:['../x']}]},
  {include:[mac,b,{...a,runner:'ghost'}]},{include:[mac,b,{...a,runner:'linux-a;cmd'}]},
  {include:[{...mac,jobs:['accounts']},b,{...a,jobs:['app']}]},
  {include:[mac,b,{...a,jobs:['accounts','accounts']}]},
  JSON.parse('{"include":[],"__proto__":{"runner":"ghost"}}')]){
  assert.throws(()=>api.audit(suite,bad),TypeError);
  stats.rejected++;
}
function cli(args,input='',status=0){
  const p=spawnSync(process.execPath,[join(__dirname,'shardshift.js'),...args],
    {cwd:__dirname,input,encoding:'utf8',timeout:10000});
  assert.ifError(p.error);
  assert.equal(p.status,status,p.stderr);
  if(status){assert.equal(p.stdout,'');assert.match(p.stderr,/ShardShift:/);}
  else assert.equal(p.stderr,'');
  stats.cli++;
  return p.stdout.trim();
}
const file='audit-suite.json',opt='--audit=audit-matrix.json';
assert.deepEqual(JSON.parse(cli([file,opt,'--json','--budget=0'])),tie);
assert.deepEqual(JSON.parse(cli([opt,'-','--matrix'],JSON.stringify(suite))),tie.matrix);
assert.deepEqual(JSON.parse(cli([file,'--audit=-','--json'],'\ufeff'+JSON.stringify(matrix))),tie);
assert.equal(cli([file,opt]),api.format(tie));
for(const args of [[file,'--audit='],[file,opt,opt],[opt],['-','--audit=-'],
  [file,'--audit=-','--json'],[file,opt,'--matrix','--json'],[file,opt,'--budget=150001']])
  cli(args,'{}',2);
cli([file,'--audit=-'],'{"include":',2);
console.log(JSON.stringify(stats,null,2));
