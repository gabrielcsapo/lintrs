# Environment variables

## Locations

| Variable                    | Effect                                                                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `LINTRS_BINARY`             | `lintrs` binary the host uses for subprocess work. Set by the binary itself.                                                            |
| `LINTRS_HOST_DIR`           | Directory with `cli.mjs` and the other `host/*.mjs` modules.                                                                            |
| `LINTRS_TSRS_SDK`           | tsrs `npm/tsrs` SDK directory (with `package.json` and `src/`). Skips auto-detection and Cargo.                                         |
| `LINTRS_NATIVE_HOME`        | Native layout directory (`lib/` with `liblintrs.*` and `liblintrs.node`).                                                               |
| `LINTRS_IN_PROCESS_BINDING` | Absolute path to a `.node` copy of `liblintrs`. Uses the in-process binding, not the pipe.                                              |
| `LINTRS_SDK_DIR`            | Rule-crate SDK directory (`sdk/deps`). Checked before `<prefix>/sdk` and `@lintrs/sdk`.                                                 |
| `LINTRS_NATIVE_PREBUILT`    | Maps local native rule crates to prebuilt package directories (`<crate>=<dir>` separated by `PATH` delimiter, `<dir>`, or JSON object). |
| `LINTRS_NO_NATIVE_BUILD`    | `1` forbids compiling native rule crates with Cargo at lint time; rules without a prebuilt library fail immediately.                    |
| `LINTRS_CACHE_DIR`          | Cache for source-built rule crates and Node's module compile cache (`node-compile/`). Default: `~/.cache/lintrs`.                       |

## Execution

| Variable                     | Effect                                                                                                                                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TIMING`                     | `1`, `all` or a count: per-rule timing table on stderr, as ESLint's `TIMING`. See [Profiling rules](/guide/profiling).                                                                              |
| `LINTRS_MAX_CONCURRENCY`     | At most this many worker threads for lint runs, as `--max-concurrency` (which overrides it). Empty means unset.                                                                                     |
| `LINTRS_AUTO_MEMORY_LIMIT`   | Memory budget in megabytes for `--concurrency auto`, or `0` for none. Default: 60% of memory, or of a container's limit. See [Memory](/reference/cli#memory).                                       |
| `LINTRS_TYPE_PROFILE`        | Path to write type-service timings and the per-rule summary (JSON).                                                                                                                                 |
| `LINTRS_NATIVE_DEBUG`        | `1` logs native-rule dispatch to stderr.                                                                                                                                                            |
| `NODE_COMPILE_CACHE`         | Node's own: directory for the module compile cache lintrs enables. Default: `node-compile` under `LINTRS_CACHE_DIR`. See [Module compilation cache](/guide/configuration#module-compilation-cache). |
| `NODE_DISABLE_COMPILE_CACHE` | Node's own: `1` turns the module compile cache off, for example to measure cold starts.                                                                                                             |

## Typed native session

| Variable                       | Effect                                                                                                                            |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `LINTRS_TYPED_NATIVE`          | `1` enables the native typed session for the in-process binding.                                                                  |
| `LINTRS_LAZY_OBJECTS`          | `1` defers native object materialization. Needs `LINTRS_TYPED_NATIVE`.                                                            |
| `LINTRS_LAZY_PREFETCH`         | `1` prefetches lazy object facts.                                                                                                 |
| `LINTRS_ADAPTIVE_FACTS`        | `1` fuses fact fetches by learned access plans. Needs lazy objects.                                                               |
| `LINTRS_COMPACT_DECLARATIONS`  | `1` uses compact declaration handles. Needs the eager typed binding; not with lazy objects.                                       |
| `LINTRS_FUSED_SYMBOLS`         | `1` fuses symbol queries. Same requirements as compact declarations.                                                              |
| `LINTRS_TRUE_BULK`             | `1` enables the bulk native query path.                                                                                           |
| `LINTRS_CONTEXTUAL_BATCH`      | `1` batches contextual type queries. Needs `LINTRS_TYPED_NATIVE` and `LINTRS_TRUE_BULK`.                                          |
| `LINTRS_ADAPTIVE_TYPE_QUERIES` | `1` delays eager type-query prefetch until more than 16 distinct requests for a node kind in a file. No effect with lazy objects. |

## Internal

| Variable                | Effect                                                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `LINTRS_SHARED_SESSION` | Token `--concurrency` workers use to attach to the shared session.                                               |
| `LINTRS_CHECKER_LANES`  | `0` makes `--concurrency` workers take turns on one type checker instead of each using its own. For comparisons. |
| `LINTRS_CONFIG_EXPORT`  | Named config export to read. Set by workers.                                                                     |
| `LINTRS_TEST_BINARY`    | Binary the host tests drive. Default: `target/debug/lintrs`.                                                     |
