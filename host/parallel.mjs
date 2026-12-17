// The main thread and the workers share one type-checker session and one
// streaming Rust finalizer. When the V8 compile cache is already warm, workers
// spawn before `loadConfig` so every isolate boots and loads ESLint plugins in
// parallel with the main thread. Every thread dynamically claims LPT-ordered
// chunks from a shared work-stealing cursor; when native Rust rule crates are
// enabled, the main thread resolves and builds them before posting work so
// crates build before any thread allocates raw-transfer buffers.
import { lstatSync, readdirSync, statSync } from "node:fs";
import {
  createRequire,
  flushCompileCache,
  getCompileCacheDir,
} from "node:module";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";

import { loadConfig, resolveRules } from "./config.mjs";
import { applyMatchedGroups, exportMatchedGroups } from "./config-array.mjs";
import { createConfigFilter, ruleFilterFor } from "./rule-filter.mjs";
import { checkRequireNative, findFiles } from "./engine.mjs";
import { profiler } from "./profile.mjs";
import { workerExecArgv } from "./ts-loader.mjs";

export function hasTypedConfigs(configs) {
  for (const config of configs) {
    const options = config?.languageOptions?.parserOptions;
    if (
      options?.projectService ||
      options?.project ||
      options?.programs ||
      options?.lintrsProjects
    )
      return true;
  }
  return false;
}

// Begins loading the rule engine (and the tsrs SDK when any config entry uses
// type information) in the background so module loading overlaps with file
// discovery and inline-comment scanning instead of stalling when work starts.
function warmRuntime(configs) {
  void import("./engine.mjs").catch(() => {});
  if (process.env.LINTRS_BINARY !== undefined && hasTypedConfigs(configs)) {
    void import("./type-services/sdk.mjs")
      .then(({ loadSdk }) => loadSdk(process.cwd()))
      .catch(() => {});
  }
}
import {
  collectInlineRuleIds,
  inlineConfigFromSource,
  scanInlineComments,
} from "./inline-config.mjs";
import { scopeConfig } from "./config-scope.mjs";
import {
  attachStreamingFinalizer,
  createStreamingFinalizer,
  finalizeHost,
  parseFinalizedJson,
} from "./results.mjs";

const require = createRequire(import.meta.url);

const PARALLEL_WORKER = "lintrs-parallel-worker";
const CHUNK_MAX_FILES = 64;
const CHUNK_TARGET_BYTES = 128 * 1024;
const SKIP_ESTIMATE_DIRS = new Set(["node_modules", ".git"]);
const CANDIDATE_FILE_RE = /\.(?:[cm]?[jt]sx?|graphql)$/u;

function describeFailure(error) {
  return error instanceof AggregateError
    ? `${error.stack}\n${error.errors.map(describeFailure).join("\n")}`
    : error instanceof Error
      ? (error.stack ?? String(error))
      : String(error);
}

const AUTO_FILES_PER_WORKER = 50;

// ESLint's getWorkerCountFor (eslint/lib/eslint/eslint.js): `auto` is
// ceil(files / 50) capped at half the machine's cores; a count of one means
// the work runs on the main thread. `maxConcurrency` (--max-concurrency or
// LINTRS_MAX_CONCURRENCY) only ever lowers that result.
export function workerCount(
  files,
  concurrency,
  cpus = availableParallelism(),
  maxConcurrency = undefined,
) {
  let count;
  if (concurrency === "off") count = 1;
  else if (concurrency === "auto") {
    const cap = Math.max(1, Math.floor(cpus / 2));
    count = Math.max(
      1,
      Math.min(Math.ceil(files / AUTO_FILES_PER_WORKER), cap),
    );
  } else count = Math.min(concurrency, Math.max(1, files));
  return maxConcurrency === undefined
    ? count
    : Math.max(1, Math.min(count, maxConcurrency));
}

// How many files `estimateFileCount` needs to see before `loadConfig` to
// size eager workers: 0 when at most one thread can ever run, so nothing is
// walked or spawned.
export function eagerEstimateLimit(
  concurrency,
  cpus = availableParallelism(),
  maxConcurrency = undefined,
) {
  if (concurrency === "off") return 0;
  const auto = concurrency === "auto";
  const cap = auto ? Math.max(1, Math.floor(cpus / 2)) : concurrency;
  const bounded =
    maxConcurrency === undefined ? cap : Math.min(cap, maxConcurrency);
  if (bounded <= 1) return 0;
  return auto ? bounded * AUTO_FILES_PER_WORKER : bounded;
}

