'use strict';
// Run with node test-recovery-budget.cjs. No solver helpers are used by the oracle.
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const api = require('./shardshift.js');
const clone = value => JSON.parse(JSON.stringify(value));
const sorted = values => [...values].sort();
const by = rows => new Map(rows.map(row => [row.id, row]));
const allowed = (job, runner) => !job.on || job.on.includes(runner);
const matrix = queues => ({
  include: [...queues].filter(([, jobs]) => jobs.length).map(([runner, jobs]) => ({runner, jobs}))
});

// Reconstruct each executor's timeline from scratch. Never trust the durations,
// eligibility, or job counts claimed by a result.
function measure(ctx, queues) {
  const seen = new Set();
  let workMs = 0, setupMs = 0;
  const shards = ctx.live.map(runner => {
    const ready = new Set(ctx.warm.get(runner));
    const jobs = queues.get(runner) || [];
    const steps = [];
    let finishMs = 0;
    function step(kind, id, duration) {
      const startsMs = finishMs;
      finishMs += duration;
      steps.push({kind, id, startsMs, endsMs: finishMs});
    }
    for (const id of jobs) {
      const job = ctx.todo.get(id);
      assert(job && allowed(job, runner) && !seen.has(id), 'Missing, duplicate or ineligible job ' + id);
      seen.add(id);
      if (job.fixture && !ready.has(job.fixture)) {
        const cost = ctx.prices.get(job.fixture);
        step('setup', job.fixture, cost);
        setupMs += cost;
        ready.add(job.fixture);
      }
      step('job', id, job.ms);
      workMs += job.ms;
    }
    return {runner, jobs, steps, finishMs};
  });
  assert.equal(seen.size, ctx.todo.size);
  return {shards, finishMs: Math.max(0, ...shards.map(s => s.finishMs)), setupMs, workMs};
}

function context(envelope) {
  const {suite, checkpoints} = envelope;
  const live = suite.runners.filter(r => checkpoints.some(c => c.runner === r && c.online));
  const lost = suite.runners.filter(r => !live.includes(r));
  const done = new Set(checkpoints.flatMap(c => c.done));
  const todo = by(suite.jobs.filter(j => !done.has(j.id)));
  const warm = new Map(checkpoints.map(c => [c.runner, new Set(c.warm || [])]));
  const prices = new Map(suite.fixtures.map(f => [f.id, f.ms]));
  const ctx = {live, lost, done, todo, warm, prices};
  const pending = runner => (envelope.matrix.include.find(row => row.runner === runner)?.jobs || [])
    .filter(id => todo.has(id));
  // Process lost queues in suite order, even if the envelope's arrays were shuffled.
  const queues = new Map(live.map(r => [r, pending(r)]));
  const displaced = lost.flatMap(pending);
  displaced.forEach((id, index) => {
    const choices = live.filter(r => allowed(todo.get(id), r));
    assert(choices.length);
    queues.get(choices[index % choices.length]).push(id);
  });
  return {...ctx, orphan: displaced.length, baseline: measure(ctx, queues)};
}

// Enumerate the full Cartesian product of eligible runners. With no release
// times or dependencies, order within each queue cannot change either cost.
function solveExactly(ctx) {
  const jobs = [...ctx.todo.values()];
  const loads = ctx.live.map(() => 0);
  const used = ctx.live.map(r => new Set(ctx.warm.get(r)));
  let assignments = 0, minSetup = Infinity;
  let finish = Infinity, setup = Infinity;
  function visit(i, spent) {
    if (i === jobs.length) {
      assignments++;
      minSetup = Math.min(minSetup, spent);
      const end = Math.max(0, ...loads);
      if (spent <= ctx.baseline.setupMs && (end < finish || (end === finish && spent < setup))) {
        finish = end;
        setup = spent;
      }
      return;
    }
    const job = jobs[i];
    for (let k = 0; k < ctx.live.length; k++) {
      if (!allowed(job, ctx.live[k])) continue;
      const cold = job.fixture && !used[k].has(job.fixture);
      const activation = cold ? ctx.prices.get(job.fixture) : 0;
      if (cold) used[k].add(job.fixture);
      loads[k] += job.ms + activation;
      visit(i + 1, spent + activation);
      loads[k] -= job.ms + activation;
      if (cold) used[k].delete(job.fixture);
    }
  }
  visit(0, 0);
  assert(assignments > 0 && Number.isFinite(setup));
  return {assignments, minSetup, finish, setup};
}

