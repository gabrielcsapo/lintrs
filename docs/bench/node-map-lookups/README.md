# Reduce node-map lookup allocations

Measured December 2, 2026 on Linux x64, AMD EPYC 9R14, 16 available CPUs,
123 GiB RAM, Node 24.22.3, Rust 1.96.0. Parent: `bfe07e0` (0.0.13),
compiler revision `c21a36ef`. Inputs are public or generated fixtures.
This comparison is independent of the small-file range-key change.

## Change and profile

Uncached node-map lookups created fallback name arrays, resolved SDK kind
names repeatedly, and built temporary arrays solely to select one matching
node. Resolve each ESTree type's numeric kind list once per SDK enum and
count matching candidates directly. A module-level weak cache separates
different enum objects and holds only type names and numeric kind arrays;
it does not retain source files or node maps. SDK enum values are stable
for the lifetime of that enum.

Cached lookups now retrieve their forward-map value with one weak-map read.
Only successfully mapped nodes are cached. Missing and ambiguous mappings,
the exact ambiguity count, special aliases, and forward/reverse identities
retain their behavior.

The [fresh 0.0.13 profile](./profile.json) identifies node-map lookups
alongside wrapping and conversion. Instrumented CPU samples select this
target rather than estimate its effect.

## Focused node-map comparison

The [existing real-SDK driver](../numeric-node-ranges/compare-maps.mjs)
alternates seven rounds in fresh processes, builds a 256-declaration
fixture, and parses it with the pinned compiler SDK and typescript-eslint.
Parsing is outside timing. After 20 warmups, each sample builds 1,000 maps
and maps all 256 identifiers on each build. [Raw samples](./node-maps.json):

| Metric                  | Before median | After median |            Change |
| ----------------------- | ------------: | -----------: | ----------------: |
| CPU ms                  |         688.3 |        670.5 |             −2.6% |
| Wall ms                 |         649.4 |        634.8 |             −2.3% |
| Retained map heap bytes |       200,808 |      200,736 | unchanged (<0.1%) |

All seven paired rounds improve CPU and wall time; mapped-name digests
match. Heap is measured after GC with one map retained, following warmup;
it excludes the one-time SDK kind index. No process-memory saving is claimed.

## Cached lookups

The [cached-lookup driver](./cached.mjs) builds one map with the actual SDK
and ESTree parser, retains the identifier objects and their mapped nodes,
warms 2,560,000 lookups, then times 25,600,000 existing mappings. Setup,
identity assertions, and name hashing are outside timing. Each variant
runs in its own process in seven alternating rounds. This isolates the
forward-cache hit path from map construction and uncached kind matching.

| Metric  | Before median | After median | Change |
| ------- | ------------: | -----------: | -----: |
| CPU ms  |         441.7 |        254.6 | −42.4% |
| Wall ms |         441.6 |        254.5 | −42.4% |

All seven pairs improve both metrics and all mapped-name digests match.
These are repeated cache hits, not a prediction of whole-lint savings.
See the [raw samples](./cached.json).

## Complete lint and npm benchmark

The public workload is date-fns v4.1.0
(`313b902b9a72c64501074db9bc2b9897d2db5140`), 1,228 files,
`recommendedTypeChecked`. Native and standalone artifacts stay at 0.0.13;
only the saved host changes. The standalone copy is outside the native
layout to preserve child transport. Profiling, compilation, and tests run
outside timed comparisons.

Seven rounds alternate before/after order after one warmup each. All 16
complete diagnostic JSON outputs, including warmups, are byte-identical.
[Raw samples](./interleaved.json):

| Metric               | Before median (range) | After median (range) |
| -------------------- | --------------------: | -------------------: |
| CPU ms               |   8,670 (8,420–8,740) |  8,590 (8,520–8,620) |
| Wall ms              |   6,420 (6,310–6,620) |  6,310 (6,280–6,350) |
| Peak RSS MiB         |   632.8 (610.6–663.7) |  635.4 (604.7–638.2) |
| CPU utilization      |  134.5% (128.4–136.8) | 136.3% (134.5–136.8) |
| Involuntary switches |     1,721 (829–3,781) |    1,314 (923–3,009) |
| Voluntary switches   |   8,655 (8,300–9,301) |  8,564 (8,220–9,147) |
| CPU PSI some ms      |  7.274 (6.740–14.756) | 9.032 (5.017–11.187) |
| CPU PSI full ms      |   3.570 (2.994–5.847) |  3.683 (2.717–5.632) |

Wall improves in six pairs (median −1.7%), CPU in four, and RSS in four.
Overlapping ranges and mixed results leave whole-linter CPU, memory,
wall-time, and contention gains inconclusive. Utilization is CPU/wall,
100% per core. Context switches and cgroup PSI indicate scheduling
pressure, not lock waits; PSI includes other cgroup processes.

The complete five-run `npm run bench` comparison includes all six scenarios.
The [before](./before.json) and [after](./after.json) reports preserve samples,
ranges, diagnostics, CPU utilization, context switches, and cgroup PSI.
Medians below are before → after:

| Scenario                |       Wall ms |          CPU ms |    Peak RSS MiB |
| ----------------------- | ------------: | --------------: | --------------: |
| Stock ESLint            | 5,930 → 6,100 | 10,630 → 10,740 | 995.3 → 1,019.5 |
| Stock child transport   | 8,590 → 8,600 | 11,030 → 11,020 |   528.7 → 524.4 |
| Stock in-process        | 6,320 → 6,330 |   8,460 → 8,610 |   626.3 → 634.4 |
| Custom ESLint rules     | 4,260 → 4,230 |   8,060 → 8,070 |   946.0 → 934.7 |
| Custom JavaScript rules | 1,580 → 1,580 |   2,300 → 2,350 |   400.4 → 400.2 |
| Custom Rust rules       |     950 → 960 |   1,410 → 1,500 |   308.9 → 308.0 |

