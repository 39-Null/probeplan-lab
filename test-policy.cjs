// Run with Node.js 18+ from any directory. No I/O beyond running the CLI
// and reading a previous release if passed as the sole argument.
'use strict';
const assert=require('node:assert/strict');
const {resolve}=require('node:path');
const {spawnSync}=require('node:child_process');
const solver=require('./probeplan.js');
const {policy,plan,certify,triage,auditPolicy}=solver;
const old=process.argv[2]?require(resolve(process.argv[2])):null;
const report={histories:0,profiles:0,tracedCases:0,interruptions:0,optimalAtCut:0,
  policyWins:0,strictWorstWins:0,meanBefore:0,meanAfter:0,frontierChoices:0,
  priorExceptions:0,priorComparisons:0};
let state=31337;
function draw(n){
  state=(Math.imul(state,1664525)+1013904223)>>>0;
  return Math.floor(n*state/4294967296);
}
function history(n,m){
  const cases=Array.from({length:n},(_,i)=>'case #'+i);
  const probes=Array.from({length:m},(_,i)=>({name:'t'+i,ms:1+draw(40),
    fails:cases.filter(()=>draw(5)<=1)}));
  return {cases,probes};
}
// A separate exhaustive oracle: no pair masks, no Pareto pruning, no
// optimization over child deadlines. Enumerate both children for every test.
function oracle(data,cases,limit){
  const splits=data.probes.filter(p=>cases.some(n=>p.fails.includes(n))&&cases.some(n=>!p.fails.includes(n)));
  if(!splits.length)return [{sum:0,worst:0}];
  const out=[];
  for(const p of splits){
    if(p.ms>limit)continue;
    const pass=oracle(data,cases.filter(c=>!p.fails.includes(c)),limit-p.ms);
    const fail=oracle(data,cases.filter(c=>p.fails.includes(c)),limit-p.ms);
    for(const a of pass)for(const b of fail)
      out.push({sum:a.sum+b.sum+cases.length*p.ms,worst:p.ms+Math.max(a.worst,b.worst)});
  }
  return out;
}
function verify(data,slow){
  const p=policy(data),base=plan(data),baseline=triage(data,base);
  assert.equal(p.baseline.expectedMs,baseline.expectedRemainingMs??0);
  assert.equal(p.baseline.worstMs,baseline.worstRemainingMs??0);
  assert(p.worstMs<=p.baseline.worstMs&&p.expectedMs<=p.baseline.expectedMs);
  if(p.expectedMs<p.baseline.expectedMs)report.policyWins++;
  if(p.worstMs<p.baseline.worstMs)report.strictWorstWins++;
  if(p.tradeoffs.length>1)report.frontierChoices++;
  report.meanBefore+=p.baseline.expectedMs;
  report.meanAfter+=p.expectedMs;
  report.histories++;
  report.tracedCases+=data.cases.length;
  if(slow){
    const frontier=[];
    const all=oracle(data,data.cases,p.baseline.worstMs).sort((a,b)=>a.worst-b.worst||a.sum-b.sum);
    for(const opt of all){
      const expectedMs=opt.sum/data.cases.length;
      if(frontier.length===0||expectedMs<frontier.at(-1).expectedMs)
        frontier.push({expectedMs,worstMs:opt.worst});
    }
    assert.deepEqual(frontier,p.tradeoffs);
    report.profiles++;
  }
}
function interrupt(data,budgets){
  const optimum=plan(data);
  assert(optimum.optimal);
  let last=Infinity;
  for(const b of budgets){
    const fixed=plan(data,b);
    assert(fixed.costMs<=last&&fixed.costMs>=optimum.costMs);
    last=fixed.costMs;
    if(fixed.optimal) assert.equal(fixed.costMs,optimum.costMs);
    else {report.interruptions++;if(fixed.costMs===optimum.costMs)report.optimalAtCut++;}
    assert(fixed.explored<=b);
    assert.equal(fixed.costMs,data.probes.reduce((a,t)=>a+(fixed.selected.includes(t.name)?t.ms:0),0));
    certify(data,fixed.selected);
    for(const probe of fixed.selected)
      assert.throws(()=>certify(data,fixed.selected.filter(n=>n!==probe)),/Lost distinction/);
    if(old){
      let x;try{x=old.plan(data,b);}catch(err){assert.match(err.message,/Redundant probe/);report.priorExceptions++;continue;}
      assert(fixed.costMs<=x.costMs);report.priorComparisons++;
    }
  }
}
const stopped={cases:[...'012345'],probes:['123','1235','125','124','14'].map((s,i)=>
  ({name:'p'+i,ms:[19,2,19,20,19][i],fails:[...s]}))};
interrupt(stopped,[0,1,2,3,4,5,6,7,8]);
assert.equal(plan(stopped,4).costMs,57);
assert.equal(plan(stopped,4).optimal,false);
const branch={cases:[...'0123'],probes:['01','02','0'].map((s,i)=>({name:'ABC'[i],ms:i===2?6:10,fails:[...s]}))};
const exported=policy(branch);
assert.equal(exported.expectedMs,18);assert.equal(exported.worstMs,20);
assert.equal(exported.baseline.expectedMs,20);
for(const tamper of [p=>p.tree.ms++,p=>p.worstMs++,p=>p.tree.fail=null,p=>p.tree.pass=p.tree.fail,
  p=>p.expectedMs=0,p=>p.tree.pass=p.tree]){
  const p=structuredClone(exported);tamper(p);
  assert.throws(()=>auditPolicy(branch,p));
}
for(let i=0;i<1000;i++){
  const small=i<320;
  verify(history(1+draw(small?6:10),1+draw(small?6:16)),small);
}
for(let i=0;i<400;i++)interrupt(history(5+draw(7),5+draw(7)),[0,1,2,3,4,5,7,10,15,21]);
assert(report.policyWins>0&&report.interruptions>0&&report.frontierChoices>0);
const keys=Array.from({length:11},(_,i)=>'c'+i);
const wide={cases:keys,probes:keys.map(k=>({name:k,ms:1,fails:[k]}))};
assert.throws(()=>policy(wide),/10 distinct/);
function cli(a,x=branch){
  return spawnSync(process.execPath,[resolve(__dirname,'probeplan.js'),...a],{input:JSON.stringify(x),encoding:'utf8',timeout:10000});
}
assert.deepEqual(JSON.parse(cli(['-','--policy']).stdout),exported);
assert.equal(JSON.parse(cli(['-','--budget=4','--json'],stopped).stdout).costMs,57);
assert.equal(cli(['--self-test']).status,0);
for(const a of [['--policy','--observe'],['--budget=-1'],['--budget=200001'],['--budget=1','--budget=3'],['--policy','--policy']])assert.equal(cli(a).status,2);
for(const k of ['meanBefore','meanAfter'])report[k]=+(report[k]/report.histories).toFixed(5);
console.log(JSON.stringify(report,null,2));
