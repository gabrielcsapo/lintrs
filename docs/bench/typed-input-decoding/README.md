# Reduce per-call typed input decoding work

Measured December 1, 2026 on Linux x64, AMD EPYC 9R14, 16 available CPUs,
Node 24.22.3, Rust 1.96.0. Parent: `ec56e1a`, including inline response keys
and mandatory type-response field reservation. The compiler remains pinned
at `c21a36ef`. All inputs are public benchmark fixtures.

## Change

Typed requests convert JavaScript arguments into checker values on every
native callback. Reduce three costs in that decoder:

- Keep active ancestor handles in a fixed 65-slot array instead of allocating
  and growing a vector. The existing depth check allows a container to enter
  at depth 64, then rejects any children; only the active prefix participates
  in cycle checks. The array occupies 520 bytes on this x64 target.
- Read the static `Object` and `prototype` names through the stable
  `napi_get_named_property` API. This removes two separate JavaScript string
  creation calls from the plain-object prototype lookup on each request.
- Reserve the validated array length before decoding its elements. The
  100,000-value budget check still runs before allocation or element access.

The ancestor stack and prototype handle remain local to each callback.
Object enumeration, getter behavior, undefined-value handling, UTF-16
validation, cycle checks, depth/size limits, and checker lease boundaries
are preserved. There is no persistent handle cache or new dependency.

## Actual native queries

Seven rounds alternate parent/candidate bindings in fresh Node processes.
The public fixture has 128 declarations mixing numbers, literal unions,
tuples, and object types. Each batch size warms 100 calls, then requests
128,000 type responses. Setup, warmup, and hashing are outside the timed
loop. [Raw samples](./native-queries.json):

| Batch size | CPU ms, before → after | CPU change | Argument conversion ms, before → after | Conversion change |
| ---------- | ---------------------: | ---------: | -------------------------------------: | ----------------: |
| 1          |          948.8 → 930.5 |      −1.9% |                          278.6 → 255.5 |             −8.3% |
| 16         |          299.4 → 296.7 |      −0.9% |                            43.5 → 38.0 |            −12.5% |
| 128        |          278.4 → 273.9 |      −1.6% |                            42.5 → 38.5 |             −9.5% |

All seven paired rounds reduce argument-conversion time for every batch
size. CPU improves in 7/7, 5/7, and 6/7 pairs respectively; the batch-16 CPU
effect is small and inconsistent. Result-encoding medians increase
1.2–2.6%, so the conversion-phase savings do not translate directly into
the total CPU reduction. Every response digest matches, including field
order. This warm-loop comparison does not measure memory or contention.

## Complete npm benchmark

One warmup and five timed samples per scenario, with scenarios interleaved
within each pass. Before/after passes are separate.
[Before samples](./before.json), [after samples](./after.json):

| Suite / scenario              | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| ----------------------------- | ----------------------: | ---------------------: | ---------------------------: |
| Stock typed / ESLint control  |           6,150 → 6,000 |        10,730 → 10,660 |            1,021.3 → 1,026.3 |
| Stock typed / child control   |           8,610 → 8,600 |        11,020 → 11,040 |                526.2 → 527.5 |
| Stock typed / in process      |           6,360 → 6,410 |          8,510 → 8,710 |                629.4 → 627.2 |
| Custom typed / ESLint control |           4,190 → 4,170 |          7,970 → 7,920 |                922.8 → 921.4 |
| Custom typed / JS in process  |           1,590 → 1,620 |          2,340 → 2,390 |                397.5 → 397.7 |
| Custom typed / Rust control   |               950 → 950 |          1,350 → 1,380 |                309.9 → 309.8 |

Affected stock in-process medians increase: CPU +2.4%, wall +0.8%.
The ranges overlap (CPU 8,360–8,780 → 8,610–8,840 ms;
wall 6,320–6,430 → 6,340–6,510 ms). Custom JS CPU and wall medians also
increase, with overlapping ranges. There is no demonstrated whole-linter
CPU, wall-time, or peak-memory improvement in these passes.

CPU utilization (100% per core) is 134.0% → 135.9% for stock in process and
148.1% → 144.7% for custom JS. Stock in-process voluntary/involuntary
context-switch medians are 8,676/1,514 → 8,781/1,116; cgroup CPU PSI
some/full deltas are 9.465/4.391 → 10.305/4.446 ms. Custom JS switches are
5,871/2,471 → 5,716/917 and PSI is 6.790/1.408 → 4.087/1.606 ms.
These ranges overlap and do not establish lower contention. PSI includes
other processes in the cgroup; context switches are indicators rather than
direct lock-wait measurements.

