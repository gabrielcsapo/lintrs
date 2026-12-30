#!/usr/bin/env node
// Builds the native layout in target/lintrs-native/:
//   bin/lintrs            — the CLI (statically linked libstd)
//   lib/liblintrs_rule_api.{dylib,so} — the rule API with tsrs and serde;
//                           native rules link against it
//   lib/liblintrs.{dylib,so} — the rest of lintrs, linking the rule API
//   lib/libstd-*.{dylib,so} — the shared Rust standard library both NEED
//   lib/liblintrs.node    — thin Node-API wrapper; the in-process binding
//   sdk/deps/*.rlib      — metadata of the rule API's dependency closure, for
//                          compiling rule crates via
//                          --extern lintrs=<lib>/liblintrs_rule_api.*
//                          -L dependency=<sdk>/deps
//   rules/typescript      — the prebuilt rules of @lintrs/cli/typescript
// Usage: node scripts/build-native.mjs [--out <dir>]

import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  rmSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

import { packageCrate } from "../host/native/build.mjs";
import { ensureCompiledSdk, tsrsSdkRoot } from "../host/type-services/sdk.mjs";

const root = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const option = name => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const outDir = resolve(option("--out") ?? join(root, "target/lintrs-native"));
const darwin = process.platform === "darwin";
const dylibExtension = darwin ? "dylib" : "so";
const libraryName = `liblintrs.${dylibExtension}`;
const ruleApiName = `liblintrs_rule_api.${dylibExtension}`;
const ruleApiPackage = "lintrs-rule-api";
const stdPattern = darwin ? /^libstd-.*\.dylib$/u : /^libstd-.*\.so$/u;

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    stdio: "inherit",
    ...options,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} ${commandArgs.join(" ")} failed`);
  return result.stdout;
}

const manifest = join(root, "Cargo.toml");
// The CLI binary keeps a statically linked standard library; only the dylib
// half links libstd dynamically so rule libraries share everything.
console.log("[build-native] cargo build --release -p lintrs (binary)");
run(
  "cargo",
  [
    "build",
    "--locked",
    "--release",
    "--manifest-path",
    manifest,
    "-p",
    "lintrs",
    "--bin",
    "lintrs",
  ],
  { cwd: root },
);

// A separate target directory: RUSTFLAGS differ, and sharing target/ would
// make the two builds invalidate each other. With prefer-dynamic, liblintrs
// links the rule API dylib (and everything in it) instead of embedding it,
// so the process and every rule library share one copy.
const nativeTarget = join(root, "target/native");
const preferDynamic = "-C prefer-dynamic";
const rustflags = darwin
  ? `${preferDynamic} -C link-args=-Wl,-undefined,dynamic_lookup`
  : preferDynamic;
console.log(
  "[build-native] cargo build --release -p lintrs -p lintrs-node (prefer-dynamic)",
);
const messages = run(
  "cargo",
  [
    "build",
    "--locked",
    "--release",
    "--message-format=json-render-diagnostics",
    "--manifest-path",
    manifest,
    "-p",
    "lintrs",
    "-p",
    "lintrs-node",
    "--lib",
  ],
  {
    cwd: root,
    stdio: ["inherit", "pipe", "inherit"],
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: {
      ...process.env,
      RUSTFLAGS: rustflags,
      CARGO_TARGET_DIR: nativeTarget,
    },
  },
);
// Package id -> the files Cargo produced for its library target.
const artifacts = new Map();
for (const line of messages.split("\n")) {
  if (!line.startsWith("{")) continue;
  const message = JSON.parse(line);
  if (message.reason !== "compiler-artifact") continue;
  if (message.target.kind.includes("custom-build")) continue;
  artifacts.set(message.package_id, [
    ...(artifacts.get(message.package_id) ?? []),
    ...message.filenames,
  ]);
}

const release = join(root, "target/release");
const nativeRelease = join(nativeTarget, "release");
const deps = join(nativeRelease, "deps");

const dylib = join(nativeRelease, libraryName);
const ruleApi = join(nativeRelease, ruleApiName);
const wrapper = join(nativeRelease, `liblintrs_node.${dylibExtension}`);
for (const artifact of [dylib, ruleApi, wrapper])
  if (!existsSync(artifact)) throw new Error(`Missing ${artifact}`);

// The shared libstd lands in deps/ when anything links it dynamically;
// otherwise take it from the sysroot.
let std = readdirSync(nativeRelease).find(name => stdPattern.test(name));
let stdSource = std === undefined ? undefined : join(nativeRelease, std);
if (stdSource === undefined) {
  std = readdirSync(deps).find(name => stdPattern.test(name));
  stdSource = std === undefined ? undefined : join(deps, std);
}
if (stdSource === undefined) {
  const libdir = execFileSync("rustc", ["--print", "target-libdir"], {
    encoding: "utf8",
  }).trim();
  std = readdirSync(libdir).find(name => stdPattern.test(name));
  stdSource = std === undefined ? undefined : join(libdir, std);
}
if (stdSource === undefined)
  throw new Error(`Missing shared libstd next to ${dylib}`);

// Stage into a clean directory so removed artifacts (e.g. .rmeta files an
// older staging rule copied) never linger in the layout.
rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, "bin"), { recursive: true });
mkdirSync(join(outDir, "lib"), { recursive: true });
mkdirSync(join(outDir, "sdk/deps"), { recursive: true });
cpSync(join(release, "lintrs"), join(outDir, "bin/lintrs"));
const lib = name => join(outDir, "lib", name);
cpSync(dylib, lib(libraryName));
cpSync(ruleApi, lib(ruleApiName));
cpSync(stdSource, lib(std));
cpSync(wrapper, lib("liblintrs.node"));

// Every consumer (the wrapper, liblintrs, rule libraries, dlopen) must
// resolve the staged dylibs by name to the one already-loaded image, and
// each finds its own dependencies beside itself.
const shared = [libraryName, ruleApiName];
if (darwin) {
  for (const file of [...shared, "liblintrs.node"]) {
    const path = lib(file);
    if (shared.includes(file))
      execFileSync("install_name_tool", ["-id", `@rpath/${file}`, path]);
    const needed = execFileSync("otool", ["-L", path], { encoding: "utf8" })
      .split("\n")
      .slice(1)
      .map(line => line.trim().split(" ")[0]);
    for (const dep of needed) {
      const name = basename(dep);
      if (shared.includes(name) && dep !== `@rpath/${name}`)
        execFileSync("install_name_tool", [
          "-change",
          dep,
          `@rpath/${name}`,
          path,
        ]);
    }
    const rpaths = execFileSync("otool", ["-l", path], { encoding: "utf8" });
    if (!rpaths.includes("@loader_path"))
      execFileSync("install_name_tool", ["-add_rpath", "@loader_path", path]);
  }
} else {
  // $ORIGIN, like @loader_path on macOS: a RUNPATH applies only to the
  // object's own dependencies (it is not inherited from the wrapper, which,
  // linked --as-needed, may not NEED libstd itself).
  for (const file of shared)
    execFileSync("patchelf", ["--set-soname", file, lib(file)]);
  for (const file of [...shared, "liblintrs.node"])
    execFileSync("patchelf", ["--set-rpath", "$ORIGIN", lib(file)]);
}

// What rustc needs when compiling a rule crate: the metadata of every crate
// in the rule API's dependency closure (.rlib files, each also handed to
// rustc via --extern so types match the rule API's) and the dylibs of the
// proc macros among them (serde_derive). A proc-macro dylib is
// self-contained, so the walk does not enter its dependencies. liblintrs'
// other dependencies are not part of the rule ABI, so they do not ship.
const host = /^host: (.+)$/mu.exec(
  execFileSync("rustc", ["-vV"], { encoding: "utf8" }),
)?.[1];
if (host === undefined) throw new Error("Cannot determine Rust host target");
const metadataArgs = [
  "metadata",
  "--locked",
  "--format-version",
  "1",
  "--filter-platform",
  host,
  "--manifest-path",
  manifest,
];
let metadataJson;
try {
  metadataJson = execFileSync(
    "cargo",
    ["metadata", "--locked", "--offline", ...metadataArgs.slice(2)],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
} catch {
  // Clean-room builds that ran `cargo build -p lintrs -p lintrs-node` without
  // `cargo fetch` may not have dev-only crates cached yet; retry online while
  // keeping `--locked` strict.
  metadataJson = execFileSync("cargo", metadataArgs, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}
const metadata = JSON.parse(metadataJson);
const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]));
const procMacros = new Set(
  metadata.packages
    .filter(item =>
      item.targets.some(target => target.kind.includes("proc-macro")),
    )
    .map(item => item.id),
);
const ruleApiId = metadata.packages.find(
  item => item.name === ruleApiPackage,
)?.id;
if (ruleApiId === undefined)
  throw new Error(`${ruleApiPackage} is not in the workspace`);
const closure = new Set();
const pending = [ruleApiId];
while (pending.length > 0) {
  const id = pending.pop();
  if (procMacros.has(id)) continue;
  for (const dep of nodes.get(id).deps) {
    if (!dep.dep_kinds.some(kind => kind.kind === null)) continue;
    if (closure.has(dep.pkg)) continue;
    closure.add(dep.pkg);
    pending.push(dep.pkg);
  }
}
const sdkDeps = join(outDir, "sdk/deps");
let copied = 0;
for (const id of closure) {
  const files = artifacts.get(id);
  // Every crate in the closure must ship, or rule builds fail later with
  // "can't find crate".
  if (files === undefined)
    throw new Error(`No build artifact for ${id}, part of the rule API's SDK`);
  for (const file of files) {
    if (!file.endsWith(".rlib") && !file.endsWith(`.${dylibExtension}`))
      continue;
    const staged = join(sdkDeps, basename(file));
    cpSync(file, staged);
    // rustc only dlopens proc macros and looks up their exported
    // registrar; local symbols are dead weight.
    if (procMacros.has(id))
      execFileSync(
        "strip",
        darwin ? ["-x", staged] : ["--strip-unneeded", staged],
      );
    copied += 1;
  }
}

