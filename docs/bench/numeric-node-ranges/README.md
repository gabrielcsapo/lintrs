# Numeric keys for typed node-map ranges

Measured December 1, 2026 on Linux x64, AMD EPYC 9R14, 16 available CPUs,
123 GiB RAM, Node 24.22.3, Rust 1.96.0. Parent: `83ebac7` (0.0.11),
compiler revision `c21a36ef`. Inputs are public or generated fixtures.

## Change and profiling lead

Mapping ESTree nodes to compiler nodes previously allocated a `"start:end"`
string for every indexed range and lookup. Offsets below 2²⁶ now use
`start * 2²⁶ + end`: two integer offsets fit exactly within JavaScript's
53-bit integer precision. Larger, negative, and non-integer offsets retain
string keys. Both offsets remain in the key, preserving constant-time range
lookup even when a long expression chain shares one start position.

Node-kind disambiguation, duplicate detection, export/default aliases,
source-file aliases, and forward/reverse identities retain their behavior.

A fresh typed date-fns profile identified node-map construction and lookups
alongside wrapping and native conversion. The
[aggregate profile](./profile.json) includes CPU sample counts and adapter
totals without absolute checkout paths. Instrumentation
adds overhead; these observations select targets rather than estimate gains.

## Isolated node-map workload

Seven alternating rounds use fresh Node processes with one fixed 0.0.11
native layout. Each process generates 256 exported, documented declarations,
parses them through the actual pinned SDK, and parses ESTree with the
installed typescript-eslint parser. Parsing and SDK materialization precede
timing. After 20 warmups, it builds 1,000 node maps and resolves all 256
identifiers in each map, asserting their names. All digests match.
[Raw samples](./node-maps.json):

| Metric              |     Parent median (range) |  Candidate median (range) | Change |
| ------------------- | ------------------------: | ------------------------: | -----: |
| CPU ms              |       906.9 (889.0–918.8) |       743.5 (739.8–748.3) | −18.0% |
| Wall ms             |       868.0 (850.1–880.0) |       706.4 (702.0–710.8) | −18.6% |
| Retained heap bytes | 232,424 (232,424–232,504) | 200,664 (200,632–200,744) | −13.7% |

CPU and wall time improve in all seven paired rounds. Retained heap is the
heap-used difference after explicit GC around one live node map, after the
timed loop; it measures this fixture's map footprint, not process peak RSS.
The workload repeatedly exercises warm SDK nodes and is not a whole-lint
speedup estimate.

## Alternating complete lint runs

Seven timed rounds follow one warmup per variant, alternating order each
round. Both use the fixed release binary and binding; only the saved host
changes. The public date-fns v4.1.0 workload contains 1,228 files at commit
`313b902b9a72c64501074db9bc2b9897d2db5140`, with
`recommendedTypeChecked`. Every complete JSON diagnostic output has the
same SHA-256 digest, including warmups. [Raw samples](./interleaved.json):

| Metric               | Parent median (range) | Candidate median (range) |
| -------------------- | --------------------: | -----------------------: |
| CPU ms               |   8,720 (8,510–8,810) |      8,640 (8,510–8,760) |
| Wall ms              |   6,510 (6,430–6,550) |      6,460 (6,410–6,600) |
| Peak RSS MiB         |   628.7 (591.5–643.3) |      601.4 (583.1–629.8) |
| CPU utilization      |  134.1% (129.9–135.7) |     133.3% (130.2–135.4) |
| Involuntary switches |   1,476 (1,076–4,956) |      2,916 (1,475–3,864) |
| Voluntary switches   |   8,378 (8,256–8,765) |      8,247 (7,994–8,321) |
| CPU PSI some ms      |  6.921 (5.964–10.272) |     8.585 (5.461–23.502) |
| CPU PSI full ms      |   3.873 (2.822–5.606) |      4.645 (3.401–5.121) |

