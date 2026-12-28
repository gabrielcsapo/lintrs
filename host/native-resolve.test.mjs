import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";

import { packageCrate } from "./native/build.mjs";
import { nativeAbi } from "./native/home.mjs";
import {
  createNativeLibraryResolver,
  parsePrebuiltOverrides,
  resolveNativeLibrary,
} from "./native/resolve.mjs";
import { tsrsSdkRoot } from "./type-services/sdk.mjs";

const root = resolve(import.meta.dirname, "..");
const haveNative = existsSync(
  join(root, "target/lintrs-native/lib/liblintrs.node"),
);
const skipNative =
  !haveNative && process.env.CI === undefined ? "native build missing" : false;

test("rules and plugin aliases share preparation of the same library", () => {
  const calls = [];
  const resolveLibrary = createNativeLibraryResolver(meta => {
    calls.push(meta);
    return `/built/${calls.length}.so`;
  });
  const first = {
    plugin: "one",
    rule: "first",
    root: "/plugin",
    crate: "rules",
  };
  assert.equal(resolveLibrary(first), "/built/1.so");
  assert.equal(
    resolveLibrary({ ...first, plugin: "alias", rule: "second" }),
    "/built/1.so",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0], first);
  assert.equal(resolveLibrary({ ...first, crate: "other" }), "/built/2.so");
  assert.equal(resolveLibrary({ ...first, root: "/other" }), "/built/3.so");
});

test("prebuilt package mappings and resolution roots stay distinct", () => {
  let calls = 0;
  const resolveLibrary = createNativeLibraryResolver(
    () => `/built/${++calls}.so`,
  );
  const first = {
    plugin: "demo",
    rule: "first",
    root: "/plugin",
    prebuilt: { "linux-x64-gnu": "demo-linux" },
  };
  assert.equal(resolveLibrary(first), "/built/1.so");
  assert.equal(
    resolveLibrary({
      ...first,
      rule: "second",
      prebuilt: { ...first.prebuilt },
    }),
    "/built/1.so",
  );
  assert.equal(
    resolveLibrary({ ...first, prebuilt: { "linux-x64-gnu": "other-linux" } }),
    "/built/2.so",
  );
  assert.equal(resolveLibrary({ ...first, root: "/other" }), "/built/3.so");
});

test("each invocation resolves current source and failed resolutions are retried", () => {
  const meta = {
    plugin: "demo",
    rule: "first",
    root: "/plugin",
    crate: "rules",
  };
  let library = "/before.so";
  const first = createNativeLibraryResolver(() => library);
  assert.equal(first(meta), "/before.so");
  library = "/after.so";
  const second = createNativeLibraryResolver(() => library);
  assert.equal(second(meta), "/after.so");

  let attempts = 0;
  const retry = createNativeLibraryResolver(() => {
    if (++attempts === 1) throw new Error("missing library");
    return library;
  });
  assert.throws(() => retry(meta), /missing library/u);
  assert.equal(retry(meta), "/after.so");
  assert.equal(attempts, 2);
});

test("parsePrebuiltOverrides supports delimiter pairs, single wildcard directories, and JSON maps", () => {
  assert.deepEqual(parsePrebuiltOverrides(undefined), []);
  assert.deepEqual(parsePrebuiltOverrides("  "), []);
  assert.deepEqual(parsePrebuiltOverrides("/prebuilt/only"), [
    ["*", "/prebuilt/only"],
  ]);
  assert.deepEqual(
    parsePrebuiltOverrides(
      ["plugins/first/native=/out/first", "second-rules=/out/second"].join(
        delimiter,
      ),
    ),
    [
      ["plugins/first/native", "/out/first"],
      ["second-rules", "/out/second"],
    ],
  );
  assert.deepEqual(
    parsePrebuiltOverrides(
      JSON.stringify({ "plugins/first/native": "/out/first" }),
    ),
    [["plugins/first/native", "/out/first"]],
  );
  assert.throws(
    () => parsePrebuiltOverrides(["/out/a", "/out/b"].join(delimiter)),
    /Multiple unkeyed entries/u,
  );
});

