#!/usr/bin/env node
// Builds, checks, or packages a native rule crate against the installed lintrs
// facade, or emits rustc flags and ABI manifests for hermetic build systems.
//
//   lintrs-native <crate-dir>                        → build into cache
//   lintrs-native <crate-dir> --out <dir>            → platform package
//   lintrs-native <crate-dir> --check [--no-fmt]     → cargo fmt + clippy
//   lintrs-native --rustc-flags <out> [--manifest <out>] [--runtime-dir <dir>] [--sdk-dir <dir>]
//
// Rule crates must NOT declare `lintrs` as a Cargo dependency: they compile
// against the rule API dylib (lintrs-rule-api, named `lintrs`) via --extern so
// exactly one copy of it, tsrs and serde_json exists in the linting process.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, platform as osPlatform } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { nativeAbi, nativeDeps, nativeLibrary } from "./home.mjs";

const libraryExtension = process.platform === "darwin" ? "dylib" : "so";

export function platformKey() {
  return `${osPlatform()}-${process.arch}${osPlatform() === "linux" ? "-gnu" : ""}`;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(" ")} failed`);
}

// A rule crate must consume the facade through --extern, never through a
// Cargo dependency (that would statically embed a second lintrs+tsrs copy).
function checkManifest(crateDir) {
  const manifestPath = join(crateDir, "Cargo.toml");
  if (!existsSync(manifestPath))
    throw new Error(`No Cargo.toml in ${crateDir}`);
  const manifest = readFileSync(manifestPath, "utf8");
  const header = /^\[([^\]]+)\]$/gmu;
  const marks = [...manifest.matchAll(header)];
  const declared = [];
  for (const [index, mark] of marks.entries()) {
    const section = mark[1].trim();
    const body = manifest.slice(
      mark.index + mark[0].length,
      marks[index + 1]?.index,
    );
    if (!/^(?:dev-|build-)?dependencies\b/u.test(section)) continue;
    if (/^\s*lintrs\s*=/mu.test(body))
      throw new Error(
        `${manifestPath} depends on the lintrs crate; rule crates compile ` +
          "against lintrs through --extern instead — remove the dependency",
      );
    for (const dep of body.matchAll(/^\s*([A-Za-z0-9_-]+)\s*=/gmu))
      declared.push(dep[1]);
  }
  // Any crate in the rule API's graph (the sdk ships exactly that closure)
  // cannot be a plugin dependency: rustc would see two candidates for the
  // name (the sdk's --extern artifact and the plugin's own build) and either
  // fail with an ambiguity error or, worse, link an ABI-incompatible instance
  // at the boundary. Boundary types must come through the facade instead.
  const provided = new Set(
    readdirSync(nativeDeps())
      .map(
        file =>
          /^lib(.+)-[0-9a-f]{16}\.(?:rlib|rmeta|dylib|so)$/u.exec(file)?.[1],
      )
      .filter(Boolean),
  );
  const collisions = declared.filter(dep =>
    provided.has(dep.replaceAll("-", "_")),
  );
  if (collisions.length > 0)
    throw new Error(
      `${manifestPath} depends on ${collisions.join(", ")}, which ` +
        `the lintrs rule API already ships in its dependency graph; rule ` +
        `crates cannot depend on crates it contains — use the facade's ` +
        `re-exports (lintrs::native::serde, lintrs::native::serde_json, ` +
        `lintrs::native::Value, lintrs::ts::*) or a crate outside the sdk`,
    );
  const crateTypeCdylib = /crate-type\s*=\s*\[[^\]]*"cdylib"/u.test(manifest);
  const name = /^\s*name\s*=\s*"([^"]+)"/mu.exec(manifest)?.[1];
  if (name === undefined)
    throw new Error(`${manifestPath} does not name a package`);
  return { name, crateTypeCdylib };
}

function hashCrate(crateDir) {
  const hash = createHash("sha256");
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "target" || entry.name === ".git") continue;
        walk(path);
      } else {
        hash.update(relative(crateDir, path));
        hash.update(readFileSync(path));
      }
    }
  };
  walk(crateDir);
  return hash.digest("hex");
}

export function cacheRoot() {
  return join(
    process.env.LINTRS_CACHE_DIR ?? join(homedir(), ".cache", "lintrs"),
    "native-rules",
  );
}