// The rules that ship with lintrs, compiled against the layout just staged.
delete process.env.LINTRS_SDK_DIR;
delete process.env.LINTRS_IN_PROCESS_BINDING;
process.env.LINTRS_NATIVE_HOME = outDir;
console.log("[build-native] rules: crates/typescript-rules");
const bundledRules = packageCrate(
  join(root, "crates/typescript-rules"),
  join(outDir, "rules/typescript"),
);

// Pre-emit the pinned tsrs SDK into cache so local native runs load plain ESM
// immediately without cold-start emission.
ensureCompiledSdk(tsrsSdkRoot(root));

const size = path => statSync(path).size;
const dirSize = path =>
  readdirSync(path).reduce((total, name) => total + size(join(path, name)), 0);
const report = {
  out: outDir,
  files: {
    "bin/lintrs": size(join(outDir, "bin/lintrs")),
    [`lib/${libraryName}`]: size(lib(libraryName)),
    [`lib/${ruleApiName}`]: size(lib(ruleApiName)),
    "lib/liblintrs.node": size(lib("liblintrs.node")),
    [`lib/${std}`]: size(lib(std)),
    [`rules/typescript/${basename(bundledRules)}`]: size(bundledRules),
    "sdk/deps": { files: copied, bytes: dirSize(sdkDeps) },
  },
};
writeFileSync(
  join(outDir, "lintrs-native.json"),
  JSON.stringify(report, null, 2) + "\n",
);
console.log(JSON.stringify(report, null, 2));
