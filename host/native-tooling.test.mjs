import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

import {
  checkCrate,
  nativeAbi,
  nativePrebuiltManifest,
  nativeRustcFlags,
} from "./native/index.mjs";

const root = resolve(import.meta.dirname, "..");
const nativeBin = join(root, "target/lintrs-native/bin/lintrs");
const nativeBinding = join(root, "target/lintrs-native/lib/liblintrs.node");
const haveNative = existsSync(nativeBin) && existsSync(nativeBinding);
const skipNative =
  !haveNative && process.env.CI === undefined ? "native build missing" : false;

test("nativeRustcFlags and nativePrebuiltManifest support cross-platform hermetic build inputs", t => {
  const scratch = realpathSync(
    mkdtempSync(join(tmpdir(), "lintrs-native-tooling-")),
  );
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const cliScript = join(root, "host/native/build.mjs");

  for (const [platform, libFile, expectedExt] of [
    ["linux-x64-gnu", "liblintrs_rule_api.so", "so"],
    ["darwin-arm64", "liblintrs_rule_api.dylib", "dylib"],
  ]) {
    const runtimeDir = join(scratch, platform, "runtime");
    const sdkDir = join(scratch, platform, "sdk");
    mkdirSync(join(runtimeDir, "lib"), { recursive: true });
    mkdirSync(join(sdkDir, "deps"), { recursive: true });
    const fakeAbi = `lintrs/0.5.0/native-5/tsrs-deadbeef/rustc-1.92.0/${platform}`;
    writeFileSync(
      join(runtimeDir, "package.json"),
      JSON.stringify({ version: "0.5.0", lintrs: { abi: fakeAbi } }),
    );
    writeFileSync(
      join(sdkDir, "package.json"),
      JSON.stringify({ version: "0.5.0" }),
    );
    writeFileSync(join(runtimeDir, "lib", libFile), "");
    writeFileSync(join(sdkDir, "deps/libserde-0123456789abcdef.rlib"), "");
    writeFileSync(join(sdkDir, "deps/libtsrs_ast-fedcba9876543210.rlib"), "");
    writeFileSync(
      join(sdkDir, "deps/liblintrs_rule_api-1111111111111111.rlib"),
      "",
    );

    const flags = nativeRustcFlags({ runtimeDir, sdkDir });
    assert.equal(flags.includes("-Cprefer-dynamic"), true);
    assert.equal(
      flags.includes("-Clink-arg=-Wl,-undefined,dynamic_lookup"),
      expectedExt === "dylib",
    );
    assert.equal(flags.includes("--extern"), true);
    assert.equal(
      flags.includes(`lintrs=${join(runtimeDir, "lib", libFile)}`),
      true,
    );
    assert.equal(
      flags.some(item => item.startsWith("lintrs_rule_api=")),
      false,
    );
    assert.equal(
      flags.includes(`-Ldependency=${join(runtimeDir, "lib")}`),
      true,
    );
    assert.equal(flags.includes(`-Ldependency=${join(sdkDir, "deps")}`), true);
    assert.equal(
      flags.includes(
        `serde=${join(sdkDir, "deps/libserde-0123456789abcdef.rlib")}`,
      ),
      true,
    );
    assert.equal(
      flags.includes(
        `tsrs_ast=${join(sdkDir, "deps/libtsrs_ast-fedcba9876543210.rlib")}`,
      ),
      true,
    );

    const manifest = nativePrebuiltManifest({ runtimeDir });
    assert.deepEqual(manifest, {
      lintrs: { library: `rules.${expectedExt}`, abi: fakeAbi },
    });

    const flagsOut = join(scratch, platform, "out/rustc_flags");
    const manifestOut = join(scratch, platform, "out/package.json");
    const cliRun = spawnSync(
      process.execPath,
      [
        cliScript,
        "--runtime-dir",
        runtimeDir,
        "--sdk-dir",
        sdkDir,
        "--rustc-flags",
        flagsOut,
        "--manifest",
        manifestOut,
      ],
      { encoding: "utf8" },
    );
    assert.equal(cliRun.status, 0, cliRun.stderr);
    assert.deepEqual(readFileSync(flagsOut, "utf8").trim().split("\n"), flags);
    assert.deepEqual(JSON.parse(readFileSync(manifestOut, "utf8")), manifest);
  }
});

