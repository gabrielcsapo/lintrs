# Reserve typed input object fields

Measured December 2, 2026 on Linux x64, AMD EPYC 9R14, 16 available CPUs,
123 GiB RAM, Node 24.22.3, Rust 1.96.0. Parent: `bfe07e0` (0.0.13),
compiler revision `c21a36ef`. Inputs are public or generated fixtures.
This change is independent of the host range-key optimization.

## Change and profile

The typed decoder enumerates an object's own enumerable string keys, then
inserts their values into an initially empty ordered map. Common four-field
checker requests grow that map while inserting. Reserve the enumerated
field count after the existing size-budget check instead.

Enumeration, getter order, plain-object validation, undefined omission,
UTF-16 validation, depth/cycle limits, and checker lease boundaries are
unchanged. The count is an upper bound: undefined or deleted fields may
leave reserved slots unused. This is an allocation-growth optimization,
not a reduction in retained memory. The existing 100,000-value budget
still limits object reservation before field values are accessed.

The [fresh 0.0.13 profile](./profile.json) counted 54,502 requests, including
13,916 `getTypeOfSymbolAtLocation` calls. Instrumented native argument
conversion took 316.6 ms, result conversion 470.7 ms, and Rust processing
1,105.1 ms. These separate costs select targets; profiling overhead prevents
treating them as an effect estimate.

## Warm native queries

The [driver](./compare.mjs) alternates seven rounds in fresh Node processes.
It creates 128 generated declarations mixing numbers, literal unions,
readonly tuples, and object types. Each method rotates through all 128
declarations for 128,000 measured calls after 1,000 warmups. Setup, JSON
transport parity checks for every declaration, and hashing all 128 typed
responses are outside timing. [Raw samples](./native-queries.json):

| Method                      | Top-level input fields |    CPU ms, before → after | Argument conversion ms, before → after |
| --------------------------- | ---------------------: | ------------------------: | -------------------------------------: |
| `getTypeOfSymbolAtLocation` |                      4 | 1,502.8 → 1,481.2 (−1.4%) |                  683.1 → 643.8 (−5.8%) |
| `getTypeAtLocations`        |                      3 |     916.8 → 909.6 (−0.8%) |                  256.1 → 250.3 (−2.3%) |

All seven pairs improve CPU, wall time, and argument conversion for the
four-field query. Its wall median is 1,498.5 → 1,476.8 ms (−1.4%).
Rust processing increases 555.5 → 572.4 ms (+3.0%) and result conversion
207.8 → 209.1 ms (+0.6%); conversion savings do not translate directly
into total CPU savings.

The three-field control has mixed pairwise results (CPU improves in five
pairs, arguments in six); its total CPU ranges overlap. All response digests
match, including field order. These warm loops do not measure retained
memory or contention and do not establish an equivalent whole-linter gain.

## Complete lint and npm benchmark

Native layouts vary while the host stays at 0.0.13. Compilation, tests,
and profiling run outside timed comparisons. The full npm passes also
vary standalone executables; each standalone copy is outside its native
layout so the child-transport scenario cannot discover an adjacent binding.

Seven alternating complete lint rounds follow one warmup per variant on
date-fns v4.1.0 (`313b902b9a72c64501074db9bc2b9897d2db5140`), 1,228 files,
`recommendedTypeChecked`. All 16 diagnostic JSON outputs, including warmups,
are byte-identical. [Raw samples](./interleaved.json):

| Metric               | Before median (range) |  After median (range) |
| -------------------- | --------------------: | --------------------: |
| CPU ms               |   8,550 (8,340–8,730) |   8,580 (8,420–8,660) |
| Wall ms              |   6,380 (6,290–6,520) |   6,310 (6,260–6,500) |
| Peak RSS MiB         |   632.9 (630.9–667.8) |   631.9 (620.7–632.6) |
| CPU utilization      |  135.4% (128.5–137.0) |  134.7% (132.8–136.0) |
| Involuntary switches |     1,327 (704–2,005) |   1,374 (1,147–2,061) |
| Voluntary switches   |   8,552 (8,108–9,122) |   8,380 (8,012–9,067) |
| CPU PSI some ms      |  7.986 (5.901–11.039) | 10.234 (6.786–12.416) |
| CPU PSI full ms      |   4.157 (3.829–4.602) |   4.623 (2.904–5.001) |

CPU improves in four pairs, wall time in five, and RSS in six. Mixed results
and overlapping ranges leave whole-linter CPU, memory, wall-time, and
contention gains inconclusive. Utilization is CPU/wall, 100% per core.
Context switches and cgroup PSI indicate scheduling pressure, not lock
waits; PSI includes other processes in the cgroup.

The complete `npm run bench` passes use one warmup and five timed samples
per scenario, interleaved within suites; the before pass precedes the after
pass. [Before samples](./before.json), [after samples](./after.json):

