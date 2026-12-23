# How it works

```mermaid
flowchart TB
  accTitle: How lintrs runs a lint
  accDescr: The Rust CLI reads eslint.config.mjs and starts a Node host. lintrs's Rust parses each file with oxc into memory oxlint's JS plugin runtime reads, which runs your JavaScript rules; your Rust rules run against a shared tsrs type checker; every diagnostic is finalized in Rust.

  config[/"eslint.config.mjs"/]:::file
  config --> cli(["lintrs CLI<br/><small>Rust binary</small>"]):::rust

  subgraph node ["Node.js"]
    host(["Node host"]):::js
    host --> rules["oxlint's JS plugin runtime<br/><small>vendored; your ESLint rules</small>"]:::js
  end

  subgraph rust ["Rust"]
    parse["oxc parser threads<br/><small>raw-transfer buffers</small>"]:::rust
    tsrs[("tsrs session<br/><small>program + checker</small>")]:::rust
    native["Native rule libraries<br/><small>nativePlugin crates, dlopen'd</small>"]:::rust
    tsrs ~~~ native
  end

  cli --> host
  cli --> tsrs
  parse -- "AST in shared memory" --> rules
  rules -. "typed queries<br/>(parserServices)" .-> tsrs
  native -- "lintrsRunNativeRules" --> tsrs
  rules -- "JSON diagnostics" --> finalize
  native -- "diagnostics" --> finalize
  finalize["Rust finalize<br/><small>eslint-disable · unused directives<br/>--quiet · unix / json output</small>"]:::rust
```

- **Configuration.** The globs of every config entry compile into shared Rust
  regex sets, which match all the files in one parallel batch. Files that
  match the same entries share one merged configuration. Function matchers, and
  the few globs or paths Rust would match differently from ESLint, run in
  JavaScript, so the result is always ESLint's.
- **Parsing.** oxc parses each file once, on a background thread, straight
  into memory that oxlint's JS plugin runtime (`vendor/oxlint-runtime`)
  reads as an ESTree AST, lazily. Rules run unchanged, with fixes,
  suggestions, selectors, scopes and code paths. A file that does not parse
  gets ESLint's fatal parsing error. Each thread reuses a small pool of parse
  buffers for the whole run. Syntax-only runs create no checker.
- **Types.** `parserServices` holds the program, node maps and a checker
  proxied to tsrs. Queries batch by node kind per file; caches live until the
  project's last file.
- **Dependencies.** Resolved from prebuilt declarations, not sources.
  Listing `Program.getSourceFiles()` filenames fetches no ASTs.
- **Native rules.** `dlopen`ed libraries link against the shared
  `liblintrs_rule_api` (the rule API, tsrs and serde), which `liblintrs`
  links too: one copy of each, verified by the ABI fingerprint and a probe
  static.
- **Reporting.** JS and Rust diagnostics share one finalize step:
  `eslint-disable`, unused directives, `--quiet`, output.