Stock in-process medians are CPU +1.8%, wall +0.2%, and RSS +1.3%;
overlapping ranges do not establish an overall improvement or regression.
Its CPU utilization is 133.9% → 135.6%, voluntary/involuntary switches
8,333/1,716 → 8,388/1,088, and PSI some/full 7.629/3.951 → 7.056/4.043 ms.
Custom JavaScript utilization is 144.9% → 147.8%, switches
5,851/980 → 5,690/867, and PSI 6.081/1.862 → 5.590/1.798 ms.
These mixed scheduling metrics do not establish reduced contention.

Both stock transports report the same 581 diagnostic locations as ESLint.
The after report contains three numeric-union member-order text differences
against ESLint, in both child and in-process transports; the direct
parent/candidate comparison above remains byte-identical. This isolates
the ESLint control's text ordering from the host change. Both custom
transports retain the existing seven extra findings (362 versus 355),
with no message-text differences.

## Reproduce

Save `host/` at both revisions. Build the fixed native layout at 0.0.13
with `npm run build:native -- --out target/fixed-native` and copy its
standalone executable outside the layout.

```sh
node docs/bench/numeric-node-ranges/compare-maps.mjs \
  bench/.work/before/host bench/.work/after/host target/fixed-native /tmp/maps.json
node docs/bench/node-map-lookups/cached.mjs \
  bench/.work/before/host bench/.work/after/host target/fixed-native /tmp/cached.json
RUNS=7 node docs/bench/numeric-node-ranges/compare-hosts.mjs \
  bench/.work/before/host bench/.work/after/host target/fixed-native /tmp/lint.json
RUNS=5 npm run bench -- --host bench/.work/before/host \
  --native target/fixed-native --binary target/standalone/lintrs --out /tmp/before.json
RUNS=5 npm run bench -- --host bench/.work/after/host \
  --native target/fixed-native --binary target/standalone/lintrs --out /tmp/after.json
```

## Verification

- Node-map and eager checker/batching integration: 21 passed, none skipped.
- Lazy checker/batching integration: 13 passed, none skipped.
- New coverage alternates distinct SDK enums with different numeric values,
  then reuses the first enum; each maps to the correct node. Existing tests
  cover shared ranges, multiple matching candidates, missing optional
  mappings, modifier/source-file aliases, and forward/reverse identity.
- Formatting and whitespace checks pass.

## Actual consumer lint validation

The component results above do not establish a whole-linter improvement.
Two complete private consumer workspaces were measured with their actual
flat config, JavaScript and native lint rules, declaration-based type
services, quiet output, and concurrency off. The runtime baseline is
0.0.13; only this candidate changes. Native consumer rules and available
declaration artifacts are identical between variants.

One untimed warmup per variant precedes seven alternating fresh-process
pairs. Builds, tests, and profiling are outside measured runs. File
coverage and complete diagnostic JSON match in every run. The backend
reports 50 existing errors and the frontend 35; exit code 1 is expected
for both variants. These measurements do not claim a clean lint run.

A scoped declaration preflight stopped at an existing TS5069 configuration
error. Direct linting uses the available declarations held fixed between
variants; this does not establish a successful full CI rollout. Private
sources, paths, rule names, and raw profiles are not published.
[Sanitized samples](./consumer-workloads.json) retain all measured values.

### Backend: 130 linted files (130 candidate inputs)

| Metric               | Before median | After median | Lower pairs / 7 |
| -------------------- | ------------: | -----------: | --------------: |
| CPU ms               |         7,070 |        7,040 |               2 |
| Wall ms              |         4,980 |        4,920 |               4 |
| Peak RSS MiB         |        720.07 |       720.42 |               3 |
| CPU utilization %    |        141.77 |       142.28 |               4 |
| Voluntary switches   |         9,212 |        8,990 |               5 |
| Involuntary switches |         3,816 |        4,165 |               2 |
| CPU PSI some ms      |          6.57 |         6.88 |               3 |
| CPU PSI full ms      |          2.54 |         2.49 |               4 |

### Frontend: 213 linted files (3573 candidate inputs)

| Metric               | Before median | After median | Lower pairs / 7 |
| -------------------- | ------------: | -----------: | --------------: |
| CPU ms               |        12,860 |       12,840 |               3 |
| Wall ms              |         8,890 |        8,850 |               5 |
| Peak RSS MiB         |      1,185.19 |     1,184.28 |               4 |
| CPU utilization %    |        144.33 |       145.08 |               1 |
| Voluntary switches   |        16,006 |       16,943 |               2 |
| Involuntary switches |        10,784 |        4,462 |               6 |
| CPU PSI some ms      |         18.05 |        12.61 |               5 |
| CPU PSI full ms      |          6.11 |         4.78 |               6 |

Small median changes have inconsistent paired directions. These results
do **not** establish a repeatable whole-linter CPU, memory, wall-time, or
contention improvement. CPU utilization is CPU/wall, 100% per core; lower
utilization is not independently evidence of less work. Context switches
and cgroup CPU PSI measure scheduling pressure rather than lock waits,
and PSI includes other processes in the cgroup.