function oneWave(input) {
  const {suite, checkpoints} = input;
  const run = 'build-2', revision = 'r19';
  return {
    suite, run, revision, retrySafe: true,
    waves: [{
      matrix: input.matrix, stopped: true,
      online: checkpoints.filter(c => c.online).map(c => c.runner),
      retained: checkpoints.filter(c => c.warm?.length).map(c => ({runner: c.runner, warm: c.warm}))
    }],
    receipts: checkpoints.flatMap(c => c.done.map(job => ({
      run, revision, wave: 1, runner: c.runner, job, status: 'passed'
    }))).reverse()
  };
}

const stats = {cases: 0, assignments: 0, zeroBudget: 0, fullBudget: 0, retained: 0, displaced: 0};
function charges(timeline) {
  return timeline.shards.flatMap(s => s.steps.filter(t => t.kind === 'setup')
    .map(t => ({runner: s.runner, fixture: t.id, ms: t.endsMs - t.startsMs})));
}
function validate(result, ctx, optimum, limit) {
  const base = ctx.baseline;
  assert.equal(result.setupLimitMs, base.setupMs);
  assert(result.setupMs <= base.setupMs && result.finishMs <= base.finishMs);
  assert.deepEqual(sorted(result.recovery.confirmed), sorted(ctx.done));
  assert.deepEqual(sorted(result.recovery.lost), sorted(ctx.lost));
  assert.equal(typeof result.optimal, 'boolean');
  assert.equal(typeof result.setupOptimal, 'boolean');
  if (limit === 0) stats.zeroBudget++;
  if (limit === 150000) {
    stats.fullBudget++;
    assert.equal(result.optimal, true);
    assert.equal(result.setupOptimal, true);
  }
  if (result.optimal) assert.equal(result.finishMs, optimum.finish);
  if (result.setupOptimal) {
    assert.equal(result.optimal, true);
    assert.equal(result.setupMs, optimum.setup);
  }
  assert(result.finishMs >= optimum.finish);
  if (result.finishMs === optimum.finish) assert(result.setupMs >= optimum.setup);
  if (!ctx.todo.size) {
    assert.equal(result.action, 'complete');
    assert.deepEqual(result.matrix, {include: []});
    assert.deepEqual(result.shards, []);
    assert.equal(result.workMs, 0);
    assert.equal(result.setupMs, 0);
    assert.equal(result.finishMs, 0);
    assert.deepEqual(result.setupLedger, {baseline: [], planned: [], remainingMs: 0});
    return;
  }
  assert.equal(result.action, 'resume');
  assert.equal(result.recovery.orphan, ctx.orphan);
  assert.deepEqual(result.current, base);
  assert.equal(result.minSetupMs, optimum.minSetup);
  assert.equal(result.savedMs, base.finishMs - result.finishMs);
  assert.equal(result.setupDeltaMs, result.setupMs - base.setupMs);
  assert(result.lowerBound.ms <= optimum.finish);
  assert(result.activationBound.ms <= optimum.finish);
  assert(result.gapUpperBoundMs >= result.finishMs - optimum.finish);
  assert(result.visited <= limit);
  const queues = new Map();
  for (const {runner, jobs} of result.matrix.include) {
    assert(ctx.live.includes(runner) && !queues.has(runner) && jobs.length);
    queues.set(runner, jobs);
  }
  const expected = measure(ctx, queues);
  assert.deepEqual(result.setupLedger, {
    baseline: charges(base),
    planned: charges(expected),
    remainingMs: base.setupMs - expected.setupMs
  });
  for (const k of Object.keys(expected)) assert.deepEqual(result[k], expected[k]);
}

