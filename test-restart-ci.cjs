'use strict';
// node test-restart-ci.cjs
// Child processes really exit. The costs below model a CI queue, not wall time.
const assert = require('node:assert/strict');
const {fork} = require('node:child_process');

const suite = {
  runners: ['alpha', 'beta', 'red', 'blue'],
  fixtures: [{id:'db', ms:200}],
  jobs: [
    {id:'seed', ms:10, fixture:'db', on:['alpha']},
    {id:'prepare', ms:20, on:['alpha', 'red']},
    {id:'left', ms:400, fixture:'db', on:['alpha']},
    {id:'right', ms:400, fixture:'db'},
    {id:'lint', ms:200}
  ]
};
const jobs = new Map(suite.jobs.map(j => [j.id, j]));

function worker() {
  // Fixture contents exist only in this process. The controller cannot
  // transfer a warm flag to a new worker or pre-fill this array.
  let db;
  process.on('message', ({id, abort}) => {
    if (abort) process.exit(abort);
    const job = jobs.get(id);
    const charged = Boolean(job.fixture && !db);
    if (charged) db = Uint32Array.from({length:2048}, (_, i) => i + 1);
    let answer = 0;
    for (let i = 0; i < job.ms; i++) answer += job.fixture ? db[i] : 1;
    process.send({id, charged, answer, warm: Boolean(db)});
  });
}

