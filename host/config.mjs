import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { configArrayClass } from "./config-array.mjs";
import { scopeConfig } from "./config-scope.mjs";
import {
  LAZY_CONFIG,
  LAZY_PLUGIN,
  isLazyConfig,
  isLazyPlugin,
  lazyConfig,
  lazyPlugin,
} from "./deferred.mjs";

export {
  LAZY_CONFIG,
  LAZY_PLUGIN,
  isLazyConfig,
  isLazyPlugin,
  lazyConfig,
  lazyPlugin,
};

const META_FIELDS = new Set(["name", "basePath"]);
const MAX_LAZY_DEPTH = 16;
const DEFERRED_STATE = Symbol("lintrs.deferredConfigState");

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

function flattenEntries(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) flattenEntries(item, out);
  } else if (value !== undefined) {
    out.push(value);
  }
  return out;
}

function isGlobalIgnoreConfig(config) {
  if (
    config === null ||
    typeof config !== "object" ||
    isLazyConfig(config) ||
    !config.ignores ||
    config.files
  ) {
    return false;
  }
  let nonMeta = 0;
  for (const key of Object.keys(config)) {
    if (!META_FIELDS.has(key)) {
      nonMeta++;
      if (nonMeta > 1) return false;
    }
  }
  return nonMeta === 1;
}

function entryHasLazyPlugin(entry) {
  if (
    entry === null ||
    typeof entry !== "object" ||
    isLazyConfig(entry) ||
    entry.plugins === undefined ||
    entry.plugins === null ||
    typeof entry.plugins !== "object"
  ) {
    return false;
  }
  return Object.values(entry.plugins).some(isLazyPlugin);
}

function hasAnyDeferred(entries) {
  return entries.some(
    entry => isLazyConfig(entry) || entryHasLazyPlugin(entry),
  );
}

function extendConfigFiles(baseFiles, extensionFiles) {
  if (extensionFiles === undefined) return baseFiles.slice();
  if (extensionFiles.length === 0 || baseFiles.length === 0) return [];
  const result = [];
  for (const baseFile of baseFiles) {
    for (const extensionFile of extensionFiles) {
      if (typeof baseFile === "string" && baseFile === extensionFile) {
        result.push(baseFile);
        continue;
      }
      const entry = [];
      if (Array.isArray(baseFile)) entry.push(...baseFile);
      else entry.push(baseFile);
      if (Array.isArray(extensionFile)) entry.push(...extensionFile);
      else entry.push(extensionFile);
      result.push(entry);
    }
  }
  return result;
}

function joinBasePath(outer, inner) {
  if (outer === undefined) return inner;
  if (inner === undefined) return outer;
  return isAbsolute(inner) ? inner : join(outer, inner);
}

function scopeLazyEntry(lazy, entry) {
  if (entry === null || typeof entry !== "object") {
    throw new TypeError(
      "lazyConfig load() must return a config object or array of config objects",
    );
  }
  if (isLazyConfig(entry)) {
    return {
      ...entry,
      ...(lazy.files !== undefined
        ? { files: extendConfigFiles(lazy.files, entry.files) }
        : {}),
      ...(lazy.ignores !== undefined
        ? { ignores: [...lazy.ignores, ...(entry.ignores ?? [])] }
        : {}),
      ...(lazy.basePath !== undefined
        ? { basePath: joinBasePath(lazy.basePath, entry.basePath) }
        : {}),
      ...(lazy.name !== undefined && entry.name === undefined
        ? { name: lazy.name }
        : {}),
    };
  }
  if (isGlobalIgnoreConfig(entry)) {
    if (lazy.basePath === undefined) return entry;
    return {
      ...entry,
      basePath: joinBasePath(lazy.basePath, entry.basePath),
    };
  }
  const needsFiles = lazy.files !== undefined;
  const needsIgnores = lazy.ignores !== undefined;
  const needsBasePath = lazy.basePath !== undefined;
  const needsName = lazy.name !== undefined && entry.name === undefined;
  if (!needsFiles && !needsIgnores && !needsBasePath && !needsName)
    return entry;
  return {
    ...entry,
    ...(needsFiles
      ? { files: extendConfigFiles(lazy.files, entry.files) }
      : {}),
    ...(needsIgnores
      ? { ignores: [...lazy.ignores, ...(entry.ignores ?? [])] }
      : {}),
    ...(needsBasePath
      ? { basePath: joinBasePath(lazy.basePath, entry.basePath) }
      : {}),
    ...(needsName ? { name: lazy.name } : {}),
  };
}

