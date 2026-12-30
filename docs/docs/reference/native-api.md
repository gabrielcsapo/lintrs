# Native rules API

Rust facade: `lintrs::native`. JavaScript facade: `@lintrs/cli/native`. Guide:
[Writing Rust rules](/guide/rust-rules).

## Rust facade (`lintrs::native`)

Defined in the `lintrs-rule-api` crate (`crates/rule-api`), which rule crates
compile against as `lintrs`; the `lintrs` crate re-exports it at the same
paths.

```rust
pub trait Rule {
    fn initialize(&self, _context: &mut RuleContext<'_>) {}
    fn listens_to(&self, kind: Kind) -> bool;
    fn visit(&self, node: P<Node>, context: &mut RuleContext<'_>);
    fn exit(&self, _node: P<Node>, _context: &mut RuleContext<'_>) {}
}

pub struct RuleContext<'a> {
    pub source_file: P<SourceFile>,
    pub program: &'static Program,
    pub checker: &'a mut Checker,
    pub options: &'a Value,
    // private: rule_id, diagnostics
}

impl RuleContext<'_> {
    pub fn cache<T: Default + Send + 'static>(&self) -> Arc<Mutex<T>>;
    pub fn node_range(&self, node: P<Node>) -> (u32, u32);
    pub fn node_text(&self, node: P<Node>) -> &'static str;
    pub fn report(&mut self, target: impl Into<ReportTarget>, message: impl Into<String>);
    pub fn report_at_location(&mut self, location: Location,
                              message: impl Into<String>) -> &mut Diagnostic;
    pub fn report_with_id(&mut self, target: impl Into<ReportTarget>,
                          message: impl Into<String>, message_id: impl Into<String>,
                          node_type: impl Into<String>) -> &mut Diagnostic;
    pub fn report_with_fix(&mut self, target: impl Into<ReportTarget>,
                           message: impl Into<String>, fix: Fix);
    pub fn report_with_suggestions(&mut self, target: impl Into<ReportTarget>,
                                   message: impl Into<String>,
                                   suggestions: Vec<Suggestion>);
}

pub enum ReportTarget {
    Node(P<Node>),              // reported over the node's token range
    Range { pos: u32, end: u32 },
}

pub struct Position { pub line: u32, pub column: i32 }
pub struct Location { pub start: Position, pub end: Option<Position> }

pub struct Fix        { pub pos: u32, pub end: u32, pub text: String }
pub struct Utf16Fix   { pub pos: u32, pub end: u32, pub text: Vec<u16> }
pub struct Suggestion {
    pub desc: String,
    pub fix: Fix,
    pub message_id: Option<String>,
    pub data: Option<Value>,
}
```

Node ranges and fix ranges use tsrs **UTF-8 byte offsets**, converted to ESLint
UTF-16 offsets. Explicit `Position` columns use UTF-16 code units.

`report_with_id` preserves ESLint message ids and ESTree node type names in
JSON output. Its returned diagnostic can also carry a fix or suggestions.
Suggestion message ids and data are optional and are preserved when supplied.
An empty replacement string deletes the selected range, for both fixes and
suggestions. Native plugins must be rebuilt with ABI `native-5`.

Set the returned diagnostic's `fix_utf16` to a `Utf16Fix` when replacement text
contains JavaScript code units that Rust strings cannot represent, such as an
unpaired surrogate. Leave its ordinary `fix` unset. The host preserves these code
units through result finalization and JSON output.

`report_at_location` preserves explicit ESLint source locations, including line
zero for configuration errors and zero-width ranges with an explicit end. Lines
are one-based (zero is allowed), and columns are zero-based UTF-16 code units;
the JSON formatter adds one to columns. A column of `-1` preserves ESLint’s
column-zero diagnostics used to report disabled directives. Set `end: None` for a start-only report.
The returned diagnostic supports the same message id, node type, fixes and
suggestions as other reports. Fix and suggestion offsets remain UTF-8 bytes,
independent of the diagnostic location.

`symbol_has_jsdoc_tag(symbol: P<Symbol>, name: &str) -> bool` checks a symbol's
JSDoc tags using the same symbol documentation lookup as the typed adapter.

### AST, source, and type helpers

- `unparen(node: P<Node>) -> P<Node>` — unwraps `ParenthesizedExpression`
  wrappers around `node`.
- `estree_parent(node: P<Node>) -> Option<P<Node>>` — returns the nearest
  non-`ParenthesizedExpression` ancestor, matching ESTree's `node.parent`.
- `token_range(node: P<Node>, source_file: P<SourceFile>) -> (u32, u32)` and
  `context.node_range(node)` — `(start, end)` UTF-8 byte offsets skipping
  leading trivia.
- `node_text(node: P<Node>, source_file: P<SourceFile>) -> &'static str` and
  `context.node_text(node)` — source slice of `node` without leading trivia.
- `union_parts(ty: P<Type>) -> Vec<P<Type>>` — flattens union types into leaf
  constituents (or `[ty]` for non-unions).
