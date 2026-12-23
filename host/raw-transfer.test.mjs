// lintrs's own parse driver (src/raw_transfer.rs) feeding oxlint's vendored
// JS plugin runtime: what rules see, syntax errors, and cleanup.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { ESLint } from "eslint";

import { binary, root } from "./test-support/fixture.mjs";
import { writeRawTransferFixture } from "./test-support/raw-transfer.mjs";

function directory(t) {
  const dir = mkdtempSync(join(import.meta.dirname, ".fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lint(config, files, extra = []) {
  return spawnSync(binary, ["-c", config, "-f", "json", ...extra, ...files], {
    // From the config's directory: with -c, patterns resolve from the cwd.
    cwd: dirname(config),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    // A parser that never hands over a file would hang the run.
    timeout: 120_000,
  });
}

// Rules read tokens, comments, nodes, locations and source lines from the
// buffers lintrs's Rust fills exactly as they read them from the buffers of
// oxlint's own lint loop (oxlint 1.96.0, before lintrs drove the runtime
// itself): the expected output is that loop's, byte for byte, but for result
// fields lintrs since made ESLint's (a BOM kept in `source`, replacement
// names in `usedDeprecatedRules`).
test("rules see what they saw under oxlint's own lint loop", t => {
  const dir = directory(t);
  const files = writeRawTransferFixture(dir);
  const config = join(dir, "eslint.config.mjs");
  const expected = readFileSync(
    join(import.meta.dirname, "test-support/raw-transfer.expected.json"),
    "utf8",
  );
  for (const extra of [[], ["--concurrency", "2"]]) {
    const result = lint(config, files, extra);
    assert.equal(result.status, 1, result.stderr);
    const actual = JSON.parse(result.stdout).map(file => ({
      ...file,
      filePath: file.filePath.slice(dir.length + 1),
    }));
    assert.equal(JSON.stringify(actual, null, 2) + "\n", expected);
  }
});

test("a file that does not parse gets ESLint's fatal parsing error, and the rest is linted", async t => {
  const dir = directory(t);
  const sources = {
    // Syntax errors, with ESLint's default parser and with typescript-eslint's.
    "syntax.js": "let a = 1;\n  const = 2;\n",
    "syntax.ts": "const s = '😀';\nconst x = ;\n",
    // Its inline configuration and directives do not apply.
    "directives.js":
      "/* eslint no-debugger: off */\n// eslint-disable-next-line no-debugger\ndebugger;\nconst = ;\n",
    // An early error: ESLint's default parser rejects the file, as does any
    // other JavaScript parser (here espree behind a parser of its own),
    // while typescript-eslint's parses it and leaves it to rules.
    "early.js": "let y;\nlet y;\ndebugger;\n",
    "early.mjs": "let y;\nlet y;\ndebugger;\n",
    "early.ts": "let y;\nlet y;\ndebugger;\n",
    // Sloppy-mode syntax parses where the configured sourceType is a
    // script, and is a parsing error in a module.
    "script.cjs": "with (o) {}\nvar n = 010;\ndebugger;\n",
    "module.js": "with (o) {}\ndebugger;\n",
    // A hashbang after a BOM is valid: ESLint parses the text without it.
    "bom.js": "\uFEFF#!/usr/bin/env node\r\ndebugger;\r\n",
    "valid.ts": "debugger;\n",
  };
  for (const [name, text] of Object.entries(sources))
    writeFileSync(join(dir, name), text);
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}\n');
  const config = join(dir, "eslint.config.mjs");
  writeFileSync(
    config,
    `import ts from 'typescript-eslint';
import * as espree from 'espree';
const wrapped = { meta: { name: 'wrapped-espree' }, parse: (code, options) => espree.parse(code, options) };
export default [
  { files: ['**/*.ts'], languageOptions: { parser: ts.parser } },
  { files: ['**/*.mjs'], languageOptions: { parser: wrapped } },
  { files: ['**/*.cjs'], languageOptions: { sourceType: 'script' } },
  { files: ['**/*.js', '**/*.cjs', '**/*.mjs', '**/*.ts'],
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: { 'no-debugger': 'error', 'no-redeclare': 'error' } },
];
`,
  );
  const files = Object.keys(sources).map(name => join(dir, name));
  const expected = Object.fromEntries(
    (
      await new ESLint({ cwd: dir, overrideConfigFile: config }).lintFiles(
        files,
      )
    ).map(result => [result.filePath, result]),
  );
  const result = lint(config, files);
  assert.equal(result.status, 1, result.stderr);
  const actual = Object.fromEntries(
    JSON.parse(result.stdout).map(file => [file.filePath, file]),
  );
  const fatal = [
    "syntax.js",
    "syntax.ts",
    "directives.js",
    "early.js",
    "early.mjs",
    "module.js",
  ];
  for (const name of Object.keys(sources)) {
    const file = join(dir, name);
    const { messages, suppressedMessages, errorCount, fatalErrorCount } =
      actual[file];
    if (!fatal.includes(name)) {
      assert.deepEqual(messages, expected[file].messages, name);
      continue;
    }
    // ESLint's shape and position; the message is oxc's.
    assert.equal(messages.length, 1, name);
    const [message] = messages;
    const [eslintMessage] = expected[file].messages;
    assert.equal(eslintMessage.fatal, true, name);
    assert.deepEqual(
      { ...message, message: undefined },
      {
        ruleId: null,
        severity: 2,
        message: undefined,
        line: message.line,
        column: message.column,
        nodeType: null,
        fatal: true,
      },
      name,
    );
    assert.match(message.message, /^Parsing error: \S/u, name);
    assert.deepEqual(suppressedMessages, [], name);
    assert.equal(errorCount, 1, name);
    assert.equal(fatalErrorCount, 1, name);
    // typescript-eslint reports zero-based columns for parsing errors;
    // lintrs reports one-based columns, as ESLint's default parser does.
    const column =
      name.endsWith(".ts") && eslintMessage.column !== undefined
        ? eslintMessage.column + 1
        : eslintMessage.column;
    assert.deepEqual(
      [message.line, message.column],
      [eslintMessage.line, column],
      name,
    );
  }
  for (const name of ["early.js", "early.mjs"])
    assert.equal(
      actual[join(dir, name)].messages[0].message,
      "Parsing error: Identifier `y` has already been declared",
    );
});

test("a file with a processor fails the run, parsing error or not", t => {
  const dir = directory(t);
  writeFileSync(join(dir, "broken.js"), "const = ;\n");
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}\n');
  const config = join(dir, "eslint.config.mjs");
  writeFileSync(
    config,
    `export default [{ files: ['**/*.js'],
  processor: { preprocess: text => [text], postprocess: messages => messages[0] },
  rules: { 'no-debugger': 'error' } }];
`,
  );
  const result = lint(config, [join(dir, "broken.js")]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /Processors are not implemented/u);
});

