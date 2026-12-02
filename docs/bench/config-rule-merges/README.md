# Avoid repeated copies of accumulated rule options

Baseline: 0.0.13 (`bfe07e0`). Node 24.22.3, Rust 1.96.0, compiler
`c21a36ef`, Linux x64, AMD EPYC 9R14, 16 logical CPUs, 123 GiB RAM.

## Hotspot and change

Profiles of actual consumer linting showed repeated `structuredClone` calls
and rule-option normalization during flat-config merging. Each matching
config entry copied every accumulated rule, even when it added no rules.

The host now retains normalized intermediate settings and asks ESLint to
merge incoming rules with the settings they override. Unchanged rules do
not need another deep copy at each step. A final copy isolates each resolved
configuration before ESLint applies rule defaults. Matching, non-rule
mergers, validation, severity-only inheritance, and rule implementation
lookup remain delegated to the consumer's ESLint. No dependency or native
ABI changes.

Differential tests compare resolved configs and errors with ESLint across
severity overrides, defaults, nested mutation isolation, matched and
unmatched invalid options, option getters, inherited and non-enumerable
settings, and reconstruction after config scoping.

## Actual consumer lint runs

Two complete private workspaces use their actual flat config and enabled
JavaScript/native rules, declaration-based type services, quiet output, and
concurrency off. The same 0.0.13 native runtime, compiler, native rule library,
input files, and available declarations are used for both variants.

One untimed warmup per variant precedes seven alternating fresh-process
pairs per workspace. Profiling, compilation, formatting, and tests are
outside the timed passes. File coverage and complete diagnostic JSON must
match in every run. Existing findings produce exit code 1: 50 backend errors
and 35 frontend errors. This does not claim clean lint results.

The scoped declaration preflight stopped at an existing TS5069 configuration
error. Available declaration artifacts are held fixed; direct lint
validation does not establish a successful full CI rollout. Private source,
paths, rule IDs, and raw diagnostics/profiles are not published. The exact
private workloads cannot be reproduced without access to those sources.
[Sanitized samples](./consumer-workloads.json) include every measured value.

### Backend: 130 linted files

The consumer configuration selects all 130 candidate inputs (129 primary
inputs). The instrumented rule table has 270 rows, including 51 native Rust rules.

| Metric               | Before median | After median | Lower pairs / 7 |
| -------------------- | ------------: | -----------: | --------------: |
| CPU ms               |         7,260 |        6,780 |               7 |
| Wall ms              |         4,960 |        4,600 |               7 |
| Peak RSS MiB         |        719.92 |       720.95 |               4 |
| CPU utilization %    |        144.51 |       145.81 |               3 |
| Voluntary switches   |         9,092 |        9,076 |               4 |
| Involuntary switches |         3,912 |        4,724 |               3 |
| CPU PSI some ms      |         11.62 |         7.46 |               5 |
| CPU PSI full ms      |          2.68 |         2.19 |               6 |

### Frontend: 213 linted files

The consumer configuration selects 213 of 3,573 candidate inputs (3,569
primary inputs), excluding generated and ignored files. The instrumented
rule table has 387 rows, including 51 native Rust rules.

| Metric               | Before median | After median | Lower pairs / 7 |
| -------------------- | ------------: | -----------: | --------------: |
| CPU ms               |        12,850 |       12,060 |               7 |
| Wall ms              |         8,860 |        8,090 |               7 |
| Peak RSS MiB         |       1,183.1 |     1,182.16 |               4 |
| CPU utilization %    |        145.03 |       149.26 |               1 |
| Voluntary switches   |        16,559 |       16,460 |               5 |
| Involuntary switches |         7,284 |        4,408 |               3 |
| CPU PSI some ms      |         12.67 |        12.96 |               2 |
| CPU PSI full ms      |          4.88 |         5.74 |               2 |

The CPU and wall results apply to these workloads. Peak RSS and scheduling
pressure are reported separately; lower utilization or fewer context
switches alone do not establish less work or lower lock contention.

## Controlled CPU contention

The same two complete consumer lint invocations start concurrently, sharing
the same two logical CPUs through CPU affinity. Each variant has one untimed
warmup cohort followed by seven alternating pairs of fresh cohorts. Combined
CPU is the sum of both timed process trees; wall time spans launch through
completion of both. Each cohort lints the same 343 files. Complete diagnostics
and coverage remain identical for every invocation.
[All cohort samples](./contention.json).

| Metric                     | Before median | After median | Lower pairs / 7 |
| -------------------------- | ------------: | -----------: | --------------: |
| Combined CPU ms            |        19,440 |       18,180 |               7 |
| Cohort wall ms             |     12,466.53 |    11,849.52 |               7 |
| Combined CPU utilization % |        156.21 |       152.83 |               6 |
| Voluntary switches         |        21,548 |       21,634 |               2 |
| Involuntary switches       |        17,622 |       16,992 |               3 |
| CPU PSI some ms            |      3,485.67 |     3,366.29 |               5 |
| CPU PSI full ms            |          10.1 |         9.44 |               4 |
| Largest individual RSS MiB |      1,173.42 |     1,155.15 |               6 |

Median throughput is 27.51 → 28.95 files per second; 7/7 pairs are higher.

This measures completion under a shared CPU budget, not mutex wait time.
CPU utilization is CPU/wall, 100% per logical core. Context switches and
cgroup PSI indicate scheduling pressure; PSI includes other processes in
the cgroup. Individual maximum RSS is not combined concurrent peak memory.

