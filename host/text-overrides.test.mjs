import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { ESLint } from "eslint";

import { pinNativeBinding } from "./native/home.mjs";
import { comparable, fixture, root } from "./test-support/fixture.mjs";
import { temporaryDirectory } from "./test-support/temporary.mjs";

// In-memory text (`textOverrides`): what an editor integration lints, through
// the persistent worker's lint thread (`kind: "results"` requests).

const nativeBin = join(root, "target/lintrs-native/bin/lintrs");
const nativeBinding = join(root, "target/lintrs-native/lib/liblintrs.node");
const skipNative =
  !(existsSync(nativeBin) && existsSync(nativeBinding)) &&
  process.env.CI === undefined
    ? "native build missing"
    : false;

function lintThread(t, env = {}) {
  // As the persistent worker does: the lint thread's exit must not unload
  // the binding under the threads it started (Linux).
  pinNativeBinding();
  const worker = new Worker(new URL("./lint-thread.mjs", import.meta.url), {
    env: { ...process.env, ...env },
    stdout: true,
  });
  t.after(() => worker.terminate());
  return request =>
    new Promise((resolve, reject) => {
      const onError = error => reject(error);
      worker.once("error", onError);
      worker.once("message", message => {
        worker.off("error", onError);
        if (message.results === undefined)
          reject(new Error(`results request failed: ${message.stderr}`));
        else resolve(message.results);
      });
      worker.postMessage({ kind: "results", concurrency: "off", ...request });
    });
}

function shape(result) {
  return {
    messages: result.messages.map(comparable),
    errorCount: result.errorCount,
    warningCount: result.warningCount,
    fixableErrorCount: result.fixableErrorCount,
    fixableWarningCount: result.fixableWarningCount,
    ...(result.output === undefined ? {} : { output: result.output }),
  };
}

async function eslintText(f, text, filePath, options = {}) {
  const eslint = new ESLint({
    cwd: f.dir,
    overrideConfigFile: f.config,
    ...options,
  });
  const [result] = await eslint.lintText(text, { filePath });
  return result;
}

test("in-memory text is linted instead of disk, unsaved files included", async t => {
  const f = fixture(t, {
    rules: {
      "no-var": "error",
      "prefer-const": "error",
      "no-debugger": "error",
      semi: "error",
    },
    source: "export const clean = 1;\n",
  });
  const request = lintThread(t);
  const buffer = "var x = 1\ndebugger;\nexport { x }\n";
  const unsaved = join(f.dir, "unsaved.ts");

  const [onDisk] = await request({
    cwd: f.dir,
    config: f.config,
    paths: [f.file],
  });
  assert.deepEqual(onDisk.messages, []);

  const results = await request({
    cwd: f.dir,
    config: f.config,
    paths: [f.file, unsaved],
    textOverrides: { [f.file]: buffer, [unsaved]: "debugger\n" },
  });
  assert.deepEqual(
    results.map(result => result.filePath),
    [f.file, unsaved],
  );
  assert.deepEqual(
    shape(results[0]),
    shape(await eslintText(f, buffer, f.file)),
  );
  assert.deepEqual(
    shape(results[1]),
    shape(await eslintText(f, "debugger\n", unsaved)),
  );
  assert.equal(readFileSync(f.file, "utf8"), "export const clean = 1;\n");

  // Fixing returns the fixed buffer and writes nothing, even with `fix`.
  const [fixed] = await request({
    cwd: f.dir,
    config: f.config,
    paths: [f.file],
    textOverrides: { [f.file]: buffer },
    fix: true,
  });
  assert.equal(fixed.output, "const x = 1;\ndebugger;\nexport { x };\n");
  assert.deepEqual(
    shape(fixed),
    shape(await eslintText(f, buffer, f.file, { fix: true })),
  );
  assert.equal(readFileSync(f.file, "utf8"), "export const clean = 1;\n");

  // An ignored file lints to nothing.
  const ignored = join(f.dir, "node_modules", "ignored.ts");
  assert.deepEqual(
    await request({
      cwd: f.dir,
      config: f.config,
      paths: [ignored],
      textOverrides: { [ignored]: "debugger;\n" },
    }),
    [],
  );
});

