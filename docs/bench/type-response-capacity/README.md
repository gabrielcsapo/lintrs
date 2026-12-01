# Reserve mandatory type-response fields

Measured December 1, 2026 on Linux x64, AMD EPYC 9R14, 16 available CPUs,
Node 24.22.3, Rust 1.96.0. Parent: `ec63ecb`, including the inline
response-key cache. The compiler stays pinned at `c21a36ef`.
All inputs are public benchmark fixtures.

## Change

Every type response emits six fields: `id`, `flags`, `objectFlags`,
`isTupleType`, `value`, and `isThisType`. Starting their ordered map empty
grows it while inserting these mandatory fields. Reserve six entries when
creating a type response, leaving optional fields and canonical ordering
unchanged. Other response builders retain their existing allocation policy.

This targets checker response construction, a separate allocation cost from
the parent change's JavaScript result encoding. The reservation is a lower
bound derived from the response schema, rather than a workload-specific
guess. Larger responses continue to grow normally.

## Actual native queries

Seven rounds alternate parent/candidate bindings in fresh Node processes.
The public fixture has 128 declarations mixing numbers, literal unions,
tuples, and object types. Each batch size warms 100 calls, then requests
128,000 type responses; setup and response hashing are outside the timed
loop. [Raw samples](./native-queries.json):

| Batch size | CPU ms, before → after | CPU change | Checker computation ms, before → after |
| ---------- | ---------------------: | ---------: | -------------------------------------: |
| 1          |          956.5 → 950.7 |      −0.6% |                          430.9 → 425.6 |
| 16         |          314.6 → 302.1 |      −4.0% |                          123.2 → 109.7 |
| 128        |          288.8 → 279.4 |      −3.3% |                           110.1 → 99.0 |

All seven paired rounds improve CPU and checker computation for batches of
16 and 128; checker time decreases 11.0% and 10.1% respectively. The
single-response difference is small and inconsistent. Every response digest
matches, including field order. These warm-loop results do not establish an
equivalent complete-linter improvement or a memory/contention benefit.

## Complete npm benchmark

One warmup and five timed samples per scenario. Scenarios are interleaved
within each pass; before/after passes are separate.
[Before samples](./before.json), [after samples](./after.json):

| Suite / scenario              | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| ----------------------------- | ----------------------: | ---------------------: | ---------------------------: |
| Stock typed / ESLint control  |           5,880 → 6,150 |        10,560 → 10,730 |            1,001.1 → 1,021.3 |
| Stock typed / child control   |           8,570 → 8,610 |        10,970 → 11,020 |                525.9 → 526.2 |
| Stock typed / in process      |           6,460 → 6,360 |          8,670 → 8,510 |                628.6 → 629.4 |
| Custom typed / ESLint control |           4,220 → 4,190 |          8,040 → 7,970 |                973.6 → 922.8 |
| Custom typed / JS in process  |           1,580 → 1,590 |          2,320 → 2,340 |                397.8 → 397.5 |
| Custom typed / Rust control   |               950 → 950 |          1,420 → 1,350 |                309.6 → 309.9 |

The stock in-process median falls, but ranges overlap: CPU
8,550–8,770 → 8,360–8,780 ms and wall 6,420–6,500 → 6,320–6,430 ms.
Unchanged controls also move. These passes alone do not establish a
consistent whole-linter CPU, wall-time, or peak-memory improvement.
Stock diagnostics match ESLint exactly in both passes; the custom rule
retains its seven existing extra findings with no message-text differences.

CPU utilization (100% per core) is 133.4% → 134.0% for stock in process,
145.5% → 148.1% for custom JS. Stock in-process voluntary/involuntary
context-switch medians are 8,524/3,342 → 8,676/1,514; cgroup CPU PSI
some/full deltas are 10.106/4.485 → 9.465/4.391 ms. Custom JS switches are
5,978/865 → 5,871/2,471 and PSI is 4.191/1.458 → 6.790/1.408 ms.
The switch counts and PSI ranges overlap, so there is no established
contention improvement. PSI includes other processes in the cgroup and
context switches do not directly measure lock waits.