test("nativeRustcFlags rejects mismatched runtime and SDK package versions", t => {
  const scratch = mkdtempSync(join(tmpdir(), "lintrs-sdk-mismatch-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const runtimeDir = join(scratch, "runtime");
  const sdkDir = join(scratch, "sdk");
  mkdirSync(join(runtimeDir, "lib"), { recursive: true });
  mkdirSync(join(sdkDir, "deps"), { recursive: true });
  writeFileSync(
    join(runtimeDir, "package.json"),
    JSON.stringify({ version: "0.5.0" }),
  );
  writeFileSync(
    join(sdkDir, "package.json"),
    JSON.stringify({ version: "0.4.9" }),
  );
  writeFileSync(join(runtimeDir, "lib/liblintrs_rule_api.so"), "");
  assert.throws(
    () => nativeRustcFlags({ runtimeDir, sdkDir }),
    /versions must match/u,
  );
});

test("nativeAbi reads embedded ABI fingerprint from shared library when package.json omits lintrs.abi", t => {
  const scratch = mkdtempSync(join(tmpdir(), "lintrs-embedded-abi-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const runtimeDir = join(scratch, "runtime");
  mkdirSync(join(runtimeDir, "lib"), { recursive: true });
  const expectedAbi =
    "lintrs/0.5.0/native-5/tsrs-c21a36ef/rustc-1.92.0/abcdef12-34567890";
  writeFileSync(
    join(runtimeDir, "lib/liblintrs_rule_api.so"),
    Buffer.from(`\0ELF\0header\0${expectedAbi}\0footer\0`, "latin1"),
  );
  assert.equal(nativeAbi(runtimeDir), expectedAbi);
});

test(
  "checkCrate and lintrs-native --check validate formatting and clippy lints against the SDK",
  { skip: skipNative },
  t => {
    const scratch = realpathSync(
      mkdtempSync(join(tmpdir(), "lintrs-check-crate-")),
    );
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const crateDir = join(scratch, "crate");
    cpSync(join(root, "examples/rules/typescript-rust"), crateDir, {
      recursive: true,
    });
    rmSync(join(crateDir, "target"), { recursive: true, force: true });

    const cacheDir = join(scratch, "cache");
    const cargoWhich = spawnSync("rustup", ["which", "cargo"], {
      cwd: root,
      encoding: "utf8",
    });
    const cargoDir =
      cargoWhich.status === 0 ? dirname(cargoWhich.stdout.trim()) : undefined;
    const pathEntries = [
      cargoDir,
      join(process.env.HOME ?? "", ".cargo/bin"),
      dirname(process.execPath),
      process.env.PATH,
    ].filter(Boolean);
    const env = {
      ...process.env,
      PATH: pathEntries.join(":"),
      LINTRS_CACHE_DIR: cacheDir,
    };

    const ok = spawnSync(
      process.execPath,
      [join(root, "host/native/build.mjs"), crateDir, "--check"],
      { cwd: scratch, encoding: "utf8", env },
    );
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);

    // Introduce an unused variable so `cargo clippy ... -D warnings` rejects it.
    const libRs = join(crateDir, "src/lib.rs");
    const original = readFileSync(libRs, "utf8");
    writeFileSync(
      libRs,
      `${original}\npub fn trigger_unused_warning() {\n    let unused_value = 1;\n}\n`,
    );
    assert.throws(() => checkCrate(crateDir, { fmt: false }), /clippy/u);
  },
);
