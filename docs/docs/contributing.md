# Contributing

## Build from source

Needs Node ≥ 24 and Rust 1.99 (pinned by `rust-toolchain.toml`; `rustup`
picks it up).

```sh
npm ci
cargo fetch --locked
npm run build:native
```

`npm run build:native` (`scripts/build-native.mjs`):

1. builds the release binary, the shared `liblintrs_rule_api` and
   `liblintrs`, and the `liblintrs.node` wrapper (the shared half in
   `target/native`, with `-C prefer-dynamic`);
2. fixes install names and rpaths (`@rpath` + `@loader_path` on macOS,
   `$ORIGIN` on Linux) and copies the shared libstd;
3. stages:

```txt
target/lintrs-native/
  bin/lintrs                   # CLI; finds lib/liblintrs.node automatically
  lib/liblintrs_rule_api.{dylib,so} # rule API + tsrs + serde; rules link it
  lib/liblintrs.{dylib,so}     # the rest of lintrs; links the rule API
  lib/liblintrs.node           # thin Node addon wrapper (napi entry)
  lib/libstd-*.{dylib,so}     # shared libstd the dylib and rules link against
  rules/typescript/           # crates/typescript-rules, prebuilt
  sdk/deps/                   # metadata of the rule API's dependencies
```

A binary built from the checkout finds the host modules in `host/`. `sdk/` is staged for development only; releases ship it as the
separate `lintrs-sdk-*` tarball and the `@lintrs/sdk` npm packages.

Build a relocatable distribution (`dist/lintrs-<version>-<target>/` and its
`.tar.gz`):

```sh
npm run dist
```

## Tests

```sh
cargo test --locked -p lintrs
cargo test --locked -p tsrs_api           # vendored tsrs_api, including lintrs' extensions
npm run build:native                      # JavaScript rules need lib/liblintrs.node
node host/native/build.mjs crates/typescript-rules --check  # after build:native
npm run test:host   # `pretest:host` runs `cargo build --locked` first
```

Host fixtures compare unchanged rules against ESLint: messages, fixes,
suggestions, suppressions and UTF-16 locations. Guards keep ESLint's lint
engine and the JS TypeScript checker out of the native host. The `lintrs_`
tests in `vendor/tsrs_api` cover the query, symbol-index and
checker-lifecycle extensions.

## The typescript-eslint rules in Rust

`crates/typescript-rules` ports rules from one typescript-eslint release, named
in `src/lib.rs` and the [guide](/guide/typescript-rules). To move to a newer
one, port the changes to the rules' sources, refresh the cases in
`host/test-support/typescript-eslint` from its tests, and run
`host/native-typescript.test.mjs`.

## The vendored oxlint runtime

`vendor/oxlint-runtime` is oxlint's JS plugin runtime (the code that runs
ESLint rules over oxc's AST), bundled from oxc's sources at the release the
oxc crates in `Cargo.toml` come from. lintrs's Rust parses each file into the
memory the runtime reads (`src/raw_transfer.rs`), so the two must stay on the
same oxc release. Its README covers how to update both together.

## The vendored tsrs_api

`vendor/tsrs_api` is tsrs's `tsrs_api` crate with lintrs' extensions, which
need its crate-private checker internals. The other tsrs crates are ordinary
git dependencies. Its README covers what changed and how to update tsrs; the
code keeps upstream's formatting, so `cargo fmt` skips it.

Native binding tests run in two mutually exclusive modes:

```sh
# eager typed native
LINTRS_TYPED_NATIVE=1 LINTRS_IN_PROCESS_BINDING="$PWD/target/lintrs-native/lib/liblintrs.node" \
LINTRS_BINARY="$PWD/target/lintrs-native/bin/lintrs" LINTRS_TEST_BINARY="$PWD/target/lintrs-native/bin/lintrs" \
LINTRS_COMPACT_DECLARATIONS=1 LINTRS_FUSED_SYMBOLS=1 \
LINTRS_TRUE_BULK=1 LINTRS_CONTEXTUAL_BATCH=1 \
npm run test:host

# lazy objects
LINTRS_TYPED_NATIVE=1 LINTRS_IN_PROCESS_BINDING="$PWD/target/lintrs-native/lib/liblintrs.node" \
LINTRS_BINARY="$PWD/target/lintrs-native/bin/lintrs" LINTRS_TEST_BINARY="$PWD/target/lintrs-native/bin/lintrs" \
LINTRS_LAZY_OBJECTS=1 LINTRS_LAZY_PREFETCH=1 LINTRS_ADAPTIVE_FACTS=1 \
npm run test:host
```

## Docs

```sh
npm run docs:dev      # dev server
npm run docs:build    # build into docs/doc_build
```

The site uses [Rspress](https://rspress.rs) with its own `docs/package.json`.
Add pages under `docs/docs/` and list them in `rspress.config.ts`.
