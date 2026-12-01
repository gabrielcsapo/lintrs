# Build type responses in one map

Measured December 1, 2026 on Linux x64, AMD EPYC 9R14, 16 available CPUs,
123 GiB RAM, Node 24.22.3, Rust 1.96.0. Parent: `83ebac7` (0.0.11),
compiler revision `c21a36ef`. All workloads are public or generated fixtures.
This change is independent of the host node-map changes.

## Change

Every type response built its mandatory fields in one ordered map and its
type-specific fields in another, then merged them. The intermediate map
allocated storage for nonempty optional fields and hashed them again during
the merge. Responses now emit the mandatory prefix first and append optional
fields directly into the same map. The unused merge helper is removed.

Final canonical ordering remains in place. Literal values, omitted optional
fields, zero/false mandatory fields, tuple metadata, aliases, and mapped-type
fields retain their behavior. Lazy property reads still retrieve the same
base fields. The native ABI, dependencies, and flags are unchanged.

This follows the checker-processing cost in the fresh
[0.0.11 profile](./profile.json):
54,502 requests spent 1,127.8 ms inside Rust, separately from 309.6 ms of
argument conversion and 463.6 ms of result encoding. Those instrumented
totals select a target rather than estimate this optimization's effect.

## Actual warm native queries

The [existing comparison driver](../response-order/compare-native.mjs)
alternates seven rounds through before/after bindings in fresh Node processes.
Each process builds a generated 128-declaration fixture with numbers,
literal unions, readonly tuples, and object types. Each batch size requests
128,000 responses after 100 warmup calls. Setup, warmup, and digest hashing
are outside timing. All response digests match, including field order.
[Raw samples](./native-queries.json):

| Batch size |   Calls | CPU ms, before → after | Rust processing ms, before → after | Rust processing change |
| ---------- | ------: | ---------------------: | ---------------------------------: | ---------------------: |
| 1          | 128,000 |          933.9 → 917.8 |                      422.1 → 406.7 |                  −3.7% |
| 16         |   8,000 |          295.5 → 294.1 |                      109.4 → 103.4 |                  −5.5% |
| 128        |   1,000 |          274.6 → 267.6 |                        97.0 → 89.9 |                  −7.2% |

Rust processing improves in all seven paired rounds for every batch size.
Total query CPU improves in all seven pairs only at batch size 128 (−2.6%);
its wall median is 274.5 → 267.7 ms (−2.5%). Single-response and batch-16
CPU comparisons have mixed pairwise results and overlapping ranges. Argument
conversion and result encoding remain separate costs; those phases do not
show consistent improvements. The measurements do not establish an
equivalent whole-linter speedup or isolate memory or contention.

## Alternating complete lint runs

Seven timed rounds follow one warmup per variant, alternating order each
round. Both variants use the fixed 0.0.11 host; only the native layout
changes. The public workload is date-fns v4.1.0 at
`313b902b9a72c64501074db9bc2b9897d2db5140`, with 1,228 files and
`recommendedTypeChecked`. All 16 complete JSON diagnostic outputs,
including warmups, have the same digest. [Raw samples](./interleaved.json):

| Metric               | Parent median (range) | Candidate median (range) |
| -------------------- | --------------------: | -----------------------: |
| CPU ms               |   8,670 (8,420–8,760) |      8,680 (8,440–8,800) |
| Wall ms              |   6,480 (6,310–6,710) |      6,480 (6,330–6,720) |
| Peak RSS MiB         |   628.0 (594.6–630.6) |      629.3 (624.8–665.8) |
| CPU utilization      |  133.4% (129.2–135.2) |     135.0% (125.6–135.8) |
| Involuntary switches |   1,663 (1,082–4,022) |      1,547 (1,138–4,223) |
| Voluntary switches   |   8,383 (8,197–9,160) |      8,487 (7,958–9,266) |
| CPU PSI some ms      |  7.584 (6.532–13.400) |     8.403 (6.601–11.280) |
| CPU PSI full ms      |   4.102 (3.122–4.723) |      4.109 (3.329–5.483) |

CPU improves in three pairs, wall time in three, and RSS in two. Medians
and overlapping ranges do not establish whole-linter CPU, wall-time,
memory, or contention improvements. CPU utilization is CPU divided by wall
time, 100% per core. Context switches and cgroup CPU PSI indicate contention
rather than measuring lock waits; PSI includes other cgroup processes.

