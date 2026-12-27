// Independent replay of the fixed schedule and each event trace.
'use strict';
const assert=require('node:assert/strict');
const {workQueue,simulateQueue}=require('./shardshift.js');
const demo=require('./queue.json');
const fresh=()=>JSON.parse(JSON.stringify(demo));
let cases=0,moves=0,faster=0,invalid=0;
function reject(fn){
  assert.throws(fn,TypeError);
  invalid++;
}
function check(e){
  const q=simulateQueue(e);
  const {suite,matrix,actual}=e;
  const costs=new Map(actual.map(x=>[x.id,x.ms]));
  const jobs=new Map(suite.jobs.map(x=>[x.id,x]));
  const setups=new Map((suite.fixtures||[]).map(f=>[f.id,f.ms]));
  let fixed=0,originalSetup=0;
  const planned=new Map(),owners=new Map();
  for(const row of matrix.include){
    let t=0;
    const prepared=new Set();
    for(const id of row.jobs){
      const {fixture}=jobs.get(id);
      if(fixture&&!prepared.has(fixture)){
        prepared.add(fixture);
        t+=setups.get(fixture);
        originalSetup+=setups.get(fixture);
      }
      planned.set(id,t);owners.set(id,row.runner);t+=costs.get(id);
    }
    fixed=Math.max(fixed,t);
  }
  assert.equal(q.fixedMs,fixed);
  assert.equal(q.originalSetupMs,originalSetup);
  const busy=new Map(),ready=new Map(),seen=new Set();
  let end=0,fee=0,setup=0,moved=0;
  for(const x of q.timeline){
    const j=jobs.get(x.id);
    assert(j&&!seen.has(x.id));
    seen.add(x.id);
    assert((j.on||suite.runners).includes(x.runner));
    assert.equal(x.from,owners.get(x.id));
    assert(x.atMs>=(busy.get(x.runner)||0));
    if(!ready.has(x.runner))ready.set(x.runner,new Set());
    const set=ready.get(x.runner);
    const prepare=j.fixture&&!set.has(j.fixture)?j.fixture:null;
    const charge=x.from===x.runner?0:e.handoffMs||0;
    if(x.from!==x.runner){
      assert(!prepare);
      assert(x.startMs<=x.earliestStaticMs&&x.earliestStaticMs<=planned.get(x.id));
      moved++;
    }
    const cold=prepare?setups.get(prepare):0;
    if(prepare)set.add(prepare);
    assert.equal(x.prepare,prepare);
    assert.equal(x.setupMs,cold);
    assert.equal(x.handoffMs,charge);
    assert.equal(x.atMs+charge+cold,x.startMs);
    assert.equal(x.staticStartMs,planned.get(x.id));
    assert(x.startMs<=x.staticStartMs);
    assert.equal(x.startMs+costs.get(x.id),x.endMs);
    busy.set(x.runner,x.endMs);
    end=Math.max(x.endMs,end);setup+=cold;fee+=charge;
  }
  assert.equal(seen.size,jobs.size);
  assert.equal(q.moved,moved);
  assert.equal(q.setupMs,setup);
  assert.equal(q.totalHandoffMs,fee);
  assert.equal(end,q.finishMs);
  assert.equal(q.savedMs,fixed-end);
  assert(setup<=originalSetup&&fixed>=end);
  return q;
}
const example=check(demo);
assert.equal(example.savedMs,2250);
assert.equal(example.moved,2);
const {actual,...request}=fresh();
const run=workQueue(request);
const first=run.first.issued;
assert.deepEqual(first.map(x=>x.id),['build','docs']);
const done=(runner,id)=>({runner,id});
first[0].id='a caller may edit their copy';
reject(()=>run.complete(100,[]));
reject(()=>run.complete(100,[done('west','docs'),done('east','lint')]));
reject(()=>run.complete(100,[done('west','docs'),done('west','docs')]));
reject(()=>run.complete(0,[done('west','docs')]));
const transfer=run.complete(1250,[done('west','docs')]);
assert.equal(transfer.issued[0].id,'unit');
assert.equal(transfer.issued[0].startMs,1325);
reject(()=>run.complete(1249,[done('east','build')]));
reject(()=>run.complete(1325,[done('west','unit')]));
reject(()=>run.complete(1350,[done('west','docs')]));
assert.equal(run.complete(1975,[done('west','unit')]).issued[0].id,'lint');
assert.deepEqual(run.complete(3650,[done('west','lint')]).issued,[]);
assert.equal(run.complete(4600,[done('east','build')]).issued[0].prepare,'browser');
assert(run.complete(6500,[done('east','checkout')]).complete);
reject(()=>run.complete(6600,[done('east','checkout')]));
// A fee exactly equal to the lead is allowed. One extra millisecond is not.
for(const fee of [902,903]){
  const state=workQueue({...request,handoffMs:fee});
  assert.equal(state.complete(1250,[done('west','docs')]).issued.length,fee===902?1:0);
}
reject(()=>workQueue(demo));
for(const edit of [
 e=>e.actual.pop(),e=>e.actual[0].id='unit',e=>e.actual[0].ms=0,
 e=>e.actual[0].ms=1.5,e=>e.actual[0].ms=1e9+1,e=>e.actual[0].extra=true,
 e=>e.handoffMs=-1,e=>e.handoffMs=1.5,e=>e.minServiceMs=0,
 e=>e.minServiceMs=1000,e=>{e.minServiceMs=10;e.actual[0].ms=9;},
 e=>e.matrix.include[0].jobs.push('docs'),e=>e.matrix.include[1].jobs=['unit'],
 e=>e.matrix.include[0].jobs.pop(),e=>e.suite.jobs[1].on=['west']
]){
  const v=fresh();edit(v);reject(()=>simulateQueue(v));
}
const single={suite:{runners:['a'],jobs:[{id:'toString',ms:1}]},
  matrix:{include:[{runner:'a',jobs:['toString']}]},actual:[{id:'toString',ms:1}]};