CPU improves in four of seven pairs and wall time in five. Overlapping
ranges and mixed pairwise results leave whole-linter CPU, wall time, and
RSS improvements inconclusive. CPU utilization is CPU divided by elapsed
time, with 100% per core. Context switches and cgroup CPU PSI are contention
indicators, not direct lock-wait measurements; PSI also includes other
processes in the cgroup. These results do not demonstrate lower contention.

## Complete npm benchmark

One warmup and five timed samples per scenario, interleaved within suites.
The parent pass preceded the candidate pass. Native libraries and the
standalone binary are fixed; the candidate's saved host contains only this
range-key change. The revision field in benchmark JSON describes the working
checkout; the saved code described here determines the measured variants.
[Before](./before.json), [after](./after.json):

| Scenario              | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| --------------------- | ----------------------: | ---------------------: | ---------------------------: |
| Stock ESLint control  |           5,940 → 6,010 |        10,560 → 10,640 |            1,003.6 → 1,030.9 |
| Stock child transport |           8,660 → 8,620 |        11,150 → 10,960 |                527.4 → 527.4 |
| Stock in process      |           6,470 → 6,420 |          8,670 → 8,660 |                627.6 → 628.6 |
| Custom ESLint control |           4,250 → 4,310 |          8,000 → 8,070 |                929.5 → 943.5 |
| Custom JS in process  |           1,590 → 1,570 |          2,370 → 2,310 |                397.6 → 398.0 |
| Custom Rust control   |               950 → 960 |          1,490 → 1,420 |                309.9 → 308.3 |

The stock in-process CPU median changes by −0.1%, RSS by +0.2%, and
wall time by −0.8%. These full-run results do not establish an overall
speed or memory benefit. Stock diagnostics match ESLint exactly in both
passes (581 messages). The custom suite retains its seven existing extra
findings (362 versus 355), with no message-text differences.

Stock in-process utilization is 133.8% → 134.5%; voluntary/involuntary
switch medians are 8,116/1,944 → 8,482/2,489, with CPU PSI some/full
9.444/4.934 → 11.212/4.218 ms. Custom JS utilization is 148.4% → 145.3%,
switches 6,246/1,337 → 5,416/982, and PSI 4.000/1.463 → 4.224/1.553 ms.
Ranges overlap and do not establish reduced contention.

## Reproduce

Save the parent's `host/` and the candidate's `host/` under ignored
`bench/.work`, and build one fixed native layout from 0.0.11:

```sh
npm run build:native -- --out target/fixed-native
node docs/bench/numeric-node-ranges/compare-maps.mjs \
  bench/.work/before/host bench/.work/after/host target/fixed-native \
  /tmp/node-maps.json
RUNS=7 node docs/bench/numeric-node-ranges/compare-hosts.mjs \
  bench/.work/before/host bench/.work/after/host target/fixed-native \
  /tmp/interleaved.json
```

Run compilation, tests, and other benchmarks outside timed passes.

For the full benchmark, place a copy of the fixed standalone binary outside
the native layout, preventing adjacent binding discovery from changing the
child-transport scenario:

```sh
RUNS=5 npm run bench -- --host bench/.work/before/host \
  --native target/fixed-native --binary target/standalone/lintrs --out /tmp/before.json
RUNS=5 npm run bench -- --host bench/.work/after/host \
  --native target/fixed-native --binary target/standalone/lintrs --out /tmp/after.json
```

## Verification

Focused node-map and eager typed-checker/batching tests: 20 passed, two
lazy-only cases skipped. Lazy typed-checker/batching tests: 16 passed,
zero skipped. Tests cover range ambiguity and aliases, large-offset and
fractional fallback collisions, compiler-node identity, and diagnostic
parity across typed syntax and query batching. The full-lint comparison
also asserts identical complete diagnostic bytes for all 16 processes.

`npm run format:check`, explicit Prettier checks for the benchmark drivers,
and `git diff --check` pass. The native code and dependencies are unchanged.