function exercise(input, journal = oneWave(input)) {
  const unchanged = clone({input, journal});
  const ctx = context(input);
  const optimum = solveExactly(ctx);
  stats.cases++;
  stats.assignments += optimum.assignments;
  if (ctx.live.some(r => ctx.warm.get(r).size)) stats.retained++;
  if (ctx.orphan) stats.displaced++;
  for (const budget of [0, 3, 150000]) {
    const a = api.resumeWithinSetup(input, budget);
    const b = api.journalWithinSetup(journal, budget);
    validate(a, ctx, optimum, budget);
    validate(b, ctx, optimum, budget);
    assert.deepEqual(a.matrix, b.matrix);
  }
  assert.deepEqual({input, journal}, unchanged);
}

const warm = {
  suite: {
    runners: ['alpha', 'beta', 'lost'],
    fixtures: [{id: 'db', ms: 200}],
    jobs: [
      {id: 'seed', fixture: 'db', ms: 10},
      {id: 'left', fixture: 'db', ms: 400},
      {id: 'lint', ms: 200},
      {id: 'right', fixture: 'db', ms: 400}
    ]
  },
  matrix: {include: [{runner: 'lost', jobs: ['right']}, {runner: 'alpha', jobs: ['seed', 'left', 'lint']}]},
  checkpoints: [
    {runner: 'beta', online: true, done: []},
    {runner: 'lost', online: false, done: []},
    {runner: 'alpha', online: true, done: ['seed'], warm: ['db']}
  ]
};
const cold = clone(warm);
delete cold.checkpoints[2].warm;
for (const [input, bound] of [[warm, 0], [cold, 200]]) {
  exercise(input);
  const log = oneWave(input);
  for (const free of [api.resume(input), api.journal(log)]) {
    assert.equal(free.finishMs, 600 + bound);
    assert.equal(free.setupMs, bound + 200);
    assert.equal(free.setupLimitMs, undefined);
  }
  for (const held of [api.resumeWithinSetup(input), api.journalWithinSetup(log)]) {
    assert.equal(held.baselineMs, 1000 + bound);
    assert.equal(held.finishMs, 800 + bound);
    assert.equal(held.setupMs, bound);
    assert.equal(held.setupLimitMs, bound);
    assert.equal(held.optimal && held.setupOptimal, true);
  }
}

// Recover the same pending jobs from two actual waves. The first wave
// contains a gap, a later success and a duplicate. The second loses a worker.
const repeated = oneWave(warm);
repeated.waves.unshift({
  stopped: true, online: ['alpha', 'beta', 'lost'],
  retained: [{runner: 'alpha', warm: ['db']}],
  matrix: {include: [{runner: 'alpha', jobs: ['left', 'seed']}, {runner: 'beta', jobs: ['lint', 'right']}]}
});
repeated.waves[1].matrix = {include: [
  {runner: 'alpha', jobs: ['left', 'lint']}, {runner: 'lost', jobs: ['right']}
]};
repeated.receipts.push(clone(repeated.receipts[0]), {
  ...repeated.receipts[0], wave: 2, runner: 'lost', job: 'right', status: 'cancelled'
});
exercise(warm, repeated);
const report = api.journalWithinSetup(repeated);
assert.equal(report.journal.duplicates, 1);
assert.deepEqual(report.journal.extra, ['seed']);
assert.equal(report.journal.confirmedWorkMs, 10);
const dropped = clone(repeated);
dropped.waves[1].retained = [];
exercise(cold, dropped);
const discontinuity = clone(repeated);
discontinuity.waves[0].retained = [];
assert.throws(() => api.journalWithinSetup(discontinuity), TypeError);

