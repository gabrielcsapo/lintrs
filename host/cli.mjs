import {
  accessSync,
  constants as fsConstants,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  constants,
  enableCompileCache,
  flushCompileCache,
  getCompileCacheDir,
} from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  parseConcurrencyArg,
  parseFixTypeArgs,
  parseMaxWarningsArg,
  parsePositiveInteger,
  validateFixOptions,
} from "./cli-args.mjs";

function defaultCompileCacheDir() {
  return (
    process.env.NODE_COMPILE_CACHE ??
    join(
      process.env.LINTRS_CACHE_DIR ?? join(homedir(), ".cache", "lintrs"),
      "node-compile",
    )
  );
}

function configureCompileCache(cacheDir) {
  if (process.env.NODE_V8_COVERAGE !== undefined) {
    return { status: "coverage" };
  }
  const target =
    cacheDir !== undefined ? resolve(cacheDir) : defaultCompileCacheDir();
  const cache = enableCompileCache(target);
  if (
    cache.status === constants.compileCacheStatus.ENABLED &&
    cache.directory !== undefined &&
    (cacheDir !== undefined || process.env.NODE_COMPILE_CACHE === undefined)
  ) {
    process.env.NODE_COMPILE_CACHE = cache.directory;
  }
  return cache;
}

// Why `--warm-cache` left nothing usable behind, if it did.
function compileCacheProblem(cache) {
  if (cache.status === "coverage")
    return "compile caching is off while NODE_V8_COVERAGE is set";
  if (cache.status === constants.compileCacheStatus.DISABLED)
    return "NODE_DISABLE_COMPILE_CACHE is set";
  if (cache.status === constants.compileCacheStatus.FAILED)
    return cache.message;
  // Enabling succeeds even when Node's versioned subdirectory cannot be
  // written; Node then drops entries silently.
  const directory = getCompileCacheDir();
  if (directory === undefined) return "the cache is not enabled";
  try {
    accessSync(directory, fsConstants.W_OK);
    if (readdirSync(directory).length === 0)
      return `nothing was written to ${directory}`;
  } catch (error) {
    return `${directory} is not writable (${error.code ?? error.message})`;
  }
  return undefined;
}

