// Independent enumerator for completion time and setup cost. Node 18+.
// No planner routines are used inside the oracle or the matrix replay.
'use strict';
const assert=require('node:assert/strict');
const {join}=require('node:path');
const {spawnSync}=require('node:child_process');
const api=require('./shardshift.js');
const list=(n,f)=>Array.from({length:n},(_,i)=>f(i));
const target=(s,j)=>j.on||s.runners;
const better=(a,b)=>a.finishMs<b.finishMs||(a.finishMs===b.finishMs&&a.setupMs<b.setupMs);
const total=(a,b)=>a+b;
const stats={cases:0,assignments:0,runs:0,primaryOptimal:0,bothOptimal:0,
  secondaryOpen:0,primaryOpen:0,capActive:0,unlimitedOverCap:0,
  forcedSetupBoundStronger:0};

function replay(s,m){
  assert.deepEqual(Object.keys(m),['include']);
  const jobs=new Map(s.jobs.map(t=>[t.id,t]));
  const idle=new Set(s.runners);
  const costs=new Map((s.fixtures||[]).map(f=>[f.id,f.ms]));
  let finishMs=0,setupMs=0,workMs=0;
  for(const row of m.include){
    assert(idle.delete(row.runner)&&row.jobs.length>0);
    const active=new Set();
    let ms=0;
    for(const name of row.jobs){
      const j=jobs.get(name);
      assert(j&&target(s,j).includes(row.runner));
      jobs.delete(name);
      if(j.fixture&&!active.has(j.fixture)){
        ms+=costs.get(j.fixture);setupMs+=costs.get(j.fixture);
        active.add(j.fixture);
      }
      ms+=j.ms;workMs+=j.ms;
    }
    finishMs=Math.max(finishMs,ms);
  }
  assert.equal(jobs.size,0);
  return {finishMs,setupMs,workMs};
}

// Every complete vector of job owners is decoded separately. Setup is
// reconstructed by first occurrence on a runner. No DFS pruning is used.
function enumerate(s,m){
  const cap=replay(s,m).setupMs;
  const choices=s.jobs.map(j=>target(s,j).map(r=>s.runners.indexOf(r)));
  const fee=s.jobs.map(j=>s.fixtures?.find(f=>f.id===j.fixture)?.ms||0);
  const range=choices.reduce((n,rs)=>n*rs.length,1);
  let primary={finishMs:Infinity},limited={finishMs:Infinity},cheap=Infinity;
  const owners=[];
  for(let rank=0;rank<range;rank++){
    const load=s.runners.map(()=>0);
    let k=rank,setupMs=0;
    for(let j=0;j<choices.length;j++){
      const i=choices[j][k%choices[j].length];
      k=Math.floor(k/choices[j].length);
      owners[j]=i;
      load[i]+=s.jobs[j].ms;
      if(fee[j]){
        let seen=false;
        for(let t=0;t<j;t++)if(owners[t]===i&&s.jobs[t].fixture===s.jobs[j].fixture){seen=true;break;}
        if(!seen){load[i]+=fee[j];setupMs+=fee[j];}
      }
    }
    const pair={finishMs:Math.max(...load),setupMs};
    if(better(pair,primary))primary=pair;
    if(setupMs<=cap&&better(pair,limited))limited=pair;
    cheap=Math.min(cheap,setupMs);
  }
  stats.assignments+=range;
  return {primary,limited,cheap,cap};
}

// Check each subset certificate via direct enumeration of usable runner
// sets. This uses no suffix-table recurrence or job-order assumptions.
function activation(s){
  const subsets=list(2**s.runners.length,m=>s.runners.filter((_,j)=>m&(1<<j)));
  let best={ms:0};
  for(const rs of subsets){
    if(!rs.length)continue;
    const must=s.jobs.filter(j=>target(s,j).every(r=>rs.includes(r)));
    const workMs=must.map(x=>x.ms).reduce(total,0);
    let setupMs=0;
    for(const f of s.fixtures||[]){
      const jobs=must.filter(j=>j.fixture===f.id);
      if(!jobs.length)continue;
      let min=Infinity;
      for(const u of subsets){
        if(!u.every(r=>rs.includes(r)))continue;
        if(jobs.every(j=>target(s,j).some(r=>u.includes(r))))min=Math.min(min,u.length);
      }
      assert(Number.isFinite(min));setupMs+=min*f.ms;
    }
    const ms=Math.ceil((workMs+setupMs)/rs.length);
    if(ms>best.ms)best={ms,runners:rs,workMs,setupMs};
  }
  return best;
}

