/**
 * ShardShift / DeltaWeave. MIT. Node.js 18+, no external dependencies.
 *
 * Split a batch of independent CI checks between runners. A fixture like
 * a browser install or a fresh database costs time ONCE on each runner
 * using it. Some tests can only run on certain machines. ShardShift emits
 * a verified matrix with an explicit cold-start step and a lower bound.
 *
 *   node shardshift.js                      # run the built-in example
 *   node shardshift.js suite.json --matrix  # JSON ready for a CI dispatcher
 *   node shardshift.js suite.json --audit=current.json --hold-setup --json
 *   node shardshift.js --resume restart.json --hold-setup --json
 *   node shardshift.js --journal journal.json --hold-setup --json
 *   node shardshift.js suite.json --audit=- --matrix < current.json
 *   node shardshift.js - --json < suite.json
 *   node shardshift.js --stress stress.json --json
 *   node shardshift.js --journal journal.json --json
 *   node shardshift.js --resume checkpoint.json --matrix
 *   node shardshift.js suite.json --budget=0    # fast deterministic seed
 *   node shardshift.js --self-test
 *
 * Durations are positive integer milliseconds. Runners are equally fast
 * and start together. Checks are deterministic, independent and run one
 * at a time per machine. No test is deleted, no command is executed.
 */
