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

/** ESLint's `parseRuleId` (lib/config/config.js): an unscoped plugin name
 * ends at the first `/`, a scoped one (`@scope/plugin`) at the last. */
export function parseRuleId(ruleId) {
  if (!ruleId.includes("/")) return { pluginName: "@", ruleName: ruleId };
  const pluginName = ruleId.slice(
    0,
    ruleId.startsWith("@") ? ruleId.lastIndexOf("/") : ruleId.indexOf("/"),
  );
  return { pluginName, ruleName: ruleId.slice(pluginName.length + 1) };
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
  }
  // Plugin rules are read only when a linted file enables one or a directive
  // names one, as ESLint does, so a plugin whose `rules` is a getter loads
  // only when needed. `rules` fills in through `resolveRules`.
  const lookupRule = id => {
    const { pluginName, ruleName } = parseRuleId(id);
    return pluginName === "@"
      ? builtinRules.get(ruleName)
      : plugins.get(pluginName)?.rules?.[ruleName];
  };
  const known = new Map();
  // Whether `id` names a rule: of any plugin, or, given a file's `config`, of
  // that config's plugins, as ESLint's directive `ruleMapper`
  // (`config.getRuleDefinition`) decides.
  const isKnownRule = (id, config) => {
    const { pluginName, ruleName } = parseRuleId(id);
    if (pluginName === "@") return builtinRules.has(ruleName);
    if (config !== undefined && config.plugins?.[pluginName] === undefined)
      return false;
    let found = known.get(id);
    if (found === undefined) {
      found = Boolean(lookupRule(id));
      known.set(id, found);
    }
    return found;
  };
  // Whether `isKnownRule(id, config)` would read a plugin's rules.
  const needsLookup = (id, config) => {
    if (known.has(id)) return false;
    const { pluginName } = parseRuleId(id);
    return pluginName !== "@" && config?.plugins?.[pluginName] !== undefined;
  };
  const loaded = {
    configs,
    rules: new Map(),
    // The core rules; plugin rules are known per file (`isKnownRule`).
    knownRules: [...builtinRules.keys()],
    root,
    ruleFilter,
    lookupRule,
    isKnownRule,
    needsLookup,
  };
  if (!isFactory && overrideConfig.length === 0) {
    setCachedStaticConfig(cacheKey, loaded);
  }
  return loaded;
}

/**
 * Adds to `loaded.rules`, sorted by ID, each rule that `configs` enable:
 * files' final configs, or (`entries`) config entries that may apply to
 * them. An entry's rule no plugin defines is left out, as a later entry may
 * turn it off; ESLint's config validation rejects it for any file whose
 * config enables it. A file's enabled rule must exist.
 */
export function resolveRules(
  loaded,
  configs,
  { entries = false, selectRule } = {},
) {
  const { rules } = loaded;
  const ids = new Map();
  for (const config of new Set(configs)) {
    for (const [id, setting] of Object.entries(config?.rules ?? {})) {
      const rawLevel = Array.isArray(setting) ? setting[0] : setting;
      const level =
        typeof rawLevel === "string" ? rawLevel.toLowerCase() : rawLevel;
      if (level === 0 || level === "off" || rules.has(id)) continue;
      const severity =
        level === 1 || level === "warn"
          ? 1
          : level === 2 || level === "error"
            ? 2
            : 0;
      const prev = ids.get(id);
      if (prev === undefined) ids.set(id, severity);
      else if (prev !== severity) ids.set(id, 0);
    }
  }
  for (const id of [...ids.keys()].sort()) {
    const severity = ids.get(id);
    if (
      selectRule !== undefined &&
      severity > 0 &&
      !selectRule({
        ruleId: id,
        severity,
        get rule() {
          return rules.get(id) ?? loaded.lookupRule(id);
        },
      })
    )
      continue;
    const rule = loaded.lookupRule(id);
    if (rule === undefined) {
      if (entries) continue;
      throw new Error(`Rule ${id} has no registered implementation`);
    }
    if (typeof rule.create !== "function") {
      throw new Error(
        `Rule ${id} does not implement the ESLint create(context) API`,
      );
    }
    rules.set(id, rule);
  }
}
