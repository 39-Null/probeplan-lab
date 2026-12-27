// Independent finite oracle. Enumerate every legal layout, then actually
// add every admissible delay subset to the raw jobs on their runners.
'use strict';
const a=require('node:assert/strict');
const cli=require('node:child_process').spawnSync;
const S=require('./shardshift.js'), example=require('./stress.json');
const copy=x=>JSON.parse(JSON.stringify(x));
let seed=1236208, layouts=0,scenarios=0,instances=0,small=0;
function random(n){seed=(Math.imul(1664525,seed)+1013904223)>>>0;return Math.floor(seed/4294967296*n);}
function less(x,y){for(const i of [0,1,2])if(x[i]!==y[i])return x[i]<y[i];return false;}
function oracle(input){
  const {suite,matrix,maxSlow,slackMs=0,overruns}=input;
  const {jobs,fixtures=[],runners}=suite;
  const byName=new Map(jobs.map((x,i)=>[x.id,i]));
  const events=[];
  for(let mask=0;mask<2**overruns.length;mask++){
    const chosen=overruns.filter((x,i)=>mask&(1<<i));
    if(chosen.length<=maxSlow)events.push(chosen);
  }
  function test(place){
    layouts++;
    const times=runners.map(()=>0),seen=new Set();
    let setup=0;
    jobs.forEach((job,i)=>{
      const m=place[i];
      a((job.on||runners).includes(runners[m]));
      times[m]+=job.ms;
      const key=m+'/'+job.fixture;
      if(job.fixture&&!seen.has(key)){
        seen.add(key);
        const t=fixtures.find(f=>f.id===job.fixture).ms;
        setup+=t;times[m]+=t;
      }
    });
    let peak=0;
    for(const slow of events){
      const t=times.slice();scenarios++;
      for(const x of slow)t[place[byName.get(x.id)]]+=x.extraMs;
      peak=Math.max(peak,...t);
    }
    return [peak,Math.max(...times),setup];
  }
  const from=m=>jobs.map(j=>runners.indexOf(m.include.find(row=>row.jobs.includes(j.id)).runner));
  const base=test(from(matrix));
  let best=base;
  function go(slots){
    const j=jobs[slots.length];
    if(!j){
      const x=test(slots);
      if(x[1]<=base[1]+slackMs&&less(x,best))best=x;
      return;
    }
    for(const r of j.on||runners)go(slots.concat(runners.indexOf(r)));
  }
  go([]);
  const obj=q=>[q.worstMs,q.finishMs,q.setupMs];
  for(const budget of [0,random(20),35000]){
    const q=S.stress(input,budget);
    a(q.visited<=budget);
    a.deepEqual(obj(q),test(from(q.matrix)));
    a.deepEqual(obj(q.current),base);
    a.equal(q.nominalLimitMs,base[1]+slackMs);
    a(q.finishMs<=q.nominalLimitMs);
    a(!less(base,obj(q))&&!less(obj(q),best));
    a(q.lowerBound.ms<=best[0]&&q.gapUpperBoundMs>=q.worstMs-best[0]);
    a.equal(q.action,less(obj(q),base)?'replace':'keep');
    if(q.optimal)a.equal(q.worstMs,best[0]);
    if(q.tieBreakProven)a.deepEqual(obj(q),best);
    if(!budget)a.deepEqual(obj(q),base);
    if(budget===35000){a(q.optimal&&q.tieBreakProven);a.deepEqual(obj(q),best);}
    if(!q.optimal)small++;
    a(q.witness.slow.length<=maxSlow);
    const witness=q.shards.find(s=>s.runner===q.witness.runner);
    let delay=0;
    for(const id of q.witness.slow){
      a(witness.jobs.includes(id));delay+=overruns.find(x=>x.id===id).extraMs;
    }
    a.equal(witness.finishMs+delay,q.worstMs);
  }
  instances++;
}
oracle(example);
a.equal(S.stress(example).worstMs,15500);
a.equal(S.stress({...example,slackMs:0}).worstMs,19000);
a.equal(S.stress(example).current.worstMs,19000);
for(let z=0;z<760;z++){
  const runners=Array.from({length:1+random(3)},(_,i)=>'r'+i);
  const jobs=[],fixtures=[{id:'db',ms:1+random(14)},{id:'tool',ms:1+random(11)}];
  const overruns=[],rows=runners.map(runner=>({runner,jobs:[]}));
  const count=1+random(7);
  for(let j=0;j<count;j++){
    const id='job'+j;
    let on=runners.filter(()=>random(4)>0);
    if(!on.length)on=[runners[random(runners.length)]];
    const job={id,ms:1+random(30),on};
    if(random(3))job.fixture=fixtures[random(2)].id;
    jobs.push(job);
    if(random(4))overruns.push({id,extraMs:1+random(40)});
    rows.find(r=>r.runner===on[0]).jobs.push(id);
  }
  const src={suite:{jobs,fixtures,runners},maxSlow:random(1+overruns.length),
    matrix:{include:rows.filter(x=>x.jobs.length)},slackMs:random(17),overruns};
  const snap=copy(src);
  oracle(src);
  a.deepEqual(src,snap);
}
const counted=S.stress(example);
a.equal(counted.coverage.covered,1);
a.equal(counted.coverage.total,3);
a.deepEqual(counted.coverage.checks.map(x=>[x.run,x.covered,x.slower,x.above,x.beforeMs,x.afterMs,x.savedMs]),[
  ['browser-slow',true,2,[],19000,14500,4500],['build-slow',false,1,['build'],12700,13200,-500],
  ['all-slow',false,3,[],11300,11000,300]]);
