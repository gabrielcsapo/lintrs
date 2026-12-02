# Keep small node ranges in 30-bit keys

Measured December 2, 2026 on Linux x64, AMD EPYC 9R14, 16 available CPUs,
123 GiB RAM, Node 24.22.3, Rust 1.96.0. Parent: `bfe07e0` (0.0.13),
compiler revision `c21a36ef`. Inputs are public or generated fixtures.

## Change and profile

The existing numeric range index used two 26-bit offsets even for small
files. Those exact numbers usually require boxed numbers in V8. Files
shorter than 32,768 UTF-16 code units now pack two 15-bit offsets into a
30-bit key, within V8's immediate-integer range. Larger files retain the
26-bit stride. Each offset must be a nonnegative integer below the chosen
stride; unusual or larger ranges keep string keys, including synthetic
nodes whose offsets exceed their file's length.

Both coordinates remain in the key. Node-kind disambiguation, modifier
aliases, ambiguity errors, and forward/reverse identities retain their
behavior. The [fresh 0.0.13 profile](./profile.json) identifies adapter
wrapping, node-map work, and native conversion as remaining costs.
Instrumented timing and CPU samples identify targets rather than estimate
the effect of this change.

## Focused node-map comparison

The [existing driver](../numeric-node-ranges/compare-maps.mjs) alternates
seven rounds in fresh processes. It parses 256 documented exported
declarations through the real SDK and typescript-eslint before timing,
warms 20 map builds, then measures 1,000 builds and 256 identifier lookups
per build. Retained heap is the difference after explicit garbage collection
with one final map retained. [Raw samples](./node-maps.json):

| Metric                  |  Before |   After | Change |
| ----------------------- | ------: | ------: | -----: |
| CPU ms                  |   685.4 |   633.3 |  −7.6% |
| Wall ms                 |   647.2 |   595.1 |  −8.0% |
| Retained map heap bytes | 200,808 | 168,016 | −16.3% |

Every paired round improves all three metrics; all mapped-name digests match.
The fixture is below the small-file boundary, so these savings do not apply
to the unchanged wide-key path. Unit coverage exercises files immediately
below, at, and above the boundary, colliding low/high offsets, negative and
fractional offsets, and synthetic ranges outside the file.

## Alternating complete lint runs

Seven rounds after one warmup each alternate before/after order on date-fns
v4.1.0 (`313b902b9a72c64501074db9bc2b9897d2db5140`), 1,228 files,
`recommendedTypeChecked`. Only the saved host changes; the native layout
stays at 0.0.13. All 16 complete diagnostic JSON outputs are byte-identical.
[Raw samples](./interleaved.json):

| Metric               | Before median (range) | After median (range) |
| -------------------- | --------------------: | -------------------: |
| CPU ms               |   8,490 (8,390–8,650) |  8,550 (8,500–8,650) |
| Wall ms              |   6,350 (6,270–6,620) |  6,350 (6,290–6,620) |
| Peak RSS MiB         |   630.9 (592.7–632.7) |  631.9 (629.9–632.6) |
| CPU utilization      |  133.2% (128.2–134.8) | 134.6% (130.4–137.1) |
| Involuntary switches |   2,067 (1,038–4,302) |    1,403 (829–2,647) |
| Voluntary switches   |   8,349 (8,164–8,848) |  8,644 (8,223–9,122) |
| CPU PSI some ms      | 11.250 (5.459–16.175) | 7.591 (5.888–13.673) |
| CPU PSI full ms      |   3.454 (2.782–5.020) |  4.038 (3.205–5.855) |

CPU improves in two pairs, wall in four, and RSS in three. Involuntary
switches improve in six pairs, but full CPU pressure increases in six.
These measurements do not establish whole-linter CPU, memory, wall-time,
or contention improvements. Utilization is CPU/wall, 100% per core.
Context switches and cgroup PSI indicate scheduling pressure, not lock
waits; PSI includes other processes in the cgroup.

## Complete npm benchmark

One warmup and five timed samples per scenario, interleaved within each
suite. The before pass precedes the after pass. The saved host varies;
native and standalone artifacts remain fixed at 0.0.13. The standalone
copy is outside the native layout to preserve child transport.
[Before](./before.json), [after](./after.json).

