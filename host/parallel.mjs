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

import { loadConfig } from "./config.mjs";
import { ruleFilterFor } from "./rule-filter.mjs";
import { discoverFiles } from "./engine.mjs";
import { profiler } from "./profile.mjs";

function hasTypedConfigs(configs) {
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

// ESLint's getWorkerCountFor (eslint/lib/eslint/eslint.js): `auto` is
// ceil(files / 50) capped at half the machine's cores; a count of one means
// the work runs on the main thread.
export function workerCount(files, concurrency, cpus = availableParallelism()) {
  if (concurrency === "off") return 1;
  if (concurrency === "auto") {
    const cap = Math.max(1, Math.floor(cpus / 2));
    return Math.max(1, Math.min(Math.ceil(files / 50), cap));
  }
  return Math.min(concurrency, Math.max(1, files));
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
function estimateFileCount(paths, limit) {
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
    visit(resolve(path));
    if (count >= limit) break;
  }
  return count;
}

function hasAnyNativeRules(loadedConfig) {
  for (const config of loadedConfig.configs) {
    for (const plugin of Object.values(config.plugins ?? {})) {
      for (const rule of Object.values(plugin?.rules ?? {})) {
        if (rule?.meta?.lintrs?.native === true) return true;
      }
    }
  }
  return false;
}

// Directory-preserving LPT scheduling: groups files by directory (preserving
// alphabetical order inside each directory so sibling files stay together on
// the same type-checker lane and module-resolver cache), and orders
// directories by total byte size descending so heavy areas start first while
// dynamic chunk claiming balances the tail.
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
    for (let i = 0; i < group.files.length; i++) {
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
  const keepSource =
    directOutput === undefined || directOutput.format === "json";
  const finalizer =
    options.loadedConfig?.knownRules !== undefined
      ? createStreamingFinalizer(options.loadedConfig.knownRules, keepSource)
      : undefined;
  if (finalizer === undefined) {
    return finalizeHost(
      await runHost({
        configPath: options.configPath,
        paths: options.files,
        quiet: options.quiet,
        requireNative: options.requireNative,
        loadedConfig: options.loadedConfig,
        inlineOverrides: options.inlineOverrides,
      }),
    );
  }
  try {
    const result = await runHost({
      configPath: options.configPath,
      paths: options.files,
      quiet: options.quiet,
      requireNative: options.requireNative,
      loadedConfig: options.loadedConfig,
      inlineOverrides: options.inlineOverrides,
      finalizer,
      keepSource,
    });
    // Rust writes the report straight to fd 1, past Node's `process.stdout`
    // queue. Where that stream writes asynchronously (pipes on macOS), text
    // a plugin printed while linting can still be queued there, so the
    // report goes through `process.stdout` too, keeping the order.
    if (
      directOutput !== undefined &&
      !result.hasIllFormedFix &&
      process.stdout.writableLength === 0
    ) {
      const hasErrors = finalizer.finishToOutput(
        directOutput.format,
        directOutput.quiet,
        directOutput.filesReport ?? null,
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
  requireNative,
  loadedConfig,
  inlineOverrides,
  inlineSources,
  finalizer,
  keepSource = true,
  isAborted,
  sharedProjects,
  resolvedNativeLibraries,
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
    requireNative,
    loadedConfig,
    inlineOverrides,
    inlineSources,
    finalizer,
    keepSource,
    isAborted,
    sharedProjects,
    resolvedNativeLibraries,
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
  const results = result.files.length === 0 ? [] : finalizeHost(result);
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
    workerData: options,
    env,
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

// Discovers and resolves every native rule library enabled by at least one
// selected file (from base configs or inline comments, respecting --quiet and
// ruleFilter) before any thread allocates raw-transfer buffers. Returns
// `[key, libraryPath]` entries so workers reuse the resolved paths without
// re-hashing crates or spawning cargo.
async function resolveEnabledNativeLibraries(
  scopedConfig,
  orderedFiles,
  inlineSources,
  quiet,
) {
  const { createNativeLibraryResolver, nativeLibraryKey } =
    await import("./native/resolve.mjs");
  const rulesByLibrary = new Map();
  const seenRuleIds = new Set();
  const registerNativeRule = (id, rule) => {
    const meta = rule?.meta?.lintrs;
    if (meta?.native !== true || seenRuleIds.has(id)) return;
    seenRuleIds.add(id);
    const key = nativeLibraryKey(meta);
    let entry = rulesByLibrary.get(key);
    if (entry === undefined) {
      entry = { meta, ruleIds: [] };
      rulesByLibrary.set(key, entry);
    }
    entry.ruleIds.push([id, rule]);
  };
  for (const [id, rule] of scopedConfig.rules) registerNativeRule(id, rule);
  for (const config of scopedConfig.configs) {
    for (const [namespace, plugin] of Object.entries(config.plugins ?? {})) {
      for (const [name, rule] of Object.entries(plugin?.rules ?? {})) {
        registerNativeRule(`${namespace}/${name}`, rule);
      }
    }
  }
  if (rulesByLibrary.size === 0) return [];

  const selectRule = ruleFilterFor({
    quiet,
    ruleFilter: scopedConfig.ruleFilter,
  });
  const pending = new Map(rulesByLibrary);
  const enabledMetas = [];
  const checkRules = configRules => {
    if (configRules === undefined || pending.size === 0) return;
    for (const [key, entry] of pending) {
      for (const [id, rule] of entry.ruleIds) {
        const setting = configRules[id];
        const severity = setting?.[0] ?? 0;
        if (severity === 0) continue;
        if (
          selectRule !== undefined &&
          !selectRule({ ruleId: id, severity, rule })
        )
          continue;
        enabledMetas.push([key, entry.meta]);
        pending.delete(key);
        break;
      }
    }
  };

  // Deduplicate base config objects and stop as soon as every library is found.
  const seenConfigs = new Set();
  for (const file of orderedFiles) {
    if (pending.size === 0) break;
    const config = scopedConfig.configs.getConfig(file);
    if (config === undefined || seenConfigs.has(config)) continue;
    seenConfigs.add(config);
    checkRules(config.rules);
  }

  // Only inspect inline-configured files if some native library was not already
  // enabled by any base config (e.g. `/* eslint plugin/rule: error */`).
  if (pending.size > 0 && inlineSources.length > 0) {
    for (const inlineSource of inlineSources) {
      if (pending.size === 0) break;
      const base = scopedConfig.configs.getConfig(inlineSource.filePath);
      if (base === undefined) continue;
      const overridden = inlineConfigFromSource(
        inlineSource,
        base,
        scopedConfig.rules,
      );
      if (overridden !== undefined) checkRules(overridden.rules);
    }
  }

  if (enabledMetas.length === 0) return [];
  const resolveLibrary = createNativeLibraryResolver();
  return enabledMetas.map(([key, meta]) => [key, resolveLibrary(meta)]);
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
    process.stdout.writableLength === 0
  ) {
    const hasErrors = finalizer.finishToOutput(
      directOutput.format,
      directOutput.quiet,
      directOutput.filesReport ?? null,
    );
    return { written: true, hasErrors };
  }
  return parseFinalizedJson(finalizer.finishJson(), anyIllFormedFix);
}

async function prepareWorkerEnv(ownerRef) {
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
  requireNative,
  concurrency,
  profiles,
  directOutput,
}) {
  const profile = profiler();
  const ownerRef = { owner: undefined };
  let finalizer;
  const threads = [];
  let cursorBuffer;
  let cursor;
  let workerEnv;
  const eagerRunning = [];

  try {
    // When the compile cache is warm (or disabled), spawn workers BEFORE
    // `loadConfig` so every worker isolate boots and loads ESLint plugins in
    // parallel with the main thread instead of waiting serially behind it.
    if (concurrency !== "off" && canEagerSpawn()) {
      const cap =
        concurrency === "auto"
          ? Math.max(1, Math.floor(availableParallelism() / 2)) * 50
          : concurrency;
      const estimated = estimateFileCount(paths, cap);
      const eagerWorkers = workerCount(estimated, concurrency);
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
                requireNative,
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
    const { configs } = loadedConfig;
    warmRuntime(configs);
    const files =
      profile?.phase("File discovery", () => discoverFiles(paths, configs)) ??
      discoverFiles(paths, configs);
    if (files.length === 0) throw new Error("No configured files selected");
    const workers = workerCount(files.length, concurrency);
    if (workers === 1) {
      // A cancelled worker's failure is its own: it must not stop the run.
      for (const item of eagerRunning) {
        item.setOnAbort(undefined);
        item.worker.postMessage({ mode: "cancel" });
      }
      return await lintFiles({
        configPath,
        files,
        quiet,
        requireNative,
        directOutput,
        loadedConfig: await (profile?.phaseAsync("Configuration scoping", () =>
          scopeConfig(loadedConfig, files),
        ) ?? scopeConfig(loadedConfig, files)),
      });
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
      directOutput === undefined || directOutput.format === "json";
    if (loadedConfig.knownRules !== undefined) {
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
    // so the threads must send it.
    const keepSource = finalizer === undefined || finalizedSource;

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
              requireNative,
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

    const hasNativeRules = hasAnyNativeRules(loadedConfig);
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
    const inlineSources =
      profile?.phase("Inline configuration", () =>
        scanInlineComments(orderedFiles),
      ) ?? scanInlineComments(orderedFiles);

    // When native Rust rules are present, scope and resolve/build enabled
    // native libraries on the main thread BEFORE posting work to workers so
    // cargo never forks after any thread allocates raw-transfer buffers.
    let scopedConfig;
    let resolvedNativeLibraries;
    if (hasNativeRules) {
      scopedConfig = await (profile?.phaseAsync("Configuration scoping", () =>
        scopeConfig(loadedConfig, orderedFiles),
      ) ?? scopeConfig(loadedConfig, orderedFiles));
      resolvedNativeLibraries = await resolveEnabledNativeLibraries(
        scopedConfig,
        orderedFiles,
        inlineSources,
        quiet,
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
        (scopedConfig ?? loadedConfig).configs,
        loadedConfig.root,
      );
      const keys = [...counts.keys()];
      const buffer = new SharedArrayBuffer(4 * Math.max(1, keys.length));
      const remaining = new Int32Array(buffer);
      for (let index = 0; index < keys.length; index++)
        remaining[index] = counts.get(keys[index]);
      sharedProjects = { keys, buffer };
    }
    const work = {
      mode: "steal",
      files: orderedFiles,
      sizes,
      inlineSources,
      workers,
      finalizerToken,
      sharedProjects,
      keepSource,
      resolvedNativeLibraries,
    };
    for (const item of running) item.worker.postMessage(work);

    scopedConfig ??= await (profile?.phaseAsync("Configuration scoping", () =>
      scopeConfig(loadedConfig, orderedFiles),
    ) ?? scopeConfig(loadedConfig, orderedFiles));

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
          requireNative,
          loadedConfig: scopedConfig,
          inlineSources,
          finalizer,
          keepSource,
          isAborted: () => Atomics.load(cursor, 1) !== 0,
          sharedProjects,
          resolvedNativeLibraries,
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
    if (totalSelected === 0) throw new Error("No configured files selected");
    if (finalizer !== undefined) {
      const anyIllFormedFix = allOutcomes.some(item => item.hasIllFormedFix);
      return finishSharedFinalizer(finalizer, directOutput, anyIllFormedFix);
    }
    const results = allOutcomes.flatMap(item => item.results);
    if (
      results.length !== totalSelected ||
      new Set(results.map(result => result.filePath)).size !== totalSelected
    )
      throw new Error("lintrs did not return every input file exactly once");
    results.sort(compareUtf16);
    return results;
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

if (!isMainThread) {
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
    // parent sends while we load is queued and ready immediately.
    const workPromise = new Promise(resolve =>
      parentPort.once("message", resolve),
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
        requireNative: workerData.requireNative,
        loadedConfig: scopedConfig,
        inlineSources,
        finalizer: attachedFinalizer,
        keepSource: work.keepSource,
        isAborted: () => Atomics.load(workerCursor, 1) !== 0,
        sharedProjects: work.sharedProjects,
        resolvedNativeLibraries: work.resolvedNativeLibraries,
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
