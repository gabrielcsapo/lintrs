# Vendored oxlint JS plugin runtime

The JavaScript side of [oxlint](https://github.com/oxc-project/oxc)'s JS
plugins (`apps/oxlint/src-js`): it loads ESLint-style rules, deserializes the
AST oxc wrote into a shared buffer, and runs the rules' visitors, selectors,
scopes and code paths over it. Licensed MIT (`LICENSE`), copyright VoidZero
Inc. & contributors. `runtime.js` also bundles the packages the runtime
depends on (ESLint's code-path analysis, `@typescript-eslint/scope-manager`,
`esquery`, `ajv` and theirs), as oxlint's own build does; their licenses are
in `THIRD-PARTY-LICENSES.md`.

- Upstream: oxc tag `oxlint_v1.96.0`, commit
  `0601085d91bc88dc2427cac98de5947d074a9ca7` (also tagged `crates_v0.161.0`),
  recorded in `build/upstream.json`.
- The oxc crates lintrs parses with are that release, `=0.161.0` in the root
  `Cargo.toml`.

## Why it is vendored

lintrs's Rust parses each file with oxc on a background thread, straight into
memory this runtime reads (`src/raw_transfer.rs`), and `host/engine.mjs`
calls the runtime directly, one file at a time. Before, lintrs drove the
`oxlint` npm package's private internals: its Rust lint loop (`bindings.r`),
minified chunk exports of `dist/lint.js` (`n`, `o`, `u`), and a generated
oxlint config file. Owning the loop removes oxlint's idle round trips, lets a
syntax error be a per-file parsing error instead of a failed run, and drops
the `oxlint` dependency; the cost is that lintrs owns the upgrades.

The runtime reads the AST straight out of the memory oxc's Rust structs
occupy, through a deserializer generated for one oxc release. The runtime and
the oxc crates must therefore come from the same release, exactly. Three
checks hold them together:

- `Cargo.toml` pins every oxc crate lintrs uses with `=`, and a test
  (`every_oxc_crate_is_the_runtime_release` in `src/raw_transfer.rs`) fails
  if any oxc crate in `Cargo.lock` is another release than
  `build/upstream.json`'s `oxcCrates`.
- `layout_matches_the_vendored_runtime` and `layout_matches_the_allocator`
  compare the layout the Rust side writes (buffer geometry, metadata
  positions, `Program`, `Comment` and token layout) with the runtime's
  constants and with oxc's allocator.
- At startup the host compares `rawTransferLayout()` from the native binding
  with the same constants in the runtime it loaded, and refuses to lint on a
  mismatch, so a stale binding cannot feed a newer runtime.

`host/raw-transfer.test.mjs` compares what rules see (every token, comment,
node, range and location in files with a BOM, a hashbang, CRLF and U+2028
line ends, astral characters, JSX in `.js`, regular expressions and
templates) with what they saw under oxlint's own lint loop.

## What lintrs changed

Nothing in upstream's sources. `runtime.js` is built from them by
`scripts/vendor-oxlint-runtime.mjs` with oxlint's release build settings
(`apps/oxlint/tsdown.config.ts`: the `DEBUG`/`CONFORMANCE` defines and its
three transform plugins), except:

- the entry point is lintrs's `build/entry.ts`, which imports
  `plugins/index.ts` as oxlint's CLI does and re-exports, under their upstream
  names, the functions and layout constants lintrs uses (`lintFile`,
  `registerPlugin`, `setOptions`, `buffers`, the raw-transfer constants);
- the output is one unminified file, so it reads like the sources.

After bundling, the script applies `build/lintrs.patch` to `runtime.js`. It
holds every change lintrs makes to the bundle, each made there because the
host cannot reach the code it changes:

- AST shape, as ESLint and typescript-estree give it: a non-enumerable
  `members` on `TSEnumDeclaration` (an alias of `body.members`, which
  typescript-eslint rules still read), and `body: null` on a bodiless
  `declare module "x";` (code-path analysis reads it).
- Memory: the runtime replaces the global `WeakMap` with a `PatchedWeakMap`
  that tracks maps keyed by the source code. Its own class, and the scope
  manager's and esquery's per-node maps, extend or use the native `WeakMap`
  (`NativeWeakMap`), so they are not tracked and kept alive across files.
- Per-file work: settings and globals are parsed and frozen once per
  distinct JSON (small caches) instead of for every file; `addGlobals`
  builds the global variables from a per-globals list and resolves
  references in place; a rule's `options` is redefined on its context only
  when it changes; visitor keys (`Type:exit`, selectors) are parsed once,
  attribute selectors compile to direct property checks instead of calling
  into esquery on every node, parent/descendant/field selectors walk
  `node.parent` directly, `walkProgramWithCfg` records only active visitor
  steps without maintaining `ancestors`, `VisitorBase.visitChildren` and
  `ScopeManager.acquire` avoid per-node `Set` and closure allocations, and
  visit functions are sorted only when they are out of order.

Files in `build/` are lintrs's: the entry, the bundling script, the patch,
and the pinned tool and dependency versions (`package.json`,
`package-lock.json`, matching oxc's `pnpm-lock.yaml` for `apps/oxlint` at
the tag).

## Updating

The runtime and the oxc crates move together, in one commit:

1. Pick an oxlint release and the oxc crates release it was cut from (the
   release commit carries both an `oxlint_v*` and a `crates_v*` tag).
2. Update `build/upstream.json` (tag, commit, versions) and, in
   `build/package.json`, the versions oxc's `pnpm-lock.yaml` resolves for
   `apps/oxlint` (`rolldown`, `oxc-parser`, `esquery`, `ajv`, `eslint`,
   `@typescript-eslint/scope-manager`).
3. Run `node scripts/vendor-oxlint-runtime.mjs --update-lock` (or pass
   `--oxc <checkout>` to build from an existing checkout at that commit). It
   rewrites `runtime.js`, `LICENSE`, `THIRD-PARTY-LICENSES.md` and
   `build/package-lock.json`. Without `--update-lock` it rebuilds from the
   committed lockfile, which reproduces the committed `runtime.js`. If
   `build/lintrs.patch` no longer applies, the script stops: port each
   change to the new bundle, edit `runtime.js`, and regenerate the patch
   from the unpatched build (`git diff` of `runtime.js` against it).
4. Bump every `oxc_*` crate in the root `Cargo.toml` to the new `=` version
   and `OXC_VERSION` in `src/raw_transfer.rs`, then `cargo update -p` them.
5. Port changes in oxc's `convert_and_call_external_linter`
   (`crates/oxc_linter/src/lib.rs`) and the parse options of
   `crates/oxc_linter/src/service/runtime.rs` to `src/raw_transfer.rs`, and
   any change to the runtime's `lintFile`, `registerPlugin` or `setOptions`
   signatures to `host/engine.mjs`. Check `build/entry.ts` still exports
   what lintrs uses.
6. Run `cargo test --locked -p lintrs`, rebuild the native layout
   (`npm run build:native`) and run the host tests. If the parity test's
   expected output changes, check that the change is the runtime's own
   (compare with the new `oxlint` on the same fixture) before updating
   `host/test-support/raw-transfer.expected.json`.
