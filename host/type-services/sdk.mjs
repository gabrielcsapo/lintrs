import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { SDK_EMIT_FORMAT_VERSION } from "./sdk-emit.mjs";

const emitScript = fileURLToPath(new URL("./sdk-emit.mjs", import.meta.url));

export function tsrsSdkRoot(root) {
  if (process.env.LINTRS_TSRS_SDK !== undefined)
    return resolve(process.env.LINTRS_TSRS_SDK);
  // Installed distributions ship the pre-emitted SDK next to host/ at <dist>/tsrs-sdk.
  const bundled = join(import.meta.dirname, "../../tsrs-sdk");
  if (existsSync(join(bundled, "package.json"))) return bundled;
  // A checkout resolves the SDK through rustc and cargo metadata, about
  // 100 ms on every lint. Reuse the answer while Cargo.lock is unchanged.
  const checkout = resolve(import.meta.dirname, "../..");
  const cacheFile = join(checkout, "target", "lintrs-tsrs-sdk.json");
  let lockHash;
  try {
    lockHash = createHash("sha256")
      .update(readFileSync(join(checkout, "Cargo.lock")))
      .digest("hex");
    const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
    if (
      cached.lockHash === lockHash &&
      existsSync(join(cached.root, "package.json"))
    )
      return cached.root;
  } catch {}
  const sdk = resolveCheckoutSdk(checkout);
  if (lockHash !== undefined)
    try {
      mkdirSync(dirname(cacheFile), { recursive: true });
      writeFileSync(cacheFile, JSON.stringify({ lockHash, root: sdk }));
    } catch {}
  return sdk;
}

function resolveCheckoutSdk(checkout) {
  const compiler = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
  if (compiler.error !== undefined) throw compiler.error;
  if (compiler.status !== 0) throw new Error(compiler.stderr.trim());
  const target = /^host: (.+)$/mu.exec(compiler.stdout)?.[1];
  if (target === undefined)
    throw new Error("Cannot determine the Rust host target");
  const metadata = spawnSync(
    "cargo",
    [
      "metadata",
      "--locked",
      "--offline",
      "--filter-platform",
      target,
      "--format-version",
      "1",
    ],
    {
      // The pinned tsrs checkout belongs to this lintrs checkout, not the linted project.
      cwd: checkout,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (metadata.error !== undefined) throw metadata.error;
  if (metadata.status !== 0) throw new Error(metadata.stderr.trim());
  // tsrs_api is vendored (vendor/tsrs_api); the SDK lives in the tsrs git
  // checkout, found through any of tsrs's other crates.
  const dependency = JSON.parse(metadata.stdout).packages.find(
    item =>
      item.name.startsWith("tsrs_") &&
      item.source?.startsWith("git+https://github.com/oxc-project/tsrs"),
  );
  if (dependency === undefined)
    throw new Error("The pinned tsrs checkout is missing from Cargo metadata");
  return resolve(dirname(dependency.manifest_path), "../../npm/tsrs");
}

export function sdkFingerprint(sdkRoot) {
  const hash = createHash("sha256");
  hash.update(`format:${SDK_EMIT_FORMAT_VERSION}\n`);
  hash.update(`root:${realpathSync(sdkRoot)}\n`);
  for (const file of ["package.json", "UPSTREAM.json"]) {
    const path = join(sdkRoot, file);
    if (existsSync(path)) {
      hash.update(`${file}:`);
      hash.update(readFileSync(path));
      hash.update("\n");
    }
  }
  // The emitter's own code: a change to how it rewrites the sources must not
  // keep serving output emitted the old way.
  hash.update("emitter:");
  hash.update(readFileSync(emitScript));
  hash.update("\n");
  // Every source file's size and modification time, so an edit to any of
  // them (a working tree in LINTRS_TSRS_SDK) emits afresh.
  const visit = directory => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) {
        const stat = statSync(path);
        hash.update(`${path}:${stat.size}:${stat.mtimeMs}\n`);
      }
    }
  };
  visit(join(sdkRoot, "src"));
  return hash.digest("hex").slice(0, 16);
}