// A native layout without the .node binding, such as a partial build, and a
// binary with none next to it (as `cargo build` makes).
const debugBinary = join(root, "target/debug/lintrs");
test(
  "JavaScript rules without the native binding fail with how to get it",
  { skip: !existsSync(debugBinary) && "target/debug/lintrs missing" },
  t => {
    const dir = directory(t);
    writeFileSync(join(dir, "file.js"), "debugger;\n");
    writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}\n');
    const config = join(dir, "eslint.config.mjs");
    writeFileSync(
      config,
      "export default [{ files: ['**/*.js'], rules: { 'no-debugger': 'error' } }];\n",
    );
    const home = join(dir, "native");
    mkdirSync(join(home, "lib"), { recursive: true });
    writeFileSync(
      join(
        home,
        "lib",
        process.platform === "darwin" ? "liblintrs.dylib" : "liblintrs.so",
      ),
      "",
    );
    const env = { ...process.env, LINTRS_NATIVE_HOME: home };
    delete env.LINTRS_IN_PROCESS_BINDING;
    const result = spawnSync(
      debugBinary,
      ["-c", config, "-f", "json", join(dir, "file.js")],
      { cwd: dir, encoding: "utf8", timeout: 120_000, env },
    );
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /need lintrs's native binding/u);
    assert.match(result.stderr, /npm run build:native/u);
  },
);

