# Reuse the type-response object when ordering fields

Measured December 1, 2026 on the same Linux x64 / AMD EPYC 9R14 runner as
[the parser comparison](../parser-threads/README.md), with Node 24.22.3 and
Rust 1.96.0. This reduces response-construction CPU; it does not remove the
Node-API conversion or JavaScript adapter costs in the limitations guide.

## Change

`Obj::build_ordered` previously removed every known field from an ordered
map, cloned its key into a second map, then appended unknown fields. Every
type response pays this cost, including each item of a batched location
query. It now returns an already ordered map directly, or stably sorts the
existing map by cached field rank. Field values and canonical wire order
are unchanged; unknown fields retain their relative order at the end.
No dependency, API, ABI-layout, or feature-flag changes are required.

The stock typed-rule profile that motivated this work recorded 7,744
`getTypeAtLocations` requests, with 631 ms of checker/response work and
333 ms crossing, including 307 ms of Node-API conversion. Avoiding repeated
map construction addresses part of that first bucket; conversion remains.

## Actual native-query comparison

[compare-native.mjs](./compare-native.mjs) runs
[native-query.mjs](./native-query.mjs) against separate before/after Node-API
bindings in fresh processes, alternating order for seven rounds. Each
process builds the same 128-declaration project containing numbers, literal
unions, tuples, and object types. For batch sizes 1, 16, and 128 it warms
100 calls, then requests 128,000 type responses through
`session.requestValue("getTypeAtLocations", ...)`. Compiler setup, warmup,
and hashing are outside the measured loop. All response hashes match
across variants and rounds, including property order.

[Raw samples](./native-queries.json). Medians:

| Batch size |   Calls | Wall ms, before → after | CPU ms, before → after | CPU change | Rust checker/response ms, before → after |
| ---------- | ------: | ----------------------: | ---------------------: | ---------: | ---------------------------------------: |
| 1          | 128,000 |       1,091.3 → 1,008.9 |      1,095.7 → 1,013.2 |      −7.5% |                            512.4 → 432.2 |
| 16         |   8,000 |           423.4 → 336.0 |          423.5 → 336.1 |     −20.6% |                            211.7 → 122.4 |
| 128        |   1,000 |           396.8 → 308.0 |          396.9 → 308.0 |     −22.4% |                            202.9 → 110.8 |

The binding's existing counters separate compute/response construction,
argument decoding, and result encoding. Result-encoding medians remain
approximately 151–268 ms, consistent with this patch leaving Node-API
conversion in place. This hot-query loop has warm checker caches and no
rule execution: it does **not** establish a 20% whole-linter speedup.

## Isolated ordering comparison

[micro.rs](./micro.rs) retains the original rebuild algorithm and candidate
algorithm in one optimized executable. It alternates seven rounds of
500,000 six-field, already ordered responses, including input-map
construction and output destruction in the timing. `black_box` keeps both
paths observable. It uses the actual 32-field TypeResponse ordering.
[Raw output](./micro.txt).

The median fell from 494.2 to 189.1 ms (about 62%). This deliberately
isolates the already ordered case; the mixed-shape native-query comparison
above exercises responses requiring sorting as well.

## Full npm benchmark

Five timed runs per scenario after one warmup, interleaving scenarios within
each suite. The complete baseline pass precedes the complete candidate pass.
Both use the identical `06e0232` host snapshot (shared adapter handlers,
automatic parser-thread default) to isolate the Rust change from the parser
budget PR. Only the native binding and standalone executable differ.
The candidate is the final already-ordered fast path, not the earlier
sort-only prototype. [before.json](./before.json), [after.json](./after.json).

