import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { configArrayClass } from "./config-array.mjs";
import { loadBuiltinRules } from "./eslint-internals.mjs";
import { ensureTypeScriptLoader } from "./ts-loader.mjs";

const MAX_STATIC_CONFIG_CACHE = 64;
const eslintInternalsCache = new Map();
// Static (non-factory) configs, by module, export and base path. ESM modules
// never reload within a thread, so neither can these; the persistent worker
// retires the whole thread when an input of the config load changes.
const staticConfigCache = new Map();

function getEslintInternals(require) {
  const eslintPath = require.resolve("eslint");
  let cached = eslintInternalsCache.get(eslintPath);
  if (cached === undefined) {
    const eslintRequire = createRequire(eslintPath);
    const FlatConfigArray = configArrayClass(eslintRequire);
    const builtinRules = loadBuiltinRules(eslintRequire, require);
    cached = { FlatConfigArray, builtinRules };
    eslintInternalsCache.set(eslintPath, cached);
  }
  return cached;
}

function getCachedStaticConfig(cacheKey) {
  const cached = staticConfigCache.get(cacheKey);
  if (cached === undefined) return undefined;
  // Refresh LRU order.
  staticConfigCache.delete(cacheKey);
  staticConfigCache.set(cacheKey, cached);
  return { ...cached, rules: new Map(cached.rules) };
}

function setCachedStaticConfig(cacheKey, loaded) {
  if (staticConfigCache.has(cacheKey)) staticConfigCache.delete(cacheKey);
  else if (staticConfigCache.size >= MAX_STATIC_CONFIG_CACHE) {
    const oldest = staticConfigCache.keys().next().value;
    if (oldest !== undefined) staticConfigCache.delete(oldest);
  }
  staticConfigCache.set(cacheKey, { ...loaded, rules: new Map(loaded.rules) });
}

// Identity-based config hashes must not expand every project root into each
// import resolver cache key. Keep the metadata readable and JSON-serializable.
class NativeProject {
  constructor(project) {
    Object.assign(this, project);
  }
}

function compactProjects(config, projects) {
  if (Array.isArray(config))
    return config.map(entry => compactProjects(entry, projects));
  const options = config?.languageOptions?.parserOptions;
  if (!Array.isArray(options?.lintrsProjects)) return config;
  return {
    ...config,
    languageOptions: {
      ...config.languageOptions,
      parserOptions: {
        ...options,
        lintrsProjects: options.lintrsProjects.map(project => {
          if (!projects.has(project))
            projects.set(project, new NativeProject(project));
          return projects.get(project);
        }),
      },
    },
  };
}

/** The first `require` that can resolve ESLint, from each directory in order. */
function eslintResolver(directories) {
  for (const directory of directories) {
    const require = createRequire(join(directory, "noop.js"));
    try {
      require.resolve("eslint");
      return require;
    } catch {}
  }
  throw new Error(`Cannot find module 'eslint' from ${directories.join(", ")}`);
}

/**
 * `overrideConfig` entries follow the file's configs, as ESLint's
 * `overrideConfig` option does.
 *
 * `basePath` is the root for `files`, `ignores`, relative project paths and
 * rules' `cwd`: by default the config module's directory, as for a config
 * ESLint finds by lookup. The CLI passes its working directory, as ESLint
 * does for `-c`, so a config module may live outside the project.
 */
let loadScope = load => load();

/**
 * Runs every config evaluation (module import, factory, normalization)
 * through `scope`; the persistent worker's lint thread records what they
 * read.
 */
export function scopeConfigLoads(scope) {
  loadScope = scope;
}

export async function loadConfig(
  path,
  exportName = process.env.LINTRS_CONFIG_EXPORT ?? "default",
  { overrideConfig = [], basePath } = {},
) {
  const entry = resolve(path);
  if (!/\.[cm]?js$/.test(entry)) {
    throw new Error(
      `The compatibility host requires a flat-config module: ${entry}`,
    );
  }
  const root = basePath === undefined ? dirname(entry) : resolve(basePath);
  const cacheKey = `${entry}\0${exportName}\0${root}`;
  if (overrideConfig.length === 0) {
    const cached = getCachedStaticConfig(cacheKey);
    if (cached !== undefined) return cached;
  }
  return loadScope(() =>
    evaluateConfig(entry, exportName, overrideConfig, root, cacheKey),
  );
}

async function evaluateConfig(
  entry,
  exportName,
  overrideConfig,
  root,
  cacheKey,
) {
  // The project's ESLint first, then the one beside the config module.
  const require = eslintResolver(
    root === dirname(entry) ? [root] : [root, dirname(entry)],
  );
  const { FlatConfigArray, builtinRules } = getEslintInternals(require);
  ensureTypeScriptLoader();
  const module = await import(pathToFileURL(entry).href);
  const imported = module[exportName];
  const ruleFilter = module.ruleFilter;
  if (ruleFilter !== undefined && typeof ruleFilter !== "function")
    throw new Error("ruleFilter must be a function");
  if (imported === undefined)
    throw new Error(`Configuration ${entry} has no export ${exportName}`);
  const isFactory = typeof imported === "function";
  const fileConfig = compactProjects(
    isFactory ? await imported() : imported,
    new WeakMap(),
  );
  const configs = new FlatConfigArray(
    overrideConfig.length === 0
      ? fileConfig
      : [...[fileConfig].flat(), ...overrideConfig],
    { basePath: root },
  );
  await configs.normalize();
  const plugins = new Map();
  const ruleIds = new Set();
  for (const config of configs) {
    for (const [name, plugin] of Object.entries(config.plugins ?? {})) {
      if (name === "@") continue;
      if (plugins.has(name) && plugins.get(name) !== plugin) {
        throw new Error(
          `Multiple implementations of plugin ${name} require separate host registrations`,
        );
      }
      plugins.set(name, plugin);
    }
    for (const [id, setting] of Object.entries(config.rules ?? {})) {
      const level = Array.isArray(setting) ? setting[0] : setting;
      if (level !== 0 && level !== "off") ruleIds.add(id);
    }
  }
  const rules = new Map();
  const knownRules = new Set(builtinRules.keys());
  for (const [namespace, plugin] of plugins) {
    for (const name of Object.keys(plugin.rules ?? {}))
      knownRules.add(`${namespace}/${name}`);
  }
  const lookupRule = id => {
    const slash = id.lastIndexOf("/");
    return slash === -1
      ? builtinRules.get(id)
      : plugins.get(id.slice(0, slash))?.rules?.[id.slice(slash + 1)];
  };
  for (const id of [...ruleIds].sort()) {
    const rule = lookupRule(id);
    if (rule === undefined)
      throw new Error(`Rule ${id} has no registered implementation`);
    if (typeof rule.create !== "function") {
      throw new Error(
        `Rule ${id} does not implement the ESLint create(context) API`,
      );
    }
    rules.set(id, rule);
  }
  const loaded = {
    configs,
    rules,
    knownRules: [...knownRules],
    root,
    ruleFilter,
    lookupRule,
  };
  if (!isFactory && overrideConfig.length === 0) {
    setCachedStaticConfig(cacheKey, loaded);
  }
  return loaded;
}
