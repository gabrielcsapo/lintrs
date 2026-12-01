# Attribute project teardown separately

Measured December 1, 2026 on Linux x64, AMD EPYC 9R14, 16 available CPUs,
Node 24.22.3. This change improves profiling attribution. It makes no
CPU, memory, wall-time, or contention improvement claim.

## Change and motivating profile

Snapshot disposal used to appear as an `Outside rules` checker request.
With shared worker sessions, the main thread's final owner close was
unattributed. Both now contribute to `Project release` in `TIMING` and
`LINTRS_TYPE_PROFILE`. Cleanup still happens synchronously at the same
point, including final owner cleanup after worker termination. No project
lifetime, compiler-thread default, or query behavior changes.

A real 44-file scope from a private TypeScript workspace builds a
much larger TypeScript project than the lint input selection alone suggests.
A V8 CPU profile showed substantial time in snapshot creation and release.
A separate native sampling profile pointed toward project loading,
resolution, binding, and allocation as follow-up leads. Sampling overhead
and incomplete system-library symbols prevent precise cost attribution
from that native profile. Neither instrumented run is benchmark evidence.

For the attribution check, the consumer configuration and pinned v0.0.9
native runtime/SDK are fixed at one consumer revision. The
baseline host is `c3b85e1`; the candidate adds only this phase labeling.
One fresh CLI process per host runs with `--concurrency off`, `TIMING=all`,
and `LINTRS_TYPE_PROFILE`. No warmup or statistical comparison is intended.
Both exit successfully with identical diagnostic and selected-file coverage
SHA-256 digests. [Aggregate profile](./attribution.json):

| Measurement        | Before ms | After ms |
| ------------------ | --------: | -------: |
| Project build      |   5,318.6 |  5,101.3 |
| Configuration load |   2,545.8 |  2,821.3 |
| Rules, total       |     459.9 |    455.8 |
| Outside rules      |   2,067.0 |   absent |
| Project release    |    absent |  2,079.5 |
| Lint wall time     |  11,591.9 | 11,517.4 |

The single `release` request moves into the named phase; its cost remains
part of wall time. This reveals a teardown optimization opportunity rather
than an additional two-second saving. In shared-session runs, worker
disposal releases a view, while final owner close performs retained cleanup.
The latter contributes to the phase's own time, without a checker request.

A newer consumer revision could not run this scope: configuration loading
failed because one of its custom rules had no Lintrs implementation
registered. The valid results above use the earlier
working revision. No repository-wide lint was run. Private source,
diagnostics, and full profiles are not included here.

## Rejected compiler-thread limit

The compiler's worker pool honors `RAYON_NUM_THREADS`; absent an override,
it uses up to 32 available CPUs (16 on this runner). An exploratory sweep
on the same consumer scope, pinned native runtime, and fixed `c3b85e1` host
tried default, 4, 8, 2, then 1 thread. Each gets one fresh unprofiled CLI
run, with no warmup. Diagnostic hashes match across all five runs. Coverage
hashes were not compared in this sweep.
[Raw samples](./compiler-thread-sweep.json):

| Compiler threads | Wall ms | CPU ms | Peak RSS MiB | Average CPU % | Involuntary switches | Voluntary switches | Cgroup some-pressure ms |
| ---------------- | ------: | -----: | -----------: | ------------: | -------------------: | -----------------: | ----------------------: |
| Default (16)     |  12,310 | 47,510 |      8,933.9 |         385.9 |               13,354 |             83,236 |                   357.7 |
| 4                |  16,840 | 44,400 |      8,879.3 |         263.7 |                  248 |             17,508 |                    10.8 |
| 8                |  13,370 | 45,580 |      8,837.8 |         340.9 |                  484 |             37,535 |                    21.0 |
| 2                |  25,900 | 43,690 |      8,856.0 |         168.7 |                  288 |             10,170 |                     8.7 |
| 1                |  40,230 | 42,320 |      8,861.0 |         105.2 |                  347 |              6,891 |                    10.3 |