// Returns whether workers can be spawned before `loadConfig` on the main
// thread. Only when the V8 compile cache is active AND currently empty do we
// wait for the parent to load the config and flush bytecode first so workers
// don't redundantly compile cold plugins (and see a populated cache).
function canEagerSpawn() {
  const dir = getCompileCacheDir();
  if (dir === undefined) return true;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile()) return true;
      if (entry.isDirectory() && readdirSync(join(dir, entry.name)).length > 0)
        return true;
    }
  } catch {
    return true;
  }
  return false;
}

// Fast bounded walk (<1ms) to size eager worker spawning before `loadConfig`,
// stopping as soon as enough candidate files are seen to saturate `limit`.
function estimateFileCount(paths, limit, basePath) {
  let count = 0;
  const visit = target => {
    if (count >= limit) return;
    let stat;
    try {
      stat = lstatSync(target);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      let entries;
      try {
        entries = readdirSync(target, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (count >= limit) return;
        if (entry.isDirectory()) {
          if (!SKIP_ESTIMATE_DIRS.has(entry.name))
            visit(join(target, entry.name));
        } else if (entry.isFile() && CANDIDATE_FILE_RE.test(entry.name)) {
          count++;
        }
      }
    } else if (CANDIDATE_FILE_RE.test(target)) {
      count++;
    }
  };
  for (const path of paths) {
    visit(resolve(basePath ?? process.cwd(), path));
    if (count >= limit) break;
  }
  return count;
}

// Whether a rule enabled in a config entry that may apply to the run's files
// (as `scopeConfig` keeps them), or named by inline configuration, runs
// natively. Only those rules are read, so a plugin none of whose rules apply
// is never loaded; files' final configs then decide which libraries build.
function hasAnyNativeRules(loadedConfig, inlineSources) {
  resolveRules(loadedConfig, loadedConfig.configs, { entries: true });
  for (const rule of loadedConfig.rules.values())
    if (rule.meta?.lintrs?.native === true) return true;
  for (const id of collectInlineRuleIds(inlineSources))
    if (loadedConfig.lookupRule(id)?.meta?.lintrs?.native === true) return true;
  return false;
}

// Directory-preserving LPT scheduling: groups files by directory (so sibling
// files stay together on the same type-checker lane and module-resolver
// cache), orders directories by total byte size descending so heavy areas
// start first, and files inside each by size descending, while dynamic chunk
// claiming balances the tail.
function orderBySizeDescending(files) {
  const byDir = new Map();
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      // Unreadable files surface normally when parsed.
    }
    const dir = dirname(file);
    let group = byDir.get(dir);
    if (group === undefined) {
      group = { files: [], sizes: [], totalSize: 0, order: byDir.size };
      byDir.set(dir, group);
    }
    group.files.push(file);
    group.sizes.push(size);
    group.totalSize += size;
  }
  const groups = [...byDir.values()];
  groups.sort((a, b) => b.totalSize - a.totalSize || a.order - b.order);
  const ordered = new Array(files.length);
  const sizes = new Int32Array(files.length);
  let out = 0;
  for (const group of groups) {
    // Largest first inside a directory too (stable, so equal sizes keep
    // their order): a large file claimed last would become the tail.
    const order = group.files.map((_, i) => i);
    order.sort((a, b) => group.sizes[b] - group.sizes[a]);
    for (const i of order) {
      ordered[out] = group.files[i];
      sizes[out] = group.sizes[i];
      out++;
    }
  }
  return { files: ordered, sizes };
}

// Each thread starts with its own 1-file seed (`files[workerIndex]`) so every
// thread participates even on small inputs, then claims dynamic chunks whose
// size adapts to both file bytes and remaining work via `Atomics.add`.
function createBatchClaimer(files, sizes, cursor, workers, workerIndex) {
  let seeded = false;
  const total = files.length;
  const claim = () => {
    const batch = next();
    if (batch !== undefined) claim.claimed += batch.length;
    return batch;
  };
  // The number of files this thread claimed, so the caller can check that
  // every file was claimed by some thread.
  claim.claimed = 0;
  return claim;
  function next() {
    if (Atomics.load(cursor, 1) !== 0) return undefined;
    if (!seeded) {
      seeded = true;
      if (workerIndex < total) return [files[workerIndex]];
    }
    const pos = Atomics.load(cursor, 0);
    if (pos >= total) return undefined;
    const remaining = total - pos;
    const maxCount = Math.min(
      CHUNK_MAX_FILES,
      Math.max(1, Math.floor(remaining / (workers * 3))),
    );
    let count = 1;
    let bytes = sizes[pos] ?? 0;
    while (
      count < maxCount &&
      pos + count < total &&
      bytes < CHUNK_TARGET_BYTES
    ) {
      bytes += sizes[pos + count] ?? 0;
      count++;
    }
    const start = Atomics.add(cursor, 0, count);
    if (start >= total) return undefined;
    const end = Math.min(start + count, total);
    return files.slice(start, end);
  }
}

