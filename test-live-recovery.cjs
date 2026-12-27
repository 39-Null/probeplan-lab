// Exercise real child processes on a local machine. The missing receipt,
// cancellation, worker identities and dispatch estimates are simulated.
// This adapter runs only the built-in checks below. It accepts no commands.
'use strict';
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {readFileSync}=require('node:fs');
const {createHash}=require('node:crypto');
const {journal}=require('./shardshift.js');
const files=['shardshift.js','probeplan.js','lab.js','test-shards.cjs','test-site.cjs'];
const rev=()=>files.reduce((h,f)=>h.update(f+'\0').update(readFileSync(__dirname+'/'+f)) ,
        createHash('sha256')).digest('hex');
const revision=rev();
const runners=['first','second'];
const suite={runners,jobs:files.map((id,i)=>({id,ms:20+i}))};
const log={run:'local-1',revision,retrySafe:true,suite,waves:[],receipts:[]};
const counts=new Map(files.map(f=>[f,0]));
function dispatch(matrix,online,drop,cancel) {
  const wave=log.waves.length+1;
  for(const {runner,jobs} of matrix.include){
    for(const job of jobs){
      assert(files.includes(job));
      assert.equal(revision,rev());
      const row={run:log.run,revision,wave,runner,job};
      if(cancel===job){log.receipts.push({...row,status:'cancelled'});continue;}
      const p=spawnSync(process.execPath,['--check',job],{cwd:__dirname,encoding:'utf8',timeout:12000});
      assert.ifError(p.error);
      assert.equal(p.status,0,p.stderr);
      counts.set(job,counts.get(job)+1);
      if(job!==drop) log.receipts.unshift({...row,status:'passed'});
    }
  }
  assert.equal(rev(),revision);
  log.waves.push({matrix,online,stopped:true});
}
dispatch({include:[{runner:'first',jobs:files.slice(0,3)},{runner:'second',jobs:files.slice(3)}]},
         ['first'],files[0],files[4]);
log.receipts.push({...log.receipts[0]});
const next=journal(log);
assert.deepEqual(next.journal.extra,files.slice(1,3));
assert.deepEqual(next.matrix.include.flatMap(t=>t.jobs).sort(),[files[0],files[4]].sort());
dispatch(next.matrix,['first'],null,files[4]);
const last=journal(log);
assert.deepEqual(last.matrix.include,[{runner:'first',jobs:[files[4]]}]);
dispatch(last.matrix,[],null,null);
assert.deepEqual([...counts.values()],[2,1,1,1,1]);
const end=journal(log);
assert.equal(end.action,'complete');
assert.deepEqual(end.matrix,{include:[]});
assert.equal(end.recovery.confirmed.length,5);
console.log(JSON.stringify({waves:3,confirmed:5,invocations:6,retriesAfterMissingReceipt:1,duplicates:end.journal.duplicates}));
