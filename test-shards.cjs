// Run with Node.js 18+ using: node test-shards.cjs
// No fixtures on disk, network, commands from input or external dependencies.
'use strict';
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const api = require('./shardshift.js');
const script = path.join(__dirname, 'shardshift.js');
const stats = {randomSuites:0, enumeratedAssignments:0, schedulesChecked:0, certified:0,
  budgetExhausted:0, zeroBudgetSuboptimal:0, setupSharing:0, restricted:0, invalid:0, cli:0};
let state = 0x68a14cee;
function draw(n) {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) % n;
}
const range = (n, fn) => Array.from({length:n}, (_,i) => fn(i));
const allowed = (s,j) => s.runners.filter(r => j.on === undefined || j.on.includes(r));
const fees = s => new Map((s.fixtures || []).map(f => [f.id, f.ms]));
function suite() {
  const runners = range(1+draw(4),i => 'r'+i);
  const fixtures = range(draw(5),i => ({id:'f'+i, ms:1+draw(60)}));
  const jobs = range(1+draw(7),i => {
    const t = {id:'j'+i, ms:1+draw(30)};
    if (fixtures.length && draw(4)) t.fixture=fixtures[draw(fixtures.length)].id;
    if (draw(3)) {
      const subset = runners.filter(() => draw(2));
      t.on = subset.length ? subset.reverse() : [runners[draw(runners.length)]];
    }
    return t;
  });
  return {runners,fixtures,jobs};
}

// Mixed-radix enumeration. Recompute costs at every complete assignment,
// without using the solver's ordering, bounds, branch pruning or replay.
function optimum(s) {
  const cost = fees(s);
  const choices = s.jobs.map(t => allowed(s,t).map(r => s.runners.indexOf(r)));
  const total = choices.reduce((prod,a) => prod*a.length,1);
  stats.enumeratedAssignments += total;
  let best = Infinity;
  for (let rank=0;rank<total;++rank) {
    const load = s.runners.map(() => 0);
    const activated = new Set();
    let q=rank;
    for(let i=0;i<s.jobs.length;++i) {
      const a = choices[i], runner = a[q%a.length], j=s.jobs[i];
      q=Math.floor(q/a.length);
      const key=runner+':'+j.fixture;
      load[runner]+=j.ms;
      if(j.fixture && !activated.has(key)) load[runner]+=cost.get(j.fixture);
      activated.add(key);
    }
    best=Math.min(best, Math.max(...load));
  }
  return best;
}

