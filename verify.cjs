'use strict';
const {plan,triage,sample}=require('./probeplan.js');
const assert=require('node:assert/strict');
const {execFileSync,spawnSync}=require('node:child_process');
const {writeFileSync}=require('node:fs');
const path=require('node:path');
const exe=path.join(__dirname,'probeplan.js');
const calls=(...args)=>execFileSync(process.execPath,[exe,...args],{encoding:'utf8'});

function oracle(rows, tests){
  if(new Set(rows.map(r=>r.sig)).size<2) return [0,0];
  let best=[Infinity,Infinity];
  for(let j=0;j<tests.length;j++){
    const pass=rows.filter(r=>r.sig[j]==='P'),fail=rows.filter(r=>r.sig[j]==='F');
    if(!pass.length || !fail.length) continue;
    const left=oracle(pass,tests),right=oracle(fail,tests);
    const score=left[0]+right[0]+rows.length*tests[j].ms;
    const worst=Math.max(left[1],right[1])+tests[j].ms;
    if(score<best[0] || score===best[0]&&worst<best[1]) best=[score,worst];
  }
  return best;
}
const stats={inputs:0,exactOracles:0,trajectories:0,totalFixedCost:0,totalObservedCost:0,
  encounters:{match:0,ambiguous:0},branches:0,skipped:0};
function verify(input,checkExact){
  const fixed=plan(input,0);
  const tests=fixed.selected.map(s=>input.probes.find(t=>t.name===s));
  const fullSig=(name,list)=>list.map(t=>t.fails.includes(name)?'F':'P').join('');
  const rows=input.cases.map(name=>({name,sig:fullSig(name,tests),all:fullSig(name,input.probes)}));
  const root=triage(input,fixed);
  let sum=0,worst=0;
  if(checkExact){
    const [s,w]=oracle(rows,tests);
    assert.equal(root.expectedRemainingMs??0,s/rows.length);
    assert.equal(root.worstRemainingMs??0,w);
    stats.exactOracles++;
  }
  for(const target of rows){
    let partial='?'.repeat(tests.length),time=0;
    for(let k=0;;k++){
      assert(k<=tests.length);
      const guide=triage(input,fixed,partial);
      const valid=rows.filter(r=>[...partial].every((ch,j)=>ch==='?'||ch===r.sig[j]));
      assert.deepEqual(guide.cases.slice().sort(),valid.map(r=>r.name).sort());
      if(guide.status!=='incomplete'){
        const expected=rows.filter(r=>r.all===target.all).map(r=>r.name);
        assert.deepEqual(guide.cases.slice().sort(),expected.slice().sort());
        assert.equal(guide.status,expected.length>1?'ambiguous':'match');
        stats.encounters[guide.status]++;
        break;
      }
      const pos=guide.position-1;
      assert.equal(partial[pos],'?');
      assert.equal(tests[pos].name,guide.next);
      assert.equal(guide.probeMs,tests[pos].ms);
      assert.equal(guide.remainingIfPass,valid.filter(r=>r.sig[pos]==='P').length);
      assert.equal(guide.remainingIfFail,valid.filter(r=>r.sig[pos]==='F').length);
      time+=tests[pos].ms;
      partial=partial.slice(0,pos)+target.sig[pos]+partial.slice(pos+1);
      stats.branches++;
    }
    assert(time<=fixed.costMs);
    sum+=time;worst=Math.max(worst,time);
    if(time<fixed.costMs) stats.skipped++;
    stats.trajectories++;
    stats.totalFixedCost+=fixed.costMs;
    stats.totalObservedCost+=time;
  }
  assert.equal(sum/rows.length,root.expectedRemainingMs??0);
  assert.equal(worst,root.worstRemainingMs??0);
  stats.inputs++;
  return {cases:rows.length,fixedMs:fixed.costMs,meanMs:sum/rows.length,worstMs:worst};
}
const demo=verify(sample,true);
assert.equal(demo.fixedMs,230);
assert.equal(demo.worstMs,230);
assert.equal(demo.meanMs,1165/6);
let seed=123456789;
const rnd=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(n*seed/4294967296);};
for(let i=0;i<220;i++){
  const small=i<200;
  const cases=Array.from({length:small?1+rnd(8):15+rnd(26)},(_,i)=>'case '+i);
  const probes=Array.from({length:small?1+rnd(7):9+rnd(6)},(_,i)=>({name:'probe '+i,
    ms:rnd(700)+1,fails:cases.filter(()=>rnd(3)===0)}));
  verify({cases,probes},small);
}
const fromCli=s=>JSON.parse(calls('--observe='+s,'--json')).triage;
assert.equal(fromCli('FFF').status,'unknown');
assert.equal(fromCli('PFP').status,'ambiguous');
assert.equal(fromCli('??P').status,'incomplete');
assert.equal(fromCli('PFF').status,'match');
for(const arg of ['--observe=P','--observe=f?p','--observe=F?!'])assert.equal(spawnSync(process.execPath,[exe,arg]).status,2);
const output={demo,stats,bytes:require('node:fs').statSync(exe).size,scope:'Offline synthetic histories. Input costs in milliseconds. No live benchmark or official score.'};
console.log(JSON.stringify(output,null,2));
writeFileSync(path.join(__dirname,'validation.json'),JSON.stringify(output,null,2)+'\n');
