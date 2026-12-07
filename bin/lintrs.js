#!/usr/bin/env node
// lintrs launcher: resolves the platform package holding the native binary and
// binding. Normal lint, --print-config, and --warm-cache invocations run the
// JavaScript host directly in-process to avoid spawning the Rust CLI and a
// second Node.js process; Rust-handled flags (--help, --version, helper modes)
// and unrecognized arguments delegate to the Rust binary for exact CLI parity.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  constants,
  createRequire,
  enableCompileCache,
  getCompileCacheDir,
} from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLATFORMS = {
  "darwin-arm64": "@lintrs/darwin-arm64",
  "linux-x64-gnu": "@lintrs/linux-x64-gnu",
};

const RUST_ONLY_ANYWHERE = new Set([
  "--inline-comments",
  "--parse-graphql",
  "--api",
]);

const VALUE_OPTIONS = new Set([
  "--config",
  "--format",
  "--files-report",
  "--concurrency",
  "--print-config",
  "--cache-dir",
]);

const BOOL_OPTIONS = new Set([
  "--quiet",
  "--require-native",
  "--no-config-lookup",
  "--warm-cache",
]);

/**
 * Parses CLI flags supported by the JS host. Returns `null` when an argument
 * belongs to the Rust binary (e.g. `--help`, `--version`, `--finalize-host`,
 * helper modes) or fails validation so the Rust binary's clap parser handles it.
 */
function parseHostArgs(argv) {
  for (const arg of argv) {
    if (RUST_ONLY_ANYWHERE.has(arg)) return null;
  }
  const seen = new Set();
  const options = {
    config: undefined,
    format: undefined,
    quiet: false,
    requireNative: false,
    filesReport: undefined,
    concurrency: undefined,
    printConfig: undefined,
    warmCache: false,
    cacheDir: undefined,
    paths: [],
  };

  let positionalOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (positionalOnly) {
      options.paths.push(arg);
      continue;
    }
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg : arg.slice(0, eq);
      if (BOOL_OPTIONS.has(name)) {
        if (eq !== -1 || seen.has(name)) return null;
        seen.add(name);
        if (name === "--quiet") options.quiet = true;
        else if (name === "--require-native") options.requireNative = true;
        else if (name === "--warm-cache") options.warmCache = true;
        continue;
      }
      if (VALUE_OPTIONS.has(name)) {
        if (seen.has(name)) return null;
        seen.add(name);
        let value;
        if (eq !== -1) {
          value = arg.slice(eq + 1);
        } else {
          if (i + 1 >= argv.length) return null;
          value = argv[++i];
          if (
            name !== "--concurrency" &&
            value.startsWith("-") &&
            value !== "-"
          ) {
            return null;
          }
        }
        if (name === "--config") options.config = value;
        else if (name === "--format") options.format = value;
        else if (name === "--files-report") options.filesReport = value;
        else if (name === "--concurrency") options.concurrency = value;
        else if (name === "--print-config") options.printConfig = value;
        else if (name === "--cache-dir") options.cacheDir = value;
        continue;
      }
      return null;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const flag = arg.slice(0, 2);
      if (flag === "-c" || flag === "-f") {
        const canonical = flag === "-c" ? "--config" : "--format";
        if (seen.has(canonical)) return null;
        seen.add(canonical);
        let value;
        if (arg.length > 2) {
          value = arg.slice(2);
        } else {
          if (i + 1 >= argv.length) return null;
          value = argv[++i];
          if (value.startsWith("-") && value !== "-") return null;
        }
        if (flag === "-c") options.config = value;
        else options.format = value;
        continue;
      }
      return null;
    }
    options.paths.push(arg);
  }

  const format = options.format ?? "unix";
  if (format !== "unix" && format !== "json") return null;
  const concurrency = options.concurrency ?? "off";
  if (
    concurrency !== "off" &&
    concurrency !== "auto" &&
    !(
      /^[1-9]\d*$/u.test(concurrency) &&
      Number.isSafeInteger(Number(concurrency))
    )
  ) {
    return null;
  }
  return {
    config: options.config ?? "eslint.config.mjs",
    format,
    quiet: options.quiet,
    requireNative: options.requireNative,
    filesReport: options.filesReport,
    concurrency,
    printConfig: options.printConfig,
    warmCache: options.warmCache,
    cacheDir: options.cacheDir,
    paths:
      options.paths.length > 0 ||
      options.printConfig !== undefined ||
      options.warmCache
        ? options.paths
        : ["."],
  };
}