async function scenario(retain) {
  const api = require('./shardshift.js');
  const workers = new Map(), ready = new Set(), passed = new Set();
  const starts = [], exits = [];
  const log = {run:'restart', revision:'r2', suite, waves:[], receipts:[], retrySafe:true};
  const spawn = runner => {
    const child = fork(__filename, ['--worker'], {execArgv:[]});
    workers.set(runner, child);
    ready.delete(runner);
  };
  // A single in-flight request per worker makes receipt attribution explicit.
  function request(runner, command) {
    const child = workers.get(runner);
    assert(child && child.connected);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error('Worker timeout')), 10000);
      function clear() {
        clearTimeout(timer);
        child.off('error', fail);
        child.off('exit', exit);
        child.off('message', message);
      }
      function fail(error) { clear(); reject(error); }
      function message(value) { clear(); resolve(value); }
      function exit(code, signal) {
        clear();
        workers.delete(runner);
        ready.delete(runner);
        resolve({code, signal});
      }
      child.once('error', fail);
      child.once('message', message);
      child.once('exit', exit);
      if (command) child.send(command);
      else child.disconnect();
    });
  }
  async function issue(wave, runner, id, abort = 0) {
    assert(!passed.has(id), 'A completed task must never run again');
    const job = jobs.get(id);
    assert(!job.on || job.on.includes(runner));
    const result = await request(runner, {id, abort});
    if (abort) {
      // The break is deliberate and occurs before work starts. An arbitrary
      // failing assertion is not a cancellation and must not be retried.
      assert.deepEqual(result, {code:abort, signal:null});
      exits.push(abort);
    } else {
      assert.equal(result.id, id);
      assert.equal(result.answer, job.fixture ? job.ms * (job.ms + 1) / 2 : job.ms);
      assert.equal(result.charged, Boolean(job.fixture && !ready.has(runner)));
      if (result.charged) {
        starts.push({wave, runner, fixture:job.fixture, ms:200});
        ready.add(runner);
      }
      assert.equal(result.warm, ready.has(runner));
      passed.add(id);
    }
    log.receipts.push({run:log.run, revision:log.revision, wave, runner, job:id,
      status:abort ? 'cancelled' : 'passed'});
  }
  function reconcile(matrix) {
    // No task is in flight at this barrier. The retained fixture comes
    // from actual child replies, never from an unexecuted plan.
    const online = [...workers.keys()];
    log.waves.push({matrix, online, stopped:true,
      retained:[...ready].map(runner => ({runner, warm:['db']}))});
    const checkpoints = suite.runners.map(runner => ({
      runner, online:workers.has(runner),
      done:log.receipts.filter(r => r.runner === runner && r.status === 'passed').map(r => r.job),
      warm:ready.has(runner) ? ['db'] : []
    }));
    const include = checkpoints.map(({runner, done}) => {
      const assigned = matrix.include.find(s => s.runner === runner)?.jobs || [];
      return {runner, jobs:[...done, ...assigned.filter(id => !passed.has(id))]};
    }).filter(row => row.jobs.length);
    const prefix = api.resumeWithinSetup({suite, matrix:{include}, checkpoints});
    const {journal, ...plan} = api.journalWithinSetup(log);
    assert.deepEqual(prefix, plan);
    assert.equal(journal.confirmedWorkMs, suite.jobs.filter(j => passed.has(j.id)).reduce((a, j) => a + j.ms, 0));
    assert.deepEqual(plan.matrix.include.flatMap(row => row.jobs).sort(),
      suite.jobs.filter(j => !passed.has(j.id)).map(j => j.id).sort());
    assert.equal(plan.optimal && plan.setupOptimal, true);
    return plan;
  }
  function expect(plan, baseline, planned) {
    const rows = ids => ids.map(runner => ({runner, fixture:'db', ms:200}));
    assert.equal(plan.setupLimitMs, baseline.length * 200);
    assert.equal(plan.setupMs, planned.length * 200);
    assert.deepEqual(plan.setupLedger, {baseline:rows(baseline), planned:rows(planned),
      remainingMs:200 * (baseline.length - planned.length)});
  }
  try {
    for (const runner of suite.runners) spawn(runner);
    const first = {include:[
      {runner:'alpha', jobs:['seed', 'left', 'lint']},
      {runner:'red', jobs:['prepare']},
      {runner:'blue', jobs:['right']}
    ]};
    await issue(1, 'alpha', 'seed');
    await issue(1, 'red', 'prepare', 23);
    if (!retain) {
      assert.deepEqual(await request('alpha', null), {code:0, signal:null});
      spawn('alpha');
    }
    const retry = reconcile(first);
    const owner = id => retry.matrix.include.find(row => row.jobs.includes(id)).runner;
    const lost = owner('right');
    assert.equal(owner('prepare'), 'alpha');
    assert.notEqual(lost, 'alpha');
    assert.notEqual(lost, owner('lint'));
    const charge = retain ? [] : ['alpha'];
    expect(retry, [...charge, 'blue'], [...charge, lost]);
    assert.equal(retry.finishMs, retain ? 600 : 620);
    // Independent jobs may be reordered. Record the actual queue order.
    const second = {include:retry.matrix.include.map(({runner, jobs:ids}) => ({
      runner, jobs:runner === 'alpha' ? ['prepare', 'left'] : [...ids]
    }))};
    await issue(2, 'alpha', 'prepare');
    await issue(2, lost, 'right', 29);
    const final = reconcile(second);
    expect(final, charge, charge);
    assert.equal(final.finishMs, retain ? 800 : 1000);
    const uncapped = api.journal(log);
    assert.equal(uncapped.setupMs, final.setupLimitMs + 200);
    assert.equal(uncapped.finishMs, retain ? 600 : 800);
    // Dispatch precisely the matrix returned by the protected recovery.
    await Promise.all(final.matrix.include.map(async row => {
      for (const id of row.jobs) await issue(3, row.runner, id);
    }));
    assert.deepEqual(starts.filter(s => s.wave === 3).map(({wave, ...charge}) => charge),
      final.setupLedger.planned);
    const end = reconcile(final.matrix);
    expect(end, [], []);
    assert.equal(end.action, 'complete');
    assert.equal(passed.size, 5);
    assert.equal(log.receipts.length, 7);
    assert.deepEqual(exits, [23, 29]);
    assert.equal(starts.length, retain ? 1 : 2);
    return {retain, exits, waves:log.waves.length, completed:passed.size, fixtureBuilds:starts.length,
      finalSetupMs:final.setupMs, finalFinishMs:final.finishMs,
      uncappedSetupMs:uncapped.setupMs, uncappedFinishMs:uncapped.finishMs};
  } finally {
    for (const child of workers.values()) {
      if (child.connected) child.disconnect();
      if (child.exitCode === null) child.kill();
    }
  }
}

if (process.argv[2] === '--worker') worker();
else (async () => {
  for (const retain of [true, false]) console.log(JSON.stringify(await scenario(retain)));
})().catch(error => { console.error(error); process.exitCode = 1; });
