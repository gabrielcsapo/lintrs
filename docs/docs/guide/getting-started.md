---
description: Install lintrs and lint your project in a minute.
---

# Install and run

Requires Node ≥ 24; packages ship for macOS arm64 and Linux x64. npm installs
the right prebuilt binary for your platform.

## 1. Install

```sh
npm i -D @lintrs/cli
```

lintrs uses your project's own ESLint when there is one, and otherwise the
ESLint 9 it installs with, so a project does not need `eslint` as a
dependency of its own. Plugins your config imports still do.

## 2. Lint

```sh
npx lintrs --config eslint.config.mjs src
```

## 3. Fix

```sh
npx lintrs --config eslint.config.mjs --fix src
```

As with ESLint, `--fix` applies the fixes rules offer and writes the changed
files, then reports what is left. Preview first with `--fix-dry-run -f json`
(the fixed text is in each result's `output`), or limit fixes to some kinds
with `--fix-type problem,suggestion`. See
[Fixing problems](/reference/cli#fixing-problems).

### Or download a release tarball

Grab `lintrs-<version>-<target>.tar.gz` from
[GitHub Releases](https://github.com/gabrielcsapo/lintrs/releases), extract it
and put `bin/` on `PATH`, then run `lintrs --config eslint.config.mjs src`.
To build rule crates from source you also need the SDK:
`npm i -D @lintrs/sdk` alongside `@lintrs/cli`, or
`lintrs-sdk-<version>-<target>.tar.gz` with a release tarball (see
[Packaging](./packaging#local-packages)).

## Next steps

- [Configuration](./configuration) — what's supported.
- [Editors](./editors) — VS Code, Cursor, Neovim and Helix via `lintrs --lsp`.
- [Rules](./rules) — JS and Rust rules.
- [Benchmarks](/benchmarks) — measured results.
