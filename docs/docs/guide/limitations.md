---
description: "What lintrs does not support yet: TypeScript 7 semantics, single-project limits, pinned oxlint internals, native-rule requirements, and why typed JS rules run slower than under ESLint."
---

# Limitations

lintrs is experimental. It never falls back to ESLint: a failed run exits `2`.

- **Platforms**: macOS arm64, Linux x64; Node 24.
- **TypeScript 7 semantics**: tsrs differs from TypeScript 5.x in places.
  Unsupported checker features are reported, not skipped.
- **One project**: no multiple explicit TypeScript projects. Prebuild
  project-reference declarations; freshness isn't checked.
- **Unsupported config**: see [Configuration](./configuration#not-supported).
- **oxlint 1.83.0 exactly**: lintrs imports its unstable internals
  (`dist/lint.js`, `dist/bindings.js`, `dist/workspace.js`).
- **Parser threads**: parallel parser isolation needs Linux x64 glibc.

## Native rules

- Need the in-process binding (`lib/liblintrs.node`) and a TypeScript project
  for each file. The pipe transport can't host them.
- Locked to the exact lintrs and `rustc` ([Version lock](./packaging#version-lock)).

## Typed JavaScript rules are slower than ESLint

lintrs parses and runs untyped rules faster than ESLint, but typed
JavaScript rules (typescript-eslint's `recommendedTypeChecked`, for example)
currently run slower overall; see [Benchmarks](/benchmarks). The cost is
structural:

- Under ESLint, typescript-eslint calls TypeScript in the same JavaScript
  process: asking for a type is a function call that returns an object.
- Under lintrs the checker runs in Rust. Every answer crosses from Rust to
  JavaScript (**Crossing**) and is turned into the TypeScript-shaped objects
  those rules expect (**Adapter**).

On date-fns, the checker work itself is cheaper than TypeScript's, and
untyped work is faster, but crossing and adapter together cost about as much
as the whole difference. Measured, not guessed: the adapter's time goes to
building objects for the answers rules actually use, not to its proxies
(replacing them with classes would save under 1%), so incremental tuning
narrows the gap without closing it.

[Sharing adapter proxy handlers](https://github.com/gabrielcsapo/lintrs/tree/main/docs/bench/shared-handlers)
reduced peak RSS by about 2% in a date-fns comparison. CPU and wall-time
ranges overlapped; that change does not establish a speedup or remove the
result-conversion cost. The report includes full benchmark samples and a
direct interleaved comparison with byte-identical diagnostics.

A separate [parser-thread comparison](https://github.com/gabrielcsapo/lintrs/blob/main/docs/bench/parser-threads/README.md)
found that the single JavaScript worker also paid for excess parser threads.
The default is now one parser thread per worker; an explicit
`LINTRS_OXLINT_THREADS` override remains available for parser-heavy workloads.
This reduces CPU and parser-buffer costs without changing the type-answer
conversion described above.

A [response-ordering comparison](https://github.com/gabrielcsapo/lintrs/blob/main/docs/bench/response-order/README.md)
addresses repeated map rebuilding inside checker responses. Already ordered
objects now return directly; other objects retain canonical field order by
sorting their existing map. Warm native-query CPU improved 7.5–22.4%, while
the full lint benchmark showed no consistent CPU, RSS, or wall-time gain.
Node-API conversion remains a separate cost.

An [inline response-key comparison](https://github.com/gabrielcsapo/lintrs/blob/main/docs/bench/inline-response-keys/README.md)
targets that conversion by keeping the first eight property-name handles
inside each response encoder. Warm native-query CPU improved 4.5–5.5%, with
unchanged response digests; wider responses retain a hash-table fallback.
These targeted measurements do not establish an equivalent whole-linter
speedup or a memory or contention improvement.

A [single-map type-response comparison](https://github.com/gabrielcsapo/lintrs/blob/main/docs/bench/single-type-response-map/README.md)
removes the intermediate map used to assemble optional fields. Warm Rust
processing improved 3.7–7.2%; total native-query CPU improved consistently
only at the largest measured batch size (2.6%). Complete lint gains remain
inconclusive. Both revisions have the two mapped-type checker failures
documented in that report.

[Reserving mandatory type-response fields](https://github.com/gabrielcsapo/lintrs/blob/main/docs/bench/type-response-capacity/README.md)
reduces another allocation cost while constructing checker answers. Batched
warm native-query CPU improved 3.3–4.0%; single-response calls were
inconclusive. This remains incremental conversion work, with the adapter
and the rest of lint execution still contributing to the total.

A [typed-input decoding comparison](https://github.com/gabrielcsapo/lintrs/blob/main/docs/bench/typed-input-decoding/README.md)
addresses argument conversion with bounded inline ancestor storage, named
prototype lookups, and validated array reservation. Argument-conversion
medians improved 8.3–12.5% in warm native queries; total query CPU improved
0.9–1.9%. This does not establish an equivalent whole-linter gain.

A [typed object-reservation comparison](https://github.com/gabrielcsapo/lintrs/blob/main/docs/bench/typed-object-reservation/README.md)
reserves input maps from their validated enumerated field count. Warm
four-field queries reduce argument-conversion time 5.8% and total CPU
1.4%; three-field controls and complete lint gains remain inconclusive.
Undefined or deleted fields can leave reserved capacity unused.

A [numeric node-range comparison](https://github.com/gabrielcsapo/lintrs/blob/main/docs/bench/numeric-node-ranges/README.md)
addresses allocation in the adapter's node-map indexes. Packing ordinary
integer offsets into exact numeric keys reduced isolated map-workload CPU
by 18.0% and retained map heap by 13.7%; large offsets keep a string-key
fallback. Whole-linter CPU, RSS, wall time, and contention remain inconclusive.

A [small range-key comparison](https://github.com/gabrielcsapo/lintrs/blob/main/docs/bench/small-range-keys/README.md)
keeps offsets in 30-bit numeric keys for files shorter than 32,768 code units.
Isolated node-map CPU improves 7.6%, wall time 8.0%, and retained map heap
16.3%. Larger files retain wide keys; complete lint and contention gains
remain inconclusive.

The following [temporary start-set comparison](https://github.com/gabrielcsapo/lintrs/blob/main/docs/bench/node-map-start-allocation/README.md)
removes per-node sets when a node has no modifier aliases. Isolated node-map
CPU improved another 8.1% against the numeric-key parent. Retained map heap
was unchanged, and complete lint runs did not establish overall CPU, RSS,
wall-time, or contention gains.

A [node-map lookup comparison](https://github.com/gabrielcsapo/lintrs/blob/main/docs/bench/node-map-lookups/README.md)
caches numeric kind lists per SDK enum, counts matching nodes without
temporary arrays, and removes a redundant cache read. Isolated map-workload
CPU improves 2.6% and wall time 2.3%; retained map heap is unchanged.
Complete lint and contention gains remain inconclusive.

What changes the picture:

- **Rules written in Rust** skip both costs: they query the checker directly.
  The same custom typed rule is about 3× faster than under ESLint (see
  [Benchmarks](/benchmarks) and [Rust rules](./rust-rules)).
- **Profiling** shows where a given config spends its time:
  `TIMING=1 lintrs …` splits each rule into its own code, adapter, checker
  work and crossing ([Profiling rules](./profiling)).
