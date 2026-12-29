import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { compileFastGlobSource } from "./glob-match.mjs";
import { nativeBinding } from "./native/home.mjs";
import { lazyRuleProxy } from "./rule-filter.mjs";

export const deferredRuleIds = Symbol.for("lintrs.deferredRuleIds");

const META_FIELDS = new Set(["name", "basePath"]);
const EXTERNAL_PATH_REGEX = /^\.\.(?:\/|$)/u;
const UNIVERSAL_PATTERN = /^\*$|^!|\/\*{1,2}$/u;
const MINIMATCH_OPTIONS = { dot: true, allowWindowsEscape: true };
const PREMATCH_FILES = Symbol("lintrs.prematchFiles");
const CLEAR_CONFIG_CACHE = Symbol("lintrs.clearConfigCache");
const MIN_PREMATCH_BATCH = 16;
// Paths the Rust matcher cannot match as minimatch does: NUL separates paths
// in a batch, and `?` matches one UTF-16 unit, so half of a surrogate pair,
// where Rust matches the whole character. They match one by one in JavaScript.
const NEEDS_JS_MATCH = /[\0\ud800-\udfff]/;
const CONFIG_WITH_STATUS_EXTERNAL = Object.freeze({ status: "external" });
const CONFIG_WITH_STATUS_IGNORED = Object.freeze({ status: "ignored" });
const CONFIG_WITH_STATUS_UNCONFIGURED = Object.freeze({
  status: "unconfigured",
});

const MATCH_STATUS_EXTERNAL = -1;
const MATCH_STATUS_IGNORED = -2;
const MATCH_STATUS_UNCONFIGURED = -3;
const MATCH_STATUS_UNKNOWN = -4;

const recordedFileMatches = new WeakMap();
const prematchedFileGroups = new WeakMap();
const lazyOffConfigArrays = new WeakSet();
const lazySelectFilters = new WeakMap();
const internalRuleArrays = new WeakSet();
const validatedRulesObjects = new WeakSet();
const safeFirstRulesObjects = new WeakSet();
const preNormalizedSecondRules = new WeakMap();
const validatedRuleConfigs = new WeakMap();
const eagerPluginRulesCache = new WeakMap();
let validatedRuleCount = 0;

function exactRuleSeverity(val) {
  if (val === 0 || val === "off") return 0;
  if (val === 1 || val === "warn") return 1;
  if (val === 2 || val === "error") return 2;
  return undefined;
}

function getPreNormalizedRules(second) {
  if (second === null || typeof second !== "object" || Array.isArray(second))
    return null;
  const cached = preNormalizedSecondRules.get(second);
  if (cached !== undefined) return cached;
  const proto = Object.getPrototypeOf(second);
  if (proto !== Object.prototype && proto !== null) {
    preNormalizedSecondRules.set(second, null);
    return null;
  }
  if (Object.getOwnPropertySymbols(second).length > 0) {
    preNormalizedSecondRules.set(second, null);
    return null;
  }
  const keys = Object.getOwnPropertyNames(second);
  const entries = [];
  let safeKeys = true;
  for (let i = 0; i < keys.length; i++) {
    const id = keys[i];
    if (id === "__proto__") {
      preNormalizedSecondRules.set(second, null);
      return null;
    }
    if (id in Object.prototype) safeKeys = false;
    const desc = Object.getOwnPropertyDescriptor(second, id);
    if (
      desc === undefined ||
      desc.get !== undefined ||
      desc.set !== undefined ||
      !desc.enumerable
    ) {
      preNormalizedSecondRules.set(second, null);
      return null;
    }
    const raw = desc.value;
    if (typeof raw === "string" || typeof raw === "number") {
      const sev = exactRuleSeverity(raw);
      if (sev === undefined) {
        preNormalizedSecondRules.set(second, null);
        return null;
      }
      entries.push([id, [sev]]);
    } else if (Array.isArray(raw) && raw.length >= 1) {
      const sev = exactRuleSeverity(raw[0]);
      if (sev === undefined || !isFastCloneable(raw)) {
        preNormalizedSecondRules.set(second, null);
        return null;
      }
      const norm = fastClonePlain(raw);
      norm[0] = sev;
      entries.push([id, norm]);
    } else {
      preNormalizedSecondRules.set(second, null);
      return null;
    }
  }
  const info = { entries, safeKeys };
  preNormalizedSecondRules.set(second, info);
  validatedRulesObjects.add(second);
  return info;
}