assert.equal(check(single).savedMs,0);
// Same event set in either order yields the same next assignments.
const joint=workQueue(request),other=workQueue(request),batch=[done('east','build'),done('west','docs')];
assert.deepEqual(joint.complete(1200,batch),other.complete(1200,batch.slice().reverse()));
// Exhaust every initial assignment and all service vectors in a small grid.
// Zero, small and prohibitive transfer charges exercise three regimes.
for(let flags=0;flags<4;flags++)for(let mask=0;mask<16;mask++){
  const runners=['a','b'],by=[[],[]];
  const jobs=[0,1,2,3].map(i=>{
    const id='j'+i,k=mask>>i&1;by[k].push(id);
    return {id,ms:3+i,...(flags&1&&i!==2?{fixture:'f'}:{}),...(flags&2&&i===3?{on:[runners[k]]}:{})};
  });
  const suite={runners,fixtures:[{id:'f',ms:3}],jobs};
  const matrix={include:runners.map((runner,i)=>({runner,jobs:by[i]})).filter(x=>x.jobs.length)};
  for(let pattern=0;pattern<81;pattern++)for(const handoffMs of [0,1,30]){
    const actual=jobs.map((j,i)=>({id:j.id,ms:[1,3,7][Math.floor(pattern/(3**i))%3]}));
    const v=check({suite,matrix,handoffMs,actual});
    cases++;moves+=v.moved;faster+=v.savedMs>0;
  }
}
// Also exercise a full 128-job matrix, positive floor and large clocks.
const workers=Array.from({length:8},(_,i)=>'r'+i);
const many=Array.from({length:128},(_,i)=>({id:'job'+i,ms:1e9}));
const large=check({suite:{runners:workers,jobs:many},matrix:{include:[{runner:'r0',jobs:many.map(j=>j.id)}]},
  actual:many,handoffMs:1e9,minServiceMs:1e9});
assert(large.finishMs>2**32);
console.log(JSON.stringify({cases,moves,faster,invalid,largeSaved:large.savedMs}));
