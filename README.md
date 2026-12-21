# ProbePlan CI lab

[Split a test run with ShardShift](https://39-null.github.io/probeplan-lab/#schedule) · [Investigate a failure with ProbePlan](https://39-null.github.io/probeplan-lab/#triage)

Two small tools for different moments in a build. Use ShardShift to dispatch **every** check. After a failure, use ProbePlan to decide which diagnostic check to rerun first.

Open `index.html` in a modern browser or run the commands below with Node.js 18+. No installation or network connection is necessary after downloading the files. Both interfaces run the same solvers. All examples use synthetic durations in milliseconds. The tools plan work and never run commands named in the input.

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
* Rotation assigns job number i (starting at zero) to position i modulo the number of eligible runners, in declared runner order. Two greedy passes try to improve on that baseline. The search tries restricted jobs first and prunes branches that cannot finish earlier.
* Every subset of machines must carry all work restricted to it, including at least one setup for each required fixture. Those capacity bounds and the longest single job give a lower bound. A complete search can prove a larger minimum. The default search cap is 35,000 nodes. The CLI accepts 0–150,000. At the cap the incumbent stays usable. The solver independently replays every assignment before returning it.
* The built-in nine-job example takes 3,890 ms under rotation and 2,445 ms under the optimal assignment. This assumes fixed costs and persistent fixtures. Queue time, dependencies, contention and flaky retries are outside the model.

## ProbePlan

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

## Reproduce the checks

```sh
node shardshift.js --self-test
node test-shards.cjs
node check.cjs
node verify.cjs
```

| Check | Offline result |
| --- | --- |
| Small schedules | 2,000 full-budget runs matched enumeration of 130,475 legal assignments |
| Matrix replay | 8,001 plans checked, 6,804 certified, 1,197 reached the node limit |
| Scheduler input and CLI | 57 invalid inputs and 15 command-line scenarios checked |
| Fixed diagnostic plans | 600 exhaustive comparisons, 600 capped plans and 8 fixed checks passed |
| Adaptive triage | 1,408 trajectories on 221 inputs, with 201 independent exact comparisons |

`verify.cjs` writes the adaptive test summary to `validation.json`. These results describe synthetic tests, with no estimate of real CI time savings. Use an anonymized history and compare against your measured workload.

MIT license · DeltaWeave
