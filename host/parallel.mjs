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
import { availableParallelism, totalmem } from "node:os";
import { getHeapStatistics } from "node:v8";
import { dirname, join, resolve } from "node:path";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";

import { loadConfig, resolveRules } from "./config.mjs";
import { inProcessBinding } from "./host-command.mjs";
import {
  applyMatchedGroups,
  compactWorkerGroups,
  exportMatchedGroups,
  prematchFiles,
  setLazySelectRule,
} from "./config-array.mjs";
import { createConfigFilter, ruleFilterFor } from "./rule-filter.mjs";
import {
  checkRequireNative,
  discoverFilesForLint,
  findFiles,
} from "./engine.mjs";
import { pinNativeBinding } from "./native/home.mjs";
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

function hasFallbackProjectConfigs(configs) {
  const projectsSym = Symbol.for("lintrs.disabledLintrsProjects");
  const disabledSym = Symbol.for("lintrs.disabledTypeChecking");
  for (const config of configs) {
    const po = config?.languageOptions?.parserOptions;
    if (Array.isArray(po?.[projectsSym]) || po?.[disabledSym] === true)
      return true;
  }
  return false;
}

// Begins loading the rule engine (and the tsrs SDK when any config entry uses
// type information) in the background so module loading overlaps with file
// discovery and inline-comment scanning instead of stalling when work starts.
function warmRuntime(configs) {
  void import("./engine.mjs").catch(() => {});
  if (
    process.env.LINTRS_BINARY !== undefined &&
    (hasTypedConfigs(configs) || hasFallbackProjectConfigs(configs))
  ) {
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
import { scopeConfig, scopeConfigByIndices } from "./config-scope.mjs";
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

const MB = 2 ** 20;
// `--concurrency auto` keeps the process under this share of the memory it
// may use, unless LINTRS_AUTO_MEMORY_LIMIT sets the budget.
const AUTO_MEMORY_SHARE = 0.6;
// Threads are sized to fit, and stopped to get back to, this share of it,
// leaving room to grow.
const AUTO_MEMORY_TARGET = 0.9;
// AUTO_FIRST_THREADS threads start at once. The others start as soon as a
// thread has linted a file if the budget fits every thread using as much
// memory as the whole process does then. Otherwise, once each started
// thread has linted AUTO_PROBE_FILES files, the thread count becomes what
// the budget fits with every thread at AUTO_HEAP_GROWTH times the largest
// heap so far, since a thread's heap goes on growing as it checks more of
// the program.
const AUTO_FIRST_THREADS = 2;
const AUTO_PROBE_FILES = 4;
// A thread measures memory at most this often (milliseconds), and after its
// AUTO_PROBE_FILES-th file.
const AUTO_MEMORY_SAMPLE_MS = 20;
const AUTO_HEAP_GROWTH = 2;

// The memory this process may use: the machine's, or a container's (cgroup)
// limit when that is smaller.
export function memoryLimit(
  total = totalmem(),
  constrained = process.constrainedMemory(),
) {
  return constrained > 0 && constrained < total ? constrained : total;
}

// LINTRS_AUTO_MEMORY_LIMIT: the megabytes `--concurrency auto` keeps the
// process under, 0 for no limit, or undefined (unset or empty) for the
// default, `autoMemoryBudget`.
export function parseAutoMemoryLimit(setting) {
  if (setting === undefined || setting === "") return undefined;
  if (!/^\d+$/u.test(setting))
    throw new Error(
      `LINTRS_AUTO_MEMORY_LIMIT: expected megabytes, or 0 for no limit, found \`${setting}\``,
    );
  return Number(setting);
}

// The default budget in megabytes.
export function autoMemoryBudget(limit = memoryLimit()) {
  return Math.floor((limit / MB) * AUTO_MEMORY_SHARE);
}

// The process's memory in megabytes once threads that stop have given back
// their heaps. `used` is the process's memory, `heaps[i]` thread i's V8 heap
// (0 once it exited) and `heapPeak` the most the heaps ever held together.
// V8 keeps the pages a heap gives back, an exited thread's too, and reuses
// them for any heap, so memory below that peak is free for the heaps to
// grow into. Threads at or above `allowed` are stopping: their heaps are as
// good as free.
export function projectedMemory(used, heaps, allowed, heapPeak = 0) {
  let live = 0;
  for (const heap of heaps) live += heap;
  let projected = used - Math.max(0, heapPeak - live);
  for (let index = allowed; index < heaps.length; index++)
    projected -= heaps[index];
  return projected;
}

// How many threads fit the budget, each at AUTO_HEAP_GROWTH times the
// largest heap, on top of the memory that is not the heaps'.
export function threadsThatFit(projected, heaps, budget) {
  let live = 0;
  let largest = 0;
  for (const heap of heaps) {
    live += heap;
    largest = Math.max(largest, heap);
  }
  const room = budget * AUTO_MEMORY_TARGET - (projected - live);
  return Math.max(1, Math.floor(room / (largest * AUTO_HEAP_GROWTH)));
}

// How many threads may go on claiming work (threads below that index do).
// Over `budget`, the highest-indexed threads stop until the rest fit
// `budget * AUTO_MEMORY_TARGET`; the main thread (0) always stays.
export function threadsToKeep(projected, heaps, allowed, budget) {
  if (projected <= budget) return allowed;
  let keep = allowed;
  while (keep > 1 && projected > budget * AUTO_MEMORY_TARGET) {
    keep--;
    projected -= heaps[keep];
  }
  return keep;
}

// The process's memory in bytes: its physical footprint where the native
// binding reports one (macOS, where it counts compressed pages that
// resident memory leaves out), else resident memory, covering every thread.
function processMemorySampler() {
  const footprint = pinNativeBinding()?.memoryFootprint;
  if (typeof footprint === "function" && footprint() !== undefined)
    return footprint;
  return process.memoryUsage.rss;
}

// Shared Int32 slots of the `--concurrency auto` memory governor, then each
// thread's V8 heap in megabytes.
const ALLOWED = 0; // threads below this index may claim work
const HEAP_PEAK = 1; // the most the heaps held together, in megabytes
const SETTLED = 2; // 1 once no more threads will start
const PROBED = 3; // threads that linted AUTO_PROBE_FILES files
const GOVERNOR_SLOTS = 4;

// The threads that start at once, each with a one-file seed; a memory
// governor starts the others later, if at all.
export function startingThreads(workers, governor) {
  return governor === undefined
    ? workers
    : Math.min(workers, AUTO_FIRST_THREADS);
}

function createGovernorState(workers, budget) {
  const buffer = new SharedArrayBuffer(4 * (GOVERNOR_SLOTS + workers));
  const state = { buffer, budget };
  new Int32Array(buffer, 0, GOVERNOR_SLOTS)[ALLOWED] = startingThreads(
    workers,
    state,
  );
  return state;
}

// One thread's view of the `--concurrency auto` memory budget. Threads
// check the process's memory after each file and before each claim, and
// start the waiting threads that fit (see AUTO_FIRST_THREADS). Past the
// budget at any time, the highest-indexed threads claim no more. A thread
// that stops finishes its batch and exits, and the others take over its
// share of the files.
function createMemoryGovernor({ buffer, budget }, index) {
  const shared = new Int32Array(buffer, 0, GOVERNOR_SLOTS);
  const heaps = new Int32Array(buffer, 4 * GOVERNOR_SLOTS);
  const sample = processMemorySampler();
  let files = 0;
  let sampled = -Infinity;
  const setHeap = megabytes => {
    Atomics.store(heaps, index, megabytes);
    let live = 0;
    for (let thread = 0; thread < heaps.length; thread++)
      live += Atomics.load(heaps, thread);
    for (let peak = Atomics.load(shared, HEAP_PEAK); live > peak;) {
      const seen = Atomics.compareExchange(shared, HEAP_PEAK, peak, live);
      if (seen === peak) break;
      peak = seen;
    }
  };
  const settle = (from, to) => {
    if (to !== from) Atomics.compareExchange(shared, ALLOWED, from, to);
    Atomics.store(shared, SETTLED, 1);
    Atomics.notify(shared, ALLOWED);
  };
  return {
    // Whether this thread, once started, may go on claiming work; `linted`
    // after each file.
    check(linted = false) {
      const allowed = Atomics.load(shared, ALLOWED);
      if (index >= allowed) return false;
      const probed = linted && ++files === AUTO_PROBE_FILES;
      if (probed) Atomics.add(shared, PROBED, 1);
      const now = performance.now();
      if (!probed && now - sampled < AUTO_MEMORY_SAMPLE_MS) return true;
      sampled = now;
      setHeap(Math.ceil(getHeapStatistics().total_heap_size / MB));
      const projected = projectedMemory(
        sample() / MB,
        heaps,
        allowed,
        Atomics.load(shared, HEAP_PEAK),
      );
      const keep = threadsToKeep(projected, heaps, allowed, budget);
      if (keep < allowed) settle(allowed, keep);
      else if (!Atomics.load(shared, SETTLED)) {
        // Every thread at what the whole process uses now fits: start them
        // all without waiting.
        if (
          files > 0 &&
          projected * heaps.length <= budget * AUTO_MEMORY_TARGET
        )
          settle(allowed, heaps.length);
        else if (Atomics.load(shared, PROBED) >= allowed)
          settle(
            allowed,
            Math.min(heaps.length, threadsThatFit(projected, heaps, budget)),
          );
      }
      return index < Atomics.load(shared, ALLOWED);
    },
    // Blocks a thread that did not start at once until it may (true) or
    // never will, or `done()` (false).
    waitToStart(done) {
      for (;;) {
        if (done()) return false;
        const allowed = Atomics.load(shared, ALLOWED);
        if (index < allowed) return true;
        if (Atomics.load(shared, SETTLED))
          return index < Atomics.load(shared, ALLOWED);
        Atomics.wait(shared, ALLOWED, allowed, 100);
      }
    },
    // This thread's heap is about to be given back.
    exited() {
      setHeap(0);
    },
    isSettled() {
      return Atomics.load(shared, SETTLED) !== 0;
    },
  };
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

const MAX_GRAPHQL_WORKERS = 4;
const FILES_PER_GRAPHQL_WORKER = 256;
const GRAPHQL_CHUNK_MAX_FILES = 64;

function desiredGraphqlWorkerCount(graphqlCount) {
  if (graphqlCount <= 0) return 0;
  return Math.min(
    MAX_GRAPHQL_WORKERS,
    Math.max(1, Math.ceil(graphqlCount / FILES_PER_GRAPHQL_WORKER)),
  );
}

// Fast bounded walk (<1ms) to size eager worker spawning before `loadConfig`,
// stopping as soon as enough candidate files are seen to saturate `limit`.
function estimateFileCount(paths, limit, basePath) {
  let scriptCount = 0;
  let graphqlCount = 0;
  const effective = () => {
    const gqlWorkers = desiredGraphqlWorkerCount(graphqlCount);
    if (gqlWorkers === 0) return scriptCount;
    return scriptCount + gqlWorkers * AUTO_FILES_PER_WORKER;
  };
  const visit = target => {
    if (effective() >= limit) return;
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
        if (effective() >= limit) return;
        if (entry.isDirectory()) {
          if (!SKIP_ESTIMATE_DIRS.has(entry.name))
            visit(join(target, entry.name));
        } else if (entry.isFile() && CANDIDATE_FILE_RE.test(entry.name)) {
          if (entry.name.endsWith(".graphql")) graphqlCount++;
          else scriptCount++;
        }
      }
    } else if (CANDIDATE_FILE_RE.test(target)) {
      if (target.endsWith(".graphql")) graphqlCount++;
      else scriptCount++;
    }
  };
  for (const path of paths) {
    visit(resolve(basePath ?? process.cwd(), path));
    if (effective() >= limit) break;
  }
  return effective();
}

// Whether a rule enabled in a config entry that may apply to the run's files
// (as `scopeConfig` keeps them), or named by inline configuration, runs
// natively. Only those rules are read, so a plugin none of whose rules apply
// is never loaded; files' final configs then decide which libraries build.
function hasAnyNativeRules(loadedConfig, inlineSources, selectRule) {
  const inlineRuleIds = new Set(collectInlineRuleIds(inlineSources));
  resolveRules(loadedConfig, loadedConfig.configs, {
    entries: true,
    selectRule,
    inlineRuleIds,
  });
  for (const rule of loadedConfig.rules.values())
    if (rule.meta?.lintrs?.native === true) return true;
  for (const id of inlineRuleIds)
    if (loadedConfig.lookupRule(id)?.meta?.lintrs?.native === true) return true;
  return false;
}

// Moves the last `count` files, the smallest of the smallest directories,
// to the front to be the seeds of the threads that start at once. A memory
// governor starts the others once a thread has linted a file, so this
// keeps that first file quick.
export function seedSmallestFirst(files, sizes, count) {
  const tail = Math.min(count, files.length);
  if (tail === 0) return;
  const moved = files.splice(files.length - tail, tail);
  files.unshift(...moved);
  const movedSizes = sizes.slice(sizes.length - tail);
  sizes.copyWithin(tail, 0, sizes.length - tail);
  sizes.set(movedSizes, 0);
}

// Project- and directory-preserving LPT scheduling: when `fileProjects` maps
// files to tsconfig projects, all subdirectories of the same project form one
// contiguous scheduling unit so `tsrs` snapshots reach remaining === 0 and
// release their arena memory immediately instead of staying live across the
// entire run. Inside each unit, directories are ordered by total byte size
// descending and files inside each directory by size descending.
function orderBySizeDescending(files, fileProjects) {
  if (files.length === 0) {
    return { files: [], sizes: new Int32Array(0) };
  }
  const binding = inProcessBinding();
  if (
    typeof binding?.orderFilesBySize === "function" &&
    files.every(file => !file.includes("\0"))
  ) {
    let projectIds;
    if (fileProjects !== undefined && fileProjects.size > 0) {
      projectIds = new Int32Array(files.length);
      const idByKey = new Map();
      for (let i = 0; i < files.length; i++) {
        const key = fileProjects.get(files[i]);
        if (key === undefined) {
          projectIds[i] = -1;
        } else {
          let id = idByKey.get(key);
          if (id === undefined) {
            id = idByKey.size;
            idByKey.set(key, id);
          }
          projectIds[i] = id;
        }
      }
    }
    const buf = binding.orderFilesBySize(
      files.length,
      files.join("\0"),
      projectIds,
    );
    const words = new Int32Array(buf.buffer, buf.byteOffset, files.length * 2);
    const ordered = new Array(files.length);
    for (let i = 0; i < files.length; i++) {
      ordered[i] = files[words[i]];
    }
    const sizes = words.slice(files.length);
    return { files: ordered, sizes };
  }
  const units = new Map();
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      // Unreadable files surface normally when parsed.
    }
    const dir = dirname(file);
    const projectKey = fileProjects?.get(file);
    const unitKey = projectKey !== undefined ? `p:${projectKey}` : `d:${dir}`;
    let unit = units.get(unitKey);
    if (unit === undefined) {
      unit = { dirs: new Map(), totalSize: 0, order: units.size };
      units.set(unitKey, unit);
    }
    let group = unit.dirs.get(dir);
    if (group === undefined) {
      group = { files: [], sizes: [], totalSize: 0, order: unit.dirs.size };
      unit.dirs.set(dir, group);
    }
    group.files.push(file);
    group.sizes.push(size);
    group.totalSize += size;
    unit.totalSize += size;
  }
  const sortedUnits = [...units.values()];
  sortedUnits.sort((a, b) => b.totalSize - a.totalSize || a.order - b.order);
  const ordered = new Array(files.length);
  const sizes = new Int32Array(files.length);
  let out = 0;
  for (const unit of sortedUnits) {
    const groups = [...unit.dirs.values()];
    groups.sort((a, b) => b.totalSize - a.totalSize || a.order - b.order);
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
  }
  return { files: ordered, sizes };
}

