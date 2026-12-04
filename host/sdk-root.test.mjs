import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { binary, root } from "./test-support/fixture.mjs";
import { ensureCompiledSdk, sdkFingerprint } from "./type-services/sdk.mjs";

// The dev-layout SDK fallback resolves tsrs through `cargo metadata`, which
// must run in lintrs's checkout — not in the linted project's directory.
// Linting a project outside the repo would fail if it ran with cwd=root.
test(
  "typed lint works on a project outside the lintrs checkout",
  { skip: !existsSync(binary) && "lintrs binary missing" },
  t => {
    // Resolved: lintrs resolves -c patterns from its working directory,
    // which the OS reports resolved (macOS's /var -> /private/var).
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "lintrs-outside-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    for (const entry of [
      "eslint",
      "typescript",
      "typescript-eslint",
      "@eslint",
      "@typescript-eslint",
      "espree",
    ]) {
      const source = join(root, "node_modules", entry);
      if (existsSync(source))
        symlinkSync(source, join(dir, "node_modules", entry), "dir");
    }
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
        include: ["*.ts"],
      }),
    );
    const file = join(dir, "sample.ts");
    writeFileSync(file, "Promise.resolve(1);\n");
    const config = join(dir, "eslint.config.mjs");
    writeFileSync(
      config,
      `import ts from 'typescript-eslint';
export default [{ files: ['**/*.ts'], plugins: { '@typescript-eslint': ts.plugin },
 languageOptions: { parser: ts.parser, parserOptions: { projectService: true } },
 rules: { '@typescript-eslint/no-floating-promises': 'error' } }];\n`,
    );
    const env = { ...process.env };
    // Force the dev fallback: no SDK override, no in-process binding.
    delete env.LINTRS_TSRS_SDK;
    delete env.LINTRS_IN_PROCESS_BINDING;
    delete env.LINTRS_TYPED_NATIVE;
    delete env.LINTRS_NATIVE_HOME;
    delete env.LINTRS_COMPACT_DECLARATIONS;
    delete env.LINTRS_FUSED_SYMBOLS;
    delete env.LINTRS_TRUE_BULK;
    delete env.LINTRS_CONTEXTUAL_BATCH;
    delete env.LINTRS_LAZY_OBJECTS;
    delete env.LINTRS_LAZY_PREFETCH;
    delete env.LINTRS_ADAPTIVE_FACTS;
    const result = spawnSync(binary, ["-c", config, "-f", "json", file], {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stderr, /ExperimentalWarning/u);
    const [linted] = JSON.parse(result.stdout);
    assert.deepEqual(
      linted.messages.map(message => message.ruleId),
      ["@typescript-eslint/no-floating-promises"],
    );
  },
);

test("loadSdk loads pre-emitted plain ESM without Node type-stripping flags", () => {
  const sdkModule = new URL("./type-services/sdk.mjs", import.meta.url);
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      const { loadSdk } = await import(process.argv[1]);
      const sdk = await loadSdk(process.cwd());
      assert.equal(typeof sdk.api.API, "function");
      assert.equal(typeof sdk.ast.SyntaxKind.SourceFile, "number");
    `,
      sdkModule.href,
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /ExperimentalWarning/u);
});

test("the emitted SDK cache follows every source file", t => {
  const dir = mkdtempSync(join(tmpdir(), "lintrs-sdk-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src/api/sync"), { recursive: true });
  writeFileSync(join(dir, "package.json"), "{}");
  writeFileSync(join(dir, "src/api/sync/api.ts"), "export const api = 1;\n");
  const client = join(dir, "src/api/sync/client.ts");
  writeFileSync(client, "export const client = 1;\n");
  const before = sdkFingerprint(dir);
  writeFileSync(client, "export const client = 22;\n");
  assert.notEqual(sdkFingerprint(dir), before);
});

test("a checkout's sources are emitted even when it holds an older dist", t => {
  const dir = mkdtempSync(join(tmpdir(), "lintrs-sdk-stale-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src/api/sync"), { recursive: true });
  mkdirSync(join(dir, "dist/api/sync"), { recursive: true });
  writeFileSync(join(dir, "package.json"), "{}");
  writeFileSync(
    join(dir, "src/api/sync/api.ts"),
    "export const value: number = 2;\n",
  );
  writeFileSync(join(dir, "dist/api/sync/api.js"), "export const value = 1;\n");
  const compiled = ensureCompiledSdk(dir);
  t.after(() => rmSync(compiled, { recursive: true, force: true }));
  assert.notEqual(compiled, resolve(dir));
  assert.match(
    readFileSync(join(compiled, "dist/api/sync/api.js"), "utf8"),
    /value\s*=\s*2/u,
  );
  // A package that ships only dist/ is used as it is.
  rmSync(join(dir, "src"), { recursive: true });
  assert.equal(ensureCompiledSdk(dir), resolve(dir));
});