// mkdir is atomic on every supported filesystem; the lock dir holds a
// done-marker so crashed builds can be retried.
function withLock(directory, action) {
  const lock = `${directory}.lock`;
  for (let attempt = 0; attempt < 1200; attempt += 1) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (attempt === 1199)
        throw new Error(`Timed out waiting for the build lock ${lock}`);
      const until = Date.now() + 100;
      while (Date.now() < until);
    }
  }
  try {
    return action();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// Selects the rustc matching `abi`'s compiler fingerprint (`rustc-<version>`).
function resolveToolchainEnv(abi) {
  const fingerprintRustc = /\/rustc-([^/]+)/u.exec(abi)?.[1];
  const installHint =
    `install it with \`rustup toolchain install ${fingerprintRustc}\` ` +
    "or use a prebuilt rule package";
  const toolchainEnv = {};
  const rustup = spawnSync("rustup", ["--version"], { encoding: "utf8" });
  if (rustup.error === undefined && rustup.status === 0) {
    // rustup selects the toolchain: use the fingerprint's rustc no matter
    // what the caller's default toolchain is.
    const probe = spawnSync("rustc", ["-V"], {
      encoding: "utf8",
      env: { ...process.env, RUSTUP_TOOLCHAIN: fingerprintRustc },
    });
    const version = probe.stdout?.trim();
    if (
      probe.error !== undefined ||
      probe.status !== 0 ||
      !version.startsWith(`rustc ${fingerprintRustc}`)
    )
      throw new Error(
        `Native rule crates must be built with rustc ${fingerprintRustc}; ` +
          installHint,
      );
    toolchainEnv.RUSTUP_TOOLCHAIN = fingerprintRustc;
  } else {
    let rustc;
    try {
      rustc = execFileSync("rustc", ["-V"], { encoding: "utf8" }).trim();
    } catch {
      throw new Error(
        "Building a native rule crate requires the Rust toolchain on PATH " +
          `(this lintrs needs rustc ${fingerprintRustc}); install it from ` +
          "https://rustup.rs or use a prebuilt rule package",
      );
    }
    if (!rustc.startsWith(`rustc ${fingerprintRustc}`))
      throw new Error(
        `Native rule crates must be built with rustc ${fingerprintRustc} ` +
          `(found ${rustc}); ${installHint}`,
      );
  }
  return toolchainEnv;
}

// Every crate in the sdk (the rule API's dependency closure) is offered via
// --extern so types shared with the facade (serde_json::Value, tsrs AST) are
// the exact same crate instances; any other crate a rule uses must be one of
// its own Cargo dependencies.
function sdkExternFlags(depsDir) {
  const externs = [];
  for (const file of readdirSync(depsDir).sort()) {
    const match = /^lib(.+)-[0-9a-f]{16}\.rlib$/u.exec(file);
    if (match === null || match[1].startsWith("lintrs")) continue;
    externs.push("--extern", `${match[1]}=${join(depsDir, file)}`);
  }
  return externs;
}

function detectLibraryFormat(runtimeLib) {
  if (
    existsSync(join(runtimeLib, "liblintrs_rule_api.dylib")) ||
    existsSync(join(runtimeLib, "liblintrs.dylib"))
  ) {
    return { ext: "dylib", isDarwin: true };
  }
  if (
    existsSync(join(runtimeLib, "liblintrs_rule_api.so")) ||
    existsSync(join(runtimeLib, "liblintrs.so"))
  ) {
    return { ext: "so", isDarwin: false };
  }
  return {
    ext: libraryExtension,
    isDarwin: process.platform === "darwin",
  };
}

function readPackageVersion(dir) {
  const manifestPath = join(dir, "package.json");
  if (!existsSync(manifestPath)) return undefined;
  return JSON.parse(readFileSync(manifestPath, "utf8")).version;
}

/**
 * Returns the deterministic `rustc` flags needed to compile a native rule
 * `cdylib` against a lintrs runtime and SDK without invoking Cargo (for
 * example from Bazel `rust_shared_library`, Buck2, or Nix).
 */
export function nativeRustcFlags({ runtimeDir, sdkDir } = {}) {
  if (runtimeDir !== undefined && sdkDir !== undefined) {
    const runtimeVersion = readPackageVersion(resolve(runtimeDir));
    const sdkVersion = readPackageVersion(resolve(sdkDir));
    if (
      runtimeVersion !== undefined &&
      sdkVersion !== undefined &&
      runtimeVersion !== sdkVersion
    ) {
      throw new Error(
        `Lintrs runtime (${runtimeVersion}) and SDK (${sdkVersion}) versions must match`,
      );
    }
  }
  const runtimeLib =
    runtimeDir !== undefined
      ? join(resolve(runtimeDir), "lib")
      : dirname(nativeLibrary());
  const { ext, isDarwin } = detectLibraryFormat(runtimeLib);
  const ruleApi = join(runtimeLib, `liblintrs_rule_api.${ext}`);
  const fallbackLib = join(runtimeLib, `liblintrs.${ext}`);
  const lintrsExtern = existsSync(ruleApi)
    ? ruleApi
    : runtimeDir !== undefined && existsSync(fallbackLib)
      ? fallbackLib
      : (() => {
          throw new Error(`Missing rule API library at ${ruleApi}`);
        })();
  const depsDir =
    sdkDir !== undefined
      ? existsSync(join(resolve(sdkDir), "deps"))
        ? join(resolve(sdkDir), "deps")
        : resolve(sdkDir)
      : nativeDeps();
  if (!existsSync(depsDir))
    throw new Error(`Missing lintrs SDK deps directory at ${depsDir}`);
  return [
    "-Cprefer-dynamic",
    ...(isDarwin ? ["-Clink-arg=-Wl,-undefined,dynamic_lookup"] : []),
    "--extern",
    `lintrs=${lintrsExtern}`,
    `-Ldependency=${runtimeLib}`,
    `-Ldependency=${depsDir}`,
    ...sdkExternFlags(depsDir),
  ];
}

/**
 * Builds the `package.json` metadata object for a prebuilt native rule bundle
 * (`{ lintrs: { library, abi } }`). `runtimeDir` may point at a target
 * platform's `@lintrs/<platform>` package when cross-packaging.
 */
export function nativePrebuiltManifest({
  runtimeDir,
  library,
  name,
  version,
} = {}) {
  const abi = nativeAbi(runtimeDir);
  const { ext } =
    runtimeDir !== undefined
      ? detectLibraryFormat(join(resolve(runtimeDir), "lib"))
      : { ext: libraryExtension };
  return {
    ...(name !== undefined ? { name } : {}),
    ...(version !== undefined ? { version } : {}),
    lintrs: {
      library: library ?? `rules.${ext}`,
      abi,
    },
  };
}

/**
 * Builds `crateDir` and returns the path of the produced rule library.
 * Results are cached under LINTRS_CACHE_DIR / ~/.cache/lintrs keyed by the ABI
 * fingerprint and the crate contents.
 */
export function buildCrate(crateDir) {
  crateDir = resolve(crateDir);
  const { name, crateTypeCdylib } = checkManifest(crateDir);
  const abi = nativeAbi();
  const key = createHash("sha256")
    .update(abi)
    .update(hashCrate(crateDir))
    .digest("hex")
    .slice(0, 24);
  const entry = join(cacheRoot(), `${name.replaceAll("-", "_")}-${key}`);
  const library = join(
    entry,
    `lib${name.replaceAll("-", "_")}.${libraryExtension}`,
  );
  if (existsSync(library)) return library;
  mkdirSync(cacheRoot(), { recursive: true });
  return withLock(entry, () => {
    if (existsSync(library)) return library;
    const toolchainEnv = resolveToolchainEnv(abi);
    const target = join(entry, "target");
    const rustflags =
      process.platform === "darwin"
        ? "-C prefer-dynamic -C link-args=-Wl,-undefined,dynamic_lookup"
        : "-C prefer-dynamic";
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, "build.log"), `cargo rustc\n`);
    const deps = nativeDeps();
    const externs = sdkExternFlags(deps);
    run(
      "cargo",
      [
        "rustc",
        "--release",
        "--lib",
        ...(crateTypeCdylib ? [] : ["--crate-type", "cdylib"]),
        "--manifest-path",
        join(crateDir, "Cargo.toml"),
        "--target-dir",
        target,
        "--",
        "--extern",
        `lintrs=${nativeLibrary()}`,
        ...externs,
        "-L",
        `dependency=${deps}`,
      ],
      { env: { ...process.env, RUSTFLAGS: rustflags, ...toolchainEnv } },
    );
    const release = join(target, "release");
    const built = readdirSync(release).find(
      file =>
        file.startsWith(`lib${name.replaceAll("-", "_")}`) &&
        file.endsWith(`.${libraryExtension}`),
    );
    if (built === undefined)
      throw new Error(`cargo produced no cdylib in ${release}`);
    cpSync(join(release, built), library);
    writeFileSync(
      join(entry, "build.log"),
      `built ${new Date().toISOString()}\n`,
    );
    rmSync(target, { recursive: true, force: true });
    return library;
  });
}

