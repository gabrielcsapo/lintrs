// The persistent worker's lint thread (see persistent-worker.mjs): loads
// configs and lints one request at a time. It reports every input of its
// config loads with that input's signature, so the parent can retire the
// thread, and its ES module cache, once one of them changes: every module
// the thread loads, every relative or absolute specifier it resolves (a
// symlink may be retargeted), and every path a config load reads or probes
// through `fs`, including paths that did not exist.
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parentPort } from "node:worker_threads";

import { formatErrorDetails, inputSignature } from "./persistent-worker.mjs";

// Installed packages count through their package.json and the package
// manager's install state rather than file by file.
const INSTALL_STATE = [
  ".package-lock.json",
  ".modules.yaml",
  ".yarn-state.yml",
];
const NODE_MODULES = /[\\/]node_modules[\\/]/u;
const PATH_SPECIFIER = /^(?:\.\.?(?:\/|$)|\/|file:)/u;
// Configs whose factories build new rule objects per call register new
// runtime slots every request; past this many, start over in a new thread.
const RULE_SLOT_LIMIT = 20_000;

// Taken before `fs` is watched, so signatures are not recorded as reads.
const { statSync, lstatSync } = fs;
const tracked = new Set();
const inputs = [];

function track(kind, path) {
  const key = `${kind}\0${path}`;
  if (tracked.has(key)) return;
  tracked.add(key);
  inputs.push([kind, path, inputSignature(kind, path, statSync, lstatSync)]);
}

function recordLoad(path) {
  const parts = path.split(NODE_MODULES);
  if (parts.length === 1) {
    track("stat", path);
    return;
  }
  for (const name of INSTALL_STATE)
    track("stat", join(parts[0], "node_modules", name));
  const inPackage = parts.at(-1).split(/[\\/]/u);
  const name = inPackage.slice(0, inPackage[0].startsWith("@") ? 2 : 1);
  const packages = path.slice(0, path.length - parts.at(-1).length);
  track("stat", join(packages, ...name, "package.json"));
}

registerHooks({
  // The path as written: a symlink the loader resolves through may be
  // retargeted, and a missing module may appear.
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.startsWith("file:") &&
      PATH_SPECIFIER.test(specifier)
    ) {
      try {
        track("lstat", fileURLToPath(new URL(specifier, context.parentURL)));
      } catch {
        // Not a file path after all.
      }
    }
    return nextResolve(specifier, context);
  },
  // Before the file is read, so a later edit always shows as a change.
  load(url, context, nextLoad) {
    if (url.startsWith("file:")) recordLoad(fileURLToPath(url));
    return nextLoad(url, context);
  },
});

// Config loads run in this context; `fs` calls made in it are inputs.
const configLoad = new AsyncLocalStorage();

function noteRead(target, kind) {
  if (configLoad.getStore() === undefined) return;
  let path;
  if (typeof target === "string") path = target;
  else if (Buffer.isBuffer(target)) path = target.toString();
  else if (target instanceof URL && target.protocol === "file:")
    path = fileURLToPath(target);
  else return;
  track(kind, resolve(path));
}

const readOnly = flags =>
  flags === undefined ||
  typeof flags === "function" ||
  flags === null ||
  flags === "r" ||
  flags === "rs" ||
  flags === fs.constants.O_RDONLY;

function watch(object, name, kind, isRead = () => true) {
  const original = object?.[name];
  if (typeof original !== "function") return;
  const watched = function (target, ...rest) {
    if (isRead(rest[0])) noteRead(target, kind);
    return original.call(this, target, ...rest);
  };
  // Keep attached helpers such as `realpathSync.native`.
  for (const key of Reflect.ownKeys(original)) {
    if (key === "length" || key === "name" || key === "prototype") continue;
    Object.defineProperty(
      watched,
      key,
      Object.getOwnPropertyDescriptor(original, key),
    );
  }
  object[name] = watched;
}

for (const object of [fs, fs.promises]) {
  for (const name of [
    "readFile",
    "readFileSync",
    "exists",
    "existsSync",
    "stat",
    "statSync",
    "access",
    "accessSync",
    "readdir",
    "readdirSync",
    "opendir",
    "opendirSync",
    "realpath",
    "realpathSync",
  ])
    watch(object, name, "stat");
  for (const name of ["lstat", "lstatSync", "readlink", "readlinkSync"])
    watch(object, name, "lstat");
  for (const name of ["open", "openSync"])
    watch(object, name, "stat", readOnly);
}
watch(fs.realpath, "native", "stat");
watch(fs.realpathSync, "native", "stat");
syncBuiltinESMExports();

const { loadConfig, scopeConfigLoads } = await import("./config.mjs");
const { outputFixes } = await import("./fix.mjs");
const { lint } = await import("./parallel.mjs");
const { isIgnoreResult, registeredRuleSlots } = await import("./engine.mjs");
const { evaluateMaxWarnings, getErrorResults } = await import("./results.mjs");
const {
  assertOutputFilePath,
  isBuiltinFormat,
  loadFormatter,
  writeFormattedOutput,
} = await import("./format.mjs");
const { formatTiming, merge, profiler, resetProfiler, summarize, timingLimit } =
  await import("./profile.mjs");