export async function runCli(options) {
  const {
    config,
    quiet = false,
    maxWarnings: maxWarningsArg,
    requireNative = false,
    noWarnIgnored = false,
    noErrorOnUnmatchedPattern = false,
    noInlineConfig = false,
    fix = false,
    fixDryRun = false,
    fixType: fixTypeArg,
    filesReport,
    format = "unix",
    outputFile,
    concurrency: concurrencyArg = "off",
    maxConcurrency: maxConcurrencyArg,
    printConfig,
    warmCache = false,
    cacheDir,
    worker = false,
    persistentWorker = false,
    lsp = false,
    workerMaxRss,
    paths = [],
  } = options;
  const maxWarnings = parseMaxWarningsArg(maxWarningsArg);
  const fixType = parseFixTypeArgs(fixTypeArg);
  validateFixOptions({
    fix,
    fixDryRun,
    fixType,
    printConfig,
    warmCache,
  });
  const concurrency = parseConcurrencyArg(String(concurrencyArg));
  // The Rust CLI (or parseCli) resolves --max-concurrency and
  // LINTRS_MAX_CONCURRENCY (only for lint runs) and passes the result here.
  let maxConcurrency;
  if (maxConcurrencyArg !== undefined) {
    maxConcurrency = parsePositiveInteger(String(maxConcurrencyArg));
    if (maxConcurrency === undefined)
      throw new Error(
        `--max-concurrency expects a positive integer; found ${JSON.stringify(maxConcurrencyArg)}`,
      );
  }
  const workerMode = worker || persistentWorker;
  if (worker && persistentWorker)
    throw new Error("--worker and --persistent_worker cannot be used together");
  if (lsp && workerMode)
    throw new Error(
      "--lsp cannot be used with --worker or --persistent_worker",
    );
  if (
    lsp &&
    (paths.length > 0 ||
      filesReport !== undefined ||
      outputFile !== undefined ||
      printConfig !== undefined ||
      warmCache ||
      fix ||
      fixDryRun ||
      fixType !== undefined ||
      maxWarnings !== undefined ||
      noWarnIgnored ||
      noErrorOnUnmatchedPattern ||
      noInlineConfig)
  )
    throw new Error(
      "--lsp cannot be combined with file paths, --files-report, --output-file, --print-config, --warm-cache, --fix, --fix-dry-run, --fix-type, --max-warnings, --no-warn-ignored, --no-error-on-unmatched-pattern or --no-inline-config",
    );
  if (
    workerMode &&
    (paths.length > 0 ||
      filesReport !== undefined ||
      outputFile !== undefined ||
      printConfig !== undefined)
  )
    throw new Error(
      "Worker requests carry their own paths, --files-report, --output-file and --print-config",
    );
  if (!workerMode && workerMaxRss !== undefined)
    throw new Error(
      "--worker-max-rss requires --worker or --persistent_worker",
    );
  let maxRssMb;
  if (workerMaxRss !== undefined) {
    maxRssMb = Number(workerMaxRss);
    if (!Number.isFinite(maxRssMb) || maxRssMb <= 0)
      throw new Error(
        `--worker-max-rss expects a positive number; found ${JSON.stringify(workerMaxRss)}`,
      );
  }
  if (
    (!workerMode && !lsp && config === undefined) ||
    process.env.LINTRS_BINARY === undefined
  ) {
    throw new Error(
      "Start the compatibility host through the lintrs Rust binary",
    );
  }
  const cache = configureCompileCache(cacheDir);

  if (lsp) {
    const { runLspServer } = await import("./lsp.mjs");
    process.exitCode = await runLspServer({ config, quiet, requireNative });
    return;
  }

  if (workerMode) {
    const { runPersistentWorker } = await import("./persistent-worker.mjs");
    await runPersistentWorker({
      mode: persistentWorker ? "bazel" : "ndjson",
      defaults: {
        config,
        format,
        quiet,
        maxWarnings,
        requireNative,
        noWarnIgnored,
        noErrorOnUnmatchedPattern,
        noInlineConfig,
        fix,
        fixDryRun,
        fixType,
        concurrency,
        maxConcurrency,
      },
      maxRssMb,
    });
    return;
  }

  if (warmCache) {
    const [{ loadConfig }, , { hasTypedConfigs }] = await Promise.all([
      import("./config.mjs"),
      import("./engine.mjs"),
      import("./parallel.mjs"),
    ]);
    const loaded = await loadConfig(config, undefined, {
      basePath: process.cwd(),
    });
    if (hasTypedConfigs(loaded.configs)) {
      try {
        const [, { loadSdk }] = await Promise.all([
          import("./type-services.mjs"),
          import("./type-services/sdk.mjs"),
        ]);
        await loadSdk(process.cwd());
      } catch {
        // Typed services report a missing or broken SDK when linting.
      }
    }
    flushCompileCache();
    const problem = compileCacheProblem(cache);
    if (problem !== undefined)
      throw new Error(`--warm-cache wrote no compile cache: ${problem}`);
    return;
  }

  if (printConfig !== undefined) {
    // ESLint's --print-config: the file's calculated config, serialized by
    // ESLint's own Config#toJSON; `undefined` for an ignored or unmatched file.
    const { loadConfig } = await import("./config.mjs");
    // ESLint's CLI always adds an override config with `rules: {}`
    // (shared/translate-cli-options.js), so every printed config has `rules`.
    const { configs } = await loadConfig(config, undefined, {
      overrideConfig: [{ rules: {} }],
      basePath: process.cwd(),
      deferLazyOffRules: false,
    });
    console.log(
      JSON.stringify(configs.getConfig(resolve(printConfig)), null, "  "),
    );
    return;
  }

  const cwd = process.cwd();
  const formatModule =
    format !== "unix" && format !== "json"
      ? await import("./format.mjs")
      : outputFile !== undefined
        ? await import("./format.mjs")
        : undefined;
  const resolvedOutputFile = formatModule?.assertOutputFilePath(
    outputFile,
    cwd,
  );
  const builtinFormat = format === "unix" || format === "json";
  const formatter = builtinFormat
    ? undefined
    : await formatModule.loadFormatter(format, { cwd });

  const profileEnabled =
    (process.env.TIMING ?? "") !== "" ||
    (process.env.LINTRS_TYPE_PROFILE ?? "") !== "" ||
    (process.env.LINTRS_TRACE ?? "") !== "";
  let profileModule;
  let profile;
  if (profileEnabled) {
    profileModule = await import("./profile.mjs");
    profile = profileModule.profiler();
  }
  const profiles = [];
  const started = performance.now();
  const { lint } = await (profile?.phaseAsync(
    "Host imports",
    () => import("./parallel.mjs"),
  ) ?? import("./parallel.mjs"));
  const isFixing = fix || fixDryRun;
  const hasMaxWarningsLimit = maxWarnings !== undefined && maxWarnings >= 0;
  // As ESLint's CLI: --quiet skips warning-level rules only when no
  // --max-warnings is given (its default, -1), since a limit counts warnings.
  const ruleQuiet = quiet && (maxWarnings ?? -1) === -1;
  let loadedConfig;
  const result = await lint({
    configPath: config,
    // As ESLint's CLI does for `-c`: patterns and relative paths resolve
    // from the working directory, wherever the config module lives. The
    // default config is ./eslint.config.mjs, so that root is unchanged.
    basePath: cwd,
    paths,
    quiet: ruleQuiet,
    fixQuiet: quiet,
    requireNative,
    warnIgnored: !noWarnIgnored,
    errorOnUnmatchedPattern: !noErrorOnUnmatchedPattern,
    noInlineConfig,
    fix,
    fixDryRun,
    fixType,
    concurrency,
    maxConcurrency,
    profiles,
    directOutput:
      builtinFormat && !isFixing && !hasMaxWarningsLimit
        ? {
            format,
            quiet,
            filesReport,
            outputFile: resolvedOutputFile,
          }
        : undefined,
    keepSource: !builtinFormat || format === "json",
    onConfig: builtinFormat
      ? undefined
      : loaded => {
          loadedConfig = loaded;
        },
  });
  profile?.addWall(performance.now() - started);
  if (result?.written === true) {
    process.exitCode = result.hasErrors ? 1 : 0;
  } else {
    const results = result;
    if (fix) {
      const { outputFixes } = await import("./fix.mjs");
      outputFixes(results);
    }
    if (filesReport !== undefined) {
      // Linted files only: an ignore result's file was not linted.
      const { isIgnoreResult } = await import("./engine.mjs");
      writeFileSync(
        filesReport,
        `${JSON.stringify(
          results
            .filter(item => !isIgnoreResult(item))
            .map(item => item.filePath),
        )}\n`,
      );
    }
    const { evaluateMaxWarnings, getErrorResults } =
      await import("./results.mjs");
    const { hasErrors, tooManyWarnings, resultsMeta } = evaluateMaxWarnings(
      results,
      maxWarnings,
    );
    const resultsToPrint = quiet ? getErrorResults(results) : results;
    const { writeFormattedOutput } =
      formatModule ?? (await import("./format.mjs"));
    await writeFormattedOutput({
      results: resultsToPrint,
      format,
      formatter,
      outputFile,
      cwd,
      loadedConfig,
      resultsMeta,
    });
    if (!hasErrors && tooManyWarnings) {
      process.stderr.write(
        `ESLint found too many warnings (maximum: ${maxWarnings}).\n`,
      );
    }
    process.exitCode = hasErrors || tooManyWarnings ? 1 : 0;
  }
  if (profile !== undefined)
    report(
      profileModule,
      profileModule.merge([profile.snapshot(), ...profiles]),
    );
}

