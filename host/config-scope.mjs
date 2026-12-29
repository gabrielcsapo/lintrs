import { resolve, sep } from "node:path";
import { copyConfigArrayOptions } from "./config-array.mjs";
import { expandAlternations } from "./glob-match.mjs";
import { inProcessBinding } from "./host-command.mjs";

const META_FIELDS = new Set(["name", "basePath"]);

function extractLiteralPrefix(pattern) {
  let prefix = "";
  for (const character of pattern) {
    if ("*?{[(!+@".includes(character)) break;
    prefix += character;
  }
  return prefix;
}

// Reject impossible prefixes and simple glob segments. When the in-process
// Rust binding is loaded, the inverted segment index and batch query evaluation
// run in compiled Rust over zero-copy path slices; otherwise a compact JS
// fallback preserves identical pruning semantics.
export async function scopeConfig(loadedConfig, files) {
  if (sep !== "/") return loadedConfig;
  const binding = inProcessBinding();
  if (
    typeof binding?.scopePrune === "function" &&
    files.every(file => !file.includes("\0"))
  ) {
    const baseIndexByPath = new Map();
    const uniqueBases = [];
    const queryIndexByKey = new Map();
    const queryFields = [];

    const registerBase = basePath => {
      if (basePath.includes("\0")) return -1;
      let id = baseIndexByPath.get(basePath);
      if (id === undefined) {
        id = uniqueBases.length;
        baseIndexByPath.set(basePath, id);
        uniqueBases.push(basePath);
      }
      return id;
    };

    const registerSimple = (pattern, basePath) => {
      if (pattern.includes("\0")) return -1;
      const prefix = extractLiteralPrefix(pattern);
      const absPrefix = prefix.length === 0 ? "" : resolve(basePath, prefix);
      if (absPrefix.includes("\0")) return -1;
      const key = `${absPrefix}\0${pattern}`;
      let id = queryIndexByKey.get(key);
      if (id === undefined) {
        id = queryIndexByKey.size;
        queryIndexByKey.set(key, id);
        queryFields.push(absPrefix, pattern);
      }
      return id;
    };

    const collectPattern = (pattern, basePath) => {
      if (Array.isArray(pattern)) {
        for (let i = 0; i < pattern.length; i++)
          collectPattern(pattern[i], basePath);
        return;
      }
      if (
        typeof pattern !== "string" ||
        pattern.startsWith("!") ||
        pattern.includes("\\")
      )
        return;
      if (pattern.includes("{") || pattern.includes("@(")) {
        const branches = expandAlternations(pattern);
        if (branches === null) return;
        for (let i = 0; i < branches.length; i++)
          registerSimple(branches[i], basePath);
        return;
      }
      registerSimple(pattern, basePath);
    };

    for (let i = 0; i < loadedConfig.configs.length; i++) {
      const config = loadedConfig.configs[i];
      const basePath =
        config.basePath === undefined
          ? loadedConfig.root
          : resolve(loadedConfig.root, config.basePath);
      if (config.basePath !== undefined) registerBase(basePath);
      if (config.files !== undefined) {
        for (let j = 0; j < config.files.length; j++)
          collectPattern(config.files[j], basePath);
      }
      if (config.ignores !== undefined) {
        for (let j = 0; j < config.ignores.length; j++)
          collectPattern(config.ignores[j], basePath);
      }
    }

    const flags = binding.scopePrune(
      files.length,
      files.join("\0"),
      uniqueBases.length,
      uniqueBases.join("\0"),
      queryIndexByKey.size,
      queryFields.join("\0"),
    );
    const baseOffset = uniqueBases.length;

    const possibleSimpleRust = (pattern, basePath) => {
      const prefix = extractLiteralPrefix(pattern);
      const absPrefix = prefix.length === 0 ? "" : resolve(basePath, prefix);
      const id = queryIndexByKey.get(`${absPrefix}\0${pattern}`);
      return id === undefined ? true : flags[baseOffset + id] !== 0;
    };

    const possibleRust = (pattern, basePath) => {
      if (Array.isArray(pattern))
        return pattern.every(part => possibleRust(part, basePath));
      if (
        typeof pattern !== "string" ||
        pattern.startsWith("!") ||
        pattern.includes("\\")
      )
        return true;
      if (pattern.includes("{") || pattern.includes("@(")) {
        const branches = expandAlternations(pattern);
        if (branches === null) return true;
        return branches.some(branch => possibleSimpleRust(branch, basePath));
      }
      return possibleSimpleRust(pattern, basePath);
    };

    return finalizeScopedConfigs(
      loadedConfig,
      basePath => {
        const id = baseIndexByPath.get(basePath);
        return id === undefined ? true : flags[id] !== 0;
      },
      possibleRust,
    );
  }

  const paths = [...files].sort();
  const prefixIndices = new Map();
  const segments = paths.map(path => path.split("/"));
  const pathsBySegment = new Map();
  const seenInPath = new Set();
  for (let pathIdx = 0; pathIdx < segments.length; pathIdx++) {
    const parts = segments[pathIdx];
    seenInPath.clear();
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j];
      if (seenInPath.has(part)) continue;
      seenInPath.add(part);
      let bucket = pathsBySegment.get(part);
      if (bucket === undefined) {
        bucket = [];
        pathsBySegment.set(part, bucket);
      }
      bucket.push(pathIdx);
    }
  }
  const uniqueSegments = [...pathsBySegment.keys()];
  const segmentResults = new Map();

  const prefixFirstIndex = prefix => {
    let cached = prefixIndices.get(prefix);
    if (cached !== undefined) return cached;
    let lo = 0;
    let hi = paths.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (paths[mid] < prefix) lo = mid + 1;
      else hi = mid;
    }
    cached = paths[lo]?.startsWith(prefix) ? lo : -1;
    prefixIndices.set(prefix, cached);
    return cached;
  };

  const hasPrefix = prefix => prefixFirstIndex(prefix) !== -1;

  const hasPathUnder = basePath => {
    const dirPrefix = basePath === "/" ? "/" : `${basePath}/`;
    if (hasPrefix(dirPrefix)) return true;
    let lo = 0;
    let hi = paths.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (paths[mid] < basePath) lo = mid + 1;
      else hi = mid;
    }
    return paths[lo] === basePath;
  };

  const matchesRequired = (pathSegments, required) => {
    let index = 0;
    for (let i = 0; i < pathSegments.length; i++) {
      const segment = pathSegments[i];
      const matcher = required[index];
      if (
        typeof matcher === "string"
          ? segment === matcher
          : matcher.test(segment)
      ) {
        index++;
        if (index === required.length) return true;
      }
    }
    return false;
  };

  const possibleSegments = pattern => {
    if (/[{}[\](!+@|)]/u.test(pattern)) return true;
    const cached = segmentResults.get(pattern);
    if (cached !== undefined) return cached;
    const parts = pattern.split("/");
    if (parts.some(part => part === "." || part === "..")) return true;
    const required = [];
    let rarestIndices;
    for (const part of parts) {
      if (part === "" || /^\*+$/u.test(part)) continue;
      if (!part.includes("*") && !part.includes("?")) {
        const bucket = pathsBySegment.get(part);
        if (bucket === undefined) {
          segmentResults.set(pattern, false);
          return false;
        }
        if (
          rarestIndices === undefined ||
          bucket.length < rarestIndices.length
        ) {
          rarestIndices = bucket;
        }
        required.push(part);
      } else {
        // Match code units like minimatch; a Unicode-mode '?' would reject astral filenames.
        required.push(
          new RegExp(
            `^${part
              .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
              .replaceAll("\\*", ".*")
              .replaceAll("\\?", ".")}$`,
            "s",
          ),
        );
      }
    }
    if (required.length === 0) {
      const found = paths.length > 0;
      segmentResults.set(pattern, found);
      return found;
    }
    let found = false;
    if (rarestIndices !== undefined) {
      if (required.length === 1) {
        found = rarestIndices.length > 0;
      } else {
        for (let i = 0; i < rarestIndices.length; i++) {
          if (matchesRequired(segments[rarestIndices[i]], required)) {
            found = true;
            break;
          }
        }
      }
    } else if (required.length === 1) {
      const re = required[0];
      for (let i = 0; i < uniqueSegments.length; i++) {
        if (re.test(uniqueSegments[i])) {
          found = true;
          break;
        }
      }
    } else {
      let smallestPaths;
      let impossible = false;
      for (let r = 0; r < required.length; r++) {
        const re = required[r];
        let total = 0;
        const matchedSegs = [];
        for (let i = 0; i < uniqueSegments.length; i++) {
          const seg = uniqueSegments[i];
          if (re.test(seg)) {
            matchedSegs.push(seg);
            total += pathsBySegment.get(seg).length;
          }
        }
        if (matchedSegs.length === 0) {
          impossible = true;
          break;
        }
        if (smallestPaths === undefined || total < smallestPaths.total) {
          smallestPaths = { total, matchedSegs };
        }
      }
      if (!impossible && smallestPaths !== undefined) {
        const seen = new Set();
        outer: for (const seg of smallestPaths.matchedSegs) {
          const bucket = pathsBySegment.get(seg);
          for (let i = 0; i < bucket.length; i++) {
            const pathIdx = bucket[i];
            if (seen.has(pathIdx)) continue;
            seen.add(pathIdx);
            if (matchesRequired(segments[pathIdx], required)) {
              found = true;
              break outer;
            }
          }
        }
      }
    }
    segmentResults.set(pattern, found);
    return found;
  };

  const possibleSimple = (pattern, basePath) => {
    let prefix = "";
    for (const character of pattern) {
      if ("*?{[(!+@".includes(character)) break;
      prefix += character;
    }
    if (prefix.length === 0) return possibleSegments(pattern);
    const absolute = resolve(basePath, prefix);
    return hasPrefix(absolute) && possibleSegments(pattern);
  };

  const possible = (pattern, basePath) => {
    if (Array.isArray(pattern))
      return pattern.every(part => possible(part, basePath));
    if (
      typeof pattern !== "string" ||
      pattern.startsWith("!") ||
      pattern.includes("\\")
    )
      return true;
    if (pattern.includes("{") || pattern.includes("@(")) {
      const branches = expandAlternations(pattern);
      if (branches === null) return true;
      return branches.some(branch => possibleSimple(branch, basePath));
    }
    return possibleSimple(pattern, basePath);
  };

  return finalizeScopedConfigs(loadedConfig, hasPathUnder, possible);
}