## Complete npm benchmark

One warmup and five timed samples per scenario, interleaved within suites.
The parent pass preceded the candidate pass. The host stays at 0.0.11;
both the standalone executable and native layout change to the candidate.
The standalone copy is outside the native layout so the child-transport
scenario does not discover an adjacent binding. The benchmark revision
field describes the checkout; saved artifacts determine each variant.
[Before samples](./before.json), [after samples](./after.json):

| Scenario              | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| --------------------- | ----------------------: | ---------------------: | ---------------------------: |
| Stock ESLint control  |           5,940 → 5,930 |        10,560 → 10,650 |            1,003.6 → 1,033.3 |
| Stock child transport |           8,660 → 8,710 |        11,150 → 11,250 |                527.4 → 527.6 |
| Stock in process      |           6,470 → 6,400 |          8,670 → 8,710 |                627.6 → 628.1 |
| Custom ESLint control |           4,250 → 4,270 |          8,000 → 8,090 |                929.5 → 947.0 |
| Custom JS in process  |           1,590 → 1,610 |          2,370 → 2,380 |                397.6 → 397.4 |
| Custom Rust control   |               950 → 950 |          1,490 → 1,420 |                309.9 → 307.8 |

The stock in-process CPU median is 0.5% higher, wall time 1.1% lower,
and RSS 0.1% higher. The child-transport CPU median is 0.9% higher.
Overlapping ranges and the alternating comparison above leave whole-linter
gains inconclusive. Stock retains exact ESLint parity (581 messages).
Custom lintrs retains its seven existing extra findings (362 versus 355),
without message-text differences.

Stock in-process utilization is 133.8% → 135.4%, voluntary/involuntary
switch medians 8,116/1,944 → 8,451/2,078, and CPU PSI some/full
9.444/4.934 → 9.200/4.312 ms. Custom JS utilization is 148.4% → 148.5%,
switches 6,246/1,337 → 5,351/1,055, and PSI
4.000/1.463 → 4.828/1.870 ms. Ranges overlap; no contention reduction
is established. Peak RSS is the OS process high-water measure rather than
summed process-tree memory.

## Reproduce

Build each revision into a separate layout before switching away from it:

```sh
npm run build:native -- --out target/before-map
npm run build:native -- --out target/after-map
node docs/bench/response-order/compare-native.mjs \
  target/before-map/lib/liblintrs.node target/after-map/lib/liblintrs.node \
  /tmp/native-queries.json
RUNS=7 node docs/bench/type-response-capacity/compare-lint.mjs \
  target/before-map target/after-map /tmp/interleaved.json \
  bench/.work/fixed-host/host
```

Keep the saved host fixed at 0.0.11, run bindings in separate processes,
and run compilation and tests outside timed comparisons.

For full passes, copy each build's standalone binary outside its native
layout and hold the host fixed:

```sh
RUNS=5 npm run bench -- --host bench/.work/fixed-host/host \
  --native target/before-map --binary target/before-standalone/lintrs --out /tmp/before.json
RUNS=5 npm run bench -- --host bench/.work/fixed-host/host \
  --native target/after-map --binary target/after-standalone/lintrs --out /tmp/after.json
```

## Verification

- Typed native/protocol equivalence, in-process and shared-session tests,
  and eager checker/batching integration: 26 passed, two lazy-only cases
  skipped. Lazy checker/batching integration: 16 passed, zero skipped.
- `cargo test --locked -p tsrs_api checker`: **40 passed, two failed** on
  both unchanged 0.0.11 and the candidate. The failures have identical
  mapped-type results: `session_responses_match_pinned_go` differs in one
  of 84 comparisons because `templateType` is omitted, and
  `type_structure_accessors` receives `null` from a mapped-type accessor.
  [Parent/candidate comparison](./checker-tests.json). This optimization
  does not address those existing semantic failures; the tests remain enabled.
- `cargo clippy --locked -p lintrs -p tsrs_api --features typed-native -- -D warnings`
  and `cargo fmt --check`: passed.
- `npm run format:check` and `git diff --check`: passed.

The existing broad checker tests exercise literal, conditional, indexed,
tuple, mapped, alias, and type-parameter responses. This is a response-builder
refactor under that coverage; no assertions or test filters were changed.