function cacheBaseCandidates() {
  const checkout = resolve(import.meta.dirname, "../..");
  const candidates = [];
  if (existsSync(join(checkout, "Cargo.lock")))
    candidates.push(join(checkout, "target"));
  if (process.env.LINTRS_CACHE_DIR !== undefined)
    candidates.push(resolve(process.env.LINTRS_CACHE_DIR));
  candidates.push(join(homedir(), ".cache", "lintrs"));
  candidates.push(join(tmpdir(), "lintrs-cache"));
  return candidates;
}

/**
 * Ensures a plain-ESM `dist/` tree exists for `sdkRoot`. Pre-built packages
 * (`pack:npm`, `dist`) already ship `dist/api/sync/api.js` and return
 * immediately; raw source checkouts are pre-emitted once into a deterministic
 * cache directory via an atomic rename.
 */
export function ensureCompiledSdk(sdkRoot) {
  const resolved = resolve(sdkRoot);
  // Only a package that ships no sources is used as it is: a checkout's
  // `dist/` may be older than its `src/`.
  if (
    !existsSync(join(resolved, "src")) &&
    existsSync(join(resolved, "dist/api/sync/api.js"))
  )
    return resolved;
  const dirName = `tsrs-sdk-esm-${sdkFingerprint(resolved)}`;
  const candidates = cacheBaseCandidates();
  for (const base of candidates) {
    const existing = join(base, dirName);
    if (existsSync(join(existing, "dist/api/sync/api.js"))) return existing;
  }
  let lastError;
  for (const base of candidates) {
    const cached = join(base, dirName);
    const staged = `${cached}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    try {
      mkdirSync(base, { recursive: true });
      // Run stripTypeScriptTypes in a short-lived --no-warnings subprocess so
      // cold cache population never leaks ExperimentalWarning onto stderr.
      const emitted = spawnSync(
        process.execPath,
        ["--no-warnings", emitScript, resolved, staged],
        { encoding: "utf8" },
      );
      if (emitted.error !== undefined) throw emitted.error;
      if (emitted.status !== 0)
        throw new Error(
          emitted.stderr.trim() || `Failed to pre-emit tsrs SDK at ${resolved}`,
        );
      try {
        renameSync(staged, cached);
      } catch (error) {
        if (!existsSync(join(cached, "dist/api/sync/api.js"))) throw error;
      }
      return cached;
    } catch (error) {
      lastError = error;
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
  }
  throw lastError;
}

const loadedSdks = new Map();

export function loadSdk(root) {
  const dist = join(ensureCompiledSdk(tsrsSdkRoot(root)), "dist");
  const key = `${dist}\0${process.env.LINTRS_IN_PROCESS_BINDING ?? ""}`;
  let pending = loadedSdks.get(key);
  if (pending === undefined) {
    pending = loadSdkUncached(dist);
    loadedSdks.set(key, pending);
    pending.catch(() => loadedSdks.delete(key));
  }
  return pending;
}

async function loadSdkUncached(dist) {
  if (process.env.LINTRS_IN_PROCESS_BINDING !== undefined) {
    const { installInProcessClient } = await import("../in-process.mjs");
    installInProcessClient(dist);
  }
  const [api, ast, nodes] = await Promise.all([
    import(pathToFileURL(join(dist, "api/sync/api.js")).href),
    import(pathToFileURL(join(dist, "ast/index.js")).href),
    import(pathToFileURL(join(dist, "api/node/node.js")).href),
  ]);
  // A source file's path and name are decoded from its buffer on every read,
  // and type queries read the path for each node they pass: over 2 GB of
  // strings on a large project. Neither changes for a file, so keep the first.
  memoizeGetters(nodes.RemoteSourceFile?.prototype, ["path", "fileName"]);
  return { api, ast };
}

function memoizeGetters(prototype, keys) {
  for (const key of keys) {
    const descriptor =
      prototype && Object.getOwnPropertyDescriptor(prototype, key);
    if (typeof descriptor?.get !== "function") continue;
    Object.defineProperty(prototype, key, {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() {
        const value = descriptor.get.call(this);
        Object.defineProperty(this, key, { value, enumerable: false });
        return value;
      },
    });
  }
}
