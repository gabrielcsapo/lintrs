// The main thread and the workers share one type-checker session and one
// streaming Rust finalizer. When the V8 compile cache is already warm, workers
// spawn before `loadConfig` so every isolate boots and loads ESLint plugins in
// parallel with the main thread. In JS-rule runs, every thread dynamically
// claims LPT-ordered chunks from a shared work-stealing cursor; runs with
// native Rust rule crates keep a preparation barrier before parsing so crates
// build before raw-transfer buffers are allocated.
import { lstatSync, readdirSync, statSync } from "node:fs";
import {
  createRequire,
  flushCompileCache,
  getCompileCacheDir,
} from "node:module";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";

import { loadConfig } from "./config.mjs";
import { createConfigFilter, ruleFilterFor } from "./rule-filter.mjs";
import { discoverFiles, selectFiles } from "./engine.mjs";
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
import { inlineConfigs, scanInlineComments } from "./inline-config.mjs";
import { scopeConfig } from "./config-scope.mjs";
import {
  attachStreamingFinalizer,
  createStreamingFinalizer,
  finalizeHost,
  parseFinalizedJson,
} from "./results.mjs";

const require = createRequire(import.meta.url);

const CHUNK_MAX_FILES = 16;
const CHUNK_TARGET_BYTES = 32 * 1024;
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

