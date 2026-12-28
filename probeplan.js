/**
 * ProbePlan | DeltaWeave | MIT.
 * Node >=18. No packages, network requests, shell commands or config required.
 *
 *   node probeplan.js                       # example and real certificate
 *   node probeplan.js history.json          # text summary
 *   node probeplan.js history.json --json   # machine-readable plan
 *   node probeplan.js - --json < rows.json  # stdin, exit 2 for input errors
 *
 *   node probeplan.js partial.json --partial  # explicit results with possible skips
 *   node probeplan.js --policy        # bounded worst-case decision tree
 *   node probeplan.js --budget=4       # feasible even at intermediate limits
 *   node probeplan.js --guard-fast   # minimum clean mean among minimax continuations
 *   node probeplan.js --rescue    # partial rows, one error, unavailable tests
 *   node probeplan.js --self-test
 *   node probeplan.js --observe       # choose the next test
 *   node probeplan.js --observe=P??   # update with known outcomes
 *
 * Input: {cases:["healthy","bug A","bug B"], probes:[
 *   {name:"quick",ms:40,fails:["bug A"]},
 *   {name:"slow",ms:120,fails:["bug B"]}]}
 * A case is a recorded root cause, a probe is one deterministic CI test.
 * Include a healthy case if detecting any failure is required. Omitted
 * cases pass. For incomplete data use --partial or --rescue with explicit result rows.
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
  requireInput(Array.from(seq).every(s=>typeof s==='string' && s.trim()===s && s.length>0 &&
    s.length<=100 && !/[\x00-\x1f\x7f-\x9f]/.test(s)), 'Bad '+kind+' name');
  requireInput(new Set(seq).size===seq.length, 'Duplicate '+kind+' name');
}
function normalize(data) {
  requireInput(!data || !Object.hasOwn(data,'results'),'Use --partial with recorded results');
  requireInput(data && Array.isArray(data.probes),'Expected cases and probes');
  labels(data.cases,'case',40);
  labels(data.probes.map(t=>t?.name),'probe',120);
  const known=new Set(data.cases);
  const tests=data.probes.map((t,index)=>{
    requireInput(Number.isSafeInteger(t.ms) && t.ms>0 && t.ms<=1e9,'Invalid cost for '+t.name);
    requireInput(Array.isArray(t.fails) && Array.from(t.fails).every(s=>known.has(s)) &&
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
    for(const t of tests) if(t.outcomes[a]!==null && t.outcomes[b]!==null && t.outcomes[a]!==t.outcomes[b]){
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
    best.push(choice); left&=~choice.mask;
  }
  // A later choice can subsume an earlier one. The bound may be hit
  // immediately after ANY new complete path, including one found by DFS.
  // Keep an irredundant incumbent so each test has its own witness.
  function accept(path){
    best=path;
    for(const t of [...path].sort((a,b)=>b.ms-a.ms||b.index-a.index)){
      const subset=best.filter(u=>u!==t);
      if(subset.reduce((x,u)=>x|u.mask,0n)===all)best=subset;
    }
    cost=best.reduce((s,t)=>s+t.ms,0);
  }
  accept(best);
  const seen=new Map();
  let visited=0,cut=false;
  function visit(remaining,spent,path) {
    if(spent>=cost || (seen.get(remaining)??Infinity)<=spent) return;
    if(!remaining){accept(path);return;}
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
// Derive a full decision tree, even if it uses a test omitted from the
// cheapest fixed suite. The cost guarantee is relative to the old adaptive
// traversal, which itself can never exceed the fixed suite's cost.
// A plan is not a diagnosis for an incident outside the supplied history.
function policy(data,budget=30000) {
  const fixed=plan(data,budget);
  const groups=fixed.signatures;
  requireInput(groups.length<=10,'Policy export supports up to 10 distinct signatures. Use --observe for larger histories.');
  const reference=triage(data,fixed);
  const cap=reference.worstRemainingMs??0;
  const {names,tests}=normalize(data);
  const reps=groups.map(g=>names.indexOf(g.cases[0]));
  const probes=tests.map(t=>({
    name:t.name,ms:t.ms,
    fails:reps.reduce((mask,r,i)=>mask|(Number(t.outcomes[r])<<i),0)
  }));
  const memo=new Map();
  const indices=groups.map((_,i)=>i);
  // For each compatible subset keep the least total cost at every
  // useful worst-case limit. Keeping only the cheapest subtree could
  // silently discard a slightly costlier branch that fits the limit.
  function frontier(mask){
    if(memo.has(mask))return memo.get(mask);
    const ids=indices.filter(i=>mask&(1<<i));
    if(ids.length===1) {
      const leaf=[{sum:0,worst:0,tree:{cases:groups[ids[0]].cases.slice()}}];
      memo.set(mask,leaf);return leaf;
    }
    const mass=ids.reduce((n,i)=>n+groups[i].cases.length,0);
    const byWorst=new Map();
    for(const t of probes){
      const f=t.fails&mask,p=mask^f;
      if(!p||!f||t.ms>cap)continue;
      const left=frontier(p),right=frontier(f);
      // Lists have increasing worst and strictly decreasing summed
      // cost. Sweep both lists at a common child deadline. For any
      // such deadline, the last affordable item on each side is best.
      let i=-1,j=-1;
      while(i+1<left.length||j+1<right.length){
        const limit=Math.min(left[i+1]?.worst??Infinity,right[j+1]?.worst??Infinity);
        const worst=t.ms+limit;
        if(worst>cap)break;
        if(left[i+1]?.worst===limit)i++;
        if(right[j+1]?.worst===limit)j++;
        if(i<0||j<0)continue;
        const sum=t.ms*mass+left[i].sum+right[j].sum;
        if(sum<(byWorst.get(worst)?.sum??Infinity)){
          byWorst.set(worst,{sum,worst,tree:{
            probe:t.name,ms:t.ms,pass:left[i].tree,fail:right[j].tree
          }});
        }
      }
    }
    const useful=[];
    for(const r of [...byWorst.values()].sort((a,b)=>a.worst-b.worst)){
      if(!useful.length||r.sum<useful[useful.length-1].sum)useful.push(r);
    }
    memo.set(mask,useful);return useful;
  }
  const choices=frontier((1<<groups.length)-1);
  const best=choices[choices.length-1];
  if(!best)throw new Error('No tree fits a known feasible cost bound');
  const profile={
    prior:'uniform over named cases',
    baseline:{fixedMs:fixed.costMs,expectedMs:reference.expectedRemainingMs??0,worstMs:cap},
    expectedMs:best.sum/names.length,worstMs:best.worst,
    tradeoffs:choices.map(x=>({expectedMs:x.sum/names.length,worstMs:x.worst})),
    tree:best.tree
  };
  if(profile.expectedMs>profile.baseline.expectedMs||profile.worstMs>cap)
    throw new Error('Tree violated its baseline');
  auditPolicy(data,profile);
  return profile;
}

// Re-enact every known incident using only raw pass/fail rows. Check the
// entire membership of each leaf, not just the presence of the target.
function auditPolicy(data,answer) {
  const {names,tests}=normalize(data);
  const byName=new Map(tests.map(t=>[t.name,t]));
  const traces=names.map((_,i)=>tests.map(t=>Number(t.outcomes[i])).join(''));
  let sum=0,worst=0;
  names.forEach((_,i)=>{
    const used=new Set();
    let t=answer.tree,ms=0;
    while(t && Object.hasOwn(t,'probe')){
      const probe=byName.get(t.probe);
      requireInput(probe&&!used.has(probe)&&t.ms===probe.ms,'Invalid tree step');
      used.add(probe);
      ms+=probe.ms;t=probe.outcomes[i]?t.fail:t.pass;
    }
    const group=names.filter((_,j)=>traces[i]===traces[j]);
    requireInput(t && Array.isArray(t.cases) && group.length===t.cases.length &&
      group.every(n=>t.cases.includes(n)), 'Tree changed a diagnosis');
    sum+=ms;worst=Math.max(ms,worst);
  });
  requireInput(answer.expectedMs===sum/names.length&&answer.worstMs===worst,'Tree costs do not replay');
  return true;
}

// Compile a policy that can correct one unreliable reading. A historical
// fingerprint must be complete; the fault itself cannot change mid-session.
function oneErrorPlanner(data,{preferClean=false}={}) {
  requireInput(typeof preferClean==='boolean','preferClean must be true or false');
  const {names,tests}=normalize(data);
  const groups=new Map();
  names.forEach((name,i)=>{
    const key=tests.map(t=>Number(t.outcomes[i])).join('');
    if(!groups.has(key))groups.set(key,{row:i,cases:[]});
    groups.get(key).cases.push(name);
  });
  const classes=[...groups.values()], n=classes.length;
  requireInput(n<=10,'One-error mode accepts up to 10 distinct histories');
  const full=(1<<n)-1;
  const all=tests.map(t=>({
    probe:t.name,ms:t.ms,index:t.index,
    fails:classes.reduce((m,g,i)=>m|(Number(t.outcomes[g.row])<<i),0)
  }));
  // A complementary test swaps the same two continuations. Use the
  // cheaper representative for planning, but accept either in the log.
  const byName=new Map(all.map(t=>[t.probe,t]));
  const cheapest=new Map();
  for(const t of all){
    const k=Math.min(t.fails,full^t.fails);
    if(k&&(!cheapest.has(k)||cheapest.get(k).ms>t.ms))cheapest.set(k,t);
  }
  const probes=[...cheapest.values()].sort((a,b)=>a.ms-b.ms||a.index-b.index);
  const memo=new Map();
  // Count cases rather than bit patterns: two indistinguishable incidents
  // still count twice when estimating the mean over named incidents.
  const counts=new Uint8Array(1<<n);
  if(preferClean)for(let m=1;m<=full;m++){
    const bit=m&-m;
    counts[m]=counts[m^bit]+classes[31-Math.clz32(bit)].cases.length;
  }
  // clean: no disagreement yet. spent: exactly one. A further conflict
  // eliminates a spent group. Given the matching mask m, children are
  // (clean & m, (spent & m) | (clean & ~m)).
  function solve(clean,spent){
    const live=clean|spent;
    if(!(live&(live-1)))return {cost:0,sum:0};
    const key=(clean<<n)|spent;
    if(memo.has(key))return memo.get(key);
    let best={cost:Infinity,sum:Infinity};
    for(const t of probes){
      if(t.ms>best.cost||(!preferClean&&t.ms===best.cost))break;
      const f=t.fails;
      // A constant answer has a branch that leaves the state unchanged.
      // A split strictly decreases 2*|clean| + |spent| on both branches.
      if(!(live&f)||!(live&~f))continue;
      const left=solve(clean&~f,(spent&~f)|(clean&f));
      if(t.ms+left.cost>best.cost||(!preferClean&&t.ms+left.cost===best.cost))continue;
      const right=solve(clean&f,(spent&f)|(clean&~f));
      const pass=left.cost,fail=right.cost;
      const cost=t.ms+Math.max(pass,fail);
      if(cost>best.cost)continue;

      // The deadline is optimal at *every* continuation, including after
      // an off-plan reading. Among equal deadlines prefer shorter honest
      // paths. If no clean case survives, every remaining case has used
      // its one error. A branch entered only by an error has zero clean
      // mass and must not contribute its fallback sum to the parent.
      const sum=preferClean ? t.ms*counts[clean||spent]+
        (!clean||(clean&~f)?left.sum:0)+(!clean||(clean&f)?right.sum:0) : 0;
      if(cost<best.cost||sum<best.sum)best={cost,t,pass,fail,sum};
    }
    if(!best.t)throw Error('No separating test for distinct histories');
    memo.set(key,best);return best;
  }
  function step(log=[]){
    requireInput(Array.isArray(log)&&log.length<=120,'Supply up to 120 readings');
    let clean=full,spent=0,elapsedMs=0;
    const mismatch=Array(n).fill(null);
    for(let i=0;i<log.length;i++){
      const row=log[i], t=byName.get(row?.probe);
      requireInput(t&&!Array.isArray(row)&&Object.hasOwn(row,'probe')&&Object.hasOwn(row,'outcome')&&
        ['P','F'].includes(row.outcome)&&Object.keys(row).length===2,
        'Reading '+(i+1)+' needs a known probe and outcome P or F');
      const match=row.outcome==='F'?t.fails:full^t.fails;
      for(let j=0;j<n;j++)if(clean&~match&(1<<j))mismatch[j]=i+1;
      spent=(spent&match)|(clean&~match);clean&=match;
      elapsedMs+=t.ms;
    }
    const possible=[];
    classes.forEach((g,i)=>{
      if((clean|spent)&(1<<i))possible.push({cases:[...g.cases],conflictAt:mismatch[i]});
    });
    const {cost,t,pass,fail,sum}=solve(clean,spent);
    const count=counts[clean||spent];
    return {
      status:t?'test':possible.length?'identified':'inconsistent',
      possible, elapsedMs, worstRemainingMs:possible.length?cost:null,
      ...(preferClean?{tieBreak:{
        mode:'prefer-clean', caseCount:count, prior:clean?'consistent cases':'one-conflict cases',
        totalMs:count?sum:null, meanMs:count?sum/count:null
      }}:{}),
      next:t?{probe:t.probe,ms:t.ms,afterPassMs:pass,afterFailMs:fail}:null
    };
  }
  // The short CLI transcript follows the policy itself. Explicit named
  // logs supplied to step() can also contain results from other tests.
  function follow(pattern=''){
    requireInput(typeof pattern==='string'&&/^[PF]{0,19}$/.test(pattern),'Use a sequence of P and F');
    const readings=[];
    let state=step();
    for(const outcome of pattern){
      requireInput(state.next,'Readings after a final diagnosis');
      readings.push({probe:state.next.probe,outcome});
      state=step(readings);
    }
    return {readings,...state};
  }
  return {step,follow};
}

// Import terminal observations without treating a cancelled or missing check as a pass.
// The same code runs in the browser and the CLI. Nothing here dispatches a job.
const partialExample = {
  cases:['green','migration','stale seed','timeout'],
  probes:[{name:'schema',ms:20},{name:'cache',ms:30},{name:'timer',ms:40},{name:'suite',ms:500}],
  results:[
    {case:'green',probe:'schema',outcome:'pass'},
    {case:'green',probe:'cache',outcome:'pass'},
    {case:'green',probe:'timer',outcome:'pass'},
    {case:'green',probe:'suite',outcome:'pass'},
    {case:'migration',probe:'schema',outcome:'fail'},
    {case:'migration',probe:'cache',outcome:'skip'},
    {case:'migration',probe:'timer',outcome:'pass'},
    {case:'stale seed',probe:'cache',outcome:'fail'},
    {case:'stale seed',probe:'timer',outcome:'pass'},
    {case:'timeout',probe:'schema',outcome:'pass'},
    {case:'timeout',probe:'cache',outcome:'pass'},
    {case:'timeout',probe:'timer',outcome:'fail'},
    {case:'timeout',probe:'suite',outcome:'fail'}
  ]
};

function historicalRows(data){
  requireInput(data && Array.isArray(data.results) && data.results.length<=20000,
    'Expected up to 20,000 historical results');
  requireInput(Array.isArray(data.probes) && data.probes.every(p=>p && !Object.hasOwn(p,'fails')),
    'Use results or fails, never both');
  const {names,tests}=normalize({cases:data.cases,probes:data.probes.map(t=>({...t,fails:[]}))});
  for(const t of tests)t.outcomes.fill(null);
  const rows=new Map(names.map((name,i)=>[name,i]));
  const cols=new Map(tests.map(t=>[t.name,t]));
  let recorded=0, repeated=0, skipped=0;
  for(const r of data.results){
    const i=rows.get(r?.case), t=cols.get(r?.probe);
    requireInput(t && i!==undefined,'Result references an unknown case or probe');
    requireInput(['pass','fail','skip'].includes(r.outcome),'Use pass, fail or skip');
    if(r.outcome==='skip'){skipped++;continue;}
    const old=t.outcomes[i], result=r.outcome==='fail';
    requireInput(old===null || old===result,'Contradictory results for '+r.case+' / '+r.probe);
    if(old===null)recorded++;
    else repeated++;
    t.outcomes[i]=result;
  }
  return {names,tests,evidence:{recorded,repeated,skipped,missing:names.length*tests.length-recorded}};
}

// A pair needs two observations in the same column with opposite outcomes.
// Compatibility with an unknown is not transitive. Keep the actual pairs.
function certifyPartial(data,selected){
  const {names,tests,evidence}=historicalRows(data);
  const all=new Map(tests.map(t=>[t.name,t]));
  requireInput(Array.isArray(selected) && selected.every(name=>all.has(name)) &&
    selected.length===new Set(selected).size,'Invalid partial plan');
  const subset=selected.map(name=>all.get(name));
  const signatures=names.map((name,i)=>({name,signature:subset.map(t=>
    t.outcomes[i]===null?'?':t.outcomes[i]?'F':'P').join('')}));
  const unresolved=[], exclusive=new Map();
  let distinctPairs=0;
  for(let a=0;a<names.length;a++)for(let b=a+1;b<names.length;b++){
    const separates=t=>typeof t.outcomes[a]==='boolean' && typeof t.outcomes[b]==='boolean' &&
      t.outcomes[a]!==t.outcomes[b];
    const pair=[names[a],names[b]];
    if(!tests.some(separates)){unresolved.push(pair);continue;}
    const kept=subset.filter(separates);
    requireInput(kept.length,'Missing a known distinction between '+pair.join(' and '));
    if(kept.length===1&&!exclusive.has(kept[0].name))exclusive.set(kept[0].name,pair);
    distinctPairs++;
  }
  return {evidence,signatures,distinctPairs,unresolved,
    witnesses:selected.filter(x=>exclusive.has(x)).map(probe=>({probe,pair:exclusive.get(probe)}))};
}
function partialPlan(data,budget=30000){
  requireInput(Number.isInteger(budget)&&budget>=0&&budget<=200000,'Invalid search budget');
  const {names,tests}=historicalRows(data);
  const {all,useful}=coverage(names.length,tests);
  const {best,cost,optimal,visited}=solve(all,useful,budget);
  const selected=best.sort((a,b)=>a.ms-b.ms||a.index-b.index).map(t=>t.name);
  const certificate=certifyPartial(data,selected);
  requireInput(certificate.witnesses.length===selected.length,'Redundant check in partial plan');
  const fullMs=tests.reduce((s,t)=>s+t.ms,0);
  return {mode:'partial',selected,durations:best.map(t=>t.ms),costMs:cost,fullMs,savedMs:fullMs-cost,optimal,
    explored:visited,...certificate};
}
function matchPartial(plan, partial='?'.repeat(plan.selected.length)){
  requireInput(plan.mode==='partial' && typeof partial==='string' &&
    partial.length===plan.selected.length && !/[^PF?]/.test(partial),
    'Provide one P, F or ? for every selected check');
  const rows=plan.signatures.filter(row=>Array.from(partial).every((seen,i)=>
    seen==='?'||row.signature[i]==='?'||row.signature[i]===seen));
  const cases=rows.map(r=>r.name);
  const result={partial,cases};
  if(!rows.length)return {...result,status:'unknown',action:'No known case fits. Run a full regression'};
  if(rows.length===1)return {...result,status:'match',action:'One compatible history remains. Confirm with a full run'};
  // Missing outcomes survive either reading. Prefer the largest guaranteed
  // elimination per millisecond. This is a local ordering heuristic.
  let best=null;
  for(const [i,name] of plan.selected.entries()){
    if(partial[i]!=='?')continue;
    const pass=rows.filter(x=>x.signature[i]==='P').length;
    const fail=rows.filter(x=>x.signature[i]==='F').length;
    const gain=Math.min(pass,fail),cost=plan.durations[i];
    if(gain && (!best||gain*best.probeMs>best.gain*cost))
      best={next:name,probeMs:cost,gain,remainingIfPass:cases.length-fail,remainingIfFail:cases.length-pass};
  }
  if(best)return {...result,status:'incomplete',...best};
  return {...result,status:'ambiguous',action:'No remaining check guarantees a split. Recover missing historical results or investigate manually'};
}

// A Node test reporter and a conservative importer. Only a complete stream
// produces a report. Store labels and measurements, never diagnostics or paths.
async function* nodeReport(events){
  const rows=[], stack=[], names=new Set();
  let complete=false, ignored=0;
  for await (const {type,data:d} of events){
    if(type==='test:summary' && !d.file){complete=true;continue;}
    if(!['test:start','test:pass','test:fail'].includes(type))continue;
    requireInput(!complete && Number.isInteger(d.nesting) && d.nesting>=0,'Bad event order');
    if(type==='test:start'){
      requireInput(d.nesting===stack.length,'Missing parent');
      if(stack.length)stack[stack.length-1].parent=true;
      stack.push({name:d.name,parent:false});
      continue;
    }
    const end=stack.pop();
    requireInput(end && stack.length===d.nesting && d.name===end.name,'Unbalanced test stream');
    if(end.parent || d.details?.type!=='test' || d.details?.error?.exitCode!==undefined){ignored++;continue;}
    // A file-level failure, cancellation or interrupted setup is not an
    // observed assertion. Do not turn a filename or stale value into a probe.
    if(type==='test:fail' && !d.todo && !d.skip &&
       d.details.error?.failureType!=='testCodeFailure'){ignored++;continue;}
    const path=stack.map(x=>x.name).concat(d.name);
    requireInput(path.every(x=>typeof x==='string' && x.trim()===x && x && !/(^| )>( |$)/.test(x)),
      'Use non-empty labels without the path separator');
    const name=path.join(' > ');
    labels([name],'probe',1);
    requireInput(!names.has(name),'Duplicate test path. Give each leaf a unique name');
    names.add(name);
    const elapsed=d.details.duration_ms;
    requireInput(Number.isFinite(elapsed) && elapsed>=0 && elapsed<=1e9,'Invalid timing');
    rows.push({name,ms:Math.max(1,Math.ceil(elapsed)),
      outcome:d.skip || d.todo?'skip':type==='test:pass'?'pass':'fail'});
  }
  requireInput(complete && stack.length===0 && rows.length,'Incomplete or empty Node test stream');
  labels(rows.map(x=>x.name),'probe',120);
  yield JSON.stringify({format:'probeplan-node-1',ignored,rows})+'\n';
}

function importRuns(data){
  requireInput(data && Object.keys(data).length===1 &&
    Array.isArray(data.runs) && data.runs.length>=2 && data.runs.length<=80,
    'Use a runs array with 2 to 80 reports');
  const names=new Map(), times=new Map();
  let skipped=0,ignored=0,readings=0;
  for(const run of data.runs){
    const id=run?.label, report=run?.report;
    labels([id],'case',1);
    requireInput(report?.format==='probeplan-node-1' && Array.isArray(report.rows) &&
      Number.isSafeInteger(report.ignored) && report.ignored>=0 && report.ignored<=1e7,
      'Expected a complete ProbePlan Node report');
    labels(report.rows.map(r=>r?.name),'probe',120);
    ignored+=report.ignored;
    if(!names.has(id))names.set(id,new Map());
    const cells=names.get(id);
    for(const row of report.rows){
      const {name,ms,outcome}=row;
      requireInput(['pass','fail','skip'].includes(outcome) &&
        Number.isSafeInteger(ms) && ms>=1 && ms<=1e9,'Invalid measurement');
      if(!times.has(name))times.set(name,[]);
      if(outcome==='skip'){skipped++;continue;}
      readings++;
      times.get(name).push(ms);
      if(!cells.has(name))cells.set(name,{pass:0,fail:0});
      cells.get(name)[outcome]++;
    }
  }
  const cases=[...names.keys()].sort();
  labels(cases,'case',40);
  requireInput(cases.length>=2,'Use at least two different history labels');
  const probes=[],results=[],conflicts=[],omitted=[];
  const columns=[...times.keys()].sort();
  labels(columns,'probe',120);
  for(const name of columns){
    const values=times.get(name).sort((a,b)=>a-b);
    if(!values.length){omitted.push(name);continue;}
    // Upper median of completed readings. Time includes conflicted runs.
    probes.push({name,ms:values[Math.floor(values.length/2)]});
    for(const id of cases){
      const cell=names.get(id).get(name);
      if(!cell)continue;
      if(cell.pass && cell.fail){conflicts.push({case:id,probe:name,...cell});continue;}
      results.push({case:id,probe:name,outcome:cell.pass?'pass':'fail'});
    }
  }
  requireInput(probes.length,'No completed checks');
  return {history:{cases,probes,results},audit:{runs:data.runs.length,readings,skipped,ignored,conflicts,omitted}};
}
function recordedPlan(data){
  if(!data || !Object.hasOwn(data,'runs'))return partialPlan(data);
  const {history,audit}=importRuns(data);
  return {...partialPlan(history),capture:audit};
}

// Triage a *partial* history even when one fresh result is unreliable.
// A missing cell permits either outcome on every run. It can never be
// counted as a contradiction, even when another observation disagrees.
function rescuePlanner(data) {
  const input=data&&Object.hasOwn(data,'runs') ? importRuns(data).history : data;
  const {names,tests}=historicalRows(input);
  const n=names.length;
  requireInput(n>=2&&n<=10,'Rescue needs 2 to 10 named histories');
  const probes=tests.map(({name,ms,index,outcomes})=>{
    let pass=0,fail=0;
    outcomes.forEach((out,i)=>{
      if(out===true)fail|=1<<i;
      if(out===false)pass|=1<<i;
    });
    return {probe:name,ms,index,pass,fail};
  }).sort((a,b)=>a.ms-b.ms||a.index-b.index);
  const byName=new Map(probes.map(t=>[t.probe,t]));
  let version=null;
  const memo=new Map();

  // "intact" means no contradictory readings, "used" means exactly one.
  // For a known opposite answer, demote intact histories and discard used
  // ones. A split with known P and F drives down 2*intact + used on either
  // branch. Any other test has a possible branch with no progress at all.
  function solve(intact,used,blocked) {
    const key=(intact<<n)|used;
    if(memo.has(key))return memo.get(key);
    const live=intact|used;
    let best=null;
    for(const t of probes){
      if(best && t.ms>=best.cost)break;
      if(!(live&t.pass)||!(live&t.fail)||blocked.has(t.probe))continue;
      const child=opposite=>solve(intact&~opposite,
        (used&~opposite)|(intact&opposite),blocked).cost;
      const p=child(t.fail);
      if(best && t.ms+p>=best.cost)continue;
      const f=child(t.pass);
      const cost=t.ms+Math.max(p,f);
      if(!best||cost<best.cost)best={cost,next:{
        probe:t.probe,ms:t.ms,afterPassMs:p,afterFailMs:f
      }};
    }
    // No surviving pair has a confirmed opposite reading on an available
    // probe. They may still have *different* signatures with missing cells.
    const result=best||{cost:0,next:null};
    memo.set(key,result);
    return result;
  }

  function step(readings=[]) {
    requireInput(Array.isArray(readings)&&readings.length<=256,'Use up to 256 readings');
    let intact=(1<<n)-1,used=0,elapsedMs=0;
    const blocked=new Set(),conflicts=Array(n).fill(null);
    for(let k=0;k<readings.length;k++){
      const r=readings[k],t=byName.get(r?.probe);
      requireInput(t&&!Array.isArray(r)&&Object.hasOwn(r,'probe')&&Object.hasOwn(r,'outcome')&&
        Object.keys(r).length===2&&['P','F','S'].includes(r.outcome),
        'Reading '+(k+1)+' needs a known probe and outcome P, F or S');
      requireInput(!blocked.has(t.probe),'Cannot reuse an unavailable probe');
      if(r.outcome==='S'){blocked.add(t.probe);continue;}
      const opposite=r.outcome==='P'?t.fail:t.pass;
      for(let i=0;i<n;i++)if(intact&opposite&(1<<i))conflicts[i]=k+1;
      used=(used&~opposite)|(intact&opposite);
      intact&=~opposite;
      elapsedMs+=t.ms;
    }
    // A different set of available tests changes both the optimal cost
    // and the terminal condition. Never reuse cached choices across sets.
    const current=JSON.stringify([...blocked].sort());
    if(current!==version){version=current;memo.clear();}
    const {next,cost}=solve(intact,used,blocked);
    const possible=[],unresolved=[];
    for(let i=0;i<n;i++){
      const bit=1<<i;
      if(!((intact|used)&bit))continue;
      possible.push({cases:[names[i]],conflictAt:conflicts[i]});
      if(next)continue;
      for(let j=0;j<i;j++){
        const other=1<<j;
        if(!((intact|used)&other))continue;
        // Name the least expensive missing resource that would restore
        // a known distinction, or say explicitly that the logs lack one.
        const test=probes.find(t=>((bit&t.pass)&&(other&t.fail))||((other&t.pass)&&(bit&t.fail)));
        if(test&&!blocked.has(test.probe))throw Error('Unexamined separating check');
        unresolved.push({cases:[names[j],names[i]],restore:test?.probe??null});
      }
    }
    return {status:next?'test':!possible.length?'inconsistent':possible.length===1?'identified':'ambiguous',
      possible,unresolved,unavailable:[...blocked],elapsedMs,worstRemainingMs:possible.length?cost:null,
      next:next?{...next}:null};
  }
  function follow(path='') {
    requireInput(typeof path==='string'&&path.length<=139&&!/[^PFS]/.test(path),'Use a sequence of P, F and S');
    const readings=[];
    let answer=step();
    for(const outcome of path){
      requireInput(answer.next,'Readings after rescue stopped');
      readings.push({probe:answer.next.probe,outcome});
      answer=step(readings);
    }
    return {readings,...answer};
  }
  return {step,follow};
}

// A saved diagnosis is display data, never evidence. Recompute from the
// source and the named log before giving the next instruction.
function replayRescue(session) {
  requireInput(session&&Array.isArray(session.readings)&&session.history,'Expected a saved rescue session');
  const result=rescuePlanner(session.history).step(session.readings);
  return {readings:session.readings,...result};
}

function collectFiles(paths){
  requireInput(paths.length>=2 && paths.length<=80,'Use --collect case=file.json case=file.json ...');
  const fs=require('node:fs');
  const runs=paths.map(arg=>{
    const split=arg.indexOf('=');
    requireInput(split>0 && split+1<arg.length,'Expected label=filename');
    const file=arg.slice(split+1), stat=fs.statSync(file);
    requireInput(stat.isFile() && stat.size<=200000,'Use a regular report file up to 200 KB');
    const report=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
    return {label:arg.slice(0,split),report};
  });
  // Assemble only documented fields. No arbitrary metadata in the export.
  importRuns({runs});
  return {runs:runs.map(({label,report:{format,ignored,rows}})=>({
    label,report:{format,ignored,rows:rows.map(({name,outcome,ms})=>({name,outcome,ms}))}
  }))};
}

const retryExample={runs:[
  ['clean','PPPP'],['clean','PPPF'],['expired','FF?P'],['missing','FPFF']
].map(([label,marks])=>({label,report:{format:'probeplan-node-1',ignored:1,
  rows:['open','renew','lookup','replay'].map((name,i)=>({name,ms:[8,2,14,3][i],
    outcome:marks[i]==='P'?'pass':marks[i]==='F'?'fail':'skip'}))
}}))};

function selfTest(){
  const small={cases:['0','1','2','3'],probes:[
    {name:'A',ms:10,fails:['0','1']},
    {name:'B',ms:10,fails:['0','2']},
    {name:'C',ms:6,fails:['0']}
  ]};
  const tree=policy(small);
  requireInput(tree.baseline.expectedMs===20&&tree.expectedMs===18&&tree.worstMs===20,'Branch costs changed');
  const stopped={cases:[...'012345'],probes:['123','1235','125','124','14'].map((s,i)=>
    ({name:'p'+i,ms:[19,2,19,20,19][i],fails:[...s]}))};
  for(let budget=0;budget<=8;budget++)plan(stopped,budget);
  requireInput(plan(stopped,4).costMs===57,'Interrupted plan was not pruned');
  return 'ProbePlan checks passed';
}

function main(args) {
  if(args[0]==='--collect'){
    console.log(JSON.stringify(collectFiles(args.slice(1))));return;
  }
  if(args.includes('--help')){
    console.log('node probeplan.js [history.json|-] [--observe=F?P | --policy] [--budget=N] [--json]\n'+
      'F = failed, P = passed, ? = unknown, in the fixed plan order. Use --observe to begin.\n'+
      'Input: {"cases":["ok","fault"],"probes":[{"name":"unit","ms":9,"fails":["fault"]}]}\n'+
      'Node 24: node --test --test-reporter=./probeplan.js --test-reporter-destination=clean.json suite.cjs\n'+
      'Repeat for each scenario. Use unique, sanitized leaf paths, then run:\n'+
      '  node probeplan.js --collect clean=clean.json broken=fault.json > history.json\n'+
      'Use a label twice to combine repeat runs. Disagreements for a check stay unknown.\n'+
      'For recorded results use --partial[=PF?...] alone for a JSON plan. Skips and missing cells stay unknown.\n'+
      'Use --rescue[=PFS...] to protect partial histories against one bad reading. S marks a check unavailable.\n'+
      'Use session.json --replay-rescue to recompute a saved rescue session from its named log.\n'+
      'Use --guard or --guard=PF... to tolerate one incorrect reading (up to 10 histories).\n'+
      'Use --guard-fast[=PF...] to prefer shorter clean runs at the same worst-case limit.\n'+
      'Keep the same mode when replaying outcomes. Named logs may be reused in either mode.\n'+
      'Use --policy alone to export a JSON tree over all probes (up to 10 signatures).\n'+
      'Use --budget=0..200000 to limit fixed search nodes. Try --self-test for built-in checks.\n'+
      'Supply deterministic outcomes only. Planned costs do not measure real elapsed time.');
    return;
  }
  if(args.length===1&&args[0]==='--self-test'){console.log(selfTest());return;}
  const rescue=args.filter(x=>/^--rescue(?:=|$)|^--replay-rescue$/.test(x));
  if(rescue.length){
    const mode=rescue[0], files=args.filter(x=>x!==mode);
    const replay=mode==='--replay-rescue';
    requireInput(rescue.length===1 && files.length<=1 && !files[0]?.startsWith('--') && (!replay||files.length),
      'Use [history.json|-] with --rescue[=PFS...] or session.json with --replay-rescue');
    const input=files.length?JSON.parse(require('node:fs').readFileSync(files[0]==='-'?0:files[0],'utf8').replace(/^\uFEFF/,'')):retryExample;
    const answer=replay?replayRescue(input):rescuePlanner(input).follow(mode==='--rescue'?'':mode.slice(9));
    console.log(JSON.stringify(answer,null,2));return;
  }
  const partialFlag=args.filter(x=>/^--partial(?:=|$)/.test(x));
  if(partialFlag.length){
    const paths=args.filter(x=>x!==partialFlag[0]);
    requireInput(partialFlag.length===1 && paths.length<=1 && !paths[0]?.startsWith('--'),
      'Use [history.json|-] and --partial[=PF?...] alone');
    const data=paths.length?JSON.parse(require('node:fs').readFileSync(paths[0]==='-'?0:paths[0],'utf8').replace(/^\uFEFF/,'')):partialExample;
    const answer=recordedPlan(data);
    const log=partialFlag[0]==='--partial'?undefined:partialFlag[0].slice(10);
    console.log(JSON.stringify({...answer,triage:matchPartial(answer,log)},null,2));
    return;
  }
  const guard=args.filter(x=>/^--guard(?:-fast)?(?:=|$)/.test(x));
  if(guard.length){
    const paths=args.filter(x=>x!==guard[0]);
    requireInput(guard.length===1&&paths.length<=1&&!paths[0]?.startsWith('--'),
      'Use [history.json|-] with either --guard[=PF...] or --guard-fast[=PF...] alone');
    const input=paths.length?JSON.parse(require('node:fs').readFileSync(paths[0]==='-'?0:paths[0],'utf8').replace(/^\uFEFF/,'')):sample;
    const mode=guard[0].split('=')[0];
    const path=guard[0].slice(mode.length+1);
    requireInput(guard[0]===mode||guard[0].startsWith(mode+'='),'Malformed guard flag');
    console.log(JSON.stringify(oneErrorPlanner(input,{preferClean:mode==='--guard-fast'}).follow(path),null,2));return;
  }
  const limits=args.filter(x=>/^--budget=[0-9]+$/.test(x));
  const exportTree=args.includes('--policy');
  requireInput(limits.length<=1&&args.filter(x=>x==='--policy').length<=1,'Duplicate option');
  const budget=limits.length?Number(limits[0].slice(9)):30000;
  args=args.filter(x=>!limits.includes(x)&&x!=='--policy');
  const flags=args.filter(x=>x==='--observe'||x.startsWith('--observe='));
  const files=args.filter(x=>x!=='--json'&&!flags.includes(x));
  requireInput(flags.length<=1&&files.length<=1&&!(files[0]||'').startsWith('--'),'See --help for usage');
  const input=files.length?JSON.parse(require('node:fs').readFileSync(files[0]==='-'?0:files[0],'utf8').replace(/^\uFEFF/,'')):sample;
  if(exportTree){
    requireInput(!flags.length,'--policy starts from the full history. Use --observe separately.');
    console.log(JSON.stringify(policy(input,budget),null,2));return;
  }
  const answer=plan(input,budget);
  if(flags.length || !files.length) answer.triage=triage(input,answer,
    flags[0]==='--observe'||!flags.length?undefined:flags[0].slice('--observe='.length));
  const text=format(answer)+(answer.triage?'\n\n'+guidance(answer.triage):'');
  console.log(args.includes('--json')?JSON.stringify(answer,null,2):text);
}
if(typeof module!=='undefined') module.exports=Object.assign(nodeReport,{nodeReport,importRuns,rescuePlanner,replayRescue,recordedPlan,retryExample,partialPlan,matchPartial,certifyPartial,partialExample,oneErrorPlanner,plan,certify,format,sample,advise,triage,policy,auditPolicy,selfTest});
if(typeof document==='undefined'&&(typeof require==='undefined'||typeof module==='undefined'||require.main===module)){
  try {main(typeof process==='undefined'?[]:process.argv.slice(2));}
  catch(err){console.error('ProbePlan: '+err.message); if(typeof process!=='undefined') process.exitCode=2;}
}