function unwrapPlugin(value) {
  if (
    value !== null &&
    typeof value === "object" &&
    value[Symbol.toStringTag] === "Module" &&
    value.default !== null &&
    typeof value.default === "object"
  ) {
    return value.default;
  }
  return value;
}

function namespaceOf(id) {
  const slash = id.lastIndexOf("/");
  return slash === -1 ? "" : id.slice(0, slash);
}

function isRuleEnabled(setting) {
  const level = Array.isArray(setting) ? setting[0] : setting;
  return level !== 0 && level !== "off";
}

async function resolveLazyConfigs(
  entries,
  files,
  { FlatConfigArray, root },
  deferredKnownRules,
) {
  let current = entries;
  for (let depth = 0; depth < MAX_LAZY_DEPTH; depth++) {
    const lazyIndices = [];
    for (let i = 0; i < current.length; i++) {
      if (isLazyConfig(current[i])) lazyIndices.push(i);
    }
    if (lazyIndices.length === 0) return current;

    let matchedLazy;
    if (files === undefined) {
      matchedLazy = new Set(lazyIndices);
    } else if (files.length === 0) {
      matchedLazy = new Set();
    } else {
      const probeEntries = [];
      const candidateIndices = new Set();
      for (let i = 0; i < current.length; i++) {
        const entry = current[i];
        if (isGlobalIgnoreConfig(entry)) {
          probeEntries.push(entry);
        } else if (isLazyConfig(entry)) {
          if (entry.files !== undefined && entry.files.length === 0) continue;
          candidateIndices.add(i);
          probeEntries.push({
            ...(entry.basePath !== undefined
              ? { basePath: entry.basePath }
              : {}),
            ...(entry.files !== undefined ? { files: entry.files } : {}),
            ...(entry.ignores !== undefined ? { ignores: entry.ignores } : {}),
            settings: { [`l${i}`]: true },
          });
        }
      }
      matchedLazy = new Set();
      if (candidateIndices.size > 0) {
        // Non-universal sentinel so universal `files` (e.g. `apps/web/**`) and
        // `files`-less lazy blocks still resolve as matched for non-ignored files.
        probeEntries.push({ files: [() => true], settings: { __probe: true } });
        let probeConfigs = new FlatConfigArray(probeEntries, {
          basePath: root,
        });
        await probeConfigs.normalize();
        probeConfigs = (
          await scopeConfig({ configs: probeConfigs, root }, files)
        ).configs;
        const remaining = new Set();
        for (const entry of probeConfigs) {
          for (const key of Object.keys(entry.settings ?? {})) {
            if (key.startsWith("l")) {
              const index = Number(key.slice(1));
              if (candidateIndices.has(index)) remaining.add(index);
            }
          }
        }
        if (remaining.size > 0) {
          for (const file of files) {
            const result = probeConfigs.getConfigWithStatus(file);
            if (result.status !== "matched") continue;
            const settings = result.config.settings;
            for (const index of remaining) {
              if (settings?.[`l${index}`] === true) {
                matchedLazy.add(index);
                remaining.delete(index);
              }
            }
            if (remaining.size === 0) break;
          }
        }
      }
    }

    const loadedByIndex = new Map();
    if (matchedLazy.size > 0) {
      await Promise.all(
        [...matchedLazy].map(async index => {
          const lazy = current[index];
          const returned = await lazy.load();
          if (
            returned === null ||
            returned === undefined ||
            typeof returned !== "object"
          ) {
            throw new TypeError(
              "lazyConfig load() must return a config object or array of config objects",
            );
          }
          const flattened = flattenEntries(returned).map(child =>
            scopeLazyEntry(lazy, child),
          );
          loadedByIndex.set(index, flattened);
        }),
      );
    }

    const next = [];
    for (let i = 0; i < current.length; i++) {
      const entry = current[i];
      if (!isLazyConfig(entry)) {
        next.push(entry);
      } else if (loadedByIndex.has(i)) {
        next.push(...loadedByIndex.get(i));
      } else {
        for (const rule of entry.rules ?? []) deferredKnownRules.add(rule);
      }
    }
    current = next;
  }
  throw new Error(
    `lazyConfig nesting exceeded maximum depth (${MAX_LAZY_DEPTH})`,
  );
}

