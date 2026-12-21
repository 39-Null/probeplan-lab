// Node 18+. node test-guard-optimal.cjs [path/to/probeplan.js]
// No dependencies. The oracle asks whether a deadline is feasible, using
// raw named cases, including duplicates, and all original probes.
'use strict';
const assert=require('node:assert/strict');
const {resolve}=require('node:path');
const {oneErrorPlanner}=process.argv[2]?require(resolve(process.argv[2])):require('./probeplan.js');
const totals={inputs:0,exactInputs:0,exactDeadlines:0,policyPrefixes:0,manualLogs:0,
  noError:0,oneError:0,grouped:0,inconsistent:0,longest:0};
const P='P',F='F';
const observe=(t,name)=>t.fails.includes(name)?F:P;
function oracle(data) {
  // Each element holds one case's count of disagreements so far (2 = out).
  // Costs are positive, so even constant probes terminate this recursion.
  const memo=new Map();
  function feasible(strikes,ms) {
    if(ms<0)return false;
    const key=strikes.join('')+'/'+ms;
    if(memo.has(key))return memo.get(key);
    const still=data.cases.filter((name,i)=>strikes[i]<2);
    const solved=still.every(name=>data.probes.every(t=>observe(t,name)===observe(t,still[0])));
    const ok=solved||data.probes.some(t=>t.ms<=ms&&[P,F].every(answer=>{
      const counts=data.cases.map((name,i)=>Math.min(2,strikes[i]+Number(observe(t,name)!==answer)));
      return feasible(counts,ms-t.ms);
    }));
    memo.set(key,ok);
    return ok;
  }
  return (strikes,cost)=>{
    // Three identical runs of every test always suffice. Bound recursion
    // independently of the implementation's reported cost.
    assert(Number.isSafeInteger(cost)&&cost>=0&&cost<=data.probes.reduce((s,t)=>s+3*t.ms,0));
    assert(feasible(strikes,cost),'reported deadline impossible');
    assert(!feasible(strikes,cost-1),'strictly faster diagnosis exists');
    totals.exactDeadlines++;
  };
}
function audit(data,exact=true,manual=0){
  totals.inputs++;
  if(exact)totals.exactInputs++;
  const planner=oneErrorPlanner(data),check=exact?oracle(data):null;
  const find=probe=>data.probes.find(t=>t.name===probe);
  const traces=new Map();
  function read(log){
    // Recompute all disagreements from scratch. Group by all raw outcomes.
    const result=planner.step(log),byRow=new Map(),strikes=[];
    let elapsedMs=0;
    for(const r of log)elapsedMs+=find(r.probe).ms;
    assert.equal(result.elapsedMs,elapsedMs);
    for(const name of data.cases){
      const conflicts=[];
      log.forEach((r,i)=>{if(observe(find(r.probe),name)!==r.outcome)conflicts.push(i+1);});
      strikes.push(Math.min(conflicts.length,2));
      if(conflicts.length>1)continue;
      const row=data.probes.map(t=>observe(t,name)).join('');
      if(!byRow.has(row))byRow.set(row,{cases:[],conflictAt:conflicts[0]??null});
      byRow.get(row).cases.push(name);
    }
    assert.deepEqual(result.possible,[...byRow.values()]);
    assert.equal(result.status,byRow.size>1?'test':byRow.size?'identified':'inconsistent');
    if(!byRow.size) {
      totals.inconsistent++;
      assert.equal(result.worstRemainingMs,null);
      assert.equal(result.next,null);
    } else {
      if(check)check(strikes,result.worstRemainingMs);
      if(byRow.size===1){
        assert.equal(result.next,null);assert.equal(result.worstRemainingMs,0);
      } else {
        const t=find(result.next.probe);
        assert(t);assert.equal(result.next.ms,t.ms);
        assert.equal(result.worstRemainingMs,t.ms+Math.max(result.next.afterPassMs,result.next.afterFailMs));
      }
    }
    return result;
  }
  // Traverse both arms, including paths changed by an erroneous observation.
  function visit(log=[],pattern=''){
    assert(pattern.length<=19);
    const state=read(log);
    totals.policyPrefixes++;
    assert.deepEqual(planner.follow(pattern),{readings:log,...state});
    assert.notEqual(state.status,'inconsistent');
    traces.set(pattern,state);
    if(state.next){
      for(const outcome of [P,F]){
        const child=visit([...log,{probe:state.next.probe,outcome}],pattern+outcome);
        assert.equal(child.worstRemainingMs,outcome===P?state.next.afterPassMs:state.next.afterFailMs);
      }
    } else totals.longest=Math.max(totals.longest,pattern.length);
    return state;
  }
  const start=visit();
  const reached=new Set();
  let maxMs=0;
  for(const name of data.cases){
    // A first misread must occur somewhere on the undisturbed path.
    function replay(flipAt){
      let pattern='',ms=0;
      while(traces.get(pattern).next){
        const t=find(traces.get(pattern).next.probe);
        const truth=observe(t,name);
        pattern+=pattern.length+1===flipAt?(truth===P?F:P):truth;
        ms+=t.ms;
      }
      reached.add(pattern);
      const leaf=traces.get(pattern);
      assert.equal(leaf.status,'identified');
      const group=data.cases.filter(x=>data.probes.every(t=>observe(t,x)===observe(t,name)));
      assert.deepEqual(leaf.possible,[{cases:group,conflictAt:flipAt}]);
      assert.equal(ms,leaf.elapsedMs);
      maxMs=Math.max(maxMs,ms);
      if(group.length>1)totals.grouped++;
      if(flipAt===null)totals.noError++;else totals.oneError++;
      return pattern.length;
    }
    const depth=replay(null);
    for(let i=1;i<=depth;i++)replay(i);
  }
  assert.equal(maxMs,start.worstRemainingMs);
  for(const [pattern,state] of traces)if(!state.next)assert(reached.has(pattern));
  // Accept out-of-order, redundant and complementary probes. A manual
  // log need not respect the planner or even have a consistent diagnosis.
  function arbitrary(log){
    if(log.length){
      const state=read(log);totals.manualLogs++;
      if(state.next)for(const outcome of [P,F]){
        const next=planner.step([...log,{probe:state.next.probe,outcome}]);
        assert.equal(next.worstRemainingMs,outcome===P?state.next.afterPassMs:state.next.afterFailMs);
      }
    }
    if(log.length<manual)for(const t of data.probes)for(const outcome of [P,F])
      arbitrary([...log,{probe:t.name,outcome}]);
  }
  arbitrary([]);
  return start;
}
function fromRows(rows,costs){
  const cases=rows.map((_,i)=>'case '+i);
  return {cases,probes:costs.map((ms,j)=>({name:'test '+j,ms,
    fails:cases.filter((name,i)=>rows[i][j]===F)}))};
}
function words(n){
  return n===0?['']:words(n-1).flatMap(x=>[x+P,x+F]);
}
// Every labelled binary matrix of three cases and three probes.
for(const s of words(9))audit(fromRows([s.slice(0,3),s.slice(3,6),s.slice(6)],[1,2,4]),true,2);
// All unordered choices of four distinct rows, with and without equal costs.
const cube=words(3);
for(const a of cube)for(const b of cube)if(a<b)for(const c of cube)if(b<c)
  for(const d of cube)if(c<d)for(const costs of [[1,1,1],[5,3,2]])audit(fromRows([a,b,c,d],costs));