// Replay from the dispatch matrix alone. A setup is charged once per runner
// even if jobs requiring another fixture intervene.
function reconstruct(s, matrix) {
  const pending = new Map(s.jobs.map(j => [j.id,j])), cost=fees(s);
  const batches=new Map();
  for(const {runner,jobs} of matrix.include) {
    assert(s.runners.includes(runner) && jobs.length && !batches.has(runner));
    batches.set(runner,jobs);
  }
  let workMs=0, setupMs=0;
  const shards=s.runners.map(runner => {
    const steps=[], warmed=new Set(), jobs=batches.get(runner)||[];
    let finishMs=0;
    function step(kind,id,ms) {
      const startsMs=finishMs;
      finishMs+=ms;
      steps.push({kind,id,startsMs,endsMs:finishMs});
    }
    for(const id of jobs){
      const j=pending.get(id);
      assert(j && allowed(s,j).includes(runner));
      pending.delete(id);
      if(j.fixture && !warmed.has(j.fixture)){
        warmed.add(j.fixture);
        setupMs+=cost.get(j.fixture);
        step('setup',j.fixture,cost.get(j.fixture));
      }
      workMs+=j.ms;
      step('job',id,j.ms);
    }
    return {runner,jobs,steps,finishMs};
  });
  assert.equal(pending.size,0);
  return {shards,workMs,setupMs,finishMs:Math.max(...shards.map(s => s.finishMs))};
}
function rotation(s) {
  const include=s.runners.map(runner => ({runner,jobs:[]}));
  s.jobs.forEach((j,k) => {
    const a=allowed(s,j);
    include[s.runners.indexOf(a[k%a.length])].jobs.push(j.id);
  });
  return reconstruct(s,{include:include.filter(r=>r.jobs.length)}).finishMs;
}
function certificate(s,b) {
  const cost=fees(s);
  if (b.kind==='single job') {
    const j=s.jobs.find(t => t.id===b.id);
    assert.equal(b.ms,j.ms+(cost.get(j.fixture)||0));
  } else {
    assert.equal(b.kind,'capacity');
    assert(b.runners.length && b.runners.every(x => s.runners.includes(x)));
    assert.equal(new Set(b.runners).size,b.runners.length);
    const must=s.jobs.filter(j => allowed(s,j).every(r => b.runners.includes(r)));
    assert.deepEqual(b.mandatory,must.map(j => j.id));
    const cold=new Set(must.map(j => j.fixture).filter(Boolean));
    const load=must.reduce((z,j) => z+j.ms,0)+Array.from(cold).reduce((z,id)=>z+cost.get(id),0);
    assert.equal(b.load,load);
    assert.equal(b.ms,Math.ceil(load/b.runners.length));
  }
}
function check(s,budget,exact) {
  const x=api.schedule(s,budget);
  stats.schedulesChecked++;
  const replay=reconstruct(s,JSON.parse(JSON.stringify(x.matrix)));
  for (const k of Object.keys(replay)) assert.deepEqual(x[k],replay[k]);
  assert.deepEqual(api.replay(s,replay.shards.map(r => r.jobs)),replay);
  assert.deepEqual(x.matrix.include,replay.shards.filter(r=>r.jobs.length).map(({runner,jobs})=>({runner,jobs})));
  assert.equal(x.baselineMs,rotation(s));
  assert.equal(x.savedMs,x.baselineMs-x.finishMs);
  assert(x.savedMs>=0 && Number.isInteger(x.visited) && x.visited>=0 && x.visited<=budget);
  certificate(s,x.lowerBound);
  assert(x.lowerBound.ms<=exact && exact<=x.finishMs);
  if (x.optimal) {
    assert.equal(x.finishMs,exact);
    stats.certified++;
  } else {
    assert.equal(x.visited,budget);
    stats.budgetExhausted++;
  }
  if (!budget && x.finishMs>exact) stats.zeroBudgetSuboptimal++;
  return x;
}

for(let k=0;k<2000;k++) {
  const s=suite(), snapshot=JSON.stringify(s), exact=optimum(s);
  stats.randomSuites++;
  if(s.jobs.some(t=>allowed(s,t).length<s.runners.length)) stats.restricted++;
  if(s.fixtures.some(f=>s.jobs.filter(j=>j.fixture===f.id).length>1)) stats.setupSharing++;
  let last=Infinity;
  for(const budget of [0,1,7,150000]) {
    const result=check(s,budget,exact);
    assert(result.finishMs<=last);
    last=result.finishMs;
    if (budget===150000) {
      assert(result.optimal);
      assert.deepEqual(result,api.schedule(s,budget));
    }
  }
  assert.equal(JSON.stringify(s),snapshot);
}
assert(stats.zeroBudgetSuboptimal>0 && stats.budgetExhausted>0);

// Every boundary size at once. The maximal serialized cost exceeds 32-bit integers.
const large={runners:range(8,i=>'m'+i), fixtures:range(64,i=>({id:'lib'+i,ms:1e9})),
  jobs:range(128,i=>({id:'a'.repeat(61)+String(i).padStart(3,'0'),ms:1e9,fixture:'lib'+(i%64),on:['m7']}))};
const big=check(large,0,192e9);
assert.equal(big.setupMs,64e9);
assert.equal(big.matrix.include.length,1);
const tiny={runners:['constructor','toString','idle'],fixtures:[{id:'cold',ms:11},{id:'other',ms:5}],
  jobs:[{id:'a',ms:5,on:['constructor'],fixture:'cold'},{id:'b',ms:4,fixture:'other'},
        {id:'c',ms:3,fixture:'cold'},{id:'d',ms:2,fixture:'cold',on:['toString']}]};
