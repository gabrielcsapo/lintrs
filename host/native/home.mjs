import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

const extension = process.platform === "darwin" ? "dylib" : "so";
const libraryName = `liblintrs.${extension}`;
const ABI_PATTERN =
  /lintrs\/[0-9A-Za-z._+-]+\/native-\d+\/tsrs-[0-9a-f]+\/rustc-[0-9A-Za-z._+-]+\/[0-9A-Za-z._+-]+/u;

function targetName() {
  const suffix = process.platform === "linux" ? "-gnu" : "";
  return `${process.platform}-${process.arch}${suffix}`;
}

function cliManifestVersion() {
  try {
    const manifest = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../../package.json"), "utf8"),
    );
    return manifest.name === "@lintrs/cli" ? manifest.version : undefined;
  } catch {
    return undefined;
  }
}

// npm layout when @lintrs/cli/native is imported directly from Node without
// the bin/lintrs.js launcher setting LINTRS_IN_PROCESS_BINDING: resolve
// @lintrs/<target> from this package first (works under strict pnpm optional
// dependencies) and then from the working directory.
function npmRuntime() {
  const name = `@lintrs/${targetName()}`;
  const expectedVersion = cliManifestVersion();
  for (const base of [import.meta.filename, join(process.cwd(), "noop.js")]) {
    const require = createRequire(base);
    for (const resolveFrom of [
      () => require,
      () => createRequire(require.resolve("@lintrs/cli/package.json")),
    ]) {
      let manifestPath;
      try {
        manifestPath = resolveFrom().resolve(`${name}/package.json`);
      } catch {
        continue;
      }
      const dir = dirname(manifestPath);
      const version = JSON.parse(readFileSync(manifestPath, "utf8")).version;
      if (expectedVersion !== undefined && version !== expectedVersion) {
        throw new Error(
          `${name}@${version} does not match @lintrs/cli@${expectedVersion}; ` +
            `install @lintrs/cli@${expectedVersion}`,
        );
      }
      if (existsSync(join(dir, "lib", libraryName))) return dir;
    }
  }
  return undefined;
}

// The assembled native layout: { bin, lib } produced by
// scripts/build-native.mjs (a dist ships lib/ next to host/; npm ships
// @lintrs/<target>; the sdk ships separately — see sdkDeps()).
export function nativeHome() {
  const candidates = [
    process.env.LINTRS_NATIVE_HOME,
    // npm layout: the launcher points LINTRS_IN_PROCESS_BINDING at
    // <platform-package>/lib/liblintrs.node.
    process.env.LINTRS_IN_PROCESS_BINDING !== undefined
      ? dirname(dirname(process.env.LINTRS_IN_PROCESS_BINDING))
      : undefined,
    resolve(import.meta.dirname, "../../target/lintrs-native"),
    resolve(import.meta.dirname, "../.."), // dist: host/../lib
  ];
  for (const candidate of candidates) {
    if (
      candidate !== undefined &&
      existsSync(join(candidate, "lib", libraryName))
    )
      return candidate;
  }
  const npm = npmRuntime();
  if (npm !== undefined) return npm;
  throw new Error(
    "The lintrs native layout is missing; run npm run build:native " +
      "(or set LINTRS_NATIVE_HOME to a directory containing lib/)",
  );
}

// The rule API dylib (lintrs-rule-api): what rule crates compile and link
// against as `lintrs`.
export function nativeLibrary() {
  const library = join(nativeHome(), "lib", `liblintrs_rule_api.${extension}`);
  if (!existsSync(library))
    throw new Error(
      `${library} is missing: this native layout predates the lintrs rule ` +
        "API library; rebuild it with npm run build:native",
    );
  return library;
}

function lintrsVersion() {
  for (const manifest of [
    join(nativeHome(), "package.json"),
    resolve(import.meta.dirname, "../../package.json"),
  ]) {
    try {
      return JSON.parse(readFileSync(manifest, "utf8")).version;
    } catch {}
  }
  return "unknown";
}

// npm layout: rule authors install @lintrs/sdk, whose optional dependency
// @lintrs/sdk-<target> holds deps/. Resolve it from the project (where it is
// installed) and from this host, directly (hoisted layouts) or through
// @lintrs/sdk (pnpm, where the platform package is not hoisted).
function npmSdk() {
  const name = `@lintrs/sdk-${targetName()}`;
  for (const base of [join(process.cwd(), "noop.js"), import.meta.filename]) {
    const require = createRequire(base);
    for (const resolveFrom of [
      () => require,
      () => createRequire(require.resolve("@lintrs/sdk/package.json")),
    ]) {
      let manifest;
      try {
        manifest = resolveFrom().resolve(`${name}/package.json`);
      } catch {
        continue;
      }
      return {
        name,
        deps: join(dirname(manifest), "deps"),
        version: JSON.parse(readFileSync(manifest, "utf8")).version,
      };
    }
  }
  return undefined;
}