async function resolveLazyPlugins(
  entries,
  files,
  { FlatConfigArray, root },
  {
    printConfig = false,
    extraPluginNamespaces,
    loadedPluginCache = new Map(),
    deferredKnownRules,
  },
) {
  if (!entries.some(entryHasLazyPlugin)) {
    return {
      entries,
      unloadedLazyNamespaces: new Set(),
      unloadedInScopeNamespaces: new Set(),
    };
  }

  const pluginsToLoad = new Set();
  const inScopeNamespaces = new Set();
  const loadedNamespaces = new Set();

  if (files === undefined) {
    for (const entry of entries) {
      if (!entryHasLazyPlugin(entry)) continue;
      for (const [ns, plugin] of Object.entries(entry.plugins)) {
        if (isLazyPlugin(plugin)) {
          pluginsToLoad.add(plugin);
          loadedNamespaces.add(ns);
        }
      }
    }
  } else if (files.length > 0) {
    const probeEntries = [];
    const nonIgnoreIndices = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (isGlobalIgnoreConfig(entry)) {
        probeEntries.push(entry);
        continue;
      }
      nonIgnoreIndices.push(i);
      probeEntries.push({
        ...(entry.basePath !== undefined ? { basePath: entry.basePath } : {}),
        ...(entry.files !== undefined ? { files: entry.files } : {}),
        ...(entry.ignores !== undefined ? { ignores: entry.ignores } : {}),
        settings: { [`e${i}`]: true },
      });
    }
    const probeConfigs = new FlatConfigArray(probeEntries, { basePath: root });
    await probeConfigs.normalize();
    const seenCombos = new Set();
    for (const file of files) {
      const result = probeConfigs.getConfigWithStatus(file);
      if (result.status !== "matched") continue;
      const settings = result.config.settings;
      const matched = [];
      for (let j = 0; j < nonIgnoreIndices.length; j++) {
        const index = nonIgnoreIndices[j];
        if (settings?.[`e${index}`] === true) matched.push(index);
      }
      const comboKey = matched.join(",");
      if (seenCombos.has(comboKey)) continue;
      seenCombos.add(comboKey);

      const effectivePlugins = new Map();
      const effectiveRules = new Map();
      let effectiveProcessor;
      let effectiveLanguage;
      for (let k = 0; k < matched.length; k++) {
        const entry = entries[matched[k]];
        if (entry.plugins !== undefined) {
          for (const [ns, plugin] of Object.entries(entry.plugins)) {
            effectivePlugins.set(ns, plugin);
          }
        }
        if (entry.rules !== undefined) {
          for (const [id, setting] of Object.entries(entry.rules)) {
            effectiveRules.set(id, isRuleEnabled(setting));
          }
        }
        if (entry.processor !== undefined) effectiveProcessor = entry.processor;
        if (entry.language !== undefined) effectiveLanguage = entry.language;
      }

      const activeNamespaces = new Set();
      for (const [id, enabled] of effectiveRules) {
        if (enabled) activeNamespaces.add(namespaceOf(id));
      }
      if (typeof effectiveProcessor === "string")
        activeNamespaces.add(namespaceOf(effectiveProcessor));
      if (typeof effectiveLanguage === "string")
        activeNamespaces.add(namespaceOf(effectiveLanguage));

      for (const [ns, plugin] of effectivePlugins) {
        if (!isLazyPlugin(plugin)) continue;
        inScopeNamespaces.add(ns);
        if (
          printConfig ||
          activeNamespaces.has(ns) ||
          extraPluginNamespaces?.has(ns)
        ) {
          pluginsToLoad.add(plugin);
          loadedNamespaces.add(ns);
        }
      }
    }
  }

  const toFetch = [...pluginsToLoad].filter(
    marker => !loadedPluginCache.has(marker),
  );
  if (toFetch.length > 0) {
    await Promise.all(
      toFetch.map(async marker => {
        const resolved = unwrapPlugin(await marker[LAZY_PLUGIN]());
        if (resolved === null || typeof resolved !== "object") {
          throw new TypeError("lazyPlugin loader must return a plugin object");
        }
        loadedPluginCache.set(marker, resolved);
      }),
    );
  }

  const unloadedLazyNamespaces = new Set();
  const unloadedInScopeNamespaces = new Set();
  const rewritten = entries.map(entry => {
    if (!entryHasLazyPlugin(entry)) return entry;
    const nextPlugins = {};
    for (const [ns, plugin] of Object.entries(entry.plugins)) {
      if (!isLazyPlugin(plugin)) {
        nextPlugins[ns] = plugin;
      } else if (loadedPluginCache.has(plugin)) {
        nextPlugins[ns] = loadedPluginCache.get(plugin);
      } else {
        unloadedLazyNamespaces.add(ns);
        if (inScopeNamespaces.has(ns) && !loadedNamespaces.has(ns))
          unloadedInScopeNamespaces.add(ns);
        for (const rule of plugin.rules ?? []) {
          deferredKnownRules.add(
            rule.startsWith(`${ns}/`) ? rule : `${ns}/${rule}`,
          );
        }
      }
    }
    return { ...entry, plugins: nextPlugins };
  });

  return {
    entries: rewritten,
    unloadedLazyNamespaces,
    unloadedInScopeNamespaces,
  };
}