/**
 * Validates `crateDir`'s manifest, optionally runs `cargo fmt --check`, and
 * runs `cargo clippy` against the ABI-matched `rustc` and lintrs SDK closure.
 */
export function checkCrate(
  crateDir,
  { fmt = true, clippyArgs = ["-D", "warnings"] } = {},
) {
  crateDir = resolve(crateDir);
  const { crateTypeCdylib } = checkManifest(crateDir);
  const abi = nativeAbi();
  const toolchainEnv = resolveToolchainEnv(abi);
  const manifestPath = join(crateDir, "Cargo.toml");
  const env = {
    ...process.env,
    RUSTFLAGS: "-C prefer-dynamic",
    ...toolchainEnv,
  };
  if (fmt) {
    run("cargo", ["fmt", "--manifest-path", manifestPath, "--check"], { env });
  }
  const deps = nativeDeps();
  const externs = sdkExternFlags(deps);
  const locked = existsSync(join(crateDir, "Cargo.lock")) ? ["--locked"] : [];
  run(
    "cargo",
    [
      "clippy",
      ...locked,
      "--lib",
      ...(crateTypeCdylib ? [] : ["--crate-type", "cdylib"]),
      "--manifest-path",
      manifestPath,
      "--target-dir",
      join(cacheRoot(), "clippy"),
      "--",
      "--extern",
      `lintrs=${nativeLibrary()}`,
      ...externs,
      "-L",
      `dependency=${deps}`,
      ...clippyArgs,
    ],
    { env },
  );
}

