---
description: "What lintrs does not support yet: TypeScript 7 semantics, single-project limits, oxc's parsing errors, native-rule requirements, and the native library JavaScript and typed rules need."
---

# Limitations

lintrs is experimental. It never falls back to ESLint: a failed run exits `2`.

- **Platforms**: macOS arm64, Linux x64; Node 24.
- **TypeScript 7 semantics**: tsrs differs from TypeScript 5.x in places.
  Unsupported checker features are reported, not skipped.
- **One project**: no multiple explicit TypeScript projects. Prebuild
  project-reference declarations; freshness isn't checked.
- **Unsupported config**: see [Configuration](./configuration#not-supported).
- **Parsing errors**: oxc parses every file, whatever `parser` the config
  names, as a module or a script as its `sourceType` says. A file it
  rejects gets ESLint's fatal parsing error at oxc's position, with oxc's
  message. Columns are one-based, as with ESLint's default parser;
  typescript-eslint reports its parsing errors one column lower. Early
  errors, such as a redeclared `let`, are parsing errors except under
  typescript-eslint's parser, which leaves them to rules, as ESLint does.
  oxc accepts JSX in every `.js` file and the latest syntax whatever the
  `ecmaVersion`, where ESLint's default parser may reject the file.
- **Files with no enabled JavaScript rule** (only native rules, or none) are
  not parsed by oxc and get no parsing error. If one does not parse, its
  directive comments are ignored.

## Native rules

- Need the in-process binding (`lib/liblintrs.node`) and a TypeScript project
  for each file. The pipe transport can't host them.
- Locked to the exact lintrs and `rustc` ([Version lock](./packaging#version-lock)).

## JavaScript and typed rules need the bundled native library

Install lintrs through npm or a release archive. Both include
`lib/liblintrs.node`, which parses files for JavaScript rules and lets lintrs
answer type questions inside the same process as the rules; that is the setup
the [benchmarks](/benchmarks) measure.

A `lintrs` executable without that file next to it, such as one built with
`cargo build`, runs JavaScript rules only with a native layout elsewhere: the
checkout's `target/lintrs-native` (`npm run build:native`), `LINTRS_NATIVE_HOME`
or `LINTRS_IN_PROCESS_BINDING`. It asks a separate process for every type, so
typed rules run slower than under ESLint: about 4.1 s against 2.6 s on
date-fns with `recommendedTypeChecked`.
