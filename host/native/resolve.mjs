import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";

import { buildCrate, platformKey } from "./build.mjs";
import { nativeAbi, nativeHome } from "./home.mjs";

export function nativeLibraryKey(meta) {
  const prebuiltEnv = process.env.LINTRS_NATIVE_PREBUILT ?? "";
  return JSON.stringify([
    meta.root,
    meta.crate,
    meta.prebuilt,
    meta.bundled,
    prebuiltEnv,
    prebuiltEnv.includes("plugin:") ? meta.plugin : "",
    process.env.LINTRS_NO_NATIVE_BUILD ?? "",
  ]);
}

// Keep this cache local to a lint invocation so later jobs still observe edits.
export function createNativeLibraryResolver(
  resolveLibrary = resolveNativeLibrary,
  preResolved,
) {
  const libraries =
    preResolved === undefined ? new Map() : new Map(preResolved);
  return meta => {
    const key = nativeLibraryKey(meta);
    if (!libraries.has(key)) libraries.set(key, resolveLibrary(meta));
    return libraries.get(key);
  };
}

function normalizeSlashes(value) {
  return value.replaceAll("\\", "/").replace(/\/+$/u, "");
}

function safeRealpath(path) {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function readCratePackageName(crateDir) {
  const manifestPath = join(crateDir, "Cargo.toml");
  if (!existsSync(manifestPath)) return undefined;
  try {
    const manifest = readFileSync(manifestPath, "utf8");
    return /^\s*name\s*=\s*"([^"]+)"/mu.exec(manifest)?.[1];
  } catch {
    return undefined;
  }
}

export function parsePrebuiltOverrides(
  raw = process.env.LINTRS_NATIVE_PREBUILT,
) {
  if (raw === undefined || raw.trim() === "") return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(
        `Invalid JSON in LINTRS_NATIVE_PREBUILT: ${error.message}`,
        {
          cause: error,
        },
      );
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error(
        "LINTRS_NATIVE_PREBUILT JSON must be an object mapping crate selectors to prebuilt directories",
      );
    return Object.entries(parsed).map(([selector, targetDir]) => {
      if (typeof targetDir !== "string" || targetDir.trim() === "")
        throw new Error(
          `LINTRS_NATIVE_PREBUILT entry "${selector}" must map to a non-empty directory path`,
        );
      return [selector.trim(), targetDir.trim()];
    });
  }
  const entries = [];
  let sawWildcard = false;
  for (const part of trimmed.split(delimiter)) {
    const item = part.trim();
    if (item === "") continue;
    const eq = item.indexOf("=");
    if (eq === -1) {
      if (sawWildcard) {
        throw new Error(
          "Multiple unkeyed entries in LINTRS_NATIVE_PREBUILT; use <crate>=<dir> pairs when mapping multiple crates",
        );
      }
      sawWildcard = true;
      entries.push(["*", item]);
    } else {
      const selector = item.slice(0, eq).trim();
      const targetDir = item.slice(eq + 1).trim();
      if (selector === "" || targetDir === "") {
        throw new Error(
          `Invalid entry "${item}" in LINTRS_NATIVE_PREBUILT; expected <crate>=<dir>`,
        );
      }
      if (selector === "*") sawWildcard = true;
      entries.push([selector, targetDir]);
    }
  }
  return entries;
}

function matchesCrateSelector(selector, meta, crateDir, crateReal, cargoName) {
  if (selector === "*") return true;
  if (selector.startsWith("plugin:"))
    return meta.plugin === selector.slice("plugin:".length);
  if (crateDir === undefined) return false;
  const resolvedSelector = resolve(process.cwd(), selector);
  if (resolvedSelector === crateDir) return true;
  if (crateReal !== undefined) {
    const selectorReal = safeRealpath(resolvedSelector);
    if (selectorReal !== undefined && selectorReal === crateReal) return true;
  }
  const normSelector = normalizeSlashes(selector).replace(/^\.\//u, "");
  if (!isAbsolute(selector) && normSelector.includes("/")) {
    const normCrate = normalizeSlashes(crateDir);
    if (
      normCrate === normSelector ||
      normCrate.endsWith(`/${normSelector}`) ||
      (crateReal !== undefined &&
        normalizeSlashes(crateReal).endsWith(`/${normSelector}`))
    ) {
      return true;
    }
  }
  if (!normSelector.includes("/") && cargoName !== undefined) {
    return (
      normSelector === cargoName ||
      normSelector === cargoName.replaceAll("-", "_")
    );
  }
  return false;
}

function loadPrebuiltManifest(manifestPath, label) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const { library, abi } = manifest.lintrs ?? {};
  if (library === undefined)
    throw new Error(
      `${label} has no "lintrs".library entry in its package.json`,
    );
  const expected = nativeAbi();
  if (abi !== expected)
    throw new Error(
      `${label} was built for ABI "${abi}" but this lintrs is ` +
        `"${expected}"; install the rule package matching your lintrs version`,
    );
  const path = join(manifestPath, "..", library);
  if (!existsSync(path))
    throw new Error(`${label} is missing its rule library ${path}`);
  return resolve(path);
}

