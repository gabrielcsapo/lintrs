import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { ESLint } from "eslint";

import {
  binary,
  comparable,
  fixture,
  oracle,
  run,
} from "./test-support/fixture.mjs";

// ESLint reports what is wrong with an inline configuration comment as a
// message on that comment and lints the rest; it does not fail the run.
const CASES = [
  ["an unknown rule", '/* eslint no-nope: "error" */\ndebugger;\n'],
  [
    "a removed rule",
    '/* eslint valid-jsdoc: "error", no-debugger: "warn" */\ndebugger;\n',
  ],
  ["invalid JSON", "/* eslint no-debugger: [error */\ndebugger;\n"],
  ["an invalid severity", '/* eslint no-debugger: "bogus" */\ndebugger;\n'],
  [
    "invalid rule options",
    '/* eslint no-console: ["error", { "allow": 5 }] */\nconsole.log(1);\ndebugger;\n',
  ],
  [
    "a rule configured twice",
    '/* eslint no-debugger: "off" */\n/* eslint no-debugger: "error" */\ndebugger;\n',
  ],
  ["an invalid global", "/* global foo: bogus */\nfoo = 1;\ndebugger;\n"],
];

for (const [name, source] of CASES) {
  test(`inline configuration with ${name} is a message, as in ESLint`, async t => {
    const f = fixture(t, {
      rules: { "no-debugger": "error", "no-undef": "error" },
      source,
    });
    const result = run(f);
    assert.notEqual(result.status, 2, result.stderr);
    const [actual] = JSON.parse(result.stdout);
    const expected = await oracle(f);
    assert.deepEqual(
      actual.messages.map(comparable),
      expected.messages.map(comparable),
    );
    assert.equal(actual.errorCount, expected.errorCount);
    assert.equal(actual.fatalErrorCount, expected.fatalErrorCount);
  });
}

// ESLint reads each autofix pass's inline configuration again, so a rule
// only a fix's new configuration comment turns on runs in the next pass.
test("a rule enabled by inline configuration an autofix pass adds runs in the next pass", async t => {
  const f = fixture(t, {
    rules: {},
    source: "debugger;\n",
    extraConfig: `{ files: ['**/*.ts'], plugins: { t: { rules: { enable: {
  meta: { type: 'problem', fixable: 'code', schema: [] },
  create(context) {
    return { Program(node) {
      if (!context.sourceCode.text.startsWith('/*'))
        context.report({ node, message: 'Enable no-debugger.', fix: fixer => fixer.insertTextBefore(node, '/* eslint no-debugger: "error" */\\n') });
    } };
  } } } } }, rules: { 't/enable': 'error' } }`,
  });
  const result = run(f, ["--fix-dry-run"]);
  assert.notEqual(result.status, 2, result.stderr);
  const [actual] = JSON.parse(result.stdout);
  const eslint = new ESLint({
    cwd: f.dir,
    overrideConfigFile: f.config,
    fix: true,
  });
  const [expected] = await eslint.lintFiles([f.file]);
  assert.equal(actual.output, expected.output);
  assert.deepEqual(
    actual.messages.map(comparable),
    expected.messages.map(comparable),
  );
});

// `exported`, `eslint-env` and `noInlineConfig`, in JavaScript and
// TypeScript files, compared with ESLint.
const COMMENT_CASES = [
  [
    "`exported` in a script marks its variables used",
    "a.js",
    "/* exported foo, baz */\nfunction foo() {}\nfunction bar() {}\nvar baz = 1;\n",
  ],
  [
    "`exported` in a module does nothing",
    "a.mjs",
    "/* exported foo */\nfunction foo() {}\n",
  ],
  [
    "`exported` with globals",
    "a.js",
    "/* global qux */\n/* exported foo */\nfunction foo() { return qux; }\nfunction bar() {}\n",
  ],
  [
    "`eslint-env` in a JavaScript file does nothing",
    "a.js",
    "/* eslint-env node */\nprocess.exit();\n",
  ],
  [
    "`eslint-env` in a TypeScript file does nothing",
    "a.ts",
    "/* eslint-env node */\nprocess.exit();\nexport {};\n",
  ],
  [
    "`noInlineConfig` warns about each inline configuration comment",
    "off/a.js",
    "/* global baz */\nbaz();\n/* exported foo */\nfunction foo() {}\n/* eslint-disable no-undef */\nqux();\n// eslint-disable-next-line no-undef\nquux();\n/* eslint no-undef: off */\n/* eslint-env node */\n// exported foo\n// eslint-disable no-undef\nbar(); // eslint-disable-line no-undef\n",
  ],
  [
    "`noInlineConfig` in a TypeScript file",
    "off/a.ts",
    "/* eslint-disable no-undef */\n// eslint-disable-next-line no-undef\nqux();\nexport {};\n",
  ],
];

