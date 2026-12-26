// SPDX-License-Identifier: MIT
// Independent oracle and outcome replay for the two one-error strategies.
'use strict';
const assert=require('node:assert/strict');
const api=require('./probeplan.js');
const sharder=require('./shardshift.js');
const old=process.argv.length===3?require(require('node:path').resolve(process.argv[2])):api;
let state=0x70e3c861;
function draw(n){
  state=(Math.imul(state,1664525)+1013904223)>>>0;
  return Math.floor(state*n/4294967296);
}
const logMetrics={seed:state,states:0,zeroError:0,oneError:0,audits:0,named:0};
const outcomes=d=>d.cases.map(name=>d.probes.map(t=>t.fails.includes(name)?'F':'P').join(''));
// Use one disagreement counter per named case. Enumerate every separating
// probe, including complements and more expensive duplicates. No bit sets.
function reference(d){
  const signature=outcomes(d);
  const prior=new Map();
  function match(strikes){
    const k=strikes.join(',');
    if(prior.has(k))return prior.get(k);
    logMetrics.states++;
    const ids=d.cases.map((_,i)=>i).filter(i=>strikes[i]<2);
    const active=ids.filter(i=>strikes[i]===0);
    const counted=active.length?active:ids;
    let best={worst:Infinity,total:Infinity,count:counted.length};
    if(new Set(ids.map(i=>signature[i])).size<=1)best={...best,worst:0,total:0};
    else for(const [j,probe] of d.probes.entries()){
      if(new Set(ids.map(i=>signature[i][j])).size<2)continue;
      const branches=['P','F'].map(out=>{
        const child=match(strikes.map((s,i)=>Math.min(2,s+Number(signature[i][j]!==out))));
        return [child.worst,counted.some(i=>signature[i][j]===out)?child.total:0];
      });
      const worst=probe.ms+Math.max(...branches.map(b=>b[0]));
      const total=probe.ms*counted.length+branches[0][1]+branches[1][1];
      if(worst<best.worst||worst===best.worst&&total<best.total)best={worst,total,count:counted.length};
    }
    prior.set(k,best);
    return best;
  }
  return log=>match(signature.map(pattern=>Math.min(2,log.reduce((s,r)=>
    s+Number(pattern[d.probes.findIndex(t=>t.name===r.probe)]!==r.outcome),0))));
}
function truth(d,planner,allowError){
  const sig=outcomes(d);
  let sum=0,worst=0;
  for(let i=0;i<d.cases.length;i++){
    const group=d.cases.filter((_,k)=>sig[k]===sig[i]);
    function run(log,flip){
      const answer=planner.step(log);
      if(!answer.next){
        assert.equal(answer.status,'identified');
        assert.deepEqual(answer.possible,[{cases:group,conflictAt:flip}]);
        worst=Math.max(worst,answer.elapsedMs);
        if(flip===null)sum+=answer.elapsedMs;
        if(allowError)logMetrics[flip===null?'zeroError':'oneError']++;
        return;
      }
      assert(log.length<19);
      const probe=answer.next.probe;
      const k=d.probes.findIndex(t=>t.name===probe);
      assert(k>=0);
      const value=sig[i][k];
      run(log.concat({probe,outcome:value}),flip);
      if(allowError&&flip===null)run(log.concat({probe,outcome:value==='F'?'P':'F'}),log.length+1);
    }
    run([],null);
  }
  if(allowError)assert.equal(worst,planner.step().worstRemainingMs);
  return sum;
}
const results={};
function compare(d,name,exact){
  const a=old.oneErrorPlanner(d),b=api.oneErrorPlanner(d,{preferClean:true});
  const start=b.step();
  assert.equal(start.worstRemainingMs,a.step().worstRemainingMs);
  assert.deepEqual(a.step(),api.oneErrorPlanner(d).step());
  const before=truth(d,a,false),after=truth(d,b,true);
  assert(after<=before);
  assert.equal(after,start.tieBreak.totalMs);
  assert.equal(after/d.cases.length,start.tieBreak.meanMs);
  assert.equal(d.cases.length,start.tieBreak.caseCount);
  logMetrics.named+=d.cases.length;
  if(exact){
    const oracle=reference(d);
    const log=[];
    for(let q=0;q<7;q++){
      const report=b.step(log),ref=oracle(log);
      assert.equal(report.worstRemainingMs,ref.count?ref.worst:null);
      assert.equal(report.tieBreak.totalMs,ref.count?ref.total:null);
      assert.equal(report.tieBreak.caseCount,ref.count);
      log.push({probe:d.probes[draw(d.probes.length)].name,outcome:draw(2)?'F':'P'});
    }
  }
  const x=results[name]??={histories:0,named:0,faster:0,unchanged:0,before:0,after:0};
  x.histories++;
  x.named+=d.cases.length;x.before+=before;x.after+=after;
  x[after<before?'faster':'unchanged']++;
}
compare(api.sample,'demo',true);
const example={cases:['clean','A','B','B again'],probes:[
  {name:'a',ms:1e9,fails:['A']},{name:'b',ms:1e9,fails:['B','B again']},
  {name:'not-a',ms:1e9,fails:['clean','B','B again']}]};
