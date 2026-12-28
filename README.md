# ProbePlan CI lab

[Split a test run with ShardShift](https://39-null.github.io/probeplan-lab/#schedule) · [Investigate a failure with ProbePlan](https://39-null.github.io/probeplan-lab/#triage)

Two small tools for different moments in a build. Use ShardShift to dispatch **every** check. After a failure, use ProbePlan to decide which diagnostic check to rerun first.

Open `index.html` in a modern browser or use Node.js 18+ for planning and Node.js 24 for test capture. No installation or network connection is necessary after downloading the files. Both interfaces run the same solvers. All examples use synthetic durations in milliseconds. The tools plan work and never run commands named in the input.

## ShardShift

```sh
node shardshift.js
node shardshift.js suite.json --matrix
node shardshift.js suite.json --json --budget=35000
```

Save this example as `suite.json`. Two runners can share a workload, but installing the database twice wastes time. Only the first runner can run the accounts check.

```json
{
  "runners": ["a", "b"],
  "fixtures": [{"id": "db", "ms": 5}],
  "jobs": [
    {"id": "accounts", "ms": 1, "fixture": "db", "on": ["a"]},
    {"id": "invoices", "ms": 1, "fixture": "db"},
    {"id": "parse", "ms": 7}
  ]
}
```

The minimum completion time is 7 ms. The dispatcher gets the following matrix.

```json
{"include":[{"runner":"a","jobs":["accounts","invoices"]},{"runner":"b","jobs":["parse"]}]}
```

Map each row to a runner in your CI system. Use a trusted mapping for identifiers. Run the jobs in order and prepare each fixture once, before first use. Use `--json` to see all preparation steps, assigned work, the last finish time, a lower bound, and the search status.

* Use 1–8 equal-speed runners, 1–128 independent jobs and optionally up to 64 fixtures. All runners start together. Each job uses zero or one fixture. IDs begin with an ASCII letter or digit and allow letters, digits, periods, underscores and dashes, up to 64 characters. Use positive integer costs up to 1,000,000,000.
* Rotation assigns job number i (starting at zero) to position i modulo the number of eligible runners, in declared runner order. Two greedy passes and a third pass over jobs sharing a fixture and runner restrictions try to improve on that baseline. The search tries restricted jobs first. Each stage prunes branches that cannot improve its objective.
* Every subset of machines must carry all work restricted to it, including at least one setup for each required fixture. Those capacity bounds and the longest single job give a lower bound. A complete search can prove a larger minimum. The default search cap is 35,000 nodes. The CLI accepts 0–150,000. At the cap the incumbent stays usable. The solver independently replays every assignment before returning it.
* The built-in nine-job example takes 3,890 ms under rotation and 2,445 ms under the optimal assignment. This assumes fixed costs and persistent fixtures. Queue time, dependencies, contention and flaky retries are outside the model.

## Give waiting checks to idle workers

Choose **Replay a live queue** in the [demo](https://39-null.github.io/probeplan-lab/#schedule) or run these two commands in the project directory.

```sh
node shardshift.js --queue queue.json
node test-queue.cjs
```

In [this example](queue.json) a build on east runs for 4,600 ms instead of 1,600. West finishes its documentation check after 1,250 ms. It can take two waiting checks while east keeps its browser test. Each handoff costs 75 ms. The final check completes at 6,500 ms instead of 8,750 ms. The dispatcher never interrupts a running check.

| Check | Worker | Fixed start | Queue start | Queue finish |
| --- | --- | ---: | ---: | ---: |
| build | east | 0 | 0 | 4,600 |
| docs | west | 0 | 0 | 1,250 |
| unit | west | 8,100 | 1,325 | 1,975 |
| lint | west | 6,500 | 2,050 | 3,650 |
| checkout | east | 5,500 | 5,500 | 6,500 |

All times are in milliseconds from the start. The CLI replays the supplied `actual` durations in a separate event simulator. It exports a timeline with setup, transfer costs, static start times and the information available at each handoff. To attach a real executor, import the controller and forward completion notifications.

```js
const {workQueue} = require('./shardshift.js');
const {suite, matrix, handoffMs} = require('./queue.json');
const q = workQueue({suite, matrix, handoffMs});
console.log(q.first.issued); // Start build and docs.
const next = q.complete(1250, [{runner:'west', id:'docs'}]);
console.log(next.issued); // Transfer unit at 1250, begin service at 1325.
```

Start all checks in each returned `issued` list. Perform `prepare` once on the specified worker when present. Include any setup and handoff time in the clock. Call `complete(atMs, finished)` with integer elapsed milliseconds and all checks finishing at the same instant. The controller validates the entire batch before changing state. Send each successful completion exactly once. Finish when `complete` in the return value becomes true. An empty issue list can mean existing work is still running.

**Execution contract.** Use one controller for a single uninterrupted run. The caller owns command mapping, start acknowledgements, failure handling and durable logging. Use only trusted commands. If a worker fails, stop the run and reconcile confirmed work using the separate recovery tools. Do not count a failure or timeout as a completion.

### How the decision works

Each worker takes its own remaining jobs in order. Idle workers can take unstarted jobs only when eligible and already prepared for the required fixture. For a transfer, calculate the earliest possible start on the original fixed schedule. Sum the one-time fixture costs up to and including that job, then add a lower bound on the service time of every predecessor. A finished job contributes its observed duration. A running job contributes at least its elapsed service. An unstarted job contributes the service floor. This calculation always uses the original order, even for a predecessor that already moved.

Issue the transfer only when the new start, including the handoff, is no later than that lower bound. Among admissible jobs, the controller prefers the latest predicted completion on the fixed plan. Predictions affect priority only. The default service floor is 1 ms. Raise `minServiceMs` only with a guaranteed minimum for every check. The controller rejects earlier completions. A higher floor inferred solely from history can fail on new runs.

Under the model, every job starts no later than on the fixed schedule. A borrowed job satisfies this by the test above. A retained job has at most its original prefix of jobs and setup work on its worker, because the worker borrows only after its own queue empties. The argument requires identical service time on every eligible worker, fixed setup and handoff costs, immediate dispatch and the stated service floor. Actual CPU contention, different machine speeds or late notifications can invalidate those assumptions. Replaying a measured trace estimates the scheduling effect at fixed durations.

The standalone test covers 15,552 small assignments and service vectors, repeats the accounting independently and checks eligibility, no duplication, setup costs, start bounds and invalid completion batches.

## Plan for slow checks

Two browser checks share a setup. Running them on the same machine saves the second setup, but if they both take longer the other runner sits idle. **Plan for slow checks** in the [live demo](https://39-null.github.io/probeplan-lab/#schedule) lets you trade a little normal runtime for a lower worst-case finish.

```sh
node shardshift.js --stress stress.json
node shardshift.js --stress stress.json --json
node shardshift.js --stress stress.json --matrix
node shardshift.js --stress - --budget=0 --json < stress.json
```

The [example](stress.json) uses two equal-speed runners. Under normal conditions both finish in 9 seconds. Up to two jobs can take longer. Separating the browser jobs costs an extra second of setup in total. That moves the normal finish to 9.5 seconds, within the caller's 500 ms allowance. If you set `slackMs` to zero, the original matrix wins.

| Quantity | Current matrix | Proposed matrix |
| --- | ---: | ---: |
| Normal finish | 9,000 ms | 9,500 ms |
| Worst finish within the stated limits | 19,000 ms | 15,500 ms |
| Observed example with two slow browser jobs | 19,000 ms | 14,500 ms |
| Observed example with a slow build outside the limits | 12,700 ms | 13,200 ms |

### Set and check the limits

Supply the ordinary `suite` and the existing `matrix` in the same JSON document. All normal eligibility and one-time setup rules apply. The current matrix must assign every job exactly once.

- `overruns` lists unique jobs and their maximum `extraMs` above normal duration. Each extra must be a positive integer. Total duration per job may reach one billion milliseconds. Unlisted jobs and fixture costs have zero allowance.
- `maxSlow` limits the number of jobs that can exceed their nominal durations in the entire run. Set it between zero and the length of `overruns`. No independence assumption is needed.
- `slackMs` defaults to zero. The new plan must finish normally within this amount of the current normal finish. This limits elapsed time, and setup can still increase. Inspect both setup totals before dispatch.
- `observations` optionally supplies up to 64 historical runs. Give each run a unique `run` ID and a `jobs` array of actual `id` and `ms` values, one per job. These records never change the chosen plan. The report replays both matrices and names any jobs above their individual limits. A run also falls outside the model if too many checks were slower. Revisit the limits before relying on a bound with poor coverage.

For each runner, the worst delay is the sum of the largest `maxSlow` extras assigned to it. This bounds every admissible run. Delaying those jobs together on the critical runner attains the bound. The returned witness is replayed against the original job data. Only one runner's witness is needed. Adding the witnesses from every runner could exceed the overall limit.

Search compares worst finish, then normal finish, then total setup. It keeps the existing matrix on a full tie. For any subset of runners, jobs restricted to it must fit there even if its largest allowed delays occur together. Their total work, at least one setup per required fixture and those delays give a capacity bound. The largest individual job with its setup and allowance is another lower bound.

`optimal` certifies the minimum worst finish, either from exhaustive search or a matching bound. `tieBreakProven` separately records completion of the secondary search. The incumbent is always feasible, even at zero nodes. If the budget runs out, `gapUpperBoundMs` limits how much the worst finish could still improve. This guarantee covers only the input's timing model. The tool does not predict a percentile or handle machine outages in this mode.

### Reproduce the evidence

```sh
node test-stress.cjs
node test-stress-batch.cjs
node test-site.cjs
```

The first test enumerates all feasible assignments and delay subsets for 761 small cases and checks the bounded search against the exhaustive answer. The second uses 256 synthetic suites with fixed seeds, 8–13 jobs and 2–4 runners. With zero slack, 35 suites improved the modeled worst finish. With 5% slack, 191 improved and 65 tied. Normal finish increased in 182 cases and 12 used more setup. The median reduction in modeled worst finish was 2.99%. These simulations make no production speed claim.

## Review a CI matrix before dispatch

ShardShift checks a CI matrix against the original job manifest, replays setup costs on each runner and proposes a faster schedule or one that finishes at the same time with less setup.

```sh
node shardshift.js audit-suite.json --audit=audit-matrix.json
node shardshift.js audit-suite.json --audit=audit-matrix.json --json
node shardshift.js audit-suite.json --audit=audit-matrix.json --matrix
```

The example splits two database checks between Linux runners. Both finish at 600 ms. A Mac-only check takes 700 ms. Running the two database checks together keeps the overall finish at **700 ms** and reduces total database setup from **1,000 to 500 ms**.

The matrix must contain an `include` array. Give each active runner one row with its `runner` ID and an ordered `jobs` array of IDs. Omit idle runners. The manifest defines all costs, fixtures and runner eligibility. ShardShift rejects unknown fields, duplicate assignments, missing jobs and ineligible runners. A failed audit exits with status 2 and prints no dispatch matrix. Either input may use `-` for stdin. Use a trusted mapping to turn IDs into real jobs. The planner never executes input strings.

* `--json` provides the original timeline under `current`, the suggested timeline under `shards`, and a dispatchable `matrix`. The comparison uses your supplied matrix as its baseline.
* `action` is `replace` for earlier completion or a tie with less setup. Otherwise it is `keep`. The latter preserves each runner's job order. Rows are emitted in manifest runner order.
* `savedMs` measures the reduction in completion time. `setupDeltaMs` is new setup minus old setup. A faster schedule can require **more** setup. Check both values before adopting a change.
* `gapUpperBoundMs` bounds how much faster a better schedule could be. It is zero when the minimum finish time is proven. `optimal` certifies the finish time. `setupOptimal` also certifies the least setup among schedules at that finish.
* `--matrix` emits the suggested matrix alone. Use `audit(suite, matrix, budget)` from Node.js for the same check. The existing `schedule` and `replay` calls still work.

The planner tries grouping jobs with the same fixture and eligible runners. It orders those groups by eligibility and total duration including one setup. The search still considers jobs individually, so a large group may split. Rotation, two single-job heuristics and any audited assignment remain candidates even with `--budget=0`, subject to the chosen setup limit.

### Set a setup budget

Open **Compare a current CI matrix** in the schedule editor. Choose **Try a setup limit**, then toggle **Limit total setup to the current matrix** to compare schedules. The same example runs offline.

```sh
node shardshift.js policy-suite.json --audit=policy-matrix.json --json
node shardshift.js policy-suite.json --audit=policy-matrix.json --hold-setup --json
```

Four database checks each take 100 ms. Each runner needs 100 ms to install the database before its first check. Lint takes 120 ms without any setup.

| Choice | Last finish | Total setup | Assignment |
| --- | ---: | ---: | --- |
| Current matrix | 620 ms | 100 ms | All five jobs on the first runner |
| Default audit | 400 ms | 200 ms | Split the database checks |
| With `--hold-setup` | 500 ms | 100 ms | Move only lint |

Use this flag with an audit or when recovering a stopped build. In an audit, supply the current matrix. It caps the sum of setup time across all runners at the setup cost calculated from the supplied matrix and manifest. A faster assignment that exceeds the limit is discarded, even when the search budget is zero. The original matrix is always feasible after a successful validation. Costs are estimates in milliseconds. CI billing units and resource contention are outside this model.

Use `auditWithinSetup(suite, matrix, budget)` from Node.js. Use `audit` to allow additional setup. With the limit enabled, `setupLimitMs` reports that limit and all proofs apply to schedules meeting it. Each search first minimizes the last finish time. After proving a minimum, it spends any remaining nodes trying to minimize setup at that finish. `primaryVisited` counts first-stage nodes. `visited` counts both stages together.

The solver tracks each fixture's minimum number of required copies. For instance, if three jobs can run on AB, AC and BC respectively, a single installation cannot reach all three. Preparing any two runners suffices. To compute the bound, consider the set of still-cold runners. If every runner eligible for a job is cold, at least one must prepare the fixture. Try each such runner and take one plus the minimum remaining count. If one eligible runner is already warm, this job adds no constraint. There are at most 256 sets per fixture across eight runners. The same calculation on each subset counts required setups for jobs confined to that subset.

`activationBound` reports the strongest resulting subset bound. Compare it with the original `lowerBound` and use the larger value. `minSetupMs` gives the smallest total setup if completion time is ignored. A faster finish can require extra installations.

### Offline verification

```sh
node shardshift.js --self-test
node test-shards.cjs
node test-shard-audit.cjs
node test-setup.cjs
```

To reproduce the optional version comparison below, save a trusted copy of [the prior module](https://github.com/39-Null/probeplan-lab/blob/76041299b45464584cff4998e3922e5cd046dd3f/shardshift.js) as `previous-shardshift.js` and run `node test-shard-audit.cjs ./previous-shardshift.js`. Its SHA-256 is `5a8806e68a14bc825c2bbfc6da92fe674e8fb65b2a9b7f9f5a6273d5c8725800`. All durations below are predictions from synthetic inputs. Actual pipeline latency and planner execution time will vary.

The original checks compared 2,000 small workloads against 130,475 assignments and replayed 8,001 schedules. The new audit tests enumerated another 745,795 assignments for 500 small workloads. They reconstructed both timelines in 1,665 audits, rejected 20 invalid matrices and exercised 12 CLI cases.

| Workloads | Search nodes allowed | Earlier finish | Same finish, less setup | Total finish time before → after (ms) |
| --- | ---: | ---: | ---: | ---: |
| 500 small | 0 | 0 | 0 | 182,711 → 182,711 |
| 500 small | 5 | 2 | 18 | 182,687 → 182,576 |
| 500 small | 150,000 | 0 | 35 | 180,249 → 180,249 |
| 80 medium | 0 | 0 | 0 | 65,563 → 65,563 |
| 80 medium | 35,000 | 17 | 16 | 61,660 → 61,084 |

These are 580 distinct seeded workloads tested at multiple budgets. No completion time increased in these comparisons. The groups of 80 use 16–45 jobs and 3–7 runners. The default budget is 35,000 nodes.

A separate stress case gives four runners eight fixtures costing 1,000 ms each, with 1, 3, 5, 7, 1, 3, 5 and 7 jobs of 100 ms per fixture. Pairing seven jobs with one and five with three gives each runner eight jobs and two setups. Both versions reach **2,800 ms** without search, matching the total-work lower bound of 11,200 ms divided by four. This constructed case is excluded from the comparison table.

`test-setup.cjs` enumerates another 300,397 assignments for 771 cases. All 6,939 runs check a replayed assignment and both proof flags against enumeration. With 150,000 nodes, all three modes certify the exact optimum in every case. In 110 cases the setup limit increases the minimum feasible finish. Smaller budgets produce 165 calls that certify only the finish. Use **Load example suite and matrix** for the 700 ms example. Turn off the setup limit and clear the matrix to return to rotation.

## Reconcile receipts after repeated outages

Select **Recover from two outages** in the [schedule demo](https://39-null.github.io/probeplan-lab/#schedule). A queue ran `format` before `unit`, but only the second receipt survived. Another runner stopped during a later dispatch. A prefix checkpoint cannot represent a later pass when the earlier result is missing. The journal can use that pass while keeping the missing job on the retry list.

In [the two-wave example](journal.json), five checks passed, including three beyond a queue gap. Their three durations total **510 ms of work**. A duplicated receipt adds no credit. The database on the last runner is still warm. The retry matrix contains only `contract` (missing) and `lint` (cancelled), taking a modeled 590 ms on that runner.

```sh
node shardshift.js --journal journal.json
node shardshift.js --journal journal.json --json
node shardshift.js --journal waves.json --receipts=receipts.ndjson --matrix
node shardshift.js --journal waves.json --receipts=- --json < receipts.ndjson
```

Use the full report first. Its `journal.audit` lists every assigned job in dispatch order, even when no receipt was recorded. Inspect `pending` and each retry reason. Check `action` before dispatching. On `complete`, skip dispatch. Invalid input, a failed test or an impossible assignment exits 2 without printing a matrix. Each command runs locally. You control the workers and decide whether to send the plan.

### Check the recovery loop locally

Run `node test-live-recovery.cjs` to execute actual Node syntax checks on
five files in this repository. The adapter suppresses one success receipt,
duplicates another and cancels a job twice. It sends the solver's output
back through the same fixed file list until the journal reports completion.
Six child processes run in three waves. Only the check whose success
receipt went missing runs twice. Worker loss and timing are simulated.
The adapter accepts no commands from the journal.

Run `node test-two-wave.cjs` for an independent exhaustive check on a
four-job example. Across 12,128 histories it enumerates 23,600 feasible
continuations and compares both finish time and setup cost. The check
covers lost receipts, duplicate messages and database retention.

### Connect a CI log

1. Give a build a distinct `run` ID and bind it to one immutable `revision` and suite. Record the actual dispatch matrix in the first element of `waves`. Use short opaque identifiers. The runner ID must identify a specific environment.
2. Have each worker emit a terminal receipt after each independent check. Concatenate the files in any order. [receipts.ndjson](receipts.ndjson) uses one JSON object per line. For the browser, include the same objects as a `receipts` array. Choose one source.
3. Stop all workers. Set `stopped` to true for the wave only after confirming the barrier. List the runners available for the next wave in `online`. Enter `retained` only for fixtures you have checked on that same runner. Each fixture needs a successful check there or uninterrupted confirmation across every intervening barrier. Omission discards warmth.
4. Reconcile only when all unconfirmed jobs are safe to repeat. Set `retrySafe` to true if this holds. An absent or cancelled receipt leaves the job pending. Exactly matching duplicates count once. A failed test, contradictory report, wrong revision or runner, or a receipt for a job outside that wave blocks the plan.
5. If interrupted again, append the next matrix that actually ran as another wave and add its receipts. Wave numbers start at 1. A new matrix must cover every remaining job exactly once on an eligible runner available at the preceding barrier. Keep confirmed results from earlier waves. A late correction that invalidates a past dispatch requires operator review.

```json
{"run":"build-24","revision":"release-17","wave":2,"runner":"linux-b","job":"lint","status":"cancelled"}
```

Use `passed`, `cancelled` or `failed` for status. This is a small input format for CI adapters. Supply trusted, complete terminal outcomes from the same run. The planner cannot authenticate workers, detect an unreported test failure, confirm teardown or enforce exactly-once execution. Jobs with side effects or dependencies need a different recovery procedure. Limits are 32 waves, 8,192 receipts and the usual suite limits. Browser input is capped at 100,000 characters.

### Check the comparison

```sh
node test-journal.cjs
node test-site.cjs
```

The journal test checks the original prefix interface against the receipt interface. To include the previous implementation, run `node test-journal.cjs path/to/previous/shardshift.js` with a trusted copy of [the prior module](https://github.com/39-Null/probeplan-lab/blob/cad837807c79199909053bea7d8b27170f48fc54/shardshift.js). The test verifies its digest and compares every old plan with the unchanged prefix interface. A separate replay checks job coverage, assignment restrictions and timing.

Each trial uses the same synthetic job costs, available runners, fixture declarations and search budget. The prefix interface receives the longest fully evidenced prefix on each runner. An operator could also reconcile records manually and prepare a reduced suite. The comparison measures automatic recognition of extra passes using those inputs.

| Trial set | Cases | Extra passes | Less retry work | Finish sooner | Tie | Later | Prefix finish sum | Journal finish sum |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Three runners, seed 7219 | 128 | 181 | 98 | 80 | 48 | 0 | 110,740 ms | 85,938 ms |
| Four runners with restrictions, seed 105437 | 128 | 226 | 103 | 78 | 50 | 0 | 108,524 ms | 88,475 ms |

Each set simulates a single lost runner. The remaining 254 nonempty plans undergo a second interruption and replay with a zero-node search budget. The test also rejects 31 invalid histories and checks 13 CLI invocations. These totals are modeled remaining durations. They exclude incident response time, planner execution, collection latency and past work. Actual CI timings will vary.

## Recover after a runner outage

The default plan starts every runner at once. Use recovery when a runner disappears during an otherwise independent build. Stop the old workers first and record exactly which jobs have completed. Use only confirmed results for the same revision. If the status of an in-flight job is uncertain, leave it out of the completed prefix and retry it only if this is safe.

```sh
node shardshift.js --resume recovery.json --json
node shardshift.js --resume recovery.json --matrix
node shardshift.js --resume - --json < recovery.json
```

Try **Try a runner outage** in the [schedule demo](https://39-null.github.io/probeplan-lab/#schedule). The same [example checkpoint](recovery.json) contains the original suite, the original dispatch matrix and one checkpoint per runner. Runner C has dropped out, and two checks have finished. Keeping the surviving queues and rotating the two displaced checks would require 1,050 ms and another database setup. Moving both database checks to the runner that still has the database ready finishes in **630 ms** with no additional setup. The other runner handles lint and unit tests. This reaches the lower bound of 1,260 ms of work divided by two runners.

For each checkpoint, supply the runner ID, an explicit boolean `online`, and `done` as the exact ordered prefix of confirmed jobs. Include empty prefixes for idle runners. An online runner may declare retained fixtures in `warm`. Each must have been used by a completed job there. Omit this field if the environment was reset. An outage never transfers a warm fixture to another machine. The program checks consistency. Your build system must establish that the results and retained environments are genuine.

Inspect the full output first. Time starts at the recovery barrier. It excludes elapsed time, downtime, lost partial work and the cost of collecting the checkpoint. The optimizer tries to reduce the remaining finish time, then remaining setup. The result covers every original job exactly once across the completed prefixes and the new matrix. If all jobs are confirmed, the action is `complete` and the matrix is empty. Skip dispatch in this case. If no survivor can run a remaining job, the CLI exits with status 2 and emits no matrix. Recovery allows extra setup by default. Use `--hold-setup` to cap it.

### Restart without adding setup

Click **Recover within setup budget** in the [schedule demo](https://39-null.github.io/probeplan-lab/#schedule). A runner disappeared before starting the second database check. Alpha finished the seed job and still has the database. Beta can take lint without preparing anything. Compare three ways to finish [this checkpoint](restart.json).

| Recovery plan | Predicted finish | New setup | Decision |
| --- | ---: | ---: | --- |
| Repair queues | 1,000 ms | 0 ms | Put the displaced check on alpha |
| Keep setup within the baseline | 800 ms | 0 ms | Give beta just lint |
| No limit | 600 ms | 200 ms | Prepare a second database |

Toggle the limit to see the assignments. Clear `warm` on alpha and run again to model a restart that lost the database. The repaired queue now needs 200 ms of setup. The constrained plan finishes in 1,000 ms with one installation. Without a limit, two installations allow an 800 ms finish. These figures use illustrative job durations.

```sh
node shardshift.js --resume restart.json --hold-setup --json
node shardshift.js --journal journal.json --hold-setup --json
node shardshift.js --journal waves.json --receipts=receipts.ndjson --hold-setup --matrix
node test-recovery-budget.cjs
node test-restart-ci.cjs
```

From Node, use `resumeWithinSetup(checkpoint, budget)` or `journalWithinSetup(log, budget)`. The optional numeric argument limits search nodes. The setup limit comes from keeping the queues of online runners and rotating displaced jobs among eligible survivors. Each runner pays once for each fixture it needs to prepare, including fixtures it previously used but lost. The cap covers the remaining work at this checkpoint. Recompute it after the next outage. This is a sum of estimated durations across runners, independent of the elapsed build time and any monetary charges.

Inspect `setupLedger.baseline` and `setupLedger.planned` to see each charge by runner and fixture. `remainingMs` is the unused allowance. Use the full JSON report to review these charges before sending the matrix. A zero search budget keeps a feasible plan. Read `optimal` and `setupOptimal` before assuming either objective has been proved.

The independent oracle checks 328 small cases and enumerates 8,354 legal allocations across them. It compares both APIs at three search budgets. The integration test runs two three-wave scenarios with Node children that exit before starting assigned work. It exercises a preserved in-memory database and a process restart. Each scenario verifies five jobs finish once, and checks actual fixture creation against the plan. Retry only safe jobs after old workers stop. A missing receipt cannot prove a remote job had no side effects.

Use `node resume-audit.cjs` for an independent check. The test enumerates 52,710 assignments for small examples and verifies both optimization objectives. It also rejects invalid histories and checks bounded searches. These are simulations. Actual job durations can change, and optimality applies only to the supplied costs. A longest-job-first queue is a useful alternative when setup is negligible.

## ProbePlan

### Check a partial history after a bad reading

A failed test can be a new symptom or just one bad retry. The fixed checklist above assumes today's readings are accurate. When one of them may be wrong, use **Check for one unreliable reading**. It works with incomplete records and repeated Node reports. It may ask for the same check again. Keep the build unchanged and reset the environment before each run.

1. In **Triage**, choose **Try repeated Node.js runs**. Mark **renew** as Pass and **open** as Fail. The ordinary checklist points to **missing**.
2. Expand **Check for one unreliable reading** and use **Copy results from above**. All three histories still fit if one answer was wrong. Fail **open** again, then pass **renew**. Only **missing** now fits. Save the session to pass the recorded evidence to the next shift.
3. Start fresh. Mark **renew** unavailable. The planner switches to **replay**, even though that check was outside the fixed checklist. Mark it unavailable too. After two failures of **open**, both **expired** and **missing** remain possible. Restore **renew** to separate them, or investigate manually. A missing measurement never rules out a history.

~~~sh
node probeplan.js --rescue
node probeplan.js --rescue=PFFP
node probeplan.js --rescue=SSFF
node probeplan.js history.json --rescue
node probeplan.js guard-session.json --replay-rescue
~~~

Give answers in the order requested. P and F are completed runs. S makes the suggested check unavailable for the rest of this session and spends no modeled time. The CLI can replay the browser's saved rescue session by name even when answers came from the fixed checklist. It recalculates the result from the input and readings, ignoring the previous diagnosis. Keep session files private if test names could identify a customer.

**Guarantee and limits.** Use 2–10 named histories, up to 120 probes and at most one incorrect live reading. Unknown historical outcomes allow either answer every time. The planner keeps all histories consistent with the evidence and the one-error limit. It minimizes the worst remaining *serial* cost until no two surviving cases have a known opposite outcome on an available test. It recomputes that bound after a test becomes unavailable. The displayed bound assumes no further outages. If several histories remain, the report lists each unresolved pair and the cheapest unavailable test that could separate it. A null value means there is no confirmed distinction even with all checks restored. New incidents, multiple errors and persistent environmental changes can give a misleading result. Do a full regression before releasing.

The solver tracks histories with zero or one disagreement. A known contradiction moves a history to the next group or removes it. Tests without both a known pass and a known fail have an answer that guarantees no progress. For each remaining test the solver considers both outcomes, adds its cost to the more expensive continuation and selects the lowest bound. Repeated states share a cached result until availability changes.

**Reproduce the comparison.** Run `node test-rescue.cjs`. An independent row-based search checks the minimax cost on 1,602 constructed tables, including all three-row, two-check partial histories under two cost schedules. The comparison also enumerates the cheapest fixed plan that gives every distinguishable pair three opposing observations. Two opposing readings can still leave both cases plausible after one error. The adaptive plan reduces the bound on 283 tables and ties on 1,319, including 450 where neither approach can separate any pair. The sum of modeled costs is 29,139 versus 35,804 ms. These generated costs do not forecast CI runtime.

For the integration test, run `node test-node-capture.cjs` with Node 24. It records nine real test runs over eight deliberately different scheduler configurations. For each configuration it replays a clean path and injects a single wrong outcome at every position along that path. It repeats the exercise with the first suggested test disabled. The selected tests and path lengths can vary with observed durations.

### Capture a failing Node test run

When a retry passes, keeping only the last CI run can hide a real difference between two incidents. ProbePlan can read the test runner's ordered events directly. It stores the measured duration, outcome and nested name of each leaf check. A disagreement in repeat runs stays visible in the result and cannot count as a difference between cases.

**Try it offline.** Select **Triage → Try repeated Node.js runs**. A clean build passed and then failed the replay check. An expired session skipped lookup. Compare the two tables to see which checks still separate the three histories. The sample selects renew and open, with a combined cost of 10 ms out of 27 ms. Mark renew **Pass** and open **Fail** to isolate the missing-session history. The demo times are illustrative.

**Use your own suite.** Use Node 24 in a CommonJS project. Put the downloaded `probeplan.js` beside your suite. If your project uses ES modules, save this file as `probeplan.cjs` and use that extension throughout. Start with a known good build, then repeat against a known incident using the same tests and environment. Keep the original CI exit status and normal test output. A failed test run should still fail CI.

~~~sh
node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=./probeplan.js --test-reporter-destination=first.json suite.test.cjs
~~~

Change the destination to `retry.json` for the clean rerun and `fault.json` for the incident. Use one history label per known condition, repeating it for independent attempts.

~~~sh
node probeplan.js --collect clean=first.json clean=retry.json broken=fault.json > history.json
node probeplan.js history.json --partial
~~~

Paste the contents of history.json into **Triage** for an interactive investigation. To use the CLI instead, append observed results in the printed check order, for example `--partial=PF` for two checks. Use `?` for a test you have not rerun. Confirm a candidate with a full run. The tool compares known histories and cannot establish causation.

- Each check needs a unique, consistent name across files. Nested labels join with ` > `. Use static names without that delimiter or private values. Never publish reports containing sensitive test titles. ProbePlan does not run commands from history files.
- Skips and todos provide no reading. A missing reading leaves both outcomes possible. Opposite readings for the same check under the same label also leave it unknown, even if one result is more frequent. Rename changed tests or start a new history if the meaning changed.
- ProbePlan ignores suite summaries, parent tests and infrastructure failures. Check the original job log separately for setup errors. A truncated stream cannot produce a complete report. Use ordinary leaf tests with assertions inside the leaf body. A single observation cannot establish repeatability.
- Each duration is rounded up to whole milliseconds with a minimum of one. Costs use the upper median over completed readings. Setup, parallelism, cold starts and contention can make elapsed time quite different. Use the reported costs to compare serial plans only.
- Limits are 2–80 reports, 2–40 histories and 120 unique checks. Each input report must be at most 200 KB. The web form accepts up to 100,000 characters. Use the CLI for larger histories.
- Run `node test-node-capture.cjs` on Node 24 to reproduce the example pipeline. The test launches nine Node test runs against generated ShardShift configurations. Some fail as intended. It checks all 63 dispatch outcomes, captures 18 skipped or pending results and one conflicting observation, then replays all eight configurations through the CLI. All 28 pairs remain distinguishable. The replay uses constructed faults and real runner events.


### Recover evidence from incomplete CI histories

A job is cancelled after its first failure. Its test log mentions a broken
schema but says nothing about the cache check. Recording that omission as
a pass could rule out the actual cause during the next incident.

Open [Triage](https://39-null.github.io/probeplan-lab/#triage), choose
**Try a history with skipped checks**, and mark **Fail, Fail, Pass**.
Both the migration and stale seed histories fit. Their stored patterns
are `F?P` and `?FP`. One is missing a cache result and the other a
schema result. Reopen those logs before choosing a cause. To run the
same example offline, use

```sh
node probeplan.js --partial
node probeplan.js --partial=FFP
node probeplan.js partial.json --partial
```

Copy the example JSON to a file to adapt it. With your own data, use
the `selected` array in the JSON output as the reading order. A question
mark in a reading means the check has yet to run. The browser buttons
can also be used in any order. **Save JSON** captures the plan, pair
witnesses, readings and compatible cases.

The explicit format has a list of cases, a list of named probes with
positive integer costs in milliseconds, and up to 20,000 result rows.

```json
{
  "cases": ["green", "migration", "seed"],
  "probes": [{"name": "schema", "ms": 20}],
  "results": [
    {"case": "green", "probe": "schema", "outcome": "pass"},
    {"case": "migration", "probe": "schema", "outcome": "fail"},
    {"case": "seed", "probe": "schema", "outcome": "skip"}
  ]
}
```

Here, a live failure leaves both migration and seed possible. A live
pass leaves green and seed possible. Missing and skipped entries give
no evidence. Identical terminal readings count once. Conflicting
readings stop the import. Keep the legacy `fails` format for fully
observed histories only. The one-error mode requires a complete history.

**What the guarantee covers.** A pair of histories can be separated
with certainty if some test has two recorded, opposite results. The
planner covers every such pair while minimizing serial cost. Each chosen
test has a pair that would lose its distinction without that test.
When search hits its node limit, the returned plan still preserves
these pairs but may cost more than the minimum. The next-check hint
uses guaranteed eliminations per millisecond and is a heuristic.
It stops when no guaranteed split remains. Unknowns may leave extra
candidates. Running additional checks can still be informative. A new
incident, a flaky result or incorrect historical labels can invalidate
a match. Always confirm with a full run.

**Reproduce the comparison.** Run `node test-partial.cjs` and
`node test-partial-ci.cjs`. The first compares against exhaustive subset
search on all 729 three-case, two-check matrices, 1,024 seeded examples
and one nontransitive compatibility example. The second runs 56 actual
ShardShift dispatch audits on constructed configurations. It simulates
512 missing-report patterns with a fixed seed. Of 28,672 report cells,
7,158 are withheld. Treating omissions as passes excludes the true
configuration in 961 of 4,096 replays. The explicit import retains it in
all 4,096, including 3,815 unique matches. Discarding every incomplete
column retains only 5,088 confirmed pair distinctions across all
histories. The new plans retain 13,804. Costs are an illustrative 50 ms
per test. These are simulated missing reports, with no claim about
production failure rates or wall-clock speed.

### Work with complete deterministic histories

```sh
node probeplan.js --observe
node probeplan.js "--observe=?F?"
node probeplan.js --observe=FFF
node probeplan.js history.json --observe --json
```

Save the following as `history.json` to try a smaller failure history.

```json
{
  "cases": ["healthy", "cache", "clock"],
  "probes": [
    {"name": "read", "ms": 35, "fails": ["cache"]},
    {"name": "timestamp", "ms": 110, "fails": ["clock"]},
    {"name": "rebuild", "ms": 800, "fails": ["cache","clock"]}
  ]
}
```

Use 1–40 known cases and 1–120 probes. Include a healthy case if you want to distinguish a failure from a clean run. A case absent from a probe's failure list passes. Only use complete, deterministic histories. Cost limits match ShardShift. Both CLIs accept `-` to read JSON on stdin and exit with status 2 on invalid input.

The fixed planner covers every case pair that the full suite can separate. It explains what would be lost by dropping each selected probe. A bounded search returns either a certified minimum or a feasible plan. In the built-in example the fixed cost drops from 11,514 to 230 ms.

The adaptive planner accepts P, F or ? for each check **in fixed plan order**. In the built-in history, start with receipt count. If it fails, record `?F?` and run clock skew next. A pass leaves two indistinguishable causes. A failure points to a lost retry. `FFF` has no historical match. A new fault can also imitate an old one, so keep full regression checks before release.

With up to 12 remaining signatures the adaptive search minimizes expected cost among the selected checks under a uniform prior on compatible named cases. Larger sets use a greedy split. The fixed search has the same 30,000-node budget in both interfaces. Cases with identical signatures remain together.

## Export a decision tree with a time limit

The cheapest fixed diagnostic suite can omit a test that is useful on a single branch. With up to **10 distinct histories**, open **Compare an all-probe decision tree** on the [triage page](https://39-null.github.io/probeplan-lab/#triage), or run the following commands.

```sh
node probeplan.js history.json --policy > policy.json
node probeplan.js history.json --budget=4 --json
node probeplan.js --self-test
node test-policy.cjs
```

The tree starts with no observations. Its children are named `pass` and `fail`. Run the indicated probe, take the matching branch and repeat until a leaf lists the compatible cases. If the incident might be new or the tests are flaky, collect a full regression trace before acting. The tree only models complete, deterministic histories. It cannot identify unrecorded causes.

Try this four-case history.

```json
{
  "cases": ["0","1","2","3"],
  "probes": [
    {"name":"A","ms":10,"fails":["0","1"]},
    {"name":"B","ms":10,"fails":["0","2"]},
    {"name":"C","ms":6,"fails":["0"]}
  ]
}
```

The minimum fixed plan uses A and B. Even when chosen adaptively they cost 20 ms for every case. The exported tree starts with A. A failure leaves cases 0 and 1, so the cheaper C suffices. A pass leaves 2 and 3, so B is still necessary. With equal frequencies the mean drops to **18 ms**, the maximum stays at **20 ms**.

The planner limits the longest path to the worst cost of the selected-test adaptive strategy. For each subset of compatible histories it keeps only trees whose total cost improves on all alternatives with shorter maximum paths. Combining these lists by a shared child time limit gives the exact minimum mean under the cap. Ties favor smaller maximum cost. Each named case contributes one unit of weight, including cases that share a signature. The exported `tradeoffs` contain expected and worst costs. The solver independently traverses the tree for every case to check times and complete leaf membership.

Use `--budget=0` through `--budget=200000` to limit the **fixed** search. Each complete candidate is pruned before becoming the incumbent, even if the next node reaches the cap. A necessary-test witness does not prove minimum cost. The `optimal` flag reports that separately.

On 1,000 synthetic histories (4,884 named cases), 258 had lower expected cost with all probes and 128 had a lower worst cost. No history had a higher value for either metric. The mean of the per-history averages fell from 25.20106 to 23.58168 ms. Tests compared all tradeoffs with exhaustive trees on 320 histories.

Run `node test-policy.cjs path/to/previous/probeplan.js` with a trusted copy of [the previous module](https://github.com/39-Null/probeplan-lab/blob/56d0af60cca2aca30088f2d1787503fcc5d04a55/probeplan.js) to include 4,009 budget comparisons. The earlier version threw four redundant-probe errors. This version produced a valid plan on each input. The 4,005 previously successful plans had equal or lower cost after the change.


## Reproduce the checks

```sh
node shardshift.js --self-test
node test-shards.cjs
node check.cjs
node verify.cjs
node probeplan.js --self-test
node test-policy.cjs
node test-shard-audit.cjs
node test-setup.cjs
node test-site.cjs
```

| Check | Offline result |
| --- | --- |
| Small schedules | 2,000 full-budget runs matched enumeration of 130,475 legal assignments |
| Matrix replay | 8,001 plans checked, 6,888 certified, 1,113 reached the node limit |
| Scheduler input and CLI | 57 invalid inputs and 15 command-line scenarios checked |
| Fixed diagnostic plans | 600 exhaustive comparisons, 600 capped plans and 8 fixed checks passed |
| Adaptive triage | 1,408 trajectories on 221 inputs, with 201 independent exact comparisons |

`test-site.cjs` uses a simulated document and reads the real site scripts. It checks 31 CLI comparisons and 10 downloads, including the constrained and unrestricted schedules. It does not test layout or browser-specific behavior.

`verify.cjs` writes the adaptive test summary to `validation.json`. These results describe synthetic tests, with no estimate of real CI time savings. Use an anonymized history and compare against your measured workload.

MIT license · DeltaWeave

## Diagnose a build with one unreliable result

A single intermittent failure can rule out the actual cause in the fixed checklist. Use the [separate diagnostic panel](https://39-null.github.io/probeplan-lab/#triage) when you trust the historical signatures but one result from the **current** build may be wrong. Open **Check for one unreliable reading**. Start fresh, or copy the marked results above once. Each click records a new run of the test the panel names, including repeats. Undo removes the last reading. Saving this session includes your input and observations, so keep it private.

```sh
node probeplan.js --guard
node probeplan.js --guard=F
node probeplan.js --guard=FP
node probeplan.js history.json --guard
```

With the built-in history the first test is **cache read**, costing 35 ms. The full diagnostic session is bounded by 510 ms. Append P or F after running each recommended test. The sequence is in *recommendation* order. The ordinary `--observe` command uses fixed plan order, which may be different. To continue from an arbitrary set of observations, pass an ordered array of up to 120 readings to the Node API.

```js
const {oneErrorPlanner, sample} = require('./probeplan.js');
const planner = oneErrorPlanner(sample);
const observations = [{probe:'cache read', outcome:'F'}];
const result = planner.step(observations);
console.log(result.next, result.possible);
```

**Read the result.** For each group of cases, `conflictAt` is the 1-based position of the one result that disagrees with that group, or null. A mismatch is a possible explanation, not proof of a flaky test. Use `worstRemainingMs` as a ceiling on further test costs if you follow the recommendations. `afterPassMs` and `afterFailMs` exclude the next test itself. These values use the costs in the history, excluding planner overhead and queueing.

| Status | What to do |
| --- | --- |
| test | Reset the test environment for this build, run the named test and record its result. |
| identified | One historical signature remains. Its named cases may still be indistinguishable. Confirm on a clean build. |
| inconsistent | No group explains the supplied log within one error. Stop and run the full suite. |

The fault must stay fixed. A missing case, a drift in timings, repeatable flakiness or multiple incorrect readings can invalidate the answer. Use this to investigate a problem. Keep normal release checks.

### Prefer shorter clean runs

Open **Check for one unreliable reading** and choose **Prefer shorter clean runs**. Switch back with **Use original tie order**. Switching keeps the test names and readings already recorded, including results copied from the checklist. The next recommended test may change. The browser's saved session includes the new mode under `result.tieBreak` when it is active.

```sh
node probeplan.js --guard-fast
node probeplan.js --guard-fast=P
node probeplan.js history.json --guard-fast
node test-clean.cjs
```

The built-in example now begins with **receipt count**. Both modes allow at most 510 ms for the whole session. For six equally likely incidents and no mistakes, the average drops from 371.67 to 368.33 ms. Keep the same flag when appending P and F because short transcripts omit the test names. For named logs, use `oneErrorPlanner(history, {preferClean:true}).step(readings)`. A log can describe a different test order.

Both modes minimize the longest possible continuation after every reading, even when resuming from a log. In the new mode, ties go to the strategy with the lowest mean remaining cost when tests report truthfully. Every named case with no contradiction gets equal weight, including cases with identical signatures. If every remaining case has one contradiction, they have all used their error allowance and the mean covers those cases. A branch reachable only through a new error contributes to the worst-case limit and contributes zero to the clean mean. These assumptions explain the calculation. They do not estimate your incident frequencies.

| Matched inputs | Histories with a smaller clean mean | Original clean mean | New clean mean |
| --- | ---: | ---: | ---: |
| 1,000 seeded synthetic histories | 692 | 696.19 ms | 681.69 ms |
| 56 dispatch audits, priced at 50 ms each | 1 of 1 | 250 ms | 200 ms |
| Same audits with 160 sets of illustrative costs | 20 | 212.50 ms | 210 ms |

Means in this table are pooled across named cases. The other histories tied. The audit example still allows at most 300 ms after a single bad reading. An independent counter-based solver checks 14,502 states. The replay covers 7,812 clean paths and 37,665 single-error paths. To compare against an older copy, supply its path as the argument to `node test-clean.cjs`. By default it compares both modes in the current release. All costs are modeled serial durations.

### Why the bound holds

Group cases with identical full signatures. For up to ten groups, the planner tracks which have never disagreed and which have disagreed once. On each observation a first conflict moves a group into the second set. A second conflict removes it. The remaining possibilities depend only on these sets. The best worst-case cost is the minimum over tests of test cost plus the larger cost of the two resulting states. A test that agrees across all remaining groups would leave one branch unchanged and cannot improve the guarantee. Every other test decreases twice the number of untouched groups plus the number of groups with one disagreement. This limits a fresh session to 19 readings. There are at most 3¹⁰ states. The ordinary planner is still available for larger histories.

### Offline checks

```sh
node test-guard-optimal.cjs
node test-guard-ci.cjs
node test-site.cjs
```

A separate search tracks disagreements per named case and asks whether any strategy can meet a deadline. For 37,288 states it accepts the reported limit and rejects a limit 1 ms smaller. Replay covers 2,147 clean and 6,700 single-error paths. Additional checks cover histories with indistinguishable cases and logs that contradict every case.

The integration test runs 56 actual ShardShift audits. It generates seven dispatch matrices and eight possible configurations, including a clean one. A faulty configuration accidentally restricts one job to Linux. Each audit is priced at an illustrative 50 ms. For each case the test enumerates a clean run and a flipped answer at every possible position along the clean path. Strategies use different numbers of probes, so their path counts differ.

| Strategy | Wrong diagnoses / paths | Mean clean cost | Worst cost |
| --- | ---: | ---: | ---: |
| Ordinary tree | 24 / 32 | 150 ms | 150 ms |
| Check twice, break ties with a third reading, stop repeating after a disagreement | 0 / 56 | 300 ms | 350 ms |
| One-error planner | 0 / 48 | 250 ms | 300 ms |

The ordinary tree is cheaper when results are reliable. The other two tolerate one error. These are constructed configuration mistakes and modeled costs. The comparison does not estimate real incident rates or CI latency.
