// Integration example with real ShardShift eligibility checks. The
// manifests are generated, and durations are illustrative planning costs.
'use strict';
const assert=require('node:assert/strict');
const scheduler=require('./shardshift.js');
const {oneErrorPlanner,policy}=require('./probeplan.js');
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
const history={cases,probes};
const plan=oneErrorPlanner(history);
const ordinary=policy(history).tree;
const results={audits};
for(const method of ['ordinary','confirm','guarded']){
  let worstMs=0,cleanMs=0,traces=0,wrong=0,wrongOnClean=0;
  for(const name of cases){
    function visit(log,flipped,tree){
      let answer,probe;
      if(method==='guarded'){
        const state=plan.step(log);
        if(state.next)probe=state.next.probe;
        else answer=state.possible[0].cases;
      }else{
        if(tree.cases)answer=tree.cases;
        else probe=tree.probe;
      }
      if(answer){
        traces++;
        if(!answer.includes(name)){wrong++;if(!flipped)wrongOnClean++;}
        worstMs=Math.max(worstMs,50*log.length);
        if(!flipped)cleanMs+=50*log.length;
        return;
      }
      const expected=probes.find(p=>p.name===probe).fails.includes(name)?'F':'P';
      for(const outcome of flipped?[expected]:['P','F']){
        const extended=log.concat({probe,outcome});
        const mistake=flipped||expected!==outcome;
        if(method==='guarded'){visit(extended,mistake);continue;}
        const decision=outcome;
        if(method==='confirm'){
          // Run twice. If the two disagree, take a deciding reading
          // and never repeat subsequent probes: the error is spent.
          const prefix=log.some((r,i)=>i&&r.probe===log[i-1].probe&&r.outcome!==log[i-1].outcome);
          const same=extended.filter(r=>r.probe===probe);
          if(same.length===1&&!prefix){visit(extended,mistake,tree);continue;}
          if(same.length===2&&same[0].outcome!==outcome){visit(extended,mistake,tree);continue;}
        }
        visit(extended,mistake,decision==='P'?tree.pass:tree.fail);
      }
    }
    visit([],false,ordinary);
  }
  assert.equal(wrongOnClean,0);
  if(method!=='ordinary')assert.equal(wrong,0);
  results[method]={traces,wrong,worstMs,meanCleanMs:cleanMs/cases.length};
}
assert.equal(results.guarded.worstMs,plan.step().worstRemainingMs);
assert(results.ordinary.wrong>0);
assert(results.guarded.worstMs<results.confirm.worstMs);
console.log(JSON.stringify(results,null,2));