// TIMING goes to stderr: stdout carries the lint results (and -f json must
// stay parseable), which is where ESLint differs.
function report(profileModule, snapshot) {
  const limit = profileModule.timingLimit();
  if (limit !== undefined)
    process.stderr.write(profileModule.formatTiming(snapshot, limit));
  const path = process.env.LINTRS_TYPE_PROFILE;
  if (path !== undefined && path !== "") {
    let existing = {};
    try {
      existing = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      // No type-service profile was written (an untyped run); start fresh.
    }
    writeFileSync(
      path,
      JSON.stringify(
        { ...existing, timing: profileModule.summarize(snapshot) },
        null,
        2,
      ),
    );
  }
}

export function handleCliError(error) {
  const details =
    error instanceof AggregateError
      ? error.errors.map(item => String(item)).join("\n")
      : String(error);
  process.stderr.write(`lintrs: ${details}\n`);
  process.exitCode = 2;
}

/** `runCli` options from the arguments the Rust binary starts the host with. */
export function hostOptions(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      quiet: { type: "boolean", default: false },
      "max-warnings": { type: "string" },
      "require-native": { type: "boolean", default: false },
      "no-warn-ignored": { type: "boolean", default: false },
      "no-error-on-unmatched-pattern": { type: "boolean", default: false },
      "no-inline-config": { type: "boolean", default: false },
      fix: { type: "boolean", default: false },
      "fix-dry-run": { type: "boolean", default: false },
      "fix-type": { type: "string", multiple: true },
      "files-report": { type: "string" },
      format: { type: "string", default: "unix" },
      "output-file": { type: "string" },
      concurrency: { type: "string", default: "off" },
      "max-concurrency": { type: "string" },
      "print-config": { type: "string" },
      "warm-cache": { type: "boolean", default: false },
      "cache-dir": { type: "string" },
      worker: { type: "boolean", default: false },
      persistent_worker: { type: "boolean", default: false },
      lsp: { type: "boolean", default: false },
      "worker-max-rss": { type: "string" },
      "paths-file": { type: "string" },
    },
  });
  let paths = positionals;
  if (values["paths-file"] !== undefined) {
    const fromFile = JSON.parse(readFileSync(values["paths-file"], "utf8"));
    paths = paths.length === 0 ? fromFile : [...fromFile, ...paths];
  }
  return {
    config: values.config,
    quiet: values.quiet,
    maxWarnings: values["max-warnings"],
    requireNative: values["require-native"],
    noWarnIgnored: values["no-warn-ignored"],
    noErrorOnUnmatchedPattern: values["no-error-on-unmatched-pattern"],
    noInlineConfig: values["no-inline-config"],
    fix: values.fix,
    fixDryRun: values["fix-dry-run"],
    fixType: values["fix-type"],
    filesReport: values["files-report"],
    format: values.format,
    outputFile: values["output-file"],
    concurrency: values.concurrency,
    maxConcurrency: values["max-concurrency"],
    printConfig: values["print-config"],
    warmCache: values["warm-cache"],
    cacheDir: values["cache-dir"],
    worker: values.worker,
    persistentWorker: values.persistent_worker,
    lsp: values.lsp,
    workerMaxRss: values["worker-max-rss"],
    paths,
    pathsFile: values["paths-file"],
  };
}

function isMainScript() {
  if (process.argv[1] === undefined) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainScript()) {
  Promise.try(() => {
    const parsedOptions = hostOptions(process.argv.slice(2));
    // Read above. The launcher deletes it too, but not if it is killed.
    if (parsedOptions.pathsFile !== undefined)
      rmSync(parsedOptions.pathsFile, { force: true });
    // Normalize `process.argv` when `--paths-file` was used so user configs
    // inspecting `process.argv` observe the same positional tail after `--`.
    const pathsFlagIdx = process.argv.findIndex(
      (arg, idx) =>
        idx >= 2 && (arg === "--paths-file" || arg.startsWith("--paths-file=")),
    );
    if (pathsFlagIdx !== -1) {
      const removeCount = process.argv[pathsFlagIdx] === "--paths-file" ? 2 : 1;
      process.argv.splice(pathsFlagIdx, removeCount);
      if (!process.argv.includes("--")) {
        // One by one: spreading this many arguments overflows the stack.
        process.argv.push("--");
        for (const path of parsedOptions.paths) process.argv.push(path);
      }
    }
    return runCli(parsedOptions);
  }).catch(handleCliError);
}
