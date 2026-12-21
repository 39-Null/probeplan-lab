/**
 * ShardShift / DeltaWeave. MIT. Node.js 18+, no external dependencies.
 *
 * Split a batch of independent CI checks between runners. A fixture like
 * a browser install or a fresh database costs time ONCE on each runner
 * using it. Some tests can only run on certain machines. ShardShift emits
 * a verified matrix with an explicit cold-start step and a lower bound.
 *
 *   node shardshift.js                      # run the built-in example
 *   node shardshift.js suite.json --matrix  # JSON ready for a CI dispatcher
 *   node shardshift.js - --json < suite.json
 *   node shardshift.js suite.json --budget=0    # fast deterministic seed
 *   node shardshift.js --self-test
 *
 * Durations are positive integer milliseconds. Runners are equally fast
 * and start together. Checks are deterministic, independent and run one
 * at a time per machine. No test is deleted, no command is executed.
 */
'use strict';
const ShardShift=(() => {
  const sample={
    runners:['linux-1','linux-2','mac'],
    fixtures:[{id:'browser',ms:800},{id:'database',ms:1200},{id:'compiler',ms:180}],
    jobs:[
      {id:'accounts',ms:600,fixture:'database',on:['linux-1','linux-2']},
      {id:'receipts',ms:510,fixture:'database',on:['linux-1','linux-2']},
      {id:'checkout',ms:830,fixture:'browser'},
      {id:'search',ms:530,fixture:'browser'},
      {id:'labels',ms:250,fixture:'browser'},
      {id:'build',ms:990,fixture:'compiler',on:['mac']},
      {id:'import',ms:580,fixture:'compiler'},
      {id:'clock',ms:215},
      {id:'parser',ms:480,fixture:'compiler'}
    ]
  };
  function insist(ok,msg) { if(!ok)throw new TypeError(msg); }
  function fields(obj,keys,context){
    insist(obj&&typeof obj==='object'&&!Array.isArray(obj),context+' must be an object');
    for(const key of Object.keys(obj)) insist(keys.includes(key),context+' has an unknown field: '+key);
  }
  function identifier(v){
    insist(typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(v),'Use a nonempty identifier of up to 64 ASCII letters, digits, dots, dashes or underscores');
    return v;
  }
  function distinct(list,kind,low,high){
    insist(Array.isArray(list)&&list.length>=low&&list.length<=high,kind+' count must be '+low+' to '+high);
    insist(new Set(list).size===list.length,kind+' contains duplicates');
    return Array.from(list,identifier);
  }
  function duration(n) {
    insist(Number.isSafeInteger(n)&&n>0&&n<=1e9,'Expected a positive duration in milliseconds up to 1000000000');
    return n;
  }
  function compile(input) {
    fields(input,['runners','fixtures','jobs'],'input');
    const runners=distinct(input.runners,'runner',1,8);
    const fixtures=new Map();
    const definitions=input.fixtures===undefined?[]:input.fixtures;
    insist(Array.isArray(definitions)&&definitions.length<=64,'Expected at most 64 fixture definitions');
    for(const f of definitions) {
      fields(f,['id','ms'],'fixture');
      insist(!fixtures.has(f.id),'Duplicate fixture');
      fixtures.set(identifier(f.id),duration(f.ms));
    }
    insist(Array.isArray(input.jobs)&&input.jobs.length>0&&input.jobs.length<=128,'Supply 1 to 128 jobs');
    const jobs=new Map();
    for(const job of input.jobs) {
      fields(job,['id','ms','on','fixture'],'job');
      const id=identifier(job.id);
      insist(!jobs.has(id),'Duplicate job '+id);
      const on=job.on===undefined?runners:distinct(job.on,'eligible runners',1,runners.length);
      const eligible=on.map(r=>runners.indexOf(r)).sort((a,b)=>a-b);
      insist(eligible.every(i=>i>=0),'Unknown runner for '+id);
      const fixture=job.fixture===undefined?null:identifier(job.fixture);
      insist(!fixture||fixtures.has(fixture),'Undefined fixture for '+id);
      jobs.set(id,{id,ms:duration(job.ms),fixture,setup:fixtures.get(fixture)||0,eligible,
        mask:eligible.reduce((m,i)=>m|(1<<i),0),index:jobs.size});
    }
    return {runners,jobs,fixtures};
  }

  // Rebuild the schedule from the original input, never from optimizer
  // loads. A duplicated job would otherwise make a fast plan look valid.
  function replay(source,assignments) {
    const {jobs,runners}=compile(source);
    insist(Array.isArray(assignments)&&assignments.length===runners.length,'Wrong number of shards');
    const seen=new Set();
    let workMs=0,setupMs=0;
    const shards=Array.from(assignments,(ids,i)=>{
      insist(Array.isArray(ids),'A shard must be a list of job identifiers');
      const prepared=new Set(),steps=[];
      let elapsed=0;
      function add(kind,id,ms){
        steps.push({kind,id,startsMs:elapsed,endsMs:elapsed+ms});
        elapsed+=ms;
      }
      for(const id of ids) {
        const t=jobs.get(id);
        insist(t&&!seen.has(id),'Missing definition or duplicate assignment for '+id);
        insist(t.eligible.includes(i),'Job '+id+' is ineligible for '+runners[i]);
        seen.add(id);
        if(t.fixture&&!prepared.has(t.fixture)){
          prepared.add(t.fixture);
          add('setup',t.fixture,t.setup);
          setupMs+=t.setup;
        }
        add('job',id,t.ms);
        workMs+=t.ms;
      }
      return {runner:runners[i],jobs:[...ids],steps,finishMs:elapsed};
    });
    insist(seen.size===jobs.size,'At least one job is missing from the result');
    return {shards,finishMs:Math.max(...shards.map(x=>x.finishMs)),workMs,setupMs};
  }

  // Every set of r runners must handle the work restricted to that set,
  // including at least one cold start for each required fixture. Compute
  // all subsets (at most 255), including the all-runner capacity bound.
  function capacity(data) {
    const {jobs,runners}=data;
    let best={ms:0};
    for(let mask=1;mask<(1<<runners.length);mask++){
      const on=runners.filter((_,i)=>mask&(1<<i));
      const cold=new Set(),mandatory=[];
      let load=0;
      for(const j of jobs.values())if((j.mask&mask)===j.mask){
        mandatory.push(j.id);
        load+=j.ms;
        if(!cold.has(j.fixture)){load+=j.setup;cold.add(j.fixture);}
      }
      const ms=Math.ceil(load/on.length);
      if(ms>best.ms)best={ms,kind:'capacity',runners:on,mandatory,load};
    }
    for(const j of jobs.values())if(j.ms+j.setup>best.ms)
      best={ms:j.ms+j.setup,kind:'single job',id:j.id};
    return best;
  }

  function schedule(source,budget=35000) {
    insist(Number.isInteger(budget)&&budget>=0&&budget<=150000,'Expected a node budget from 0 to 150000');
    const data=compile(source);
    const jobs=Array.from(data.jobs.values()),n=data.runners.length;
    const row=()=>Array.from({length:n},()=>[]);
    // A baseline must obey capabilities too. Rotate through each job's
    // eligible list, without assigning a mac-only job to a Linux runner.
    const roundRobin=row();
    for(const j of jobs)roundRobin[j.eligible[j.index%j.eligible.length]].push(j.id);
    const baseline=replay(source,roundRobin);
    const lowerBound=capacity(data);
    let best=baseline.finishMs,solution=roundRobin;
    const loads=Array(n).fill(0);
    const warm=Array.from({length:n},()=>new Set());
    const route=row();
    const order=jobs.slice().sort((a,b)=>a.eligible.length-b.eligible.length||
      (b.ms+b.setup)-(a.ms+a.setup)||b.ms-a.ms||a.index-b.index);
    function quote(i,j){return j.ms+(warm[i].has(j.fixture)?0:j.setup);}
    function choices(j,preferWarm=false){
      return j.eligible.slice().sort((a,b)=>{
        const u=quote(a,j),v=quote(b,j);
        return (preferWarm?u-v:0)||(loads[a]+u)-(loads[b]+v)||u-v||a-b;
      });
    }
    function put(i,j){
      const extra=quote(i,j);
      warm[i].add(j.fixture);loads[i]+=extra;route[i].push(j.id);
      return extra;
    }
    function record(t){
      if(t<best){best=t;solution=route.map(a=>a.slice());}
    }
    // Two deterministic seeds. One minimizes completion, one prefers
    // locality. Keep the feasible baseline even when both are worse.
    for(const locality of [false,true]){
      for(const j of order)put(choices(j,locality)[0],j);
      record(Math.max(...loads));
      for(let i=0;i<n;i++){loads[i]=0;warm[i].clear();route[i].length=0;}
    }
    const tail=Array(jobs.length+1).fill(0);
    for(let i=jobs.length-1;i>=0;i--)tail[i]=tail[i+1]+order[i].ms;
    let visited=0,cut=false;
    function visit(k,spent,peak) {
      if(peak>=best||best===lowerBound.ms||cut)return;
      // A strictly better integer schedule can spend at most best-1
      // on every runner. Ignoring future setups makes the test optimistic.
      if(spent+tail[k]>(best-1)*n)return;
      if(k===order.length){record(peak);return;}
      if(visited>=budget){cut=true;return;}
      visited++;
      const job=order[k];
      for(const i of choices(job)){
        if(cut||best===lowerBound.ms)break;
        if(loads[i]+quote(i,job)>=best)continue;
        const alreadyWarm=warm[i].has(job.fixture),cost=put(i,job);
        visit(k+1,spent+cost,Math.max(peak,loads[i]));
        loads[i]-=cost;route[i].pop();
        if(!alreadyWarm)warm[i].delete(job.fixture);
      }
    }
    visit(0,0,0);
    const result=replay(source,solution);
    insist(result.finishMs===best&&best>=lowerBound.ms,'Internal certificate mismatch');
    return {...result,baselineMs:baseline.finishMs,savedMs:baseline.finishMs-best,
      lowerBound,optimal:!cut||best===lowerBound.ms,visited,
      // Omit empty runners so dispatch never creates a no-op job.
      matrix:{include:result.shards.filter(s=>s.jobs.length).map(s=>({runner:s.runner,jobs:s.jobs}))}};
  }

  function format(x){
    const rows=['ShardShift / '+(x.optimal?'minimum verified':'feasible, search budget reached'),
      'Completion: '+x.baselineMs+' -> '+x.finishMs+' ms ('+x.savedMs+' ms saved vs eligible rotation)',
      'Work: '+x.workMs+' ms | cold starts: '+x.setupMs+' ms | lower bound: '+x.lowerBound.ms+' ms'];
    for(const s of x.shards){
      rows.push('',s.runner+' / '+s.finishMs+' ms');
      for(const t of s.steps)rows.push('  '+t.startsMs+'..'+t.endsMs+'  '+t.kind+'  '+t.id);
    }
    return rows.join('\n');
  }
  function selfTest(){
    const tiny={runners:['a','b'],fixtures:[{id:'db',ms:5}],jobs:[
      {id:'x',ms:1,fixture:'db',on:['a']},{id:'y',ms:1,fixture:'db'},{id:'z',ms:7}]};
    const x=schedule(tiny);
    insist(x.finishMs===7&&x.setupMs===5&&x.optimal,'Fixture sharing failed');
    let caught=false;
    try{replay(tiny,[[],['x','y','z']]);}catch(_){caught=true;}
    insist(caught,'Eligibility failure missed');
    const quick=schedule(sample,0);
    insist(quick.finishMs<=quick.baselineMs,'Budget fallback failed');
    return 'ShardShift checks passed';
  }
  function main(args) {
    if(args.includes('--help')){
      console.log('node shardshift.js [suite.json|-] [--json|--matrix] [--budget=N]\n'+
        'Use --self-test for offline checks. Omit the file for a complete example. Invalid input exits 2.');
      return;
    }
    if(args.length===1&&args[0]==='--self-test'){console.log(selfTest());return;}
    let path,mode='text',budget;
    for(const arg of args){
      if(arg==='--json'||arg==='--matrix'){
        insist(mode==='text','Select one output format');mode=arg.slice(2);
      }else if(/^--budget=[0-9]+$/.test(arg)){
        insist(budget===undefined,'Duplicate budget');budget=Number(arg.slice(9));
      }else{
        insist(!arg.startsWith('--')&&path===undefined,'See --help for usage');path=arg;
      }
    }
    const input=path===undefined?sample:JSON.parse(require('node:fs').readFileSync(path==='-'?0:path,'utf8').replace(/^\uFEFF/,''));
    const x=schedule(input,budget);
    console.log(mode==='text'?format(x):JSON.stringify(mode==='matrix'?x.matrix:x,null,2));
  }
  return {sample,schedule,replay,format,selfTest,main};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=ShardShift;
if((typeof module==='undefined'&&typeof document==='undefined')||
   (typeof require!=='undefined'&&typeof module!=='undefined'&&require.main===module)){
  try{ShardShift.main(typeof process==='undefined'?[]:process.argv.slice(2));}
  catch(e){console.error('ShardShift: '+e.message);if(typeof process!=='undefined')process.exitCode=2;}
}
