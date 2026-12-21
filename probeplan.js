/**
 * ProbePlan | DeltaWeave | MIT.
 * Node >=18. No packages, network requests, shell commands or config required.
 *
 *   node probeplan.js                       # example and real certificate
 *   node probeplan.js history.json          # text summary
 *   node probeplan.js history.json --json   # machine-readable plan
 *   node probeplan.js - --json < rows.json  # stdin, exit 2 for input errors
 *
 *   node probeplan.js --observe       # choose the next test
 *   node probeplan.js --observe=P??   # update with known outcomes
 *
 * Input: {cases:["healthy","bug A","bug B"], probes:[
 *   {name:"quick",ms:40,fails:["bug A"]},
 *   {name:"slow",ms:120,fails:["bug B"]}]}
 * A case is a recorded root cause, a probe is one deterministic CI test.
 * Include a healthy case if detecting any failure is required. Omitted
 * cases pass. Unknown outcomes must be resolved before calling this tool.
 * ms is positive integer serial cost. Unchanged cost per test is assumed.
 * The initial suite is fixed in advance. Optional triage can stop early. It preserves every distinction the full suite
 * can make on the supplied cases. New failures may have other signatures.
 */
'use strict';
const sample = {
  cases: ['healthy','stale cache','UTC drift','retry lost','double charge','duplicate posting'],
  probes: [
    {name:'all services', ms:9100, fails:['stale cache','UTC drift','retry lost','double charge','duplicate posting']},
    {name:'receipt count', ms:85, fails:['retry lost','double charge','duplicate posting']},
    {name:'clock skew', ms:110, fails:['UTC drift','retry lost']},
    {name:'cache read', ms:35, fails:['stale cache']},
    {name:'snapshot check', ms:1400, fails:['double charge','duplicate posting']},
    {name:'remote cache', ms:784, fails:['stale cache']}
  ]
};
function requireInput(ok, message) {
  if (!ok) throw new TypeError(message);
}
function labels(seq,kind,limit) {
  requireInput(Array.isArray(seq) && seq.length>=1 && seq.length<=limit,
    kind+' must be a non-empty array of at most '+limit+' names');
  requireInput(seq.every(s=>typeof s==='string' && s.trim()===s && s.length>0 &&
    s.length<=100 && !/[\x00-\x1f\x7f-\x9f]/.test(s)), 'Bad '+kind+' name');
  requireInput(new Set(seq).size===seq.length, 'Duplicate '+kind+' name');
}
function normalize(data) {
  requireInput(data && Array.isArray(data.probes),'Expected cases and probes');
  labels(data.cases,'case',40);
  labels(data.probes.map(t=>t?.name),'probe',120);
  const known=new Set(data.cases);
  const tests=data.probes.map((t,index)=>{
    requireInput(Number.isSafeInteger(t.ms) && t.ms>0 && t.ms<=1e9,'Invalid cost for '+t.name);
    requireInput(Array.isArray(t.fails) && t.fails.every(s=>known.has(s)) &&
      new Set(t.fails).size===t.fails.length,'Unknown or repeated case in '+t.name);
    const fails=new Set(t.fails);
    return {name:t.name, ms:t.ms, index, outcomes:data.cases.map(s=>fails.has(s))};
  });
  return {names:data.cases, tests};
}
function ones(mask) {
  let n=0;
  while (mask) { mask&=mask-1n; n++; }
  return n;
}
// Convert every distinguishable pair to a coverage requirement. Equal
// columns cost the same information, so keep only the cheaper one.
function coverage(n,tests) {
  const masks=tests.map(()=>0n);
  let bit=1n;
  for (let a=0;a<n;a++) for(let b=a+1;b<n;b++){
    let found=false;
    for(const t of tests) if(t.outcomes[a]!==t.outcomes[b]){
      masks[t.index]|=bit; found=true;
    }
    if(found) bit<<=1n;
  }
  const all=bit-1n;
  const columns=tests.map(t=>({...t,mask:masks[t.index]})).filter(t=>t.mask);
  const useful=columns.filter(t=>!columns.some(u=>
    (u.ms<t.ms || (u.ms===t.ms && u.index<t.index)) && (t.mask & u.mask)===t.mask));
  return {all,useful};
}
function solve(all,columns,budget) {
  const options=[];
  for(let bit=1n;bit<=all;bit<<=1n){
    options.push({bit,tests:columns.filter(t=>t.mask&bit).sort((a,b)=>a.ms-b.ms||a.index-b.index)});
  }
  options.sort((a,b)=>a.tests.length-b.tests.length);
  // Save the union once per pair instead of constructing it each visit.
  for(const row of options){
    row.keep=~row.tests.reduce((mask,t)=>mask|t.mask,0n);
  }
  // Establish a valid upper bound first. Even on the node limit the returned
  // plan always works. Gain per millisecond is compared without rounding.
  let left=all, best=[], cost=0;
  while(left) {
    let choice=null,gain=0;
    for(const t of columns){
      const n=ones(t.mask&left);
      if(n>0 && (!choice || n*choice.ms>gain*t.ms)) { choice=t; gain=n; }
    }
    if(!choice) throw new Error('Invariant: lost distinction');
    best.push(choice); cost+=choice.ms; left&=~choice.mask;
  }
  // A later greedy choice can subsume an earlier one. Remove costly
  // redundancies even when the user provides a zero-node search budget.
  for (const t of [...best].sort((a,b)=>b.ms-a.ms||b.index-a.index)){
    const subset=best.filter(u=>u!==t);
    if (subset.reduce((x,u)=>x|u.mask,0n)===all){best=subset;cost-=t.ms;}
  }
  const seen=new Map();
  let visited=0,cut=false;
  function visit(remaining,spent,path) {
    if(spent>=cost || (seen.get(remaining)??Infinity)<=spent) return;
    if(!remaining){cost=spent; best=path; return;}
    if(visited>=budget){cut=true;return;}
    seen.set(remaining,spent); visited++;
    // Branch on a hard pair. A packing of pairs with disjoint witness sets
    // gives an admissible lower bound: each needs a different paid test.
    let need=remaining, bound=0, first;
    for(const row of options) if(need&row.bit){
      if(!first) first=row;
      bound+=row.tests[0].ms;
      if(spent+bound>=cost) return;
      need&=row.keep;
      if(!need) break;
    }
    for(const t of first.tests){
      visit(remaining&~t.mask,spent+t.ms,path.concat(t));
      if(cut) return;
    }
  }
  visit(all,0,[]);
  return {best,cost,visited,optimal:!cut};
}
// Independent certificate builder. It checks the original pass/fail rows,
// without consulting masks, reduced columns or the optimizer's search state.
function certify(data,selected) {
  const {names,tests}=normalize(data);
  const subset=selected.map(name=>tests.find(t=>t.name===name));
  requireInput(subset.every(Boolean) && new Set(selected).size===selected.length,'Bad plan');
  const groups=new Map();
  const row=(i,list)=>list.map(t=>t.outcomes[i]?'F':'P').join('');
  names.forEach((name,i)=>{
    const signature=row(i,subset), full=row(i,tests);
    if(!groups.has(signature)) groups.set(signature,{signature,full,cases:[]});
    const g=groups.get(signature);
    if(g.full!==full) throw new Error('Lost distinction: '+g.cases[0]+' vs '+name);
    g.cases.push(name);
  });
  return Array.from(groups.values(),({signature,cases})=>({signature,cases}));
}
// A private witness for a probe is a pair that becomes indistinguishable
// when only this probe is dropped. This proves necessity within this plan.
function explain(signatures,selected){
  return selected.map((probe,i)=>{
    const partial=new Map();
    for(const {signature,cases} of signatures){
      const short=signature.slice(0,i)+signature.slice(i+1);
      if(partial.has(short)) return {probe,pair:[partial.get(short),cases[0]]};
      partial.set(short,cases[0]);
    }
    throw new Error('Redundant probe: '+probe);
  });
}
function plan(data,budget=30000) {
  requireInput(Number.isInteger(budget)&&budget>=0&&budget<=200000,'Invalid search budget');
  const {names,tests}=normalize(data);
  const {all,useful}=coverage(names.length,tests);
  const {best,cost,visited,optimal}=solve(all,useful,budget);
  const selected=best.sort((a,b)=>a.ms-b.ms||a.index-b.index).map(t=>t.name);
  const signatures=certify(data,selected);
  const total=tests.reduce((sum,t)=>sum+t.ms,0);
  return {selected,costMs:cost,fullMs:total,savedMs:total-cost,optimal,
    explored:visited,distinctPairs:ones(all),signatures,witnesses:explain(signatures,selected),
    unresolved:signatures.filter(g=>g.cases.length>1).map(g=>g.cases)};
}
function format(result) {
  const badge=result.optimal?'minimum proven':'feasible, node limit reached';
  const summary=['ProbePlan / '+badge,
    'Serial cost: '+result.fullMs+' -> '+result.costMs+' ms ('+result.savedMs+' ms saved)',
    'Run in this order: '+(result.selected.join(' | ') || '(none)'),
    'Lookup (P = pass, F = fail):'];
  for(const g of result.signatures) summary.push('  '+(g.signature||'-')+'  '+g.cases.join(' OR '));
  for(const {probe,pair} of result.witnesses||[]) {
    summary.push('  Without '+probe+': '+pair.join(' and ')+' collide.');
  }
  if(result.unresolved.length) summary.push('OR = indistinguishable even in the full suite. Add a targeted probe.');
  summary.push('An unseen signature means the case is outside this history. Run the full suite.');
  return summary.join('\n');
}
// Optional interactive mode for a known history. Each branch preserves the
// full-suite equivalence class and stops as soon as it is identified.
// '?' is an outcome not yet observed, never an assumed pass.
function advise(result, partial = '?'.repeat(result.selected.length)) {
  const columns = result.selected;
  requireInput(typeof partial === 'string' && partial.length === columns.length &&
    !/[^PF?]/.test(partial), 'Observation must contain one P, F or ? per selected test');
  const possible = result.signatures.filter(g =>
    [...partial].every((ch,j)=>ch==='?'||g.signature[j]===ch));
  if(!possible.length) return {partial,status:'unknown',action:'Run the full suite',cases:[]};
  const cases = possible.flatMap(g=>g.cases);
  if(possible.length===1) return {partial,status:cases.length===1?'match':'ambiguous',cases,
    action:cases.length===1?'Confirm with a full regression':'Add a probe that separates these cases'};
  return {partial,status:'incomplete',cases};
}
// Expected cost is under a uniform prior over still-compatible named cases,
// not signatures. Memo keys describe exactly the remaining signature set.
// For <=12 classes an exhaustive DP considers every nonconstant selected
// test at each subset. For larger sets split by separated pairs per ms.
// No test recurs on a path because it becomes constant after it is observed.
function triage(data, result, partial) {
  const view=advise(result,partial);
  if(view.status!=='incomplete') return view;
  const costs=result.selected.map(n=>data.probes.find(t=>t.name===n).ms);
  const groups=result.signatures.filter(g=>view.cases.includes(g.cases[0]));
  const exact=groups.length<=12;
  const cache=new Map();
  function solve(ids){
    if(ids.length===1) return {mass:groups[ids[0]].cases.length,sum:0,worst:0};
    const key=ids.join(',');
    if(cache.has(key)) return cache.get(key);
    const mass=ids.reduce((s,j)=>s+groups[j].cases.length,0);
    const splits=[];
    for(let i=0;i<costs.length;i++){
      const p=[],f=[];
      for(const j of ids) (groups[j].signature[i]==='P'?p:f).push(j);
      if(!p.length||!f.length) continue;
      const good=p.reduce((s,j)=>s+groups[j].cases.length,0);
      splits.push({i,p,f,gain:good*(mass-good)});
    }
    if(!splits.length) throw new Error('No remaining distinction');
    if(ids.length>12) splits.sort((a,b)=>b.gain*costs[a.i]-a.gain*costs[b.i]||a.i-b.i);
    let best;
    for(const {i,p,f} of splits){
      const yes=solve(p),no=solve(f);
      const sum=mass*costs[i]+yes.sum+no.sum;
      const worst=costs[i]+Math.max(yes.worst,no.worst);
      if(!best||sum<best.sum||sum===best.sum&&worst<best.worst)
        best={i,mass,sum,worst,pass:yes.mass,fail:no.mass};
      if(ids.length>12) break;
    }
    cache.set(key,best);
    return best;
  }
  const x=solve(groups.map((_,i)=>i));
  return {...view,next:result.selected[x.i],position:x.i+1,probeMs:costs[x.i],
    remainingIfPass:x.pass,remainingIfFail:x.fail,
    expectedRemainingMs:x.sum/x.mass,worstRemainingMs:x.worst,
    prior:'uniform over matching named cases',method:exact?'exact within the selected tests':'greedy split'};
}
function guidance(x) {
  const lines=['Observed '+(x.partial||'(none)')+' | '+x.status,
    'Compatible history: '+(x.cases.join(' / ')||'none')];
  if(x.status==='incomplete') lines.push(
    'Next: '+x.next+' at position '+x.position+' ('+x.probeMs+' ms).',
    'A pass leaves '+x.remainingIfPass+' cases, a failure leaves '+x.remainingIfFail+'.',
    'Remaining: '+x.expectedRemainingMs.toFixed(2)+' ms expected, '+x.worstRemainingMs+' ms worst case.',
    'Assumption: '+x.prior+' | '+x.method+'.');
  else lines.push(x.action);
  return lines.join('\n');
}
function main(args) {
  if(args.includes('--help')){
    console.log('node probeplan.js [history.json|-] [--observe=F?P] [--json]\n'+
      'F = failed, P = passed, ? = unknown, in the fixed plan order. Use --observe to begin.\n'+
      'Input: {"cases":["ok","fault"],"probes":[{"name":"unit","ms":9,"fails":["fault"]}]}\n'+
      'Supply deterministic outcomes only. Planned costs do not measure real elapsed time.');
    return;
  }
  const flags=args.filter(x=>x==='--observe'||x.startsWith('--observe='));
  const files=args.filter(x=>x!=='--json'&&!flags.includes(x));
  requireInput(flags.length<=1&&files.length<=1&&!(files[0]||'').startsWith('--'),'See --help for usage');
  const input=files.length?JSON.parse(require('node:fs').readFileSync(files[0]==='-'?0:files[0],'utf8').replace(/^\uFEFF/,'')):sample;
  const answer=plan(input);
  if(flags.length || !files.length) answer.triage=triage(input,answer,
    flags[0]==='--observe'||!flags.length?undefined:flags[0].slice('--observe='.length));
  const text=format(answer)+(answer.triage?'\n\n'+guidance(answer.triage):'');
  console.log(args.includes('--json')?JSON.stringify(answer,null,2):text);
}
if(typeof module!=='undefined') module.exports={plan,certify,format,sample,advise,triage};
if(typeof document==='undefined'&&(typeof require==='undefined'||typeof module==='undefined'||require.main===module)){
  try {main(typeof process==='undefined'?[]:process.argv.slice(2));}
  catch(err){console.error('ProbePlan: '+err.message); if(typeof process!=='undefined') process.exitCode=2;}
}