test("in-memory text decides inline configuration and parsing errors", async t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "/* eslint no-debugger: off */\ndebugger;\n",
  });
  const request = lintThread(t);
  const lintBuffer = async text =>
    (
      await request({
        cwd: f.dir,
        config: f.config,
        paths: [f.file],
        textOverrides: { [f.file]: text },
      })
    )[0];

  // Disk turns no-debugger off; the buffer does not.
  const enabled = await lintBuffer("debugger;\n");
  assert.deepEqual(
    shape(enabled),
    shape(await eslintText(f, "debugger;\n", f.file)),
  );
  assert.equal(enabled.errorCount, 1);
  // And the other way around, with a global too.
  const disabled = await lintBuffer(
    "/* eslint no-debugger: off, no-undef: error */\n/* global answer */\ndebugger;\nanswer;\n",
  );
  assert.deepEqual(disabled.messages, []);

  const broken = await lintBuffer("const = 1;\n");
  assert.equal(broken.messages.length, 1);
  assert.equal(broken.messages[0].fatal, true);
  assert.equal(broken.messages[0].line, 1);
  assert.match(broken.messages[0].message, /^Parsing error: /u);
});

test("GraphQL files are linted from in-memory text", async t => {
  const f = fixture(t, {
    graphql: true,
    rules: {
      "@graphql-eslint/no-anonymous-operations": "error",
      "@graphql-eslint/fields-on-correct-type": "error",
    },
    source: "query Named { greeting }\n",
  });
  const request = lintThread(t);
  const buffer = "{ greeting missing }\n";
  const [result] = await request({
    cwd: f.dir,
    config: f.config,
    paths: [f.file],
    textOverrides: { [f.file]: buffer },
  });
  assert.deepEqual(shape(result), shape(await eslintText(f, buffer, f.file)));
  assert.equal(result.errorCount, 2);
});

test("typed rules see in-memory text, in the linted file and in the files it imports", async t => {
  const f = fixture(t, {
    typed: true,
    rules: { "@typescript-eslint/no-unnecessary-type-assertion": "error" },
    source: "export const x = 1;\n",
  });
  const a = join(f.dir, "a.ts");
  const b = join(f.dir, "b.ts");
  writeFileSync(a, "export declare const value: string | number;\n");
  writeFileSync(
    b,
    'import { value } from "./a";\nexport const y = value as number;\n',
  );
  const request = lintThread(t);

  const buffer = "export const x: number = 1 as number;\n";
  const [own] = await request({
    cwd: f.dir,
    config: f.config,
    paths: [f.file],
    textOverrides: { [f.file]: buffer },
  });
  assert.deepEqual(shape(own), shape(await eslintText(f, buffer, f.file)));
  assert.equal(own.errorCount, 1);
  const [ownFixed] = await request({
    cwd: f.dir,
    config: f.config,
    paths: [f.file],
    textOverrides: { [f.file]: buffer },
    fixDryRun: true,
  });
  assert.equal(ownFixed.output, "export const x: number = 1;\n");
  assert.equal(ownFixed.errorCount, 0);

  // b.ts on disk asserts a union to number: necessary.
  const [plain] = await request({ cwd: f.dir, config: f.config, paths: [b] });
  assert.equal(plain.errorCount, 0);
  // With a.ts's unsaved text declaring a number, b.ts's assertion is not.
  const narrowed = { [a]: "export declare const value: number;\n" };
  const [crossFile] = await request({
    cwd: f.dir,
    config: f.config,
    paths: [b],
    textOverrides: narrowed,
  });
  assert.equal(crossFile.errorCount, 1, JSON.stringify(crossFile.messages));
  assert.equal(
    crossFile.messages[0].ruleId,
    "@typescript-eslint/no-unnecessary-type-assertion",
  );
  const [crossFixed] = await request({
    cwd: f.dir,
    config: f.config,
    paths: [b],
    textOverrides: narrowed,
    fixDryRun: true,
  });
  assert.equal(
    crossFixed.output,
    'import { value } from "./a";\nexport const y = value;\n',
  );
  assert.equal(crossFixed.errorCount, 0);
  assert.equal(
    readFileSync(a, "utf8"),
    "export declare const value: string | number;\n",
  );
});