// Throws unless the work-stealing threads linted every file: each was
// claimed by one thread, no thread stopped early, and every thread
// finalized what it selected.
export function checkStolenOutcomes(outcomes, total) {
  if (outcomes.some(outcome => outcome.aborted))
    throw new Error("lintrs stopped before linting every input file");
  const claimed = outcomes.reduce((sum, outcome) => sum + outcome.claimed, 0);
  const count = outcomes.reduce((sum, outcome) => sum + outcome.count, 0);
  const selected = outcomes.reduce(
    (sum, outcome) => sum + outcome.selectedCount,
    0,
  );
  if (claimed !== total || count !== selected)
    throw new Error("lintrs did not return every input file exactly once");
  return selected;
}

function compareUtf16(a, b) {
  if (a.filePath < b.filePath) return -1;
  if (a.filePath > b.filePath) return 1;
  return 0;
}

async function lintFiles(options) {
  const { runHost } = await import("./engine.mjs");
  const { directOutput } = options;
  const isFixing = Boolean(options.fix || options.fixDryRun);
  const keepSource =
    options.keepSource ??
    (directOutput === undefined || directOutput.format === "json");
  const finalizer =
    !isFixing && options.loadedConfig?.knownRules !== undefined
      ? createStreamingFinalizer(options.loadedConfig.knownRules, keepSource)
      : undefined;
  if (finalizer === undefined) {
    const result = await runHost({
      configPath: options.configPath,
      paths: options.files,
      quiet: options.quiet,
      fixQuiet: options.fixQuiet,
      requireNative: options.requireNative,
      noInlineConfig: options.noInlineConfig,
      fix: options.fix,
      fixDryRun: options.fixDryRun,
      fixType: options.fixType,
      loadedConfig: options.loadedConfig,
      inlineOverrides: options.inlineOverrides,
      keepSource,
      allowMultipleRegistrations: options.allowMultipleRegistrations,
      textOverrides: options.textOverrides,
      // Discovery's candidates may all lack a config (with
      // --no-error-on-unmatched-pattern); that run lints nothing.
      allowEmpty: true,
    });
    return result.alreadyFinalized || result.files.length === 0
      ? result.files
      : finalizeHost(result);
  }
  try {
    const result = await runHost({
      configPath: options.configPath,
      paths: options.files,
      quiet: options.quiet,
      fixQuiet: options.fixQuiet,
      requireNative: options.requireNative,
      noInlineConfig: options.noInlineConfig,
      loadedConfig: options.loadedConfig,
      inlineOverrides: options.inlineOverrides,
      finalizer,
      keepSource,
      allowMultipleRegistrations: options.allowMultipleRegistrations,
      textOverrides: options.textOverrides,
      // Discovery's candidates may all lack a config (with
      // --no-error-on-unmatched-pattern); that run lints nothing.
      allowEmpty: true,
    });
    // Rust writes the report straight to fd 1, past Node's `process.stdout`
    // queue. Where that stream writes asynchronously (pipes on macOS), text
    // a plugin printed while linting can still be queued there, so the
    // report goes through `process.stdout` too, keeping the order.
    if (
      directOutput !== undefined &&
      !result.hasIllFormedFix &&
      (directOutput.outputFile !== undefined ||
        process.stdout.writableLength === 0)
    ) {
      const hasErrors = finalizer.finishToOutput(
        directOutput.format,
        directOutput.quiet,
        directOutput.filesReport ?? null,
        directOutput.outputFile ?? null,
      );
      return { written: true, hasErrors };
    }
    return parseFinalizedJson(finalizer.finishJson(), result.hasIllFormedFix);
  } finally {
    finalizer.close();
  }
}

