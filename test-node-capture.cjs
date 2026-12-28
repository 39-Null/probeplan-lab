// Run with Node 24. All test files, labels and fixtures are fixed by this test.
// A failing fixture is intentional. Check its exit code AND its reporter output.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {spawnSync}=require('node:child_process');
const {recordedPlan,matchPartial,nodeReport,importRuns,retryExample}=require('./probeplan.js');
const sample=String.raw`'use strict';
const {describe,test}=require('node:test');
const assert=require('node:assert/strict');
const scheduler=require('./shardshift.js');
const pinned=Number(process.env.FIXTURE_CASE);
const jobs=['api','cache','driver','forms','parser','store','web'];
const manifest={runners:['linux','mac'],jobs:jobs.map((id,j)=>
  ({id,ms:j+1,...(pinned===j+1?{on:['linux']}:{})}))};
describe('dispatch',()=>{
  for(let bits=1;bits<8;bits++){
    const group=jobs.filter((_,i)=>{
      const x=(i+1)&bits;
      return ((x^(x>>1)^(x>>2))&1)===1;
    });
    test('batch '+bits,()=>{
      scheduler.audit(manifest,{include:[
        {runner:'mac',jobs:group},
        {runner:'linux',jobs:jobs.filter(id=>!group.includes(id))}
      ]},0);
    });
  }
  test.skip('awaiting hardware');
  test.todo('test later');
  test('availability',()=>assert.equal(process.env.RETRY,'no','diagnostic please omit'));
});
console.log('do not ingest stdout');
`;
async function main(){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'probeplan-'));
  function run(args,code,env={}){
    const result=spawnSync(process.execPath,args,{cwd:tmp,encoding:'utf8',timeout:20000,env:{...process.env,...env}});
    assert.ifError(result.error);
    assert.equal(result.status,code,result.stderr);
    return result.stdout;
  }
  try{
    for(const f of ['probeplan.js','shardshift.js'])fs.copyFileSync(path.join(__dirname,f),path.join(tmp,f));
    fs.writeFileSync(path.join(tmp,'fixture.cjs'),sample);
    const cli=['probeplan.js','--collect'];
    for(let i=0;i<=8;i++){
      const incident=i%8;
      const file='run-'+i+'.json';
      run(['--test','--test-reporter=./probeplan.js','--test-reporter-destination='+file,'fixture.cjs'],
        i===0?0:1,{FIXTURE_CASE:String(incident),RETRY:i===8?'yes':'no'});
      const text=fs.readFileSync(path.join(tmp,file),'utf8');
      assert.doesNotMatch(text,/fixture\.cjs|diagnostic please omit|do not ingest stdout|ineligible/);
      const log=JSON.parse(text);
      assert.equal(log.rows.length,10);
      assert.equal(log.rows.filter(r=>r.outcome==='skip').length,2);
      for(let bit=1;bit<=7;bit++){
        const x=bit&incident;
        const expected=((x^(x>>1)^(x>>2))&1)?'fail':'pass';
        assert.equal(log.rows.find(v=>v.name==='dispatch > batch '+bit).outcome,expected);
      }
      cli.push('case'+incident+'='+file);
    }
    const text=run(cli,0), bundle=JSON.parse(text);
    const plan=recordedPlan(bundle);
    assert.equal(plan.distinctPairs,28);
    assert.equal(plan.capture.conflicts.length,1);
    assert.equal(plan.capture.conflicts[0].case,'case0');
    assert.equal(plan.capture.skipped,18);
    assert.equal(plan.capture.omitted.length,2);
    assert.equal(plan.evidence.missing,1);
    assert.equal(plan.selected.includes('dispatch > availability'),false);
    assert.deepEqual(importRuns({runs:[...bundle.runs].reverse()}),importRuns(bundle));
    fs.writeFileSync(path.join(tmp,'runs.json'),text);
    for(const {name,signature} of plan.signatures){
      const res=JSON.parse(run(['probeplan.js','runs.json','--partial='+signature],0));
      assert.deepEqual(res.triage.cases,[name]);
      assert.equal(res.costMs,plan.costMs);
    }
    // Replay real captures after a single injected live error. This is
    // separate from the original historical disagreement on availability.
    const {rescuePlanner}=require('./probeplan.js');
    const strategy=rescuePlanner(bundle);
    let rescued=0,skippedProbe=0;
    for(let id=0;id<8;id++){
      const rows=bundle.runs.find(r=>r.label==='case'+id).report.rows;
      const answers=new Map(rows.map(r=>[r.name,r.outcome==='pass'?'P':r.outcome==='fail'?'F':'S']));
      for(const omitFirst of [false,true]){
        const replay=flip=>{
          const log=[];
          let decision=strategy.step(log),k=0;
          while(decision.next){
            const probe=decision.next.probe;
            assert.notEqual(probe,'dispatch > availability');
            const halt=omitFirst&&log.length===0;
            const expected=answers.get(probe);
            assert(['P','F'].includes(expected));
            const outcome=halt?'S':k++===flip?(expected==='P'?'F':'P'):expected;
            log.push({probe,outcome});
            decision=strategy.step(log);
            assert(decision.possible.some(g=>g.cases[0]==='case'+id));
            assert(log.length<=16);
          }
          assert.equal(decision.status,'identified');
          assert.deepEqual(decision.possible[0].cases,['case'+id]);
          if(flip>=0)assert.equal(decision.possible[0].conflictAt,flip+1+Number(omitFirst));
          if(omitFirst)skippedProbe++;
          rescued++;
          return k;
        };
        const cleanLength=replay(-1);
        for(let index=0;index<cleanLength;index++)replay(index);
      }
    }
    assert(rescued>=64 && skippedProbe>=32);
    const copy=structuredClone(retryExample);
    for(const label of ['__proto__','constructor','hasOwnProperty']){
      const data=structuredClone(copy);
      data.runs[0].label=data.runs[1].label=label;
      const x=recordedPlan(data);
      assert.equal(x.capture.conflicts[0].case,label);
    }
    for(const change of [
      a=>a.runs.pop()&&a.runs.splice(0,2),
      a=>a.runs[0].report.rows.push(a.runs[0].report.rows[0]),
      a=>a.runs[0].report.rows[0].ms=0,
      a=>a.runs[0].report.rows[0].ms=NaN,
      a=>a.runs[0].report.rows[0].outcome='pending',
      a=>a.runs[0].report.format='other',
      a=>a.probes=[],
      a=>a.runs.forEach(r=>r.label='single'),
      a=>a.runs.forEach(r=>r.report.rows.forEach(row=>row.outcome='skip'))
    ]){
      const data=structuredClone(copy);change(data);
      assert.throws(()=>importRuns(data));
    }
    async function stream(events){let out='';for await(const s of nodeReport(events))out+=s;return JSON.parse(out);}
    const start={type:'test:start',data:{name:'probe',nesting:0}};
    const end={type:'test:pass',data:{...start.data,details:{type:'test',duration_ms:1.1}}};
    const done={type:'test:summary',data:{}};
    const interrupted={type:'test:fail',data:{name:'other',nesting:0,details:{type:'test',error:{failureType:'cancelledByParent'}}}};
    const aborted=await stream([start,end,{type:'test:start',data:interrupted.data},interrupted,done]);
    assert.deepEqual(aborted.rows,[{name:'probe',outcome:'pass',ms:2}]);
    assert.equal(aborted.ignored,1);
    for(const data of [[start,end],[start,end,start,end,done],[start,done],[end,done],[done,start,end]])
      await assert.rejects(stream(data));
    const demo=recordedPlan(copy);
    assert.equal(demo.fullMs,27);assert.equal(demo.costMs,10);
    assert.deepEqual(matchPartial(demo,'PF').cases,['missing']);
    console.log(JSON.stringify({rescued,skippedProbe,reports:9,leafResults:90,realDispatchChecks:63,
      pairsRetained:plan.distinctPairs,replayedCases:8,skips:plan.capture.skipped,
      conflicts:plan.capture.conflicts.length,invalidInputs:14,demo:{before:demo.fullMs,after:demo.costMs}}));
  }finally{
    // Only this test's own one-level fixture directory and files.
    for(const file of fs.readdirSync(tmp))fs.unlinkSync(path.join(tmp,file));
    fs.rmdirSync(tmp);
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
