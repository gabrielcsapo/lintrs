#!/usr/bin/env node
// lintrs launcher: resolves the platform package holding the native binary and
// binding. Arguments are parsed by the binding's `parseCli`, the Rust CLI's own
// clap definition; lint, --print-config and --warm-cache then run the
// JavaScript host in this process, which saves starting the Rust CLI and a
// second Node.js process. Everything else (help, version, usage errors,
// helper modes) goes to the Rust binary.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire, getCompileCacheDir } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLATFORMS = {
  "darwin-arm64": "@lintrs/darwin-arm64",
  "linux-x64-gnu": "@lintrs/linux-x64-gnu",
};

const IN_PROCESS_MODES = new Set(["lint", "printConfig", "warmCache"]);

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
const bindingPath =
  process.env.LINTRS_IN_PROCESS_BINDING ??
  join(packageDir, "lib", "liblintrs.node");
const argv = process.argv.slice(2);

let parsed;
try {
  parsed = JSON.parse(require(bindingPath).parseCli(JSON.stringify(argv)));
} catch {
  // No usable binding (or one without parseCli): the binary parses.
}

if (
  parsed === undefined ||
  !IN_PROCESS_MODES.has(parsed.mode) ||
  !existsSync(cliScript)
) {
  delegateToRust(packageDir, packageName, hostDir, argv);
}

// Node enables NODE_COMPILE_CACHE at startup and cannot switch directories
// afterwards, so a different --cache-dir goes through the binary, whose host
// starts with NODE_COMPILE_CACHE set to it.
const { cacheDir } = parsed.options;
const startupCache = getCompileCacheDir();
if (
  cacheDir !== undefined &&
  startupCache !== undefined &&
  dirname(startupCache) !== resolve(cacheDir)
) {
  delegateToRust(packageDir, packageName, hostDir, argv);
}

process.env.LINTRS_HOST_DIR ??= hostDir;
process.env.LINTRS_BINARY ??= join(packageDir, "bin", "lintrs");
process.env.LINTRS_IN_PROCESS_BINDING ??= bindingPath;
process.env.LINTRS_TYPED_NATIVE ??= "1";

// runCli enables the compile cache before loading the rest of the host.
const { runCli, handleCliError } = await import(pathToFileURL(cliScript).href);
await runCli(parsed.options).catch(handleCliError);