function isFastCloneable(val, depth = 0) {
  if (val === null) return true;
  const type = typeof val;
  if (type !== "object" && type !== "function" && type !== "symbol")
    return true;
  if (type !== "object" || depth > 16) return false;
  if (Array.isArray(val)) {
    if (Object.keys(val).length !== val.length) return false;
    for (let i = 0; i < val.length; i++) {
      if (!isFastCloneable(val[i], depth + 1)) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Object.getOwnPropertySymbols(val).length > 0) return false;
  const keys = Object.getOwnPropertyNames(val);
  for (let i = 0; i < keys.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(val, keys[i]);
    if (
      desc === undefined ||
      desc.get !== undefined ||
      desc.set !== undefined ||
      !desc.enumerable ||
      !desc.writable ||
      !desc.configurable ||
      !isFastCloneable(desc.value, depth + 1)
    ) {
      return false;
    }
  }
  return true;
}

function fastClonePlain(val) {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) {
    const len = val.length;
    if (len === 1 && (val[0] === null || typeof val[0] !== "object")) {
      return [val[0]];
    }
    const out = new Array(len);
    for (let i = 0; i < len; i++) out[i] = fastClonePlain(val[i]);
    return out;
  }
  const out = Object.getPrototypeOf(val) === null ? Object.create(null) : {};
  const keys = Object.keys(val);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const cloned = fastClonePlain(val[k]);
    if (k === "__proto__") {
      Object.defineProperty(out, k, {
        value: cloned,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } else {
      out[k] = cloned;
    }
  }
  return out;
}

// Rule modules outlive a config (an editor reloads one many times), so the
// merged arrays keying their validated settings must not be kept alive here.
function settingCache(bucket, setting) {
  return typeof setting === "object" ? bucket.byArray : bucket.bySeverity;
}

function cloneCachedRuleConfig(entry) {
  if (entry.fast) {
    return entry.template.length === 1
      ? [entry.template[0]]
      : fastClonePlain(entry.template);
  }
  return structuredClone(entry.template);
}

function lookupAnyRule(ruleId, plugins) {
  if (plugins === null || typeof plugins !== "object" || Array.isArray(plugins))
    return undefined;
  let pluginName;
  let ruleName;
  if (ruleId.includes("/")) {
    const split = ruleId.startsWith("@")
      ? ruleId.lastIndexOf("/")
      : ruleId.indexOf("/");
    pluginName = ruleId.slice(0, split);
    ruleName = ruleId.slice(split + 1);
  } else {
    pluginName = "@";
    ruleName = ruleId;
  }
  const plugin = plugins[pluginName];
  if (plugin === null || typeof plugin !== "object") return undefined;
  const rules = plugin.rules;
  if (rules === null || typeof rules !== "object") return undefined;
  return rules[ruleName];
}

let cachedRegexBinding;
function loadRegexSetBinding() {
  const configured = process.env.LINTRS_IN_PROCESS_BINDING;
  if (configured === "") return null;
  if (cachedRegexBinding !== undefined) return cachedRegexBinding;
  try {
    const candidate =
      configured !== undefined && path.isAbsolute(configured)
        ? configured
        : nativeBinding();
    const mod = createRequire(import.meta.url)(candidate);
    cachedRegexBinding = typeof mod?.createRegexSet === "function" ? mod : null;
  } catch {
    cachedRegexBinding = null;
  }
  return cachedRegexBinding;
}

/**
 * Batch-matches `filePaths` against `configs`'s compiled glob plan in parallel
 * using Rust's `RegexSet` + `rayon` engine when available, populating recorded
 * matches ahead of per-file `getConfigStatus` / `getConfig` / `exportMatchedGroups`
 * calls.
 */
export function prematchFiles(configs, filePaths) {
  if (configs !== null && typeof configs === "object") {
    configs[PREMATCH_FILES]?.(filePaths);
  }
}

export function propertyDescriptor(obj, key) {
  let cur = obj;
  while (cur !== null && cur !== undefined) {
    const desc = Object.getOwnPropertyDescriptor(cur, key);
    if (desc !== undefined) return desc;
    cur = Object.getPrototypeOf(cur);
  }
  return undefined;
}

/**
 * Returns `true` when `ruleId`'s plugin itself exposes `plugin.rules` via an
 * unloaded property getter.
 */
export function hasLazyPluginGetter(ruleId, plugins) {
  if (!ruleId.includes("/")) return false;
  const split = ruleId.startsWith("@")
    ? ruleId.lastIndexOf("/")
    : ruleId.indexOf("/");
  const pluginName = ruleId.slice(0, split);
  if (pluginName === "@") return false;
  const plugin = plugins?.[pluginName];
  if (plugin === null || typeof plugin !== "object") return false;
  let meta = eagerPluginRulesCache.get(plugin);
  if (meta !== undefined && !meta.lazyPlugin) return false;
  const isLazy = propertyDescriptor(plugin, "rules")?.get !== undefined;
  if (!isLazy && meta === undefined) {
    eagerPluginRulesCache.set(plugin, {
      lazyPlugin: false,
      eagerRules: new Set(),
    });
  }
  return isLazy;
}

/**
 * Returns `true` when resolving `ruleId` from `plugins` would invoke a lazy
 * property getter on `plugin.rules` or `plugin.rules[ruleName]`. Uses
 * `Object.getOwnPropertyDescriptor` so getters are never triggered.
 */
export function hasLazyRuleGetter(ruleId, plugins) {
  if (!ruleId.includes("/")) return false;
  const split = ruleId.startsWith("@")
    ? ruleId.lastIndexOf("/")
    : ruleId.indexOf("/");
  const pluginName = ruleId.slice(0, split);
  if (pluginName === "@") return false;
  const plugin = plugins?.[pluginName];
  if (plugin === null || typeof plugin !== "object") return false;
  const ruleName = ruleId.slice(split + 1);
  let meta = eagerPluginRulesCache.get(plugin);
  if (meta !== undefined && !meta.lazyPlugin && meta.eagerRules.has(ruleName)) {
    return false;
  }
  const rulesDesc = propertyDescriptor(plugin, "rules");
  if (rulesDesc === undefined) return false;
  if (rulesDesc.get !== undefined) return true;
  if (meta === undefined) {
    meta = { lazyPlugin: false, eagerRules: new Set() };
    eagerPluginRulesCache.set(plugin, meta);
  }
  const rules = rulesDesc.value;
  if (rules === null || typeof rules !== "object") return false;
  const ruleLazy = propertyDescriptor(rules, ruleName)?.get !== undefined;
  if (!ruleLazy) meta.eagerRules.add(ruleName);
  return ruleLazy;
}

function lookupPluginRule(ruleId, plugins) {
  if (!ruleId.includes("/")) return undefined;
  const split = ruleId.startsWith("@")
    ? ruleId.lastIndexOf("/")
    : ruleId.indexOf("/");
  const pluginName = ruleId.slice(0, split);
  if (pluginName === "@") return undefined;
  return plugins?.[pluginName]?.rules?.[ruleId.slice(split + 1)];
}

function fastNumericSeverity(severity) {
  if (severity === 0 || severity === 1 || severity === 2) return severity;
  if (typeof severity === "string") {
    const lower = severity.toLowerCase();
    if (lower === "off") return 0;
    if (lower === "warn") return 1;
    if (lower === "error") return 2;
  }
  return undefined;
}

/**
 * Opts `configs` into skipping lazy plugin/rule getters for disabled (`"off"`
 * / `0`) rules during `finalizeConfig`. Kept off by default so standalone
 * `FlatConfigArray` consumers and `--print-config` materialize `defaultOptions`
 * on disabled rules identically to ESLint.
 */
export function enableLazyOffRules(configs) {
  if (configs !== null && typeof configs === "object") {
    lazyOffConfigArrays.add(configs);
  }
  return configs;
}

/**
 * Attaches the active run's `selectRule` filter (`--quiet` / `ruleFilter`) and
 * inline-configured rule IDs so `finalizeConfig` also skips invoking lazy
 * plugin getters and compiling AJV schemas for rules excluded by the run.
 */
export function setLazySelectRule(configs, selectRule, inlineRuleIds) {
  if (configs === null || typeof configs !== "object") return configs;
  const inlineKey =
    inlineRuleIds === undefined || inlineRuleIds.size === 0
      ? ""
      : [...inlineRuleIds].sort().join("\0");
  const prev = lazySelectFilters.get(configs);
  if (prev !== undefined) {
    if (prev.selectRule === selectRule && prev.inlineKey === inlineKey) {
      return configs;
    }
    configs[CLEAR_CONFIG_CACHE]?.();
  }
  if (selectRule === undefined) {
    lazySelectFilters.delete(configs);
  } else {
    lazySelectFilters.set(configs, {
      selectRule,
      inlineRuleIds,
      inlineKey,
      memo: new Map(),
    });
  }
  return configs;
}

/** Copies lintrs-internal `ConfigArray` flags (such as lazy `"off"` rules) onto a scoped clone. */
export function copyConfigArrayOptions(from, to) {
  if (lazyOffConfigArrays.has(from)) lazyOffConfigArrays.add(to);
  const filter = lazySelectFilters.get(from);
  if (filter !== undefined) {
    lazySelectFilters.set(to, {
      selectRule: filter.selectRule,
      inlineRuleIds: filter.inlineRuleIds,
      inlineKey: filter.inlineKey,
      memo: filter.memo,
    });
  }
  return to;
}

/**
 * Exports compact matched-config index groups already computed on `configs`
 * for `files`, so worker threads with the same scoped `ConfigArray` skip
 * compiling globs and re-matching files.
 */
export function exportMatchedGroups(configs, files) {
  const recorded = recordedFileMatches.get(configs);
  if (recorded === undefined || files.length === 0) return undefined;
  const groups = [];
  const groupIds = new Map();
  const groupByFile = new Int32Array(files.length);
  let hits = 0;
  for (let i = 0; i < files.length; i++) {
    const match = recorded.get(files[i]);
    if (match === undefined) {
      groupByFile[i] = MATCH_STATUS_UNKNOWN;
    } else if (typeof match === "number") {
      groupByFile[i] = match;
      hits++;
    } else {
      const key = match.join(",");
      let id = groupIds.get(key);
      if (id === undefined) {
        id = groups.length;
        groupIds.set(key, id);
        groups.push(match);
      }
      groupByFile[i] = id;
      hits++;
    }
  }
  if (hits === 0) return undefined;
  return { configLength: configs.length, groups, groupByFile };
}

/**
 * Attaches pre-matched config index groups exported by `exportMatchedGroups`
 * to a worker's `configs` instance.
 */
export function applyMatchedGroups(configs, files, snapshot) {
  if (
    snapshot === undefined ||
    configs === null ||
    typeof configs !== "object" ||
    configs.length !== snapshot.configLength ||
    files.length !== snapshot.groupByFile.length
  ) {
    return;
  }
  const byFile = new Map();
  const { groupByFile } = snapshot;
  for (let i = 0; i < files.length; i++) {
    const code = groupByFile[i];
    if (code !== MATCH_STATUS_UNKNOWN) byFile.set(files[i], code);
  }
  prematchedFileGroups.set(configs, { groups: snapshot.groups, byFile });
}

/**
 * Narrows `scopedIndices` and `snapshot` to only the config entries that
 * actually matched at least one file when every file's match status is known,
 * so workers neither scan unused config entries nor load their plugin rules.
 */
export function compactWorkerGroups(scopedIndices, snapshot) {
  if (snapshot === undefined) {
    return { keptIndices: undefined, prematchedGroups: undefined };
  }
  const { groups, groupByFile, configLength } = snapshot;
  for (let i = 0; i < groupByFile.length; i++) {
    if (groupByFile[i] === MATCH_STATUS_UNKNOWN) {
      return {
        keptIndices:
          scopedIndices ??
          Int32Array.from({ length: configLength }, (_, idx) => idx),
        prematchedGroups: snapshot,
      };
    }
  }
  const usedSet = new Set();
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g];
    for (let i = 0; i < group.length; i++) usedSet.add(group[i]);
  }
  const usedSorted = [...usedSet].sort((a, b) => a - b);
  const remap = new Int32Array(configLength).fill(-1);
  const keptIndices = new Int32Array(usedSorted.length);
  for (let i = 0; i < usedSorted.length; i++) {
    const scopedIdx = usedSorted[i];
    remap[scopedIdx] = i;
    keptIndices[i] =
      scopedIndices !== undefined ? scopedIndices[scopedIdx] : scopedIdx;
  }
  const remappedGroups = groups.map(group => group.map(idx => remap[idx]));
  return {
    keptIndices,
    prematchedGroups: {
      configLength: keptIndices.length,
      groups: remappedGroups,
      groupByFile,
    },
  };
}