compare(example,'maxCosts',true);
assert.throws(()=>api.oneErrorPlanner(example,{preferClean:1}),TypeError);
for(const args of [['--guard-fast','--guard'],['--guard-fast=Q'],['--guard-fast','--budget=3']]){
  const child=require('node:child_process').spawnSync(process.execPath,
    [require('node:path').join(__dirname,'probeplan.js'),...args],{encoding:'utf8'});
  assert.equal(child.status,2);
  assert.match(child.stderr,/^ProbePlan:/);
}
const noTest={cases:['x','y'],probes:[{name:'common',ms:1,fails:[]}]};
compare(noTest,'identical',true);
// Fixed sample: mixed costs, duplicate signatures, cheap and expensive probes.
for(let z=0;z<1000;z++){
  const cases=Array.from({length:3+draw(8)},(_,i)=>'case '+i);
  const width=3+draw(10);
  const probes=Array.from({length:width},(_,i)=>({
    name:'probe '+i,ms:5*(z%3===0?1:1+draw(z%3===1?6:250)),
    fails:cases.filter(()=>draw(2))
  }));
  compare({cases,probes},'generated',z<220&&cases.length<=6);
}
// Collect real verdicts from the matrix auditor. No job is run. A single
// changed eligibility rule may affect several overlapping matrices.
const jobs=['api','cache','driver','forms','parser','store','web'];
const cases=['baseline',...jobs.map(id=>id+' pinned')];
const probes=Array.from({length:7},(_,k)=>{
  const group=jobs.filter((_,i)=>(((i+1)&(k+1)).toString(2).split('1').length-1)%2);
  const matrix={include:[{runner:'mac',jobs:group},{runner:'linux',jobs:jobs.filter(id=>!group.includes(id))}]};
  const fails=cases.filter((_,i)=>{
    const spec={runners:['linux','mac'],jobs:jobs.map((id,j)=>({id,ms:j+1,...(i===j+1?{on:['linux']}:{})}))};
    logMetrics.audits++;
    try {sharder.audit(spec,matrix,0);return false;}
    catch(err){assert(err instanceof TypeError);assert.equal(err.message,'Job '+jobs[i-1]+' is ineligible for mac');return true;}
  });
  assert.deepEqual(fails,group.map(id=>id+' pinned'));
  return {name:'dispatch '+(k+1),ms:50,fails};
});
compare({cases,probes},'equalAudit',true);
for(let i=0;i<160;i++){
  const priced=probes.map(p=>({...p,ms:10*(1+draw(12))}));
  compare({cases,probes:priced},'auditPrices',i<3);
}
assert.equal(logMetrics.audits,56);
assert(results.generated.faster>0);
console.log(JSON.stringify({metrics:logMetrics,results},null,2));
