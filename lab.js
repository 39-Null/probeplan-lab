'use strict';
// All rendering uses text nodes. Never evaluate a job or a probe name.
(() => {
  const byId=id=>document.getElementById(id);
  const txt=(id,value)=>{byId(id).textContent=value;};
  function item(parent,tag,content) {
    const elem=document.createElement(tag);
    elem.textContent=content;parent.appendChild(elem);return elem;
  }
  const ms=n=>n.toLocaleString('en-US',{maximumFractionDigits:2})+' ms';
  const pretty=x=>JSON.stringify(x,null,2);
  let mode,source,result,observed,output;
  const drafts={};
  const labels={
    schedule:['ShardShift / Automation','Split a test run across machines.',
      'Keep all checks. Share setup costs on each runner and respect machine restrictions. Compare the result with a rotating assignment.',
      'Each job needs an ID and duration. Add a fixture or restrict the runners with “on”.',
      'Schedule jobs','node shardshift.js suite.json --matrix',
      'Use 1–8 equal-speed runners and 1–128 independent jobs, with integer costs in milliseconds. An optional fixture is prepared once per runner. Browser search stops at 35,000 nodes. The matrix lists assigned jobs. Your dispatcher is responsible for running them.'],
    triage:['ProbePlan / Developer tools','Choose the next diagnostic test.',
      'Use known failures to find a short, informative set of checks. Record passes and failures to narrow down the cause.',
      'List known cases. For each probe, enter its duration in ms and the cases that fail it.',
      'Plan probes','node probeplan.js history.json --observe',
      'Use 1–40 cases and 1–120 deterministic probes. Historical cases are equally likely. The adaptive policy is exact over the selected checks for up to 12 distinct signatures, and uses a heuristic above that. A new incident can mimic an old one. Run full regression before release.']
  };
  const input=byId('input');
  function table(title,columns,rows){
    const place=byId('table');place.replaceChildren();
    const t=item(place,'table','');
    item(t,'caption',title);
    const head=item(item(t,'thead',''),'tr','');
    for(const col of columns)item(head,'th',col).scope='col';
    const body=item(t,'tbody','');
    for(const row of rows){
      const tr=item(body,'tr','');
      for(const value of row){
        const [label,hint]=Array.isArray(value)?value:[value];
        const c=item(tr,'td',label);
        if(hint)item(c,'small',hint);
      }
    }
  }
  function metric(cost,baseline,label,origin,exact){
    txt('badge',exact?'Minimum proven':'Feasible plan');
    txt('metric',ms(cost));txt('measure',label);
    txt('saving',ms(baseline-cost)+' saved');txt('basis','vs '+ms(baseline)+' '+origin);
    byId('why').replaceChildren();
  }
  function scheduleView(){
    const x=result,b=x.lowerBound;
    metric(x.finishMs,x.baselineMs,'Last runner finishes','rotation',x.optimal);
    table('Dispatch plan',['Runner','Jobs in order','Finish'],x.shards.map(s=>{
      const setup=s.steps.filter(step=>step.kind==='setup');
      return [s.runner,[s.jobs.join(' → ')||'Idle',setup.length?'Prepare '+setup.map(v=>v.id).join(', '):''],ms(s.finishMs)];
    }));
    item(byId('why'),'p','Job time totals '+ms(x.workMs)+', plus '+ms(x.setupMs)+' in one-time setups across the runners. No jobs are skipped.');
    item(byId('why'),'p',b.kind==='capacity'?
      'At least '+ms(b.load)+' of work is restricted to '+b.runners.join(', ')+'. Dividing by '+b.runners.length+' gives a lower bound of '+ms(b.ms)+'.':
      'Job '+b.id+' and its setup require at least '+ms(b.ms)+'.');
    item(byId('why'),'p',x.optimal?'No faster feasible assignment exists under the supplied assumptions.':
      'Search stopped before proving optimality. The remaining gap is at most '+ms(x.finishMs-b.ms)+'.');
    output=x;
    txt('json-title','CI matrix');txt('output',pretty(x.matrix));txt('download-label','Full schedule and matrix');
  }
  function observations(){
    const x=triage(source,result,observed);
    const all=byId('buttons');
    for(let i=0;i<result.selected.length;i++){
      for(const b of all.children[i].querySelectorAll('button'))b.setAttribute('aria-pressed',String(observed[i]===b.value));
    }
    const t=byId('next');t.replaceChildren();
    if(x.status==='incomplete'){
      item(t,'strong','Next · '+x.next+' ('+ms(x.probeMs)+')');
      item(t,'p',x.remainingIfPass+' cases if it passes, '+x.remainingIfFail+' if it fails. Expected remaining time '+ms(x.expectedRemainingMs)+'.');
    }else{
      item(t,'strong',({unknown:'Unseen pattern',ambiguous:'Indistinguishable cases',match:'One historical match'})[x.status]);
      item(t,'p',x.action+'.');
    }
    if(x.cases.length)item(t,'p','Compatible with '+x.cases.join(' / ')+'.');
    output={...result,triage:x};txt('output',pretty(output));
  }
  function triageView(){
    const x=result;
    metric(x.costMs,x.fullMs,'Fixed diagnostic suite','full suite',x.optimal);
    observed='?'.repeat(x.selected.length);
    const all=byId('buttons');all.replaceChildren();
    for(const [i,name] of x.selected.entries()){
      const row=item(all,'div','');row.className='choice';
      item(row,'span',name);
      const buttons=item(row,'div','');
      for(const [key,label] of [['?','Unknown'],['P','Pass'],['F','Fail']]){
        const b=item(buttons,'button',label);b.value=key;b.type='button';b.setAttribute('aria-label',name+' / '+label);
        b.addEventListener('click',()=>{observed=observed.slice(0,i)+key+observed.slice(i+1);observations();});
      }
    }
    observations();
    table('Historical signatures',['Pass / Fail','Possible causes'],x.signatures.map(g=>[g.signature||'None',g.cases.join(' / ')]));
    item(byId('why'),'p','The fixed plan retains all '+x.distinctPairs+' distinguishable case pairs. P means pass and F means fail, in the order shown above.');
    for(const w of x.witnesses)item(byId('why'),'p','Without “'+w.probe+'”, '+w.pair[0]+' and '+w.pair[1]+' would look identical.');
    txt('json-title','Plan and observations');txt('download-label','Plan, evidence and current matches');
  }
  function render(){
    byId('error').hidden=true;
    byId('observations').hidden=mode!=='triage';
    try{
      if(input.value.length>100000)throw Error('Use at most 100,000 characters.');
      source=JSON.parse(input.value);
      if(mode==='schedule'){result=ShardShift.schedule(source);scheduleView();}
      else{result=plan(source);triageView();}
      byId('view').hidden=false;
    }catch(e){
      output=null;byId('view').hidden=true;txt('badge','Check input');
      txt('error',e.message);byId('error').hidden=false;
    }
  }
  function open(){
    if(mode)drafts[mode]=input.value;
    mode=location.hash==='#triage'?'triage':'schedule';
    for(const key of Object.keys(labels)){
      const el=byId(key+'-link');if(key===mode)el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');
    }
    labels[mode].forEach((v,i)=>txt(['category','headline','context','spec','run','command','limits'][i],v));
    input.value=drafts[mode]??pretty(mode==='schedule'?ShardShift.sample:sample);
    byId('notes').open=false;byId('json').open=false;
    render();
  }
  byId('clear').onclick=()=>{observed='?'.repeat(result.selected.length);observations();};
  byId('run').onclick=render;
  byId('reset').onclick=()=>{input.value=pretty(mode==='schedule'?ShardShift.sample:sample);render();};
  input.addEventListener('input',()=>{
    byId('view').hidden=true;txt('badge','Edited');
    txt('error','Run the updated input to see a new result.');byId('error').hidden=false;output=null;
  });
  input.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();render();}});
  byId('export').onclick=()=>{
    if(!output)return;
    const a=document.createElement('a');
    a.href=URL.createObjectURL(new Blob([pretty(output)+'\n'],{type:'application/json'}));
    a.download=mode==='schedule'?'shardshift.json':'probeplan.json';a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),5000);
  };
  window.addEventListener('hashchange',open);open();
})();