| Scenario                     | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| ---------------------------- | ----------------------: | ---------------------: | ---------------------------: |
| Stock ESLint (control)       |           5,830 → 5,980 |        10,380 → 10,500 |            1,026.3 → 1,031.4 |
| Stock lintrs, child process  |           8,820 → 8,810 |        12,460 → 12,320 |                651.4 → 692.6 |
| Stock lintrs, in process     |           6,970 → 6,840 |        10,030 → 10,170 |                742.3 → 752.3 |
| Custom ESLint JS (control)   |           4,270 → 4,250 |          7,990 → 8,110 |                962.0 → 983.0 |
| Custom lintrs JS             |           1,640 → 1,670 |          2,690 → 2,760 |                466.7 → 463.5 |
| Custom lintrs Rust (control) |               950 → 970 |          1,420 → 1,400 |                310.3 → 308.6 |

The stock in-process wall median is 1.9% lower, but CPU is 1.4% higher and
RSS 1.4% higher. Child-process RSS is 6.3% higher. Several ranges overlap,
and controls drift too. This pass establishes **no consistent whole-linter
CPU, RSS, or wall-time improvement**; the confirmed benefit is lower CPU in
the targeted native queries above. This distinction matters because query
response construction is only part of a complete lint run.

Stock diagnostics remain 581 with zero ESLint differences. Custom lintrs
retains 362 versus ESLint's 355, with the same seven existing inference
differences. Stock in-process cgroup some-pressure medians are 10.6 → 6.4 ms
with overlapping ranges; no contention reduction is claimed. Raw samples
also retain utilization and context-switch counts.

To repeat the complete passes, preserve one host snapshot and two builds,
keeping standalone executables outside their native layouts:

```sh
RUNS=5 npm run bench -- --host bench/.work/fixed-host/host \
  --native target/before-order --binary target/before-standalone/lintrs \
  --out /tmp/before.json
RUNS=5 npm run bench -- --host bench/.work/fixed-host/host \
  --native target/after-order --binary target/after-standalone/lintrs \
  --out /tmp/after.json
```

The JSON revision is `06e0232+working-tree`: the experiments and saved
builds preceded the separate commits. Native-query comparisons alternate
builds and are the primary evidence for the targeted CPU claim.

## Reproduce

Build and save a native layout on the parent revision and on this revision,
for example with `npm run build:native -- --out target/before-order` and
`--out target/after-order`. Keep the same compiler and dependency locks.
Run each build after switching to its revision; never load both same-soname
libraries into one process. The driver creates its fixture under ignored
`bench/.work` and uses a fresh process for each binding:

```sh
node docs/bench/response-order/compare-native.mjs \
  target/before-order/lib/liblintrs.node \
  target/after-order/lib/liblintrs.node \
  /tmp/native-queries.json
```

For the isolated comparison, after a release build:

```sh
CORE_RLIB=$(rg --files target/release/deps | rg '/libtsrs_core-[a-f0-9]+\.rlib$' | head -n1)
rustc --edition=2024 -O docs/bench/response-order/micro.rs \
  -L dependency=target/release/deps --extern "tsrs_core=$CORE_RLIB" \
  -o /tmp/response-order-micro
/tmp/response-order-micro
```

## Verification and limits

The two added Rust tests cover canonical ordering, omitted keys, overwritten
values, null values, unknown-field stability, empty objects, and an empty
ordering. All ten `tsrs_api` lintrs unit tests pass, including checker-gate
contention and snapshot-release behavior. The final eager host selection
passed 73 tests with zero failures/skips, including typed-native versus
protocol response equality, parallel/serial diagnostic equality, and
lifecycle validation. The lazy-object/adaptive selection passed 18 tests
with zero failures/skips. See the parser report for the exact host file
selection; the full host suite was not run. `cargo fmt --check`,
`cargo clippy --locked --all-targets --features typed-native -p lintrs -- -D warnings`,
and `npm run format:check` passed.

An initial sort-only prototype was measured, then refined to avoid sorting
already ordered maps. Its measurements are not presented as final results.
The whole-linter benchmark comparison above uses the final candidate and is
reported separately from the query-loop results. No private-workspace runtime
comparison has been made for this Rust change.
