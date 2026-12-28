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
  let mode,source,result,observed,output,tree;
  const drafts={};
  const labels={
    schedule:['ShardShift / Automation','Split a test run across machines.',
      'Keep all checks. Share setup costs on each runner and respect machine restrictions. Compare rotation or your current matrix. Set a limit to avoid extra setup time.',
      'Each job needs an ID and duration. Add a fixture or restrict the runners with “on”.',
      'Schedule jobs','node shardshift.js suite.json --matrix',
      'Use 1–8 equal-speed runners and 1–128 independent jobs, with integer costs in milliseconds. An optional fixture is prepared once per runner. Browser search stops at 35,000 nodes. The matrix lists assigned jobs. Your dispatcher is responsible for running them.'],
    triage:['ProbePlan / Developer tools','Choose the next diagnostic test.',
      'Use known failures to find a short, informative set of checks. Record passes and failures to narrow down the cause.',
      'Use fails for complete histories or results for incomplete runs. Enter costs in ms.',
      'Plan probes','node probeplan.js history.json --observe',
      'Use 1–40 cases and 1–120 deterministic probes. Historical cases are equally likely. The adaptive policy is exact over the selected checks for up to 12 distinct signatures, and uses a heuristic above that. A new incident can mimic an old one. Run full regression before release.']
  };
  const input=byId('input');
  function table(title,columns,rows,append=false){
    const place=byId('table');if(!append)place.replaceChildren();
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
  const hold=byId('hold-setup');
  const policySuite={"runners":["linux-a","linux-b"],"fixtures":[{"id":"db","ms":100}],"jobs":[{"id":"users","ms":100,"fixture":"db"},{"id":"orders","ms":100,"fixture":"db"},{"id":"report","ms":100,"fixture":"db"},{"id":"exports","ms":100,"fixture":"db"},{"id":"lint","ms":120}]};
  const policyMatrix={"include":[{"runner":"linux-a","jobs":["users","orders","report","exports","lint"]}]};
  const restartDemo={"suite":{"runners":["alpha","beta","lost"],"fixtures":[{"id":"db","ms":200}],"jobs":[{"id":"seed","ms":10,"fixture":"db"},{"id":"left","ms":400,"fixture":"db"},{"id":"lint","ms":200},{"id":"right","ms":400,"fixture":"db"}]},"matrix":{"include":[{"runner":"alpha","jobs":["seed","left","lint"]},{"runner":"lost","jobs":["right"]}]},"checkpoints":[{"runner":"alpha","online":true,"done":["seed"],"warm":["db"]},{"runner":"beta","online":true,"done":[]},{"runner":"lost","online":false,"done":[]}]};
  const recoveryDemo={"suite":{"runners":["linux-a","linux-b","linux-c"],"fixtures":[{"id":"db","ms":600}],"jobs":[{"id":"schema","ms":120,"fixture":"db"},{"id":"orders","ms":350,"fixture":"db"},{"id":"api","ms":280,"fixture":"db"},{"id":"format","ms":60},{"id":"lint","ms":460},{"id":"unit","ms":170}]},"matrix":{"include":[{"runner":"linux-a","jobs":["schema","lint"]},{"runner":"linux-b","jobs":["format","unit"]},{"runner":"linux-c","jobs":["orders","api"]}]},"checkpoints":[{"runner":"linux-a","online":true,"done":["schema"],"warm":["db"]},{"runner":"linux-b","online":true,"done":["format"]},{"runner":"linux-c","online":false,"done":[]}]};
  const journalDemo={"run":"build-24","revision":"release-17","retrySafe":true,"suite":{"runners":["linux-a","linux-b","linux-c"],"fixtures":[{"id":"db","ms":600}],"jobs":[{"id":"schema","ms":120,"fixture":"db"},{"id":"orders","ms":350,"fixture":"db"},{"id":"api","ms":280,"fixture":"db"},{"id":"format","ms":60},{"id":"lint","ms":460},{"id":"unit","ms":170},{"id":"contract","ms":130,"fixture":"db"}]},"waves":[{"matrix":{"include":[{"runner":"linux-a","jobs":["schema","lint"]},{"runner":"linux-b","jobs":["format","unit"]},{"runner":"linux-c","jobs":["orders","api","contract"]}]},"online":["linux-a","linux-b"],"stopped":true,"retained":[{"runner":"linux-a","warm":["db"]}]},{"matrix":{"include":[{"runner":"linux-a","jobs":["orders","contract"]},{"runner":"linux-b","jobs":["lint","format"]}]},"online":["linux-a"],"stopped":true,"retained":[{"runner":"linux-a","warm":["db"]}]}],"receipts":[{"run":"build-24","revision":"release-17","wave":2,"runner":"linux-b","job":"format","status":"passed"},{"run":"build-24","revision":"release-17","wave":1,"runner":"linux-a","job":"schema","status":"passed"},{"run":"build-24","revision":"release-17","wave":2,"runner":"linux-b","job":"lint","status":"cancelled"},{"run":"build-24","revision":"release-17","wave":1,"runner":"linux-c","job":"api","status":"passed"},{"run":"build-24","revision":"release-17","wave":1,"runner":"linux-b","job":"unit","status":"passed"},{"run":"build-24","revision":"release-17","wave":1,"runner":"linux-c","job":"api","status":"passed"},{"run":"build-24","revision":"release-17","wave":2,"runner":"linux-a","job":"orders","status":"passed"}]};
  const queueDemo={"suite":{"runners":["east","west"],"fixtures":[{"id":"browser","ms":900}],"jobs":[{"id":"build","ms":1600},{"id":"checkout","ms":1000,"fixture":"browser","on":["east"]},{"id":"lint","ms":1600},{"id":"unit","ms":650},{"id":"docs","ms":1250,"on":["west"]}]},"matrix":{"include":[{"runner":"east","jobs":["build","checkout","lint","unit"]},{"runner":"west","jobs":["docs"]}]},"handoffMs":75,"actual":[{"id":"build","ms":4600},{"id":"checkout","ms":1000},{"id":"lint","ms":1600},{"id":"unit","ms":650},{"id":"docs","ms":1250}]};
  const stressDemo={"suite":{"runners":["linux-a","linux-b"],"fixtures":[{"id":"browser","ms":1000}],"jobs":[{"id":"checkout","ms":4000,"fixture":"browser"},{"id":"search","ms":4000,"fixture":"browser"},{"id":"unit","ms":4500},{"id":"build","ms":4500,"on":["linux-b"]}]},"matrix":{"include":[{"runner":"linux-a","jobs":["checkout","search"]},{"runner":"linux-b","jobs":["build","unit"]}]},"maxSlow":2,"slackMs":500,"overruns":[{"id":"checkout","extraMs":5000},{"id":"search","extraMs":5000},{"id":"unit","extraMs":1000}],"observations":[{"run":"browser-slow","jobs":[{"id":"checkout","ms":9000},{"id":"search","ms":9000},{"id":"unit","ms":4500},{"id":"build","ms":4500}]},{"run":"build-slow","jobs":[{"id":"checkout","ms":4000},{"id":"search","ms":4000},{"id":"unit","ms":4500},{"id":"build","ms":8200}]},{"run":"all-slow","jobs":[{"id":"checkout","ms":5200},{"id":"search","ms":5100},{"id":"unit","ms":4800},{"id":"build","ms":4500}]}]};
  function showCommand(){
    if(mode!=='schedule')return;
    const matrix=byId('matrix').value.trim();
    if(input.value.length<=100000){
      try{
        const data=JSON.parse(input.value);
        if(data&&Object.hasOwn(data,'actual')){
          const file=input.value===pretty(queueDemo)?'queue.json':'replay.json';
          txt('command','node shardshift.js --queue '+file);
          return;
        }
        if(data&&Object.hasOwn(data,'maxSlow')){
          const f=input.value===pretty(stressDemo)?'stress.json':'scenario.json';
          txt('command','node shardshift.js --stress '+f+' --json');
          return;
        }
        if(data&&Object.hasOwn(data,'waves')){
          const f=input.value===pretty(journalDemo)?'journal.json':'receipts.json';
          txt('command','node shardshift.js --journal '+f+(hold.checked?' --hold-setup':'')+' --json');
          return;
        }
        if(data&&Object.hasOwn(data,'checkpoints')){
          const f=input.value===pretty(recoveryDemo)?'recovery.json':input.value===pretty(restartDemo)?'restart.json':'checkpoint.json';
          txt('command','node shardshift.js --resume '+f+(hold.checked?' --hold-setup':'')+' --json');
          return;
        }
      }catch{}
    }
    const demo=input.value===pretty(policySuite)&&matrix===pretty(policyMatrix);
    const file=demo?'policy-suite.json':'suite.json';
    const audit=matrix||hold.checked?' --audit='+(demo?'policy-matrix.json':'current.json'):'';
    txt('command','node shardshift.js '+file+audit+(hold.checked?' --hold-setup':'')+' --matrix');
  }
  function receiptView(x){
    const log=x.journal;
    if(!log)return;
    txt('saving',ms(log.extraWorkMs));
    txt('basis','Passed work beyond queue gaps');
    item(byId('why'),'p','Run '+log.run+' at '+log.revision+' spans '+log.waves+
      ' dispatch waves. Duplicate receipts ignored: '+log.duplicates+'.');
    item(byId('why'),'p','Passes after an earlier gap: '+(log.extra.join(', ')||'none')+
      '. The figure above adds the supplied durations of these jobs. Wall time depends on runner capacity.');
    const open=log.pending.map(p=>p.job+' ('+p.status+')');
    if(open.length)item(byId('why'),'p','Outstanding checks: '+open.join(', ')+'.');
  }
  function queueView(x){
    metric(x.finishMs,x.fixedMs,'Last check completed','fixed schedule',false);
    txt('badge','Event replay');
    txt('decision',x.moved+' of '+x.timeline.length+' checks moved. Transfers took '+
      ms(x.totalHandoffMs)+' in total. Setup took '+ms(x.setupMs)+' across all workers.');
    byId('decision').hidden=false;
    table('Dispatch log',['Job','Runner and transfer cost','Start → finish'],x.timeline.map(t=>[
      t.id,[t.from===t.runner?t.runner:t.from+' → '+t.runner,t.from!==t.runner?ms(t.handoffMs)+' handoff':
        t.prepare?ms(t.setupMs)+' setup for '+t.prepare:'Original runner'],
      [ms(t.startMs)+' → '+ms(t.endMs),'Fixed start '+ms(t.staticStartMs)]]));
    const explain=t=>item(byId('why'),'p',t);
    const first=x.timeline.find(t=>t.runner!==t.from);
    explain(first?'At '+ms(first.atMs)+', '+first.runner+' could take '+first.id+'. Including the transfer, it started at '+
      ms(first.startMs)+'. On its original worker it could start no earlier than '+ms(first.earliestStaticMs)+
      ' given the information available then.':'No waiting check met the transfer conditions while a worker was free.');
    explain('The controller learns durations as checks finish. Each check must take the same time on every eligible worker, at least '+
      ms(x.minServiceMs)+'. Setup and transfer costs are fixed. Wall time on a live system may differ.');
    output=x;
    txt('json-title','Event replay');txt('output',pretty(x));txt('download-label','Transfer decisions and timing');
  }
  function stressView(x){
    metric(x.worstMs,x.current.worstMs,'Worst finish under delays','current worst case',x.optimal);
    txt('decision',(x.action==='keep'?'Keep the current matrix.':'Replacement available.')+
      ' Normal finish changes from '+ms(x.current.finishMs)+' to '+ms(x.finishMs)+
      ' within a limit of '+ms(x.nominalLimitMs)+'.');
    byId('decision').hidden=false;
    table('Runner budgets',['Runner','Jobs in order','Worst finish'],x.shards.map((s,i)=>
      [s.runner,[s.jobs.join(' → ')||'Idle',ms(s.finishMs)+' normally'],ms(x.profiles[i].worstMs)]));
    const explain=t=>item(byId('why'),'p',t);
    explain('Allow up to '+x.maxSlow+' slow checks across the build. The critical runner is '+
      x.witness.runner+'. '+(x.witness.slow.length?'Delaying '+x.witness.slow.join(', ')+
      ' adds '+ms(x.witness.extraMs)+' on that runner.':'It needs no extra time to reach this finish.'));
    explain('Setup changes from '+ms(x.current.setupMs)+' to '+ms(x.setupMs)+
      '. The bound applies only to the delays in this input.');
    explain(x.optimal?'No valid matrix within the normal time limit has a smaller worst finish.':
      'Search budget reached. Further savings cannot exceed '+ms(x.gapUpperBoundMs)+'.');
    if(x.coverage.total){
      explain(x.coverage.covered+' of '+x.coverage.total+' recorded runs fit these delay assumptions. '+
        'Times below replay the same job durations on both plans.');
      table('Recorded runs',['Run','Assumptions','Current → proposed'],x.coverage.checks.map(t=>
        [t.run,[t.covered?'Within limits':'Outside limits',
          t.slower+' slow'+(t.above.length?', above cap: '+t.above.join(', '):'')],ms(t.beforeMs)+' → '+ms(t.afterMs)]),true);
    }
    output=x;
    txt('json-title','CI matrix');txt('output',pretty(x.matrix));txt('download-label','Full stress report and matrix');
  }
  function scheduleView(){
    if(result.timeline)return queueView(result);
    if(result.profiles)return stressView(result);
    const x=result,b=x.lowerBound,forced=x.activationBound;
    const limited=x.setupLimitMs!==undefined;
    if(x.action==='complete'){
      metric(0,0,'Remaining work','confirmed',true);
      txt('badge','All checks confirmed');
      txt('decision','Nothing remains. Skip dispatch.');byId('decision').hidden=false;
      table('Completed checks',['Job','Status'],x.recovery.confirmed.map(id=>[id,'Confirmed']));
      item(byId('why'),'p','Each job has a confirmed result.');
      receiptView(x);
      output=x;txt('json-title','No jobs left');txt('output',pretty(x.matrix));txt('download-label','Completion report');
      return;
    }
    metric(x.finishMs,x.baselineMs,x.recovery?'Time to finish remaining checks':'Last runner finishes',
      x.recovery?'queue repair':x.current?'current plan':'rotation',x.optimal);
    receiptView(x);
    if(limited)txt('badge',x.optimal?'Minimum within limit':'Within setup limit');
    if(x.recovery){
      byId('decision').hidden=false;
      txt('decision',x.recovery.confirmed.length+' checks confirmed. '+x.recovery.orphan+
        ' displaced. Remaining setup changes from '+ms(x.current.setupMs)+' to '+ms(x.setupMs)+'.'+
        (limited?' Setup limit of '+ms(x.setupLimitMs)+' met.':x.setupDeltaMs>0?' Enable the limit to avoid extra setup.':''));
      if(limited){
        for(const key of ['baseline','planned']){
          const entries=x.setupLedger[key].map(c=>c.runner+' / '+c.fixture+' ('+ms(c.ms)+')');
          item(byId('why'),'p','New setups, '+key+': '+(entries.join(', ')||'none')+'.');
        }
        item(byId('why'),'p','Unused setup budget: '+ms(x.setupLedger.remainingMs)+'. Earlier setup is excluded.');
      }
      item(byId('why'),'p','Offline runners: '+(x.recovery.lost.join(', ')||'none')+
        '. Confirmed jobs: '+(x.recovery.confirmed.join(', ')||'none')+'. The comparison keeps each surviving queue and rotates displaced jobs.');
      item(byId('why'),'p','Only use this plan after all old workers have stopped. Confirm the remaining jobs can be retried and the listed warm environments still exist.');
      for(const row of x.recovery.retained)item(byId('why'),'p','Keep on '+row.runner+' — '+row.warm.join(', '));
    }else if(x.current){
      byId('decision').hidden=false;
      txt('decision',(x.action==='keep'?'Keep this assignment.':'Replacement available.')+
        ' Total setup changes from '+ms(x.current.setupMs)+' to '+ms(x.setupMs)+'.'+
        (limited?' Setup limit of '+ms(x.setupLimitMs)+' met.':
        x.setupDeltaMs>0?' Limit total setup to avoid this increase.':''));
    }
    table('Dispatch plan',['Runner','Jobs in order','Finish'],x.shards.map(s=>{
      const setup=s.steps.filter(step=>step.kind==='setup');
      return [s.runner,[s.jobs.join(' → ')||'Idle',setup.length?'Prepare '+setup.map(v=>v.id).join(', '):''],ms(s.finishMs)];
    }));
    if(limited&&x.recovery){
      const other=Object.hasOwn(source,'waves')?ShardShift.journal(source):ShardShift.resume(source);
      table('Recovery options',['Plan','Finish','New setup'],[
        ['Repair queues',ms(x.baselineMs),ms(x.current.setupMs)],
        ['Within budget',ms(x.finishMs),ms(x.setupMs)],
        ['No limit',ms(other.finishMs),ms(other.setupMs)]
      ],true);
    }
    item(byId('why'),'p','Job time totals '+ms(x.workMs)+', plus '+ms(x.setupMs)+' in one-time setups across the runners. No jobs are skipped.');
    item(byId('why'),'p',b.kind==='capacity'?
      'At least '+ms(b.load)+' of work is restricted to '+b.runners.join(', ')+'. Dividing by '+b.runners.length+' gives a lower bound of '+ms(b.ms)+'.':
      'Job '+b.id+' and its setup require at least '+ms(b.ms)+'.');
    if(forced.ms>b.ms)item(byId('why'),'p','Runner restrictions force at least '+
      ms(forced.setupMs)+' of setup on '+forced.runners.join(', ')+
      '. Including that setup raises the lower bound to '+ms(forced.ms)+'.');
    item(byId('why'),'p',x.optimal?
      (limited?'No faster assignment fits this setup limit.':'No faster assignment fits this manifest.'):
      'Search stopped before proving optimality. The remaining gap is at most '+
        ms(x.finishMs-Math.max(b.ms,forced.ms))+'.');
    item(byId('why'),'p',x.setupOptimal?
      'This is also the least setup possible at that finish time.':
      'A plan with the same finish and less setup may still exist.');
    output=x;
    txt('json-title','CI matrix');txt('output',pretty(x.matrix));txt('download-label','Full schedule and matrix');
  }
  function observations(){
    const sparse=result.mode==='partial';
    const x=sparse?matchPartial(result,observed):triage(source,result,observed);
    const all=byId('buttons');
    for(let i=0;i<result.selected.length;i++){
      for(const b of all.children[i].querySelectorAll('button'))b.setAttribute('aria-pressed',String(observed[i]===b.value));
    }
    const t=byId('next');t.replaceChildren();
    if(x.status==='incomplete'){
      item(t,'strong','Next · '+x.next+' ('+ms(x.probeMs)+')');
      item(t,'p',x.remainingIfPass+' cases if it passes, '+x.remainingIfFail+' if it fails.'+
        (sparse?' A missing result allows either answer.':' Expected remaining time '+ms(x.expectedRemainingMs)+'.'));
    }else{
      item(t,'strong',({unknown:'Unseen pattern',ambiguous:sparse?'Insufficient evidence':'Indistinguishable cases',match:'One historical match'})[x.status]);
      item(t,'p',x.action+'.');
    }
    if(x.cases.length)item(t,'p','Compatible with '+x.cases.join(' / ')+'.');
    output={...result,triage:x};txt('output',pretty(output));
  }
  let safePlan=null, fastPlan=null, log=[], diagnosis=null;
  function resetGuard(){
    safePlan=null;fastPlan=null;log=[];diagnosis=null;
    txt('guard-fast','Prefer shorter clean runs');
    txt('guard-compare','');
    byId('guard-skip').hidden=byId('rescue-help').hidden=true;
    byId('guard-fast').hidden=false;
    byId('guard').hidden=true;byId('guard').open=false;
    byId('guard-state').replaceChildren();byId('guard-log').replaceChildren();
  }
  function showGuard(){
    if(!safePlan)return;
    diagnosis=(fastPlan||safePlan).step(log);
    const stats=diagnosis.tieBreak;
    const summary=stats?.caseCount
      ? 'Clean-run preference on. Mean remaining cost '+ms(stats.meanMs)+
        ' over '+stats.caseCount+' '+stats.prior+
        ', equally weighted with no further errors. The worst-case limit stays optimal.'
      : '';
    txt('guard-compare',summary);
    txt('guard-fast',fastPlan?'Use original tie order':'Prefer shorter clean runs');
    const {next,elapsedMs,possible,worstRemainingMs}=diagnosis;
    const s=byId('guard-state'),history=byId('guard-log');
    s.replaceChildren();history.replaceChildren();
    if(!possible.length){
      item(s,'strong','No recorded history fits, even allowing one error. Run the full suite.');
    }else{
      item(s,'strong',next?'Next · '+next.probe+' ('+ms(next.ms)+')':
        diagnosis.status==='ambiguous'?'Several histories still fit':'One matching signature');
      item(s,'p','Planned cost so far '+ms(elapsedMs)+'. At most '+ms(worstRemainingMs)+' more.');
      if(next)item(s,'p','After a pass, allow '+ms(next.afterPassMs)+' more. After a failure, allow '+ms(next.afterFailMs)+'.');
      for(const g of possible)item(s,'p',g.cases.join(' / ')+(g.conflictAt?' · conflicts with reading '+g.conflictAt:' · consistent so far'));
      if(diagnosis.unavailable?.length)item(s,'p','Unavailable · '+diagnosis.unavailable.join(', '));
      if(diagnosis.status==='ambiguous'){
        item(s,'p','No remaining check guarantees a split. Do not choose a single cause.');
        for(const pair of diagnosis.unresolved.slice(0,6)){
          item(s,'p',pair.cases.join(' / ')+(pair.restore?' · restore '+pair.restore:' · collect more history'));
        }
        if(diagnosis.unresolved.length>6)item(s,'p','Save session for the full list of pairs.');
      }else if(!next)item(s,'p','Verify on a clean build before releasing.');
    }
    for(const r of log)item(history,'li',r.probe+' · '+(r.outcome==='P'?'pass':r.outcome==='F'?'fail':'unavailable'));
    for(const name of ['pass','fail','skip'])byId('guard-'+name).disabled=!next;
    byId('guard-undo').disabled=!log.length;
  }
  byId('guard-fast').onclick=()=>{
    if(!safePlan)return;
    if(result.mode==='partial')return;
    fastPlan=fastPlan?null:oneErrorPlanner(source,{preferClean:true});
    showGuard();
  };
  byId('guard-copy').onclick=()=>{
    if(!safePlan)return;
    log=result.selected.flatMap((probe,i)=>observed[i]==='?'?[]:[{probe,outcome:observed[i]}]);
    showGuard();
  };
  byId('guard-reset').onclick=()=>{log=[];showGuard();};
  byId('guard-undo').onclick=()=>{log.pop();showGuard();};
  for(const [button,outcome] of [['pass','P'],['fail','F'],['skip','S']]){
    byId('guard-'+button).onclick=()=>{
      if(!safePlan||!diagnosis.next||(outcome==='S' && result.mode!=='partial'))return;
      log.push({probe:diagnosis.next.probe,outcome});showGuard();
    };
  }
  byId('guard-save').onclick=()=>{
    if(safePlan)download({history:source,readings:log,result:diagnosis},'guard-session.json');
  };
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
    if(x.mode==='partial'){
      txt('command','node probeplan.js partial.json --partial');
      txt('limits','Missing records and skips remain unknown. This mode assumes truthful readings. A full run can reveal more evidence.');
      if(x.capture){
        const a=x.capture;
        txt('command','node probeplan.js --collect clean=first.json clean=retry.json broken=fault.json > history.json');
        txt('limits','Collect Node 24 reports with --test-reporter=./probeplan.js and --test-reporter-destination=first.json. Repeat for each run. Paste history.json above or use node probeplan.js history.json --partial.');
        txt('decision',a.runs+' runs · '+a.readings+' readings · '+a.skipped+' skipped or pending · '+a.conflicts.length+' conflicts treated as unknown. Planned costs use the upper median of recorded durations.');
        byId('decision').hidden=false;

        if(a.omitted.length)item(byId('why'),'p','No completed readings for '+a.omitted.join(', '));
      }
      table('Recorded outcomes',['Case','Selected checks'],x.signatures.map(g=>[g.name,g.signature||'None']));
      if(x.capture?.conflicts.length)table('Conflicting readings',['Case','Check','Pass','Fail'],
        x.capture.conflicts.map(c=>[c.case,c.probe,String(c.pass),String(c.fail)]),true);
      item(byId('why'),'p',x.evidence.missing+' missing outcomes. ? means no result. The plan preserves all '+x.distinctPairs+' confirmed pair distinctions.');
      item(byId('why'),'p',x.unresolved.length+' pairs have no confirmed split in the full history. The JSON lists every such pair.');
      for(const pair of x.unresolved.slice(0,8))item(byId('why'),'p',pair.join(' / '));
      txt('json-title','Evidence and compatible histories');
      txt('download-label','Plan, witnesses and matches');
      if(x.signatures.length>=2&&x.signatures.length<=10){
        safePlan=rescuePlanner(source);
        byId('guard-fast').hidden=true;
        byId('guard-skip').hidden=byId('rescue-help').hidden=byId('guard').hidden=false;
        showGuard();
      }else item(byId('why'),'p','One unreliable reading can be checked with 2–10 named histories.');
      return;
    }
    if(x.signatures.length<=10){
      safePlan=oneErrorPlanner(source);
      byId('guard').hidden=false;showGuard();
    }
    byId('tree').hidden=false;
    const eligible=x.signatures.length<=10;
    byId('tree-save').hidden=byId('tree-output').hidden=byId('tree-use').hidden=!eligible;
    if(eligible){
      tree=policy(source);
      txt('tree-summary','Average path across all known cases: '+ms(tree.baseline.expectedMs)+
        ' using the selected tests, '+ms(tree.expectedMs)+' with all tests available. Longest path: '+
        ms(tree.worstMs)+' (limit '+ms(tree.baseline.worstMs)+').');
      txt('tree-output',pretty(tree.tree));
    }else txt('tree-summary','The full-tree comparison supports up to 10 distinct histories. Continue with the selected tests above.');
    table('Historical signatures',['Pass / Fail','Possible causes'],x.signatures.map(g=>[g.signature||'None',g.cases.join(' / ')]));
    item(byId('why'),'p','The fixed plan retains all '+x.distinctPairs+' distinguishable case pairs. P means pass and F means fail, in the order shown above.');
    for(const w of x.witnesses)item(byId('why'),'p','Without “'+w.probe+'”, '+w.pair[0]+' and '+w.pair[1]+' would look identical.');
    txt('json-title','Plan and observations');txt('download-label','Plan, evidence and current matches');
  }
  function render(){
    resetGuard();
    tree=null;byId('tree').hidden=true;byId('tree').open=false;txt('tree-output','');
    byId('error').hidden=true;
    byId('observations').hidden=mode!=='triage';
    byId('partial-section').hidden=mode!=='triage';
    if(mode==='triage'){
      txt('command',labels.triage[5]);txt('limits',labels.triage[6]);
    }
    byId('recovery-section').hidden=mode!=='schedule';
    byId('audit-section').hidden=mode!=='schedule';
    byId('decision').hidden=true;
    const matrix=byId('matrix').value.trim();
    showCommand();
    try{
      if(input.value.length>100000)throw Error('Use at most 100,000 characters.');
      source=JSON.parse(input.value);
      if(mode==='schedule'){
        if(matrix.length>100000)throw Error('Use at most 100,000 characters for a matrix.');
        const review=hold.checked?ShardShift.auditWithinSetup:ShardShift.audit;
        if(source&&Object.hasOwn(source,'actual')){
          if(matrix||hold.checked)throw Error('Clear the separate matrix and setup limit. The replay has its own matrix.');
          result=ShardShift.simulateQueue(source);
        }else if(source&&Object.hasOwn(source,'maxSlow')){
          if(matrix||hold.checked)throw Error('Clear the separate matrix and setup limit. The stress file includes its own matrix.');
          result=ShardShift.stress(source);
        }else if(source&&(Object.hasOwn(source,'checkpoints')||Object.hasOwn(source,'waves'))){
          if(matrix)throw Error('Clear the separate matrix before resuming.');
          const journal=Object.hasOwn(source,'waves');
          if(hold.checked)result=journal?ShardShift.journalWithinSetup(source):ShardShift.resumeWithinSetup(source);
          else result=journal?ShardShift.journal(source):ShardShift.resume(source);
        }else{
          if(hold.checked&&!matrix)throw Error('Supply the current matrix or turn off the setup limit.');
          result=matrix?review(source,JSON.parse(matrix)):ShardShift.schedule(source);
        }
        scheduleView();
      }
      else{result=source && (Object.hasOwn(source,'results')||Object.hasOwn(source,'runs'))?recordedPlan(source):plan(source);triageView();}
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
  byId('reset').onclick=()=>{if(mode==='schedule'){byId('matrix').value='';hold.checked=false;}input.value=pretty(mode==='schedule'?ShardShift.sample:sample);render();};
  const matrixInput=byId('matrix');
  function edited(){
    showCommand();
    resetGuard();
    tree=null;byId('view').hidden=true;txt('badge','Edited');
    txt('error','Run the updated input to see a new result.');byId('error').hidden=false;output=null;
  }
  input.addEventListener('input',edited);
  matrixInput.addEventListener('input',edited);
  hold.addEventListener('change',render);
  byId('load-runs').onclick=()=>{input.value=pretty(retryExample);render();};
  byId('load-partial').onclick=()=>{input.value=pretty(partialExample);render();};
  byId('load-queue').onclick=()=>{
    input.value=pretty(queueDemo);matrixInput.value='';hold.checked=false;byId('audit-section').open=false;render();
  };
  byId('load-stress').onclick=()=>{
    input.value=pretty(stressDemo);matrixInput.value='';hold.checked=false;byId('audit-section').open=false;render();
  };
  byId('load-journal').onclick=()=>{
    input.value=pretty(journalDemo);matrixInput.value='';hold.checked=false;byId('audit-section').open=false;render();
  };
  byId('load-restart').onclick=()=>{
    input.value=pretty(restartDemo);matrixInput.value='';hold.checked=true;byId('audit-section').open=true;render();
  };
  byId('load-recovery').onclick=()=>{
    input.value=pretty(recoveryDemo);matrixInput.value='';hold.checked=false;byId('audit-section').open=false;render();
  };
  byId('load-policy').onclick=()=>{
    input.value=pretty(policySuite);
    matrixInput.value=pretty(policyMatrix);
    hold.checked=true;
    render();
  };
  byId('load-audit').onclick=()=>{
    hold.checked=false;
    input.value=pretty({"runners":["linux-a","linux-b","mac"],"fixtures":[{"id":"db","ms":500}],"jobs":[{"id":"accounts","ms":100,"fixture":"db","on":["linux-a","linux-b"]},{"id":"invoices","ms":100,"fixture":"db","on":["linux-b","linux-a"]},{"id":"app","ms":700,"on":["mac"]}]});
    matrixInput.value=pretty({"include":[{"runner":"mac","jobs":["app"]},{"runner":"linux-b","jobs":["invoices"]},{"runner":"linux-a","jobs":["accounts"]}]});
    render();
  };
  matrixInput.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();render();}});
  input.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();render();}});
  byId('export').onclick=()=>download(output,mode==='schedule'?'shardshift.json':'probeplan.json');
  byId('tree-save').onclick=()=>download(tree,'policy.json');
  function download(value,name){
    if(!value)return;
    const a=document.createElement('a');
    a.href=URL.createObjectURL(new Blob([pretty(value)+'\n'],{type:'application/json'}));
    a.download=name;a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),5000);
  };
  window.addEventListener('hashchange',open);open();
})();
