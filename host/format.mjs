import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { format as format_ } from "node:util";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { formatUnix } from "./results.mjs";
import { ensureTypeScriptLoader } from "./ts-loader.mjs";

const NAMESPACE_REGEX = /^@.*\//u;
const FORMATTER_PREFIX = "eslint-formatter";
const SCOPED_SHORTCUT_REGEX = new RegExp(
  `^(@[^/]+)(?:/(?:${FORMATTER_PREFIX})?)?$`,
  "u",
);
const SCOPED_NAME_REGEX = new RegExp(`^${FORMATTER_PREFIX}(-|$)`, "u");

// Formatters removed from ESLint core in v9 (excluding `unix`, which lintrs
// provides natively).
const REMOVED_FORMATTERS = new Set([
  "checkstyle",
  "compact",
  "jslint-xml",
  "junit",
  "tap",
  "visualstudio",
]);

export function isBuiltinFormat(format) {
  return format === "unix" || format === "json";
}

/** ESLint's `naming.getNamespaceFromTerm` (eslint/lib/shared/naming.js). */
function getNamespaceFromTerm(term) {
  const match = term.match(NAMESPACE_REGEX);
  return match ? match[0] : "";
}

/** ESLint's `naming.normalizePackageName(name, "eslint-formatter")`. */
export function normalizeFormatterPackageName(name) {
  let normalized = name.includes("\\") ? name.replace(/\\/gu, "/") : name;
  if (normalized.startsWith("@")) {
    if (SCOPED_SHORTCUT_REGEX.test(normalized)) {
      normalized = normalized.replace(
        SCOPED_SHORTCUT_REGEX,
        `$1/${FORMATTER_PREFIX}`,
      );
    } else if (!SCOPED_NAME_REGEX.test(normalized.split("/")[1])) {
      normalized = normalized.replace(
        /^@([^/]+)\/(.*)$/u,
        `@$1/${FORMATTER_PREFIX}-$2`,
      );
    }
  } else if (!normalized.startsWith(`${FORMATTER_PREFIX}-`)) {
    normalized = `${FORMATTER_PREFIX}-${normalized}`;
  }
  return normalized;
}

// ESLint resolves formatter packages from the working directory only.
function searchRoots(cwd) {
  return [cwd];
}

function tryResolveFromRoots(specifier, roots) {
  for (const dir of roots) {
    const req = createRequire(join(dir, "__placeholder__.js"));
    try {
      return req.resolve(specifier);
    } catch {}
  }
  return undefined;
}

function resolveEslintPackagePath(roots) {
  return (
    tryResolveFromRoots("eslint/package.json", roots) ??
    (() => {
      try {
        return createRequire(import.meta.url).resolve("eslint/package.json");
      } catch {
        return undefined;
      }
    })()
  );
}

function resolveEslintFormattersDir(roots) {
  const pkgPath = resolveEslintPackagePath(roots);
  return pkgPath === undefined
    ? undefined
    : join(dirname(pkgPath), "lib", "cli-engine", "formatters");
}

function resolveFormatterPath(name, cwd) {
  const normalized = name.replace(/\\/gu, "/");
  const namespace = getNamespaceFromTerm(normalized);

  // Matches ESLint#loadFormatter: any path containing a slash (other than a
  // scoped npm package) is resolved as a file path relative to `cwd`.
  if (!namespace && normalized.includes("/")) {
    const candidate = resolve(cwd, normalized);
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
      return candidate;
    }
    try {
      return createRequire(join(cwd, "__placeholder__.js")).resolve(candidate);
    } catch {
      return candidate;
    }
  }

  const roots = searchRoots(cwd);
  const npmFormat = normalizeFormatterPackageName(normalized);
  const resolvedPackage = tryResolveFromRoots(npmFormat, roots);
  if (resolvedPackage !== undefined) return resolvedPackage;

  const builtinDir = resolveEslintFormattersDir(roots);
  if (builtinDir !== undefined) {
    return join(builtinDir, `${normalized}.js`);
  }
  return npmFormat;
}

function buildRulesMeta(results, loadedConfig) {
  const rulesMeta = {};
  if (loadedConfig === undefined || results.length === 0) return rulesMeta;
  for (const result of results) {
    for (const list of [result.messages, result.suppressedMessages]) {
      if (!Array.isArray(list)) continue;
      for (const message of list) {
        const { ruleId } = message;
        if (!ruleId || Object.hasOwn(rulesMeta, ruleId)) continue;
        const rule =
          loadedConfig.rules?.get(ruleId) ?? loadedConfig.lookupRule?.(ruleId);
        if (rule?.meta !== undefined) {
          rulesMeta[ruleId] = rule.meta;
        }
      }
    }
  }
  return rulesMeta;
}