Stock findings remain 581 with no missing/extra locations, but the after
pass has three message-text differences against ESLint: numeric-union
members appear in a different order. The fixed standalone control exhibits
the same differences against that ESLint reference. A direct parent/candidate
comparison produces identical complete diagnostic JSON, isolating this
from the decoder change. The custom rule retains seven existing additional
findings and no message-text differences.

### Alternating lint comparison

Five alternating rounds after one warmup each hold the host fixed. All
complete diagnostic JSON outputs have the same SHA-256, including the
warmups. [Raw samples](./lint.json):

| Metric                 | Parent median | Candidate median | Parent range | Candidate range |
| ---------------------- | ------------: | ---------------: | -----------: | --------------: |
| Wall ms                |         6,430 |            6,420 |  6,370–6,620 |     6,390–6,670 |
| CPU ms                 |         8,700 |            8,640 |  8,400–8,800 |     8,480–8,710 |
| Peak RSS MiB           |         629.3 |            627.8 |  594.6–629.9 |     612.2–665.4 |
| CPU utilization %      |         134.0 |            134.3 |  131.9–136.1 |     127.1–135.9 |
| Voluntary switches     |         8,629 |            8,639 |  7,969–8,849 |     8,123–9,013 |
| Involuntary switches   |         2,283 |            1,651 |  1,058–3,652 |       602–2,487 |
| Cgroup CPU PSI some ms |         8.973 |            6.154 | 4.671–13.862 |     5.066–7.363 |
| Cgroup CPU PSI full ms |         3.973 |            3.425 |  3.450–5.425 |     3.180–4.557 |

Three of five pairs reduce CPU and four reduce wall time. CPU median
decreases 0.7%, versus the increase in the separate npm benchmark passes;
all ranges overlap. Together these runs leave whole-linter CPU, memory,
wall time, and contention effects inconclusive. The supported improvement
is the consistently smaller argument-conversion phase in native queries.

```sh
RUNS=5 node docs/bench/type-response-capacity/compare-lint.mjs \
  target/before-input target/after-input /tmp/lint.json \
  bench/.work/fixed-host/host
```

## Reproduce

Save parent and candidate builds separately with the same toolchain and
lockfiles:

```sh
npm run build:native -- --out target/before-input
npm run build:native -- --out target/after-input
node docs/bench/response-order/compare-native.mjs \
  target/before-input/lib/liblintrs.node \
  target/after-input/lib/liblintrs.node \
  /tmp/native-queries.json
```

For the complete benchmark, fix the host snapshot and standalone control
binary and vary only the native layout:

```sh
RUNS=5 npm run bench -- --host bench/.work/fixed-host/host \
  --native target/before-input --binary target/fixed-standalone/lintrs \
  --out /tmp/before.json
RUNS=5 npm run bench -- --host bench/.work/fixed-host/host \
  --native target/after-input --binary target/fixed-standalone/lintrs \
  --out /tmp/after.json
```

The saved host and standalone control are at `554e72f` for these runs;
their code is unchanged by the native optimizations. Keep the standalone
executable outside native layouts so adjacent binding discovery cannot
change its transport. Run compilation, tests, and other CPU-heavy work
outside timed passes.

## Verification

The new decoder regression test passes against both parent and candidate.
It checks the last accepted nesting depth and the next rejected depth,
oversized arrays rejected before element getters run, repeated sibling
references, cycles, reentrant calls from getters, thrown getters, and a
successful request after errors. Existing tests retain UTF-16 validation,
typed/protocol response equivalence, descriptors, field order, and snapshot
lifetime coverage.

```text
Typed binding, in-process, shared-session, typed-checker, and batching tests:
tests 28; pass 26; fail 0; skipped 2 (lazy-only)

Typed-checker and batching tests with lazy objects, prefetch, and adaptive facts:
tests 16; pass 16; fail 0; skipped 0

cargo clippy --locked --all-targets --features typed-native -p lintrs -- -D warnings
Finished dev profile
```

The eager integration run enables `LINTRS_TRUE_BULK`,
`LINTRS_CONTEXTUAL_BATCH`, `LINTRS_COMPACT_DECLARATIONS`, and
`LINTRS_FUSED_SYMBOLS`. The lazy run enables `LINTRS_LAZY_OBJECTS`,
`LINTRS_LAZY_PREFETCH`, and `LINTRS_ADAPTIVE_FACTS`. Both use the candidate
binary and binding, with agent test-mode flags cleared.

`cargo fmt --check`, `npm run format:check`, and `git diff --check` pass.
All native-query digests and alternating whole-linter diagnostic digests
match. The complete npm benchmark's separate ESLint message-text differences
are documented above rather than counted as exact parity.