## Profile attribution

[Allowlisted profile aggregates](./profiles.json) compare V8 sampled self time
in structured cloning, ESLint rule merging, and garbage collection. These
are single instrumented discovery snapshots. They do not supply the CPU or
wall-time improvements above, which come from uninstrumented paired runs.

| Instrumented metric, ms          | Backend before → after | Frontend before → after |
| -------------------------------- | ---------------------: | ----------------------: |
| V8 structuredClone self          |         272.12 → 31.13 |          554.61 → 67.19 |
| V8 ESLint rule merge self        |         143.18 → 14.10 |          327.32 → 26.16 |
| V8 garbage collection self       |        235.25 → 271.52 |         341.98 → 331.58 |
| File configuration phase elapsed |        674.24 → 322.38 |       1,465.47 → 674.98 |

Sampled self time covers Node's profiled thread; the phase timer measures
elapsed time. Garbage collection and peak RSS do not establish a memory win.

## Public complete-lint comparison

The public date-fns v4.1.0 workload uses the actual
`typescript-eslint/recommendedTypeChecked` rules and its full configured
source set. One untimed warmup per variant and seven alternating measured
pairs compare complete diagnostic JSON byte for byte.
[All paired samples](./interleaved.json).

| Metric               | Before median | After median | Lower pairs / 7 |
| -------------------- | ------------: | -----------: | --------------: |
| CPU ms               |         8,660 |        8,650 |               2 |
| Wall ms              |         6,420 |        6,390 |               5 |
| Peak RSS MiB         |        632.44 |       632.93 |               2 |
| CPU utilization %    |        135.09 |       134.74 |               3 |
| Voluntary switches   |         8,261 |        8,577 |               1 |
| Involuntary switches |         2,142 |        1,342 |               5 |
| CPU PSI some ms      |         12.01 |         9.91 |               5 |
| CPU PSI full ms      |          4.62 |         4.06 |               4 |

CPU improves in only two pairs, and RSS in two. These measurements do not
establish an improvement on this public workload.

## Full npm benchmark

[Before](./before.json), [after](./after.json): one warmup and five measured
samples per scenario, interleaved within each suite. The baseline suite was
collected before the candidate suite; use the alternating complete-lint
comparison above to assess drift. Native runtime, compiler, and standalone
artifacts remain fixed at 0.0.13.

| Scenario                              | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| ------------------------------------- | ----------------------: | ---------------------: | ---------------------------: |
| typescript-eslint / eslint            |           5,930 → 5,930 |        10,630 → 10,740 |            995.29 → 1,010.06 |
| typescript-eslint / lintrs            |           8,590 → 8,690 |        11,030 → 11,150 |              528.66 → 525.53 |
| typescript-eslint / lintrs-in-process |           6,320 → 6,400 |          8,460 → 8,570 |              626.29 → 626.31 |
| custom-typed-rule / eslint-js         |           4,260 → 4,240 |          8,060 → 8,070 |              945.96 → 963.51 |
| custom-typed-rule / lintrs-js         |           1,580 → 1,590 |          2,300 → 2,340 |              400.44 → 401.59 |
| custom-typed-rule / lintrs-rust       |               950 → 970 |          1,410 → 1,400 |              308.93 → 310.56 |

The JSON includes CPU utilization, voluntary/involuntary switches, CPU PSI,
and diagnostic parity against ESLint for all six scenarios. The public
fixture has far fewer config layers than the private consumers; its result
must be assessed independently.

The full npm benchmark does not establish a gain. Stock in-process CPU and
wall medians increase 1.3%, while the paired comparison above is mixed.
Stock rules retain exact ESLint diagnostic parity (581 messages); the
custom rule retains seven existing extra findings (362 versus 355).

## Reproduce

Save before/after host snapshots. Build the 0.0.13 native layout once and
copy its standalone binary outside that layout. Run builds and tests before
timing. Preserve the consumer's actual lint flags, environment, native rule
artifact, declaration inputs, and concurrency.

The generic comparison command runs from the consumer's directory and
accepts its real lint arguments after `--`. It preserves rule and type
service settings from the caller's environment, disables profiling, forces
JSON output, and checks complete diagnostics and selected file coverage.
It records counts, digests, and resource measurements without source paths
or raw diagnostics in the report.

```sh
RUNS=7 LINTRS_TYPED_NATIVE=1 node /path/to/lintrs/bench/compare.mjs \
  --before /path/to/before/host --after /path/to/after/host \
  --native /path/to/fixed-native --out /tmp/consumer-comparison.json \
  -- -c eslint.config.mjs --concurrency off --quiet src
```

For the public workloads, run from the tool repository:

```sh
RUNS=7 node docs/bench/numeric-node-ranges/compare-hosts.mjs \
  bench/.work/before/host bench/.work/after/host target/fixed-native /tmp/lint.json
RUNS=5 npm run bench -- --host bench/.work/before/host \
  --native target/fixed-native --binary target/standalone/lintrs --out /tmp/before.json
RUNS=5 npm run bench -- --host bench/.work/after/host \
  --native target/fixed-native --binary target/standalone/lintrs --out /tmp/after.json
```

For a contention comparison, launch the same two consumer invocations with
the same two-CPU affinity mask, wait for both, and alternate before/after
cohorts. Sum process CPU and record cohort completion time; keep independent
per-process output and coverage checks.
