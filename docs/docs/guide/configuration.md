# Configuration

lintrs loads a flat config module: `eslint.config.mjs` in the current
directory, or `-c <file>`. It reads the default export (or the export named by
`LINTRS_CONFIG_EXPORT`).

## Supported

- `files` / `ignores`, global ignores, per-file overrides
- `plugins`: JavaScript plugins and [native rule plugins](./packaging)
- `rules` with severities and options
- `languageOptions`: `parserOptions.projectService` / `project` / `programs` / `lintrsProjects`, `globals`,
  `parser`
- `linterOptions.reportUnusedDisableDirectives` and `reportUnusedInlineConfigs`
- inline `/* eslint rule: setting */` comments
- inline `/* global name: readonly */` and `/* globals name: writable */`
  declarations, including `off` values and `--` justifications
- `eslint-disable`, `eslint-disable-line`, `eslint-disable-next-line`,
  `eslint-enable`, with `--` justifications, plus the same forms under
  [extra prefixes](#other-linters-directive-comments) such as `oxlint-`

Rules use the standard `create(context)` API. Typed rules get
`@typescript-eslint`-compatible `parserServices`.

For `parserOptions.programs`, lintrs selects the first program containing each
file and reconstructs its root files, compiler options, and project references
with the Rust checker. Files must exist on disk; custom compiler hosts and
in-memory source overrides are not reproduced. Referenced projects need their
built declaration outputs. Rules see the TypeScript enum layout installed in
the linted project, with lintrs's bundled TypeScript as a fallback.
Explicit library filenames from provided programs are translated to Rust
checker aliases; rules still see the original compiler options.

Lintrs-specific configurations can provide `parserOptions.lintrsProjects`
instead of constructing JavaScript TypeScript programs. Each entry contains
absolute `fileNames`, TypeScript compiler `options` with numeric enum values, and optional
`projectReferences`, as returned by TypeScript's config-file helpers. Lintrs
selects the first entry listing the linted file as a root, preserves these
inputs, and constructs the program in Rust. Explicit metadata takes precedence
over project discovery, including when `project` and `projectService` are false.
Files outside every entry fail the run. This option is specific to Lintrs;
ESLint still requires real `parserOptions.programs` when using provided programs.
The host gives each metadata object a stable identity so resolver cache keys
stay compact. Its fields and JSON representation remain available to rules;
the original configuration objects are not mutated.

Every enabled rule runs on every file it covers unless `--quiet` or a
`ruleFilter` export skips it. lintrs never runs oxlint's built-in rules.

### Config modules outside the project

As with ESLint's `-c`, `files`, `ignores`, relative project paths and rules'
`context.cwd` resolve from the working directory, wherever the config module
lives. Run lintrs from the project and point `-c` at a generated or shared
config:

```sh
cd project
lintrs -c ../tooling/eslint.config.mjs src
```

```js
// ../tooling/eslint.config.mjs: `src/**` is project/src
export default [{ files: ["src/**/*.ts"], rules: { "no-debugger": "error" } }];
```

Without `-c`, lintrs reads `./eslint.config.mjs`, so the root is the same
directory. ESLint itself is loaded from the working directory first, then
from beside the config module.

### Loading heavy plugins only when needed

As in ESLint, a plugin's `rules` are read only for rules that a linted file's
config enables, or that a directive comment names. Define `rules` as a getter
to load a heavy plugin only when a file actually needs it:

```js
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const storybook = {
  meta: { name: "storybook" },
  get rules() {
    return require("eslint-plugin-storybook").rules;
  },
};

export default [
  {
    files: ["**/*.stories.tsx"],
    plugins: { storybook },
    rules: { "storybook/default-exports": "error" },
  },
];
```

A run that lints no `*.stories.tsx` file never loads `eslint-plugin-storybook`.
This is ESLint's own plugin contract, so the config works identically in
ESLint and its editor integrations. Node 24 can `require()` an ES module
plugin that has no top-level `await`. With `--concurrency`, each thread reads
the rules enabled by any config entry whose `files` may match a linted file,
since it cannot know in advance which files it will lint; on Windows, by any
config entry.

### Selecting rules for separate lint stages

Export a synchronous `ruleFilter` to select which enabled rules this run
owns. It is ESLint's `ruleFilter` option (from its Node.js API), which lintrs
reads from the config module because the CLI cannot take a function:

```js
export const ruleFilter = ({ ruleId, severity, rule }) =>
  rule.meta?.docs?.requiresTypeChecking !== true;
```

The callback receives the rule ID and its normalized severity (`1` or `2`),
as in ESLint, plus its registered rule implementation. Return a falsy value
to skip the rule. Use a pure function: workers load the config independently
and may evaluate the filter more than once. Omitting the export runs every
enabled rule. ESLint ignores the export, so the same config still runs every
rule there.

As in ESLint, filtering happens after inline rule settings, so an inline
comment cannot re-enable a skipped rule, and a skipped rule's disable
directives are not reported as unused; retained rules still are. `--quiet` is
the same mechanism, ESLint's built-in filter that keeps only rules set to
`"error"`; with both, a rule runs only if both keep it. Skipped native rules
do not resolve or build their libraries, and skipped JavaScript rules do not
block `--require-native`. Inline globals and suppression behavior for
retained rules are preserved, including parallel runs. The filter does not
replace parser or project configuration; configure those for each stage.

A skipped rule's plugin is not loaded when the filter can decide from the rule
ID and severity alone and no linted file has inline configuration comments.
Reading `rule` in a `ruleFilter` loads it. A rule skipped this way is not
validated: unlike ESLint, a skipped rule that its plugin does not define, or
whose options do not match its schema, does not fail the run. A run that keeps
the rule still reports the error.

### Other linters' directive comments

By default only `eslint-*` comments suppress diagnostics, as in ESLint;
`oxlint-disable` and other tools' comments are ignored. To let another
linter's comments suppress lintrs diagnostics too, list its prefix:

```js
export default [
  {
    settings: { lintrs: { directivePrefixes: ["oxlint"] } },
  },
];
```

A listed prefix must use ESLint's grammar: `<prefix>-disable`,
`<prefix>-enable`, `<prefix>-disable-line` and `<prefix>-disable-next-line`.
Tools with their own syntax, such as `biome-ignore` or `deno-lint-ignore`,
cannot be listed. `eslint` is always honored and cannot be listed.

In JavaScript and TypeScript files, these comments suppress lintrs
diagnostics, including those from native plugins. As in Oxlint, a rule ID
matches by rule name, ignoring its plugin namespace: `typescript/no-explicit-any`
matches `@typescript-eslint/no-explicit-any`, and `eslint/no-debugger` matches
`no-debugger`. A name shared by several plugins, such as `no-unused-vars`,
matches all of them. IDs no lintrs rule uses are ignored without becoming
disable-all comments or errors. A directive without IDs, such as a bare
`/* oxlint-disable */`, applies to all lint rules.

Another linter may report the same finding at an inner node: Oxlint reports
`typescript/consistent-indexed-object-style` at an index signature, where
typescript-eslint reports the enclosing interface. So a `-disable-line` or
`-disable-next-line` directive that names a rule also matches that rule's
diagnostics spanning the target line, not only those starting on it.
Directives without IDs, and `eslint-*` directives, match only where a
diagnostic starts. Diagnostic locations and fix ranges are unchanged.

Each prefix keeps independent block state: an `oxlint-enable` closes an
`oxlint-disable` range, and `eslint-enable` closes an `eslint-disable` range.
Block toggles require block comments; line directives use physical line numbers.
Extra-prefix comments do not produce unused-directive errors and cannot
suppress ESLint's unknown-rule or unused-directive errors. With
`linterOptions.noInlineConfig`, extra-prefix comments are ignored even when
the prefix is listed, so rules still report their findings. Invalid prefix
settings still fail configuration, and `eslint-*` directives retain the
unsupported-inline-configuration error. Source text and diagnostic/fix offsets
remain unchanged.

Rules inspecting disable directives receive ESLint's comment semantics over
the Rust-parsed AST, including its restrictions on line comments; these APIs
continue to expose only ESLint directives. GraphQL directive behavior is unchanged.

When combining an ESLint quiet stage with another linter, the original stage
may skip warning placeholders for rules enforced by the other linter. To keep
that unused-directive contract while enforcing those rules in lintrs, configure:

```js
settings: {
  lintrs: {
    quietUnusedDisableDirectives: { "example/migrated-rule": false },
  },
},
```

This setting only exempts the named rule from unused-disable reporting during
`--quiet` runs. The rule still runs at its configured severity, violations still
fail the run, and its disable comments still suppress violations normally.
Other rules retain their unused-directive checks, except that a disable
comment without rule names is never reported as unused once any rule is
exempt, as with warning rules skipped by `--quiet`. Nonquiet runs retain
normal reporting. Flat-config file scopes and later boolean overrides apply normally;
unknown rule IDs or non-boolean values fail the run.

## Enforcing native rule coverage

Pass `--require-native` to reject enabled JavaScript rules in the effective
configuration of every selected file, including rules enabled by inline
comments. Disabled rules do not block the run; with `--quiet`, warning rules
do not block it either. GraphQL files are rejected because they use JavaScript
rules. The check applies to rules executed by lintrs; a separate syntax lint
stage needs its own coverage check.

## Parallel configuration

With `--concurrency`, the main thread discovers candidate paths and each worker
resolves its own file configurations. Workers retain those configurations for
linting, including inline rule settings. All workers finish preparation before
the main thread builds the selected native rule libraries and starts parsing.
This avoids resolving every file's configuration serially and keeps Cargo
processes ahead of the parser's large buffer allocations. Unmatched files and empty
worker slices do not produce lint results; a run with no configured files fails.

Before matching, lintrs removes file and ignore patterns that cannot match the
candidate paths. It checks literal prefixes and, for simple globs, whether the
required path segments can occur in order. Repeated patterns share these checks.
The segment check includes ancestors, preserving global directory ignores.
ESLint still performs actual matching, ignore checks, merges and validation.
Function patterns, escaped patterns, negation and complex glob segments are
retained conservatively.

## Module compilation cache

The CLI enables Node's module compilation cache before loading the lint host.
It flushes compiled modules before starting workers and shares the cache
directory with them. Each process still initializes its modules, resolves
configuration and runs every applicable lint check; lint results are not cached.

The default directory is `node-compile` under `LINTRS_CACHE_DIR`, or under
`~/.cache/lintrs` when that variable is unset. `NODE_COMPILE_CACHE` selects an
explicit directory, and `NODE_DISABLE_COMPILE_CACHE=1` disables caching. The
CLI leaves implicit caching disabled when `NODE_V8_COVERAGE` is set. An unusable
cache directory does not prevent linting.

`--cache-dir <dir>` selects the directory for one run, ahead of
`NODE_COMPILE_CACHE`. `--warm-cache` fills it without linting: it loads the
host, the configuration and, for typed configurations, the TypeScript SDK,
then exits. Use it to bake a cache into a CI image. It exits with status 2
when no cache could be written (caching disabled, `NODE_V8_COVERAGE` set, or
an unwritable directory).

Measure empty-cache and warm-cache runs separately: creating bytecode can add
work to the first run. Reuse a cache directory across fresh processes to measure
warm startup, and use `NODE_DISABLE_COMPILE_CACHE=1` for a control.

## File coverage reports

Use `--files-report <path>` to write a JSON array containing every linted file
path. It includes clean files hidden by `--quiet`, so consumers can check file
coverage independently of diagnostic output. An incomplete run does not write a
report; use a fresh destination for each run.

## Not supported

These fail with an error:

- multiple matches for `parserOptions.project`
- processors
- inline `/* exported */` comments
- inline global declarations with `linterOptions.noInlineConfig`
- ESLint disable/enable directives with `linterOptions.noInlineConfig`
- symlinked discovery paths
