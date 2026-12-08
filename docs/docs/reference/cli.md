# CLI

```txt
lintrs [--config <file>] [--format <name|path>] [--output-file <file>] [--quiet]
       [--fix | --fix-dry-run] [--fix-type <type>[,<type>...]]
       [--require-native] [--files-report <file>] [--concurrency <n|auto|off>]
       [--max-concurrency <n>] [paths...]
lintrs [--config <file>] --print-config <file>
lintrs [--config <file>] --warm-cache [--cache-dir <dir>]
lintrs --worker | --persistent_worker [--worker-max-rss <MB>] [startup flags]
```

| Flag                           | Meaning                                                                                                                                                                                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-c`, `--config <file>`        | Flat-config module. Default: `eslint.config.mjs`.                                                                                                                                                                                           |
| `-f`, `--format <fmt>`         | Output formatter: `unix` (default), `json` (`LintResult[]`), any ESLint built-in formatter (such as `stylish`, `html`, `json-with-metadata`), an `eslint-formatter-*` npm package, or a path to a formatter module (e.g. `./formatter.js`). |
| `-o`, `--output-file <file>`   | Write the formatted report to `<file>` instead of stdout, creating parent directories as needed. Matches ESLint's `--output-file`.                                                                                                          |
| `--quiet`                      | Run only error-level rules; report only errors.                                                                                                                                                                                             |
| `--fix`                        | Fix problems and write the fixed files, as ESLint's `--fix`. See [Fixing problems](#fixing-problems).                                                                                                                                       |
| `--fix-dry-run`                | Fix problems without writing any file; with `-f json`, each fixed result carries the fixed text as `output`. Cannot be combined with `--fix`.                                                                                               |
| `--fix-type <type>`            | Apply only fixes of these types: `problem`, `suggestion`, `layout` (a rule's `meta.type`), `directive` (unused disable directives). Comma-separated or repeated. Requires `--fix` or `--fix-dry-run`.                                       |
| `--require-native`             | Fail (exit `2`) if any enabled rule would run in JavaScript. See [Enforcing native rule coverage](/guide/configuration#enforcing-native-rule-coverage).                                                                                     |
| `--files-report <file>`        | Write every linted file's path to `<file>` as a JSON array, including clean files `--quiet` hides. Relative to the working directory.                                                                                                       |
| `--concurrency <n\|auto\|off>` | Lint in parallel worker threads that share one TypeScript program, each with a type checker of its own. As in ESLint, `auto` uses `ceil(files / 50)` threads, capped at `cpus / 2`. Default: `off`.                                         |
| `--max-concurrency <n>`        | At most this many worker threads, for any `--concurrency` value; it only ever lowers the count `--concurrency` gives. Overrides `LINTRS_MAX_CONCURRENCY`.                                                                                   |
| `--print-config <file>`        | Print the configuration ESLint calculates for `<file>` as JSON, exactly as `eslint --print-config` does (`undefined` if no config applies), and exit.                                                                                       |
| `--warm-cache`                 | Load the host and configuration (and the TypeScript SDK for typed configs) to fill Node's compile cache, then exit without linting. Exit `2` if no cache was written.                                                                       |
| `--cache-dir <dir>`            | Compile cache directory for this run, ahead of `NODE_COMPILE_CACHE`. See [Module compilation cache](/guide/configuration#module-compilation-cache).                                                                                         |
| `--no-config-lookup`           | Accepted for ESLint compatibility. lintrs reads only `--config` (or `eslint.config.mjs`) and never searches parent directories, so it changes nothing.                                                                                      |
| `--version`                    | Print the version.                                                                                                                                                                                                                          |
| `paths...`                     | Files or directories. Default: `.`.                                                                                                                                                                                                         |

| Exit code | Meaning                                                                                                                     |
| --------- | --------------------------------------------------------------------------------------------------------------------------- |
| `0`       | No error-severity messages.                                                                                                 |
| `1`       | At least one error-severity message.                                                                                        |
| `2`       | Engine failure (config, parse, transport, host), or `--require-native` found a JavaScript rule. Never falls back to ESLint. |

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
```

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
`--fix`, `--fix-dry-run`, `--fix-type`, `--require-native`, `--files-report`,
`--concurrency`, `--max-concurrency`, `--print-config` and paths. A Bazel
request's `sandboxDir` is its working directory.

- Flags given at startup (`--config`, `--format`, `--quiet`, `--fix`,
  `--fix-dry-run`, `--fix-type`, `--require-native`, `--concurrency`,
  `--max-concurrency`) are defaults for every request, which may override
  them; `--no-quiet`, `--no-fix`, `--no-fix-dry-run`, `--no-fix-type` and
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