let current;
scopeConfigLoads(async load => {
  try {
    return await configLoad.run(true, load);
  } catch (error) {
    // A config that failed to import or link stays failed in this thread.
    if (current !== undefined) current.broken = true;
    throw error;
  }
});

function reportTiming(snapshot) {
  const limit = timingLimit();
  if (limit !== undefined) process.stderr.write(formatTiming(snapshot, limit));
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
      JSON.stringify({ ...existing, timing: summarize(snapshot) }, null, 2),
    );
  }
}

async function lintRequest(request) {
  if (request.printConfig !== undefined) {
    if (request.paths.length > 0) {
      process.stderr.write(
        "The --print-config option must be used with exactly one file name.\n",
      );
      return 2;
    }
    const { configs } = await loadConfig(request.config, undefined, {
      overrideConfig: [{ rules: {} }],
      basePath: request.cwd,
    });
    process.stdout.write(
      `${JSON.stringify(configs.getConfig(resolve(request.cwd, request.printConfig)), null, "  ")}\n`,
    );
    return 0;
  }
  assertOutputFilePath(request.outputFile, request.cwd);
  const builtinFormat = isBuiltinFormat(request.format);
  let formatter;
  // Loaded under the tracking hooks, so an edited formatter retires the
  // thread; a failed load (a typo, a missing file) leaves it usable.
  if (!builtinFormat)
    formatter = await configLoad.run(true, () =>
      loadFormatter(request.format, { cwd: request.cwd }),
    );
  const profile = profiler();
  const profiles = [];
  const started = performance.now();
  // As ESLint's CLI: --quiet skips warning-level rules only without a
  // --max-warnings (its default, -1).
  const ruleQuiet =
    Boolean(request.quiet) && (request.maxWarnings ?? -1) === -1;
  let loadedConfig;
  const results = await lint({
    configPath: request.config,
    basePath: request.cwd,
    paths: request.paths.length === 0 ? ["."] : request.paths,
    quiet: ruleQuiet,
    fixQuiet: request.quiet,
    requireNative: request.requireNative,
    warnIgnored: !request.noWarnIgnored,
    errorOnUnmatchedPattern: !request.noErrorOnUnmatchedPattern,
    noInlineConfig: request.noInlineConfig,
    fix: request.fix,
    fixDryRun: request.fixDryRun,
    fixType: request.fixType,
    concurrency: request.concurrency,
    maxConcurrency: request.maxConcurrency,
    profiles,
    directOutput: undefined,
    keepSource: request.format !== "unix",
    allowMultipleRegistrations: true,
    onConfig: builtinFormat
      ? undefined
      : loaded => {
          loadedConfig = loaded;
        },
  });
  profile?.addWall(performance.now() - started);
  if (request.fix) outputFixes(results);
  if (request.filesReport !== undefined) {
    writeFileSync(
      resolve(request.cwd, request.filesReport),
      // Linted files only: an ignore result's file was not linted.
      `${JSON.stringify(results.filter(item => !isIgnoreResult(item)).map(item => item.filePath))}\n`,
    );
  }
  const { hasErrors, tooManyWarnings, resultsMeta } = evaluateMaxWarnings(
    results,
    request.maxWarnings,
  );
  const resultsToPrint = request.quiet ? getErrorResults(results) : results;
  await writeFormattedOutput({
    results: resultsToPrint,
    format: request.format,
    formatter,
    outputFile: request.outputFile,
    cwd: request.cwd,
    loadedConfig,
    resultsMeta,
  });
  if (!hasErrors && tooManyWarnings) {
    process.stderr.write(
      `ESLint found too many warnings (maximum: ${request.maxWarnings}).\n`,
    );
  }
  if (profile !== undefined)
    reportTiming(merge([profile.snapshot(), ...profiles]));
  return hasErrors || tooManyWarnings ? 1 : 0;
}

/**
 * A `kind: "results"` request: lints `paths` (absolute, or relative to
 * `cwd`) as a lint request does, but answers with the results instead of a
 * report, for editor integrations such as a language server. Files in
 * `textOverrides` (`{ [absolute path]: text }`, e.g. unsaved buffers) are
 * linted from that text instead of disk, everywhere: parsing, inline
 * configuration, and type information, which other files see too. With
 * `fixDryRun` (or `fix`) and optionally `fixType`, the autofix passes run
 * on that text and each fixed result carries the fixed text as `output`;
 * nothing is written to disk. A path that is not linted (ignored,
 * unconfigured or missing) lints to `[]`, without ESLint's ignore warning,
 * as for `--no-warn-ignored --no-error-on-unmatched-pattern`. The response
 * carries `results`, `rulesMeta` (the `meta` of each rule the results name,
 * as ESLint's formatter context has it, limited to `type`, `fixable`,
 * `hasSuggestions` and `docs.url`/`docs.description`) and exit code 0, or
 * exit code 2 and the error on stderr.
 */