test("a failed run stops its parser, and the next run in the thread starts clean", t => {
  const dir = directory(t);
  const files = [];
  for (let index = 0; index < 40; index++) {
    const file = join(dir, `file-${String(index).padStart(2, "0")}.ts`);
    writeFileSync(file, `export const value${index} = ${index};\n`);
    files.push(file);
  }
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}\n');
  const config = join(dir, "eslint.config.mjs");
  writeFileSync(
    config,
    `import ts from 'typescript-eslint';
export default [
  { files: ['**/*.ts'], languageOptions: { parser: ts.parser },
    plugins: { broken: { rules: { fail: { meta: { schema: [] }, create(context) {
      return { Program() {
        if (context.filename.endsWith('file-03.ts')) throw new Error('rule failed on purpose');
      } };
    } } } } },
    rules: { 'broken/fail': 'error', 'no-unused-vars': 'error' } },
];
`,
  );
  // Two runs in one thread, as a reused host worker does: the first fails
  // on its fourth file, the second lints the others.
  const others = files.filter(file => !file.endsWith("file-03.ts"));
  const script = `
import { runHost } from ${JSON.stringify(join(import.meta.dirname, "engine.mjs"))};
const configPath = ${JSON.stringify(config)};
const failure = await runHost({ configPath, paths: ${JSON.stringify(files)} }).then(
  () => "no failure",
  error => String(error.errors?.[0] ?? error),
);
const output = await runHost({ configPath, paths: ${JSON.stringify(others)} });
process.stdout.write(JSON.stringify({ failure, files: output.files.length }));
`;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", script],
    { cwd: root, encoding: "utf8", timeout: 120_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  const { failure, files: linted } = JSON.parse(result.stdout);
  assert.match(failure, /rule failed on purpose/u);
  assert.equal(linted, others.length);
});

test("a rule failing in one --concurrency worker fails the run without hanging", t => {
  const dir = directory(t);
  const files = [];
  for (let index = 0; index < 12; index++) {
    const file = join(dir, `file-${String(index).padStart(2, "0")}.ts`);
    writeFileSync(file, `export const value${index} = ${index};\n`);
    files.push(file);
  }
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}\n');
  const config = join(dir, "eslint.config.mjs");
  writeFileSync(
    config,
    `import ts from 'typescript-eslint';
export default [
  { files: ['**/*.ts'], languageOptions: { parser: ts.parser },
    plugins: { broken: { rules: { fail: { meta: { schema: [] }, create(context) {
      return { Program() {
        if (context.filename.endsWith('file-10.ts')) throw new Error('rule failed on purpose');
      } };
    } } } } },
    rules: { 'broken/fail': 'error' } },
];
`,
  );
  const result = lint(config, files, ["--concurrency", "3"]);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /rule failed on purpose/u);
  assert.equal(result.stdout, "");
});

test("shared raw-transfer pool reuses slot 0 across sequential parsers and singleBuffer streams", t => {
  const dir = directory(t);
  const fileA = join(dir, "a.ts");
  const fileB = join(dir, "b.ts");
  writeFileSync(fileA, "export const a: number = 1;\n");
  writeFileSync(fileB, "export const b: number = 2;\n");
  const script = `
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { nativeBinding } from ${JSON.stringify(join(import.meta.dirname, "native/home.mjs"))};
const require = createRequire(import.meta.url);
const binding = require(process.env.LINTRS_IN_PROCESS_BINDING ?? nativeBinding());
const layout = JSON.parse(binding.rawTransferLayout());
assert.equal(layout.sharedEnvPool, true);

const p1 = binding.rawParse(JSON.stringify([{ path: ${JSON.stringify(fileA)}, sourceType: "module", earlyErrors: false }]));
const [id1, buf1] = p1.next();
assert.equal(id1, 0);
p1.close();

const s1 = binding.rawParseStream(true);
s1.push(JSON.stringify([{ path: ${JSON.stringify(fileB)}, sourceType: "module", earlyErrors: false }]));
const [id2, buf2] = s1.next();
assert.equal(id2, 0);
assert.equal(buf2, buf1);
s1.close();
process.stdout.write("ok");
`;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "--eval", script],
    { cwd: root, encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "ok");
});
