---
description: "What lintrs does not support yet: TypeScript 7 semantics, single-project limits, pinned oxlint internals, native-rule requirements, and typed rules without the in-process binding."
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

## Typed rules without the in-process binding

lintrs answers type questions from a Rust checker. The npm package and the
release archives load it into the same process as the rules (the in-process
binding), and with it typed JavaScript rules run faster than under ESLint on
every [benchmark](/benchmarks) suite.

A bare `lintrs` executable with no binding next to it, such as one built with
`cargo build`, runs the checker in a separate process instead, and every type
answer travels between the two. That transport is slower than ESLint for typed
rules: about 4.1 s against 2.6 s on date-fns with `recommendedTypeChecked`.
Use the npm package or a release archive, or keep `lib/liblintrs.node` next to
the executable.