async function lintIntoShared({
  configPath,
  files,
  nextBatch,
  quiet,
  fixQuiet,
  requireNative,
  noInlineConfig,
  fix,
  fixDryRun,
  fixType,
  loadedConfig,
  inlineOverrides,
  inlineSources,
  finalizer,
  keepSource = true,
  isAborted,
  sharedProjects,
  resolvedNativeLibraries,
  allowMultipleRegistrations,
  textOverrides,
}) {
  const { runHost } = await import("./engine.mjs");
  if (nextBatch === undefined && files.length === 0) {
    return { count: 0, selectedCount: 0, hasIllFormedFix: false, results: [] };
  }
  const result = await runHost({
    configPath,
    paths: files,
    nextBatch,
    quiet,
    fixQuiet,
    requireNative,
    noInlineConfig,
    fix,
    fixDryRun,
    fixType,
    loadedConfig,
    inlineOverrides,
    inlineSources,
    finalizer,
    keepSource,
    isAborted,
    sharedProjects,
    resolvedNativeLibraries,
    allowMultipleRegistrations,
    textOverrides,
  });
  const claimed = nextBatch?.claimed;
  const aborted = result.aborted === true;
  if (finalizer !== undefined) {
    return {
      count: result.count,
      selectedCount: result.selectedCount,
      hasIllFormedFix: result.hasIllFormedFix,
      claimed,
      aborted,
    };
  }
  const results = result.alreadyFinalized
    ? result.files
    : result.files.length === 0
      ? []
      : finalizeHost(result);
  return {
    count: results.length,
    selectedCount: result.selectedCount,
    hasIllFormedFix: false,
    results,
    claimed,
    aborted,
  };
}

function spawnWorker(options, env, threads, profiles, onAbort) {
  const completed = Promise.withResolvers();
  completed.promise.catch(() => {});
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { ...options, role: PARALLEL_WORKER },
    env,
    execArgv: workerExecArgv(),
  });
  threads.push(worker);
  let abortHandler = onAbort;
  const fail = error => {
    abortHandler?.();
    completed.reject(error);
  };
  let outcome;
  worker.on("message", message => {
    if (message.failure !== undefined) fail(new Error(message.failure));
    else {
      outcome = message.outcome;
      if (message.profile !== undefined) profiles?.push(message.profile);
    }
  });
  worker.on("error", fail);
  worker.on("exit", code => {
    if (code !== 0 || outcome === undefined)
      fail(new Error(`lintrs worker exited ${code}`));
    else completed.resolve(outcome);
  });
  return {
    worker,
    completed: completed.promise,
    setOnAbort(fn) {
      abortHandler = fn;
    },
  };
}

/**
 * Each file's config as a serial run lints it: the base config, then its
 * inline settings, then --quiet and the config's ruleFilter. Files sharing a
 * config (no inline settings) share one object.
 */
function* effectiveConfigs(loaded, files, inlineSources, quiet) {
  const filter = createConfigFilter(
    loaded.rules,
    ruleFilterFor({ quiet, ruleFilter: loaded.ruleFilter }),
  );
  const inlineByFile = new Map(
    inlineSources.map(source => [source.filePath, source]),
  );
  for (const file of files) {
    const base = loaded.configs.getConfig(file);
    if (base === undefined) continue;
    const source = inlineByFile.get(file);
    const config =
      source === undefined
        ? base
        : (inlineConfigFromSource(source, base, loaded.rules) ?? base);
    yield [file, filter(config)];
  }
}

// Resolves (building if needed) every native rule library that some file
// actually runs, before any thread allocates raw-transfer buffers, so cargo
// never forks after them. Returns `[key, libraryPath]` entries so workers
// reuse the resolved paths without re-hashing crates or spawning cargo.
async function resolveEnabledNativeLibraries(entries, rules) {
  const { createNativeLibraryResolver, nativeLibraryKey } =
    await import("./native/resolve.mjs");
  const enabled = new Map();
  const seen = new Set();
  for (const [, config] of entries) {
    if (seen.has(config)) continue;
    seen.add(config);
    for (const [id, setting] of Object.entries(config.rules ?? {})) {
      if ((setting[0] ?? 0) === 0) continue;
      const meta = rules.get(id)?.meta?.lintrs;
      if (meta?.native !== true) continue;
      const key = nativeLibraryKey(meta);
      if (!enabled.has(key)) enabled.set(key, meta);
    }
  }
  if (enabled.size === 0) return [];
  const resolveLibrary = createNativeLibraryResolver();
  return [...enabled].map(([key, meta]) => [key, resolveLibrary(meta)]);
}

