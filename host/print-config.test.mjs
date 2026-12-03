// `--print-config <file>` end-to-end through the built lintrs binary: the
// output, stderr, and exit status must match ESLint's CLI byte for byte.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { binary, root } from "./test-support/fixture.mjs";

const eslint = join(root, "node_modules/eslint/bin/eslint.js");

function project(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lintrs-print-config-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import tseslint from "typescript-eslint";
const local = {
  meta: { name: "local", version: "1.2.3" },
  rules: {
    defaults: {
      meta: { schema: [{ type: "object" }], defaultOptions: [{ a: 1, b: [2] }] },
      create: () => ({}),
    },
  },
};
export default [
  { ignores: ["**/ignored/**"] },
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts"],
    plugins: { local },
    linterOptions: { reportUnusedInlineConfigs: "warn" },
    languageOptions: { globals: { window: "readonly" } },
    settings: { shared: { nested: true } },
    rules: {
      "no-debugger": "error",
      eqeqeq: ["warn", "smart"],
      "local/defaults": ["error", { b: [3] }],
    },
  },
  { files: ["src/**/*.ts"], rules: { eqeqeq: "error" } },
];
`,
  );
  return dir;
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    env: process.env,
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

const viaESLint = (dir, args) =>
  run(
    process.execPath,
    [eslint, "--no-config-lookup", "-c", "eslint.config.mjs", ...args],
    dir,
  );
const viaLintrs = (dir, args) =>
  run(binary, ["-c", "eslint.config.mjs", ...args], dir);

test("--print-config matches ESLint for matched, ignored, and unmatched files", t => {
  const dir = project(t);
  // The files need not exist: ESLint only computes their configuration.
  for (const file of [
    "src/a.ts",
    "src/ignored/a.ts",
    "lib/a.ts",
    "a.js",
    "a.cjs",
    "README.md",
    "src",
  ]) {
    const expected = viaESLint(dir, ["--print-config", file]);
    assert.equal(expected.status, 0, expected.stderr);
    assert.deepEqual(
      viaLintrs(dir, ["--print-config", file]),
      { ...expected, stderr: "" },
      file,
    );
  }
});

test("--print-config with a lint target fails as ESLint does", t => {
  const dir = project(t);
  const args = ["--print-config", "src/a.ts", "src/b.ts"];
  const expected = viaESLint(dir, args);
  assert.equal(expected.status, 2);
  assert.deepEqual(viaLintrs(dir, args), expected);
});

test("ESLint's own arguments, --no-config-lookup included, print the same config", t => {
  const dir = project(t);
  // lintrs never searches parent directories, so the flag changes nothing.
  const args = [
    "--no-config-lookup",
    "-c",
    "eslint.config.mjs",
    "--print-config",
    "src/a.ts",
  ];
  const expected = run(process.execPath, [eslint, ...args], dir);
  assert.equal(expected.status, 0, expected.stderr);
  assert.deepEqual(run(binary, args, dir), { ...expected, stderr: "" });
});
