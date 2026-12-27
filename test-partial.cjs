// Exhaustive oracle with ordinary arrays. No coverage masks or pruning.
'use strict';
const assert=require('node:assert/strict');
const {partialPlan,certifyPartial,matchPartial,partialExample,plan,oneErrorPlanner}=require('./probeplan.js');
const check=(fn)=>assert.throws(fn,TypeError);
function audit(rows,costs){
  const cases=rows.map((_,i)=>'r'+i);
  const probes=costs.map((ms,i)=>({name:'c'+i,ms}));
  const results=[];
  for(const [i,row] of rows.entries())for(const [j,v] of [...row].entries()){
    if(v!=='?')results.push({case:cases[i], probe:probes[j].name,outcome:v==='F'?'fail':'pass'});
  }
  const data={cases,probes,results};
  const signatures=probes.map((_,j)=>rows.map(s=>s[j]).join(''));
  const all=signatures.map((_,i)=>i);
  const pairs=[],ambiguous=[];
  for(let i=0;i<rows.length;i++)for(let j=i+1;j<rows.length;j++){
    const visible=all.filter(t=>['FP','PF'].includes(signatures[t][i]+signatures[t][j]));
    if(visible.length)pairs.push(visible);
    else ambiguous.push([cases[i],cases[j]]);
  }
  const valid=picks=>pairs.every(group=>group.some(p=>picks.includes(p)));
  let minimum=Infinity;
  function brute(i,cost,kept){
    if(i===all.length){
      if(valid(kept))minimum=Math.min(minimum,cost);
      return;
    }
    brute(i+1,cost,kept);
    brute(i+1,cost+costs[i],kept.concat(i));
  }
  brute(0,0,[]);
  for(const budget of [0,30000]){
    const p=partialPlan(data,budget);
    const picks=p.selected.map(n=>Number(n.slice(1)));
    assert(valid(picks));
    assert.equal(p.costMs,picks.reduce((sum,i)=>sum+costs[i],0));
    assert.equal(p.distinctPairs,pairs.length);
    assert.deepEqual(p.unresolved,ambiguous);
    assert.equal(p.witnesses.length,picks.length);
    for(const x of picks)assert(!valid(picks.filter(y=>x!==y)));
    if(budget)assert(p.optimal);
    if(p.optimal)assert.equal(p.costMs,minimum);
    for(let i=0;i<rows.length;i++){
      for(const fill of ['P','F']){
        const log=picks.map(t=>rows[i][t]==='?'?fill:rows[i][t]).join('');
        const matches=matchPartial(p,log);
        const wanted=cases.filter((_,k)=>picks.every((t,j)=>rows[k][t]==='?'||log[j]===rows[k][t]));
        assert.deepEqual(matches.cases,wanted);
        assert(matches.cases.includes(cases[i]));
        assert.equal(matches.status,wanted.length===1?'match':'ambiguous');
        replays++;
      }
    }
  }
}
let replays=0, state=27;
function random(n){state=(Math.imul(1664525,state)+1013904223)>>>0;return Math.floor(state/2**32*n);}
for(let n=0;n<729;n++){
  const pattern=n.toString(3).padStart(6,'0').replace(/\d/g,m=>'PF?'[m]);
  audit(pattern.match(/../g),[4,3]);
}
for(let n=0;n<1024;n++){
  const rows=Array.from({length:6},()=>Array.from({length:8},()=>'FPPF?'[random(5)]).join(''));
  audit(rows,Array.from({length:8},()=>random(80)+1));
}
const snapshot=JSON.stringify(partialExample);
const example=partialPlan(partialExample);
assert.equal(example.costMs,90);
assert.equal(example.distinctPairs,5);
assert.equal(example.evidence.missing,4);
assert.deepEqual(matchPartial(example,'FFP').cases,['migration','stale seed']);
assert.equal(JSON.stringify(partialExample),snapshot);
const edit=(...changes)=>({...partialExample,results:partialExample.results.concat(...changes)});
const first=partialExample.results[0];
const repeat=partialPlan(edit(first,first,{...first,outcome:'skip'}));
assert.equal(repeat.evidence.repeated,2);
assert.deepEqual(repeat.selected,example.selected);
check(()=>partialPlan(edit({...first,outcome:'fail'})));
check(()=>partialPlan(edit({...first,outcome:'invalid'})));
check(()=>partialPlan(edit({...first,probe:'new'})));
check(()=>partialPlan(edit(null)));
check(()=>partialPlan({...partialExample,probes:[{name:'x',ms:0}]}));
check(()=>partialPlan({...partialExample,results:Array(20001).fill(first)}));
check(()=>plan(partialExample));
check(()=>oneErrorPlanner(partialExample));
check(()=>certifyPartial(partialExample,['timer']));
check(()=>matchPartial(example,'F'));
check(()=>matchPartial(example,'FFX'));
const empty=partialPlan({...partialExample,results:[]});
assert.equal(empty.costMs,0);
assert.equal(matchPartial(empty).cases.length,4);
assert.equal(matchPartial(empty).status,'ambiguous');
// A and B overlap, B and C overlap, yet A and C are distinct.
audit(['P','?','F'],[1]);
assert.equal(replays,33336);
console.log(JSON.stringify({exhaustive:729,random:1024,bridge:1,replays}));