// Test high fixture indices on both sides of the 32-bit boundary.
for (const index of [31, 32, 63]) {
  const high = clone(warm);
  high.suite.fixtures = Array.from({length:64}, (_, i) => i === index ? {id:'db', ms:200} : {id:'f'+i, ms:i+1});
  exercise(high);
}
const done = clone(cold);
for (const row of done.checkpoints) {
  row.online = false;
  row.done = done.matrix.include.find(s => s.runner === row.runner)?.jobs || [];
}
exercise(done);
const stranded = clone(warm);
stranded.suite.jobs[3].on = ['lost'];
const impossible = clone(warm);
impossible.checkpoints[1].warm = ['db'];
for (const bad of [stranded, impossible]) {
  assert.throws(() => api.resumeWithinSetup(bad), TypeError);
  assert.throws(() => api.journalWithinSetup(oneWave(bad)), TypeError);
}
for (const budget of [-1, 150001, NaN, 1.5]) {
  assert.throws(() => api.resumeWithinSetup(warm, budget), TypeError);
  assert.throws(() => api.journalWithinSetup(repeated, budget), TypeError);
}

// Vary capabilities, queue order, retained fixtures, displaced jobs,
// prefix lengths, and cold start costs. Every job still has a legal target.
let state = 0x3a559b71;
function draw(n) {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) % n;
}
const pick = list => list[draw(list.length)];
function randomInput(i) {
  const runners = Array.from({length:3 + draw(2)}, (_, j) => 'r' + j);
  const live = new Set(runners.filter(() => draw(4)));
  live.add(pick(runners));
  if (i % 2 === 0 && live.size === runners.length) live.delete(pick(runners));
  const fixtures = Array.from({length:1 + draw(3)}, (_, j) => ({id:'f' + j, ms:1 + draw(14)}));
  const queues = new Map(runners.map(r => [r, []]));
  const jobs = Array.from({length:4 + draw(5)}, (_, j) => {
    const owner = pick(runners);
    const options = new Set([owner, pick([...live])]);
    for (const r of runners) if (draw(3) === 0) options.add(r);
    const job = {id:'j' + j, ms:1 + draw(21)};
    if (draw(6)) job.fixture = pick(fixtures).id;
    if (draw(4)) job.on = [...options].reverse();
    queues.get(owner).push(job.id);
    return job;
  });
  const checks = by(jobs);
  const checkpoints = runners.map(runner => {
    const ids = queues.get(runner);
    const done = ids.slice(0, draw(ids.length + 1));
    const online = live.has(runner);
    const warm = [...new Set(done.map(id => checks.get(id).fixture).filter(id => id && online && draw(3)))];
    return {runner, online, done, warm};
  });
  const m = matrix(queues);
  if (draw(2)) m.include.reverse();
  return {suite: {runners, fixtures, jobs}, matrix: m, checkpoints: checkpoints.reverse()};
}
for (let i = 0; i < 320; i++) exercise(randomInput(i));
assert(stats.retained > 50 && stats.displaced > 50 && stats.assignments > 1000);

// Exercise the public stdin interface as a dispatcher would. On a failure,
// stdout must remain empty, so no partial matrix can reach downstream jobs.
function cli(args, payload, status = 0) {
  const proc = spawnSync(process.execPath, [require.resolve('./shardshift.js'), ...args, '-'],
    {input: JSON.stringify(payload), encoding:'utf8', timeout:10000});
  if (proc.error) throw proc.error;
  assert.equal(proc.status, status, proc.stderr);
  if (status) return assert.equal(proc.stdout, '');
  return JSON.parse(proc.stdout);
}
for (const [mode, input, expected] of [
  ['--resume', warm, api.resumeWithinSetup(warm)],
  ['--journal', repeated, report]
]) {
  assert.deepEqual(cli([mode, '--hold-setup', '--json'], input), expected);
  assert.deepEqual(cli([mode, '--hold-setup', '--matrix'], input), expected.matrix);
  const zero = cli([mode, '--budget=0', '--json', '--hold-setup'], input);
  assert.equal(zero.setupMs, 0);
  assert.equal(zero.setupLimitMs, 0);
  assert.equal(zero.visited, 0);
  cli([mode, '--hold-setup', '--matrix'], mode === '--resume' ? stranded : oneWave(stranded), 2);
}
cli(['--hold-setup', '--matrix'], warm.suite, 2);
cli(['--resume', '--hold-setup', '--hold-setup'], warm, 2);
console.log(JSON.stringify(stats));
