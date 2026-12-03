---
description: "What lintrs does not support yet: TypeScript 7 semantics, single-project limits, pinned oxlint internals, native-rule requirements, and the native library typed rules need."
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

## Typed rules need the bundled native library

Install lintrs through npm or a release archive. Both include
`lib/liblintrs.node`, which lets lintrs answer type questions inside the same
process as the rules; that is the setup the [benchmarks](/benchmarks) measure.

A `lintrs` executable without that file next to it, such as one built with
`cargo build`, still works, but it asks a separate process for every type.
Typed rules then run slower than under ESLint: about 4.1 s against 2.6 s on
date-fns with `recommendedTypeChecked`.