### Alternating lint comparison

A separate check alternates parent/candidate in each of five rounds after
one warmup each, holding the host fixed. Every complete JSON diagnostic
output has the same SHA-256. [Raw samples](./lint.json):

| Metric                 | Parent median | Candidate median | Parent range | Candidate range |
| ---------------------- | ------------: | ---------------: | -----------: | --------------: |
| Wall ms                |         6,430 |            6,410 |  6,360–6,650 |     6,350–6,480 |
| CPU ms                 |         8,600 |            8,670 |  8,410–8,730 |     8,490–8,790 |
| Peak RSS MiB           |         628.6 |            628.2 |  611.0–629.8 |     598.0–630.3 |
| CPU utilization %      |         133.3 |            134.4 |  130.2–135.6 |     133.7–137.1 |
| Voluntary switches     |         8,397 |            8,616 |  8,198–8,938 |     8,052–9,245 |
| Involuntary switches   |         1,274 |            1,311 |  1,168–1,699 |     1,187–2,380 |
| Cgroup CPU PSI some ms |         6.116 |           11.180 |  5.832–8.328 |    8.225–14.933 |
| Cgroup CPU PSI full ms |         3.414 |            5.168 |  2.296–4.806 |     3.817–6.961 |

Only one of five pairs improves CPU or wall time; median CPU rises 0.8%.
CPU PSI some is higher in every candidate pair. This does not support a
whole-linter speedup or a contention benefit; the accepted evidence is the
consistent batched-query improvement above. The cgroup PSI deltas are shared
measurements, not process-specific lock-wait attribution.

```sh
RUNS=5 node docs/bench/type-response-capacity/compare-lint.mjs \
  target/before-capacity target/after-capacity /tmp/lint.json \
  bench/.work/fixed-host/host
```

## Reproduce

Build the parent and candidate into separate layouts before changing
revisions, then use the existing public native-query driver:

```sh
npm run build:native -- --out target/before-capacity
npm run build:native -- --out target/after-capacity
node docs/bench/response-order/compare-native.mjs \
  target/before-capacity/lib/liblintrs.node \
  target/after-capacity/lib/liblintrs.node \
  /tmp/native-queries.json
```

For the full benchmark, save the same host snapshot and standalone binary
for both passes, varying only the native library:

```sh
RUNS=5 npm run bench -- --host bench/.work/fixed-host/host \
  --native target/before-capacity --binary target/fixed-standalone/lintrs \
  --out /tmp/before.json
RUNS=5 npm run bench -- --host bench/.work/fixed-host/host \
  --native target/after-capacity --binary target/fixed-standalone/lintrs \
  --out /tmp/after.json
```

The saved host and standalone control are at `554e72f` in these runs; host
code is unchanged by either native optimization. Keep the standalone
executable outside native layouts to prevent adjacent binding discovery.
Run compilation, tests, and other CPU-heavy work outside timed passes.

## Verification

```text
cargo test --locked -p tsrs_api lintrs_
test result: ok. 10 passed; 0 failed

cargo clippy --locked -p lintrs -p tsrs_api --features typed-native -- -D warnings
Finished dev profile
```

Candidate binding, in-process, shared-session, typed-checker, and batching
tests: 25 passed, 0 failed, 2 lazy-only tests skipped. Repeating the checker
and batching tests with `LINTRS_LAZY_OBJECTS=1 LINTRS_LAZY_PREFETCH=1`:
15 passed, 0 failed, 1 eager-prefetch case skipped. These include the
mixed-response field-order and descriptor checks introduced by the parent.
The native-query driver and alternating lint driver also compare digests.

`cargo fmt --check`, `npm run format:check`, explicit Prettier for the
comparison driver, and `git diff --check` pass. No new behavior or response
schema is introduced; existing response equivalence coverage is reused.