// Runs `action` with this thread's type services attached to the shared
// session, like a worker's, when there is one.
async function attached(token, action) {
  if (token === undefined) return action();
  const previous = process.env.LINTRS_SHARED_SESSION;
  process.env.LINTRS_SHARED_SESSION = token;
  try {
    return await action();
  } finally {
    if (previous === undefined) delete process.env.LINTRS_SHARED_SESSION;
    else process.env.LINTRS_SHARED_SESSION = previous;
  }
}

function finishSharedFinalizer(finalizer, directOutput, anyIllFormedFix) {
  // As in lintFiles: text still queued on process.stdout goes first.
  if (
    directOutput !== undefined &&
    !anyIllFormedFix &&
    (directOutput.outputFile !== undefined ||
      process.stdout.writableLength === 0)
  ) {
    const hasErrors = finalizer.finishToOutput(
      directOutput.format,
      directOutput.quiet,
      directOutput.filesReport ?? null,
      directOutput.outputFile ?? null,
    );
    return { written: true, hasErrors };
  }
  return parseFinalizedJson(finalizer.finishJson(), anyIllFormedFix);
}

async function prepareWorkerEnv(ownerRef) {
  // Workers load the native binding; this thread must hold it first.
  const { pinNativeBinding } = await import("./native/home.mjs");
  pinNativeBinding();
  const env = { ...process.env };
  // Locating the tsrs SDK in a source checkout runs rustc and cargo. Do it
  // once here, before any worker allocates raw-transfer buffers in this
  // shared process (a later fork would fail with ENOMEM on Linux).
  if (env.LINTRS_TSRS_SDK === undefined) {
    try {
      const { tsrsSdkRoot } = await import("./type-services/sdk.mjs");
      env.LINTRS_TSRS_SDK = tsrsSdkRoot(process.cwd());
    } catch {
      // Untyped runs never need the SDK; let typed workers report it.
    }
  }
  if (process.env.LINTRS_IN_PROCESS_BINDING !== undefined) {
    // One owner session shared by every worker keeps a single program;
    // workers attach through LINTRS_SHARED_SESSION and each checks it on
    // a checker lane of its own (vendor/tsrs_api checker/lane.rs).
    const binding = require(process.env.LINTRS_IN_PROCESS_BINDING);
    ownerRef.owner = binding.createSession(process.cwd());
    env.LINTRS_SHARED_SESSION = ownerRef.owner.share();
  }
  return env;
}

/** `profiles`, when given, collects each worker thread's profiler snapshot
 * (TIMING); the single-thread path profiles into the caller's thread. */
