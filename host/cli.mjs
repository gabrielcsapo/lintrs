import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { enableCompileCache } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  formatTiming,
  merge,
  profiler,
  summarize,
  timingLimit,
} from "./profile.mjs";
import { formatUnix } from "./results.mjs";

function parsePositiveInteger(value) {
  if (!/^\d+$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseConcurrencyArg(value) {
  if (value === "off" || value === "auto") return value;
  if (value.startsWith("auto:")) {
    const max = parsePositiveInteger(value.slice("auto:".length));
    if (max !== undefined) return `auto:${max}`;
  } else {
    const count = parsePositiveInteger(value);
    if (count !== undefined) return count;
  }
  throw new Error(
    `--concurrency expects a positive integer, "auto", "auto:<max>", or "off"; found ${JSON.stringify(value)}`,
  );
}

function resolveMaxConcurrencyArg(flagValue, envValue) {
  if (flagValue !== undefined) {
    const parsed = parsePositiveInteger(flagValue);
    if (parsed === undefined) {
      throw new Error(
        `--max-concurrency expects a positive integer; found ${JSON.stringify(flagValue)}`,
      );
    }
    return parsed;
  }
  if (envValue !== undefined && envValue !== "") {
    const parsed = parsePositiveInteger(envValue);
    if (parsed === undefined) {
      throw new Error(
        `LINTRS_MAX_CONCURRENCY expects a positive integer; found ${JSON.stringify(envValue)}`,
      );
    }
    return parsed;
  }
  return undefined;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string" },
      quiet: { type: "boolean", default: false },
      "require-native": { type: "boolean", default: false },
      "files-report": { type: "string" },
      format: { type: "string", default: "unix" },
      concurrency: { type: "string", default: "off" },
      "max-concurrency": { type: "string" },
      "print-config": { type: "string" },
    },
  });
  const concurrency = parseConcurrencyArg(values.concurrency);
  const maxConcurrency = resolveMaxConcurrencyArg(
    values["max-concurrency"],
    process.env.LINTRS_MAX_CONCURRENCY,
  );
  if (values.config === undefined || process.env.LINTRS_BINARY === undefined) {
    throw new Error(
      "Start the compatibility host through the lintrs Rust binary",
    );
  }
  if (process.env.NODE_V8_COVERAGE === undefined) {
    const cache = enableCompileCache(
      process.env.NODE_COMPILE_CACHE ??
        join(
          process.env.LINTRS_CACHE_DIR ?? join(homedir(), ".cache", "lintrs"),
          "node-compile",
        ),
    );
    if (
      cache.directory !== undefined &&
      process.env.NODE_COMPILE_CACHE === undefined
    )
      process.env.NODE_COMPILE_CACHE = cache.directory;
  }
  if (values["print-config"] !== undefined) {
    // ESLint's --print-config: the file's calculated config, serialized by
    // ESLint's own Config#toJSON; `undefined` for an ignored or unmatched file.
    const { loadConfig } = await import("./config.mjs");
    // ESLint's CLI always adds an override config with `rules: {}`
    // (shared/translate-cli-options.js), so every printed config has `rules`.
    const { configs } = await loadConfig(values.config, undefined, {
      overrideConfig: [{ rules: {} }],
      basePath: process.cwd(),
    });
    console.log(
      JSON.stringify(
        configs.getConfig(resolve(values["print-config"])),
        null,
        "  ",
      ),
    );
    return;
  }
  const profile = profiler();
  const profiles = [];
  const started = performance.now();
  const { lint } = await (profile?.phaseAsync(
    "Host imports",
    () => import("./parallel.mjs"),
  ) ?? import("./parallel.mjs"));
  const result = await lint({
    configPath: values.config,
    // As ESLint's CLI does for `-c`: patterns and relative paths resolve
    // from the working directory, wherever the config module lives. The
    // default config is ./eslint.config.mjs, so that root is unchanged.
    basePath: process.cwd(),
    paths: positionals,
    quiet: values.quiet,
    requireNative: values["require-native"],
    concurrency,
    maxConcurrency,
    profiles,
    directOutput: {
      format: values.format,
      quiet: values.quiet,
      filesReport: values["files-report"],
    },
  });
  profile?.addWall(performance.now() - started);
  if (result?.written === true) {
    process.exitCode = result.hasErrors ? 1 : 0;
  } else {
    let results = result;
    if (values["files-report"] !== undefined)
      writeFileSync(
        values["files-report"],
        `${JSON.stringify(results.map(result => result.filePath))}\n`,
      );
    if (values.quiet) results = results.filter(result => result.errorCount > 0);
    if (values.format === "json") {
      process.stdout.write(`${JSON.stringify(results)}\n`);
    } else {
      process.stdout.write(formatUnix(results));
    }
    process.exitCode = results.some(result => result.errorCount > 0) ? 1 : 0;
  }
  if (profile !== undefined) report(merge([profile.snapshot(), ...profiles]));
}

// TIMING goes to stderr: stdout carries the lint results (and -f json must
// stay parseable), which is where ESLint differs.
function report(snapshot) {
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

main().catch(error => {
  const details =
    error instanceof AggregateError
      ? error.errors.map(item => String(item)).join("\n")
      : String(error);
  process.stderr.write(`lintrs: ${details}\n`);
  process.exitCode = 2;
});
