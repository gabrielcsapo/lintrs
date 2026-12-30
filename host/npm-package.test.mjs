// End-to-end check of the published npm package layout: pack dist/npm tgzs,
// install them into a project outside the repository and lint through the
// `lintrs` bin launcher. Skips when the native build is absent (except CI,
// where the layout must exist).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { temporaryDirectory } from "./test-support/temporary.mjs";

import { platformKey } from "./native/build.mjs";

const root = resolve(import.meta.dirname, "..");
const native = join(root, "target/lintrs-native");
const nodeBin = dirname(process.execPath);

const haveBuild =
  existsSync(join(native, "bin/lintrs")) &&
  existsSync(join(native, "lib/liblintrs.node"));
const runTest = haveBuild || process.env.CI === "true";

function command(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
  return result;
}

test(
  "npm package installs and lints through the lintrs launcher",
  { skip: !runTest && "target/lintrs-native is missing" },
  async t => {
    const packed = command("node", [join(root, "scripts/pack-npm.mjs")], {
      cwd: root,
    });
    if (packed.status !== 0) assert.fail(packed.stderr);
    const tgzs = packed.stdout
      .trim()
      .split("\n")
      .map(line => line.trim());
    const mainTgz = tgzs.find(file => /lintrs-cli-\d/u.test(file));
    const platformTgz = tgzs.find(
      file => /lintrs-\w+-arm64|lintrs-\w+-x64/u.test(file) && file !== mainTgz,
    );
    assert.ok(mainTgz && platformTgz, `unexpected pack output: ${tgzs}`);
    const sdkTgz = tgzs.find(file => /lintrs-sdk-\d/u.test(file));
    const sdkPlatformTgz = tgzs.find(file =>
      /lintrs-sdk-\w+-(?:arm64|x64)/u.test(file),
    );
    assert.ok(sdkTgz && sdkPlatformTgz, `missing SDK packages: ${tgzs}`);
    const platformPackage = `@lintrs/${platformKey()}`;

    const dir = mkdtempSync(join(tmpdir(), "lintrs-npm-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ type: "commonjs" }),
    );
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "es2022",
          module: "nodenext",
          skipLibCheck: true,
        },
        include: ["src/**/*.ts"],
      }),
    );

    // Install the tarballs. Prefer `npm install --offline` so the eslint /
    // eslint / typescript dependencies resolve from the npm cache; when the
    // cache cannot satisfy them (e.g. an older lockfile version range), fall
    // back to symlinking this checkout's node_modules.
    let installed = command(
      "npm",
      [
        "install",
        "--offline",
        "--no-audit",
        "--no-fund",
        "--ignore-scripts",
        mainTgz,
        platformTgz,
      ],
      { cwd: dir },
    );
    if (
      installed.status !== 0 ||
      !existsSync(join(dir, "node_modules/@lintrs/cli/package.json"))
    ) {
      rmSync(join(dir, "node_modules"), { recursive: true, force: true });
      rmSync(join(dir, "package-lock.json"), { force: true });
      mkdirSync(join(dir, "node_modules"), { recursive: true });
      for (const entry of readdirSync(join(root, "node_modules"))) {
        if (entry.startsWith(".") || entry === "lintrs" || entry === "@lintrs")
          continue;
        const source = join(root, "node_modules", entry);
        try {
          symlinkSync(source, join(dir, "node_modules", entry), "dir");
        } catch {}
      }
      const unpack = (tgz, destination) => {
        mkdirSync(destination, { recursive: true });
        const untar = command("tar", [
          "-xzf",
          tgz,
          "-C",
          destination,
          "--strip-components=1",
        ]);
        if (untar.status !== 0) assert.fail(untar.stderr);
      };
      unpack(mainTgz, join(dir, "node_modules/@lintrs/cli"));
      // npm install links each package's bin into node_modules/.bin; do the
      // same, or `npx lintrs` finds no command (fresh CI runners always take
      // this path, since their npm cache is empty).
      const bins = JSON.parse(
        readFileSync(
          join(dir, "node_modules/@lintrs/cli/package.json"),
          "utf8",
        ),
      ).bin;
      mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
      for (const [name, target] of Object.entries(bins)) {
        assert.notEqual(
          statSync(join(dir, "node_modules/@lintrs/cli", target)).mode & 0o111,
          0,
          `expected packed ${target} to have executable permissions`,
        );
        symlinkSync(
          join("..", "@lintrs/cli", target),
          join(dir, "node_modules/.bin", name),
        );
      }
      unpack(platformTgz, join(dir, `node_modules/${platformPackage}`));
      installed = { status: 0, stdout: "", stderr: "symlink fallback" };
    }

    const env = {
      PATH: `${nodeBin}:/usr/bin:/bin`,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      LINTRS_CACHE_DIR: temporaryDirectory("lintrs-cache-"),
    };

    // (1) A plain JS rule diagnostic through `npx lintrs`, plus launcher
    // features: in-process execution, --warm-cache, --print-config, local
    // TypeScript plugins (enums), --concurrency, and Rust-delegated flags.
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      `export default [{ files: ["**/*.ts"], rules: { "no-debugger": "error" } }];\n`,
    );
    writeFileSync(join(dir, "src/case.ts"), "debugger;\n");
    const lint = command(
      "npx",
      ["lintrs", "--config", "eslint.config.mjs", "src"],
      { cwd: dir, env },
    );
    assert.equal(lint.status, 1, lint.stderr);
    assert.match(lint.stdout, /no-debugger/u, lint.stderr);

    // The Rust rules in the platform package run without an SDK or toolchain,
    // in place of a plugin's own.
    writeFileSync(
      join(dir, "typescript.config.mjs"),
      `import { withNativeTypescriptRules } from "@lintrs/cli/typescript";
const plugin = {
  meta: { name: "@typescript-eslint/eslint-plugin" },
  rules: { "await-thenable": { meta: { schema: [] }, create() { throw new Error("not in Rust"); } } },
};
export default withNativeTypescriptRules([{
  files: ["**/*.ts"],
  languageOptions: { parserOptions: { projectService: true } },
  plugins: { ts: plugin },
  rules: { "ts/await-thenable": "error" },
}]);
`,
    );
    writeFileSync(
      join(dir, "src/await.ts"),
      "export const f = async () => await 1;\n",
    );
    const typescript = command(
      "npx",
      ["lintrs", "--config", "typescript.config.mjs", "src/await.ts"],
      { cwd: dir, env: { ...env, LINTRS_NO_NATIVE_BUILD: "1" } },
    );
    assert.equal(typescript.status, 1, typescript.stderr);
    assert.match(typescript.stdout, /await.ts:1:30: .*ts\/await-thenable/u);
    rmSync(join(dir, "src/await.ts"));

    // Launcher --warm-cache populates a portable cache directory and exits 0.
    const portableCache = join(dir, "portable-compile-cache");
    const warm = command(
      "npx",
      [
        "lintrs",
        "--warm-cache",
        "--config",
        "eslint.config.mjs",
        "--cache-dir",
        portableCache,
      ],
      { cwd: dir, env },
    );
    assert.equal(warm.status, 0, warm.stderr);
    assert.equal(warm.stdout, "");
    assert.ok(readdirSync(portableCache, { recursive: true }).length > 0);

    // Launcher --print-config and Rust-delegated --version / --help.
    const printed = command(
      "npx",
      ["lintrs", "-c", "eslint.config.mjs", "--print-config", "src/case.ts"],
      { cwd: dir, env },
    );
    assert.equal(printed.status, 0, printed.stderr);
    assert.ok(JSON.parse(printed.stdout).rules["no-debugger"]);

    const versionOut = command("npx", ["lintrs", "--version"], {
      cwd: dir,
      env,
    });
    assert.equal(versionOut.status, 0, versionOut.stderr);
    assert.match(versionOut.stdout, /^lintrs \d+\.\d+\.\d+/u);

    // Launcher runs in-process without spawning a second Node process: a config
    // importing a local TypeScript plugin with an enum still works directly
    // (and under --concurrency 2), and sees the launcher's own PID.
    writeFileSync(
      join(dir, "plugin.mts"),
      `enum Message { Found = "ts-enum-plugin" }
export default {
  rules: {
    report: {
      create(context: { report(descriptor: object): void }) {
        return { Program(node: object) { context.report({ node, message: Message.Found }); } };
      },
    },
  },
};
`,
    );
    const pidFile = join(dir, "host-pid.txt");
    writeFileSync(
      join(dir, "enum.config.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
export default [{
  files: ["**/*.ts"],
  plugins: { local: (await import("./plugin.mts")).default },
  rules: { "local/report": "error" },
}];
`,
    );
    const launcherBin = join(dir, "node_modules/@lintrs/cli/bin/lintrs.js");
    const inProcess = command(
      process.execPath,
      [launcherBin, "-c", "enum.config.mjs", "src"],
      { cwd: dir, env },
    );
    assert.equal(inProcess.status, 1, inProcess.stderr);
    assert.match(inProcess.stdout, /ts-enum-plugin/u);
    assert.equal(readFileSync(pidFile, "utf8"), String(inProcess.pid));

    // A --cache-dir that differs from the compile cache Node opened at
    // startup (NODE_COMPILE_CACHE) goes through the binary; the same one
    // stays in-process.
    for (const [cacheDir, inProcessRun] of [
      [portableCache, true],
      [join(dir, "other-compile-cache"), false],
    ]) {
      const cached = command(
        process.execPath,
        [launcherBin, "-c", "enum.config.mjs", "--cache-dir", cacheDir, "src"],
        { cwd: dir, env: { ...env, NODE_COMPILE_CACHE: portableCache } },
      );
      assert.equal(cached.status, 1, cached.stderr);
      assert.equal(
        readFileSync(pidFile, "utf8") === String(cached.pid),
        inProcessRun,
        cacheDir,
      );
    }

    const parallelEnum = command(
      process.execPath,
      [launcherBin, "-c", "enum.config.mjs", "--concurrency", "2", "src"],
      { cwd: dir, env },
    );
    assert.equal(parallelEnum.status, 1, parallelEnum.stderr);
    assert.match(parallelEnum.stdout, /ts-enum-plugin/u);

    // Workers take only the TypeScript flags, not the launcher's V8 flags
    // (ERR_WORKER_INVALID_EXEC_ARGV); `-c=` is clap's `-c` value.
    const v8Flag = command(
      process.execPath,
      [
        "--max-old-space-size=4096",
        launcherBin,
        "-c=enum.config.mjs",
        "--concurrency",
        "2",
        "src",
      ],
      { cwd: dir, env },
    );
    assert.equal(v8Flag.status, 1, v8Flag.stderr);
    assert.match(v8Flag.stdout, /ts-enum-plugin/u);

    // Usage errors come from the binary's clap parser.
    const platformBin = join(dir, `node_modules/${platformPackage}/bin/lintrs`);
    // What the launcher sets when it hands a run to the binary.
    const binaryEnv = {
      ...env,
      LINTRS_HOST_DIR: join(dir, "node_modules/@lintrs/cli/host"),
    };
    for (const args of [["--config="], ["-c", ""], ["--bogus"]]) {
      const launched = command(process.execPath, [launcherBin, ...args], {
        cwd: dir,
        env,
      });
      const direct = command(platformBin, args, { cwd: dir, env: binaryEnv });
      assert.equal(launched.status, 2, launched.stderr);
      assert.equal(launched.stderr, direct.stderr);
      assert.equal(launched.stdout, direct.stdout);
    }

    // The in-process TypeScript loader matches the flags the binary starts
    // its host with: source-mapped stack traces from transformed plugins, and
    // Node's refusal to strip types under node_modules.
    const stackFile = join(dir, "stack.txt");
    writeFileSync(
      join(dir, "stack-plugin.mts"),
      `import { writeFileSync } from "node:fs";
enum Kind {
  A = 1,
  B = 2,
}
export default {
  rules: {
    stack: {
      create() {
        writeFileSync(${JSON.stringify(stackFile)}, String(new Error(String(Kind.B)).stack));
        return {};
      },
    },
  },
};
`,
    );
    writeFileSync(
      join(dir, "stack.config.mjs"),
      `export default [{
  files: ["**/*.ts"],
  plugins: { local: (await import("./stack-plugin.mts")).default },
  rules: { "local/stack": "error" },
}];
`,
    );
    for (const [executable, args] of [
      [process.execPath, [launcherBin, "-c", "stack.config.mjs", "src"]],
      [platformBin, ["-c", "stack.config.mjs", "src"]],
    ]) {
      rmSync(stackFile, { force: true });
      const traced = command(executable, args, { cwd: dir, env: binaryEnv });
      assert.equal(traced.status, 0, traced.stderr);
      assert.match(
        readFileSync(stackFile, "utf8"),
        /stack-plugin\.mts:10:/u,
        executable,
      );
    }

    mkdirSync(join(dir, "node_modules/ts-dependency"), { recursive: true });
    writeFileSync(
      join(dir, "node_modules/ts-dependency/package.json"),
      '{"name":"ts-dependency","type":"module","exports":"./index.mts"}\n',
    );
    writeFileSync(
      join(dir, "node_modules/ts-dependency/index.mts"),
      "export const value: number = 1;\n",
    );
    writeFileSync(
      join(dir, "dependency.config.mjs"),
      `import "ts-dependency";
export default [{ files: ["**/*.ts"], rules: { "no-debugger": "error" } }];
`,
    );
    for (const [executable, args] of [
      [process.execPath, [launcherBin, "-c", "dependency.config.mjs", "src"]],
      [platformBin, ["-c", "dependency.config.mjs", "src"]],
    ]) {
      const refused = command(executable, args, {
        cwd: dir,
        env: binaryEnv,
      });
      assert.equal(refused.status, 2, refused.stderr);
      assert.match(
        refused.stderr,
        /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING|Stripping types is currently unsupported for files under node_modules/u,
      );
    }

    // (2) A prebuilt native rule package consumed via `@lintrs/cli/native`.
    const key = platformKey();
    const rulesPackage = join(dir, `node_modules/example-rules-${key}`);
    const built = command(
      "node",
      [
        join(root, "host/native/build.mjs"),
        join(root, "examples/rules/typescript-rust"),
        "--out",
        rulesPackage,
      ],
      { cwd: root, env: { ...process.env } },
    );
    if (built.status !== 0) assert.fail(built.stderr);
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      `import { nativePlugin } from "@lintrs/cli/native";
const example = nativePlugin({ name: "example", rules: ["call-returns-union"],
  prebuilt: { ${JSON.stringify(key)}: "example-rules-${key}" } });
export default [{ files: ["**/*.ts"], plugins: { example },
 languageOptions: { parserOptions: { projectService: true } },
 rules: { "example/call-returns-union": "error" } }];
`,
    );
    writeFileSync(
      join(dir, "src/case.ts"),
      `declare function pick(flag: boolean): string | number;
pick(true);
`,
    );
    const nativeLint = command(
      "npx",
      ["lintrs", "--config", "eslint.config.mjs", "src"],
      { cwd: dir, env },
    );
    assert.equal(nativeLint.status, 1, nativeLint.stderr);
    assert.match(nativeLint.stdout, /call-returns-union/u);

    // (3) A rule crate built from source, with the SDK from @lintrs/sdk (no
    // LINTRS_SDK_DIR and no sdk/ next to the runtime). The packages are
    // unpacked as npm would place them: @lintrs/sdk's optional dependency on
    // the other platform's SDK cannot resolve offline.
    for (const [tgz, name] of [
      [sdkTgz, "@lintrs/sdk"],
      [sdkPlatformTgz, `@lintrs/sdk-${key}`],
    ]) {
      const destination = join(dir, "node_modules", name);
      mkdirSync(destination, { recursive: true });
      const untar = command("tar", [
        "-xzf",
        tgz,
        "-C",
        destination,
        "--strip-components=1",
      ]);
      if (untar.status !== 0) assert.fail(untar.stderr);
    }
    const cargo = command("rustup", ["which", "cargo"], { cwd: root });
    const sourceEnv = {
      ...env,
      PATH: `${dirname(cargo.stdout.trim())}:${join(process.env.HOME, ".cargo/bin")}:${env.PATH}`,
      LINTRS_CACHE_DIR: temporaryDirectory("lintrs-cache-"),
    };
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      `import { nativePlugin } from "@lintrs/cli/native";
const example = nativePlugin({ name: "example", rules: ["call-returns-union"],
  crate: ${JSON.stringify(join(root, "examples/rules/typescript-rust"))} });
export default [{ files: ["**/*.ts"], plugins: { example },
 languageOptions: { parserOptions: { projectService: true } },
 rules: { "example/call-returns-union": "error" } }];
`,
    );
    const sourceLint = command(
      "npx",
      ["lintrs", "--config", "eslint.config.mjs", "src"],
      { cwd: dir, env: sourceEnv },
    );
    assert.equal(sourceLint.status, 1, sourceLint.stderr);
    assert.match(sourceLint.stdout, /call-returns-union/u);

    // Direct `@lintrs/cli/native` imports and the `lintrs-native` CLI discover
    // `@lintrs/<platform>` and `@lintrs/sdk` without launcher env vars.
    const directCache = temporaryDirectory("lintrs-direct-cache-");
    const directEnv = { ...sourceEnv, LINTRS_CACHE_DIR: directCache };
    const cliBuild = command(
      "npx",
      ["lintrs-native", join(root, "examples/rules/typescript-rust")],
      { cwd: dir, env: directEnv },
    );
    assert.equal(cliBuild.status, 0, cliBuild.stderr);
    assert.equal(existsSync(cliBuild.stdout.trim()), true);

    const subpkgDir = join(dir, "packages/custom-plugin");
    mkdirSync(subpkgDir, { recursive: true });
    writeFileSync(
      join(subpkgDir, "direct-plugin.mjs"),
      `import { nativePlugin } from "@lintrs/cli/native";
export default nativePlugin({
  name: "example",
  rules: ["call-returns-union"],
  crate: ${JSON.stringify(join(root, "examples/rules/typescript-rust"))},
});
`,
    );
    writeFileSync(
      join(subpkgDir, "direct-native.test.mjs"),
      `import assert from "node:assert/strict";
import { NativeRuleTester, nativeAbi, nativeHome } from "@lintrs/cli/native";
assert.match(nativeAbi(), /^lintrs\\//u);
assert.ok(nativeHome().includes(${JSON.stringify(platformPackage)}));
const tester = new NativeRuleTester({ plugin: new URL("./direct-plugin.mjs", import.meta.url).href });
tester.run("example/call-returns-union", {
  valid: ["const x = 1;\\n"],
  invalid: [{
    code: "declare function pick(flag: boolean): string | number;\\npick(true);\\n",
    errors: [{}],
  }],
});
`,
    );
    const directRun = command(
      process.execPath,
      [join(subpkgDir, "direct-native.test.mjs")],
      {
        cwd: subpkgDir,
        env: directEnv,
      },
    );
    assert.equal(
      directRun.status,
      0,
      `${directRun.stdout}\n${directRun.stderr}`,
    );

    // (4) An SDK for a different lintrs version is rejected before rustc runs.
    const sdkManifest = join(
      dir,
      `node_modules/@lintrs/sdk-${key}/package.json`,
    );
    writeFileSync(
      sdkManifest,
      JSON.stringify({
        ...JSON.parse(readFileSync(sdkManifest, "utf8")),
        version: "0.0.0-other",
      }),
    );
    const mismatched = command(
      "npx",
      ["lintrs", "--config", "eslint.config.mjs", "src"],
      {
        cwd: dir,
        env: {
          ...sourceEnv,
          LINTRS_CACHE_DIR: temporaryDirectory("lintrs-cache-"),
        },
      },
    );
    assert.notEqual(mismatched.status, 0);
    assert.match(
      mismatched.stderr,
      /@lintrs\/sdk-[\w-]+@0\.0\.0-other does not match lintrs [\d.]+; install @lintrs\/sdk@[\d.]+/u,
    );

    // (5) Removing the platform package yields a clear error.
    // Only the platform package: @lintrs/cli lives in the same scope.
    rmSync(join(dir, `node_modules/${platformPackage}`), {
      recursive: true,
      force: true,
    });
    const missing = command("npx", ["lintrs", "--version"], {
      cwd: dir,
      env,
    });
    assert.notEqual(missing.status, 0);
    assert.match(
      `${missing.stdout}${missing.stderr}`,
      /@lintrs\/\w+-\w+|platform package .* not installed/u,
    );
  },
);