export async function lint({
  configPath,
  basePath,
  paths,
  quiet,
  fixQuiet = quiet,
  requireNative,
  warnIgnored = true,
  errorOnUnmatchedPattern = true,
  noInlineConfig = false,
  fix = false,
  fixDryRun = false,
  fixType,
  concurrency,
  maxConcurrency,
  profiles,
  directOutput,
  keepSource: keepSourceOption,
  allowMultipleRegistrations = false,
  textOverrides,
  onConfig,
}) {
  const isFixing = Boolean(fix || fixDryRun);
  const profile = profiler();
  const ownerRef = { owner: undefined };
  let finalizer;
  const threads = [];
  let cursorBuffer;
  let cursor;
  let workerEnv;
  const eagerRunning = [];

  try {
    const cpus = availableParallelism();
    // When the compile cache is warm (or disabled), spawn workers BEFORE
    // `loadConfig` so every worker isolate boots and loads ESLint plugins in
    // parallel with the main thread instead of waiting serially behind it.
    const estimateCap = eagerEstimateLimit(concurrency, cpus, maxConcurrency);
    if (estimateCap > 0 && canEagerSpawn()) {
      const estimated = estimateFileCount(paths, estimateCap, basePath);
      const eagerWorkers = workerCount(
        estimated,
        concurrency,
        cpus,
        maxConcurrency,
      );
      if (eagerWorkers > 1) {
        workerEnv = await prepareWorkerEnv(ownerRef);
        cursorBuffer = new SharedArrayBuffer(8);
        cursor = new Int32Array(cursorBuffer);
        Atomics.store(cursor, 1, 0);
        const abortAll = () => Atomics.store(cursor, 1, 1);
        for (let index = 1; index < eagerWorkers; index++) {
          eagerRunning.push(
            spawnWorker(
              {
                workerIndex: index,
                configPath,
                basePath,
                quiet,
                fixQuiet,
                requireNative,
                noInlineConfig,
                fix,
                fixDryRun,
                fixType,
                textOverrides,
                cursorBuffer,
              },
              workerEnv,
              threads,
              profiles,
              abortAll,
            ),
          );
        }
      }
    }

    const loadedConfig = await (profile?.phaseAsync("Configuration load", () =>
      loadConfig(configPath, undefined, { basePath }),
    ) ?? loadConfig(configPath, undefined, { basePath }));
    onConfig?.(loadedConfig);
    const { configs } = loadedConfig;
    warmRuntime(configs);
    const discover = () =>
      findFiles(paths, configs, {
        cwd: basePath,
        textOverrides,
        warnIgnored,
        errorOnUnmatchedPattern,
      });
    const { files, ignored } =
      profile?.phase("File discovery", discover) ?? discover();
    if (files.length === 0) return ignored;
    // Explicit files that are not linted report a warning each (ESLint's
    // ignore results), sorted in with the linted files' results, so the
    // report is written from the results rather than by the finalizer.
    const withIgnored = results =>
      ignored.length === 0 || results.written === true
        ? results
        : [...results, ...ignored].sort(compareUtf16);
    if (ignored.length > 0 && directOutput !== undefined) {
      keepSourceOption ??= directOutput.format === "json";
      directOutput = undefined;
    }
    const workers = workerCount(
      files.length,
      concurrency,
      cpus,
      maxConcurrency,
    );
    if (workers === 1) {
      // A cancelled worker's failure is its own: it must not stop the run.
      for (const item of eagerRunning) {
        item.setOnAbort(undefined);
        item.worker.postMessage({ mode: "cancel" });
      }
      return withIgnored(
        await lintFiles({
          configPath,
          files,
          quiet,
          fixQuiet,
          requireNative,
          noInlineConfig,
          fix,
          fixDryRun,
          fixType,
          directOutput,
          keepSource: keepSourceOption,
          allowMultipleRegistrations,
          textOverrides,
          loadedConfig: await (profile?.phaseAsync(
            "Configuration scoping",
            () => scopeConfig(loadedConfig, files),
          ) ?? scopeConfig(loadedConfig, files)),
        }),
      );
    }

    if (workerEnv === undefined) {
      workerEnv = await prepareWorkerEnv(ownerRef);
    }
    if (cursorBuffer === undefined) {
      cursorBuffer = new SharedArrayBuffer(8);
      cursor = new Int32Array(cursorBuffer);
      Atomics.store(cursor, 1, 0);
    }
    const abortAll = () => Atomics.store(cursor, 1, 1);
    const finalizedSource =
      keepSourceOption ??
      (directOutput === undefined || directOutput.format === "json");
    if (!isFixing && loadedConfig.knownRules !== undefined) {
      finalizer = createStreamingFinalizer(
        loadedConfig.knownRules,
        finalizedSource,
      );
    }
    const finalizerToken =
      typeof finalizer?.share === "function" ? finalizer.share() : undefined;
    if (finalizer !== undefined && finalizerToken === undefined) {
      finalizer.close();
      finalizer = undefined;
    }
    // Without the shared finalizer, results are finalized with their source,
    // so the threads must send it. In autofix mode each thread finalizes its
    // own results, so `finalizedSource` decides directly.
    const keepSource = isFixing
      ? finalizedSource
      : finalizer === undefined || finalizedSource;

    // Trim any excess eager workers, or spawn remaining workers after flushing
    // the compile cache so cold-cache runs share compiled bytecode.
    const neededWorkers = workers - 1;
    const running = eagerRunning.slice(0, neededWorkers);
    for (const excess of eagerRunning.slice(neededWorkers)) {
      excess.setOnAbort(undefined);
      excess.worker.postMessage({ mode: "cancel" });
    }
    if (running.length < neededWorkers) {
      flushCompileCache();
      for (let index = running.length + 1; index <= neededWorkers; index++) {
        running.push(
          spawnWorker(
            {
              workerIndex: index,
              configPath,
              basePath,
              quiet,
              fixQuiet,
              requireNative,
              noInlineConfig,
              fix,
              fixDryRun,
              fixType,
              textOverrides,
              cursorBuffer,
            },
            workerEnv,
            threads,
            profiles,
            abortAll,
          ),
        );
      }
    }

    const typed = hasTypedConfigs(configs);
    // Emitting the tsrs SDK forks node, which Linux refuses (ENOMEM) once a
    // thread's parser holds its raw-transfer buffers. Emit it here, before
    // any thread is given files, so later loads (warmRuntime, type
    // services) find it emitted.
    if (typed) {
      const { ensureCompiledSdk, tsrsSdkRoot } =
        await import("./type-services/sdk.mjs");
      try {
        ensureCompiledSdk(
          workerEnv.LINTRS_TSRS_SDK ?? tsrsSdkRoot(process.cwd()),
        );
      } catch {
        // Typed services report a missing or broken SDK where they need it.
      }
    }

    Atomics.store(cursor, 0, workers);
    for (const item of running) item.setOnAbort(abortAll);

    const { files: orderedFiles, sizes } = orderBySizeDescending(files);
    const inlineSources = noInlineConfig
      ? []
      : (profile?.phase("Inline configuration", () =>
          scanInlineComments(orderedFiles, textOverrides),
        ) ?? scanInlineComments(orderedFiles, textOverrides));

    // Workers scope their configs while this thread decides what may run
    // natively; they start linting on the second message.
    for (const item of running)
      item.worker.postMessage({
        mode: "steal",
        files: orderedFiles,
        sizes,
        inlineSources,
        workers,
        finalizerToken,
        keepSource,
      });
    const scopedConfig = await (profile?.phaseAsync(
      "Configuration scoping",
      () => scopeConfig(loadedConfig, orderedFiles),
    ) ?? scopeConfig(loadedConfig, orderedFiles));
    // When native Rust rules are present, resolve/build enabled native
    // libraries on the main thread BEFORE any thread starts linting so cargo
    // never forks after a thread allocates raw-transfer buffers. Both use
    // each file's config after inline settings and rule filtering, so a
    // parallel run builds, and rejects, exactly what a serial run does.
    const hasNativeRules = hasAnyNativeRules(scopedConfig, inlineSources);
    let resolvedNativeLibraries;
    if (hasNativeRules || requireNative) {
      const entries = [
        ...effectiveConfigs(scopedConfig, orderedFiles, inlineSources, quiet),
      ];
      if (requireNative) checkRequireNative(entries, scopedConfig.rules);
      if (hasNativeRules)
        resolvedNativeLibraries = await resolveEnabledNativeLibraries(
          entries,
          scopedConfig.rules,
        );
    }

    // Each thread opens the projects of the files it claims. Shared counts
    // of every project's files left let a thread release a project once no
    // thread has any of its files left, as single-thread runs do.
    let sharedProjects;
    if (typed) {
      const { countProjectFiles } = await import("./type-services.mjs");
      const counts = countProjectFiles(
        orderedFiles,
        scopedConfig.configs,
        loadedConfig.root,
      );
      const keys = [...counts.keys()];
      const buffer = new SharedArrayBuffer(4 * Math.max(1, keys.length));
      const remaining = new Int32Array(buffer);
      for (let index = 0; index < keys.length; index++)
        remaining[index] = counts.get(keys[index]);
      sharedProjects = { keys, buffer };
    }
    const prematchedGroups = exportMatchedGroups(
      scopedConfig.configs,
      orderedFiles,
    );
    for (const item of running)
      item.worker.postMessage({
        sharedProjects,
        resolvedNativeLibraries,
        prematchedGroups,
      });

    let ownOutcome;
    try {
      ownOutcome = await attached(workerEnv.LINTRS_SHARED_SESSION, () =>
        lintIntoShared({
          configPath,
          nextBatch: createBatchClaimer(
            orderedFiles,
            sizes,
            cursor,
            workers,
            0,
          ),
          quiet,
          fixQuiet,
          requireNative,
          noInlineConfig,
          fix,
          fixDryRun,
          fixType,
          loadedConfig: scopedConfig,
          inlineSources,
          finalizer,
          keepSource,
          isAborted: () => Atomics.load(cursor, 1) !== 0,
          sharedProjects,
          resolvedNativeLibraries,
          allowMultipleRegistrations,
          textOverrides,
        }),
      );
    } catch (error) {
      abortAll();
      throw error;
    }

    const workerOutcomes = await Promise.all(
      running.map(item => item.completed),
    );
    const allOutcomes = [ownOutcome, ...workerOutcomes];
    const totalSelected = checkStolenOutcomes(allOutcomes, orderedFiles.length);
    if (finalizer !== undefined) {
      const anyIllFormedFix = allOutcomes.some(item => item.hasIllFormedFix);
      return withIgnored(
        finishSharedFinalizer(finalizer, directOutput, anyIllFormedFix),
      );
    }
    const results = allOutcomes.flatMap(item => item.results);
    if (
      results.length !== totalSelected ||
      new Set(results.map(result => result.filePath)).size !== totalSelected
    )
      throw new Error("lintrs did not return every input file exactly once");
    return withIgnored(results.sort(compareUtf16));
  } finally {
    if (cursor !== undefined) Atomics.store(cursor, 1, 1);
    await Promise.all(threads.map(worker => worker.terminate()));
    finalizer?.close();
    if (ownerRef.owner !== undefined) {
      if (profile === undefined) ownerRef.owner.close();
      else profile.phase("Project release", () => ownerRef.owner.close());
    }
  }
}