function internals(eslintRequire) {
  try {
    const { ConfigArray, ConfigArraySymbol } = eslintRequire(
      "@eslint/config-array",
    );
    const { flatConfigSchema } = eslintRequire(
      "./config/flat-config-schema.js",
    );
    if (
      typeof ConfigArray === "function" &&
      typeof ConfigArraySymbol?.schema === "symbol" &&
      typeof ConfigArraySymbol?.finalizeConfig === "symbol" &&
      typeof flatConfigSchema?.rules?.merge === "function"
    ) {
      let Minimatch;
      let version;
      try {
        const entry = eslintRequire.resolve("@eslint/config-array");
        ({ Minimatch } = createRequire(entry)("minimatch"));
        version = packageVersion(entry, "@eslint/config-array");
      } catch {}
      return {
        ConfigArray,
        ConfigArraySymbol,
        flatConfigSchema,
        Minimatch,
        version,
      };
    }
  } catch {}
  return undefined;
}

/** The version of the package `name` that contains the file `entry`. */
function packageVersion(entry, name) {
  for (let dir = path.dirname(entry); ; dir = path.dirname(dir)) {
    try {
      const manifest = JSON.parse(
        readFileSync(path.join(dir, "package.json"), "utf8"),
      );
      if (manifest.name === name) return manifest.version;
    } catch {}
    if (path.dirname(dir) === dir) return undefined;
  }
}

function toRelativePath(fileOrDirPath, namespacedBasePath) {
  const fullPath = path.resolve(namespacedBasePath, fileOrDirPath);
  const namespacedFullPath = path.toNamespacedPath(fullPath);
  const relativePath = path.relative(namespacedBasePath, namespacedFullPath);
  return path.sep === "/"
    ? relativePath
    : relativePath.replaceAll(path.sep, "/");
}

function isUniversalElement(element) {
  if (Array.isArray(element))
    return element.every(
      pattern => typeof pattern === "string" && UNIVERSAL_PATTERN.test(pattern),
    );
  return typeof element === "string" && UNIVERSAL_PATTERN.test(element);
}

function isGlobalIgnoreConfig(config) {
  if (!config.ignores || config.files) return false;
  let nonMeta = 0;
  for (const key of Object.keys(config)) {
    if (!META_FIELDS.has(key)) {
      nonMeta++;
      if (nonMeta > 1) return false;
    }
  }
  return nonMeta === 1;
}

/**
 * ESLint's FlatConfigArray, retaining normalized rule options between config
 * layers instead of deep-copying every accumulated rule at each one, and
 * compiling/deduplicating glob matchers across config entries. Relies on
 * ESLint internals; when the consumer's ESLint lacks them, returns the stock
 * class unchanged.
 */