async function finalizeLoadedConfig(
  entries,
  {
    FlatConfigArray,
    builtinRules,
    root,
    ruleFilter,
    projects,
    unloadedLazyNamespaces = new Set(),
    deferredKnownRules = new Set(),
    unloadedInScopeNamespaces = new Set(),
    rematerializeState,
  },
) {
  const compacted = compactProjects(entries, projects);
  const configs = new FlatConfigArray(compacted, { basePath: root });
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
      if (isRuleEnabled(setting)) ruleIds.add(id);
    }
  }
  const rules = new Map();
  const knownRules = new Set(builtinRules.keys());
  for (const [namespace, plugin] of plugins) {
    for (const name of Object.keys(plugin.rules ?? {}))
      knownRules.add(`${namespace}/${name}`);
  }
  for (const id of deferredKnownRules) knownRules.add(id);
  const lookupRule = id => {
    const slash = id.lastIndexOf("/");
    return slash === -1
      ? builtinRules.get(id)
      : plugins.get(id.slice(0, slash))?.rules?.[id.slice(slash + 1)];
  };
  for (const id of [...ruleIds].sort()) {
    const ns = namespaceOf(id);
    if (ns !== "" && unloadedLazyNamespaces.has(ns) && !plugins.has(ns)) {
      continue;
    }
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
  return {
    configs,
    rules,
    knownRules: [...knownRules],
    root,
    ruleFilter,
    lookupRule,
    hasDeferred: false,
    ...(unloadedInScopeNamespaces.size > 0
      ? {
          unloadedInScopeNamespaces,
          [DEFERRED_STATE]: rematerializeState,
        }
      : {}),
  };
}

/**
 * Materializes a deferred config (returned by `loadConfig(..., { defer: true })`
 * or re-materializes additional inline-referenced `lazyPlugin` namespaces)
 * against the given discovered `files`.
 */
