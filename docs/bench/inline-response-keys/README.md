# Keep common response property keys inline

Measured December 1, 2026 on Linux x64, AMD EPYC 9R14, 16 available CPUs,
Node 24.22.3, Rust 1.96.0. Baseline: lintrs `554e72f` (0.0.10), with its
pinned compiler revision `c21a36ef`. All inputs are public benchmark fixtures.

## Change

Every typed native response creates an encoder. It previously allocated a
hash table to remember JavaScript property-name handles, even for responses
with only a few distinct field names. The encoder now keeps its first eight
keys in an inline array and uses a hash table for additional keys. Small
responses avoid hash-table allocation and hashing on repeated keys; wider
responses retain bounded lookup cost. The cache still lives for one native
callback, on its owning JavaScript thread.

Property creation, response values, canonical field order, descriptors,
object identity, and the Node-API ABI are unchanged. No dependency or flag
changes are required. This addresses conversion of Rust answers into JS
objects; checker computation and the compatibility adapter remain separate.

A warm date-fns typed-rule profile identified result conversion as a
follow-up target. [Aggregate profile](./profile.json) retains conversion
totals and the six methods with the most crossing time. Instrumentation is
enabled in that profile, so its times are leads rather than effect estimates.

## Actual native queries

Seven rounds alternate before/after bindings in fresh Node processes. Each
process builds the same public 128-declaration fixture containing numbers,
literal unions, tuples, and object types. For batch sizes 1, 16, and 128, it
warms 100 calls and then requests 128,000 type responses. Compiler setup,
warmup, and hashing are outside the timed loop. All response digests match,
including property order. [Raw samples](./native-queries.json):

| Batch size |   Calls | CPU ms, before → after | CPU change | Result encoding ms, before → after |
| ---------- | ------: | ---------------------: | ---------: | ---------------------------------: |
| 1          | 128,000 |        1,007.3 → 953.3 |      −5.4% |                      265.0 → 215.0 |
| 16         |   8,000 |          332.9 → 314.6 |      −5.5% |                      165.2 → 144.1 |
| 128        |   1,000 |          301.1 → 287.6 |      −4.5% |                      151.5 → 135.0 |

CPU and result-encoding time decrease in all seven paired rounds for every
batch size. Encoding medians decrease 18.9%, 12.8%, and 10.9%, respectively.
This warm query loop isolates a hot path and does not establish a 5% complete
lint speedup. It does not measure contention or memory separately.

## Complete npm benchmark

One warmup and five timed samples per scenario, with scenarios interleaved
inside each pass. The before and after passes are separate, so their median
differences also include run-to-run variation. The host snapshot and
standalone executable are fixed at `554e72f`; only the native library changes.
[Before samples](./before.json), [after samples](./after.json):

| Suite / scenario              | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| ----------------------------- | ----------------------: | ---------------------: | ---------------------------: |
| Stock typed / ESLint control  |           5,890 → 5,880 |        10,490 → 10,560 |            1,027.8 → 1,001.1 |
| Stock typed / child control   |           8,700 → 8,570 |        11,080 → 10,970 |                526.5 → 525.9 |
| Stock typed / in process      |           6,550 → 6,460 |          8,650 → 8,670 |                628.8 → 628.6 |
| Custom typed / ESLint control |           4,220 → 4,220 |          7,950 → 8,040 |                921.9 → 973.6 |
| Custom typed / JS in process  |           1,570 → 1,580 |          2,330 → 2,320 |                398.2 → 397.8 |
| Custom typed / Rust control   |               950 → 950 |          1,380 → 1,420 |                310.0 → 309.6 |

The affected stock in-process CPU ranges overlap (8,490–9,040 versus
8,550–8,770 ms), as do wall-time and RSS ranges. The complete lint run does
not establish a consistent CPU, wall-time, or peak-memory improvement.
Stock diagnostic parity is exact in both passes. The custom rule retains
its seven existing additional findings, with no message-text differences.

CPU utilization (CPU divided by elapsed time, 100% per core) is
133.9% → 133.4% for stock in process and 144.7% → 145.5% for custom JS.
Stock in-process median voluntary/involuntary context switches are
8,339/2,043 → 8,524/3,342; cgroup CPU PSI some/full deltas are
9.644/3.662 → 10.106/4.485 ms. Custom JS switches are
5,647/815 → 5,978/865 and PSI is 4.661/1.453 → 4.191/1.458 ms.
These noisy, overlapping observations do not establish reduced contention.
PSI includes other processes in the same cgroup, and context switches are
contention indicators rather than direct lock-wait measurements.

## Reproduce

Build the parent and candidate into separate layouts with the same Rust
toolchain and lockfiles, saving each build before switching revisions:

```sh
npm run build:native -- --out target/before-keys
npm run build:native -- --out target/after-keys
node docs/bench/response-order/compare-native.mjs \
  target/before-keys/lib/liblintrs.node \
  target/after-keys/lib/liblintrs.node \
  /tmp/native-queries.json
```

The existing comparison driver creates its fixture under ignored
`bench/.work` and alternates seven rounds through the actual native binding.
It runs each library in a fresh process, avoiding same-soname library reuse.

For the complete npm benchmark, hold the host and standalone binary fixed,
and vary only the native layout:

```sh
RUNS=5 npm run bench -- --host bench/.work/fixed-host/host \
  --native target/before-keys --binary target/fixed-standalone/lintrs \
  --out /tmp/before.json
RUNS=5 npm run bench -- --host bench/.work/fixed-host/host \
  --native target/after-keys --binary target/fixed-standalone/lintrs \
  --out /tmp/after.json
```

Keep the standalone executable outside either native layout so adjacent
binding discovery cannot turn the child-process control into an in-process
run. Run compilation, tests, and other CPU-heavy work outside timed passes.

## Verification

The native binding checks cover typed/protocol equivalence, snapshot
lifetime, shared sessions, input validation, and a new mixed-shape response
check. The latter exceeds eight distinct field names and compares full JSON
field order and property descriptors over repeated wide, narrow, and empty
responses. The comparison above checks response digests in every process.

Checks against the candidate layout (clear agent test-mode flags when
running):

- Typed binding, in-process, and shared-session tests: 11 passed, 0 skipped.
- Typed checker and batching integration tests: 14 passed, 2 lazy-only
  cases skipped; with `LINTRS_LAZY_OBJECTS=1 LINTRS_LAZY_PREFETCH=1`,
  15 passed, 1 incompatible eager-prefetch case skipped.
- `cargo clippy --locked -p lintrs --features typed-native -- -D warnings`:
  passed.
- `cargo fmt --check`, `npm run format:check`, `git diff --check`: passed.

```sh
LINTRS_TYPED_NATIVE=1 LINTRS_IN_PROCESS_BINDING="$PWD/target/after-keys/lib/liblintrs.node" \
  node --test --test-concurrency=2 \
  host/typed-native.test.mjs host/in-process.test.mjs host/shared-session.test.mjs
LINTRS_TYPED_NATIVE=1 LINTRS_IN_PROCESS_BINDING="$PWD/target/after-keys/lib/liblintrs.node" \
  LINTRS_TEST_BINARY="$PWD/target/after-keys/bin/lintrs" \
  node --conditions=@typescript/source --experimental-transform-types \
  --test --test-concurrency=2 \
  host/engine-typed-checker.test.mjs host/engine-batching.test.mjs
```
