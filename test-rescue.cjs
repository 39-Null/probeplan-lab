// Independent row-based oracle. Enumerate every partial 3x2 table, including
// all-missing, repeated and complementary columns and non-transitive ties.
'use strict';
const assert=require('node:assert/strict');
const cp=require('node:child_process');
const {rescuePlanner,replayRescue,retryExample,recordedPlan}=require('./probeplan.js');
let tables=0,decisionChecks=0,transcripts=0,adverse=0,absent=0,stops=0,invalid=0;
let equal=0,faster=0,worst=0,repeatCost=0;
// Fixed one-error protection needs three known opposite readings for every
// distinguishable pair. With zero, one or two, some transcript still fits
// both histories after the allowed error. Three always suffices. Enumerate
// 0..3 uses of each column, including all cheaper mixed combinations.
const exact={better:0,equal:0,positive:0,adaptive:0,fixed:0};
function fixedCost(rows,ms,ceiling){
  const constraints=[];
  for(let i=0;i<rows.length;i++)for(let j=0;j<i;j++){
    const witnesses=ms.map((_,t)=>t).filter(t=>['PF','FP'].includes(rows[i][t]+rows[j][t]));
    if(witnesses.length)constraints.push(witnesses);
  }
  const count=ms.map(()=>0);
  let best=ceiling;
  function enumerate(pos,cost){
    if(cost>=best)return;
    if(pos===ms.length){
      if(constraints.every(indices=>indices.reduce((s,j)=>s+count[j],0)>=3))best=cost;
      return;
    }
    for(let n=0;n<=3;n++){
      count[pos]=n;
      enumerate(pos+1,cost+n*ms[pos]);
    }
  }
  enumerate(0,0);
  return best;
}
function fixture(rows,ms){
  const cases=rows.map((_,i)=>'c'+i);
  const probes=ms.map((ms,i)=>({name:'p'+i,ms}));
  const results=rows.flatMap((row,i)=>[...row].map((v,j)=>({case:cases[i],
    probe:probes[j].name,outcome:({P:'pass',F:'fail','?':'skip'})[v]})));
  return {cases,probes,results};
}
function check(rows,ms,full){
  const input=fixture(rows,ms),engine=rescuePlanner(input);
  const original=JSON.stringify(input);
  const probes=input.probes.map(p=>p.name);
  const cache=new Map();
  // Each entry counts how often that row has contradicted a known test.
  // Enumerate every possible check and both child costs. Discard any
  // check for which an answer would keep all error counts unchanged.
  function child(h,j,v){
    return h.map((errors,k)=>Math.min(2,errors+Number(rows[k][j]!=='?'&&rows[k][j]!==v)));
  }
  function oracle(h,blocked){
    const key=h.join('')+'|'+blocked.join(',');
    if(cache.has(key))return cache.get(key);
    let best=Infinity;
    for(let j=0;j<ms.length;j++){
      if(blocked.includes(j))continue;
      const l=child(h,j,'P'),r=child(h,j,'F');
      if(l.every((x,k)=>x===h[k])||r.every((x,k)=>x===h[k]))continue;
      best=Math.min(best,ms[j]+Math.max(oracle(l,blocked),oracle(r,blocked)));
    }
    const cost=Number.isFinite(best)?best:0;
    cache.set(key,cost);return cost;
  }
  function visit(log,h,blocked,elapsed){
    const answer=engine.step(log);
    const live=rows.map((_,i)=>i).filter(i=>h[i]<2);
    assert.deepEqual(answer.possible.map(x=>x.cases[0]),live.map(i=>'c'+i));
    assert.deepEqual(answer.unavailable,blocked.map(i=>'p'+i));
    assert.equal(answer.elapsedMs,elapsed);
    const want=oracle(h,blocked);
    assert.equal(answer.worstRemainingMs,want);
    decisionChecks++;
    if(!answer.next){
      assert.equal(want,0);transcripts++;
      assert.equal(answer.status,live.length===1?'identified':'ambiguous');
      assert.equal(answer.unresolved.length,live.length*(live.length-1)/2);
      for(const pair of answer.unresolved){
        const [a,b]=pair.cases.map(s=>Number(s.slice(1)));
        const distinct=probes.map((_,j)=>j).filter(j=>['PF','FP'].includes(rows[a][j]+rows[b][j]));
        assert(distinct.every(j=>blocked.includes(j)));
        const sorted=distinct.sort((x,y)=>ms[x]-ms[y]||x-y);
        assert.equal(pair.restore,probes[sorted[0]]??null);
      }
      if(answer.status==='ambiguous')stops++;
      return;
    }
    const {probe,ms:cost,afterPassMs,afterFailMs}=answer.next;
    const j=probes.indexOf(probe);
    assert(j>=0&&!blocked.includes(j));
    assert.equal(cost,ms[j]);
    assert.equal(want,cost+Math.max(afterPassMs,afterFailMs));
    for(const outcome of ['P','F']){
      const nx=child(h,j,outcome);
      assert.equal(oracle(nx,blocked),outcome==='P'?afterPassMs:afterFailMs);
      visit([...log,{probe,outcome}],nx,blocked,elapsed+cost);
    }
    if(full&&blocked.length===0){
      absent++;
      visit([...log,{probe,outcome:'S'}],h,[j],elapsed);
    }
  }
  const root=engine.step();
  const baseline=3*recordedPlan(input).costMs;
  assert(root.worstRemainingMs<=baseline);
  if(root.worstRemainingMs===baseline)equal++;else faster++;
  worst+=root.worstRemainingMs;repeatCost+=baseline;
  const minFixed=fixedCost(rows,ms,baseline);
  assert(root.worstRemainingMs<=minFixed);
  exact.adaptive+=root.worstRemainingMs;
  exact.fixed+=minFixed;
  if(minFixed)exact.positive++;
  if(root.worstRemainingMs===minFixed)exact.equal++;else exact.better++;
  if(full)visit([],rows.map(()=>0),[],0);
  else assert.equal(root.worstRemainingMs,oracle(rows.map(()=>0),[]));
  // A mismatch at any one position still leaves the true case possible,
  // even when every missing historical entry changes its answer each time.
  for(let i=0;i<rows.length;i++){
    for(let flip=-1;flip<2*rows.length;flip++){
      const log=[];
      let state=root;
      while(state.next){
        const probe=state.next.probe;
        const truth=rows[i][probes.indexOf(probe)];
        let outcome=truth==='?'?(log.length%2===0?'P':'F'):truth;
        if(flip===log.length)outcome=outcome==='P'?'F':'P';
        log.push({probe,outcome});
        state=engine.step(log);
        assert(state.possible.some(g=>g.cases.includes('c'+i)));
        assert(log.length<2*rows.length);
      }
      if(flip<log.length)adverse++;
    }
  }
  assert.equal(JSON.stringify(input),original);
  tables++;
}
for(let z=0;z<729;z++){
  const chars=z.toString(3).padStart(6,'0').split('').map(x=>'PF?'[Number(x)]).join('');
  const rows=[chars.slice(0,2),chars.slice(2,4),chars.slice(4)];
  check(rows,[1,3],true);
  check(rows,[7,7],true);
}
// More probes than fixed-plan entries, with irrelevant and duplicate probes.
let seed=402819;
const rand=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)>>>12);
for(let i=0;i<144;i++){
  const n=4+i%3,m=4+i%4;
  check(Array.from({length:n},()=>Array.from({length:m},()=>'PPFF?'[rand()%5]).join('')),
    Array.from({length:m},()=>1+rand()%32),false);
}
const planner=rescuePlanner(retryExample);
const init=planner.follow();
assert.equal(init.worstRemainingMs,26);
assert.equal(init.next.probe,'renew');
init.next.probe='modified';
assert.equal(planner.step().next.probe,'renew');
assert.equal(planner.follow('S').next.probe,'replay');
assert.equal(planner.follow('S').worstRemainingMs,27);
assert.equal(planner.follow('SSFF').status,'ambiguous');
assert.equal(planner.follow('PFFP').possible[0].cases[0],'missing');
const saved={history:retryExample,readings:planner.follow('SFF').readings,result:{status:'invented'}};
assert.deepEqual(replayRescue(saved),planner.follow('SFF'));
const incompatible=rescuePlanner(fixture(['P','F'],[1e9])).step([...'PFPF'].map(outcome=>({probe:'p0',outcome})));
assert.equal(incompatible.worstRemainingMs,null);
assert.equal(incompatible.status,'inconsistent');
assert.equal(incompatible.elapsedMs,4e9);
for(const fn of [
  ()=>planner.step([{probe:'renew',outcome:'S'},{probe:'renew',outcome:'P'}]),
  ()=>planner.step([{probe:'nonexistent',outcome:'P'}]),()=>planner.step([null]),
  ()=>planner.step([{probe:'renew',outcome:'?'}]),()=>planner.step([{probe:'renew',outcome:'F',extra:true}]),
  ()=>planner.follow('FFFF'),()=>planner.follow('pf'),()=>planner.follow('P\n'),
  ()=>planner.follow('F'.repeat(140)),()=>replayRescue({readings:[]}),
  ()=>rescuePlanner(fixture(Array(11).fill('P'),[1])),
  ()=>rescuePlanner(fixture(['P'],[1])),()=>rescuePlanner({cases:[],probes:[]})
]){assert.throws(fn);invalid++;}
function cli(args,input,exit){
  const res=cp.spawnSync(process.execPath,[require.resolve('./probeplan.js'),...args],
    {input:JSON.stringify(input),encoding:'utf8',timeout:10000});
  assert.ifError(res.error);assert.equal(res.status,exit,res.stderr);
  return exit?res.stderr:JSON.parse(res.stdout);
}
assert.deepEqual(cli(['--replay-rescue','-'],saved,0),planner.follow('SFF'));
assert.deepEqual(cli(['-','--rescue=PFFP'],retryExample,0),planner.follow('PFFP'));
for(const args of [['--rescue=??'],['--rescue','--partial'],['--replay-rescue'],['--rescue','--rescue']]){
  assert.match(cli(args,{},2),/ProbePlan/);invalid++;
}
const many=fixture(Array.from({length:10},(_,i)=>Array.from({length:120},
  (_,j)=>j<4?(i&(1<<j)?'F':'P'):'PF?'[rand()%3]).join('')),Array.from({length:120},(_,j)=>j<4?1:20+j));
const maxPlan=rescuePlanner(many);
assert(maxPlan.step().worstRemainingMs<=12);
const first=maxPlan.follow('SS');
assert.equal(first.unavailable.length,2);
assert.deepEqual(maxPlan.follow(''),rescuePlanner(many).follow(''));
console.log(JSON.stringify({exact,tables,decisionChecks,transcripts,adverse,absent,stops,invalid,
  comparison:{faster,equal,worst,repeatCost}}));