| Scenario              | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| --------------------- | ----------------------: | ---------------------: | ---------------------------: |
| Stock ESLint control  |           5,930 → 6,150 |        10,630 → 10,640 |              995.3 → 1,029.6 |
| Stock child transport |           8,590 → 8,610 |        11,030 → 10,920 |                528.7 → 524.7 |
| Stock in process      |           6,320 → 6,360 |          8,460 → 8,660 |                626.3 → 632.1 |
| Custom ESLint control |           4,260 → 4,230 |          8,060 → 8,140 |                946.0 → 957.1 |
| Custom JS in process  |           1,580 → 1,550 |          2,300 → 2,340 |                400.4 → 400.9 |
| Custom Rust control   |               950 → 950 |          1,410 → 1,460 |                308.9 → 309.7 |

Stock in-process CPU increases 2.4%, wall time 0.6%, and RSS 0.9%.
Ranges overlap, and the alternating comparison does not establish these
as a consistent regression or an overall improvement. The stock passes
retain 581 findings and no missing/extra locations. The after ESLint control
orders numeric union members differently in three message texts; both
child and native scenarios show those same three differences. Direct
parent/candidate JSON outputs remain identical, isolating this from the
decoder change. The custom rule retains seven existing extra findings
(362 versus 355), without message-text differences.

Stock in-process utilization is 133.9% → 136.2%, voluntary/involuntary
switch medians 8,333/1,716 → 8,830/1,404, and CPU PSI some/full
7.629/3.951 → 8.172/3.362 ms. Custom JS utilization is 144.9% → 151.6%,
switches 5,851/980 → 5,826/573, and PSI
6.081/1.862 → 6.298/1.803 ms. Mixed changes and overlapping ranges do not
establish lower contention. Peak RSS is the process high-water measure,
rather than summed process-tree memory.

## Reproduce

Save the host at 0.0.13. Build each native revision into a separate layout
with `npm run build:native -- --out target/before` and `--out target/after`,
and copy their standalone binaries outside those layouts.

```sh
node docs/bench/typed-object-reservation/compare.mjs \
  target/before/lib/liblintrs.node target/after/lib/liblintrs.node /tmp/queries.json
RUNS=7 node docs/bench/type-response-capacity/compare-lint.mjs \
  target/before target/after /tmp/lint.json bench/.work/fixed/host
RUNS=5 npm run bench -- --host bench/.work/fixed/host --native target/before \
  --binary target/before-standalone/lintrs --out /tmp/before.json
RUNS=5 npm run bench -- --host bench/.work/fixed/host --native target/after \
  --binary target/after-standalone/lintrs --out /tmp/after.json
```

## Verification

- Native/protocol equivalence, in-process and shared-session checks, eager
  checker and batching integration: 26 passed, none skipped.
- Lazy checker/batching integration: 13 passed, none skipped.
- New coverage preserves getter enumeration despite deletion/addition of
  keys and verifies oversized objects fail before their getters run.
- Clippy with `typed-native` and `cargo fmt --check`: passed.
- `npm run format:check` and `git diff --check`: passed.
- The unchanged 0.0.13 vendored checker suite passes all 94 tests, including
  the mapped-type cases that failed on 0.0.11.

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
| CPU ms               |         7,090 |        7,200 |               3 |
| Wall ms              |         4,920 |        5,070 |               2 |
| Peak RSS MiB         |        719.24 |       736.08 |               3 |
| CPU utilization %    |        142.94 |       143.39 |               3 |
| Voluntary switches   |         9,284 |        9,243 |               3 |
| Involuntary switches |         3,442 |        3,945 |               2 |
| CPU PSI some ms      |          8.14 |         8.51 |               2 |
| CPU PSI full ms      |          2.16 |         2.42 |               3 |

### Frontend: 213 linted files (3573 candidate inputs)

| Metric               | Before median | After median | Lower pairs / 7 |
| -------------------- | ------------: | -----------: | --------------: |
| CPU ms               |        12,890 |       12,890 |               4 |
| Wall ms              |         8,890 |        8,960 |               1 |
| Peak RSS MiB         |       1,183.2 |     1,184.91 |               4 |
| CPU utilization %    |        145.67 |       143.86 |               6 |
| Voluntary switches   |        16,766 |       16,589 |               4 |
| Involuntary switches |         4,109 |        4,284 |               4 |
| CPU PSI some ms      |         11.61 |        11.88 |               4 |
| CPU PSI full ms      |          4.18 |         5.44 |               3 |

Small median changes have inconsistent paired directions. These results
do **not** establish a repeatable whole-linter CPU, memory, wall-time, or
contention improvement. CPU utilization is CPU/wall, 100% per core; lower
utilization is not independently evidence of less work. Context switches
and cgroup CPU PSI measure scheduling pressure rather than lock waits,
and PSI includes other processes in the cgroup.