// The rule-crate SDK (sdk/deps) is not part of the runtime; resolve it via
// LINTRS_SDK_DIR, then <prefix>/sdk next to lib/ (release tarballs), then the
// @lintrs/sdk npm package, then the dev layout.
export function sdkDeps() {
  const configured = [
    process.env.LINTRS_SDK_DIR && join(process.env.LINTRS_SDK_DIR, "deps"),
    join(nativeHome(), "sdk", "deps"),
  ];
  for (const candidate of configured)
    if (candidate !== undefined && existsSync(candidate)) return candidate;
  const npm = npmSdk();
  if (npm !== undefined) {
    const version = lintrsVersion();
    // Rule crates link against this exact build, so a different SDK
    // version would fail later with confusing rustc or ABI errors.
    if (npm.version !== version)
      throw new Error(
        `${npm.name}@${npm.version} does not match lintrs ${version}; ` +
          `install @lintrs/sdk@${version}`,
      );
    if (existsSync(npm.deps)) return npm.deps;
  }
  const development = resolve(
    import.meta.dirname,
    "../../target/lintrs-native/sdk/deps",
  );
  if (existsSync(development)) return development;
  const artifact = `lintrs-sdk-${lintrsVersion()}-${targetName()}.tar.gz`;
  throw new Error(
    `Compiling rule crates from source needs the lintrs SDK. Install it ` +
      `with npm i -D @lintrs/sdk@${lintrsVersion()}, or download ` +
      `${artifact} and extract it into ${join(nativeHome(), "sdk")} ` +
      `(or set LINTRS_SDK_DIR). Prebuilt rule packages need no SDK`,
  );
}

export function nativeDeps() {
  return sdkDeps();
}

export function nativeBinding() {
  return join(nativeHome(), "lib", "liblintrs.node");
}

// Loads the binding on this thread and keeps it for the thread's life. On
// Linux, when a worker thread that loaded an addon exits, Node unloads it
// unless another thread still holds it, unmapping code the threads it started
// still run (SIGSEGV); macOS never unloads it. A thread that starts worker
// threads which may load the binding calls this first.
export function pinNativeBinding() {
  const path = process.env.LINTRS_IN_PROCESS_BINDING;
  try {
    return createRequire(import.meta.url)(
      path !== undefined && isAbsolute(path) ? path : nativeBinding(),
    );
  } catch {
    // Without a loadable binding no worker loads one either; the threads
    // that need it report why.
    return undefined;
  }
}

function readEmbeddedAbi(libDir) {
  if (!existsSync(libDir)) return undefined;
  for (const file of [
    "liblintrs_rule_api.dylib",
    "liblintrs_rule_api.so",
    "liblintrs.dylib",
    "liblintrs.so",
    ...readdirSync(libDir).filter(name => name === "liblintrs.node"),
  ]) {
    const candidate = join(libDir, file);
    if (!existsSync(candidate)) continue;
    const text = readFileSync(candidate).toString("latin1");
    const match = ABI_PATTERN.exec(text);
    if (match !== null) return match[0];
  }
  return undefined;
}

// The ABI fingerprint a native layout was built with; rule libraries and
// prebuilt packages must match it exactly. `runtimeDir` defaults to
// `nativeHome()` and may point to a foreign-platform runtime package when
// generating build metadata for cross-platform targets.
export function nativeAbi(runtimeDir) {
  const home = runtimeDir === undefined ? nativeHome() : resolve(runtimeDir);
  const manifestPath = join(home, "package.json");
  if (existsSync(manifestPath)) {
    try {
      const abi = JSON.parse(readFileSync(manifestPath, "utf8"))?.lintrs?.abi;
      if (typeof abi === "string" && abi.length > 0) return abi;
    } catch {}
  }
  const bindingPath = join(home, "lib", "liblintrs.node");
  const require = createRequire(import.meta.url);
  let loadError;
  if (existsSync(bindingPath)) {
    try {
      const binding = require(bindingPath);
      if (typeof binding.nativeAbi !== "function")
        throw new Error(`${bindingPath} does not export nativeAbi`);
      return binding.nativeAbi();
    } catch (error) {
      if (String(error?.message).includes("does not export nativeAbi"))
        throw error;
      loadError = error;
    }
  }
  const embedded = readEmbeddedAbi(join(home, "lib"));
  if (embedded !== undefined) return embedded;
  if (loadError !== undefined) throw loadError;
  throw new Error(`Cannot determine native ABI fingerprint from ${home}`);
}