async function resultsRequest(request) {
  const cwd = request.cwd ?? process.cwd();
  const fixing = Boolean(request.fix || request.fixDryRun);
  const textOverrides =
    request.textOverrides === undefined
      ? undefined
      : new Map(
          (request.textOverrides instanceof Map
            ? [...request.textOverrides]
            : Object.entries(request.textOverrides)
          ).map(([path, text]) => [resolve(cwd, path), text]),
        );
  let loadedConfig;
  let results = await lint({
    configPath: request.config,
    basePath: cwd,
    paths: request.paths.map(path => resolve(cwd, path)),
    quiet: request.quiet ?? false,
    requireNative: request.requireNative ?? false,
    fixDryRun: fixing,
    fixType: request.fixType,
    concurrency: request.concurrency ?? "off",
    maxConcurrency: request.maxConcurrency,
    directOutput: undefined,
    keepSource: false,
    allowMultipleRegistrations: true,
    textOverrides,
    // As vscode-eslint lints (`warnIgnored: false`): a path that is not
    // linted gets no result, and none fails the request.
    warnIgnored: false,
    errorOnUnmatchedPattern: false,
    onConfig: loaded => {
      loadedConfig = loaded;
    },
  });
  // Quiet runs only error-level rules (and fixes only their problems); a
  // fixed result stays even when no error remains, for its `output`.
  if (request.quiet && !fixing)
    results = results.filter(item => item.errorCount > 0);
  return { results, rulesMeta: resultsRulesMeta(results, loadedConfig) };
}

const string = value => (typeof value === "string" ? value : undefined);

/** The cloneable part of each named rule's `meta` that editors use. */
function resultsRulesMeta(results, loadedConfig) {
  const rulesMeta = {};
  if (loadedConfig === undefined) return rulesMeta;
  for (const result of results)
    for (const { ruleId } of result.messages) {
      if (!ruleId || Object.hasOwn(rulesMeta, ruleId)) continue;
      let meta;
      try {
        meta = loadedConfig.lookupRule(ruleId)?.meta;
      } catch {
        // A plugin whose `rules` getter throws has no metadata to offer.
      }
      if (meta === null || typeof meta !== "object") continue;
      const docs = meta.docs ?? {};
      rulesMeta[ruleId] = {
        type: string(meta.type),
        fixable: string(meta.fixable),
        hasSuggestions: meta.hasSuggestions === true,
        docs: { url: string(docs.url), description: string(docs.description) },
      };
    }
  return rulesMeta;
}

function captureInto(chunks) {
  return function write(chunk, encoding, callback) {
    if (typeof encoding === "function") {
      callback = encoding;
      encoding = undefined;
    }
    chunks.push(
      typeof chunk === "string"
        ? chunk
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk).toString(
              typeof encoding === "string" ? encoding : "utf8",
            )
          : String(chunk),
    );
    if (typeof callback === "function") callback();
    return true;
  };
}

// A plugin's stray rejection fails the request it happened in. Outside a
// request it ends the thread, as it would end a CLI run.
process.on("unhandledRejection", reason => {
  if (current === undefined) throw reason;
  current.failure ??= reason;
});

parentPort.on("message", async request => {
  const stdout = [];
  const stderr = [];
  const { write: stdoutWrite } = process.stdout;
  const { write: stderrWrite } = process.stderr;
  const state = { failure: undefined, broken: false };
  current = state;
  process.stdout.write = captureInto(stdout);
  process.stderr.write = captureInto(stderr);
  let exitCode;
  let results;
  let rulesMeta;
  try {
    resetProfiler();
    if (request.kind === "results") {
      ({ results, rulesMeta } = await resultsRequest(request));
      exitCode = 0;
    } else exitCode = await lintRequest(request);
  } catch (error) {
    // Ordinary request errors (no files selected, a missing path) keep the
    // thread; a config load failure has marked it broken.
    process.stderr.write(`lintrs: ${formatErrorDetails(error)}\n`);
    exitCode = 2;
    results = undefined;
  } finally {
    // One more turn, so rejections the request left unhandled count for it.
    await new Promise(resolveTurn => setImmediate(resolveTurn));
    if (state.failure !== undefined) {
      process.stderr.write(`lintrs: ${formatErrorDetails(state.failure)}\n`);
      exitCode = 2;
      results = undefined;
      state.broken = true;
    }
    resetProfiler();
    current = undefined;
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
  parentPort.postMessage({
    exitCode,
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    ...(request.kind === "results"
      ? { results, rulesMeta: results === undefined ? undefined : rulesMeta }
      : {}),
    retire: state.broken || registeredRuleSlots() > RULE_SLOT_LIMIT,
    inputs: inputs.splice(0),
  });
});