audit(fromRows(['PFPFF','FFPPF','PFFFF','PFPPF','PFPFF'],[5,1,3,2,1]),true,3);
audit(fromRows(['PFP','PFP'],[3,2,1]),true,3);
const pair=fromRows(['PFF','FPP'],[9,1,8]);
assert.equal(audit(pair,true,3).worstRemainingMs,3);
const expensive=fromRows(['P','F'],[1e9]);
assert.equal(audit(expensive,false).worstRemainingMs,3e9);
const planner=oneErrorPlanner(expensive);
const row={probe:'test 0',outcome:P};
const long=Array(120).fill(row);
long[119]={...row,outcome:F};
assert.deepEqual(planner.step(long),{status:'identified',possible:[{cases:['case 0'],conflictAt:120}],
  elapsedMs:120e9,worstRemainingMs:0,next:null});
for(const bad of [null,{},[null],[{probe:'unknown',outcome:P}],[{...row,outcome:'?'}],
    [{...row,other:true}],[...long,row]])assert.throws(()=>planner.step(bad),TypeError);
for(const bad of [null,{},'PPF','P?','PF ','P\n','F'.repeat(20)])assert.throws(()=>planner.follow(bad),TypeError);
const wide=Array.from({length:10},(_,i)=>P.repeat(i)+F+P.repeat(9-i));
audit(fromRows([...wide,...wide,...wide,...wide],Array(10).fill(1)),false);
assert.throws(()=>oneErrorPlanner(fromRows([...wide,P.repeat(10)],Array(10).fill(1))),/10 distinct/);
assert.equal(totals.exactInputs,655);
assert(totals.inconsistent>0&&totals.grouped>0&&totals.oneError>totals.noError);
console.log(JSON.stringify(totals,null,2));


// Sparse arrays and inherited fields can occur through the JS API.
const good={name:'test',ms:10,fails:['broken']};
const fixture={cases:['ok','broken'],probes:[good]};
assert.throws(()=>oneErrorPlanner({...fixture,cases:Array(1)}));
assert.throws(()=>oneErrorPlanner({...fixture,probes:Array(1)}));
assert.throws(()=>oneErrorPlanner({...fixture,probes:[{...good,fails:Array(1)}]}));
const session=oneErrorPlanner(fixture);
const inherited=Object.assign(Object.create({probe:'test',outcome:'P'}),{x:0,y:1});
assert.throws(()=>session.step([inherited]));
assert.throws(()=>session.step([['test','P']]));
for(const path of ['PFPF','PPF','x','F?',' P',null,5])assert.throws(()=>session.follow(path));
