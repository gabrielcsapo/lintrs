# Sharing TypeScript adapter proxy handlers

Measured December 1, 2026. Sharing handlers reduced peak RSS by about 2% on
the stock typed-rule suite. These measurements do **not** establish a CPU or
wall-time improvement. The change addresses allocation in the adapter; it
does not remove the checker-result conversion cost described in the
[limitations](../../docs/guide/limitations.md).

## Change and profile

Baseline: Lintrs 0.0.9 (`0edf785`). Candidate: that runtime with this PR's
`host/type-services/proxy-get.mjs` change. No Rust code, dependency, rule,
configuration, or diagnostic behavior changes. Each project's adapter now
shares handlers by its six category flags. Handlers capture project context
and category flags; target-specific state stays in the existing caches.

A separate `TIMING=all LINTRS_TYPE_PROFILE=...` stock-suite run recorded:

- 202,835 outer `wrap` entries, accounting for 277 ms of adapter work.
- `getTypeAtLocations`: 7,744 requests, 631 ms checker work and 333 ms
  crossing, including 307 ms of Node-API conversion.
- `getTypeOfSymbolAtLocation`: 13,916 requests, 145 ms checker work and
  189 ms crossing, including 166 ms of Node-API conversion.

A separate V8 CPU/heap sampling run attributed 390 of 6,854 self samples to
`wrap`, 421 to garbage collection, and 42 to `handlerFor`. This motivated
reducing handler allocation. Native calls appear under their JavaScript
callers in V8; these samples do not separate Rust computation from conversion.
Profiling was off in all measurements below.

## Full `npm run bench` results

Five timed runs per scenario after one warmup, interleaved between scenarios
within each suite. The full baseline pass ran before the full candidate
pass. Raw samples, versions and diagnostic comparisons:
[before.json](./before.json), [after.json](./after.json).

| Scenario                     | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| ---------------------------- | ----------------------: | ---------------------: | ---------------------------: |
| Stock ESLint (control)       |           5,910 → 5,840 |        10,460 → 10,430 |            1,008.0 → 1,027.4 |
| Stock lintrs, child process  |           9,050 → 8,980 |        12,790 → 12,650 |                666.7 → 648.1 |
| Stock lintrs, in process     |           6,930 → 6,870 |         10,130 → 9,940 |                759.5 → 743.9 |
| Custom ESLint JS (control)   |           4,190 → 4,240 |          7,930 → 8,030 |                928.5 → 925.4 |
| Custom lintrs JS             |           1,650 → 1,650 |          2,700 → 2,740 |                465.8 → 463.9 |
| Custom lintrs Rust (control) |               950 → 940 |          1,430 → 1,360 |                309.2 → 308.4 |

These are medians of independently measured metrics. Controls also moved;
small CPU/wall changes cannot be attributed confidently to this patch.
The stock suite retains 581 diagnostics with no differences from ESLint.
Both custom lintrs scenarios retain 362 diagnostics against ESLint's 355:
the seven existing TypeScript-inference differences remain unchanged.

## Direct interleaved comparison

To reduce drift between complete harness passes, the same binary ran the
stock in-process suite against separate baseline/candidate host directories.
Nine rounds alternated which host ran first, after one warmup per host.
Every output was compared with the same SHA-256 digest, including warmups.
All 20 diagnostic outputs were byte-identical.

| Metric       | Baseline median (min–max) | Candidate median (min–max) | Median change |
| ------------ | ------------------------: | -------------------------: | ------------: |
| Wall ms      |       6,970 (6,850–7,050) |        6,920 (6,780–7,180) |         −0.7% |
| CPU ms       |     10,150 (9,990–10,460) |      10,200 (9,630–10,460) |         +0.5% |
| Peak RSS MiB |       764.8 (738.6–790.3) |        749.4 (745.0–755.2) |         −2.0% |

Peak RSS fell in eight of nine paired rounds. Wall and CPU ranges overlap;
the repeat comparison does not confirm a CPU or wall-time gain.
[interleaved.json](./interleaved.json) retains the raw samples and digest.

## Reproduce

Apply the benchmark support in [#26](https://github.com/gabrielcsapo/lintrs/pull/26)
to both revisions. It supplies GNU time support and CPU accounting, and
corrects the child-process scenario's executable. Its changes were present
in both measurements above; the recorded revision strings say
`0edf785+working-tree` because measurements preceded commits.

Use Node 24.22.3, Rust 1.96.0 and the committed dependency locks:

```sh
npm ci
cargo fetch --locked
npm run build:native
RUNS=5 npm run bench -- --out /tmp/results.json
```

Save the output once without the runtime patch and once with it. Build and
native-rule preparation are outside timed samples; each scenario starts a
fresh process with lint caches off and warm filesystem/module compilation
caches. The target is date-fns v4.1.0, commit
`313b902b9a72c64501074db9bc2b9897d2db5140`, 1,228 selected files. This host
reported Linux x64, AMD EPYC 9R14, 16 CPUs and 123 GiB RAM. These results do
not measure a private-workspace rollout, disk-cold startup, concurrent
CI jobs, or total memory summed across child processes.

For the direct comparison, prepare two host copies under the checkout so
they resolve the same installed dependencies:

```sh
mkdir -p bench/.work/variants/base bench/.work/variants/candidate/host
git archive 0edf785 host | tar -x -C bench/.work/variants/base
cp -R host/. bench/.work/variants/candidate/host/
node docs/bench/shared-handlers/compare.mjs \
  bench/.work/variants/base/host \
  bench/.work/variants/candidate/host \
  /tmp/interleaved.json
```

The comparison uses `LINTRS_TYPED_NATIVE=1`, `LINTRS_TRUE_BULK=1` and
`LINTRS_CONTEXTUAL_BATCH=1`, matching the stock in-process harness scenario.
Keep `TIMING`, `LINTRS_TYPE_PROFILE`, V8 profiling and unrelated experimental
flags unset. `/usr/bin/time` reports CPU including waited-for children;
peak RSS is the largest process high-water mark, not simultaneous total
process-tree memory. The same-transport comparison avoids that accounting
difference between transports.

## Verification

The focused host fixtures ran in both eager compact/fused typed-native and
lazy-object modes, with agent detection cleared as described in
[Contributing](../../docs/contributing.md#tests). Each run passed 29 tests,
with zero failures and zero skips. The selection was
`engine-typed-checker.test.mjs`, `engine-typed-projects.test.mjs`,
`operator-types.test.mjs`, `mapped-types.test.mjs`, `node-maps.test.mjs` and
`timing.test.mjs`, all under `host/`. These cover typed-rule diagnostic
parity, node identity and heritage adaptation, mapped/operator types, and
profiling output. The CPU-profiled baseline and candidate stock-suite
diagnostic files also compared byte-for-byte equal with `cmp`.

The complete host suite and a private-workspace comparison were not run.

## Remaining hotspots

Result conversion and adapter materialization still account for much of the
typed-JavaScript overhead. The two checker methods above are higher-value
targets for subsequent work than replacing proxy property traps. Measure
their conversion and checker costs separately, and repeat the diagnostic
comparison before changing batching or serialization contracts.