// Each thread starts with its own 1-file seed (`files[workerIndex]`) so every
// thread participates even on small inputs, then claims dynamic chunks whose
// size adapts to both file bytes and remaining work via `Atomics.add`, for
// as long as the memory `governor`, when there is one, lets it. Under a
// governor only the threads that start at once have seeds.
function createBatchClaimer(
  files,
  sizes,
  cursor,
  workers,
  workerIndex,
  governor,
  scriptTotal = files.length,
  graphqlWorkers = 0,
) {
  let seeded = false;
  let started = workerIndex < startingThreads(workers, governor);
  let stopped = false;
  const total = scriptTotal;
  const graphqlEnd = files.length;
  const canClaimGraphql =
    graphqlWorkers > 0 &&
    workerIndex < graphqlWorkers &&
    scriptTotal < graphqlEnd;
  const allWorkDone = () =>
    Atomics.load(cursor, 1) !== 0 ||
    (Atomics.load(cursor, 0) >= total &&
      (!canClaimGraphql || Atomics.load(cursor, 2) >= graphqlEnd));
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
      if (started && workerIndex < total) return [files[workerIndex]];
    }
    if (stopped || allWorkDone()) return undefined;
    if (!started) {
      started = governor.waitToStart(allWorkDone);
      stopped = !started;
    }
    if (stopped || (governor !== undefined && !governor.check())) {
      stopped = true;
      return undefined;
    }
    const claimGraphqlBatch = () => {
      const gqlPos = Atomics.load(cursor, 2);
      if (gqlPos >= graphqlEnd) return undefined;
      const gqlRemaining = graphqlEnd - gqlPos;
      const gqlCount = Math.min(
        GRAPHQL_CHUNK_MAX_FILES,
        Math.max(1, Math.ceil(gqlRemaining / (graphqlWorkers * 3))),
      );
      const gqlStart = Atomics.add(cursor, 2, gqlCount);
      if (gqlStart >= graphqlEnd) return undefined;
      return files.slice(gqlStart, Math.min(gqlStart + gqlCount, graphqlEnd));
    };
    if (
      canClaimGraphql &&
      (governor === undefined || governor.isSettled() || total === 0)
    ) {
      const gqlBatch = claimGraphqlBatch();
      if (gqlBatch !== undefined) return gqlBatch;
    }
    const pos = Atomics.load(cursor, 0);
    if (pos < total) {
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
      if (start < total) {
        const end = Math.min(start + count, total);
        return files.slice(start, end);
      }
    }
    if (!canClaimGraphql) return undefined;
    return claimGraphqlBatch();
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
  const dropClean = Boolean(directOutput?.quiet && !directOutput?.filesReport);
  const finalizer =
    !isFixing && options.loadedConfig?.knownRules !== undefined
      ? createStreamingFinalizer(
          options.loadedConfig.knownRules,
          keepSource,
          dropClean,
        )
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
      prevalidatedPaths: true,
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
      prevalidatedPaths: true,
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
  afterFile,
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
    afterFile,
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
function* effectiveConfigs(
  loaded,
  files,
  inlineSources,
  quiet,
  { uniqueConfigsOnly = false, groupByFile } = {},
) {
  const filter = createConfigFilter(
    loaded.rules,
    ruleFilterFor({ quiet, ruleFilter: loaded.ruleFilter }),
  );
  const inlineByFile = new Map(
    inlineSources.map(source => [source.filePath, source]),
  );
  const seenGroups =
    uniqueConfigsOnly && groupByFile !== undefined ? new Set() : undefined;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const source = inlineByFile.get(file);
    if (source === undefined && seenGroups !== undefined) {
      const code = groupByFile[i];
      if (code >= 0) {
        if (seenGroups.has(code)) continue;
        seenGroups.add(code);
      }
    }
    const base = loaded.configs.getConfig(file);
    if (base === undefined) continue;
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
    // 0: no budget, as for any count but `auto`.
    const memoryLimitSetting =
      concurrency === "auto"
        ? parseAutoMemoryLimit(process.env.LINTRS_AUTO_MEMORY_LIMIT)
        : 0;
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
        cursorBuffer = new SharedArrayBuffer(12);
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
    const {
      files,
      ignored,
      candidateScopedConfig,
      scopedConfig: preScopedConfig,
    } = await discoverFilesForLint(paths, loadedConfig, scopeConfig, {
      cwd: basePath,
      textOverrides,
      warnIgnored,
      errorOnUnmatchedPattern,
      profile,
    });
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
    const scriptFiles = [];
    const graphqlInputFiles = [];
    for (const file of files) {
      if (file.endsWith(".graphql")) graphqlInputFiles.push(file);
      else scriptFiles.push(file);
    }
    const desiredGqlWorkers = desiredGraphqlWorkerCount(
      graphqlInputFiles.length,
    );
    const effectiveFilesForWorkers =
      desiredGqlWorkers === 0
        ? files.length
        : concurrency === "auto"
          ? scriptFiles.length + desiredGqlWorkers * AUTO_FILES_PER_WORKER
          : scriptFiles.length + desiredGqlWorkers;
    const rawWorkers = workerCount(
      effectiveFilesForWorkers,
      concurrency,
      cpus,
      maxConcurrency,
    );
    const workers =
      graphqlInputFiles.length > 0 && scriptFiles.length === 0
        ? Math.min(desiredGqlWorkers, rawWorkers)
        : rawWorkers;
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
          loadedConfig:
            candidateScopedConfig ??
            (await (profile?.phaseAsync("Configuration scoping", () =>
              scopeConfig(loadedConfig, files),
            ) ?? scopeConfig(loadedConfig, files))),
        }),
      );
    }

    if (workerEnv === undefined) {
      workerEnv = await prepareWorkerEnv(ownerRef);
    }
    if (cursorBuffer === undefined) {
      cursorBuffer = new SharedArrayBuffer(12);
      cursor = new Int32Array(cursorBuffer);
      Atomics.store(cursor, 1, 0);
    }
    const abortAll = () => Atomics.store(cursor, 1, 1);
    const finalizedSource =
      keepSourceOption ??
      (directOutput === undefined || directOutput.format === "json");
    const dropClean = Boolean(
      directOutput?.quiet && !directOutput?.filesReport,
    );
    if (!isFixing && loadedConfig.knownRules !== undefined) {
      finalizer = createStreamingFinalizer(
        loadedConfig.knownRules,
        finalizedSource,
        dropClean,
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
    const fallbackProjects = hasFallbackProjectConfigs(configs);
    // Emitting the tsrs SDK forks node, which Linux refuses (ENOMEM) once a
    // thread's parser holds its raw-transfer buffers. Emit it here, before
    // any thread is given files, so later loads (warmRuntime, type
    // services) find it emitted.
    if (typed || fallbackProjects) {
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

    const governor =
      memoryLimitSetting === 0
        ? undefined
        : createGovernorState(
            workers,
            memoryLimitSetting ?? autoMemoryBudget(),
          );
    const initialStarted = startingThreads(workers, governor);
    const scriptTotal = scriptFiles.length;
    const graphqlWorkers =
      graphqlInputFiles.length === 0 ? 0 : Math.min(workers, desiredGqlWorkers);
    // Past the seeds of the threads that start at once.
    Atomics.store(cursor, 0, Math.min(scriptTotal, initialStarted));
    Atomics.store(cursor, 2, scriptTotal);
    for (const item of running) item.setOnAbort(abortAll);

    const allInputFiles =
      graphqlInputFiles.length > 0
        ? [...scriptFiles, ...graphqlInputFiles]
        : scriptFiles;
    const inlineSources = noInlineConfig
      ? []
      : (profile?.phase("Inline configuration", () =>
          scanInlineComments(allInputFiles, textOverrides),
        ) ?? scanInlineComments(allInputFiles, textOverrides));
    const mainSelectRule = ruleFilterFor({
      quiet,
      ruleFilter: loadedConfig.ruleFilter,
    });
    const mainInlineRuleIds =
      inlineSources.length > 0
        ? new Set(collectInlineRuleIds(inlineSources))
        : undefined;
    setLazySelectRule(loadedConfig.configs, mainSelectRule, mainInlineRuleIds);

    const scopedConfig =
      preScopedConfig ??
      (await (profile?.phaseAsync("Configuration scoping", () =>
        scopeConfig(loadedConfig, allInputFiles),
      ) ?? scopeConfig(loadedConfig, allInputFiles)));
    setLazySelectRule(scopedConfig.configs, mainSelectRule, mainInlineRuleIds);
    prematchFiles(scopedConfig.configs, allInputFiles);

    // Resolve whether native rules or typed projects participate so script
    // files can be grouped by tsconfig project before dispatching work,
    // allowing shared `tsrs` snapshots to be released as soon as each
    // project's contiguous file span completes.
    const hasNativeRules = hasAnyNativeRules(
      scopedConfig,
      inlineSources,
      mainSelectRule,
    );
    let sharedProjects;
    let fileProjects;
    if (typed || (hasNativeRules && fallbackProjects)) {
      const { countProjectFilesWithMap } = await import("./type-services.mjs");
      const resolved = countProjectFilesWithMap(
        allInputFiles,
        scopedConfig.configs,
        loadedConfig.root,
        { nativeRules: hasNativeRules },
      );
      const { counts } = resolved;
      fileProjects =
        resolved.fileProjects.size > 0 ? resolved.fileProjects : undefined;
      const keys = [...counts.keys()];
      const buffer = new SharedArrayBuffer(4 * Math.max(1, keys.length));
      const remaining = new Int32Array(buffer);
      for (let index = 0; index < keys.length; index++)
        remaining[index] = counts.get(keys[index]);
      sharedProjects = { keys, buffer };
    }

    const { files: orderedScriptFiles, sizes: scriptSizes } =
      orderBySizeDescending(scriptFiles, fileProjects);
    if (governor !== undefined)
      seedSmallestFirst(
        orderedScriptFiles,
        scriptSizes,
        Math.min(scriptTotal, initialStarted),
      );
    let orderedFiles = orderedScriptFiles;
    let sizes = scriptSizes;
    if (graphqlInputFiles.length > 0) {
      orderedFiles = [...orderedScriptFiles, ...graphqlInputFiles];
      sizes = new Int32Array(orderedFiles.length);
      sizes.set(scriptSizes, 0);
    }

    const rawPrematchedGroups = exportMatchedGroups(
      scopedConfig.configs,
      orderedFiles,
    );
    const {
      keptIndices: workerKeptIndices,
      prematchedGroups: workerPrematchedGroups,
    } = compactWorkerGroups(scopedConfig.scopedIndices, rawPrematchedGroups);

    for (const item of running)
      item.worker.postMessage({
        mode: "steal",
        files: orderedFiles,
        sizes,
        scriptTotal,
        graphqlWorkers,
        inlineSources,
        workers,
        governor,
        finalizerToken,
        keepSource,
        keptIndices: workerKeptIndices,
        prematchedGroups: workerPrematchedGroups,
        configCount: loadedConfig.configs.length,
      });

    // When native Rust rules are present, resolve/build enabled native
    // libraries on the main thread BEFORE any thread starts linting so cargo
    // never forks after a thread allocates raw-transfer buffers.
    let resolvedNativeLibraries;
    if (hasNativeRules || requireNative) {
      const entries = [
        ...effectiveConfigs(scopedConfig, orderedFiles, inlineSources, quiet, {
          uniqueConfigsOnly: !requireNative,
          groupByFile: rawPrematchedGroups?.groupByFile,
        }),
      ];
      if (requireNative) checkRequireNative(entries, scopedConfig.rules);
      if (hasNativeRules)
        resolvedNativeLibraries = await resolveEnabledNativeLibraries(
          entries,
          scopedConfig.rules,
        );
    }

    for (const item of running)
      item.worker.postMessage({
        sharedProjects,
        resolvedNativeLibraries,
      });

    let mainLintConfig = scopedConfig;
    if (
      workerKeptIndices !== undefined &&
      workerPrematchedGroups !== undefined &&
      workerKeptIndices.length < scopedConfig.configs.length
    ) {
      mainLintConfig = await scopeConfigByIndices(
        loadedConfig,
        workerKeptIndices,
      );
      setLazySelectRule(
        mainLintConfig.configs,
        mainSelectRule,
        mainInlineRuleIds,
      );
      applyMatchedGroups(
        mainLintConfig.configs,
        orderedFiles,
        workerPrematchedGroups,
      );
    }

    const mainGovernor =
      governor === undefined ? undefined : createMemoryGovernor(governor, 0);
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
            mainGovernor,
            scriptTotal,
            graphqlWorkers,
          ),
          quiet,
          fixQuiet,
          requireNative,
          noInlineConfig,
          fix,
          fixDryRun,
          fixType,
          loadedConfig: mainLintConfig,
          inlineSources,
          finalizer,
          keepSource,
          isAborted: () => Atomics.load(cursor, 1) !== 0,
          afterFile: mainGovernor && (() => mainGovernor.check(true)),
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
  let governor;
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
      if (work.governor !== undefined)
        governor = createMemoryGovernor(work.governor, workerData.workerIndex);
      const workerSelectRule = ruleFilterFor({
        quiet: workerData.quiet,
        ruleFilter: loaded.ruleFilter,
      });
      const workerInlineRuleIds =
        inlineSources.length > 0
          ? new Set(collectInlineRuleIds(inlineSources))
          : undefined;
      setLazySelectRule(loaded.configs, workerSelectRule, workerInlineRuleIds);
      // The indices are into the main thread's config array; a config that
      // evaluates to another length in this thread matches its own files.
      const sharesMatches =
        work.prematchedGroups !== undefined &&
        work.keptIndices !== undefined &&
        work.configCount === loaded.configs.length;
      const scopedConfig = sharesMatches
        ? await scopeConfigByIndices(loaded, work.keptIndices)
        : await (profile?.phaseAsync("Configuration scoping", () =>
            scopeConfig(loaded, files),
          ) ?? scopeConfig(loaded, files));
      setLazySelectRule(
        scopedConfig.configs,
        workerSelectRule,
        workerInlineRuleIds,
      );
      if (sharesMatches) {
        applyMatchedGroups(scopedConfig.configs, files, work.prematchedGroups);
      }
      // Warm this worker's guaranteed seed file config (loading active rule
      // modules and compiling rule schemas) while the main thread prepares
      // shared type-service projects and native rule libraries.
      const scriptTotal = work.scriptTotal ?? files.length;
      const graphqlWorkers = work.graphqlWorkers ?? 0;
      if (
        workerData.workerIndex < startingThreads(workers, work.governor) &&
        workerData.workerIndex < scriptTotal
      ) {
        const warmSeedConfig = () => {
          try {
            scopedConfig.configs.getConfig(files[workerData.workerIndex]);
          } catch {
            // Defer any config error to claim time so normal failure reporting runs.
          }
        };
        if (profile !== undefined)
          profile.phase("File configuration", warmSeedConfig);
        else warmSeedConfig();
      }
      const { sharedProjects, resolvedNativeLibraries } = await startPromise;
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
          governor,
          scriptTotal,
          graphqlWorkers,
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
        afterFile: governor && (() => governor.check(true)),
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
    governor?.exited();
  }
}
