// Integration example with real ShardShift eligibility checks. The
// manifests are generated, and durations are illustrative planning costs.
'use strict';
const assert=require('node:assert/strict');
const scheduler=require('./shardshift.js');
const {plan,partialPlan,matchPartial}=require('./probeplan.js');
const jobs=['api','cache','driver','forms','parser','store','web'];
const cases=['baseline',...jobs.map(id=>id+' pinned')];
const probes=[];
let audits=0;
// Each incident accidentally pins one job to Linux. Different dispatch
// matrices place different subsets on Mac, so rejection patterns overlap.
for(let bits=1;bits<8;bits++){
  const group=jobs.filter((_,i)=>{
    const x=(i+1)&bits;
    return ((x^(x>>1)^(x>>2))&1)===1;
  });
  const matrix={include:[
    {runner:'mac',jobs:group},
    {runner:'linux',jobs:jobs.filter(id=>!group.includes(id))}
  ]};
  const fails=cases.filter((name,i)=>{
    const input={runners:['linux','mac'],jobs:jobs.map((id,j)=>
      ({id,ms:j+1,...(i===j+1?{on:['linux']}:{})}))};
    audits++;
    try{scheduler.audit(input,matrix,0);return false;}
    catch(e){
      assert(e instanceof TypeError);
      assert.equal(e.message,'Job '+jobs[i-1]+' is ineligible for mac');
      return true;
    }
  });
  assert.deepEqual(fails,group.map(id=>id+' pinned'));
  probes.push({name:'dispatch '+bits,ms:50,fails});
}

// Lose 1/4 of individual reports at random in a reproducible simulation.
// Compare the same underlying complete matrix with three import policies.
let seed=5013;
function missing(){seed=(Math.imul(1664525,seed)+1013904223)>>>0;return seed<2**30;}
const summary={audits,histories:512,cases:0,omitted:0,filledWrong:0,partialWrong:0,unique:0,
  fullColumnPairs:0,confirmedPairs:0,planMs:0,fullMs:0};
for(let n=0;n<summary.histories;n++){
  const results=[];
  for(const p of probes)for(const name of cases){
    if(missing())summary.omitted++;
    else results.push({case:name,probe:p.name,outcome:p.fails.includes(name)?'fail':'pass'});
  }
  const data={cases,probes:probes.map(({name,ms})=>({name,ms})),results};
  const partial=partialPlan(data);
  const filled={cases,probes:probes.map(p=>({name:p.name,ms:p.ms,
    fails:results.filter(r=>r.probe===p.name&&r.outcome==='fail').map(r=>r.case)}))};
  const mistaken=plan(filled);
  const complete=filled.probes.filter(p=>results.filter(r=>r.probe===p.name).length===cases.length);
  const count=complete.length?plan({cases,probes:complete}).distinctPairs:0;
  summary.fullColumnPairs+=count;summary.confirmedPairs+=partial.distinctPairs;
  summary.planMs+=partial.costMs;summary.fullMs+=partial.fullMs;
  assert(partial.optimal && partial.distinctPairs>=count);
  for(const name of cases){
    const answers=selected=>selected.map(id=>probes.find(p=>p.name===id).fails.includes(name)?'F':'P').join('');
    const filledPattern=answers(mistaken.selected);
    const matches=mistaken.signatures.find(x=>x.signature===filledPattern)?.cases||[];
    if(!matches.includes(name))summary.filledWrong++;
    const actual=answers(partial.selected);
    const live=matchPartial(partial,actual);
    summary.cases++;
    if(!live.cases.includes(name))summary.partialWrong++;
    if(live.cases.length===1)summary.unique++;
    // Apply the recommendation until no reliable split remains.
    let seen='?'.repeat(actual.length);
    for(let left=actual.length;left>=0;left--){
      const step=matchPartial(partial,seen);
      assert(step.cases.includes(name));
      if(step.status!=='incomplete')break;
      const i=partial.selected.indexOf(step.next);
      assert(i>=0&&seen[i]==='?'&&left>0);
      seen=seen.slice(0,i)+actual[i]+seen.slice(i+1);
      assert(matchPartial(partial,seen).cases.length<=step.cases.length-step.gain);
    }
  }
}
assert.equal(summary.audits,56);
assert.equal(summary.cases,4096);
assert.equal(summary.partialWrong,0);
assert(summary.filledWrong>0 && summary.fullColumnPairs<summary.confirmedPairs);
console.log(JSON.stringify(summary));