'use strict';
const ShardShift=(() => {
  const sample={
    runners:['linux-1','linux-2','mac'],
    fixtures:[{id:'browser',ms:800},{id:'database',ms:1200},{id:'compiler',ms:180}],
    jobs:[
      {id:'accounts',ms:600,fixture:'database',on:['linux-1','linux-2']},
      {id:'receipts',ms:510,fixture:'database',on:['linux-1','linux-2']},
      {id:'checkout',ms:830,fixture:'browser'},
      {id:'search',ms:530,fixture:'browser'},
      {id:'labels',ms:250,fixture:'browser'},
      {id:'build',ms:990,fixture:'compiler',on:['mac']},
      {id:'import',ms:580,fixture:'compiler'},
      {id:'clock',ms:215},
      {id:'parser',ms:480,fixture:'compiler'}
    ]
  };
  function insist(ok,msg) { if(!ok)throw new TypeError(msg); }
  function fields(obj,keys,context){
    insist(obj&&typeof obj==='object'&&!Array.isArray(obj),context+' must be an object');
    for(const key of Object.keys(obj)) insist(keys.includes(key),context+' has an unknown field: '+key);
  }
  function identifier(v){
    insist(typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(v),'Use a nonempty identifier of up to 64 ASCII letters, digits, dots, dashes or underscores');
    return v;
  }
  function distinct(list,kind,low,high){
    insist(Array.isArray(list)&&list.length>=low&&list.length<=high,kind+' count must be '+low+' to '+high);
    insist(new Set(list).size===list.length,kind+' contains duplicates');
    return Array.from(list,identifier);
  }
  function duration(n) {
    insist(Number.isSafeInteger(n)&&n>0&&n<=1e9,'Expected a positive duration in milliseconds up to 1000000000');
    return n;
  }
  function compile(input) {
    fields(input,['runners','fixtures','jobs'],'input');
    const runners=distinct(input.runners,'runner',1,8);
    const fixtures=new Map();
    const definitions=input.fixtures===undefined?[]:input.fixtures;
    insist(Array.isArray(definitions)&&definitions.length<=64,'Expected at most 64 fixture definitions');
    for(const f of definitions) {
      fields(f,['id','ms'],'fixture');
      insist(!fixtures.has(f.id),'Duplicate fixture');
      fixtures.set(identifier(f.id),duration(f.ms));
    }
    insist(Array.isArray(input.jobs)&&input.jobs.length>0&&input.jobs.length<=128,'Supply 1 to 128 jobs');
    const jobs=new Map();
    for(const job of input.jobs) {
      fields(job,['id','ms','on','fixture'],'job');
      const id=identifier(job.id);
      insist(!jobs.has(id),'Duplicate job '+id);
      const on=job.on===undefined?runners:distinct(job.on,'eligible runners',1,runners.length);
      const eligible=on.map(r=>runners.indexOf(r)).sort((a,b)=>a-b);
      insist(eligible.every(i=>i>=0),'Unknown runner for '+id);
      const fixture=job.fixture===undefined?null:identifier(job.fixture);
      insist(!fixture||fixtures.has(fixture),'Undefined fixture for '+id);
      jobs.set(id,{id,ms:duration(job.ms),fixture,setup:fixtures.get(fixture)||0,eligible,
        mask:eligible.reduce((m,i)=>m|(1<<i),0),index:jobs.size});
    }
    return {runners,jobs,fixtures};
  }

  // Rebuild the schedule from the original input, never from optimizer
  // loads. A duplicated job would otherwise make a fast plan look valid.
  function replayWith(source,assignments,initialWarm) {
    const {jobs,runners}=compile(source);
    insist(Array.isArray(assignments)&&assignments.length===runners.length,'Wrong number of shards');
    const seen=new Set();
    let workMs=0,setupMs=0;
    const shards=Array.from(assignments,(ids,i)=>{
      insist(Array.isArray(ids),'A shard must be a list of job identifiers');
      const prepared=new Set(initialWarm?.[i]),steps=[];
      let elapsed=0;
      function add(kind,id,ms){
        steps.push({kind,id,startsMs:elapsed,endsMs:elapsed+ms});
        elapsed+=ms;
      }
      for(const id of ids) {
        const t=jobs.get(id);
        insist(t&&!seen.has(id),'Missing definition or duplicate assignment for '+id);
        insist(t.eligible.includes(i),'Job '+id+' is ineligible for '+runners[i]);
        seen.add(id);
        if(t.fixture&&!prepared.has(t.fixture)){
          prepared.add(t.fixture);
          add('setup',t.fixture,t.setup);
          setupMs+=t.setup;
        }
        add('job',id,t.ms);
        workMs+=t.ms;
      }
      return {runner:runners[i],jobs:[...ids],steps,finishMs:elapsed};
    });
    insist(seen.size===jobs.size,'At least one job is missing from the result');
    return {shards,finishMs:Math.max(...shards.map(x=>x.finishMs)),workMs,setupMs};
  }

  // Every set of r runners must handle the work restricted to that set,
  // including at least one cold start for each required fixture. Compute
  // all subsets (at most 255), including the all-runner capacity bound.
  function replay(source,assignments){return replayWith(source,assignments);}

  function capacity(data,warmMask) {
    const {jobs,runners}=data;
    let best={ms:0};
    for(let mask=1;mask<(1<<runners.length);mask++){
      const on=runners.filter((_,i)=>mask&(1<<i));
      const cold=new Set(),mandatory=[];
      let load=0;
      for(const j of jobs.values())if((j.mask&mask)===j.mask){
        mandatory.push(j.id);
        load+=j.ms;
        if(!cold.has(j.fixture)&&!((warmMask.get(j.fixture)||0)&mask)){load+=j.setup;cold.add(j.fixture);}
      }
      const ms=Math.ceil(load/on.length);
      if(ms>best.ms)best={ms,kind:'capacity',runners:on,mandatory,load};
    }
    for(const j of jobs.values()){
      const ms=j.ms+(((warmMask.get(j.fixture)||0)&j.mask)?0:j.setup);
      if(ms>best.ms)best={ms,kind:'single job',id:j.id};
    }
    return best;
  }

  // A dispatch matrix omits idle runners and may list active runners in
  // any order. Translate names back into slots, then replay the raw IDs.
  // No times, eligibility claims or suggested commands are trusted.
  function readMatrix(source,matrix) {
    const {runners,jobs}=compile(source);
    fields(matrix,['include'],'matrix');
    insist(Array.isArray(matrix.include)&&matrix.include.length>=1&&
      matrix.include.length<=runners.length,'Expected one matrix row per active runner');
    const used=new Set();
    const assignments=runners.map(()=>[]);
    let count=0;
    for(const row of matrix.include){
      fields(row,['runner','jobs'],'matrix row');
      const i=runners.indexOf(identifier(row.runner));
      insist(i>=0&&!used.has(i),'Unknown or repeated matrix runner');
      used.add(i);
      insist(Array.isArray(row.jobs)&&row.jobs.length>0,'Omit empty matrix rows');
      count+=row.jobs.length;
      insist(count<=jobs.size,'Too many matrix jobs');
      assignments[i]=Array.from(row.jobs,identifier);
    }
    return assignments;
  }

  // A fixture bundle is a candidate assignment only. Grouping by the
  // exact eligibility mask makes every job in the bundle runnable on
  // every candidate machine. Search may split any bundle again.
  function bundles(jobs) {
    const groups=new Map();
    for(const j of jobs) {
      const key=j.fixture?j.fixture+':'+j.mask:j.index;
      if(!groups.has(key)) groups.set(key,{...j,ms:0,members:[]});
      const group=groups.get(key);
      group.ms+=j.ms;
      group.members.push(j);
    }
    return [...groups.values()];
  }

  // setup[k][S] counts how many cold starts the fixture of order[k]
  // needs for suffix k..end if S is the set of still-cold runners. Jobs
  // with a warm eligible runner impose no condition on that set.
  function bounds(order, data, warmMask) {
    const n=data.runners.length, full=(1<<n)-1;
    const setup=Array(order.length);
    const first=new Map(), classes=[],suffix=new Map();
    const codes=new Map([...data.fixtures.keys()].map((id,i)=>[id,i]));
    // Two runners may exchange their future schedules if their
    // eligibility, current load and all relevant fixture states match.
    // Precompute runner equivalence classes for each future suffix.
    let next=Array(n).fill(0);
    for(let k=order.length-1;k>=0;k--){
      const job=order[k], labels=new Map();
      classes[k]=next=next.map((v,i)=>{
        const key=2*v+((job.mask>>i)&1);
        if(!labels.has(key))labels.set(key,labels.size);
        return labels.get(key);
      });
      if(!job.fixture)continue;
      const id=job.fixture, prev=first.get(id);
      const counts=prev ? prev.slice() : new Uint8Array(full+1);
      // If every eligible runner is cold, one of them must be
      // activated. The alternatives are independent of job duration.
      for(let s=job.mask;s<=full;s++)if((job.mask&s)===job.mask){
        let min=n;
        for(const i of job.eligible)min=Math.min(min,counts[s^(1<<i)]);
        counts[s]=1+min;
      }
      first.set(id,counts);
      setup[k]=counts;
      const later=suffix.get(id);
      job.fixtureWork=(later?.ms||0)+job.ms;
      job.support=(later?.mask||0)|job.mask;
      suffix.set(id,{ms:job.fixtureWork,mask:job.support});
      job.fid=codes.get(id);
    }
    // Restrict attention to S: jobs runnable outside it are free to
    // escape. Others must fit, including all unavoidable cold starts.
    let bound={ms:0}, minSetupMs=0;
    for(let s=1;s<=full;s++){
      let workMs=0,setupMs=0;
      for(const j of order)if((s&j.mask)===j.mask)workMs+=j.ms;
      for(const [id,counts] of first)setupMs+=data.fixtures.get(id)*counts[s&~(warmMask.get(id)||0)];
      const runners=data.runners.filter((_,i)=>s&(1<<i));
      const ms=Math.ceil((workMs+setupMs)/runners.length);
      if(ms>bound.ms)bound={ms,runners,workMs,setupMs};
      if(s===full)minSetupMs=setupMs;
    }
    return {setup,full,classes,bound,minSetupMs,codes};
  }

  function dispatch(source,budget,existing,holdSetup=false,initialWarm) {
    insist(Number.isInteger(budget)&&budget>=0&&budget<=150000,'Expected a node budget from 0 to 150000');
    const data=compile(source);
    const jobs=Array.from(data.jobs.values()),n=data.runners.length;
    const row=()=>Array.from({length:n},()=>[]);
    // A baseline must obey capabilities too. Rotate through each job's
    // eligible list, without assigning a mac-only job to a Linux runner.
    const roundRobin=row();
    for(const j of jobs)roundRobin[j.eligible[j.index%j.eligible.length]].push(j.id);
    const initial=existing||roundRobin;
    const warmMask=new Map();
    for(let i=0;i<n;i++)for(const id of initialWarm?.[i]||[])
      warmMask.set(id,(warmMask.get(id)||0)|(1<<i));
    const baseline=replayWith(source,initial,initialWarm);
    const lowerBound=capacity(data,warmMask);
    let best=baseline.finishMs,solution=initial;
    let bestWork=baseline.workMs+baseline.setupMs;
    const workLimit=holdSetup?bestWork:Infinity;
    const loads=Array(n).fill(0);
    const warm=Array.from({length:n},(_,i)=>new Set(initialWarm?.[i]));
    const route=row();
    const priority=(a,b)=>a.eligible.length-b.eligible.length||
      (b.ms+b.setup)-(a.ms+a.setup)||b.ms-a.ms||a.index-b.index;
    const order=jobs.slice().sort(priority);
    function quote(i,j){return j.ms+(warm[i].has(j.fixture)?0:j.setup);}
    function choices(j,preferWarm=false){
      return j.eligible.slice().sort((a,b)=>{
        const u=quote(a,j),v=quote(b,j);
        return (preferWarm?u-v:0)||(loads[a]+u)-(loads[b]+v)||u-v||a-b;
      });
    }
    function put(i,j){
      const extra=quote(i,j);
      warm[i].add(j.fixture);loads[i]+=extra;route[i].push(j.id);
      return extra;
    }
    // All candidates perform the same jobs. Less total runner work at
    // equal completion therefore means less setup. Each objective
    // has a separate flag recording whether it was proved optimal.
    function record(t,work,rows){
      if(work<=workLimit&&(t<best||(t===best&&work<bestWork))){
        best=t;bestWork=work;solution=rows.map(a=>a.slice());
      }
    }
    if(existing){
      const rotation=replayWith(source,roundRobin,initialWarm);
      record(rotation.finishMs,rotation.workMs+rotation.setupMs,roundRobin);
    }
    // Keep the best of rotation, single-job greedies and a bundle pass.
    // A reviewed matrix is itself an incumbent, even at a zero budget.
    function seed(tasks,locality){
      let work=0;
      for(const t of tasks){
        const runner=choices(t,locality)[0];
        if(t.members)for(const j of t.members)work+=put(runner,j);
        else work+=put(runner,t);
      }
      record(Math.max(...loads),work,route);
      for(let i=0;i<n;i++){loads[i]=0;warm[i]=new Set(initialWarm?.[i]);route[i].length=0;}
    }
    seed(order,false);
    seed(order,true);
    seed(bundles(jobs).sort(priority),false);
    const tail=Array(jobs.length+1).fill(0);
    for(let i=jobs.length-1;i>=0;i--)tail[i]=tail[i+1]+order[i].ms;
    const {setup,full,classes,bound,minSetupMs,codes}=bounds(order,data,warmMask);
    const floor=Math.max(lowerBound.ms,bound.ms);
    const minWork=baseline.workMs+minSetupMs;
    const cold=new Uint8Array(data.fixtures.size).fill(full);
    // Two 32-bit words represent up to 64 prepared fixtures exactly.
    const ready=Array.from({length:n},()=>[0,0]);
    for(let i=0;i<n;i++)for(const name of warm[i]){
      const f=codes.get(name);
      cold[f]&=~(1<<i);
      ready[i][f>>5]|=1<<(f&31);
    }
    // The current fixture may be used again much later. Under a tight
    // setup budget, there may be no room for another paid copy. Give
    // the remaining jobs all free time on supported warm runners, and
    // at most the allowed number of copies on cold runners. Ignore
    // conflicts with other fixtures. Even this must fit the remaining work.
    function fixtureFits(job,limit,maxCopies){
      let warmMs=0,coldMs=0,maxMs=0;
      const mask=cold[job.fid];
      for(let i=0;i<n;i++)if(job.support&(1<<i)){
        const free=limit-loads[i];
        if(mask&(1<<i)){
          const room=Math.max(0,free-job.setup);
          coldMs+=room;
          if(room>maxMs)maxMs=room;
        }else warmMs+=free;
      }
      return warmMs+Math.min(coldMs,maxMs*maxCopies)>=job.fixtureWork;
    }
    let visited=0,cut=false;
    // Stage 1 only pursues strictly earlier finishes. After proving
    // completion optimal, spend leftover nodes on the setup tie-break.
    function visit(k,spent,peak,pending,tie) {
      const limit=best-(tie?0:1);
      if(cut||peak>limit||(!tie&&best===floor))return;
      const required=spent+tail[k]+pending;
      const budgetMs=Math.min(limit*n,workLimit,tie?bestWork-1:Infinity);
      if(required>budgetMs)return;
      if(k===order.length){record(peak,spent,route);return;}
      const next=order[k];
      if(next.fixture&&next.fixtureWork>next.ms){
        const copies=setup[k][cold[next.fid]]+Math.floor((budgetMs-required)/next.setup);
        if(!fixtureFits(next,limit,Math.min(n,copies)))return;
      }
      if(visited>=budget){cut=true;return;}
      visited++;
      const job=order[k],classOf=classes[k];
      const options=choices(job);
      target:for(let p=0;p<options.length;p++){
        if(cut||(tie?bestWork===minWork:best===floor))break;
        const i=options[p];
        if(loads[i]+quote(i,job)>best-(tie?0:1))continue;
        // Swapping two equivalent runners in the remaining assignment
        // gives the same costs. Keep the first representative.
        for(let q=0;q<p;q++){
          const t=options[q];
          if(classOf[t]===classOf[i]&&loads[t]===loads[i]&&
            ready[t][0]===ready[i][0]&&ready[t][1]===ready[i][1])continue target;
        }
        const alreadyWarm=warm[i].has(job.fixture),cost=put(i,job);
        const activate=job.fixture&&!alreadyWarm;
        const f=job.fid;
        let residual=pending;
        if(activate){
          const s=cold[f];
          cold[f]=s^(1<<i);
          // The chosen job is now satisfiable by a warm runner.
          // Thus its constraint may be left in the suffix table.
          residual-=(setup[k][s]-setup[k][cold[f]])*job.setup;
          ready[i][f>>5]^=1<<(f&31);
        }
        visit(k+1,spent+cost,Math.max(peak,loads[i]),residual,tie);
        loads[i]-=cost;route[i].pop();
        if(!alreadyWarm)warm[i].delete(job.fixture);
        if(activate){
          cold[f]|=1<<i;
          ready[i][f>>5]^=1<<(f&31);
        }
      }
    }
    visit(0,0,0,minSetupMs,false);
    const primaryVisited=visited, optimal=!cut||best===floor;
    if(optimal&&bestWork>minWork){
      cut=false;
      visit(0,0,0,minSetupMs,true);
    }
    const setupOptimal=optimal&&(!cut||bestWork===minWork);
    const result=replayWith(source,solution,initialWarm);
    insist(result.finishMs===best&&best>=floor&&bestWork>=minWork&&bestWork<=workLimit&&
      bestWork===result.workMs+result.setupMs,'Internal certificate mismatch');
    const answer={...result,baselineMs:baseline.finishMs,savedMs:baseline.finishMs-best,
      lowerBound,activationBound:bound,minSetupMs,optimal,setupOptimal,visited,primaryVisited,
      // Omit empty runners so dispatch never creates a no-op job.
      matrix:{include:result.shards.filter(s=>s.jobs.length).map(s=>({runner:s.runner,jobs:s.jobs}))}};
    if(existing){
      if(holdSetup)answer.setupLimitMs=baseline.setupMs;
      answer.current=baseline;
      answer.setupDeltaMs=result.setupMs-baseline.setupMs;
      answer.action=answer.savedMs>0||answer.setupDeltaMs<0?'replace':'keep';
      answer.gapUpperBoundMs=answer.optimal?0:best-lowerBound.ms;
    }
    return answer;
  }

  function schedule(source,budget=35000) {
    return dispatch(source,budget);
  }
  function audit(source,matrix,budget=35000) {
    return dispatch(source,budget,readMatrix(source,matrix));
  }

  function auditWithinSetup(source,matrix,budget=35000) {
    return dispatch(source,budget,readMatrix(source,matrix),true);
  }

  // An interruption is a barrier. Every old executor must be stopped.
  // Only a confirmed prefix can be retired. A surviving worker can reuse
  // an explicitly retained fixture if some completed job required it.
  function resume(envelope,budget=35000){return recover(envelope,budget,false);}
  function resumeWithinSetup(envelope,budget=35000){return recover(envelope,budget,true);}

  // Price only future fixture starts, by runner, on both schedules.
  // The same retained copy can be used repeatedly, but never transferred.
  function setupLedger(plan,suite,retained){
    const price=new Map((suite.fixtures||[]).map(f=>[f.id,f.ms]));
    const kept=new Map(retained.map(row=>[row.runner,new Set(row.warm)]));
    function charges(shards){
      const rows=[];
      for(const shard of shards){
        const seen=new Set(kept.get(shard.runner));
        for(const step of shard.steps){
          if(step.kind!=='setup')continue;
          const ms=price.get(step.id);
          insist(!seen.has(step.id)&&step.endsMs-step.startsMs===ms,'Invalid recovery charge');
          seen.add(step.id);
          rows.push({runner:shard.runner,fixture:step.id,ms});
        }
      }
      return rows;
    }
    const baseline=charges(plan.current.shards),planned=charges(plan.shards);
    const total=items=>items.reduce((sum,r)=>sum+r.ms,0);
    insist(total(baseline)===plan.setupLimitMs&&total(planned)===plan.setupMs&&
           total(planned)<=total(baseline),'Recovery setup limit exceeded');
    return {baseline,planned,remainingMs:plan.setupLimitMs-plan.setupMs};
  }

  function recover(envelope,budget=35000,holdSetup=false){
    fields(envelope,['suite','matrix','checkpoints'],'resume input');
    const {suite,matrix,checkpoints}=envelope;
    const {runners,jobs}=compile(suite);
    const assigned=readMatrix(suite,matrix);
    replay(suite,assigned);
    insist(Number.isInteger(budget)&&budget>=0&&budget<=150000,'Invalid node budget');
    insist(Array.isArray(checkpoints)&&checkpoints.length===runners.length,
           'Report a checkpoint for every runner, including idle ones');
    const byName=new Map(),done=new Set(),lost=[],retained=[];
    for(const row of checkpoints){
      fields(row,['runner','online','done','warm'],'checkpoint');
      const name=identifier(row.runner), i=runners.indexOf(name);
      insist(i>=0&&!byName.has(name),'Unknown or repeated checkpoint runner');
      insist(typeof row.online==='boolean','Explicit online state required');
      const prefix=distinct(row.done,'confirmed prefix',0,assigned[i].length);
      const used=new Set();
      for(const [k,id] of prefix.entries()){
        insist(id===assigned[i][k],'Completion must be a prefix on '+name);
        done.add(id);
        if(jobs.get(id).fixture)used.add(jobs.get(id).fixture);
      }
      const warm=distinct(row.warm===undefined?[]:row.warm,'retained fixtures',0,64);
      insist(warm.every(id=>row.online&&used.has(id)),
             'Only completed work on a surviving runner can keep a fixture');
      byName.set(name,{online:row.online,warm});
    }
    const online=runners.filter(id=>byName.get(id).online);
    for(const id of runners){
      if(!byName.get(id).online)lost.push(id);
      else if(byName.get(id).warm.length)retained.push({runner:id,warm:byName.get(id).warm.slice()});
    }
    const pending=[];
    for(const job of suite.jobs){
      if(done.has(job.id))continue;
      const on=online.filter(r=>job.on===undefined||job.on.includes(r));
      insist(on.length,'No surviving runner for '+job.id);
      pending.push({...job,on});
    }
    const summary={confirmed:[...jobs.keys()].filter(id=>done.has(id)),lost,retained};
    if(!pending.length)return {recovery:summary,action:'complete',finishMs:0,workMs:0,setupMs:0,
        ...(holdSetup?{setupLimitMs:0,setupLedger:{baseline:[],planned:[],remainingMs:0}}:{}),
        matrix:{include:[]},shards:[],optimal:true,setupOptimal:true};
    const rest={...suite,runners:online,jobs:pending};
    const warm=online.map(id=>new Set(byName.get(id).warm));
    // Recovery baseline: preserve the live queues and rotate orphan jobs
    // among the survivors that are actually allowed to run each one.
    const base=online.map(r=>assigned[runners.indexOf(r)].filter(id=>!done.has(id)));
    let orphan=0;
    for(const r of lost)for(const id of assigned[runners.indexOf(r)]){
      if(done.has(id))continue;
      const candidates=online.filter(x=>jobs.get(id).eligible.includes(runners.indexOf(x)));
      base[online.indexOf(candidates[orphan++%candidates.length])].push(id);
    }
    const plan=dispatch(rest,budget,base,holdSetup,warm);
    if(holdSetup)plan.setupLedger=setupLedger(plan,rest,retained);
    // Verify full coverage against the original manifest, not just rest.
    const seen=new Set(done);
    for(const row of plan.matrix.include)for(const id of row.jobs){
      insist(!seen.has(id)&&jobs.has(id)&&jobs.get(id).eligible.includes(runners.indexOf(row.runner)),
             'Recovery coverage or eligibility failed');
      seen.add(id);
    }
    insist(seen.size===jobs.size,'Missing job after recovery');
    return {...plan,recovery:{...summary,orphan},action:'resume'};
  }

  // Rebuild trusted checkpoints from terminal CI receipts. Every wave
  // describes the matrix actually sent, even when a human rerouted jobs.
  // No receipt is enough by itself to authorize dispatch.
  function journal(log,budget=35000){return reconcile(log,budget,false);}
  function journalWithinSetup(log,budget=35000){return reconcile(log,budget,true);}
  function reconcile(log,budget=35000,holdSetup=false){
    fields(log,['run','revision','suite','waves','receipts','retrySafe'],'journal');
    const {suite,waves,receipts}=log;
    identifier(log.run); identifier(log.revision);
    insist(log.retrySafe===true,'Confirm that every unproven check is safe to retry');
    insist(Array.isArray(waves)&&waves.length>=1&&waves.length<=32,'Expected 1 to 32 waves');
    insist(Array.isArray(receipts)&&receipts.length<=8192,'Expected up to 8192 terminal receipts');
    const {runners,jobs}=compile(suite);
    const events=waves.map(()=>new Map());
    let duplicates=0;
    for(const record of receipts){
      fields(record,['run','revision','wave','runner','job','status'],'receipt');
      const {run,revision,wave,runner,job,status}=record;
      insist(run===log.run&&revision===log.revision,'Receipt from another run or revision');
      insist(Number.isInteger(wave)&&wave>0&&wave<=waves.length,'Unexpected receipt wave');
      insist(runners.includes(identifier(runner))&&jobs.has(identifier(job)),'Unknown receipt runner or job');
      insist(status!=='failed','Test failed: '+job+'. Investigate before retrying.');
      insist(status==='passed'||status==='cancelled','Expected a terminal passed or cancelled receipt');
      const bucket=events[wave-1], previous=bucket.get(job);
      if(previous){
        insist(previous.status===status&&previous.runner===runner,'Conflicting receipts for '+job);
        duplicates++;
      }else bucket.set(job,record);
    }
    const done=new Set(), passed=runners.map(()=>[]), audit=[], pending=[], extra=[];
    let live=new Set(runners), warm=runners.map(()=>new Set()), latest;
    for(const [k,row] of waves.entries()){
      fields(row,['matrix','online','retained','stopped'],'wave');
      insist(row.stopped===true,'Stop every old worker before scheduling another wave');
      insist(done.size<jobs.size,'Wave after completion');
      latest=readMatrix(suite,row.matrix);
      const active=new Set(), collected=events[k], nextWarm=runners.map(()=>new Set());
      for(const [i,ids] of latest.entries()){
        const runner=runners[i];
        if(ids.length)insist(live.has(runner),'Dispatch to unavailable runner '+runner);
        let gap=false;
        for(const job of ids){
          const spec=jobs.get(job), receipt=collected.get(job);
          insist(spec&&spec.eligible.includes(i),'Invalid dispatch for '+job);
          insist(!done.has(job)&&!active.has(job),'Repeated dispatch of '+job);
          active.add(job);
          if(receipt){
            insist(receipt.runner===runner,'Receipt on wrong runner for '+job);
            collected.delete(job);
          }
          const status=receipt?.status||'missing';
          if(status==='passed'){
            if(gap)extra.push(job);
            passed[i].push(job);
            if(spec.fixture)warm[i].add(spec.fixture);
          }else{
            gap=true;
            if(k===waves.length-1)pending.push({job,runner,status});
          }
          audit.push({wave:k+1,runner,job,status});
        }
      }
      insist(!collected.size,'Receipt for an undispatched job');
      insist(active.size===jobs.size-done.size,'Wave must dispatch every outstanding job exactly once');
      for(const ids of passed)for(const id of ids)done.add(id);
      live=new Set(distinct(row.online,'online runner',0,runners.length));
      insist([...live].every(id=>runners.includes(id)),'Unknown online runner');
      const kept=row.retained===undefined?[]:row.retained;
      insist(Array.isArray(kept)&&kept.length<=runners.length,'Invalid fixture retention list');
      for(const item of kept){
        fields(item,['runner','warm'],'retention');
        const i=runners.indexOf(identifier(item.runner));
        insist(live.has(item.runner)&&!nextWarm[i].size,'Missing, offline or repeated retention runner');
        for(const fixture of distinct(item.warm,'retained fixtures',1,64)){
          insist(warm[i].has(fixture),'Fixture continuity lost on '+item.runner);
          nextWarm[i].add(fixture);
        }
      }
      warm=nextWarm;
    }
    // The original prefix validator remains strict. Independent checks
    // allow a synthetic partition: verified passes first, live queues last.
    // This derived matrix is never handed to the dispatcher.
    const include=[], checkpoints=[];
    for(const [i,runner] of runners.entries()){
      const queue=passed[i].concat(latest[i].filter(job=>!done.has(job)));
      if(queue.length)include.push({runner,jobs:queue});
      checkpoints.push({runner,online:live.has(runner),done:passed[i],warm:[...warm[i]]});
    }
    const plan=recover({suite,matrix:{include},checkpoints},budget,holdSetup);
    const workOf=ids=>ids.reduce((sum,id)=>sum+jobs.get(id).ms,0);
    return {...plan,journal:{run:log.run,revision:log.revision,waves:waves.length,
      duplicates,pending,extra,extraWorkMs:workOf(extra),confirmedWorkMs:workOf([...done]),
      audit}};
  }

  // Budgeted uncertainty. At most K job times can increase during a
  // build. For a given runner the largest K extra durations give an
  // attainable upper bound, even when K applies to the whole build.
  function stress(envelope,budget=35000){
    fields(envelope,['suite','matrix','maxSlow','slackMs','overruns','observations'],'stress input');
    const {suite,matrix,maxSlow,slackMs=0,overruns}=envelope;
    insist(Number.isInteger(budget)&&budget>=0&&budget<=150000,'Expected a node budget from 0 to 150000');
    const data=compile(suite),n=data.runners.length;
    insist(Array.isArray(overruns)&&overruns.length<=data.jobs.size,'Supply an array of overruns');
    insist(Number.isInteger(maxSlow)&&maxSlow>=0&&maxSlow<=overruns.length,'maxSlow must be between 0 and the number of overruns');
    insist(Number.isSafeInteger(slackMs)&&slackMs>=0&&slackMs<=1e9,'Invalid slackMs');
    const plus=new Map();
    for(const entry of overruns){
      fields(entry,['id','extraMs'],'overrun');
      const id=identifier(entry.id);
      insist(data.jobs.has(id)&&!plus.has(id),'Unknown or duplicate overrun '+id);
      insist(Number.isInteger(entry.extraMs)&&data.jobs.get(id).ms+entry.extraMs<=1e9,'Full duration exceeds the supported limit');
      plus.set(id,duration(entry.extraMs));
    }
    const delta=id=>plus.get(id)||0;
    const largest=(a,b)=>b-a;
    const sum=list=>list.reduce((x,y)=>x+y,0);
    // Independently rebuild and validate each complete schedule. The
    // witness for the critical runner can be sent straight to replay().
    function measure(rows){
      const run=replay(suite,rows);
      const profiles=run.shards.map(s=>{
        const slow=s.jobs.filter(id=>plus.has(id)).sort((a,b)=>delta(b)-delta(a)).slice(0,maxSlow);
        const extraMs=sum(slow.map(delta));
        return {runner:s.runner,slow,extraMs,worstMs:s.finishMs+extraMs};
      });
      const witness=profiles.reduce((a,b)=>a.worstMs>=b.worstMs?a:b);
      return {...run,profiles,worstMs:witness.worstMs,witness};
    }
    const original=readMatrix(suite,matrix);
    let solution=original;
    const current=measure(solution);
    const cap=current.finishMs+slackMs;
    let best=[current.worstMs,current.finishMs,current.setupMs];
    // Restrict attention to each subset of runners. Even if setup were
    // shared perfectly, the forced jobs and their K largest delays have
    // to fit on those runners. A single unsplittable job also sets a floor.
    let lowerBound={ms:0};
    const ordered=[...data.jobs.values()].sort((a,b)=>
      a.eligible.length-b.eligible.length||
      (b.ms+b.setup+(maxSlow?delta(b.id):0))-(a.ms+a.setup+(maxSlow?delta(a.id):0))||
      a.index-b.index);
    for(const j of ordered){
      const ms=j.ms+j.setup+(maxSlow?delta(j.id):0);
      if(ms>lowerBound.ms)lowerBound={ms,kind:'job',job:j.id};
    }
    for(let mask=1;mask<(1<<n);mask++){
      const runners=data.runners.filter((_,i)=>mask&(1<<i));
      const fixtures=new Set(),forced=[];
      let load=0;
      for(const j of ordered)if((j.mask&mask)===j.mask){
        load+=j.ms;
        if(!fixtures.has(j.fixture)){fixtures.add(j.fixture);load+=j.setup;}
        forced.push(delta(j.id));
      }
      load+=sum(forced.sort(largest).slice(0,maxSlow));
      const ms=Math.ceil(load/runners.length);
      if(ms>lowerBound.ms)lowerBound={ms,kind:'capacity',load,runners};
    }
    const rows=data.runners.map(()=>[]);
    const warm=rows.map(()=>new Set());
    const loads=rows.map(()=>0),extras=rows.map(()=>[]);
    const classes=data.runners.map((_,i)=>ordered.map(x=>(x.mask>>i)&1).join(''));
    function better(a,b){
      for(let i=0;i<3;i++)if(a[i]!==b[i])return a[i]<b[i];
      return false;
    }
    let visited=0,cut=false;
    function visit(t,peak,normal,setup){
      if(visited===budget){cut=true;return;}
      visited++;
      // All three quantities are monotone down a branch. Equality
      // preserves the caller's dispatch order on an exact tie.
      if(!better([peak,normal,setup],best))return;
      if(t===ordered.length){
        best=[peak,normal,setup];solution=rows.map(row=>row.slice());return;
      }
      const j=ordered[t],moves=[],empty=new Set();
      for(const i of j.eligible){
        // Exchangeable empty runners have identical future capabilities.
        if(!rows[i].length){
          if(empty.has(classes[i]))continue;
          empty.add(classes[i]);
        }
        const cold=j.fixture&&!warm[i].has(j.fixture);
        const start=cold?j.setup:0;
        const ms=loads[i]+j.ms+start;
        if(ms>cap)continue;
        const top=maxSlow&&plus.has(j.id)?
          [...extras[i],delta(j.id)].sort(largest).slice(0,maxSlow):extras[i];
        const worst=ms+sum(top);
        if(worst<=best[0])moves.push({i,ms,top,worst,cold,start});
      }
      moves.sort((a,b)=>a.worst-b.worst||a.ms-b.ms||a.start-b.start||a.i-b.i);
      for(const {i,ms,top,worst,cold,start} of moves){
        const prev=extras[i],old=loads[i];
        extras[i]=top;loads[i]=ms;rows[i].push(j.id);
        if(cold)warm[i].add(j.fixture);
        visit(t+1,Math.max(peak,worst),Math.max(normal,ms),setup+start);
        if(cold)warm[i].delete(j.fixture);
        extras[i]=prev;loads[i]=old;rows[i].pop();
        if(cut)break;
      }
    }
    visit(0,0,0,0);
    const plan=measure(solution);
    const slow=new Set(plan.witness.slow);
    const replayed=replay({...suite,jobs:suite.jobs.map(j=>
      slow.has(j.id)?{...j,ms:j.ms+delta(j.id)}:j)},solution);
    insist(plan.finishMs<=cap&&plan.worstMs>=lowerBound.ms&&
      replayed.finishMs===plan.worstMs&&plan.worstMs===best[0]&&
      plan.finishMs===best[1]&&plan.setupMs===best[2],'Stress replay mismatch');
    const optimal=!cut||plan.worstMs===lowerBound.ms;
    // Traces are diagnostic only. No measured result can influence
    // the choice of matrix, duration caps or the optimality claim.
    const records=envelope.observations===undefined?[]:envelope.observations;
    insist(Array.isArray(records)&&records.length<=64,'Use at most 64 observations');
    const seen=new Set();
    const checks=Array.from(records,record=>{
      fields(record,['run','jobs'],'observation');
      const run=identifier(record.run);
      insist(!seen.has(run),'Duplicate observation');seen.add(run);
      insist(Array.isArray(record.jobs)&&record.jobs.length===data.jobs.size,
        'Each observation must include every job once');
      const values=new Map(),above=[];
      let slower=0;
      for(const row of record.jobs){
        fields(row,['id','ms'],'measurement');
        const id=identifier(row.id),actual=duration(row.ms);
        insist(!values.has(id)&&data.jobs.has(id),'Unknown or repeated measurement');
        values.set(id,actual);
        const over=actual-data.jobs.get(id).ms;
        if(over>0)slower++;
        if(over>delta(id))above.push(id);
      }
      const covered=slower<=maxSlow&&!above.length;
      const observed={...suite,jobs:suite.jobs.map(j=>({...j,ms:values.get(j.id)}))};
      const beforeMs=replay(observed,original).finishMs;
      const afterMs=replay(observed,solution).finishMs;
      insist(!covered||(beforeMs<=current.worstMs&&afterMs<=plan.worstMs),'Observed bound mismatch');
      return {run,covered,slower,above,beforeMs,afterMs,savedMs:beforeMs-afterMs};
    });
    return {...plan,current,nominalLimitMs:cap,maxSlow,visited,optimal,lowerBound,
      coverage:{covered:checks.filter(t=>t.covered).length,total:checks.length,checks},
      tieBreakProven:!cut,gapUpperBoundMs:optimal?0:plan.worstMs-lowerBound.ms,
      savedWorstMs:current.worstMs-plan.worstMs,
      action:better(best,[current.worstMs,current.finishMs,current.setupMs])?'replace':'keep',
      matrix:{include:plan.shards.filter(s=>s.jobs.length).map(s=>({runner:s.runner,jobs:s.jobs}))}};
  }


  // Keep the caller's original order. An idle worker may start a queued
  // job early only if the transfer itself fits in provable waiting time.
  // The controller sees completions, never the future service times.
  function workQueue(request){
    fields(request,['suite','matrix','handoffMs','minServiceMs'],'queue');
    const {suite,matrix,handoffMs=0,minServiceMs=1}=request;
    duration(minServiceMs);
    insist(Number.isInteger(handoffMs)&&handoffMs>=0&&handoffMs<=1e9,'Invalid handoffMs');
    const {jobs,runners}=compile(suite),rows=readMatrix(suite,matrix);
    replay(suite,rows);
    for(const job of jobs.values())insist(job.ms>=minServiceMs,"Predicted duration below service floor");
    const active=new Map(),done=new Map(),warm=runners.map(()=>new Set());
    const pending=rows.map(row=>new Set(row));
    let now=0,closed=false;

    function assign(i,owner,id,bound){
      const job=jobs.get(id),cold=job.fixture&&!warm[i].has(job.fixture);
      const setupMs=cold?job.setup:0,fee=i===owner?0:handoffMs;
      const offer={id,runner:runners[i],from:runners[owner],atMs:now,
        prepare:cold?job.fixture:null,setupMs,handoffMs:fee,startMs:now+fee+setupMs,
        earliestStaticMs:bound};
      if(cold)warm[i].add(job.fixture);
      pending[owner].delete(id);
      active.set(i,offer);
      return {...offer};
    }
    function offers(){
      const floor=new Map(done);
      // Service already observed for a running check is a lower bound
      // on its total service, even when the prediction was too small.
      for(const x of active.values())floor.set(x.id,Math.max(minServiceMs,now-x.startMs));
      const choices=[];
      for(let owner=0;owner<rows.length;owner++){
        let early=0,expected=0;
        const prepared=new Set();
        for(const id of rows[owner]){
          const job=jobs.get(id);
          if(job.fixture&&!prepared.has(job.fixture)){
            early+=job.setup;expected+=job.setup;prepared.add(job.fixture);
          }
          if(pending[owner].has(id)&&now+handoffMs<=early)
            choices.push({owner,id,early,expected,job});
          early+=floor.get(id)??minServiceMs;
          expected+=done.get(id)??Math.max(floor.get(id)||1,job.ms);
        }
      }
      return choices.sort((a,b)=>b.expected+b.job.ms-a.expected-a.job.ms||
        a.job.eligible.length-b.job.eligible.length||b.job.ms-a.job.ms||a.job.index-b.job.index);
    }
    function dispatchIdle(){
      const issued=[];
      for(let i=0;i<runners.length;i++){
        if(!active.has(i)&&pending[i].size)
          issued.push(assign(i,i,pending[i].values().next().value,null));
      }
      if(active.size<runners.length){
        for(const c of offers()){
          // Leave cold starts with the original worker. Borrowing never
          // creates a new fixture installation on the receiver.
          const i=c.job.eligible.find(k=>!active.has(k)&&(!c.job.fixture||warm[k].has(c.job.fixture)));
          if(i!==undefined)issued.push(assign(i,c.owner,c.id,c.early));
        }
      }
      closed=done.size===jobs.size;
      return {atMs:now,issued,done:done.size,complete:closed};
    }
    function complete(atMs,finished){
      insist(!closed&&Number.isSafeInteger(atMs)&&atMs>=now,'Invalid completion time or closed queue');
      insist(Array.isArray(finished)&&finished.length&&finished.length<=active.size,'Expected completed jobs');
      const seen=new Set(),batch=[];
      for(const item of finished){
        fields(item,['runner','id'],'completion');
        const i=runners.indexOf(identifier(item.runner)),x=active.get(i);
        insist(x&&x.id===identifier(item.id)&&!seen.has(i),'Unexpected or repeated completion');
        insist(duration(atMs-x.startMs)>=minServiceMs,"Completion below service floor");
        batch.push([i,x]);seen.add(i);
      }
      // Validate the entire event before changing the ordered queues.
      now=atMs;
      for(const [i,x] of batch){active.delete(i);done.set(x.id,now-x.startMs);}
      return dispatchIdle();
    }
    return {first:dispatchIdle(),complete};
  }

  // A separate event simulator owns the service times. Only the runner
  // and job IDs that finish at the current tick cross the boundary.
  function simulateQueue(input){
    fields(input,['suite','matrix','handoffMs','minServiceMs','actual'],'queue replay');
    const {suite,matrix,handoffMs=0,minServiceMs=1,actual}=input;
    const control=workQueue({suite,matrix,handoffMs,minServiceMs});
    const {jobs,runners}=compile(suite);
    const times=new Map();
    insist(Array.isArray(actual)&&actual.length===jobs.size,'One observed duration per job required');
    for(const row of actual){
      fields(row,['id','ms'],'duration');
      const id=identifier(row.id);
      insist(jobs.has(id)&&!times.has(id),'Unexpected or duplicate duration');
      insist(duration(row.ms)>=minServiceMs,"Observation below service floor");
      times.set(id,row.ms);
    }
    const measured={...suite,jobs:suite.jobs.map(j=>({...j,ms:times.get(j.id)}))};
    const fixed=replay(measured,readMatrix(suite,matrix));
    const staticStart=new Map(fixed.shards.flatMap(s=>s.steps.filter(x=>x.kind==='job').map(x=>[x.id,x.startsMs])));
    let event=control.first;
    const inflight=new Map(),timeline=[];
    while(!event.complete){
      for(const item of event.issued){
        const slot={...item,endMs:item.startMs+times.get(item.id),staticStartMs:staticStart.get(item.id)};
        insist(slot.startMs<=slot.staticStartMs,'Job started later than its fixed assignment');
        inflight.set(slot.runner,slot);
        timeline.push(slot);
      }
      insist(inflight.size,'Missing active job');
      const end=Math.min(...Array.from(inflight.values(),j=>j.endMs));
      const batch=[];
      for(const [runner,v] of inflight)if(v.endMs===end){
        batch.push({runner,id:v.id});inflight.delete(runner);
      }
      event=control.complete(end,batch);
    }
    const plans=runners.map(id=>timeline.filter(x=>x.runner===id).map(x=>x.id));
    const verified=replay(measured,plans);
    insist(verified.setupMs<=fixed.setupMs&&event.atMs<=fixed.finishMs,'Queue accounting error');
    const moved=timeline.filter(x=>x.runner!==x.from).length;
    return {runners,fixedMs:fixed.finishMs,finishMs:event.atMs,savedMs:fixed.finishMs-event.atMs,
      workMs:verified.workMs,setupMs:verified.setupMs,originalSetupMs:fixed.setupMs,
      moved,handoffMs,minServiceMs,totalHandoffMs:handoffMs*moved,timeline};
  }

  function format(x){
    if(x.profiles){
      return ['Worst-case finish: '+x.current.worstMs+' -> '+x.worstMs+' ms ('+
        (x.optimal?'minimum proven':'feasible')+', at most '+x.maxSlow+' slow jobs)',
        'Normal finish: '+x.current.finishMs+' -> '+x.finishMs+' ms, limit '+x.nominalLimitMs+' ms',
        'Setup: '+x.current.setupMs+' -> '+x.setupMs+' ms, '+x.action+' matrix',
        ...(x.coverage.total?['Observed runs within assumptions: '+x.coverage.covered+'/'+x.coverage.total,
          ...x.coverage.checks.map(row=>row.run+' '+(row.covered?'covered':'outside')+
          ' ('+row.slower+' slower, above caps: '+(row.above.join(', ')||'none')+
          '): '+row.beforeMs+' -> '+row.afterMs+' ms')]:[]),
        'Critical runner: '+x.witness.runner+'; overruns: '+(x.witness.slow.join(', ')||'none'),
        ...x.shards.map((s,i)=>s.runner+': '+(s.jobs.join(', ')||'idle')+' ('+x.profiles[i].worstMs+' ms worst)')].join('\n');
    }
    if(x.journal){
      const {journal:log,...plan}=x;
      const report=['Run '+log.run+' / '+log.revision+' | '+log.waves+' waves | '+log.duplicates+' duplicate receipts',
        log.extra.length+' additional passes beyond a prefix ('+log.extraWorkMs+' ms of job work)'];
      for(const row of log.pending)report.push('  Retry '+row.job+' / '+row.status+' on '+row.runner);
      return report.join('\n')+'\n'+format(plan);
    }
    if(x.action==='complete')return 'ShardShift / all checks confirmed. Skip dispatch.';
    const rows=['ShardShift / '+(x.optimal?'minimum verified':'feasible, search budget reached'),
      'Completion: '+x.baselineMs+' -> '+x.finishMs+' ms ('+x.savedMs+
        ' ms saved vs '+(x.recovery?'surviving queues + orphan rotation':x.current?'supplied matrix':'eligible rotation')+')',
      'Work: '+x.workMs+' ms | cold starts: '+x.setupMs+' ms | lower bound: '+x.lowerBound.ms+' ms'];
    rows.push('Minimum forced setup: '+x.minSetupMs+' ms | best completion bound: '+
      Math.max(x.lowerBound.ms,x.activationBound.ms)+' ms | setup at minimum finish: '+
      (x.setupOptimal?'minimum verified':'not certified'));
    if(x.setupLimitMs!==undefined)rows.push('Total setup limit: '+x.setupLimitMs+' ms (both proofs respect this limit)');
    if(x.current)rows.push('Decision: '+x.action+' | cold starts: '+x.current.setupMs+' -> '+x.setupMs+
      ' ms | remaining completion gap at most '+x.gapUpperBoundMs+' ms');
    if(x.setupLedger){
      for(const name of ['baseline','planned']){
        const charges=x.setupLedger[name].map(c=>c.runner+'/'+c.fixture+' '+c.ms+' ms');
        rows.push('Future setup ('+name+'): '+(charges.join(', ')||'none'));
      }
    }
    if(x.recovery)rows.push('Resume only: '+x.recovery.confirmed.length+' confirmed | '+
      x.recovery.orphan+' displaced | offline: '+(x.recovery.lost.join(', ')||'none'));
    for(const s of x.shards){
      rows.push('',s.runner+' / '+s.finishMs+' ms');
      for(const t of s.steps)rows.push('  '+t.startsMs+'..'+t.endsMs+'  '+t.kind+'  '+t.id);
    }
    return rows.join('\n');
  }
  function selfTest(){
    const tiny={runners:['a','b'],fixtures:[{id:'db',ms:5}],jobs:[
      {id:'x',ms:1,fixture:'db',on:['a']},{id:'y',ms:1,fixture:'db'},{id:'z',ms:7}]};
    const x=schedule(tiny);
    insist(x.finishMs===7&&x.setupMs===5&&x.optimal,'Fixture sharing failed');
    let caught=false;
    try{replay(tiny,[[],['x','y','z']]);}catch(_){caught=true;}
    insist(caught,'Eligibility failure missed');
    const quick=schedule(sample,0);
    insist(quick.finishMs<=quick.baselineMs,'Budget fallback failed');
    const reviewed=audit(tiny,{include:[
      {runner:'b',jobs:['y','z']},{runner:'a',jobs:['x']}
    ]},0);
    insist(reviewed.action==='replace'&&reviewed.savedMs===6,'Matrix audit failed');
    return 'ShardShift checks passed';
  }
  // Only explicitly supplied CLI paths are opened. Matrix strings are
  // identifiers, never paths or commands. Each invocation reads stdin once.
  function readJSON(path){
    return JSON.parse(require('node:fs').readFileSync(path==='-'?0:path,'utf8').replace(/^\uFEFF/,''));
  }
  function readReceipts(path){
    const data=require('node:fs').readFileSync(path==='-'?0:path,'utf8').replace(/^\uFEFF/,'');
    const events=[];
    for(const [i,line] of data.split(/\r?\n/).entries()){
      if(!line.trim())continue;
      insist(events.length<8192,'Expected up to 8192 terminal receipts');
      try{events.push(JSON.parse(line));}
      catch{throw new TypeError('Broken receipt JSON on line '+(i+1));}
    }
    return events;
  }
  function main(args) {
    if(args[0]==='--queue'&&!args.includes('--help')){
      insist(args.length===2&&(!args[1].startsWith('--')),'Use --queue FILE or --queue -');
      console.log(JSON.stringify(simulateQueue(readJSON(args[1])),null,2));
      return;
    }
    if(args.includes('--help')){
      console.log('node shardshift.js [suite.json|-] [--json|--matrix] [--budget=N]\n'+
        'node shardshift.js suite.json --audit=current.json [--json|--matrix] [--budget=N]\n'+
        'node shardshift.js --queue queue.json (event replay, JSON only)\n'+
        'node shardshift.js --stress stress.json [--json|--matrix] [--budget=N]\n'+
        'node shardshift.js --journal journal.json [--receipts=events.ndjson] [--hold-setup] [--json|--matrix] [--budget=N]\n'+
        'node shardshift.js --resume checkpoint.json [--hold-setup] [--json|--matrix] [--budget=N]\n'+
        'Use - for one input. Audit verifies {include:[{runner,jobs}]} and keeps a better existing plan.\n'+
        'Use --hold-setup to cap cold starts at the current matrix (--audit) or repaired queue (--resume, --journal).\n'+
        'Use --json to compare timelines or --matrix for a dispatchable result.\n'+
        'Use --self-test for offline checks. Omit the file for a complete example. Invalid input exits 2.');
      return;
    }
    if(args.length===1&&args[0]==='--self-test'){console.log(selfTest());return;}
    let path,mode='text',budget,matrixPath,receiptPath,holdSetup=false,resuming=false,ledger=false,guard=false;
    for(const arg of args){
      if(arg==='--json'||arg==='--matrix'){
        insist(mode==='text','Select one output format');mode=arg.slice(2);
      }else if(/^--budget=[0-9]+$/.test(arg)){
        insist(budget===undefined,'Duplicate budget');budget=Number(arg.slice(9));
      }else if(arg.startsWith('--receipts=')){
        insist(receiptPath===undefined,'Duplicate receipt path');
        receiptPath=arg.slice(11);
        insist(receiptPath,'Supply a receipt file or -');
      }else if(arg==='--stress'){
        insist(!guard,'Duplicate --stress');guard=true;
      }else if(arg==='--journal'){
        insist(!ledger,'Duplicate --journal');ledger=true;
      }else if(arg==='--resume'){
        insist(!resuming,'Duplicate --resume');resuming=true;
      }else if(arg==='--hold-setup'){
        insist(!holdSetup,'Duplicate setup limit');holdSetup=true;
      }else if(arg.startsWith('--audit=')){
        insist(matrixPath===undefined,'Duplicate audit path');
        matrixPath=arg.slice(8);
        insist(matrixPath.length>0,'Specify the current matrix after --audit=');
      }else{
        insist(!arg.startsWith('--')&&path===undefined,'See --help for usage');path=arg;
      }
    }
    insist(!guard||(path!==undefined&&!holdSetup&&!resuming&&!ledger&&matrixPath===undefined&&receiptPath===undefined),
      'Use --stress with a single file or stdin only');
    insist(!holdSetup||matrixPath!==undefined||resuming||ledger,'A setup limit requires --audit, --resume or --journal');
    if(matrixPath!==undefined){
      insist(path!==undefined,'Audit requires an explicit suite file or -');
      insist(path!=='-'||matrixPath!=='-','Only one input can come from stdin');
    }
    insist(!resuming||(path!==undefined&&matrixPath===undefined),'Resume requires one checkpoint file without --audit');
    insist(!ledger||(path!==undefined&&!resuming&&matrixPath===undefined),'Journal requires one file without --resume or --audit');
    if(receiptPath!==undefined){
      insist(ledger,'A separate receipt stream requires --journal');
      insist(path!=='-'||receiptPath!=='-','Only one input can come from stdin');
    }
    const input=path===undefined?sample:readJSON(path);
    if(receiptPath!==undefined){
      insist(input&&typeof input==='object'&&!Object.hasOwn(input,'receipts'),
        'Use a separate receipt stream or embedded receipts');
      input.receipts=readReceipts(receiptPath);
    }
    const review=holdSetup?auditWithinSetup:audit;
    const x=guard?stress(input,budget):ledger?reconcile(input,budget,holdSetup):resuming?recover(input,budget,holdSetup):matrixPath===undefined?schedule(input,budget):review(input,readJSON(matrixPath),budget);
    console.log(mode==='text'?format(x):JSON.stringify(mode==='matrix'?x.matrix:x,null,2));
  }
  return {sample,schedule,workQueue,simulateQueue,stress,resume,resumeWithinSetup,journal,journalWithinSetup,replay,audit,auditWithinSetup,format,selfTest,main};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=ShardShift;
if((typeof module==='undefined'&&typeof document==='undefined')||
   (typeof require!=='undefined'&&typeof module!=='undefined'&&require.main===module)){
  try{ShardShift.main(typeof process==='undefined'?[]:process.argv.slice(2));}
  catch(e){console.error('ShardShift: '+e.message);if(typeof process!=='undefined')process.exitCode=2;}
}