export function configArrayClass(eslintRequire) {
  const { FlatConfigArray } = eslintRequire("./config/flat-config-array.js");
  const found = internals(eslintRequire);
  if (found === undefined) return FlatConfigArray;
  const {
    ConfigArray,
    ConfigArraySymbol,
    flatConfigSchema,
    Minimatch,
    version,
  } = found;
  const rulesSchema = flatConfigSchema.rules;

  // The fast matcher mirrors @eslint/config-array 0.21's matching (e.g. its
  // universal-pattern rule, which 0.19 lacks `^!` in); other versions keep
  // the stock matching.
  const canFastMatch =
    /^0\.21\./u.test(version ?? "") &&
    typeof Minimatch === "function" &&
    typeof ConfigArraySymbol?.configCache === "symbol" &&
    typeof ConfigArraySymbol?.isNormalized === "symbol";

  const positiveMatchers = new Map();
  const negatedMatchers = new Map();

  function makeLazyRegexMatcher(source) {
    let re;
    const fn = target => {
      re ??= new RegExp(source, "s");
      return re.test(target);
    };
    if (source.isWellFormed() && !source.includes("\0")) {
      fn.regexSource = source;
    }
    return fn;
  }

  function matcherFor(pattern, flipNegate) {
    const cache = flipNegate ? negatedMatchers : positiveMatchers;
    let fn = cache.get(pattern);
    if (fn !== undefined) return fn;
    if (flipNegate) {
      if (pattern.startsWith("!") && !pattern.startsWith("!!")) {
        const src = compileFastGlobSource(pattern.slice(1));
        if (src !== null) {
          fn = makeLazyRegexMatcher(src);
          cache.set(pattern, fn);
          return fn;
        }
      }
      const mm = new Minimatch(pattern, {
        ...MINIMATCH_OPTIONS,
        flipNegate: true,
      });
      fn = target => mm.match(target);
    } else {
      const src = compileFastGlobSource(pattern);
      if (src !== null) {
        fn = makeLazyRegexMatcher(src);
      } else {
        const mm = new Minimatch(pattern, MINIMATCH_OPTIONS);
        fn = target => mm.match(target);
      }
    }
    cache.set(pattern, fn);
    return fn;
  }

  const compiledPlans = new WeakMap();

  function compilePlan(array) {
    const patternIds = new Map();
    const matchers = [];
    const fnIds = new Map();
    const fnMatchers = [];
    const intern = (pattern, flipNegate) => {
      const key = flipNegate ? `\0!${pattern}` : pattern;
      let id = patternIds.get(key);
      if (id === undefined) {
        id = matchers.length;
        patternIds.set(key, id);
        matchers.push(matcherFor(pattern, flipNegate));
      }
      return id;
    };
    const internFn = fn => {
      let id = fnIds.get(fn);
      if (id === undefined) {
        id = fnMatchers.length;
        fnIds.set(fn, id);
        fnMatchers.push(fn);
      }
      return -id - 1;
    };

    const compileFilePattern = pattern => {
      if (typeof pattern === "string") return intern(pattern, false);
      if (typeof pattern === "function") return internFn(pattern);
      throw new TypeError(`Unexpected matcher type ${pattern}.`);
    };

    const compileFileList = list => {
      const items = [];
      const seen = new Set();
      for (let i = 0; i < list.length; i++) {
        const element = list[i];
        if (Array.isArray(element)) {
          const group = [];
          for (let j = 0; j < element.length; j++) {
            const id = compileFilePattern(element[j]);
            if (!group.includes(id)) group.push(id);
          }
          const key = group.length === 1 ? group[0] : `g:${group.join(",")}`;
          if (seen.has(key)) continue;
          seen.add(key);
          items.push(group.length === 1 ? group[0] : group);
        } else {
          const id = compileFilePattern(element);
          if (seen.has(id)) continue;
          seen.add(id);
          items.push(id);
        }
      }
      let commonFnId = -1;
      let commonPatternId = -1;
      if (items.length >= 2) {
        const first = items[0];
        const firstParts = Array.isArray(first) ? first : [first];
        for (const candidate of firstParts) {
          const sharedWithoutPriorFn = items.every(item => {
            if (!Array.isArray(item)) return item === candidate;
            const idx = item.indexOf(candidate);
            if (idx === -1) return false;
            for (let k = 0; k < idx; k++) {
              if (item[k] < 0) return false;
            }
            return true;
          });
          if (!sharedWithoutPriorFn) continue;
          if (candidate < 0) {
            if (commonFnId === -1) commonFnId = -candidate - 1;
          } else if (commonPatternId === -1) {
            commonPatternId = candidate;
          }
        }
      }
      return { items, commonFnId, commonPatternId };
    };

    const compileIgnoreList = list => {
      const items = [];
      for (const matcher of list) {
        if (typeof matcher === "function") {
          items.push({ kind: 2, id: -internFn(matcher) - 1 });
        } else if (typeof matcher === "string") {
          if (matcher.startsWith("!")) {
            items.push({ kind: 1, id: intern(matcher, true) });
          } else {
            items.push({ kind: 0, id: intern(matcher, false) });
          }
        }
      }
      return items;
    };

    const namespacedBasePath = path.toNamespacedPath(array.basePath);
    const posixFastPrefix =
      path.sep === "/" &&
      path.isAbsolute(namespacedBasePath) &&
      !namespacedBasePath.includes("/.") &&
      !namespacedBasePath.includes("//")
        ? namespacedBasePath.endsWith("/")
          ? namespacedBasePath
          : `${namespacedBasePath}/`
        : null;

    const globalIgnores = [];
    const entries = new Array(array.length);

    // Track deduplicated root-level positive global ignores between negations/functions.
    let currentPosBlock = null;
    let currentPosSeen = null;

    for (let i = 0; i < array.length; i++) {
      const config = array[i];
      const globalIgnore = isGlobalIgnoreConfig(config);
      if (globalIgnore) {
        const compiled = compileIgnoreList(config.ignores);
        const isSimpleRootPos =
          config.basePath === undefined &&
          compiled.every(item => item.kind === 0);
        if (isSimpleRootPos) {
          if (currentPosBlock === null) {
            currentPosBlock = { basePath: undefined, items: [] };
            currentPosSeen = new Set();
            globalIgnores.push(currentPosBlock);
          }
          for (const item of compiled) {
            if (!currentPosSeen.has(item.id)) {
              currentPosSeen.add(item.id);
              currentPosBlock.items.push(item);
            }
          }
        } else {
          currentPosBlock = null;
          currentPosSeen = null;
          globalIgnores.push({
            basePath: config.basePath,
            items: compiled,
          });
        }
        entries[i] = { isGlobalIgnore: true };
        continue;
      }

      const ignores = config.ignores ? compileIgnoreList(config.ignores) : null;
      if (!config.files) {
        entries[i] = {
          isGlobalIgnore: false,
          basePath: config.basePath,
          hasFiles: false,
          ignores,
        };
        continue;
      }

      const nonUniversalRaw = [];
      const universalRaw = [];
      for (const element of config.files) {
        if (isUniversalElement(element)) universalRaw.push(element);
        else nonUniversalRaw.push(element);
      }

      entries[i] = {
        isGlobalIgnore: false,
        basePath: config.basePath,
        hasFiles: true,
        ignores,
        nonUniversal:
          nonUniversalRaw.length > 0 ? compileFileList(nonUniversalRaw) : null,
        universal:
          universalRaw.length > 0 ? compileFileList(universalRaw) : null,
      };
    }

    const regexSources = [];
    const regexToMatcherIdList = [];
    const fallbackIdsList = [];
    const baseMemoTemplate = new Int8Array(matchers.length);
    for (let id = 0; id < matchers.length; id++) {
      const src = matchers[id].regexSource;
      if (src !== undefined) {
        regexToMatcherIdList.push(id);
        regexSources.push(src);
        baseMemoTemplate[id] = 0;
      } else {
        fallbackIdsList.push(id);
        baseMemoTemplate[id] = -1;
      }
    }

    // Inverted index from positive regex-backed pattern ID -> config entry indices,
    // plus `alwaysCheckEntries` for unconditional / universal / custom-basePath /
    // Minimatch-fallback entries, so batch matching only visits entries that can
    // actually match a file's sparse RegexSet hits.
    const alwaysCheckList = [];
    const entriesByPatternId = Array.from(
      { length: matchers.length },
      () => [],
    );
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (entry.isGlobalIgnore) continue;
      if (
        !entry.hasFiles ||
        entry.basePath !== undefined ||
        entry.universal !== null ||
        entry.nonUniversal === null
      ) {
        alwaysCheckList.push(index);
        continue;
      }
      let needsAlways = false;
      const triggerIds = [];
      for (const item of entry.nonUniversal.items) {
        const lead = typeof item === "number" ? item : item[0];
        if (lead === undefined || lead < 0 || baseMemoTemplate[lead] === -1) {
          needsAlways = true;
          break;
        }
        if (!triggerIds.includes(lead)) triggerIds.push(lead);
      }
      if (needsAlways) {
        alwaysCheckList.push(index);
      } else {
        for (const patId of triggerIds) {
          entriesByPatternId[patId].push(index);
        }
      }
    }

    let simpleRootGlobalIgnoreMask = null;
    if (
      globalIgnores.length === 1 &&
      globalIgnores[0].basePath === undefined &&
      globalIgnores[0].items.every(
        item => item.kind === 0 && baseMemoTemplate[item.id] === 0,
      )
    ) {
      simpleRootGlobalIgnoreMask = new Uint8Array(matchers.length);
      for (const item of globalIgnores[0].items) {
        simpleRootGlobalIgnoreMask[item.id] = 1;
      }
    }

    const hasGlobalIgnoreFn = globalIgnores.some(block =>
      block.items.some(item => item.kind === 2),
    );

    const plan = {
      namespacedBasePath,
      posixFastPrefix,
      matchers,
      memo: new Int8Array(matchers.length),
      fnMatchers,
      fnMemo: new Int8Array(fnMatchers.length),
      inCall: false,
      globalIgnores,
      hasGlobalIgnoreFn,
      entries,
      directoryMatches: new Map(),
      regexSources,
      regexToMatcherId: Int32Array.from(regexToMatcherIdList),
      fallbackIds: Int32Array.from(fallbackIdsList),
      baseMemoTemplate,
      alwaysCheckEntries: Int32Array.from(alwaysCheckList),
      entriesByPatternId,
      simpleRootGlobalIgnoreMask,
      nativeRegexSet: undefined,
    };
    compiledPlans.set(array, plan);
    return plan;
  }

  function ensureNativeRegexSet(plan) {
    if (plan.nativeRegexSet !== undefined) return plan.nativeRegexSet;
    if (plan.regexSources.length === 0) {
      plan.nativeRegexSet = null;
      return null;
    }
    const binding = loadRegexSetBinding();
    if (binding === null) {
      plan.nativeRegexSet = null;
      return null;
    }
    try {
      plan.nativeRegexSet = binding.createRegexSet(
        plan.regexSources.length,
        plan.regexSources.join("\0"),
      );
    } catch {
      plan.nativeRegexSet = null;
    }
    return plan.nativeRegexSet;
  }

  function fastRelative(filePath, plan) {
    const prefix = plan.posixFastPrefix;
    if (
      prefix !== null &&
      filePath.startsWith(prefix) &&
      !filePath.includes("//") &&
      !filePath.includes("/..") &&
      !filePath.includes("/./") &&
      !filePath.endsWith("/.") &&
      !filePath.endsWith("/")
    ) {
      return filePath.slice(prefix.length);
    }
    return toRelativePath(filePath, plan.namespacedBasePath);
  }

  function evalPattern(id, relPath, matchers, memo) {
    if (memo !== null) {
      const cached = memo[id];
      if (cached !== -1) return cached === 1;
      const result = matchers[id](relPath);
      memo[id] = result ? 1 : 0;
      return result;
    }
    return matchers[id](relPath);
  }

  function evalFn(id, filePath, fnMatchers, fnMemo) {
    if (fnMemo !== null) {
      const cached = fnMemo[id];
      if (cached !== -1) return cached === 1;
      const result = Boolean(fnMatchers[id](filePath));
      fnMemo[id] = result ? 1 : 0;
      return result;
    }
    return Boolean(fnMatchers[id](filePath));
  }

  function evalIgnoreChain(
    items,
    filePath,
    relPath,
    matchers,
    memo,
    fnMatchers,
    fnMemo,
    initial,
  ) {
    let ignored = initial;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!ignored) {
        if (item.kind === 0) {
          if (evalPattern(item.id, relPath, matchers, memo)) ignored = true;
        } else if (item.kind === 2) {
          if (evalFn(item.id, filePath, fnMatchers, fnMemo)) ignored = true;
        }
      } else if (item.kind === 1) {
        if (evalPattern(item.id, relPath, matchers, memo)) ignored = false;
      }
    }
    return ignored;
  }

  function evalGlobalIgnores(
    globalIgnores,
    filePath,
    relativeFilePath,
    plan,
    memo,
    fnMemo,
  ) {
    let shouldIgnore = false;
    const trailingSlash = relativeFilePath.endsWith("/");
    for (let i = 0; i < globalIgnores.length; i++) {
      const block = globalIgnores[i];
      let rel = relativeFilePath;
      let blockMemo = memo;
      if (block.basePath !== undefined) {
        rel = toRelativePath(
          path.resolve(plan.namespacedBasePath, relativeFilePath),
          block.basePath,
        );
        if (rel === "" || EXTERNAL_PATH_REGEX.test(rel)) continue;
        if (trailingSlash) rel += "/";
        blockMemo = null;
      }
      shouldIgnore = evalIgnoreChain(
        block.items,
        filePath,
        rel,
        plan.matchers,
        blockMemo,
        plan.fnMatchers,
        fnMemo,
        shouldIgnore,
      );
    }
    return shouldIgnore;
  }

  function matchesFileList(
    compiled,
    filePath,
    relPath,
    matchers,
    memo,
    fnMatchers,
    fnMemo,
  ) {
    if (
      compiled.commonFnId >= 0 &&
      fnMemo !== null &&
      fnMemo[compiled.commonFnId] === 0
    ) {
      return false;
    }
    if (
      compiled.commonPatternId >= 0 &&
      memo !== null &&
      memo[compiled.commonPatternId] === 0
    ) {
      return false;
    }
    const list = compiled.items;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (typeof item === "number") {
        const matched =
          item >= 0
            ? evalPattern(item, relPath, matchers, memo)
            : evalFn(-item - 1, filePath, fnMatchers, fnMemo);
        if (matched) return true;
      } else {
        // AND group
        let all = true;
        for (let j = 0; j < item.length; j++) {
          const part = item[j];
          const matched =
            part >= 0
              ? evalPattern(part, relPath, matchers, memo)
              : evalFn(-part - 1, filePath, fnMatchers, fnMemo);
          if (!matched) {
            all = false;
            break;
          }
        }
        if (all) return true;
      }
    }
    return false;
  }

  return class extends FlatConfigArray {
    constructor(...args) {
      super(...args);
      const accumulated = new WeakSet();
      const baseLanguageOptions = flatConfigSchema.languageOptions;
      const disabledLintrsProjects = Symbol.for(
        "lintrs.disabledLintrsProjects",
      );
      const disabledTypeChecking = Symbol.for("lintrs.disabledTypeChecking");
      const hadTypeChecking = po =>
        Boolean(
          po?.projectService ||
          po?.project ||
          po?.lintrsProjects ||
          po?.programs ||
          po?.[disabledTypeChecking] === true,
        );
      this[ConfigArraySymbol.schema] = new ConfigArray([], {
        schema: {
          ...flatConfigSchema,
          languageOptions:
            baseLanguageOptions === undefined
              ? undefined
              : {
                  ...baseLanguageOptions,
                  merge(first, second) {
                    const merged = baseLanguageOptions.merge(first, second);
                    const firstPo = first?.parserOptions;
                    const secondPo = second?.parserOptions;
                    const inheritedFallback = firstPo?.[disabledLintrsProjects];
                    const inheritedDisabled =
                      firstPo?.[disabledTypeChecking] === true;
                    if (
                      secondPo === null ||
                      typeof secondPo !== "object" ||
                      merged?.parserOptions === undefined
                    ) {
                      const carryProjects =
                        inheritedFallback !== undefined &&
                        merged?.parserOptions !== undefined &&
                        merged.parserOptions.lintrsProjects === undefined &&
                        merged.parserOptions[disabledLintrsProjects] ===
                          undefined;
                      const carryDisabled =
                        inheritedDisabled &&
                        merged?.parserOptions !== undefined &&
                        !hadTypeChecking(merged.parserOptions);
                      if (carryProjects || carryDisabled) {
                        return {
                          ...merged,
                          parserOptions: {
                            ...merged.parserOptions,
                            ...(carryProjects
                              ? { [disabledLintrsProjects]: inheritedFallback }
                              : {}),
                            ...(carryDisabled
                              ? { [disabledTypeChecking]: true }
                              : {}),
                          },
                        };
                      }
                      return merged;
                    }
                    const explicitClearProjects =
                      secondPo.lintrsProjects === null ||
                      secondPo.lintrsProjects === false;
                    const reenabledTypeChecking = Boolean(
                      secondPo.projectService ||
                      secondPo.project ||
                      secondPo.lintrsProjects ||
                      secondPo.programs,
                    );
                    let clearedProjects = explicitClearProjects;
                    let clearedPrograms =
                      secondPo.programs === null || secondPo.programs === false;
                    // Support `tseslint.configs.disableTypeChecked` (`{ program: null, project: false, projectService: false }`)
                    // clearing inherited `lintrsProjects` / `programs` from earlier typed configs,
                    // while retaining `disabledLintrsProjects` / `disabledTypeChecking` (enumerable symbols so `{ ...parserOptions }`
                    // inside ESLint's `normalizeLanguageOptions` preserves them) for syntax-only native Rust rules.
                    const disablesTypeChecking =
                      secondPo.program === null ||
                      (secondPo.project === false &&
                        secondPo.projectService === false);
                    let fallbackProjects =
                      explicitClearProjects ||
                      secondPo.lintrsProjects !== undefined
                        ? undefined
                        : inheritedFallback;
                    let fallbackDisabled =
                      explicitClearProjects || reenabledTypeChecking
                        ? false
                        : inheritedDisabled;
                    if (disablesTypeChecking && firstPo !== undefined) {
                      if (!("lintrsProjects" in secondPo)) {
                        clearedProjects = true;
                        if (!explicitClearProjects) {
                          if (Array.isArray(firstPo.lintrsProjects)) {
                            fallbackProjects = firstPo.lintrsProjects;
                          }
                          if (hadTypeChecking(firstPo)) {
                            fallbackDisabled = true;
                          }
                        }
                      }
                      if (!("programs" in secondPo)) clearedPrograms = true;
                    }
                    const dropInheritedFallback =
                      (explicitClearProjects ||
                        secondPo.lintrsProjects !== undefined) &&
                      merged.parserOptions[disabledLintrsProjects] !==
                        undefined;
                    const dropInheritedDisabled =
                      (explicitClearProjects || reenabledTypeChecking) &&
                      merged.parserOptions[disabledTypeChecking] !== undefined;
                    if (
                      !clearedProjects &&
                      !clearedPrograms &&
                      fallbackProjects === undefined &&
                      !fallbackDisabled &&
                      !dropInheritedFallback &&
                      !dropInheritedDisabled
                    )
                      return merged;
                    const nextPo = { ...merged.parserOptions };
                    if (clearedProjects) delete nextPo.lintrsProjects;
                    if (clearedPrograms) delete nextPo.programs;
                    if (dropInheritedFallback)
                      delete nextPo[disabledLintrsProjects];
                    if (dropInheritedDisabled)
                      delete nextPo[disabledTypeChecking];
                    if (
                      fallbackProjects !== undefined &&
                      nextPo.lintrsProjects === undefined
                    ) {
                      nextPo[disabledLintrsProjects] = fallbackProjects;
                    }
                    if (
                      fallbackDisabled &&
                      !hadTypeChecking({
                        ...nextPo,
                        [disabledTypeChecking]: false,
                      })
                    ) {
                      nextPo[disabledTypeChecking] = true;
                    }
                    return { ...merged, parserOptions: nextPo };
                  },
                },
          rules: {
            ...rulesSchema,
            validate(value) {
              if (validatedRulesObjects.has(value)) return;
              if (getPreNormalizedRules(value) !== null) return;
              rulesSchema.validate(value);
            },
            merge(first, second) {
              if (second === undefined) return first;
              if (first === undefined && accumulated.has(second)) return second;
              const fastSecond = getPreNormalizedRules(second);
              if (
                fastSecond !== null &&
                (first === undefined || safeFirstRulesObjects.has(first))
              ) {
                const result = first === undefined ? {} : { ...first };
                const { entries } = fastSecond;
                for (let i = 0; i < entries.length; i++) {
                  const [id, template] = entries[i];
                  let arr;
                  const prev = first !== undefined ? first[id] : undefined;
                  if (
                    template.length === 1 &&
                    Array.isArray(prev) &&
                    prev.length > 1 &&
                    Object.hasOwn(first, id)
                  ) {
                    arr = new Array(prev.length);
                    arr[0] = template[0];
                    for (let j = 1; j < prev.length; j++) {
                      arr[j] = fastClonePlain(prev[j]);
                    }
                  } else if (template.length === 1) {
                    arr = [template[0]];
                  } else {
                    arr = fastClonePlain(template);
                  }
                  internalRuleArrays.add(arr);
                  result[id] = arr;
                }
                accumulated.add(result);
                validatedRulesObjects.add(result);
                if (fastSecond.safeKeys) safeFirstRulesObjects.add(result);
                return result;
              }
              let overlaps;
              if (first !== undefined) {
                const keys = Object.keys(first);
                for (let i = 0; i < keys.length; i++) {
                  const id = keys[i];
                  if (id in second) {
                    overlaps ??= {};
                    if (id === "__proto__") {
                      Object.defineProperty(overlaps, id, {
                        value: first[id],
                        writable: true,
                        enumerable: true,
                        configurable: true,
                      });
                    } else {
                      overlaps[id] = first[id];
                    }
                  }
                }
              }
              const incoming = rulesSchema.merge(overlaps ?? {}, second);
              const incomingKeys = Object.keys(incoming);
              for (let i = 0; i < incomingKeys.length; i++) {
                const val = incoming[incomingKeys[i]];
                if (Array.isArray(val)) internalRuleArrays.add(val);
              }
              const result =
                first === undefined ? incoming : { ...first, ...incoming };
              accumulated.add(result);
              validatedRulesObjects.add(result);
              return result;
            },
          },
        },
      })[ConfigArraySymbol.schema];
    }

    #mergePrefixCache = new Map();

    [CLEAR_CONFIG_CACHE]() {
      this[ConfigArraySymbol.configCache]?.clear();
      this.#mergePrefixCache.clear();
    }

    [ConfigArraySymbol.finalizeConfig](config) {
      // ESLint applies default options in place; each final config needs its own copy.
      if (
        config.rules &&
        typeof config.rules === "object" &&
        !Array.isArray(config.rules)
      ) {
        const lazyMode = lazyOffConfigArrays.has(this);
        const lazyFilter = lazyMode ? lazySelectFilters.get(this) : undefined;
        const ruleEntries = Object.entries(config.rules);
        let allValidSeverities =
          typeof config.language === "string" &&
          config.plugins !== null &&
          typeof config.plugins === "object" &&
          !Array.isArray(config.plugins);
        if (allValidSeverities) {
          for (let i = 0; i < ruleEntries.length; i++) {
            const [ruleId, rawSetting] = ruleEntries[i];
            if (ruleId === "__proto__") continue;
            if (
              typeof rawSetting !== "string" &&
              typeof rawSetting !== "number" &&
              !Array.isArray(rawSetting)
            ) {
              allValidSeverities = false;
              break;
            }
            const sev = Array.isArray(rawSetting) ? rawSetting[0] : rawSetting;
            if (fastNumericSeverity(sev) === undefined) {
              allValidSeverities = false;
              break;
            }
          }
        }

        if (!allValidSeverities) {
          config.rules = rulesSchema.merge({}, config.rules);
          return super[ConfigArraySymbol.finalizeConfig](config);
        }

        const keptRaw = {};
        let keptCount = 0;
        let extraRules;
        let deferredSet;
        const pendingToCache = [];

        for (let i = 0; i < ruleEntries.length; i++) {
          const [ruleId, rawSetting] = ruleEntries[i];
          if (ruleId === "__proto__") continue;
          const severity = Array.isArray(rawSetting)
            ? rawSetting[0]
            : rawSetting;
          const numSeverity = fastNumericSeverity(severity);
          if (numSeverity === 0) {
            if (lazyMode && hasLazyRuleGetter(ruleId, config.plugins)) {
              extraRules ??= Object.create(null);
              extraRules[ruleId] = Array.isArray(rawSetting)
                ? [0, ...rawSetting.slice(1)]
                : [0];
              continue;
            }
            const noExtraOptions =
              rawSetting === 0 ||
              rawSetting === "off" ||
              (internalRuleArrays.has(rawSetting) && rawSetting.length === 1);
            if (
              noExtraOptions &&
              validatedRuleCount > 0 &&
              !hasLazyPluginGetter(ruleId, config.plugins)
            ) {
              const rule = lookupAnyRule(ruleId, config.plugins);
              if (rule?.meta?.defaultOptions === undefined) {
                extraRules ??= Object.create(null);
                extraRules[ruleId] = [0];
                continue;
              }
            }
          } else if (
            lazyFilter !== undefined &&
            !lazyFilter.inlineRuleIds?.has(ruleId) &&
            hasLazyRuleGetter(ruleId, config.plugins)
          ) {
            const memoKey = `${numSeverity}:${ruleId}`;
            let keep = lazyFilter.memo.get(memoKey);
            if (keep === undefined) {
              keep = Boolean(
                lazyFilter.selectRule({
                  ruleId,
                  severity: numSeverity,
                  rule: lazyRuleProxy(() =>
                    lookupPluginRule(ruleId, config.plugins),
                  ),
                }),
              );
              lazyFilter.memo.set(memoKey, keep);
            }
            if (!keep) {
              extraRules ??= Object.create(null);
              extraRules[ruleId] = Array.isArray(rawSetting)
                ? [numSeverity, ...rawSetting.slice(1)]
                : [numSeverity];
              deferredSet ??= new Set();
              deferredSet.add(ruleId);
              continue;
            }
          }

          const cacheableSetting =
            typeof rawSetting === "string" ||
            typeof rawSetting === "number" ||
            internalRuleArrays.has(rawSetting);
          if (
            cacheableSetting &&
            validatedRuleCount > 0 &&
            !hasLazyPluginGetter(ruleId, config.plugins)
          ) {
            const rule = lookupAnyRule(ruleId, config.plugins);
            if (
              (typeof rule === "object" && rule !== null) ||
              typeof rule === "function"
            ) {
              const bucket = validatedRuleConfigs.get(rule);
              if (
                bucket !== undefined &&
                bucket.schema === rule.meta?.schema &&
                bucket.defaultOptions === rule.meta?.defaultOptions
              ) {
                const hit = settingCache(bucket, rawSetting).get(rawSetting);
                if (hit !== undefined) {
                  extraRules ??= Object.create(null);
                  extraRules[ruleId] = cloneCachedRuleConfig(hit);
                  continue;
                }
              }
            }
          }

          keptRaw[ruleId] = rawSetting;
          keptCount++;
          if (cacheableSetting) pendingToCache.push([ruleId, rawSetting]);
        }

        config.rules = keptCount > 0 ? rulesSchema.merge({}, keptRaw) : {};
        const finalized = super[ConfigArraySymbol.finalizeConfig](config);

        for (let i = 0; i < pendingToCache.length; i++) {
          const [ruleId, rawSetting] = pendingToCache[i];
          const rule = finalized.getRuleDefinition(ruleId);
          const normalized = finalized.rules[ruleId];
          if (
            ((typeof rule === "object" && rule !== null) ||
              typeof rule === "function") &&
            Array.isArray(normalized)
          ) {
            const fast = isFastCloneable(normalized);
            const entry = { template: normalized, fast };
            finalized.rules[ruleId] = cloneCachedRuleConfig(entry);
            const schema = rule.meta?.schema;
            const defaultOptions = rule.meta?.defaultOptions;
            let bucket = validatedRuleConfigs.get(rule);
            if (
              bucket === undefined ||
              bucket.schema !== schema ||
              bucket.defaultOptions !== defaultOptions
            ) {
              bucket = {
                schema,
                defaultOptions,
                bySeverity: new Map(),
                byArray: new WeakMap(),
              };
              validatedRuleConfigs.set(rule, bucket);
            }
            settingCache(bucket, rawSetting).set(rawSetting, entry);
            validatedRuleCount++;
          }
        }

        if (extraRules !== undefined) {
          const rebuilt = {};
          for (let i = 0; i < ruleEntries.length; i++) {
            const [ruleId] = ruleEntries[i];
            if (ruleId === "__proto__") continue;
            rebuilt[ruleId] = Object.hasOwn(finalized.rules, ruleId)
              ? finalized.rules[ruleId]
              : extraRules[ruleId];
          }
          finalized.rules = rebuilt;
        }
        if (deferredSet !== undefined) {
          Object.defineProperty(finalized, deferredRuleIds, {
            value: deferredSet,
            enumerable: false,
            configurable: true,
          });
        }
        return finalized;
      }
      if (config.rules) {
        config.rules = rulesSchema.merge({}, config.rules);
      }
      return super[ConfigArraySymbol.finalizeConfig](config);
    }

    isDirectoryIgnored(directoryPath) {
      if (!canFastMatch || !this[ConfigArraySymbol.isNormalized])
        return super.isDirectoryIgnored(directoryPath);
      const plan = compiledPlans.get(this) ?? compilePlan(this);
      const relativeDirectoryPath = fastRelative(directoryPath, plan);
      if (relativeDirectoryPath === "") return false;
      if (EXTERNAL_PATH_REGEX.test(relativeDirectoryPath)) return true;
      const dirCache = plan.directoryMatches;
      const cached = dirCache.get(relativeDirectoryPath);
      if (cached !== undefined) return cached;
      if (plan.globalIgnores.length === 0) {
        dirCache.set(relativeDirectoryPath, false);
        return false;
      }
      const parts = relativeDirectoryPath.split("/");
      let current = "";
      let result = false;
      for (let i = 0; i < parts.length; i++) {
        current += `${parts[i]}/`;
        const existing = dirCache.get(current);
        if (existing !== undefined) {
          result = existing;
        } else {
          const memo = plan.inCall
            ? new Int8Array(plan.matchers.length).fill(-1)
            : plan.memo.fill(-1);
          const fnMemo = plan.inCall
            ? new Int8Array(plan.fnMatchers.length).fill(-1)
            : plan.fnMemo.fill(-1);
          const wasInCall = plan.inCall;
          plan.inCall = true;
          try {
            result = evalGlobalIgnores(
              plan.globalIgnores,
              path.join(this.basePath, current),
              current,
              plan,
              memo,
              fnMemo,
            );
          } finally {
            plan.inCall = wasInCall;
          }
          dirCache.set(current, result);
        }
        if (result) break;
      }
      dirCache.set(relativeDirectoryPath, result);
      return result;
    }

    #mergeAndFinalize(filePath, matchingConfigIndices, cache) {
      const indicesKey = matchingConfigIndices.join(",");
      let configWithStatus = cache.get(indicesKey);
      if (configWithStatus !== undefined) {
        cache.set(filePath, configWithStatus);
        return configWithStatus;
      }

      let merged = {};
      let prefixKey = "";
      const schema = this[ConfigArraySymbol.schema];
      for (let i = 0; i < matchingConfigIndices.length; i++) {
        const index = matchingConfigIndices[i];
        prefixKey = i === 0 ? `${index}` : `${prefixKey},${index}`;
        let stepMerged = this.#mergePrefixCache.get(prefixKey);
        if (stepMerged === undefined) {
          try {
            stepMerged = schema.merge(merged, this[index]);
          } catch {
            // Delegate to ConfigArray so ESLint formats the exact ConfigError.
            return super.getConfigWithStatus(filePath);
          }
          this.#mergePrefixCache.set(prefixKey, stepMerged);
        }
        merged = stepMerged;
      }

      const finalConfig = this[ConfigArraySymbol.finalizeConfig]({ ...merged });
      configWithStatus = Object.freeze({
        config: finalConfig,
        status: "matched",
      });
      cache.set(filePath, configWithStatus);
      cache.set(indicesKey, configWithStatus);
      return configWithStatus;
    }

    #evalEntryAtIndex(
      index,
      entry,
      filePath,
      relativeToBaseFilePath,
      plan,
      memo,
      fnMemo,
      matchingConfigIndices,
      matchFound,
    ) {
      let rel = relativeToBaseFilePath;
      let entryMemo = memo;
      if (entry.basePath !== undefined) {
        rel = toRelativePath(
          path.resolve(plan.namespacedBasePath, filePath),
          entry.basePath,
        );
        if (EXTERNAL_PATH_REGEX.test(rel)) return matchFound;
        entryMemo = null;
      }

      const { matchers, fnMatchers } = plan;
      if (!entry.hasFiles) {
        if (
          entry.ignores === null ||
          !evalIgnoreChain(
            entry.ignores,
            filePath,
            rel,
            matchers,
            entryMemo,
            fnMatchers,
            fnMemo,
            false,
          )
        ) {
          matchingConfigIndices.push(index);
        }
        return matchFound;
      }

      if (entry.universal !== null) {
        if (
          entry.nonUniversal !== null &&
          matchesFileList(
            entry.nonUniversal,
            filePath,
            rel,
            matchers,
            entryMemo,
            fnMatchers,
            fnMemo,
          ) &&
          (entry.ignores === null ||
            !evalIgnoreChain(
              entry.ignores,
              filePath,
              rel,
              matchers,
              entryMemo,
              fnMatchers,
              fnMemo,
              false,
            ))
        ) {
          matchingConfigIndices.push(index);
          return true;
        }
        if (
          matchesFileList(
            entry.universal,
            filePath,
            rel,
            matchers,
            entryMemo,
            fnMatchers,
            fnMemo,
          ) &&
          (entry.ignores === null ||
            !evalIgnoreChain(
              entry.ignores,
              filePath,
              rel,
              matchers,
              entryMemo,
              fnMatchers,
              fnMemo,
              false,
            ))
        ) {
          matchingConfigIndices.push(index);
        }
        return matchFound;
      }

      if (
        entry.nonUniversal !== null &&
        matchesFileList(
          entry.nonUniversal,
          filePath,
          rel,
          matchers,
          entryMemo,
          fnMatchers,
          fnMemo,
        ) &&
        (entry.ignores === null ||
          !evalIgnoreChain(
            entry.ignores,
            filePath,
            rel,
            matchers,
            entryMemo,
            fnMatchers,
            fnMemo,
            false,
          ))
      ) {
        matchingConfigIndices.push(index);
        return true;
      }
      return matchFound;
    }

    #evalEntries(
      filePath,
      relativeToBaseFilePath,
      plan,
      memo,
      fnMemo,
      recorded,
      cache,
    ) {
      if (
        plan.globalIgnores.length > 0 &&
        evalGlobalIgnores(
          plan.globalIgnores,
          filePath,
          relativeToBaseFilePath,
          plan,
          memo,
          fnMemo,
        )
      ) {
        recorded.set(filePath, MATCH_STATUS_IGNORED);
        cache.set(filePath, CONFIG_WITH_STATUS_IGNORED);
        return CONFIG_WITH_STATUS_IGNORED;
      }

      const matchingConfigIndices = [];
      let matchFound = false;
      const entries = plan.entries;
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index];
        if (entry.isGlobalIgnore) continue;
        matchFound = this.#evalEntryAtIndex(
          index,
          entry,
          filePath,
          relativeToBaseFilePath,
          plan,
          memo,
          fnMemo,
          matchingConfigIndices,
          matchFound,
        );
      }

      if (!matchFound) {
        recorded.set(filePath, MATCH_STATUS_UNCONFIGURED);
        cache.set(filePath, CONFIG_WITH_STATUS_UNCONFIGURED);
        return CONFIG_WITH_STATUS_UNCONFIGURED;
      }

      recorded.set(filePath, matchingConfigIndices);
      return matchingConfigIndices;
    }

    [PREMATCH_FILES](filePaths) {
      if (
        !canFastMatch ||
        !this[ConfigArraySymbol.isNormalized] ||
        !Array.isArray(filePaths) ||
        filePaths.length < MIN_PREMATCH_BATCH ||
        prematchedFileGroups.has(this)
      ) {
        return;
      }
      const plan = compiledPlans.get(this) ?? compilePlan(this);
      if (plan.inCall) return;
      const regexSet = ensureNativeRegexSet(plan);
      if (regexSet === null) return;

      const cache = this[ConfigArraySymbol.configCache];
      let recorded = recordedFileMatches.get(this);
      if (recorded === undefined) {
        recorded = new Map();
        recordedFileMatches.set(this, recorded);
      }

      const { regexToMatcherId, fallbackIds } = plan;
      const memo = plan.baseMemoTemplate.slice();
      const fnMemo = new Int8Array(plan.fnMatchers.length).fill(-1);

      // 1. Batch-evaluate uncached ancestor directories for global ignores.
      const dirCache = plan.directoryMatches;
      if (plan.globalIgnores.length > 0 && !plan.hasGlobalIgnoreFn) {
        const uncachedLeafDirs = [];
        const uncachedPrefixes = [];
        const seenPrefixes = new Set();
        const seenLeafDirs = new Set();
        for (let i = 0; i < filePaths.length; i++) {
          const filePath = filePaths[i];
          if (cache.has(filePath) || recorded.has(filePath)) continue;
          const dirPath = path.dirname(filePath);
          if (seenLeafDirs.has(dirPath)) continue;
          seenLeafDirs.add(dirPath);
          const relDir = fastRelative(dirPath, plan);
          if (
            relDir === "" ||
            EXTERNAL_PATH_REGEX.test(relDir) ||
            dirCache.has(relDir) ||
            NEEDS_JS_MATCH.test(relDir)
          ) {
            continue;
          }
          const parts = relDir.split("/");
          let current = "";
          let alreadyIgnored = false;
          for (let p = 0; p < parts.length; p++) {
            current += `${parts[p]}/`;
            const existing = dirCache.get(current);
            if (existing === true) {
              dirCache.set(relDir, true);
              alreadyIgnored = true;
              break;
            }
            if (existing === undefined && !seenPrefixes.has(current)) {
              seenPrefixes.add(current);
              uncachedPrefixes.push(current);
            }
          }
          if (!alreadyIgnored) uncachedLeafDirs.push([relDir, parts]);
        }

        const rawPrefixIgnored = new Map();
        if (uncachedPrefixes.length > 0) {
          const dirBuf = regexSet.matchJoined(
            uncachedPrefixes.length,
            uncachedPrefixes.join("\0"),
          );
          const dirWords = new Uint32Array(
            dirBuf.buffer,
            dirBuf.byteOffset,
            dirBuf.byteLength >>> 2,
          );
          plan.inCall = true;
          try {
            for (let d = 0; d < uncachedPrefixes.length; d++) {
              const current = uncachedPrefixes[d];
              const start = dirWords[d];
              const end = dirWords[d + 1];
              for (let k = start; k < end; k++) {
                memo[regexToMatcherId[dirWords[k]]] = 1;
              }
              const ignored = evalGlobalIgnores(
                plan.globalIgnores,
                path.join(this.basePath, current),
                current,
                plan,
                memo,
                fnMemo,
              );
              rawPrefixIgnored.set(current, ignored);
              for (let k = start; k < end; k++) {
                memo[regexToMatcherId[dirWords[k]]] = 0;
              }
              for (let f = 0; f < fallbackIds.length; f++) {
                memo[fallbackIds[f]] = -1;
              }
            }
          } finally {
            plan.inCall = false;
          }
        }

        for (let i = 0; i < uncachedLeafDirs.length; i++) {
          const [relDir, parts] = uncachedLeafDirs[i];
          if (dirCache.has(relDir)) continue;
          let current = "";
          let result = false;
          for (let p = 0; p < parts.length; p++) {
            current += `${parts[p]}/`;
            let step = dirCache.get(current);
            if (step === undefined) {
              step = rawPrefixIgnored.get(current) ?? false;
              dirCache.set(current, step);
            }
            if (step) {
              result = true;
              break;
            }
          }
          dirCache.set(relDir, result);
        }
      }

      // 2. Collect candidate relative file paths and batch-match in Rust.
      const candidateFiles = [];
      const candidateRelIdx = [];
      const uniqueRels = [];
      const relToIndex = new Map();

      for (let i = 0; i < filePaths.length; i++) {
        const filePath = filePaths[i];
        if (cache.has(filePath) || recorded.has(filePath)) continue;
        const rel = fastRelative(filePath, plan);
        if (EXTERNAL_PATH_REGEX.test(rel)) {
          recorded.set(filePath, MATCH_STATUS_EXTERNAL);
          cache.set(filePath, CONFIG_WITH_STATUS_EXTERNAL);
          continue;
        }
        if (this.isDirectoryIgnored(path.dirname(filePath))) {
          recorded.set(filePath, MATCH_STATUS_IGNORED);
          cache.set(filePath, CONFIG_WITH_STATUS_IGNORED);
          continue;
        }
        if (NEEDS_JS_MATCH.test(rel)) continue;
        let relIdx = relToIndex.get(rel);
        if (relIdx === undefined) {
          relIdx = uniqueRels.length;
          relToIndex.set(rel, relIdx);
          uniqueRels.push(rel);
        }
        candidateFiles.push(filePath);
        candidateRelIdx.push(relIdx);
      }

      if (uniqueRels.length === 0) return;

      const fileBuf = regexSet.matchJoined(
        uniqueRels.length,
        uniqueRels.join("\0"),
      );
      const words = new Uint32Array(
        fileBuf.buffer,
        fileBuf.byteOffset,
        fileBuf.byteLength >>> 2,
      );

      const {
        alwaysCheckEntries,
        entries,
        entriesByPatternId,
        simpleRootGlobalIgnoreMask,
      } = plan;
      const seenEntryStamp = new Int32Array(entries.length);
      let stamp = 0;
      const candidateIndices = [];

      plan.inCall = true;
      try {
        for (let i = 0; i < candidateFiles.length; i++) {
          const filePath = candidateFiles[i];
          if (recorded.has(filePath)) continue;
          const relIdx = candidateRelIdx[i];
          const rel = uniqueRels[relIdx];
          const start = words[relIdx];
          const end = words[relIdx + 1];

          let hitSimpleGlobalIgnore = false;
          for (let k = start; k < end; k++) {
            const patId = regexToMatcherId[words[k]];
            memo[patId] = 1;
            if (
              simpleRootGlobalIgnoreMask !== null &&
              simpleRootGlobalIgnoreMask[patId] === 1
            ) {
              hitSimpleGlobalIgnore = true;
            }
          }

          try {
            const globallyIgnored =
              simpleRootGlobalIgnoreMask !== null
                ? hitSimpleGlobalIgnore
                : plan.globalIgnores.length > 0 &&
                  evalGlobalIgnores(
                    plan.globalIgnores,
                    filePath,
                    rel,
                    plan,
                    memo,
                    fnMemo,
                  );

            if (globallyIgnored) {
              recorded.set(filePath, MATCH_STATUS_IGNORED);
              cache.set(filePath, CONFIG_WITH_STATUS_IGNORED);
            } else {
              stamp++;
              candidateIndices.length = 0;
              for (let a = 0; a < alwaysCheckEntries.length; a++) {
                const idx = alwaysCheckEntries[a];
                seenEntryStamp[idx] = stamp;
                candidateIndices.push(idx);
              }
              for (let k = start; k < end; k++) {
                const bucket = entriesByPatternId[regexToMatcherId[words[k]]];
                for (let b = 0; b < bucket.length; b++) {
                  const idx = bucket[b];
                  if (seenEntryStamp[idx] !== stamp) {
                    seenEntryStamp[idx] = stamp;
                    candidateIndices.push(idx);
                  }
                }
              }
              if (candidateIndices.length > 1) {
                candidateIndices.sort((a, b) => a - b);
              }

              const matchingConfigIndices = [];
              let matchFound = false;
              for (let c = 0; c < candidateIndices.length; c++) {
                const index = candidateIndices[c];
                matchFound = this.#evalEntryAtIndex(
                  index,
                  entries[index],
                  filePath,
                  rel,
                  plan,
                  memo,
                  fnMemo,
                  matchingConfigIndices,
                  matchFound,
                );
              }

              if (!matchFound) {
                recorded.set(filePath, MATCH_STATUS_UNCONFIGURED);
                cache.set(filePath, CONFIG_WITH_STATUS_UNCONFIGURED);
              } else {
                recorded.set(filePath, matchingConfigIndices);
              }
            }
          } catch {
            // Leave unrecorded so single-file getConfig surfaces the exact error at call time.
          } finally {
            for (let k = start; k < end; k++) {
              memo[regexToMatcherId[words[k]]] = 0;
            }
            for (let f = 0; f < fallbackIds.length; f++) {
              memo[fallbackIds[f]] = -1;
            }
            if (fnMemo.length > 0) fnMemo.fill(-1);
          }
        }
      } finally {
        plan.inCall = false;
      }
    }

    #matchFile(filePath, cache) {
      const prematched = prematchedFileGroups.get(this);
      if (prematched !== undefined) {
        const groupCode = prematched.byFile.get(filePath);
        if (groupCode !== undefined) {
          if (groupCode === MATCH_STATUS_EXTERNAL) {
            cache.set(filePath, CONFIG_WITH_STATUS_EXTERNAL);
            return CONFIG_WITH_STATUS_EXTERNAL;
          }
          if (groupCode === MATCH_STATUS_IGNORED) {
            cache.set(filePath, CONFIG_WITH_STATUS_IGNORED);
            return CONFIG_WITH_STATUS_IGNORED;
          }
          if (groupCode === MATCH_STATUS_UNCONFIGURED) {
            cache.set(filePath, CONFIG_WITH_STATUS_UNCONFIGURED);
            return CONFIG_WITH_STATUS_UNCONFIGURED;
          }
          return prematched.groups[groupCode];
        }
      }

      let recorded = recordedFileMatches.get(this);
      if (recorded === undefined) {
        recorded = new Map();
        recordedFileMatches.set(this, recorded);
      } else {
        const previous = recorded.get(filePath);
        if (previous !== undefined) {
          if (previous === MATCH_STATUS_EXTERNAL)
            return CONFIG_WITH_STATUS_EXTERNAL;
          if (previous === MATCH_STATUS_IGNORED)
            return CONFIG_WITH_STATUS_IGNORED;
          if (previous === MATCH_STATUS_UNCONFIGURED)
            return CONFIG_WITH_STATUS_UNCONFIGURED;
          return previous;
        }
      }

      const plan = compiledPlans.get(this) ?? compilePlan(this);
      const relativeToBaseFilePath = fastRelative(filePath, plan);
      if (EXTERNAL_PATH_REGEX.test(relativeToBaseFilePath)) {
        recorded.set(filePath, MATCH_STATUS_EXTERNAL);
        cache.set(filePath, CONFIG_WITH_STATUS_EXTERNAL);
        return CONFIG_WITH_STATUS_EXTERNAL;
      }

      if (this.isDirectoryIgnored(path.dirname(filePath))) {
        recorded.set(filePath, MATCH_STATUS_IGNORED);
        cache.set(filePath, CONFIG_WITH_STATUS_IGNORED);
        return CONFIG_WITH_STATUS_IGNORED;
      }

      const memo = plan.inCall
        ? new Int8Array(plan.matchers.length).fill(-1)
        : plan.memo.fill(-1);
      const fnMemo = plan.inCall
        ? new Int8Array(plan.fnMatchers.length).fill(-1)
        : plan.fnMemo.fill(-1);
      const wasInCall = plan.inCall;
      plan.inCall = true;
      try {
        return this.#evalEntries(
          filePath,
          relativeToBaseFilePath,
          plan,
          memo,
          fnMemo,
          recorded,
          cache,
        );
      } finally {
        plan.inCall = wasInCall;
      }
    }

    getConfigStatus(filePath) {
      if (!canFastMatch || !this[ConfigArraySymbol.isNormalized])
        return super.getConfigStatus(filePath);
      const cache = this[ConfigArraySymbol.configCache];
      const hit = cache.get(filePath);
      if (hit !== undefined) return hit.status;
      const matched = this.#matchFile(filePath, cache);
      return Array.isArray(matched) ? "matched" : matched.status;
    }

    getConfigWithStatus(filePath) {
      if (!canFastMatch || !this[ConfigArraySymbol.isNormalized])
        return super.getConfigWithStatus(filePath);
      const cache = this[ConfigArraySymbol.configCache];
      const hit = cache.get(filePath);
      if (hit !== undefined) return hit;
      const matched = this.#matchFile(filePath, cache);
      if (!Array.isArray(matched)) return matched;
      return this.#mergeAndFinalize(filePath, matched, cache);
    }
  };
}