/**
 * Loads a formatter matching ESLint's `ESLint#loadFormatter(name)`:
 * built-in `"unix"` / `"json"`, file paths relative to `cwd` or absolute,
 * npm packages (`eslint-formatter-*` / `@scope/eslint-formatter-*`), or
 * ESLint's core formatters (`stylish`, `html`, `json-with-metadata`, ...).
 */
export async function loadFormatter(name, { cwd = process.cwd() } = {}) {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error(
      "There was a problem loading formatter: format name must be a non-empty string",
    );
  }
  if (name === "unix") {
    return { format: results => formatUnix(results) };
  }
  if (name === "json") {
    return { format: results => `${JSON.stringify(results)}\n` };
  }

  const formatterPath = resolveFormatterPath(name, cwd);
  if (/\.[cm]?ts$/u.test(formatterPath)) ensureTypeScriptLoader();

  let formatter;
  try {
    const mod = await import(pathToFileURL(formatterPath).href);
    formatter = mod.default;
  } catch (error) {
    // External build-tool formatters (such as aspect_rules_lint's stylish
    // formatter) resolve ESLint's transitive dependencies at load time via
    // `createRequire(fs.realpathSync(process.argv[1]))`, expecting argv[1] to
    // sit inside `eslint` rather than `lintrs`.
    if (
      (error?.code === "MODULE_NOT_FOUND" ||
        error?.code === "ERR_MODULE_NOT_FOUND" ||
        error?.code === "ENOENT" ||
        error?.code === "ERR_INVALID_ARG_TYPE") &&
      statSync(formatterPath, { throwIfNoEntry: false })?.isFile()
    ) {
      const eslintPkg = resolveEslintPackagePath(searchRoots(cwd));
      if (eslintPkg !== undefined) {
        const previousEntry = process.argv[1];
        const req = createRequire(formatterPath);
        try {
          delete req.cache[req.resolve(formatterPath)];
        } catch {}
        process.argv[1] = eslintPkg;
        try {
          const loaded = req(formatterPath);
          formatter = loaded?.default ?? loaded;
        } catch {
          // Rethrow the original import failure below when retrying also fails.
        } finally {
          process.argv[1] = previousEntry;
        }
      }
    }
    if (formatter === undefined) {
      if (REMOVED_FORMATTERS.has(name)) {
        throw new Error(
          `The ${name} formatter is no longer part of core ESLint. Install it manually with \`npm install -D eslint-formatter-${name}\``,
          { cause: error },
        );
      }
      throw new Error(
        `There was a problem loading formatter: ${formatterPath}\nError: ${error.message}`,
        { cause: error },
      );
    }
  }

  if (typeof formatter !== "function") {
    throw new TypeError(
      `Formatter must be a function, but got a ${typeof formatter}.`,
    );
  }

  return {
    format(results, { cwd: formatCwd = cwd, loadedConfig, resultsMeta } = {}) {
      let cachedRulesMeta;
      return formatter(results, {
        cwd: formatCwd,
        get rulesMeta() {
          if (cachedRulesMeta === undefined) {
            cachedRulesMeta = buildRulesMeta(results, loadedConfig);
          }
          return cachedRulesMeta;
        },
        ...resultsMeta,
      });
    },
  };
}

/** Resolves `outputFile` against `cwd` and rejects existing directories. */
export function assertOutputFilePath(outputFile, cwd = process.cwd()) {
  if (outputFile === undefined) return undefined;
  const filePath = resolve(cwd, outputFile);
  if (statSync(filePath, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(
      `Cannot write to output file path, it is a directory: ${outputFile}`,
    );
  }
  return filePath;
}

export function writeOutputFile(outputFile, content, cwd = process.cwd()) {
  const filePath = assertOutputFilePath(outputFile, cwd);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  } catch (error) {
    throw new Error(`There was a problem writing the output file:\n${error}`, {
      cause: error,
    });
  }
}

export async function writeFormattedOutput({
  results,
  format,
  formatter,
  outputFile,
  cwd = process.cwd(),
  loadedConfig,
  resultsMeta,
}) {
  if (isBuiltinFormat(format)) {
    // lintrs's stdout form ends with the newline console.log would add; a
    // file gets the formatter's output as is, as in ESLint.
    const text =
      format === "json" ? `${JSON.stringify(results)}\n` : formatUnix(results);
    if (outputFile !== undefined)
      writeOutputFile(outputFile, text.slice(0, -1), cwd);
    else process.stdout.write(text);
    return;
  }
  const loaded = formatter ?? (await loadFormatter(format, { cwd }));
  // ESLint's printResults: written as returned (a non-string fails the
  // write), or printed with console.log when truthy.
  const output = await loaded.format(results, {
    cwd,
    loadedConfig,
    resultsMeta,
  });
  if (outputFile !== undefined) writeOutputFile(outputFile, output, cwd);
  else if (output) process.stdout.write(`${format_(output)}\n`);
}