// Other threads (the persistent worker's lint thread) import this module too.
if (!isMainThread && workerData?.role === PARALLEL_WORKER) {
  const workerCursor =
    workerData.cursorBuffer === undefined
      ? undefined
      : new Int32Array(workerData.cursorBuffer);
  let attachedFinalizer;
  // Only a worker given files may stop the others. Before that (and for a
  // cancelled spare), the parent hears of a failure and decides itself.
  let claimsWork = false;
  try {
    const profile = profiler();
    // Register the work listener before loading config so any message the
    // parent sends while we load is queued and ready immediately. The work
    // comes first; the go-ahead to lint follows once the main thread has
    // resolved native libraries, and is listened for at once.
    let startPromise;
    const workPromise = new Promise(resolve =>
      parentPort.once("message", work => {
        if (work.mode !== "cancel")
          startPromise = new Promise(start =>
            parentPort.once("message", start),
          );
        resolve(work);
      }),
    );
    const loaded = await (profile?.phaseAsync("Configuration load", () =>
      loadConfig(workerData.configPath, undefined, {
        basePath: workerData.basePath,
      }),
    ) ??
      loadConfig(workerData.configPath, undefined, {
        basePath: workerData.basePath,
      }));
    warmRuntime(loaded.configs);
    const work = await workPromise;
    claimsWork = work.mode !== "cancel";
    if (work.mode === "cancel") {
      parentPort.postMessage({ outcome: { cancelled: true } });
    } else {
      const { files, sizes, inlineSources, workers } = work;
      const scopedConfig = await (profile?.phaseAsync(
        "Configuration scoping",
        () => scopeConfig(loaded, files),
      ) ?? scopeConfig(loaded, files));
      const { sharedProjects, resolvedNativeLibraries, prematchedGroups } =
        await startPromise;
      applyMatchedGroups(scopedConfig.configs, files, prematchedGroups);
      attachedFinalizer = attachStreamingFinalizer(work.finalizerToken);
      if (work.finalizerToken !== undefined && attachedFinalizer === undefined)
        throw new Error(
          "lintrs worker could not attach to the shared finalizer",
        );
      const outcome = await lintIntoShared({
        configPath: workerData.configPath,
        nextBatch: createBatchClaimer(
          files,
          sizes,
          workerCursor,
          workers,
          workerData.workerIndex,
        ),
        quiet: workerData.quiet,
        fixQuiet: workerData.fixQuiet,
        requireNative: workerData.requireNative,
        noInlineConfig: workerData.noInlineConfig,
        fix: workerData.fix,
        fixDryRun: workerData.fixDryRun,
        fixType: workerData.fixType,
        loadedConfig: scopedConfig,
        inlineSources,
        finalizer: attachedFinalizer,
        keepSource: work.keepSource,
        isAborted: () => Atomics.load(workerCursor, 1) !== 0,
        sharedProjects,
        resolvedNativeLibraries,
        textOverrides: workerData.textOverrides,
      });
      parentPort.postMessage({ outcome, profile: profiler()?.snapshot() });
    }
  } catch (error) {
    if (claimsWork && workerCursor !== undefined)
      Atomics.store(workerCursor, 1, 1);
    parentPort.postMessage({ failure: describeFailure(error) });
  } finally {
    attachedFinalizer?.close();
  }
}
