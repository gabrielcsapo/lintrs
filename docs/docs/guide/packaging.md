# Packaging Rust rules

Wrap a crate's rules with `nativePlugin` (from `@lintrs/cli/native`):

```js
import { nativePlugin } from "@lintrs/cli/native";

const demo = nativePlugin({
  name: "demo",
  rules: ["value-is-string", "rename-value"],
  // a local crate lintrs builds from source and caches, or prebuilt packages:
  // prebuilt: { "darwin-arm64": "@acme/demo-rules-darwin-arm64", ... }
  crate: new URL("./demo-rules", import.meta.url),
});

export default [
  {
    files: ["**/*.ts"],
    plugins: { demo },
    languageOptions: { parserOptions: { projectService: true } },
    rules: { "demo/value-is-string": "error" },
  },
];
```

lintrs loads the prebuilt package for the platform key, else builds `crate`,
else fails. Platform key: `` `${process.platform}-${process.arch}` ``, plus
`-gnu` on Linux. The plugin's rules are stubs (`meta.lintrs.native: true`)
that throw under plain ESLint.

## Prebuilt packages

```sh
npx lintrs-native <crate-dir> --out <platform package dir>
```

Output: the rule library and a `package.json` with
`"lintrs": { "library", "abi" }`. Publish one package per platform key and list
them in `nativePlugin({ prebuilt })`. Users need no Rust toolchain or SDK.

To pre-warm the local build cache or run `cargo fmt --check` and `cargo clippy`
against the ABI-matched compiler and SDK closure in CI:

```sh
npx lintrs-native <crate-dir>           # build into LINTRS_CACHE_DIR
npx lintrs-native <crate-dir> --check   # cargo fmt --check + cargo clippy
```

Hermetic build systems (such as Bazel or Nix) that invoke `rustc` directly can
emit the exact `--extern` / `-Ldependency` flags and ABI manifest without Cargo:

```sh
npx lintrs-native --runtime-dir <runtime> --sdk-dir <sdk> \
  --rustc-flags <flags-file> --manifest <package.json>
```

## Local packages

With `crate:`, lintrs builds on first use. Needs:

- the **SDK**, the prebuilt metadata rule crates compile against. It must be
  the same version as lintrs. With npm, install it next to `@lintrs/cli`:

  ```sh
  npm i -D @lintrs/sdk@<same version as @lintrs/cli>
  ```

  `@lintrs/sdk` installs the package for your platform
  (`@lintrs/sdk-darwin-arm64` or `@lintrs/sdk-linux-x64-gnu`, about 40 MB
  compressed). With a release tarball, extract
  `lintrs-sdk-<version>-<target>.tar.gz` next to `lib/` instead. lintrs looks
  in `LINTRS_SDK_DIR`, then next to `lib/`, then for `@lintrs/sdk`, and
  rejects an SDK whose version differs;

- `cargo` and the fingerprint's `rustc`. With `rustup`, lintrs selects it
  (`RUSTUP_TOOLCHAIN`); install with `rustup toolchain install <version>`.
  Without `rustup`, the `rustc` on `PATH` must match.

Builds are cached in `LINTRS_CACHE_DIR` (default `~/.cache/lintrs`), keyed by
fingerprint and source hash. Hits never run Cargo.

## Version lock

The ABI fingerprint (lintrs version, tsrs revision, `rustc` version, build id)
must match exactly; on mismatch lintrs prints both. Rule libraries link against
`lib/liblintrs_rule_api.*`, which `lib/liblintrs.*` also links: never copy or
rename either. Only the `.node` wrapper and rule libraries may move.