const warm=api.replay(tiny,[['a','b','c'],['d'],[]]);
assert.equal(warm.setupMs,27);
assert.equal(warm.finishMs,28);
assert.deepEqual(warm,reconstruct(tiny,{include:[{runner:'constructor',jobs:['a','b','c']},
  {runner:'toString',jobs:['d']}]}));
const single={runners:['r'],jobs:[{id:'x',ms:1}]};
assert.deepEqual(api.schedule(single).matrix,{include:[{runner:'r',jobs:['x']}]});

function invalid(fn) { assert.throws(fn,TypeError); stats.invalid++; }
for (const budget of [-1,.5,150001,'7',NaN,Infinity,null]) invalid(()=>api.schedule(single,budget));
for (const ms of [0,-1,1.5,1e9+1,null,'3',Infinity,NaN]) {
  invalid(()=>api.schedule({...single,jobs:[{id:'j',ms}]}));
  invalid(()=>api.schedule({...single,fixtures:[{id:'f',ms}]}));
}
for (const id of ['','a'.repeat(65),'.dot','with space','a/b','中文',null]) {
  invalid(()=>api.schedule({...single,jobs:[{id,ms:1}]}));
}
for(const edit of [
  {extra:true},{runners:[]},{runners:['r','r']},{runners:['r',,]},{runners:range(9,i=>'r'+i)},
  {fixtures:null},{fixtures:[...large.fixtures,{id:'overflow',ms:1}]},
  {fixtures:[{id:'a',ms:1},{id:'a',ms:2}]},{fixtures:[{id:'a',ms:1,cost:2}]},
  {jobs:[]},{jobs:[...large.jobs,{id:'overflow',ms:1}]},{jobs:[single.jobs[0],single.jobs[0]]},
  {jobs:[{id:'a',ms:1,on:[]}]},{jobs:[{id:'a',ms:1,on:['bad']}]},
  {jobs:[{id:'a',ms:1,on:[,]}]},{jobs:[{id:'a',ms:1,on:['r','r']}],runners:['r','s']},
  {jobs:[{id:'a',ms:1,fixture:'missing'}]},{jobs:[{id:'a',ms:1,foo:true}]},{jobs:[null]}
]) invalid(()=>api.schedule({...single,...edit}));
for (const plan of [null,[],[[],[],[]],[['a','x','c'],['b','d'],[]],[['a','b','c'],['d','c'],[]],
                    [[],['a','b','c','d'],[]],[['a','b','c'],['d'],,],[['a','b','c'],['d'],null]])
  invalid(()=>api.replay(tiny,plan));

function cli(args, input='', status=0) {
  const p=spawnSync(process.execPath,[script,...args],{input,encoding:'utf8',timeout:10000});
  assert.ifError(p.error);
  assert.equal(p.status,status,p.stderr);
  if (status) { assert.match(p.stderr,/ShardShift:/); assert.equal(p.stdout,''); }
  else assert.equal(p.stderr,'');
  stats.cli++;
  return p.stdout.trim();
}
const json=JSON.stringify(tiny);
const answer=api.schedule(tiny,0);
assert.deepEqual(JSON.parse(cli(['-','--budget=0','--json'],'\ufeff'+json)),answer);
assert.deepEqual(JSON.parse(cli(['--matrix','-','--budget=0'],json)),answer.matrix);
assert.equal(cli(['-','--budget=0'],json),api.format(answer));
assert.deepEqual(JSON.parse(cli(['--json'])),api.schedule(api.sample));
assert.deepEqual(JSON.parse(cli(['--matrix'])),api.schedule(api.sample).matrix);
assert.match(cli(['--help']),/--budget/);
assert.match(cli(['--self-test']),/passed/);
for(const args of [['--json','--matrix'],['--budget=-1'],['--budget=150001'],['--budget=1','--budget=2'],
                   ['--unknown'],['-','-']]) cli(args,json,2);
cli(['-'],'{',2);
cli(['-'],'{}',2);
console.log(JSON.stringify(stats,null,2));

