import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { compileFastGlob } from "./glob-match.mjs";
import { skippedRuleIds } from "./rule-filter.mjs";

const META_FIELDS = new Set(["name", "basePath"]);
const RULE_SEVERITIES = new Map([
  [0, 0],
  [1, 1],
  [2, 2],
  ["off", 0],
  ["warn", 1],
  ["error", 2],
]);

function parseRuleId(ruleId) {
  if (!ruleId.includes("/")) return { pluginName: "@", ruleName: ruleId };
  const pluginName = ruleId.slice(
    0,
    ruleId.startsWith("@") ? ruleId.lastIndexOf("/") : ruleId.indexOf("/"),
  );
  return { pluginName, ruleName: ruleId.slice(pluginName.length + 1) };
}

function knownRuleSeverity(ruleConfig) {
  const raw = Array.isArray(ruleConfig) ? ruleConfig[0] : ruleConfig;
  if (RULE_SEVERITIES.has(raw)) return RULE_SEVERITIES.get(raw);
  if (typeof raw === "string") return RULE_SEVERITIES.get(raw.toLowerCase());
  return undefined;
}
const EXTERNAL_PATH_REGEX = /^\.\.(?:\/|$)/u;
const UNIVERSAL_PATTERN = /^\*$|^!|\/\*{1,2}$/u;
const MINIMATCH_OPTIONS = { dot: true, allowWindowsEscape: true };
const CONFIG_WITH_STATUS_EXTERNAL = Object.freeze({ status: "external" });
const CONFIG_WITH_STATUS_IGNORED = Object.freeze({ status: "ignored" });
const CONFIG_WITH_STATUS_UNCONFIGURED = Object.freeze({
  status: "unconfigured",
});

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

  function matcherFor(pattern, flipNegate) {
    const cache = flipNegate ? negatedMatchers : positiveMatchers;
    let fn = cache.get(pattern);
    if (fn !== undefined) return fn;
    if (flipNegate) {
      if (pattern.startsWith("!") && !pattern.startsWith("!!")) {
        const re = compileFastGlob(pattern.slice(1));
        if (re !== null) {
          fn = target => re.test(target);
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
      const re = compileFastGlob(pattern);
      if (re !== null) {
        fn = target => re.test(target);
      } else {
        const mm = new Minimatch(pattern, MINIMATCH_OPTIONS);
        fn = target => mm.match(target);
      }
    }
    cache.set(pattern, fn);
    return fn;
  }

  const compiledGlobalPlans = new WeakMap();
  const compiledPlans = new WeakMap();

  function compileGlobalPlan(array) {
    const patternIds = new Map();
    const matchers = [];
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

    const compileIgnoreList = list => {
      const items = [];
      for (const matcher of list) {
        if (typeof matcher === "function") {
          items.push({ kind: 2, fn: matcher });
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
    let currentPosBlock = null;
    let currentPosSeen = null;

    for (let i = 0; i < array.length; i++) {
      const config = array[i];
      if (!isGlobalIgnoreConfig(config)) continue;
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
    }

    const globalPlan = {
      namespacedBasePath,
      posixFastPrefix,
      patternIds,
      matchers,
      memo: new Int8Array(matchers.length),
      inCall: false,
      globalIgnores,
      directoryMatches: new Map(),
    };
    compiledGlobalPlans.set(array, globalPlan);
    return globalPlan;
  }

  function compilePlan(array) {
    const globalPlan =
      compiledGlobalPlans.get(array) ?? compileGlobalPlan(array);
    const {
      namespacedBasePath,
      posixFastPrefix,
      patternIds,
      matchers,
      globalIgnores,
      directoryMatches,
    } = globalPlan;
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

    const compileFilePattern = pattern => {
      if (typeof pattern === "string") return intern(pattern, false);
      if (typeof pattern === "function") return pattern;
      throw new TypeError(`Unexpected matcher type ${pattern}.`);
    };

    const compileFileList = list =>
      list.map(element =>
        Array.isArray(element)
          ? element.map(compileFilePattern)
          : compileFilePattern(element),
      );

    const compileIgnoreList = list => {
      const items = [];
      for (const matcher of list) {
        if (typeof matcher === "function") {
          items.push({ kind: 2, fn: matcher });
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

    const entries = new Array(array.length);
    for (let i = 0; i < array.length; i++) {
      const config = array[i];
      if (isGlobalIgnoreConfig(config)) {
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

    const plan = {
      namespacedBasePath,
      posixFastPrefix,
      matchers,
      memo: new Int8Array(matchers.length),
      inCall: false,
      globalIgnores,
      entries,
      directoryMatches,
    };
    compiledPlans.set(array, plan);
    return plan;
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

  function evalIgnoreChain(items, filePath, relPath, matchers, memo, initial) {
    let ignored = initial;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!ignored) {
        if (item.kind === 0) {
          if (evalPattern(item.id, relPath, matchers, memo)) ignored = true;
        } else if (item.kind === 2) {
          if (item.fn(filePath)) ignored = true;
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
        shouldIgnore,
      );
    }
    return shouldIgnore;
  }

  function matchesFileList(list, filePath, relPath, matchers, memo) {
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (typeof item === "number") {
        if (evalPattern(item, relPath, matchers, memo)) return true;
      } else if (typeof item === "function") {
        if (item(filePath)) return true;
      } else {
        // AND group
        let all = true;
        for (let j = 0; j < item.length; j++) {
          const part = item[j];
          const matched =
            typeof part === "number"
              ? evalPattern(part, relPath, matchers, memo)
              : part(filePath);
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
    static supportsPreNormalized = Boolean(
      typeof ConfigArraySymbol?.isNormalized === "symbol",
    );

    #selectRule;
    #skipDisabledRules;

    constructor(configs, options = {}) {
      super(configs, options);
      this.#selectRule = options.selectRule;
      this.#skipDisabledRules = Boolean(options.skipDisabledRules);
      const accumulated = new WeakSet();
      this[ConfigArraySymbol.schema] = new ConfigArray([], {
        schema: {
          ...flatConfigSchema,
          rules: {
            ...rulesSchema,
            merge(first, second) {
              if (second === undefined) return first;
              if (first === undefined && accumulated.has(second)) return second;
              const overlaps = Object.fromEntries(
                Object.keys(first ?? {})
                  .filter(id => id in second)
                  .map(id => [id, first[id]]),
              );
              const incoming = rulesSchema.merge(overlaps, second);
              const result = { ...first, ...incoming };
              accumulated.add(result);
              return result;
            },
          },
        },
      })[ConfigArraySymbol.schema];
      if (
        options.normalized === true &&
        typeof ConfigArraySymbol?.isNormalized === "symbol"
      ) {
        this[ConfigArraySymbol.isNormalized] = true;
        Object.freeze(this);
      }
    }

    [ConfigArraySymbol.finalizeConfig](config) {
      // ESLint applies default options in place; each final config needs its own copy.
      if (!config.rules) return super[ConfigArraySymbol.finalizeConfig](config);
      const selectRule = this.#selectRule;
      if (selectRule === undefined && !this.#skipDisabledRules) {
        config.rules = rulesSchema.merge({}, config.rules);
        return super[ConfigArraySymbol.finalizeConfig](config);
      }
      const originalRules = rulesSchema.merge({}, config.rules);
      const activeRules = {};
      const skipped = [];
      const order = [];
      for (const [ruleId, originalConfig] of Object.entries(originalRules)) {
        if (ruleId === "__proto__") continue;
        const severity = knownRuleSeverity(originalConfig);
        if (severity === undefined) {
          activeRules[ruleId] = originalConfig;
          order.push([ruleId, null]);
          continue;
        }
        const slicedOptions = Array.isArray(originalConfig)
          ? originalConfig.slice(1)
          : [];
        if (severity === 0) {
          order.push([ruleId, [0, ...slicedOptions]]);
          continue;
        }
        if (
          selectRule !== undefined &&
          !selectRule({
            ruleId,
            severity,
            get rule() {
              const { pluginName, ruleName } = parseRuleId(ruleId);
              return config.plugins?.[pluginName]?.rules?.[ruleName];
            },
          })
        ) {
          skipped.push(ruleId);
          order.push([ruleId, [0, ...slicedOptions]]);
          continue;
        }
        activeRules[ruleId] = originalConfig;
        order.push([ruleId, null]);
      }
      config.rules = activeRules;
      const finalized = super[ConfigArraySymbol.finalizeConfig](config);
      const mergedRules = {};
      for (const [ruleId, precomputed] of order) {
        mergedRules[ruleId] = precomputed ?? finalized.rules[ruleId];
      }
      finalized.rules = mergedRules;
      if (selectRule !== undefined) finalized[skippedRuleIds] = skipped;
      return finalized;
    }

    isDirectoryIgnored(directoryPath) {
      if (!canFastMatch || !this[ConfigArraySymbol.isNormalized])
        return super.isDirectoryIgnored(directoryPath);
      const plan =
        compiledPlans.get(this) ??
        compiledGlobalPlans.get(this) ??
        compileGlobalPlan(this);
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
          const wasInCall = plan.inCall;
          plan.inCall = true;
          try {
            result = evalGlobalIgnores(
              plan.globalIgnores,
              path.join(this.basePath, current),
              current,
              plan,
              memo,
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

    getConfigWithStatus(filePath) {
      if (!canFastMatch || !this[ConfigArraySymbol.isNormalized])
        return super.getConfigWithStatus(filePath);
      const cache = this[ConfigArraySymbol.configCache];
      const hit = cache.get(filePath);
      if (hit !== undefined) return hit;

      const plan = compiledPlans.get(this) ?? compilePlan(this);
      const relativeToBaseFilePath = fastRelative(filePath, plan);
      if (EXTERNAL_PATH_REGEX.test(relativeToBaseFilePath)) {
        cache.set(filePath, CONFIG_WITH_STATUS_EXTERNAL);
        return CONFIG_WITH_STATUS_EXTERNAL;
      }

      if (this.isDirectoryIgnored(path.dirname(filePath))) {
        cache.set(filePath, CONFIG_WITH_STATUS_IGNORED);
        return CONFIG_WITH_STATUS_IGNORED;
      }

      const memo = plan.inCall
        ? new Int8Array(plan.matchers.length).fill(-1)
        : plan.memo.fill(-1);
      const wasInCall = plan.inCall;
      plan.inCall = true;
      let matchingConfigIndices;
      let matchFound = false;
      try {
        if (
          plan.globalIgnores.length > 0 &&
          evalGlobalIgnores(
            plan.globalIgnores,
            filePath,
            relativeToBaseFilePath,
            plan,
            memo,
          )
        ) {
          cache.set(filePath, CONFIG_WITH_STATUS_IGNORED);
          return CONFIG_WITH_STATUS_IGNORED;
        }

        matchingConfigIndices = [];
        const entries = plan.entries;
        const matchers = plan.matchers;
        for (let index = 0; index < entries.length; index++) {
          const entry = entries[index];
          if (entry.isGlobalIgnore) continue;
          let rel = relativeToBaseFilePath;
          let entryMemo = memo;
          if (entry.basePath !== undefined) {
            rel = toRelativePath(
              path.resolve(plan.namespacedBasePath, filePath),
              entry.basePath,
            );
            if (EXTERNAL_PATH_REGEX.test(rel)) continue;
            entryMemo = null;
          }

          if (!entry.hasFiles) {
            if (
              entry.ignores === null ||
              !evalIgnoreChain(
                entry.ignores,
                filePath,
                rel,
                matchers,
                entryMemo,
                false,
              )
            ) {
              matchingConfigIndices.push(index);
            }
            continue;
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
              ) &&
              (entry.ignores === null ||
                !evalIgnoreChain(
                  entry.ignores,
                  filePath,
                  rel,
                  matchers,
                  entryMemo,
                  false,
                ))
            ) {
              matchingConfigIndices.push(index);
              matchFound = true;
              continue;
            }
            if (
              matchesFileList(
                entry.universal,
                filePath,
                rel,
                matchers,
                entryMemo,
              ) &&
              (entry.ignores === null ||
                !evalIgnoreChain(
                  entry.ignores,
                  filePath,
                  rel,
                  matchers,
                  entryMemo,
                  false,
                ))
            ) {
              matchingConfigIndices.push(index);
            }
            continue;
          }

          if (
            entry.nonUniversal !== null &&
            matchesFileList(
              entry.nonUniversal,
              filePath,
              rel,
              matchers,
              entryMemo,
            ) &&
            (entry.ignores === null ||
              !evalIgnoreChain(
                entry.ignores,
                filePath,
                rel,
                matchers,
                entryMemo,
                false,
              ))
          ) {
            matchingConfigIndices.push(index);
            matchFound = true;
          }
        }
      } finally {
        plan.inCall = wasInCall;
      }

      if (!matchFound) {
        cache.set(filePath, CONFIG_WITH_STATUS_UNCONFIGURED);
        return CONFIG_WITH_STATUS_UNCONFIGURED;
      }

      const indicesKey = matchingConfigIndices.join(",");
      let configWithStatus = cache.get(indicesKey);
      if (configWithStatus !== undefined) {
        cache.set(filePath, configWithStatus);
        return configWithStatus;
      }

      let finalConfig = {};
      const schema = this[ConfigArraySymbol.schema];
      for (let i = 0; i < matchingConfigIndices.length; i++) {
        const index = matchingConfigIndices[i];
        try {
          finalConfig = schema.merge(finalConfig, this[index]);
        } catch {
          // Delegate to ConfigArray so ESLint formats the exact ConfigError.
          return super.getConfigWithStatus(filePath);
        }
      }

      finalConfig = this[ConfigArraySymbol.finalizeConfig](finalConfig);
      configWithStatus = Object.freeze({
        config: finalConfig,
        status: "matched",
      });
      cache.set(filePath, configWithStatus);
      cache.set(indicesKey, configWithStatus);
      return configWithStatus;
    }
  };
}