/** Packages an already-buildable crate as a prebuilt platform package. */
export function packageCrate(crateDir, outDir) {
  const library = buildCrate(crateDir);
  mkdirSync(outDir, { recursive: true });
  const file = basename(library);
  cpSync(library, join(outDir, file));
  const manifest = readFileSync(join(resolve(crateDir), "Cargo.toml"), "utf8");
  const pkg = /name\s*=\s*"([^"]+)"/u.exec(manifest)?.[1];
  const version = /version\s*=\s*"([^"]+)"/u.exec(manifest)?.[1] ?? "0.0.0";
  writeFileSync(
    join(outDir, "package.json"),
    JSON.stringify(
      nativePrebuiltManifest({
        library: file,
        name: `lintrs-rule-${pkg}-${platformKey()}`,
        version,
      }),
      null,
      2,
    ) + "\n",
  );
  return join(outDir, file);
}

function writeCliOutput(destination, text) {
  if (destination === "-") {
    process.stdout.write(text);
    return;
  }
  const resolved = resolve(destination);
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, text);
}

const USAGE = `usage:
  lintrs-native <crate-dir>                        build crate into cache
  lintrs-native <crate-dir> --out <dir>            package prebuilt library
  lintrs-native <crate-dir> --check [--no-fmt]     run cargo fmt + clippy
  lintrs-native --rustc-flags <file|-> [--manifest <file|->] [--runtime-dir <dir>] [--sdk-dir <dir>] [--library <name>]
`;

if (process.argv[1] !== undefined && existsSync(process.argv[1])) {
  // Compare realpaths: invocation through a symlinked prefix (e.g. /tmp on
  // macOS or node_modules/.bin/lintrs-native) must still recognize itself.
  const invoked = realpathSync(process.argv[1]);
  const self = realpathSync(fileURLToPath(import.meta.url));
  if (invoked === self) {
    const { values, positionals } = parseArgs({
      options: {
        out: { type: "string" },
        check: { type: "boolean", default: false },
        "no-fmt": { type: "boolean", default: false },
        "rustc-flags": { type: "string" },
        manifest: { type: "string" },
        "runtime-dir": { type: "string" },
        "sdk-dir": { type: "string" },
        library: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: true,
    });
    if (values.help) {
      process.stdout.write(USAGE);
      process.exit(0);
    }
    if (values["rustc-flags"] !== undefined || values.manifest !== undefined) {
      if (values["rustc-flags"] !== undefined) {
        const flags = nativeRustcFlags({
          runtimeDir: values["runtime-dir"],
          sdkDir: values["sdk-dir"],
        });
        writeCliOutput(values["rustc-flags"], `${flags.join("\n")}\n`);
      }
      if (values.manifest !== undefined) {
        const manifestObj = nativePrebuiltManifest({
          runtimeDir: values["runtime-dir"],
          library: values.library,
        });
        writeCliOutput(
          values.manifest,
          `${JSON.stringify(manifestObj, null, 2)}\n`,
        );
      }
    } else {
      const crateDir = positionals[0];
      if (crateDir === undefined) {
        process.stderr.write(USAGE);
        process.exit(1);
      }
      if (values.check) {
        checkCrate(crateDir, { fmt: !values["no-fmt"] });
      } else {
        const result =
          values.out === undefined
            ? buildCrate(crateDir)
            : packageCrate(crateDir, resolve(values.out));
        console.log(result);
      }
    }
  }
}