- `type_has_flag(ty: P<Type>, flag: TypeFlags) -> bool` — checks `ty` or any
  union constituent for `flag`.
- `base_constraint_or_self(checker: &mut Checker, ty: P<Type>) -> P<Type>` —
  resolves type parameters to their base constraint when present.
- `is_default_library_symbol(program: &Program, symbol: P<Symbol>) -> bool` —
  whether any declaration of `symbol` originates in a TypeScript `lib.*.d.ts`
  file.

`cache` shares state across files for the same library, rule id, options and
cache type. It is isolated per snapshot, project and checker, cleared when a
checker is replaced, and released with its snapshot. Use it for symbol or
type analysis that is valid across files. Keep the returned handle within
the rule execution; retaining it globally can outlive its source program.

### Constructors and the export macro

```rust
pub type RuleFactory =
    unsafe extern "C" fn(&Value) -> Result<Box<dyn Rule>, String>;

pub fn simple<R: Rule + Default + 'static>(
    _options: &Value,
) -> Result<Box<dyn Rule>, String>;

pub fn parse_options<T: serde::de::DeserializeOwned + Default>(
    options: &Value,
) -> Result<T, String>;

pub fn configured<O, R>(options: &Value) -> Result<Box<dyn Rule>, String>
where
    O: serde::de::DeserializeOwned + Default,
    R: Rule + From<O> + 'static;

lintrs::export_rules! {
    "rule-name" => my_factory,      // fn(&Value) -> Result<Box<dyn Rule>, _>
    "plain-rule" => lintrs::native::simple::<PlainRule>,
    "configured-rule" => lintrs::native::configured::<RuleOptions, ConfiguredRule>,
}
```

`export_rules!` emits `#[unsafe(no_mangle)] pub extern "C" fn
lintrs_rules_v0() -> &'static RulesBundle`: the ABI fingerprint (checked before
any rule runs) and the rule table.

### Re-exports

- `lintrs::native::serde_json`, `lintrs::native::Value` — boundary JSON types.
- `lintrs::native::serde` — the `serde` (with `derive`) that `Value`
  deserializes into; derive option types from it.
- `lintrs::ts::{ast, checker, compiler, core, scanner}` — the tsrs crates.

### Constants

- `ABI_FINGERPRINT` — `lintrs/<version>/native-<api>/tsrs-<rev>/rustc-<version>/<build-id>`.
- `LINTRS_PROBE` / `probe_address()` — single-copy check: a rule library
  resolves this static in the already-loaded image.

## JavaScript facade (`@lintrs/cli/native`)

```ts
nativePlugin({
  name: string,
  rules: string[],
  crate?: string | URL,                  // local crate built from source
  prebuilt?: Record<string, string>,     // platform key -> npm package
  prepareOptions?: Record<string, (options: unknown) => unknown>,
  meta?: Record<string, object>,         // rule name -> ESLint rule meta
}): ESLintPlugin
```

`meta` maps exported rule names to ESLint rule metadata merged into each
rule's `meta`, such as `{ type: "problem" }`: `--fix-type` applies a rule's
fixes only when its `meta.type` is one of the requested types, so a rule
without a type is fixed only when `--fix-type` is not given.

Platform keys: `` `${process.platform}-${process.arch}` ``, plus `-gnu` on
Linux (`darwin-arm64`, `linux-x64-gnu`).

`prepareOptions` maps exported rule names to synchronous functions that return
the JSON options passed to Rust. It runs after ESLint validates user options,
once per distinct configuration in each lint worker. A single option is passed
as its object; zero or multiple options are passed as an array. Use it to supply
runtime data such as available built-in methods. Keep the function deterministic
for a configuration and process, and return JSON-serializable data. The prepared
options also identify the native program cache, so differing runtime data or
settings cannot share that rule's cached results.

### `withNativeRules`

```ts
withNativeRules(
  config: FlatConfig[],
  replacements: Record<string, Plugin>,
): FlatConfig[]
```

Returns the config with some of its plugins' rules running in Rust. Each key of
`replacements` is a plugin's `meta.name`; each value is a `nativePlugin` whose
rules take over the plugin's rules of the same name:

```js
export default withNativeRules(config, {
  "eslint-plugin-example": nativePlugin({
    name: "example-rust",
    rules: ["slow-rule"],
    crate: new URL("./rules", import.meta.url),
  }),
});
```

Rule IDs, options and the original rules' `meta` stay as they are. So does
their `create`, which ESLint keeps running. A key that matches no plugin in the
config is an error.

Also exported: `NativeRuleTester`, `buildCrate`, `checkCrate`, `packageCrate`,
`nativeRustcFlags`, `nativePrebuiltManifest`, `cacheRoot`, `platformKey`,
`nativeAbi`, `nativeHome`. `@lintrs/cli` also ships the `lintrs-native` CLI for
building (`lintrs-native <crate-dir>`), checking (`lintrs-native <crate-dir> --check`),
packaging (`lintrs-native <crate-dir> --out <dir>`), and emitting hermetic
`rustc` flags and ABI manifests (`lintrs-native --rustc-flags <out> --manifest <out>`).
