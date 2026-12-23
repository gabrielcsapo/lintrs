import { resolve, sep } from "node:path";
import { copyConfigArrayOptions } from "./config-array.mjs";
import { expandAlternations } from "./glob-match.mjs";

const META_FIELDS = new Set(["name", "basePath"]);

// Reject impossible prefixes and simple glob segments. These are conservative
// checks: ESLint still performs actual matching, ignores, merging and validation.
export async function scopeConfig(loadedConfig, files) {
  if (sep !== "/") return loadedConfig;
  const paths = [...files].sort();
  const prefixes = new Map();
  const segments = paths.map(path => path.split("/"));
  const segmentSet = new Set();
  for (const parts of segments) {
    for (const part of parts) segmentSet.add(part);
  }
  const segmentResults = new Map();

  const hasPrefix = prefix => {
    let cached = prefixes.get(prefix);
    if (cached !== undefined) return cached;
    let lo = 0;
    let hi = paths.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (paths[mid] < prefix) lo = mid + 1;
      else hi = mid;
    }
    cached = paths[lo]?.startsWith(prefix) ?? false;
    prefixes.set(prefix, cached);
    return cached;
  };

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

  const possibleSegments = pattern => {
    if (/[{}[\](!+@|)]/u.test(pattern)) return true;
    const cached = segmentResults.get(pattern);
    if (cached !== undefined) return cached;
    const parts = pattern.split("/");
    if (parts.some(part => part === "." || part === "..")) return true;
    const required = [];
    for (const part of parts) {
      if (part === "" || /^\*+$/u.test(part)) continue;
      if (!part.includes("*") && !part.includes("?")) {
        if (!segmentSet.has(part)) {
          segmentResults.set(pattern, false);
          return false;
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
    const found = segments.some(path => {
      let index = 0;
      for (const segment of path) {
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
    });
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
  const entries = loadedConfig.configs.flatMap(config => {
    const basePath =
      config.basePath === undefined
        ? loadedConfig.root
        : resolve(loadedConfig.root, config.basePath);
    if (config.basePath !== undefined && !hasPathUnder(basePath)) {
      changed = true;
      return [];
    }
    const patterns = filterFiles(config.files, basePath);
    const ignores = config.ignores?.filter(pattern =>
      possible(pattern, basePath),
    );
    if (
      patterns?.length === config.files?.length &&
      ignores?.length === config.ignores?.length
    )
      return [config];
    changed = true;
    if (patterns?.length === 0) return [];
    if (
      config.files === undefined &&
      ignores?.length === 0 &&
      Object.keys(config).every(
        key => key === "ignores" || META_FIELDS.has(key),
      )
    )
      return [];
    return [
      {
        ...config,
        ...(patterns ? { files: patterns } : {}),
        ...(ignores ? { ignores } : {}),
      },
    ];
  });
  if (!changed) return loadedConfig;
  const configs = new loadedConfig.configs.constructor(entries, {
    basePath: loadedConfig.root,
    baseConfig: [],
  });
  copyConfigArrayOptions(loadedConfig.configs, configs);
  await configs.normalize();
  return { ...loadedConfig, configs };
}