function delegateToRust(packageDir, packageName, hostDir, argv) {
  const env = { ...process.env };
  env.LINTRS_HOST_DIR ??= hostDir;
  env.LINTRS_IN_PROCESS_BINDING ??= join(packageDir, "lib", "liblintrs.node");
  env.LINTRS_TYPED_NATIVE ??= "1";

  const result = spawnSync(join(packageDir, "bin", "lintrs"), argv, {
    stdio: "inherit",
    env,
  });
  if (result.error !== undefined) {
    console.error(
      `lintrs: failed to start ${packageName}/bin/lintrs: ${result.error.message}`,
    );
    process.exit(1);
  }
  if (result.signal !== null) process.kill(process.pid, result.signal);
  process.exit(result.status ?? 1);
}

const key = `${process.platform}-${process.arch}${process.platform === "linux" ? "-gnu" : ""}`;
const packageName = PLATFORMS[key];
if (packageName === undefined) {
  console.error(
    `lintrs: unsupported platform ${key}. ` +
      `Supported platforms: ${Object.keys(PLATFORMS).join(", ")}.`,
  );
  process.exit(1);
}

const require = createRequire(import.meta.url);
let packageDir;
try {
  packageDir = dirname(require.resolve(`${packageName}/package.json`));
} catch {
  console.error(
    `lintrs: the platform package ${packageName} is not installed. ` +
      `Install lintrs with optional dependencies enabled ` +
      `(npm i -D @lintrs/cli). Supported platforms: ${Object.keys(PLATFORMS).join(", ")}.`,
  );
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const hostDir = process.env.LINTRS_HOST_DIR ?? join(root, "host");
const cliScript = join(hostDir, "cli.mjs");
const argv = process.argv.slice(2);
const parsed = parseHostArgs(argv);

if (parsed === null || !existsSync(cliScript)) {
  delegateToRust(packageDir, packageName, hostDir, argv);
}

if (parsed.printConfig !== undefined && parsed.paths.length > 0) {
  process.stderr.write(
    "The --print-config option must be used with exactly one file name.\n",
  );
  process.exitCode = 2;
} else {
  // If Node already initialized a compile cache from NODE_COMPILE_CACHE at
  // startup for a different directory than --cache-dir, re-exec a single Node
  // process with NODE_COMPILE_CACHE pointing at --cache-dir so the explicit
  // flag always takes precedence.
  const existingCache = getCompileCacheDir();
  if (
    parsed.cacheDir !== undefined &&
    process.env.NODE_V8_COVERAGE === undefined &&
    process.env.NODE_DISABLE_COMPILE_CACHE === undefined &&
    existingCache !== undefined
  ) {
    const resolvedCacheDir = resolve(parsed.cacheDir);
    const sameCache =
      existingCache === resolvedCacheDir ||
      existingCache.startsWith(`${resolvedCacheDir}${sep}`);
    if (!sameCache) {
      delegateToRust(packageDir, packageName, hostDir, argv);
    }
  }

  process.env.LINTRS_HOST_DIR ??= hostDir;
  process.env.LINTRS_BINARY ??= join(packageDir, "bin", "lintrs");
  process.env.LINTRS_IN_PROCESS_BINDING ??= join(
    packageDir,
    "lib",
    "liblintrs.node",
  );
  process.env.LINTRS_TYPED_NATIVE ??= "1";

  if (process.env.NODE_V8_COVERAGE === undefined) {
    const target =
      parsed.cacheDir !== undefined
        ? resolve(parsed.cacheDir)
        : (process.env.NODE_COMPILE_CACHE ??
          join(
            process.env.LINTRS_CACHE_DIR ?? join(homedir(), ".cache", "lintrs"),
            "node-compile",
          ));
    const cache = enableCompileCache(target);
    if (
      cache.status === constants.compileCacheStatus.ENABLED &&
      cache.directory !== undefined &&
      (parsed.cacheDir !== undefined ||
        process.env.NODE_COMPILE_CACHE === undefined)
    ) {
      process.env.NODE_COMPILE_CACHE = cache.directory;
    }
  }

  const { runCli, handleCliError } = await import(
    pathToFileURL(cliScript).href
  );
  await runCli(parsed).catch(handleCliError);
}