function check(s,m){
  const frozen=JSON.stringify([s,m]);
  const {primary,limited,cheap,cap}=enumerate(s,m);
  const bound=activation(s);
  assert(bound.ms<=primary.finishMs);
  if(bound.ms>api.schedule(s,0).lowerBound.ms)stats.forcedSetupBoundStronger++;
  if(limited.finishMs>primary.finishMs)stats.capActive++;
  for(const limit of [0,1+stats.cases%31,150000]){
    const outputs=[api.schedule(s,limit),api.audit(s,m,limit),api.auditWithinSetup(s,m,limit)];
    if(limit===150000&&outputs[1].setupMs>cap)stats.unlimitedOverCap++;
    for(const [idx,x] of outputs.entries()){
      const exact=idx===2?limited:primary;
      const y=replay(s,x.matrix);
      for(const prop of Object.keys(y))assert.equal(x[prop],y[prop]);
      assert(Number.isInteger(x.visited)&&Number.isInteger(x.primaryVisited));
      assert(0<=x.primaryVisited&&x.primaryVisited<=x.visited&&x.visited<=limit);
      assert.deepEqual(x.activationBound,bound);
      assert.equal(x.minSetupMs,cheap);
      assert(!better(x,exact));
      if(idx>0){
        assert(!better(replay(s,m),x));
        assert(x.finishMs-exact.finishMs<=x.gapUpperBoundMs);
      }
      if(idx===2){
        assert.equal(x.setupLimitMs,cap);assert(x.setupMs<=cap);
      }else assert(!('setupLimitMs' in x));
      if(x.optimal){assert.equal(x.finishMs,exact.finishMs);stats.primaryOptimal++;}
      else{assert.equal(x.visited,limit);stats.primaryOpen++;}
      if(x.setupOptimal){
        assert(x.optimal);
        assert.equal(x.setupMs,exact.setupMs);
        stats.bothOptimal++;
      }else{
        assert.equal(x.visited,limit);
        if(x.optimal)stats.secondaryOpen++;
      }
      if(limit===150000)assert(x.optimal&&x.setupOptimal);
      stats.runs++;
    }
  }
  assert.equal(JSON.stringify([s,m]),frozen);stats.cases++;
}

const suite=require('./policy-suite.json'), matrix=require('./policy-matrix.json');
check(suite,matrix);
const free=api.audit(suite,matrix),held=api.auditWithinSetup(suite,matrix);
assert.deepEqual([free.finishMs,free.setupMs,held.finishMs,held.setupMs],[400,200,500,100]);
assert(held.setupOptimal&&held.optimal&&held.action==='replace');
const triangle={runners:['x','y','z'],fixtures:list(3,i=>({id:'t'+i,ms:600})),
 jobs:list(9,i=>({id:'j'+i,ms:1,fixture:'t'+Math.floor(i/3),on:['x','y','z'].filter((_,j)=>i%3!==j)}))};
check(triangle,{include:triangle.runners.map((runner,i)=>({runner,jobs:triangle.jobs.filter((_,k)=>(k+1)%3===i).map(x=>x.id)}))});
const t=api.schedule(triangle);
assert.deepEqual([t.lowerBound.ms,t.activationBound.ms,t.minSetupMs,t.finishMs],[902,1203,3600,1203]);

let state=0xcb460f37;
const draw=n=>{state^=state<<13;state^=state>>>17;state^=state<<5;return (state>>>0)%n;};
for(let k=0;k<768;k++){
  const runners=list(1+draw(4),i=>'n'+i);
  const fixtures=list(draw(5),i=>({id:'cold'+i,ms:1+draw(150)}));
  const include=runners.map(runner=>({runner,jobs:[]}));
  const jobs=list(2+draw(7),i=>{
    const j={id:'task'+i,ms:1+draw(100)};
    if(fixtures.length&&draw(9))j.fixture=fixtures[draw(fixtures.length)].id;
    if(draw(2)){
      const on=runners.filter(()=>draw(2));
      j.on=on.length?on.reverse():[runners[draw(runners.length)]];
    }
    const on=j.on||runners;
    const r=on[draw(3)===0?draw(on.length):0];
    include[runners.indexOf(r)].jobs.unshift(j.id);
    return j;
  });
  check({runners,fixtures,jobs},{include:include.filter(r=>r.jobs.length).reverse()});
}

// Slots 31 and 63 use the sign bit in different fixture-state words.
const runners=list(8,i=>'node'+i),fixtures=list(64,i=>({id:'f'+i,ms:1e9-i}));
const jobs=list(128,i=>({id:'w'+i,ms:1e9-i,fixture:'f'+(i%64),on:[runners[i%8]]}));
for(let i=0;i<6;i++)jobs[31+i*16].on=[runners[7],runners[0]];
const hard={runners,fixtures,jobs};
check(hard,{include:runners.map((runner,i)=>({runner,jobs:jobs.filter((_,k)=>k%8===i).map(j=>j.id)}))});
assert(stats.secondaryOpen&&stats.primaryOpen&&stats.capActive);

function cli(args,code){
  const out=spawnSync(process.execPath,[join(__dirname,'shardshift.js'),...args],
    {cwd:__dirname,encoding:'utf8',timeout:15000,input:JSON.stringify(matrix)});
  assert.ifError(out.error);assert.equal(out.status,code);
  if(code){assert.equal(out.stdout,'');assert.match(out.stderr,/ShardShift:/);}
  else assert.equal(out.stderr,'');
  return out.stdout;
}
const flags=['policy-suite.json','--audit=-','--hold-setup'];
assert.deepEqual(JSON.parse(cli([...flags,'--json'],0)),held);
assert.deepEqual(JSON.parse(cli([...flags,'--matrix'],0)),held.matrix);
assert.equal(cli(flags,0).trim(),api.format(held));
cli(['--hold-setup'],2);
cli([...flags,'--hold-setup'],2);
cli(['policy-suite.json','--audit=audit-matrix.json','--hold-setup'],2);
assert.throws(()=>api.auditWithinSetup(suite,{include:[]}),TypeError);
assert.throws(()=>api.auditWithinSetup(suite,matrix,-1),TypeError);
console.log(JSON.stringify(stats,null,2));
