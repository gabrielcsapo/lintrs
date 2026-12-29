---
description: "Write type-aware lint rules in Rust: implement the lintrs Rule trait, query the TypeScript checker directly, and export rules with export_rules!."
---

# Rust rules

A Rust rule is a shared library lintrs loads in-process: it queries the same
checker as typed JS rules and skips the JS rule runtime. It is enabled and
configured exactly like a JS rule. Rust rules run on TypeScript project
files only — never on `.graphql`.

Use `lintrs --require-native` to verify that every enabled rule in the selected
files runs in Rust. It rejects JavaScript rules, including rules enabled by
inline comments, before linting. With `--quiet`, only error-level rules are
required to be native, matching the rules that command executes. This is a
coverage gate for migrations; it does not compare the behavior of rule ports.

## The same rule, in Rust

This is `call-returns-union` from [JavaScript rules](./js-rules), as a
`cdylib` crate:

<!-- example: examples/rules/typescript-rust/src/lib.rs -->

```rust title="src/lib.rs"
use lintrs::native::{Rule, RuleContext};
use lintrs::ts::ast::{Kind, Node};
use lintrs::ts::checker::TypeFlags;
use lintrs::ts::core::P;

/// Reports call expressions whose result type is a union.
#[derive(Default)]
struct CallReturnsUnion;

impl Rule for CallReturnsUnion {
    fn listens_to(&self, kind: Kind) -> bool {
        kind == Kind::CallExpression
    }

    fn visit(&self, node: P<Node>, context: &mut RuleContext<'_>) {
        let ty = context.checker.get_type_at_location(node);
        if ty.flags().contains(TypeFlags::Union) {
            context.report(node, "Call returns a union type");
        }
    }
}

lintrs::export_rules! {
    "call-returns-union" => lintrs::native::simple::<CallReturnsUnion>,
}
```

<!-- example: examples/rules/typescript-rust/Cargo.toml -->

```toml title="Cargo.toml"
[package]
name = "example-rules"
version = "0.1.0"
edition = "2024"
publish = false

[workspace]

[lib]
crate-type = ["cdylib"]
```

<!-- example: examples/rules/typescript-rust/index.mjs -->

```js title="index.mjs"
import { nativePlugin } from "@lintrs/cli/native";

export default nativePlugin({
  name: "example",
  rules: ["call-returns-union"],
  crate: new URL("./", import.meta.url),
});
```

For [`--fix-type`](/reference/cli#fixing-problems), give each rule its ESLint
`meta.type` (`problem`, `suggestion` or `layout`) with `nativePlugin`'s
`meta` option, as in `meta: { "call-returns-union": { type: "problem" } }`.

A Rust rule is taken to need type information. Where a config turns type
checking off, as typescript-eslint's `disableTypeChecked` does, it fails with
an error, so turn it off for those files too. If a rule only reads syntax, set
`docs: { requiresTypeChecking: false }` in its `meta`: it then runs on the file
alone, without its imports or the standard library. Projects given explicitly
with `parserOptions.lintrsProjects` stay available to Rust rules on those
files, types included.

## `RuleContext`

| Member                                                      | What it is                                                  |
| ----------------------------------------------------------- | ----------------------------------------------------------- |
| `source_file`                                               | the tsrs `SourceFile`                                       |
| `program`                                                   | the shared `Program`                                        |
| `checker`                                                   | `&mut tsrs_checker::Checker`                                |
| `options`                                                   | `lintrs::native::Value`: first element of the config array  |
| `cache::<T>()`                                              | `Arc<Mutex<T>>` shared across files in this program/checker |
| `report(target, message)`                                   | report a diagnostic                                         |
| `report_with_id(target, message, message_id, node_type)`    | report with ESLint metadata; returns the diagnostic         |
| `report_with_fix(target, message, Fix { pos, end, text })`  | report with an autofix                                      |
| `report_with_suggestions(target, message, Vec<Suggestion>)` | report with suggestions                                     |

A target is a node (`P<Node>`, its token range) or a `{ pos, end }` range in
tsrs **UTF-8 byte offsets**. lintrs converts to ESLint's UTF-16 locations.
`initialize` runs once per file before traversal; `listens_to` picks node
kinds, `visit` runs before its children, and the optional `exit` callback runs
after its children. Use `exit` for rules that need the same ordering as
ESLint's `:exit` listeners.

For expensive graph analysis, use `context.cache::<MyCache>()` rather than a
global map keyed by raw program pointers. The cache is scoped to the snapshot,
project, checker, library, rule id and options. A checker replacement gets a
fresh cache, and releasing the snapshot releases its caches. Rule instances
themselves are still created per file.

## Exporting

`lintrs::export_rules!` maps names to constructors
(`fn(&Value) -> Result<Box<dyn Rule>, String>`) and emits the `lintrs_rules_v0`
entry point with the ABI fingerprint.

- `lintrs::native::simple::<R>`: constructor for `Default` rules without
  options.
- With options: write a constructor; `Err` fails the lint. Example:
  `rename-value` in `fixtures/native/demo-rules/src/lib.rs`.

## Dependencies

lintrs builds crates with
`cargo rustc --extern lintrs=<liblintrs_rule_api> -L dependency=<sdk/deps>`.
`lintrs` is the rule API crate (`lintrs-rule-api`): `lintrs::native`,
`lintrs::ts` and `export_rules!`, built on tsrs, `serde` and `serde_json`. The
rule and the host share one copy of it. The SDK holds only that crate's
dependency closure, so:

- Don't depend on `lintrs` or crates in the SDK (`serde`, `serde_json`, tsrs
  crates, `regex`, …); the build fails.
- Use the re-exports: `lintrs::native::{serde, serde_json, Value}`,
  `lintrs::ts::{ast, checker, compiler, core, scanner}`. SDK crates are also
  available under their own names without being declared.
- For typed options, derive `serde::Deserialize` and read them with
  `lintrs::native::serde_json::from_value`. Example: `banned-names` in
  `fixtures/native/demo-rules/src/lib.rs`.
- Declare every other crate in your `Cargo.toml`.
  `fixtures/native/casing-rules` uses `camino`. Earlier SDKs held
  all of lintrs' dependencies (`oxc_*`, `clap`, `smallvec`, …), and a rule
  could use them without declaring them. Now a rule must declare them.

See also: [Packaging](./packaging), [run-time requirements](./limitations#native-rules),
[Native rules API](/reference/native-api).
