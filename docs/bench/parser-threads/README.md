# One parser thread per JavaScript worker

Measured December 1, 2026 on Linux x64, AMD EPYC 9R14, 16 available CPUs,
123 GiB RAM, Node 24.22.3, Rust 1.96.0. The stock typed-rule comparison
reduced median CPU time by 12.5%, peak RSS by 16.3%, and wall time by 5.2%.
A separate 44-file private-workspace check below confirms a smaller CPU/RSS benefit;
these measurements do not predict the entire monorepo rollout.

## Change

JavaScript rule callbacks execute serially within each host worker. Previously
single-worker runs inherited Oxlint's automatic parser-thread count, and
`--concurrency` divided the available CPUs among each worker's parser pool.
The default is now one parser thread per JavaScript worker in both paths.
`LINTRS_OXLINT_THREADS=<positive count>` still explicitly overrides it.
Parser-heavy workloads can benefit from a larger value; measure their CPU,
RSS, and wall time before choosing one.

The default changes only the parser budget. It does not change rule-worker
concurrency, checker batching, enabled rules, diagnostic ordering, or the
serialized type-answer conversion described in the limitations guide.

## Alternating typed-rule comparison

Baseline: `0edf785` with the shared-handler change from
[#27](https://github.com/gabrielcsapo/lintrs/pull/27). Candidate: the same
host with this PR's two parser-budget changes. Both use the identical
pre-serialization-change native layout, isolating the parser default from
other experiments. The benchmark helper from
[#26](https://github.com/gabrielcsapo/lintrs/pull/26) is shared by both.

The stock `recommendedTypeChecked` suite selects 1,228 date-fns v4.1.0 files,
commit `313b902b9a72c64501074db9bc2b9897d2db5140`. Nine rounds alternate
which host runs first, following one warmup per host. Profiling and lint
caches are off, filesystem/module-compilation caches warm. Every diagnostic
output, including warmups, has the same SHA-256 digest: 20 identical outputs.
[Raw samples](./interleaved.json).

| Metric               | Baseline median (min–max) | Candidate median (min–max) |                  Change |
| -------------------- | ------------------------: | -------------------------: | ----------------------: |
| Wall ms              |       6,960 (6,750–7,130) |        6,600 (6,500–6,850) |                   −5.2% |
| CPU ms               |      9,970 (9,610–10,470) |        8,720 (8,600–8,860) |                  −12.5% |
| Peak RSS MiB         |       753.3 (742.4–793.8) |        630.2 (592.2–661.7) |                  −16.3% |
| Average CPU percent  |       143.7 (140.8–148.9) |        132.5 (126.1–134.7) | −11.3 percentage points |
| Involuntary switches |       2,726 (1,495–5,059) |          2,363 (858–3,130) |                  −13.3% |
| Voluntary switches   |       7,892 (7,362–8,299) |        8,323 (7,934–9,160) |                   +5.5% |

CPU utilization is calculated per run as `100 × CPU / wall`, then summarized.
It can exceed 100% because the process tree includes multiple threads.
Peak RSS is an OS process high-water mark, not summed process-tree memory.
Wall time, CPU time, and RSS improved in all nine paired rounds.
Switch-count ranges overlap; this does not establish a scheduler-wait
reduction. Lower CPU work, RSS, and wall time are the confirmed benefits.

## Full npm benchmark

Five timed runs per scenario after one warmup. Scenarios interleave within
suites; the complete baseline pass preceded the candidate pass. Both use
the same saved native layout and standalone binary. The baseline host has
shared handlers; the candidate adds only the parser budget changes.
[before.json](./before.json), [after.json](./after.json) retain all samples,
versions, parity, context switches, utilization, and cgroup CPU pressure.

| Scenario                     | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| ---------------------------- | ----------------------: | ---------------------: | ---------------------------: |
| Stock ESLint (control)       |           5,830 → 6,010 |        10,380 → 10,580 |            1,026.3 → 1,012.2 |
| Stock lintrs, child process  |           8,820 → 8,730 |        12,460 → 11,090 |                651.4 → 528.1 |
| Stock lintrs, in process     |           6,970 → 6,680 |         10,030 → 8,860 |                742.3 → 629.7 |
| Custom ESLint JS (control)   |           4,270 → 4,140 |          7,990 → 8,010 |                962.0 → 925.3 |
| Custom lintrs JS             |           1,640 → 1,580 |          2,690 → 2,350 |                466.7 → 399.6 |
| Custom lintrs Rust (control) |               950 → 970 |          1,420 → 1,370 |                310.3 → 308.6 |

The stock suite retains 581 diagnostics and zero differences from ESLint.
Custom lintrs retains 362 diagnostics versus ESLint's 355; its seven
existing inference differences are unchanged. The Rust-only scenario
bypasses JavaScript parsing and is a control. Controls also drift, which is
why the alternating comparison above is the main effect estimate.

Stock in-process cgroup some-pressure medians were 10.6 → 10.2 ms, with
overlapping ranges. This idle-run pressure change is too small and noisy to
claim a contention reduction. Context switches and pressure are retained
alongside CPU work so future loaded-run studies can distinguish them.

Reproduce the complete passes with the benchmark helper from #26:

```sh
RUNS=5 npm run bench -- --host bench/.work/variants/before/host --out /tmp/before.json
RUNS=5 npm run bench -- --host bench/.work/variants/after/host --out /tmp/after.json
```

For the recorded passes, both commands also supplied `--native` with the
saved pre-serialization layout and `--binary` with a copy of its standalone
executable outside that layout, preventing adjacent-binding auto-discovery.
The recorded revision is `06e0232+working-tree` because host variants and
measurement support were prepared before their separate commits.

## Untyped check

A three-round alternating check uses the same date-fns source tree with only
`no-debugger` enabled, no type project, and no findings. All eight outputs
match, including warmups. Median CPU fell 470 → 370 ms and peak RSS
212.7 → 134.3 MiB. Wall medians were 300 → 270 ms, but candidate samples
ranged 270–420 ms: this short check does not establish a general untyped
wall-time speedup. It does not cover large, parser-heavy generated files.
[Raw samples](./untyped.json).

## Private workspace scope

A separate comparison uses the lint configuration and pinned v0.0.9
runtime/SDK of a private TypeScript workspace, at a fixed revision, with a
real 44-file lint input selection. The workspace's normal scoped lint also
passed (17 tasks). The timed comparison invokes that pinned CLI directly,
retaining the rollout configuration, typed-native/adaptive-query flags,
primary-file manifest, declarations, and `--concurrency off`; only
`LINTRS_HOST_DIR` varies between the same two host snapshots as above.
Both snapshots contain the shared-handler patch. The native binding is
identical between variants.

Five rounds alternate order after one warmup each, without profiling or
lint caches. All twelve diagnostic digests and selected-file coverage
digests match, including warmups.
[Aggregate samples](./private-workspace.json) contain no source or diagnostics.

| Metric                  | Before median | After median |                 Change |
| ----------------------- | ------------: | -----------: | ---------------------: |
| Wall ms                 |        12,220 |       11,740 |                  −3.9% |
| CPU ms                  |        50,990 |       47,980 |                  −5.9% |
| Peak RSS MiB            |       8,956.6 |      8,877.6 |                  −0.9% |
| Average CPU percent     |         419.6 |        411.1 | −8.5 percentage points |
| Cgroup some-pressure ms |         186.2 |        205.5 |                 +10.3% |

CPU and RSS decrease in all five paired rounds; wall decreases in four.
Pressure increases and its ranges overlap: this does **not** establish
less contention. This workspace needs much more memory than date-fns, and
the parser change accounts for only a small part of that footprint.

One separate baseline timing run attributed 4,913 ms to project build,
2,791 ms to configuration load, and 766 ms to rule execution out of
11,881 ms total. Those instrumented phase timings are directional follow-up
leads, not additional performance comparisons; configuration and project
construction dominate this scope. Raw private profiles and diagnostics
remain outside this repository. No repo-wide lint was run.

## Controlled contention check

This separate experiment validates the metrics; it is **not** a before/after
claim about the parser patch. The unmodified `0edf785` host runs on CPU 0,
with and without one competing CPU-bound process pinned to the same CPU.
Each of three rounds alternates conditions, after one warmup each. The
competing process has a 45-second deadline and is killed after each sample.
All eight diagnostic outputs match.
[Raw samples](./contention-control.json),
[driver](./contention-control.mjs).

| Metric                      | Alone, median | With competing process, median |
| --------------------------- | ------------: | -----------------------------: |
| Wall ms                     |         8,690 |                         15,990 |
| CPU ms                      |         8,680 |                          8,900 |
| Average CPU percent         |          99.9 |                           55.7 |
| Cgroup CPU some-pressure ms |         2,841 |                         14,241 |
| Involuntary switches        |         8,826 |                          7,514 |

Wall time nearly doubles while CPU work changes little. Involuntary
switches actually decrease, illustrating why they cannot stand in for
scheduler wait time. Cgroup PSI includes other work in the cgroup and is
reported as an environment signal, not per-linter delay. The kernel has
`sched_schedstats=0`; per-thread scheduler wait-time counters are unavailable.
The cgroup has no CPU quota and no recorded throttling. Do not interpret
zero unavailable scheduler counters as no contention.

## Reproduce

Build the native layout once and preserve two host copies below the checkout
so their imports resolve the same dependencies. Use the shared-handler
revision `06e0232` for `before`, and this PR's host for `after`:

```sh
npm ci
cargo fetch --locked
npm run build:native
mkdir -p bench/.work/variants/before bench/.work/variants/after/host
git archive 06e0232 host | tar -x -C bench/.work/variants/before
cp -R host/. bench/.work/variants/after/host/
RUNS=9 node docs/bench/parser-threads/compare.mjs \
  bench/.work/variants/before/host bench/.work/variants/after/host \
  /tmp/parser-threads.json
```

Set `NATIVE_LAYOUT` to a saved native-layout directory to use a specific
build. Both variants always use the same layout. Keep `TIMING`,
`LINTRS_TYPE_PROFILE`, `LINTRS_OXLINT_THREADS`, lazy-object flags, and V8
profiling unset. The driver sets typed-native, true-bulk, and contextual-batch
flags to match the standard in-process benchmark scenario.

For the untyped check, create `bench/.work/date-fns/eslint.untyped.mjs`:

```js
export default [
  {
    files: ["**/*.ts"],
    ignores: ["**/test.ts", "**/test.*.ts", "**/index.ts"],
    rules: { "no-debugger": "error" },
  },
];
```

Then repeat the comparator with `BENCH_CONFIG=eslint.untyped.mjs RUNS=3`.
On Linux with CPU 0 available and a readable cgroup CPU-pressure file, the
controlled contention experiment is:

```sh
node docs/bench/parser-threads/contention-control.mjs \
  bench/.work/variants/before/host /tmp/contention.json
```

## Verification and limits

The final eager typed-native selection passed 73 tests with zero
failures/skips: `bench-time`, `concurrency`, `engine-workers`,
`engine-typed-checker`, `engine-typed-projects`, `typed-native`,
`engine-rules`, `engine-discovery`, and `timing`, each `host/*.test.mjs`.
This includes parallel versus serial diagnostic equality, reusable workers,
thread-override parity and invalid-budget errors, typed-rule parity, native
conversion, configuration, findings, and failure behavior. The lazy-object/
adaptive selection (`node-maps`, `operator-types`, `mapped-types`, `timing`,
`typed-native`) passed another 18 tests with zero failures/skips. Syntax,
Prettier, Rust formatting, and typed-native Clippy checks passed. The full
host suite was not run.

The performance comparisons above use a single JavaScript worker; they do
not establish a speedup under `--concurrency`, on macOS, under cgroup CPU
quotas, or across a complete monorepo. An explicit parser-thread override
remains available for workloads with different tradeoffs.