export async function materializeConfig(
  loadedConfig,
  files,
  { printConfig = false, extraPluginNamespaces } = {},
) {
  const state = loadedConfig?.[DEFERRED_STATE];
  if (state === undefined) return loadedConfig;
  const resolvedFiles =
    files === undefined
      ? undefined
      : files.map(file => resolve(state.root, file));
  const deferredKnownRules = new Set(state.baseDeferredKnownRules ?? []);
  const entriesAfterLazyConfigs =
    state.resolvedLazyConfigEntries ??
    (await resolveLazyConfigs(
      state.rawEntries,
      resolvedFiles,
      { FlatConfigArray: state.FlatConfigArray, root: state.root },
      deferredKnownRules,
    ));
  const baseDeferredKnownRules = new Set(deferredKnownRules);
  const { entries, unloadedLazyNamespaces, unloadedInScopeNamespaces } =
    await resolveLazyPlugins(
      entriesAfterLazyConfigs,
      resolvedFiles,
      { FlatConfigArray: state.FlatConfigArray, root: state.root },
      {
        printConfig,
        extraPluginNamespaces:
          extraPluginNamespaces === undefined
            ? undefined
            : new Set(extraPluginNamespaces),
        loadedPluginCache: state.loadedPluginCache,
        deferredKnownRules,
      },
    );
  const rematerializeState =
    unloadedInScopeNamespaces.size > 0
      ? {
          ...state,
          resolvedLazyConfigEntries: entriesAfterLazyConfigs,
          baseDeferredKnownRules,
        }
      : undefined;
  return finalizeLoadedConfig(entries, {
    FlatConfigArray: state.FlatConfigArray,
    builtinRules: state.builtinRules,
    root: state.root,
    ruleFilter: state.ruleFilter,
    projects: state.projects,
    unloadedLazyNamespaces,
    deferredKnownRules,
    unloadedInScopeNamespaces,
    rematerializeState,
  });
}

/**
 * `overrideConfig` entries follow the file's configs, as ESLint's
 * `overrideConfig` option does.
 *
 * `basePath` is the root for `files`, `ignores`, relative project paths and
 * rules' `cwd`: by default the config module's directory, as for a config
 * ESLint finds by lookup. The CLI passes its working directory, as ESLint
 * does for `-c`, so a config module may live outside the project.
 *
 * When `defer: true` is passed and the config contains `lazyConfig` or
 * `lazyPlugin` entries, loading them is postponed until `materializeConfig`
 * is called with the discovered files (the returned `configs` still holds all
 * global ignores so directory discovery matches ESLint). When `files` is
 * passed, only blocks/plugins matching `files` are loaded.
 */
export async function loadConfig(
  path,
  exportName = process.env.LINTRS_CONFIG_EXPORT ?? "default",
  {
    overrideConfig = [],
    basePath,
    files,
    defer = false,
    printConfig = false,
  } = {},
) {
  const entry = resolve(path);
  if (!/\.[cm]?js$/.test(entry)) {
    throw new Error(
      `The compatibility host requires a flat-config module: ${entry}`,
    );
  }
  const root = basePath === undefined ? dirname(entry) : resolve(basePath);
  // The project's ESLint first, then the one beside the config module.
  const require = eslintResolver(
    root === dirname(entry) ? [root] : [root, dirname(entry)],
  );
  const eslintRequire = createRequire(require.resolve("eslint"));
  const FlatConfigArray = configArrayClass(eslintRequire);
  const { builtinRules } = require("eslint/use-at-your-own-risk");
  const module = await import(pathToFileURL(entry).href);
  const imported = module[exportName];
  const ruleFilter = module.ruleFilter;
  if (ruleFilter !== undefined && typeof ruleFilter !== "function")
    throw new Error("ruleFilter must be a function");
  if (imported === undefined)
    throw new Error(`Configuration ${entry} has no export ${exportName}`);
  const raw = typeof imported === "function" ? await imported() : imported;
  const rawEntries = flattenEntries(
    overrideConfig.length === 0 ? raw : [raw, overrideConfig],
  );
  const projects = new WeakMap();

  if (!hasAnyDeferred(rawEntries)) {
    return finalizeLoadedConfig(rawEntries, {
      FlatConfigArray,
      builtinRules,
      root,
      ruleFilter,
      projects,
    });
  }

  const state = {
    rawEntries,
    FlatConfigArray,
    builtinRules,
    root,
    ruleFilter,
    projects,
    loadedPluginCache: new Map(),
  };

  if (defer && files === undefined) {
    // Only global ignores are needed for directory pruning during file discovery.
    const ignoreConfigs = new FlatConfigArray(
      rawEntries.filter(isGlobalIgnoreConfig),
      { basePath: root, baseConfig: [] },
    );
    await ignoreConfigs.normalize();
    return {
      configs: ignoreConfigs,
      root,
      ruleFilter,
      hasDeferred: true,
      [DEFERRED_STATE]: state,
    };
  }

  return materializeConfig({ [DEFERRED_STATE]: state }, files, { printConfig });
}
