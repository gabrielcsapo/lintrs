# Avoid temporary start sets for ordinary AST nodes

Measured December 1, 2026 on Linux x64, AMD EPYC 9R14, 16 available CPUs,
123 GiB RAM, Node 24.22.3, Rust 1.96.0, compiler `c21a36ef`.
Parent: `f9088ab`, the numeric-range change in
[#34](https://github.com/gabrielcsapo/lintrs/pull/34), on 0.0.11.
All inputs are public or generated fixtures.

## Change

Node-map construction allocated a temporary `Set` for every compiler node,
including identifiers and literals with only one start position. It now
indexes the ordinary start directly. Nodes with modifiers retain a set to
deduplicate export/default aliases, and source files retain their zero-start
alias. Modifiers are read once per node. The durable range and kind indexes
are unchanged.

This follows the node-map hotspot in the
[0.0.11 profile](../numeric-node-ranges/profile.json). It reduces transient
allocation while constructing the adapter's indexes; it does not remove
native conversion or the rest of the compatibility adapter.

## Isolated node-map workload

The [existing driver](../numeric-node-ranges/compare-maps.mjs) alternates
seven rounds in fresh Node processes. It uses the actual pinned SDK and
typescript-eslint to parse 256 documented, exported declarations outside
timing, then constructs 1,000 maps and resolves all identifiers after
20 warmups. [Raw samples](./node-maps.json):

| Metric              |     Parent median (range) |  Candidate median (range) | Change |
| ------------------- | ------------------------: | ------------------------: | -----: |
| CPU ms              |       747.7 (736.4–763.2) |       686.8 (673.3–713.6) |  −8.1% |
| Wall ms             |       708.8 (704.2–725.0) |       648.9 (634.6–674.3) |  −8.4% |
| Retained heap bytes | 200,664 (200,664–200,744) | 200,808 (200,728–200,808) |  +0.1% |

CPU and wall time improve in all seven pairs. All mapped-name digests
match. Retained heap, measured after explicit GC around one live map,
is effectively unchanged: the removed sets were temporary. This fixture
isolates map construction and lookup rather than whole-linter performance.

## Alternating complete lint runs

Seven timed rounds after one warmup per variant alternate order each round.
The native binary and binding stay fixed at 0.0.11. Only the saved host
changes. The workload is date-fns v4.1.0, commit
`313b902b9a72c64501074db9bc2b9897d2db5140`, 1,228 files,
`recommendedTypeChecked`. All 16 complete JSON diagnostic outputs,
including warmups, have the same digest. [Raw samples](./interleaved.json):

| Metric               | Parent median (range) | Candidate median (range) |
| -------------------- | --------------------: | -----------------------: |
| CPU ms               |   8,500 (8,420–8,790) |      8,560 (8,460–8,630) |
| Wall ms              |   6,500 (6,360–6,700) |      6,380 (6,330–6,560) |
| Peak RSS MiB         |   629.6 (615.2–661.9) |      631.8 (589.8–632.8) |
| CPU utilization      |  132.0% (128.8–135.0) |     133.6% (130.5–135.3) |
| Involuntary switches |   1,801 (1,280–5,122) |      2,076 (1,242–3,464) |
| Voluntary switches   |   8,424 (8,027–8,890) |      8,393 (7,983–8,986) |
| CPU PSI some ms      |  9.416 (7.351–14.280) |     9.141 (5.857–16.206) |
| CPU PSI full ms      |   4.673 (3.356–5.625) |      4.225 (3.224–7.453) |

Whole-linter CPU is 0.7% higher and wall time 1.8% lower by median, with
overlapping ranges. CPU improves in three pairs, wall time in five, and
RSS in three. These observations do not establish an overall CPU, wall-time,
or peak-memory improvement. CPU utilization is CPU divided by wall time,
100% per core. Context switches and cgroup CPU PSI are contention indicators,
not lock-wait measurements; PSI includes other cgroup processes. Overlapping
ranges do not demonstrate reduced contention.

## Complete npm benchmark

One warmup and five timed samples per scenario, interleaved within suites;
the parent pass preceded the candidate pass. Saved hosts isolate this change,
with the native layout and standalone executable held fixed. The JSON
revision field describes the checkout rather than the saved host.
[Before samples](./before.json), [after samples](./after.json):

| Scenario              | Wall ms, before → after | CPU ms, before → after | Peak RSS MiB, before → after |
| --------------------- | ----------------------: | ---------------------: | ---------------------------: |
| Stock ESLint control  |           6,010 → 6,020 |        10,640 → 10,590 |            1,030.9 → 1,019.4 |
| Stock child transport |           8,620 → 8,520 |        10,960 → 10,980 |                527.4 → 524.9 |
| Stock in process      |           6,420 → 6,470 |          8,660 → 8,580 |                628.6 → 631.2 |
| Custom ESLint control |           4,310 → 4,260 |          8,070 → 8,070 |                943.5 → 955.8 |
| Custom JS in process  |           1,570 → 1,560 |          2,310 → 2,290 |                398.0 → 400.3 |
| Custom Rust control   |               960 → 950 |          1,420 → 1,410 |                308.3 → 309.8 |

Stock in-process CPU is 0.9% lower, wall time 0.8% higher, and RSS 0.4%
higher by median. Ranges overlap, consistent with the inconclusive whole-run
comparison above. Stock retains exact ESLint parity (581 messages). Custom
lintrs retains seven existing extra findings (362 versus 355), without
message-text differences.

Stock in-process utilization is 134.5% → 133.1%, voluntary/involuntary
switch medians 8,482/2,489 → 8,443/2,819, and PSI some/full
11.212/4.218 → 7.471/3.807 ms. Custom JS utilization is 145.3% → 147.7%,
switches 5,416/982 → 5,591/936, and PSI 4.224/1.553 → 4.142/1.792 ms.
Overlapping ranges do not establish reduced contention.

## Reproduce

Save each revision's `host/` under ignored `bench/.work`, keeping one fixed
0.0.11 native layout. Run benchmarks independently of compilation and tests.

```sh
node docs/bench/numeric-node-ranges/compare-maps.mjs \
  bench/.work/before/host bench/.work/after/host target/fixed-native \
  /tmp/node-maps.json
RUNS=7 node docs/bench/numeric-node-ranges/compare-hosts.mjs \
  bench/.work/before/host bench/.work/after/host target/fixed-native \
  /tmp/interleaved.json
RUNS=5 npm run bench -- --host bench/.work/before/host \
  --native target/fixed-native --binary target/standalone/lintrs --out /tmp/before.json
RUNS=5 npm run bench -- --host bench/.work/after/host \
  --native target/fixed-native --binary target/standalone/lintrs --out /tmp/after.json
```

The standalone executable must sit outside the native layout, preventing
adjacent binding discovery from changing the child-transport scenario.

## Verification

Focused node-map and eager typed-checker/batching tests: 21 passed, two
lazy-only cases skipped. Lazy typed-checker/batching tests: 16 passed,
zero skipped. Added alias coverage checks decorator exclusion,
export/default aliases, and stopping at a different modifier. Existing
coverage checks duplicate aliases, source-file starts, ambiguity, identities,
and typed diagnostic parity.

`npm run format:check` and `git diff --check` pass. The native code,
dependencies, and benchmark drivers are unchanged.