Four threads used 6.5% less CPU but took 36.8% longer, with 0.6% less RSS.
Eight used 4.1% less CPU but took 8.6% longer. These single samples are
screening results, not confirmed effect estimates. The wall-time tradeoff
does not justify a blanket default change, so none is made. Context switches
are scheduler events, not wait duration; cgroup pressure also includes other
processes in that cgroup. Lower utilization alone is not an improvement.

To explore the same tradeoff on another workload, preserve its inputs and
configuration and vary only the compiler budget. The existing benchmark
helper records CPU work, utilization, RSS, switches, and readable Linux
cgroup pressure:

```sh
env -u RAYON_NUM_THREADS RUNS=5 npm run bench -- --out /tmp/default.json
RAYON_NUM_THREADS=4 RUNS=5 npm run bench -- --out /tmp/four.json
RAYON_NUM_THREADS=8 RUNS=5 npm run bench -- --out /tmp/eight.json
```

Alternate candidate order and repeat on the intended deployment workload
before changing a default. The date-fns benchmark is a separate workload
from the consumer sweep above.

## Full npm benchmark smoke check

The complete six-scenario benchmark ran once before and after, each with
one warmup and one timed sample per scenario. Profiling is off. Both passes
use the same native layout and standalone executable from the parent
[response-order change](../response-order/README.md); only the host differs.
The baseline pass completes before the candidate pass. These are smoke
checks, too few samples to establish an overhead change or speedup.
[before.json](./before.json), [after.json](./after.json):

| Scenario                     | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| ---------------------------- | ----------------------: | ---------------------: | ---------------------------: |
| Stock ESLint (control)       |           5,840 → 5,940 |        10,590 → 10,690 |            1,011.0 → 1,011.3 |
| Stock lintrs, child process  |           8,770 → 8,810 |        11,320 → 11,060 |                535.0 → 525.3 |
| Stock lintrs, in process     |           6,500 → 6,560 |          8,670 → 8,920 |                630.2 → 630.4 |
| Custom ESLint JS (control)   |           4,160 → 4,390 |          7,900 → 8,060 |                933.4 → 959.2 |
| Custom lintrs JS             |           1,590 → 1,580 |          2,360 → 2,450 |                399.5 → 398.9 |
| Custom lintrs Rust (control) |               940 → 940 |          1,390 → 1,380 |                310.1 → 307.6 |

Both stock lintrs transports retain 581 findings with no missing or extra
findings versus ESLint. The baseline pass has zero message-text differences;
the candidate pass has three differences in the rendered order of numeric
union members, retained in the JSON. Custom lintrs retains 362 findings
versus ESLint's 355, with the same seven existing inference differences.
An additional unprofiled before/after host comparison checks complete stock
lintrs output byte for byte; see [stock-parity.json](./stock-parity.json).

To repeat the smoke check, save the parent host under ignored `bench/.work`
and use the same native build for both commands:

```sh
RUNS=1 npm run bench -- --host bench/.work/variants/release-before/host --out /tmp/before.json
RUNS=1 npm run bench -- --out /tmp/after.json
```

Both saved JSON files report `c3b85e1+working-tree` because host snapshots and
measurements preceded the new commit. The pinned consumer attribution runs
above use its original native runtime instead of this locally rebuilt one.

## Verification

The targeted host checks cover timing output, profiler accounting, worker
sessions, and typed-project lifecycle. Timing regression assertions require
the named phase in both single-worker and concurrent output, and exactly one
`release` checker request in the single-worker JSON phase. The full host
suite was not run for this change.

- Eager/compact mode: 37 targeted checks passed.
- Lazy/adaptive mode: 19 targeted checks passed.
- The JSON timing regression fails on the parent host with `Project release
is timed` and passes on the candidate.
- Private-workspace attribution and coverage digests match; stock lintrs output also
  matches byte for byte between the two hosts.