const {coverage,...withTraces}=counted;
const {coverage:none,...withoutTraces}=S.stress({...example,observations:[]});
a.deepEqual(withTraces,withoutTraces);
a.equal(none.total,0);
const invalid=[
 x=>x.observations.push(x.observations[0]),x=>x.observations[0].jobs.pop(),
 x=>x.observations[0].jobs[0].id='unit',x=>x.observations[0].jobs[2].ms=0,
 x=>x.observations=Array(65),x=>x.observations[1].jobs[0].id='missing',
 x=>x.observations[0].jobs[2].wrong=5, x=>x.observations=false,
 x=>x.maxSlow=-1,x=>x.maxSlow=0.5,x=>x.maxSlow=4,x=>x.slackMs=-1,x=>x.maxSlow='1',
 x=>x.overruns.push(x.overruns[0]),x=>x.overruns[0].id='absent',x=>x.overruns[0].extraMs=0,
 x=>x.overruns[0].extraMs=1e9,x=>x.overruns[0].field='x',x=>x.misspelt=true,
 x=>x.matrix.include[0].jobs.pop(),x=>x.matrix.include.reverse()[0].runner='linux-a',
 x=>x.matrix.include[0].jobs[0]='unit',x=>x.suite.jobs[3].on=['linux-a'],
 x=>delete x.matrix,x=>x.overruns=null,x=>x.slackMs=1e9+1,x=>x.overruns[1].extraMs=1.2
];
for(const mutate of invalid){const x=copy(example);mutate(x);a.throws(()=>S.stress(x));}
for(const n of [-1,150001,0.5,NaN])a.throws(()=>S.stress(example,n));
const tool=(...args)=>cli(process.execPath,[require.resolve('./shardshift.js'),...args],
  {input:JSON.stringify(example),encoding:'utf8',timeout:8000});
for(const flags of [[],['--resume','-'],['--audit=a','-'],['--journal','-'],['--stress','-'],['--hold-setup','-'],['--receipts=x','-']]){
  const q=tool('--stress',...flags);a.equal(q.status,2);a.equal(q.stdout,'');
}
for(const f of ['--matrix','--json']){
  const p=tool('--stress','-',f);a.equal(p.status,0,p.stderr);
  const result=S.stress(example);
  a.deepEqual(JSON.parse(p.stdout),f==='--matrix'?result.matrix:result);
}
console.log(JSON.stringify({instances,layouts,scenarios,invalid:invalid.length,bounded:small}));