const COMMENT_CONFIG = `import ts from "typescript-eslint";
export default [
  {
    files: ["**/*.js", "**/*.mjs"],
    languageOptions: { sourceType: "script" },
  },
  { files: ["**/*.mjs"], languageOptions: { sourceType: "module" } },
  { files: ["**/*.ts"], languageOptions: { parser: ts.parser } },
  {
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: { "no-unused-vars": "error", "no-undef": "error" },
  },
  { files: ["off/**"], linterOptions: { noInlineConfig: true } },
];
`;

for (const [name, path, source] of COMMENT_CASES) {
  test(`${name}, as in ESLint`, async t => {
    const dir = mkdtempSync(join(import.meta.dirname, ".fixture-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ type: "commonjs" }),
    );
    const config = join(dir, "eslint.config.mjs");
    writeFileSync(config, COMMENT_CONFIG);
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
    const result = spawnSync(binary, ["-c", config, "-f", "json", file], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.notEqual(result.status, 2, result.stderr);
    const [actual] = JSON.parse(result.stdout);
    const eslint = new ESLint({ cwd: dir, overrideConfigFile: config });
    const [expected] = await eslint.lintFiles([file]);
    assert.ok(expected.messages.length > 0);
    assert.deepEqual(
      actual.messages.map(comparable),
      expected.messages.map(comparable),
    );
    assert.equal(actual.errorCount, expected.errorCount);
    assert.equal(actual.warningCount, expected.warningCount);
  });
}

test("--no-inline-config ignores directives and inline configs without emitting noInlineConfig or unused-directive diagnostics, as in ESLint", async t => {
  const dir = mkdtempSync(join(import.meta.dirname, ".fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  const config = join(dir, "eslint.config.mjs");
  writeFileSync(config, COMMENT_CONFIG);

  for (const [relPath, source] of [
    [
      "a.mjs",
      "/* global baz */\nbaz();\n/* eslint no-undef: off */\n// eslint-disable-next-line no-undef\nqux();\n// eslint-disable-next-line no-unused-vars\nexport const used = 1;\n",
    ],
    ["off/b.js", "/* eslint-disable no-undef */\nqux();\n"],
  ]) {
    const file = join(dir, relPath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
    for (const concurrency of ["off", "2"]) {
      const result = spawnSync(
        binary,
        [
          "-c",
          config,
          "-f",
          "json",
          "--no-inline-config",
          "--concurrency",
          concurrency,
          file,
        ],
        { cwd: dir, encoding: "utf8" },
      );
      assert.notEqual(result.status, 2, result.stderr);
      const [actual] = JSON.parse(result.stdout);
      const eslint = new ESLint({
        cwd: dir,
        overrideConfigFile: config,
        allowInlineConfig: false,
      });
      const [expected] = await eslint.lintFiles([file]);
      assert.deepEqual(
        actual.messages.map(comparable),
        expected.messages.map(comparable),
      );
      assert.equal(actual.errorCount, expected.errorCount);
      assert.equal(actual.warningCount, expected.warningCount);
    }
  }
});

test("`linterOptions.noInlineConfig` warnings survive output formats that keep no source", t => {
  const dir = mkdtempSync(join(import.meta.dirname, ".fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  const config = join(dir, "eslint.config.mjs");
  writeFileSync(
    config,
    `export default [{ files: ["**/*.js"], linterOptions: { noInlineConfig: true }, rules: { "no-debugger": "error" } }];\n`,
  );
  writeFileSync(join(dir, "a.js"), "/* eslint-disable */\nexport {};\n");
  writeFileSync(join(dir, "b.js"), "// eslint-disable-line\nexport {};\n");
  for (const concurrency of ["off", "2"]) {
    const result = spawnSync(
      binary,
      [
        "-c",
        config,
        "--max-warnings",
        "0",
        "--concurrency",
        concurrency,
      ].concat(["a.js", "b.js"]),
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout.match(/has no effect because/gu)?.length, 2);
  }
});