async function finalizeScopedConfigs(loadedConfig, hasPathUnder, possible) {
  const fnIds = new Map();
  const patternKey = pattern => {
    if (typeof pattern === "string") return `s:${pattern}`;
    if (typeof pattern === "function") {
      let id = fnIds.get(pattern);
      if (id === undefined) {
        id = fnIds.size;
        fnIds.set(pattern, id);
      }
      return `f:${id}`;
    }
    if (Array.isArray(pattern))
      return `a:[${pattern.map(patternKey).join(",")}]`;
    return undefined;
  };

  const filterFiles = (files, basePath) => {
    if (files === undefined) return undefined;
    const out = [];
    const seen = new Set();
    for (let i = 0; i < files.length; i++) {
      const pattern = files[i];
      if (!possible(pattern, basePath)) continue;
      const key = patternKey(pattern);
      if (key !== undefined) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      out.push(pattern);
    }
    return out;
  };

  let changed = false;
  const entries = [];
  const keptIndices = [];
  for (
    let configIndex = 0;
    configIndex < loadedConfig.configs.length;
    configIndex++
  ) {
    const config = loadedConfig.configs[configIndex];
    const basePath =
      config.basePath === undefined
        ? loadedConfig.root
        : resolve(loadedConfig.root, config.basePath);
    if (config.basePath !== undefined && !hasPathUnder(basePath)) {
      changed = true;
      continue;
    }
    const patterns = filterFiles(config.files, basePath);
    const ignores = config.ignores?.filter(pattern =>
      possible(pattern, basePath),
    );
    if (
      patterns?.length === config.files?.length &&
      ignores?.length === config.ignores?.length
    ) {
      entries.push(config);
      keptIndices.push(configIndex);
      continue;
    }
    changed = true;
    if (patterns?.length === 0) continue;
    if (
      config.files === undefined &&
      ignores?.length === 0 &&
      Object.keys(config).every(
        key => key === "ignores" || META_FIELDS.has(key),
      )
    )
      continue;
    entries.push({
      ...config,
      ...(patterns ? { files: patterns } : {}),
      ...(ignores ? { ignores } : {}),
    });
    keptIndices.push(configIndex);
  }
  if (!changed) return loadedConfig;
  const configs = new loadedConfig.configs.constructor(entries, {
    basePath: loadedConfig.root,
    baseConfig: [],
  });
  copyConfigArrayOptions(loadedConfig.configs, configs);
  await configs.normalize();
  return {
    ...loadedConfig,
    configs,
    scopedIndices: Int32Array.from(keptIndices),
  };
}

/**
 * Rebuilds a scoped `ConfigArray` directly from original indices into
 * `loadedConfig.configs`, letting worker threads skip re-sorting and
 * re-matching all input paths when the main thread already pre-matched them.
 */
export async function scopeConfigByIndices(loadedConfig, indices) {
  if (indices === undefined) return loadedConfig;
  const entries = new Array(indices.length);
  for (let i = 0; i < indices.length; i++) {
    entries[i] = loadedConfig.configs[indices[i]];
  }
  const configs = new loadedConfig.configs.constructor(entries, {
    basePath: loadedConfig.root,
    baseConfig: [],
  });
  copyConfigArrayOptions(loadedConfig.configs, configs);
  await configs.normalize();
  return { ...loadedConfig, configs, scopedIndices: indices };
}