test("--concurrency threads lint in-memory text too", async t => {
  const f = fixture(t, {
    typed: true,
    rules: {
      "no-var": "error",
      "prefer-const": "error",
      "no-debugger": "error",
      semi: "error",
      "@typescript-eslint/no-unnecessary-type-assertion": "error",
    },
    source: "export const sample = 1;\n",
  });
  const names = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
  const files = names.map(name => join(f.dir, name));
  for (const file of files) writeFileSync(file, "export const clean = 1;\n");
  const buffers = Object.fromEntries(
    files.map((file, index) => [
      file,
      index % 2 === 0
        ? `var v${index}: number = 1 as number\nexport { v${index} }\n`
        : `/* eslint no-debugger: off */\ndebugger;\nvar v${index} = ${index};\nexport { v${index} };\n`,
    ]),
  );
  const request = lintThread(t);
  const serial = await request({
    cwd: f.dir,
    config: f.config,
    paths: files,
    textOverrides: buffers,
  });
  const parallel = await request({
    cwd: f.dir,
    config: f.config,
    paths: files,
    textOverrides: buffers,
    concurrency: 2,
  });
  assert.deepEqual(parallel, serial);
  // Every file has problems in memory, none on disk.
  assert.ok(serial.every(result => result.errorCount > 0));
  for (const [index, file] of files.entries())
    assert.deepEqual(
      shape(serial[index]),
      shape(await eslintText(f, buffers[file], file)),
    );

  const fixed = await request({
    cwd: f.dir,
    config: f.config,
    paths: files,
    textOverrides: buffers,
    concurrency: 2,
    fixDryRun: true,
  });
  assert.deepEqual(
    fixed.map(result => result.output),
    [
      "const v0: number = 1;\nexport { v0 };\n",
      "/* eslint no-debugger: off */\ndebugger;\nconst v1 = 1;\nexport { v1 };\n",
      "const v2: number = 1;\nexport { v2 };\n",
      "/* eslint no-debugger: off */\ndebugger;\nconst v3 = 3;\nexport { v3 };\n",
      "const v4: number = 1;\nexport { v4 };\n",
    ],
  );
  for (const file of files)
    assert.equal(readFileSync(file, "utf8"), "export const clean = 1;\n");
});

test(
  "native rules run on in-memory text, and autofix passes stack on it",
  { skip: skipNative },
  async t => {
    const dir = temporaryDirectory("lintrs-native-overrides-");
    const cache = temporaryDirectory("lintrs-native-overrides-cache-");
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
    const crateDir = join(dir, "rules");
    cpSync(join(root, "fixtures/native/demo-rules"), crateDir, {
      recursive: true,
    });
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, target: "es2022", module: "esnext" },
        include: ["**/*.ts"],
      }),
    );
    const sample = join(dir, "sample.ts");
    writeFileSync(sample, "export const unrelated = 1;\n");
    const config = join(dir, "eslint.config.mjs");
    writeFileSync(
      config,
      `import { nativePlugin } from ${JSON.stringify(`file://${join(root, "host/native/index.mjs")}`)};
export default [{
  files: ['**/*.ts'],
  plugins: {
    demo: nativePlugin({
      name: 'demo',
      rules: ['rename-value', 'value-is-string'],
      crate: ${JSON.stringify(crateDir)},
      meta: { 'rename-value': { type: 'suggestion', fixable: 'code' } },
    }),
  },
  languageOptions: { parserOptions: { projectService: true } },
  rules: {
    'demo/rename-value': ['error', { match: 'oldName', replacement: 'value' }],
    'demo/value-is-string': 'error',
  },
}];\n`,
    );
    const request = lintThread(t, {
      LINTRS_TYPED_NATIVE: "1",
      LINTRS_IN_PROCESS_BINDING: nativeBinding,
      LINTRS_BINARY: nativeBin,
      LINTRS_CACHE_DIR: cache,
    });
    const buffer = "export const oldName: string = 'hello';\n";
    const [plain] = await request({ cwd: dir, config, paths: [sample] });
    assert.deepEqual(plain.messages, []);
    const [result] = await request({
      cwd: dir,
      config,
      paths: [sample],
      textOverrides: { [sample]: buffer },
    });
    assert.deepEqual(
      result.messages.map(message => message.ruleId),
      ["demo/rename-value"],
    );
    // Pass 2 lints the renamed text, so demo/value-is-string sees `value`.
    const [fixed] = await request({
      cwd: dir,
      config,
      paths: [sample],
      textOverrides: { [sample]: buffer },
      fixDryRun: true,
    });
    assert.equal(fixed.output, "export const value: string = 'hello';\n");
    assert.deepEqual(
      fixed.messages.map(message => message.ruleId),
      ["demo/value-is-string"],
    );
    assert.equal(readFileSync(sample, "utf8"), "export const unrelated = 1;\n");
  },
);