function resolveOverrideDirectory(meta, crateDir) {
  const overrides = parsePrebuiltOverrides();
  if (overrides.length === 0) return undefined;
  const crateReal = crateDir === undefined ? undefined : safeRealpath(crateDir);
  let cargoNameLoaded = false;
  let cargoName;
  const getCargoName = () => {
    if (!cargoNameLoaded) {
      cargoNameLoaded = true;
      cargoName =
        crateDir === undefined ? undefined : readCratePackageName(crateDir);
    }
    return cargoName;
  };
  for (const [selector, targetDir] of overrides) {
    if (
      matchesCrateSelector(
        selector,
        meta,
        crateDir,
        crateReal,
        selector.includes("/") ||
          selector === "*" ||
          selector.startsWith("plugin:")
          ? undefined
          : getCargoName(),
      )
    ) {
      return resolve(process.cwd(), targetDir);
    }
  }
  return undefined;
}

// meta.lintrs → the rule library on disk. `LINTRS_NATIVE_PREBUILT` overrides
// take precedence (for hermetic build systems that compile local crates ahead
// of time), followed by `meta.prebuilt` packages, followed by building `crate`
// from source unless `LINTRS_NO_NATIVE_BUILD=1` forbids Cargo builds.
export function resolveNativeLibrary(meta) {
  const { plugin, rule, crate, prebuilt, bundled, root } = meta;
  const crateDir = crate === undefined ? undefined : resolve(root, crate);
  const overrideDir = resolveOverrideDirectory(meta, crateDir);
  if (overrideDir !== undefined) {
    const manifestPath = join(overrideDir, "package.json");
    if (!existsSync(manifestPath))
      throw new Error(
        `Cannot resolve prebuilt native rules in ${overrideDir} for ` +
          `${plugin}/${rule}: missing package.json`,
      );
    return loadPrebuiltManifest(manifestPath, overrideDir);
  }
  if (bundled !== undefined) {
    const manifestPath = join(nativeHome(), "rules", bundled, "package.json");
    if (!existsSync(manifestPath))
      throw new Error(
        `${plugin}/${rule} ships with lintrs, but ${manifestPath} is missing`,
      );
    return loadPrebuiltManifest(manifestPath, manifestPath);
  }
  if (prebuilt !== undefined) {
    const key = platformKey();
    const packageName = prebuilt[key];
    if (packageName !== undefined) {
      if (
        isAbsolute(packageName) ||
        packageName.startsWith("./") ||
        packageName.startsWith("../")
      ) {
        const directManifest = join(resolve(root, packageName), "package.json");
        if (existsSync(directManifest))
          return loadPrebuiltManifest(directManifest, packageName);
      }
      const require = createRequire(join(root, "noop.js"));
      let manifestPath;
      try {
        manifestPath = require.resolve(`${packageName}/package.json`);
      } catch (error) {
        throw new Error(
          `Cannot resolve the prebuilt native rules package ` +
            `${packageName} for ${plugin}/${rule} from ${root}: ${error.message}`,
        );
      }
      return loadPrebuiltManifest(manifestPath, packageName);
    }
  }
  if (crateDir !== undefined) {
    if (
      process.env.LINTRS_NO_NATIVE_BUILD === "1" ||
      process.env.LINTRS_NO_NATIVE_BUILD === "true"
    ) {
      throw new Error(
        `Compiling native rule crate ${crateDir} for ${plugin}/${rule} from ` +
          "source is disabled (LINTRS_NO_NATIVE_BUILD=1); provide a prebuilt " +
          "package via LINTRS_NATIVE_PREBUILT or nativePlugin({ prebuilt })",
      );
    }
    return buildCrate(crateDir);
  }
  throw new Error(
    `The native rule ${plugin}/${rule} ships neither a crate nor a ` +
      `prebuilt package for ${platformKey()}`,
  );
}