// LPT scheduling (largest files first, stable tie-break by original order) so
// heavy files start early and small files balance the tail.
function orderBySizeDescending(files) {
  const sized = files.map((file, index) => {
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      // Unreadable files surface normally when parsed.
    }
    return { file, size, index };
  });
  sized.sort((a, b) => b.size - a.size || a.index - b.index);
  const ordered = new Array(sized.length);
  const sizes = new Int32Array(sized.length);
  for (let i = 0; i < sized.length; i++) {
    ordered[i] = sized[i].file;
    sizes[i] = sized[i].size;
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
  const prepared = Promise.withResolvers();
  const completed = Promise.withResolvers();
  prepared.promise.catch(() => {});
  completed.promise.catch(() => {});
  const worker = new Worker(new URL(import.meta.url), {
    workerData: options,
    env,
  });
  threads.push(worker);
  let abortHandler = onAbort;
  const fail = error => {
    abortHandler?.();
    prepared.reject(error);
    completed.reject(error);
  };
  let outcome;
  worker.on("message", message => {
    if (message.failure !== undefined) fail(new Error(message.failure));
    else if (message.prepared !== undefined) prepared.resolve(message.prepared);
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
    prepared: prepared.promise,
    completed: completed.promise,
    setOnAbort(fn) {
      abortHandler = fn;
    },
  };
}

// Scopes the configuration to one slice of files and selects and configures
// them; also lists the native rule libraries they enable.
async function prepare(loaded, slice, quiet, profile, preScanned) {
  const loadedConfig = await (profile?.phaseAsync("Configuration scoping", () =>
    scopeConfig(loaded, slice),
  ) ?? scopeConfig(loaded, slice));
  const select = () =>
    selectFiles(slice, loadedConfig.configs, { allowEmpty: true });
  const files = profile?.phase("File configuration", select) ?? select();
  const configure = () =>
    inlineConfigs(files, loadedConfig.configs, loadedConfig.rules, preScanned);
  const inlineOverrides =
    profile?.phase("Inline configuration", configure) ?? configure();
  const libraries = new Set();
  const filter = createConfigFilter(
    loadedConfig.rules,
    ruleFilterFor({ quiet, ruleFilter: loadedConfig.ruleFilter }),
  );
  for (const file of files)
    for (const [id, setting] of Object.entries(
      filter(inlineOverrides.get(file) ?? loadedConfig.configs.getConfig(file))
        .rules ?? {},
    )) {
      if (setting[0] === 0) continue;
      const meta = loadedConfig.rules.get(id)?.meta?.lintrs;
      if (meta?.native !== true) continue;
      const { plugin, rule, crate, prebuilt, root } = meta;
      libraries.add(JSON.stringify({ plugin, rule, crate, prebuilt, root }));
    }
  return {
    files,
    loadedConfig,
    inlineOverrides,
    libraries: [...libraries].map(value => JSON.parse(value)),
  };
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
    if (concurrency !== "off" && !requireNative && canEagerSpawn()) {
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

    const useNativeBarrier = requireNative || hasAnyNativeRules(loadedConfig);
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

    if (!useNativeBarrier) {
      Atomics.store(cursor, 0, workers);
      for (const item of running) item.setOnAbort(abortAll);

      const { files: orderedFiles, sizes } = orderBySizeDescending(files);
      const inlineSources =
        profile?.phase("Inline configuration", () =>
          scanInlineComments(orderedFiles),
        ) ?? scanInlineComments(orderedFiles);
      // Each thread opens the projects of the files it claims. Shared counts
      // of every project's files left let a thread release a project once no
      // thread has any of its files left, as single-thread runs do.
      let sharedProjects;
      if (typed) {
        const { countProjectFiles } = await import("./type-services.mjs");
        const counts = countProjectFiles(
          orderedFiles,
          configs,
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
      };
      for (const item of running) item.worker.postMessage(work);

      const scopedConfig = await (profile?.phaseAsync(
        "Configuration scoping",
        () => scopeConfig(loadedConfig, orderedFiles),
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
      const totalSelected = checkStolenOutcomes(
        allOutcomes,
        orderedFiles.length,
      );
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
    }

    // Native-rule preparation barrier path: pre-scan inline comments once on
    // the main thread, prepare slices to discover enabled native crates, build
    // them before any worker allocates raw-transfer buffers, then lint into
    // the shared streaming finalizer.
    const inlineSources =
      profile?.phase("Inline configuration", () => scanInlineComments(files)) ??
      scanInlineComments(files);
    const preScanned = new Map(
      inlineSources.map(source => [source.filePath, source]),
    );
    const slices = Array.from({ length: workers }, (_, index) =>
      files.slice(
        Math.floor((index * files.length) / workers),
        Math.floor(((index + 1) * files.length) / workers),
      ),
    );
    for (let i = 0; i < running.length; i++) {
      running[i].worker.postMessage({
        mode: "barrier",
        files: slices[i + 1],
        inlineSources,
        finalizerToken,
        keepSource,
      });
    }
    const own = await prepare(
      loadedConfig,
      slices[0],
      quiet,
      profile,
      preScanned,
    );
    const preparations = await Promise.all(running.map(item => item.prepared));
    const selected = [
      ...own.files,
      ...preparations.flatMap(item => item.files),
    ];
    if (selected.length === 0) throw new Error("No configured files selected");
    const { createNativeLibraryResolver } =
      await import("./native/resolve.mjs");
    const resolveLibrary = createNativeLibraryResolver();
    for (const preparation of [own, ...preparations])
      for (const meta of preparation.libraries) {
        resolveLibrary(meta);
      }
    for (const item of running) item.worker.postMessage("start");
    const ownOutcome = await attached(workerEnv.LINTRS_SHARED_SESSION, () =>
      lintIntoShared({
        configPath,
        quiet,
        requireNative,
        files: own.files,
        loadedConfig: own.loadedConfig,
        inlineOverrides: own.inlineOverrides,
        finalizer,
        keepSource,
      }),
    );
    const workerOutcomes = await Promise.all(
      running.map(item => item.completed),
    );
    const allOutcomes = [ownOutcome, ...workerOutcomes];
    const totalCount = allOutcomes.reduce((sum, item) => sum + item.count, 0);
    if (totalCount !== selected.length)
      throw new Error("lintrs did not return every input file exactly once");
    if (finalizer !== undefined) {
      const anyIllFormedFix = allOutcomes.some(item => item.hasIllFormedFix);
      return finishSharedFinalizer(finalizer, directOutput, anyIllFormedFix);
    }
    const results = allOutcomes.flatMap(item => item.results);
    const order = new Map(
      selected.map((file, index) => [resolve(file), index]),
    );
    if (
      results.length !== selected.length ||
      new Set(results.map(result => result.filePath)).size !==
        selected.length ||
      results.some(result => !order.has(result.filePath))
    )
      throw new Error("lintrs did not return every input file exactly once");
    results.sort((a, b) => order.get(a.filePath) - order.get(b.filePath));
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
    } else if (work.mode === "steal") {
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
      });
      parentPort.postMessage({ outcome, profile: profiler()?.snapshot() });
    } else {
      const preScanned = new Map(
        (work.inlineSources ?? []).map(source => [source.filePath, source]),
      );
      const { files, loadedConfig, inlineOverrides, libraries } = await prepare(
        loaded,
        work.files,
        workerData.quiet,
        profile,
        preScanned,
      );
      const start = new Promise(resolve => parentPort.once("message", resolve));
      parentPort.postMessage({
        prepared: { files, libraries },
      });
      await start;
      attachedFinalizer = attachStreamingFinalizer(work.finalizerToken);
      if (work.finalizerToken !== undefined && attachedFinalizer === undefined)
        throw new Error(
          "lintrs worker could not attach to the shared finalizer",
        );
      const outcome = await lintIntoShared({
        ...workerData,
        files,
        loadedConfig,
        inlineOverrides,
        finalizer: attachedFinalizer,
        keepSource: work.keepSource,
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