test(
  "LINTRS_NATIVE_PREBUILT and LINTRS_NO_NATIVE_BUILD resolve prebuilt bundles without Cargo fallback",
  { skip: skipNative },
  t => {
    const scratch = mkdtempSync(join(tmpdir(), "lintrs-prebuilt-override-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const savedPrebuilt = process.env.LINTRS_NATIVE_PREBUILT;
    const savedNoBuild = process.env.LINTRS_NO_NATIVE_BUILD;
    t.after(() => {
      if (savedPrebuilt === undefined)
        delete process.env.LINTRS_NATIVE_PREBUILT;
      else process.env.LINTRS_NATIVE_PREBUILT = savedPrebuilt;
      if (savedNoBuild === undefined) delete process.env.LINTRS_NO_NATIVE_BUILD;
      else process.env.LINTRS_NO_NATIVE_BUILD = savedNoBuild;
    });

    const abi = nativeAbi();
    const ext = process.platform === "darwin" ? "dylib" : "so";
    const prebuiltDir = join(scratch, "runfiles/custom_rules");
    mkdirSync(prebuiltDir, { recursive: true });
    const libPath = join(prebuiltDir, `rules.${ext}`);
    writeFileSync(libPath, "stub");
    writeFileSync(
      join(prebuiltDir, "package.json"),
      JSON.stringify({ lintrs: { library: `rules.${ext}`, abi } }),
    );

    const crateDir = join(scratch, "target-tree/eslint-plugin-custom/native");
    mkdirSync(crateDir, { recursive: true });
    writeFileSync(
      join(crateDir, "Cargo.toml"),
      '[package]\nname = "custom-lintrs-rules"\nversion = "0.1.0"\n',
    );

    // 1. Relative crate-path selector matches across distinct target/tool roots.
    process.env.LINTRS_NATIVE_PREBUILT = `eslint-plugin-custom/native=${prebuiltDir}`;
    process.env.LINTRS_NO_NATIVE_BUILD = "1";
    assert.equal(
      resolveNativeLibrary({
        plugin: "custom",
        rule: "example",
        root: crateDir,
        crate: ".",
      }),
      libPath,
    );
    assert.equal(
      resolveNativeLibrary({
        plugin: "custom",
        rule: "example",
        root: "/tool/runfiles/workspace",
        crate: "eslint-plugin-custom/native",
      }),
      libPath,
    );

    // 2. Cargo package name selector also matches.
    process.env.LINTRS_NATIVE_PREBUILT = `custom_lintrs_rules=${prebuiltDir}`;
    assert.equal(
      resolveNativeLibrary({
        plugin: "custom",
        rule: "example",
        root: crateDir,
        crate: ".",
      }),
      libPath,
    );

    // 3. Undeclared crates fail immediately under LINTRS_NO_NATIVE_BUILD=1 instead of running Cargo.
    assert.throws(
      () =>
        resolveNativeLibrary({
          plugin: "other",
          rule: "undeclared",
          root: join(scratch, "other-plugin"),
          crate: "native",
        }),
      /LINTRS_NO_NATIVE_BUILD=1/u,
    );

    // 4. Mismatched ABI in a prebuilt override is rejected immediately.
    const staleDir = join(scratch, "runfiles/stale_rules");
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(join(staleDir, `rules.${ext}`), "stub");
    writeFileSync(
      join(staleDir, "package.json"),
      JSON.stringify({
        lintrs: { library: `rules.${ext}`, abi: "lintrs/0.0.0/stale" },
      }),
    );
    process.env.LINTRS_NATIVE_PREBUILT = staleDir;
    assert.throws(
      () =>
        resolveNativeLibrary({
          plugin: "custom",
          rule: "example",
          root: crateDir,
          crate: ".",
        }),
      /was built for ABI/u,
    );
  },
);

test(
  "lintrs executes crate-configured native rules end-to-end from LINTRS_NATIVE_PREBUILT with LINTRS_NO_NATIVE_BUILD=1 and no cargo on PATH",
  { skip: skipNative },
  t => {
    const scratch = mkdtempSync(join(tmpdir(), "lintrs-e2e-prebuilt-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const prebuiltDir = join(scratch, "prebuilt-demo");
    const crateDir = join(root, "fixtures/native/demo-rules");

    const cargoWhich = spawnSync("rustup", ["which", "cargo"], {
      cwd: root,
      encoding: "utf8",
    });
    const cargoDir =
      cargoWhich.status === 0 ? dirname(cargoWhich.stdout.trim()) : undefined;
    const savedPath = process.env.PATH;
    let sdk;
    process.env.PATH = [
      cargoDir,
      join(process.env.HOME ?? "", ".cargo/bin"),
      savedPath,
    ]
      .filter(Boolean)
      .join(":");
    try {
      sdk = tsrsSdkRoot(root);
      packageCrate(crateDir, prebuiltDir);
    } finally {
      process.env.PATH = savedPath;
    }

    const projectDir = join(scratch, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "package.json"),
      JSON.stringify({ type: "commonjs" }),
    );
    writeFileSync(
      join(projectDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "es2022",
          module: "nodenext",
          skipLibCheck: true,
        },
        include: ["*.ts"],
      }),
    );
    writeFileSync(join(projectDir, "a.ts"), "export const oldName = 1;\n");
    writeFileSync(join(projectDir, "b.ts"), "export const oldName = 2;\n");
    writeFileSync(
      join(projectDir, "eslint.config.mjs"),
      `import { nativePlugin } from ${JSON.stringify(`file://${join(root, "host/native/index.mjs")}`)};
export default [{
  files: ["**/*.ts"],
  plugins: {
    demo: nativePlugin({
      name: "demo",
      rules: ["rename-value"],
      crate: ${JSON.stringify(crateDir)},
    }),
  },
  languageOptions: { parserOptions: { projectService: true } },
  rules: {
    "demo/rename-value": ["error", { match: "oldName", replacement: "newName" }],
  },
}];
`,
    );

    const binary = join(root, "target/lintrs-native/bin/lintrs");
    const binding = join(root, "target/lintrs-native/lib/liblintrs.node");
    for (const concurrency of ["off", "2"]) {
      const result = spawnSync(
        binary,
        ["-f", "json", "--concurrency", concurrency, "a.ts", "b.ts"],
        {
          cwd: projectDir,
          encoding: "utf8",
          env: {
            HOME: process.env.HOME,
            TMPDIR: process.env.TMPDIR,
            PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
            LINTRS_HOST_DIR: join(root, "host"),
            LINTRS_IN_PROCESS_BINDING: binding,
            LINTRS_TSRS_SDK: sdk,
            LINTRS_TYPED_NATIVE: "1",
            LINTRS_CACHE_DIR: join(scratch, "empty-cache"),
            LINTRS_NATIVE_PREBUILT: `fixtures/native/demo-rules=${prebuiltDir}`,
            LINTRS_NO_NATIVE_BUILD: "1",
          },
        },
      );
      assert.equal(result.status, 1, result.stderr);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.length, 2);
      for (const item of parsed) {
        assert.equal(item.messages.length, 1);
        assert.equal(item.messages[0].ruleId, "demo/rename-value");
      }
    }
  },
);