| Scenario              | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| --------------------- | ----------------------: | ---------------------: | ---------------------------: |
| Stock ESLint control  |           5,930 → 5,900 |        10,630 → 10,550 |              995.3 → 1,003.9 |
| Stock child transport |           8,590 → 8,490 |        11,030 → 10,880 |                528.7 → 523.3 |
| Stock in process      |           6,320 → 6,320 |          8,460 → 8,580 |                626.3 → 630.8 |
| Custom ESLint control |           4,260 → 4,260 |          8,060 → 7,910 |                946.0 → 922.7 |
| Custom JS in process  |           1,580 → 1,550 |          2,300 → 2,310 |                400.4 → 394.2 |
| Custom Rust control   |               950 → 950 |          1,410 → 1,400 |                308.9 → 308.3 |

Stock in-process CPU increases 1.4% and RSS 0.7%; wall time is unchanged.
Ranges overlap, as in the alternating comparison. The child-transport CPU
median decreases 1.4%, but does not establish a consistent whole-linter win.
Stock retains exact ESLint parity (581 messages); the custom rule retains
seven existing extra findings (362 versus 355) and no message-text differences.

Stock in-process utilization is 133.9% → 136.6%, voluntary/involuntary
switch medians 8,333/1,716 → 8,411/937, and CPU PSI some/full
7.629/3.951 → 6.410/3.813 ms. Custom JS utilization is 144.9% → 149.0%,
switches 5,851/980 → 5,439/1,660, and PSI
6.081/1.862 → 5.660/1.384 ms. Mixed results and overlapping ranges do not
establish lower contention. RSS is the OS process high-water measure,
rather than summed process-tree memory.

## Reproduce

Save a copy of `host/` at each revision. Build 0.0.13 once with
`npm run build:native -- --out target/fixed-native`, and copy its standalone
binary outside that layout.

```sh
node docs/bench/numeric-node-ranges/compare-maps.mjs \
  bench/.work/before/host bench/.work/after/host target/fixed-native /tmp/maps.json
RUNS=7 node docs/bench/numeric-node-ranges/compare-hosts.mjs \
  bench/.work/before/host bench/.work/after/host target/fixed-native /tmp/lint.json
RUNS=5 npm run bench -- --host bench/.work/before/host \
  --native target/fixed-native --binary target/standalone/lintrs --out /tmp/before.json
RUNS=5 npm run bench -- --host bench/.work/after/host \
  --native target/fixed-native --binary target/standalone/lintrs --out /tmp/after.json
```

Keep profiling off and run compilation and tests outside timed passes.

## Verification

Node-map boundary and identity tests plus eager checker/batching integration:
22 passed. Lazy checker/batching integration: 13 passed, none skipped.
All focused map digests and complete lint diagnostics match. Formatting
and `git diff --check` pass. No dependency or native ABI changes.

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
| CPU ms               |         7,260 |        7,250 |               3 |
| Wall ms              |         4,970 |        4,940 |               4 |
| Peak RSS MiB         |        720.51 |       719.28 |               5 |
| CPU utilization %    |        145.67 |       146.75 |               2 |
| Voluntary switches   |         8,967 |        8,840 |               3 |
| Involuntary switches |         4,859 |        4,917 |               2 |
| CPU PSI some ms      |          10.8 |          9.9 |               3 |
| CPU PSI full ms      |           2.8 |         3.61 |               2 |

### Frontend: 213 linted files (3573 candidate inputs)

| Metric               | Before median | After median | Lower pairs / 7 |
| -------------------- | ------------: | -----------: | --------------: |
| CPU ms               |        12,940 |       12,820 |               5 |
| Wall ms              |         8,930 |        8,860 |               5 |
| Peak RSS MiB         |      1,182.74 |     1,184.86 |               2 |
| CPU utilization %    |        145.42 |       144.94 |               4 |
| Voluntary switches   |        16,877 |       16,798 |               5 |
| Involuntary switches |         6,070 |        3,150 |               5 |
| CPU PSI some ms      |         13.61 |        12.57 |               4 |
| CPU PSI full ms      |          5.14 |         5.18 |               3 |

Small median changes have inconsistent paired directions. These results
do **not** establish a repeatable whole-linter CPU, memory, wall-time, or
contention improvement. CPU utilization is CPU/wall, 100% per core; lower
utilization is not independently evidence of less work. Context switches
and cgroup CPU PSI measure scheduling pressure rather than lock waits,
and PSI includes other processes in the cgroup.
