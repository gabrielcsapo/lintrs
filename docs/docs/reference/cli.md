# CLI

```txt
lintrs [--config <file>] [--format <name|path>] [--output-file <file>] [--quiet]
       [--max-warnings <n>] [--fix | --fix-dry-run] [--fix-type <type>[,<type>...]]
       [--no-warn-ignored] [--no-error-on-unmatched-pattern] [--no-inline-config]
       [--require-native] [--files-report <file>] [--concurrency <n|auto|off>]
       [--max-concurrency <n>] [--cache] [--cache-location <path>]
       [--cache-strategy <metadata|content>] [@<file>] [paths...]
lintrs [--config <file>] --print-config <file>
lintrs [--config <file>] --warm-cache [--cache-dir <dir>]
lintrs --worker | --persistent_worker [--worker-max-rss <MB>] [startup flags]
lintrs --lsp [--config <file>] [--quiet] [--require-native] [--cache-dir <dir>]
```

| Flag                                                                         | Meaning                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-c`, `--config <file>`                                                      | Flat-config module. Default: `eslint.config.mjs`.                                                                                                                                                                                           |
| `-f`, `--format <fmt>`                                                       | Output formatter: `unix` (default), `json` (`LintResult[]`), any ESLint built-in formatter (such as `stylish`, `html`, `json-with-metadata`), an `eslint-formatter-*` npm package, or a path to a formatter module (e.g. `./formatter.js`). |
| `-o`, `--output-file <file>`                                                 | Write the formatted report to `<file>` instead of stdout, creating parent directories as needed. Matches ESLint's `--output-file`.                                                                                                          |
| `--quiet`                                                                    | Report only errors, and fix only errors. As in ESLint, it also skips warning-level rules unless `--max-warnings` is given, since the warnings must then be counted.                                                                         |
| `--max-warnings <n>`                                                         | Exit `1` when there are more than `<n>` warnings, printing `ESLint found too many warnings (maximum: <n>).` to stderr when there are no errors. Custom formatters get ESLint's `maxWarningsExceeded`. Default: `-1` (no limit).             |
| `--fix`                                                                      | Fix problems and write the fixed files, as ESLint's `--fix`. See [Fixing problems](#fixing-problems).                                                                                                                                       |
| `--fix-dry-run`                                                              | Fix problems without writing any file; with `-f json`, each fixed result carries the fixed text as `output`. Cannot be combined with `--fix`.                                                                                               |
| `--no-warn-ignored`                                                          | Do not report explicitly given files that are not linted. See [File selection](#file-selection).                                                                                                                                            |
| `--no-error-on-unmatched-pattern`                                            | Do not fail on a path that matches no files or whose files are all ignored; skip it. See [File selection](#file-selection).                                                                                                                 |
| `--no-inline-config`                                                         | Ignore configuration comments (`/* eslint */`, `/* global */`, `eslint-disable` and the like), as ESLint's `--no-inline-config`.                                                                                                            |
| `--fix-type <type>`                                                          | Apply only fixes of these types: `problem`, `suggestion`, `layout` (a rule's `meta.type`), `directive` (unused disable directives). Comma-separated or repeated. Requires `--fix` or `--fix-dry-run`.                                       |
| `--require-native`                                                           | Fail (exit `2`) if any enabled rule would run in JavaScript. See [Enforcing native rule coverage](/guide/configuration#enforcing-native-rule-coverage).                                                                                     |
| `--files-report <file>`                                                      | Write every linted file's path to `<file>` as a JSON array, including clean files `--quiet` hides. Relative to the working directory.                                                                                                       |
| `--concurrency <n\|auto\|off>`                                               | Worker threads sharing one TypeScript program, each with a type checker of its own. As in ESLint, `auto` uses `ceil(files / 50)` threads, capped at `cpus / 2`, within a [memory budget](#memory). Default: `off`.                          |
| `--max-concurrency <n>`                                                      | At most this many worker threads, for any `--concurrency` value; it only ever lowers the count `--concurrency` gives. Overrides `LINTRS_MAX_CONCURRENCY`.                                                                                   |
| `--print-config <file>`                                                      | Print the configuration ESLint calculates for `<file>` as JSON, exactly as `eslint --print-config` does (`undefined` if no config applies), and exit.                                                                                       |
| `--warm-cache`                                                               | Load the host and configuration (and the TypeScript SDK for typed configs) to fill Node's compile cache, then exit without linting. Exit `2` if no cache was written.                                                                       |
| `--cache-dir <dir>`                                                          | Compile cache directory for this run, ahead of `NODE_COMPILE_CACHE`. See [Module compilation cache](/guide/configuration#module-compilation-cache).                                                                                         |
| `--lsp`                                                                      | Run as a Language Server Protocol server over stdio, for editors. See [Editor integration](#editor-integration).                                                                                                                            |
| `--cache`, `--cache-location <path>`, `--cache-strategy <metadata\|content>` | Accepted for ESLint compatibility and ignored: lintrs keeps no per-file result cache, so every run lints every file. `--cache-strategy` must still be `metadata` or `content`.                                                              |
| `--no-config-lookup`                                                         | Accepted for ESLint compatibility. lintrs reads only `--config` (or `eslint.config.mjs`) and never searches parent directories (only [`--lsp`](#editor-integration) looks configs up), so it changes nothing.                               |
| `--version`                                                                  | Print the version.                                                                                                                                                                                                                          |
| `@<file>`                                                                    | Read more arguments from `<file>`, one per line. See [Response files](#response-files).                                                                                                                                                     |
| `paths...`                                                                   | Files or directories. Default: `.`. See [File selection](#file-selection).                                                                                                                                                                  |

| Exit code | Meaning                                                                                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`       | No error-severity messages, and no more warnings than `--max-warnings` allows.                                                                                                                    |
| `1`       | At least one error-severity message, or more warnings than `--max-warnings` allows.                                                                                                               |
| `2`       | Engine failure (config, parse, transport, host), a path that matches no files (see [File selection](#file-selection)), or `--require-native` found a JavaScript rule. Never falls back to ESLint. |

```sh
lintrs --config eslint.config.mjs src/**/*.ts
lintrs -c eslint.config.mjs -f json -o eslint-output.json src/**/*.ts
lintrs -c eslint.config.mjs -f ./tools/custom-formatter.js -o reports/lint.txt src
lintrs --quiet src
lintrs --concurrency auto src
lintrs --concurrency auto --max-concurrency 4 src   # automatic scaling, at most 4 threads
lintrs --require-native src                    # CI gate: every enabled rule runs in Rust
lintrs --quiet --files-report linted.json src  # coverage list, independent of the output
lintrs --print-config src/index.ts             # the rules and options that apply to one file
lintrs --fix src                               # fix what can be fixed, report the rest
lintrs --fix-dry-run -f json src               # fixed text in each result's `output`
lintrs --fix --fix-type problem,suggestion src # leave layout fixes alone
lintrs --max-warnings 0 src                    # fail on any warning
```

## Response files

An `@<file>` argument is replaced by the arguments in `<file>`, one per line,
so a file list too long for the operating system's command line still fits in
one run:

```sh
git ls-files '*.ts' > files.txt
lintrs --quiet @files.txt
```

- Each line is one argument, taken literally: no quoting, no comments, and an
  `@` line is not expanded again. An option and its value go on two lines, or
  on one as `--config=<file>`.
- `@@name` passes the literal argument `@name`.
- An `@` path that exists, such as `@scope/pkg/index.ts`, is linted as that
  path, and an option's value (`-f @scope/formatter`) is never expanded.

## File selection

lintrs selects files from each path as ESLint does:

- A **directory** yields the JavaScript, TypeScript and GraphQL files under
  it that a config applies to, without entering ignored directories.
- A **file** given explicitly is linted when a config applies to it.
  Otherwise it is reported, as ESLint reports it, with one warning
  (`ruleId: null`, no line or column, `0:0` in the `unix` format) saying why:

  | Why the file is not linted                                                                        | Message                                                                                                                                                                                                       |
  | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | An ignore pattern matches it.                                                                     | `File ignored because of a matching ignore pattern. Use "--no-ignore" to disable file ignore settings or use "--no-warn-ignored" to suppress this warning.`                                                   |
  | It is under a `node_modules` directory.                                                           | `File ignored by default because it is located under the node_modules directory. Use ignore pattern "!**/node_modules/" to disable file ignore settings or use "--no-warn-ignored" to suppress this warning.` |
  | No config's `files` matches it, such as `notes.txt`, or a `.ts` file without a TypeScript config. | `File ignored because no matching configuration was supplied.`                                                                                                                                                |
  | It is outside the base path (the working directory).                                              | `File ignored because outside of base path.`                                                                                                                                                                  |

  The messages are ESLint's, word for word, though lintrs has no
  `--no-ignore`. The warning sorts with the other results by path, counts
  toward `--max-warnings`, and is hidden by `--quiet`; `--no-warn-ignored`
  drops it. A run whose files are all skipped this way exits `0`.

- A path that does not exist, or a directory with no files at all, fails
  the run (exit `2`) with ESLint's message:

  ```txt
  lintrs: Error: No files matching the pattern "src/missing.ts" were found.
  Please check for typing mistakes in the pattern.
  ```

  A directory whose files are all ignored or have no config fails with
  ESLint's explanation, which begins:

  ```txt
  lintrs: Error: You are linting "dist", but all of the files matching the glob pattern "dist" are ignored.
  ```

  `--no-error-on-unmatched-pattern` skips such paths instead.

Paths are taken literally: lintrs does not expand glob patterns (shells
usually do), and fails on a symlink rather than follow it. A path through a
symlinked alias of the working directory, such as macOS's `/var/...` for a
`/private/var/...` working directory, is outside the base path, as in ESLint.

## Fixing problems

`--fix` and `--fix-dry-run` follow ESLint:

- Each file is fixed in passes. A pass lints the file, applies every
  non-overlapping fix the messages carry, and the next pass lints the fixed
  text, with the inline configuration that text has, until no fix applies or
  10 passes ran. The messages reported are the final pass's.
- `--fix` writes a file only when a fix changed it. `--fix-dry-run` never
  writes. Either way, `-f json` results of fixed files carry the fixed text as
  `output` instead of `source`.
- Suggestions (`suggest` in a rule's report) are never applied; they are for
  editors.
- `--quiet` runs only error-level rules, so only their fixes apply.
- `--fix-type` matches the type in a rule's `meta.type` (Rust rules declare it
  through [`nativePlugin`'s `meta`](/reference/native-api)).
  Removing an unused `eslint-disable` comment
  (`reportUnusedDisableDirectives`) is a `directive` fix.
- `--print-config` ignores the fix flags, as ESLint does.

Each JavaScript worker runs its rules on one thread while a background
thread parses the next file.

Workers share the TypeScript program, but each type-checks with its own
checker, so typed rules run in parallel. Each checker resolves the types its
worker asks for, so memory grows with the worker count. JavaScript plugins
keep their own state in every worker: a rule that builds a whole-project
index, such as `import-x/no-cycle`'s module graph, builds it once per worker,
which can cost more CPU than the workers save. Compare `--concurrency off`
against a few worker counts on your project before choosing one.

### Memory

Each worker's checker and JavaScript heap cost memory of their own: about
175 MB per worker on date-fns, but about 4.5 GB on n8n's `packages/cli`,
where seven workers need more memory than a 24 GB machine has. So
`--concurrency auto` keeps the process within a memory budget, 60% of the
machine's memory (or of a container's limit, on Linux):

- Two threads start at once. Once one has linted a file, the others start
  too if every thread could use as much memory as the whole process does
  then. Otherwise lintrs waits until both have linted a few files, then
  counts how many threads fit if each grows to twice the largest heap so
  far, and starts that many.
- Every thread checks the process's memory as it lints. Past the budget,
  the highest-numbered threads stop.

A thread that stops finishes the files it has and exits, and the rest take
over its share, so the results are the same whatever the thread count. The
main thread always continues. The process's memory is its physical
footprint on macOS, which includes memory the system has compressed, and its
resident memory elsewhere.

`LINTRS_AUTO_MEMORY_LIMIT` sets the budget in megabytes, and `0` turns it
off, so every thread starts at once as before. `--max-concurrency` still
caps the thread count, and an explicit `--concurrency <n>` runs exactly that
many threads with no budget.

`.graphql` files use at most four threads, one per 256 files, whatever
`--concurrency` says: each builds its own copy of the schema. A run of only
`.graphql` files starts no others.

## Persistent workers

`--worker` and `--persistent_worker` keep one lintrs process running and
answer lint requests from stdin, so build tools skip process startup and
config loading after the first request.

| Flag                    | Meaning                                                                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--worker`              | Newline-delimited JSON over stdio (below).                                                                                                                  |
| `--persistent_worker`   | Bazel's [JSON worker protocol](https://bazel.build/remote/persistent). Flagfiles (`@file`) use Bazel's `multiline` format: one argument per line, verbatim. |
| `--worker-max-rss <MB>` | After a response, once the process's resident memory exceeds this, answer every request already received and exit `0`, so the build tool starts a new one.  |

A `--worker` request is one line:

```txt
{"id": 1, "cwd": "packages/app", "env": {"NAME": "value"}, "args": ["-f", "json", "src"]}
```

and its response is one line: `{ "id": 1, "exitCode": 1, "stdout": "…", "stderr": "…" }`.
`id`, `cwd` and `env` are optional; an `env` value of `null` unsets the
variable. `args` takes `--config`, `--format`, `--output-file`, `--quiet`,
`--max-warnings`, `--fix`, `--fix-dry-run`, `--fix-type`, `--no-warn-ignored`,
`--no-error-on-unmatched-pattern`, `--no-inline-config`, `--require-native`,
`--files-report`, `--concurrency`, `--max-concurrency`, the ignored `--cache`
flags, `--print-config` and paths. A Bazel request's `sandboxDir` is its
working directory.

- Flags given at startup (`--config`, `--format`, `--quiet`,
  `--max-warnings`, `--fix`, `--fix-dry-run`, `--fix-type`,
  `--no-warn-ignored`, `--no-error-on-unmatched-pattern`,
  `--no-inline-config`, `--require-native`, `--concurrency`,
  `--max-concurrency`) are defaults for every request, which may override
  them; `--no-quiet`, `--no-fix`, `--no-fix-dry-run`, `--no-fix-type`,
  `--warn-ignored`, `--error-on-unmatched-pattern`, `--inline-config` and
  `--no-require-native` turn them off. A request that turns fixing off also
  drops the startup `--fix-type`. A relative `--config` or
  `--format` path resolves from each request's working directory. Paths,
  `--output-file` and `--files-report` belong to requests only.
- A request `env` that sets `LINTRS_MAX_CONCURRENCY` applies as it would to
  a one-shot run under that environment.
- Only responses reach stdout. Everything else the worker, its plugins or
  their child processes print goes to stderr.

Configs load and lint in a long-lived thread that later requests reuse.
lintrs records every input of a config load (the modules it imports, and the
files it reads or probes, including ones that did not exist) and starts a
fresh thread, with a fresh module cache, before a request once any of them
changes, so config inputs are never stale. A request whose `env` differs from
the current thread's, or a failure that may have broken the thread (a config
that fails to load, an unhandled promise rejection, a crash), also gets a
fresh thread. Ordinary errors, such as a missing path, keep it.

Two things are not refreshed while a thread lives:

- Plugins' own in-memory caches (an import resolver's cache, a project
  index) persist for the thread's life, as in ESLint's editor integrations.
  Use a plugin's cache-lifetime settings where it has them, or restart the
  worker, when such state must follow file changes.
- Files the config does not read while loading, and installed packages
  changed without touching their `package.json` or the package manager's
  install state.

`--concurrency` above `1` starts fresh worker threads for every request,
which load the config again: such requests are not warm (on a small project
about 150 ms against a few milliseconds with `--concurrency off`).

## Editor integration (`--lsp`) {#editor-integration}

`lintrs --lsp` runs lintrs as a
[Language Server Protocol](https://microsoft.github.io/language-server-protocol/)
server over stdio (JSON-RPC with `Content-Length` framing), at parity with
what ESLint's editor integration (vscode-eslint) offers day to day. Editors
get the same results as the CLI, for unsaved buffers too: the text of every
open document replaces the file's text everywhere lintrs reads it (parsing,
inline configuration, and type information, which other files see too).

It takes `-c`/`--config`, `--quiet`, `--require-native` and `--cache-dir`,
and rejects paths, `--fix`, `--fix-dry-run`, `--fix-type`, `--output-file`,
`--files-report`, `--print-config`, `--warm-cache`, `--max-warnings`,
`--no-warn-ignored`, `--no-error-on-unmatched-pattern`, `--no-inline-config`,
the `--cache` flags and the worker flags. The
server exits `0` after `shutdown` and `exit`, and `1` when the client exits
it (or closes stdin) without `shutdown`. Only
protocol frames reach stdout; plugins' output and the server's log go to
stderr.

**Configuration lookup.** Each document uses the nearest `eslint.config.js`,
`.mjs`, `.cjs`, `.ts`, `.mts` or `.cts` (in that order) in its directory or
above, as ESLint's config lookup does (ESLint v10, or v9's
`unstable_config_lookup_from_file`), and its patterns resolve from that
config's directory (lintrs loads JavaScript config modules; a TypeScript one
is reported as a config that fails to load). So monorepo packages with their own configs, a workspace
opened below the config's directory, and several workspace folders all work
with one server. A document no config applies to, or one its config
ignores, gets no diagnostics: no `File ignored` warning either, as
vscode-eslint lints with ESLint's `warnIgnored: false`. With `--config`, or the `config` setting, that
file is used for every document instead, and patterns resolve from the
document's workspace folder, as `lintrs -c` (and `eslint -c`) from that
folder would. Configs load in warm threads, one per config (at most four,
the least recently used is retired), refreshed as the
[persistent workers](#persistent-workers)' are: before a lint once an input
of the config load changed, and when a `workspace/didChangeWatchedFiles`
event names a file in the config's directory (or a `tsconfig*.json` or
`package.json` above it), which also lints that directory's open documents
again. Clients that register watchers dynamically are asked to watch
`eslint.config.*`, `package.json` and `tsconfig*.json`. A symlinked
document is linted at the path it was opened by (its directory's config and
patterns), as ESLint lints the path it is given. A
config that fails to load (or a missing `eslint` package) is reported once
per distinct error with `window/showMessage` and logged to stderr; the
document keeps its last diagnostics.

**Settings.** The server reads the `lintrs` settings object from
`initializationOptions`, pulls the `lintrs` section with
`workspace/configuration` (globally and for each workspace folder) when the
client supports it, and again on `workspace/didChangeConfiguration` (whose
`settings.lintrs`, when sent, also applies). Each read replaces the last: a
setting no longer given is back to its default.

| Setting                  | Default                   | Effect                                                                                                                                                                                                                           |
| ------------------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enable`                 | `true`                    | `false` lints nothing and clears published diagnostics.                                                                                                                                                                          |
| `run`                    | `"onType"`                | `"onSave"` lints when a document opens or is saved, not as it changes; a save's problems publish even if you type during its lint.                                                                                               |
| `validate`               | JS, JSX, TS, TSX, GraphQL | Language ids (`javascript`, `javascriptreact`, `typescript`, `typescriptreact`, `graphql`) of the documents to lint.                                                                                                             |
| `quiet`                  | `--quiet`                 | Report errors only, and fix only errors.                                                                                                                                                                                         |
| `config`                 | `--config`                | A config file for every document, absolute or relative to the workspace folder; `null` uses lookup.                                                                                                                              |
| `codeActionsOnSave.mode` | `"all"`                   | What `source.fixAll.lintrs` fixes: `"all"` runs the fix passes of `--fix-dry-run`; `"problems"` applies the current problems' fixes once, as ESLint's (linting the text first when it has no lint yet, as with `run: "onSave"`). |

**Capabilities.**

- Diagnostics (`textDocument/publishDiagnostics`, with the document version)
  as you type, with `source: "lintrs"`, the rule id as `code` and the rule's
  `meta.docs.url` as `codeDescription`. Unused `eslint-disable` directives
  are tagged `Unnecessary`. Positions are UTF-16, and a byte order mark
  counts on the first line.
- Quick fixes for each problem: its autofix (preferred), its suggestions,
  **Disable _rule_ for this line** (an `// eslint-disable-next-line`
  comment in the document's line ending, or `{/* … */}` among JSX
  children as the parsed source places them, added to one already there),
  **Disable _rule_ for the entire file** (after a shebang), **Show
  documentation for _rule_** (`window/showDocument`), **Remove unused
  eslint-disable directive**, and **Fix all auto-fixable problems**.
- `source.fixAll.lintrs` (also requested as `source.fixAll`) for
  `editor.codeActionsOnSave` and source action menus: one edit giving
  exactly the text `lintrs --fix-dry-run` would.
- `workspace/executeCommand` `lintrs.applyAllFixes` (arguments
  `[{ uri, version }]`) fixes a document through `workspace/applyEdit`, for
  editors without code actions on save.
- Workspace folders, with `workspace/didChangeWorkspaceFolders`, and
  `$/cancelRequest`. Edits are versioned (`documentChanges`) for clients that
  take them, and fixes are only offered for the text they were computed from.

Known limitations:

- Other open documents are not linted again when a document they import
  changes, as with vscode-eslint; they are when they change or are saved.
- As with ESLint's `lintText`, a new unsaved file in a typed project gets
  the project service's "was not found by the project service" parsing
  error, and type information only sees the unsaved text of files already in
  the project's program.
- Not provided: formatting, notebooks, pull diagnostics
  (`textDocument/diagnostic`), and rule customizations
  (`eslint.rules.customizations`).

## Profiling

Set `TIMING`, as with ESLint, to see where the time goes. The table is
written to **stderr**, so the lint results on stdout are unchanged and
`-f json` stays parseable.

```sh
TIMING=1 lintrs src                       # slowest 10 rules
TIMING=all lintrs src                     # every rule
TIMING=25 lintrs -f json src > out.json   # slowest 25; results still in out.json
```

Output for `typescript-eslint` `recommendedTypeChecked` on date-fns (1,228
files), trimmed to the slowest five rules and adapter entries:

```txt
Rule                                              | Time (ms) | Relative | Lang | Own (ms) | Adapter (ms) | Checker (ms) | Crossing (ms) | Calls | Node maps (ms)
:-------------------------------------------------|----------:|---------:|:-----|---------:|-------------:|-------------:|--------------:|------:|--------------:
@typescript-eslint/no-misused-promises            |   875.695 |    29.5% | js   |  196.642 |      344.327 |      154.407 |       154.387 | 20593 |         25.932
@typescript-eslint/no-unsafe-assignment           |   759.745 |    25.6% | js   |  122.970 |      209.243 |      234.376 |       147.468 |  5470 |         45.688
@typescript-eslint/unbound-method                 |   240.277 |     8.1% | js   |   30.801 |       72.280 |       51.644 |        83.982 |  3487 |          1.572
@typescript-eslint/no-unsafe-argument             |   218.648 |     7.4% | js   |   39.808 |       68.853 |       35.307 |        64.865 | 12380 |          9.813
@typescript-eslint/no-unnecessary-type-assertion  |   210.924 |     7.1% | js   |   79.633 |       69.093 |       19.104 |        40.251 |  5016 |          2.843

Phase                                           | Time (ms) | Of wall
:-----------------------------------------------|----------:|-------:
Rules (all)                                     |  2968.504 |   60.5%
Type services setup                             |   152.917 |    3.1%
Project build                                   |    52.477 |    1.1%
Outside rules                                   |     3.517 |    0.1%
Unattributed (parse, traversal, config, output) |  1733.147 |   35.3%

Adapter entry                     | Time (ms) | Of adapter |  Calls | Avg (µs)
:---------------------------------|----------:|-----------:|-------:|--------:
wrap                              |   174.783 |      19.5% | 202835 |     0.86
checker.getTypeAtLocation         |   130.059 |      14.5% |  88644 |     1.47
get node.initializer              |    55.132 |       6.2% |  38739 |     1.42
checker.getContextualType         |    54.148 |       6.1% |  44252 |     1.22
get type.flags                    |    30.584 |       3.4% | 367104 |     0.08

Wall time: 4910.561 ms. Time = Own + Adapter + Checker + Crossing + Node maps; Checker is Rust compute, Crossing the JS/Rust boundary.
```

The first three columns match ESLint's `TIMING` table. The rest split each
rule's time:

| Column           | Meaning                                                                     |
| ---------------- | --------------------------------------------------------------------------- |
| `Lang`           | `js` for JavaScript rules, `rust` for [Rust rules](/guide/rust-rules).      |
| `Own (ms)`       | The rule's own code.                                                        |
| `Adapter (ms)`   | lintrs' TypeScript-compatibility layer, working on the rule's behalf.       |
| `Checker (ms)`   | Type-checker work, measured in Rust.                                        |
| `Crossing (ms)`  | Moving the rule's checker requests and results between JavaScript and Rust. |
| `Calls`          | Checker requests the rule made.                                             |
| `Node maps (ms)` | Mapping ESTree nodes to TypeScript nodes and back.                          |

The last table lists the adapter's busiest entries: property reads
(`get node.initializer`), checker or object methods
(`checker.getTypeAtLocation`) and `wrap`, each with its calls and average
cost.

Reading the example: `no-misused-promises` spends more time in the adapter
than in its own logic, and its many small requests cost about as much to move
across as the checker spends answering them. In the adapter, `get
node.initializer` averages 1.42 µs per read against 0.08 µs for `get
type.flags`, which points at that read as the one to look at. See [Profiling rules](/guide/profiling) for every
column, phase and the JSON output.
