'use strict';
const {plan,certify,sample}=require('./probeplan.js');
const assert=require('node:assert/strict');
// Enumerate subsets with an independent partition-size test. Restricting
// columns only merges classes, so matching the count proves equivalence.
function brute({probes,cases}){
  const size=s=>new Set(cases.map(c=>s.map(p=>+p.fails.includes(c)).join(''))).size;
  const need=size(probes);
  let optimum=Infinity;
  for(let i=0;i<2**probes.length;i++){
    const s=probes.filter((p,j)=>i&(1<<j));
    if(size(s)===need) optimum=Math.min(optimum,s.reduce((a,b)=>a+b.ms,0));
  }
  return optimum;
}
let seed=123;
function rand(n){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(n*seed/4294967296);}
for(let n=0;n<600;n++){
  const cases=Array.from({length:1+rand(8)},(_,i)=>'c'+i);
  const probes=Array.from({length:1+rand(9)},(_,i)=>({name:'p'+i,ms:1+rand(20),
      fails:cases.filter(()=>rand(3)===0)}));
  const x={cases,probes}, p=plan(x);
  assert(p.optimal);
  assert.equal(p.costMs,brute(x));
  certify(x,plan(x,0).selected);
}
assert.equal(plan(sample).costMs,230);
assert.equal(plan(sample).savedMs,11284);
assert.deepEqual(plan(sample).unresolved,[['double charge','duplicate posting']]);
assert.throws(()=>certify(sample,['all services']),/Lost distinction/);
assert.throws(()=>plan({cases:['x'],probes:[{name:'a',ms:2,fails:['y']}]}),/Unknown/);
assert.throws(()=>plan({...sample,probes:[sample.probes[0],sample.probes[0]]}),/Duplicate/);
assert.throws(()=>plan({...sample,probes:[{name:'x',ms:0,fails:[]}]}),/cost/);
assert.equal(plan({cases:['a','b'],probes:[{name:'z',ms:1,fails:[]}]}).costMs,0);
console.log('600 exhaustive random comparisons, 600 capped plans and eight fixed checks passed.');
