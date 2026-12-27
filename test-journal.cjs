// Offline replay for ShardShift. The optional previous module is pinned.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path');
const {spawnSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const api=require('./shardshift.js');
const demo=require('./journal.json');
const clone=v=>JSON.parse(JSON.stringify(v));
const pinned='dd01c678e5f3115baa23ad1c9ffc908db4b545d7444b5736dbee87cd9af3e8de';
let prior=api;
if(process.argv[2]){
  const f=path.resolve(process.argv[2]);
  assert.equal(createHash('sha256').update(fs.readFileSync(f)).digest('hex'),pinned);
  prior=require(f);
}
const sample=api.journal(demo);
assert.equal(sample.finishMs,590);
assert.equal(sample.journal.extraWorkMs,510);
assert.equal(sample.journal.duplicates,1);
assert.deepEqual(sample.journal.extra,['unit','api','format']);
assert.equal(sample.setupMs,0);
assert.equal(sample.journal.confirmedWorkMs,980);
assert.deepEqual(api.journal({...demo,receipts:[...demo.receipts].reverse()}),sample);
let refused=0;
function invalid(edit,re){
  const z=clone(demo);
  edit(z);
  assert.throws(()=>api.journal(z),re);
  refused++;
}
invalid(z=>delete z.retrySafe,/safe to retry/);
invalid(z=>z.waves[0].stopped=false,/Stop every/);
invalid(z=>z.waves[1].online=['unknown'],/Unknown online/);
invalid(z=>z.waves[1].online=['linux-a','linux-a'],/duplicates/);
invalid(z=>z.receipts[0].run='other',/another run/);
invalid(z=>z.receipts[0].revision='other',/revision/);
invalid(z=>z.receipts[0].status='failed',/Test failed/);
invalid(z=>z.receipts[0].status='running',/terminal/);
invalid(z=>z.receipts[0].wave=0,/wave/);
invalid(z=>z.receipts[0].wave=3,/wave/);
invalid(z=>z.receipts[0].runner='linux-a',/wrong runner/);
invalid(z=>z.receipts[0].job='x',/Unknown receipt/);
invalid(z=>z.receipts.push({...z.receipts[0],status:'cancelled'}),/Conflicting/);
invalid(z=>z.receipts.push({...z.receipts[0],runner:'linux-c'}),/Conflicting/);
invalid(z=>z.receipts.push({...z.receipts[1],wave:2}),/undispatched/);
invalid(z=>z.waves[1].matrix.include[1].jobs.pop(),/undispatched/);
invalid(z=>z.waves[1].matrix.include[0].jobs.pop(),/every outstanding/);
invalid(z=>z.waves[1].matrix.include[0].jobs.push('schema'),/Repeated dispatch/);
invalid(z=>z.waves[1].matrix.include[1].runner='linux-c',/unavailable/);
invalid(z=>z.waves[1].retained[0].runner='linux-b',/offline/);
invalid(z=>z.waves[0].retained[0].runner='linux-b',/continuity/);
invalid(z=>z.waves[0].retained[0].warm=['unknown'],/continuity/);
invalid(z=>z.waves[1].online=[],/offline/);
invalid(z=>z.suite.jobs.find(j=>j.id==='contract').on=['linux-c'],/Invalid dispatch/);
invalid(z=>z.suite.jobs.find(j=>j.id==='contract').on=['linux-b','linux-c'],/Invalid dispatch/);
invalid(z=>z.suite.jobs.find(j=>j.id==='format').command='ignore',/unknown field/);
invalid(z=>z.receipts[0].unknown=0,/unknown field/);
invalid(z=>z.waves[0].matrix.include.push(z.waves[0].matrix.include[0]),/matrix row/);
invalid(z=>z.receipts=Array(8193).fill(z.receipts[0]),/terminal receipts/);
invalid(z=>z.waves=Array(33).fill(z.waves[0]),/32 waves/);
invalid(z=>{z.waves[1].online=[];delete z.waves[1].retained;},/No surviving runner/);

// A fixture can cross an idle wave only while it remains explicitly retained.
const idle=clone(demo);
idle.waves[1].matrix.include=[{runner:'linux-b',jobs:['orders','contract','lint','format']}];
idle.receipts.at(-1).runner='linux-b';
assert.equal(api.journal(idle).setupMs,0);
delete idle.waves[0].retained;
assert.throws(()=>api.journal(idle),/continuity/);
delete idle.waves[1].retained;
assert.equal(api.journal(idle).setupMs,600);
const all=clone(demo);
all.waves.push({matrix:sample.matrix,stopped:true,online:[]});
for(const job of ['contract','lint']){
  all.receipts.push({...demo.receipts[1],wave:3,job});
}
assert.equal(api.journal(all).action,'complete');
assert.deepEqual(api.journal(all).matrix,{include:[]});
all.waves.push(all.waves.at(-1));
assert.throws(()=>api.journal(all),/after completion/);

let cliChecks=0;
function cli(args,input,expected){
  const r=spawnSync(process.execPath,['shardshift.js',...args],{
    cwd:__dirname,input,encoding:'utf8',timeout:15000
  });
  assert.ifError(r.error);
  if(expected){
    assert.equal(r.status,0,r.stderr);
    assert.deepEqual(JSON.parse(r.stdout),expected);
  }else{
    assert.equal(r.status,2);
    assert.equal(r.stdout,'');
    assert.match(r.stderr,/ShardShift/);
  }
  cliChecks++;
}
cli(['--journal','journal.json','--json'],undefined,sample);
cli(['--journal','-','--matrix'],JSON.stringify(demo),sample.matrix);
cli(['--journal','waves.json','--receipts=receipts.ndjson','--json'],undefined,sample);
const lines=fs.readFileSync(path.join(__dirname,'receipts.ndjson'),'utf8');
cli(['--journal','waves.json','--receipts=-','--json'],'\uFEFF\n'+lines,sample);
cli(['--journal','waves.json','--receipts=-','--matrix'],lines+'{');
cli(['--journal','journal.json','--receipts=-','--matrix'],lines);
cli(['--journal','-','--receipts=-','--matrix'],'{}');
cli(['--journal','--resume','journal.json','--matrix']);
cli(['--journal','--audit=audit-matrix.json','journal.json','--matrix']);
cli(['--journal','--journal','journal.json','--matrix']);
cli(['--journal','journal.json','--budget=150001','--matrix']);
cli(['--journal','--matrix','-'],JSON.stringify({...demo,retrySafe:false}));
cli(['--journal','waves.json','--receipts=-','--matrix'],lines+JSON.stringify({...demo.receipts[0],status:'failed'}));

// Independent coverage and cost replay. Never call the planner's replay().
function verify(suite,online,proven,warm,plan){
  const assigned=new Set(proven);
  let work=0,setup=0,finish=0;
  const active=new Set();
  for(const {runner,jobs} of plan.matrix.include){
    assert(online.includes(runner)&&!active.has(runner));
    active.add(runner);
    const prepared=new Set(warm.get(runner));
    let load=0;
    for(const id of jobs){
      assert(!assigned.has(id));
      assigned.add(id);
      const j=suite.jobs.find(x=>x.id===id);
      assert(j&&(!j.on||j.on.includes(runner)));
      work+=j.ms;
      load+=j.ms;
      if(j.fixture&&!prepared.has(j.fixture)){
        prepared.add(j.fixture);
        const ms=suite.fixtures.find(f=>f.id===j.fixture).ms;
        setup+=ms; load+=ms;
      }
    }
    finish=Math.max(finish,load);
  }
  assert.deepEqual([...assigned].sort(),suite.jobs.map(j=>j.id).sort());
  assert.deepEqual([...plan.recovery.confirmed].sort(),[...proven].sort());
  assert.deepEqual([finish,work,setup],[plan.finishMs,plan.workMs,plan.setupMs]);
}

// Same manifest, evidence, surviving workers, warm claims and search limit.
// The old interface receives the longest fully evidenced prefix per queue.
function trials(seed,count,restricted){
  let state=seed;
  const roll=n=>{state=(Math.imul(1664525,state)+1013904223)>>>0;return Math.floor(state*n/4294967296);};
  const sums={seed,count,oldMs:0,newMs:0,oldWork:0,newWork:0,
    lessWork:0,extraPasses:0,faster:0,tied:0,slower:0,followUps:0};
  for(let t=0;t<count;t++){
    const runners=Array.from({length:restricted?4:3},(_,i)=>'r'+i);
    const online=runners.slice(0,-1);
    const suite={runners,jobs:[],fixtures:[{id:'db',ms:80+roll(540)}]};
    const matrix={include:[]},checkpoints=[],receipts=[],retained=[];
    const proven=new Set(),prefix=new Set(),warm=new Map();
    for(const runner of runners){
      let gap=false,db=false;
      const done=[],jobs=[];
      matrix.include.push({runner,jobs});
      for(let i=0,n=2+roll(2);i<n;i++){
        const id='job'+suite.jobs.length,job={id,ms:5+roll(600)};
        if(roll(3)===0)job.fixture='db';
        if(restricted&&roll(2))job.on=[...new Set([runner,online[roll(online.length)]])];
        suite.jobs.push(job);jobs.push(id);
        const outcome=roll(10);
        if(outcome<8){
          const event={run:'test',revision:'r1',wave:1,runner,job:id,status:outcome<6?'passed':'cancelled'};
          receipts.unshift(event);
          if(!roll(4))receipts.push({...event});
        }
        if(outcome<6){
          proven.add(id);
          if(!gap){prefix.add(id);done.push(id);db||=!!job.fixture;}
        }else gap=true;
      }
      const live=online.includes(runner);
      const keep=live&&db&&roll(2)?['db']:[];
      checkpoints.push({runner,done,warm:keep,online:live});
      if(keep.length)retained.push({runner,warm:keep});
      warm.set(runner,keep);
    }
    const log={run:'test',revision:'r1',retrySafe:true,suite,waves:[{matrix,stopped:true,online,retained}],receipts};
    const before=clone(log);
    const old=prior.resume({suite,matrix,checkpoints}), fresh=api.journal(log);
    assert.deepEqual(log,before);
    assert.deepEqual(old,api.resume({suite,matrix,checkpoints}));
    verify(suite,online,prefix,warm,old);
    verify(suite,online,proven,warm,fresh);
    assert.equal(old.workMs-fresh.workMs,fresh.journal.extraWorkMs);
    assert.equal(proven.size-prefix.size,fresh.journal.extra.length);
    sums.oldMs+=old.finishMs;sums.newMs+=fresh.finishMs;
    sums.oldWork+=old.workMs;sums.newWork+=fresh.workMs;
    sums.extraPasses+=fresh.journal.extra.length;
    sums.lessWork+=Number(fresh.workMs<old.workMs);
    sums[fresh.finishMs<old.finishMs?'faster':fresh.finishMs===old.finishMs?'tied':'slower']++;
    if(fresh.action==='complete')continue;
    log.waves.push({matrix:fresh.matrix,stopped:true,online});
    for(const row of fresh.matrix.include)for(const job of row.jobs){
      if(roll(2)){
        log.receipts.push({run:'test',revision:'r1',wave:2,runner:row.runner,job,status:'passed'});
        proven.add(job);
      }
    }
    const next=api.journal(log,0);
    verify(suite,online,proven,new Map(),next);
    sums.followUps++;
  }
  return sums;
}
const ordinary=trials(7219,128,false);
const restricted=trials(105437,128,true);
console.log(JSON.stringify({refused,cliChecks,ordinary,restricted},null,2));
