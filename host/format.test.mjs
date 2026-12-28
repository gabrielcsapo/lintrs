import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

import { ESLint } from "eslint";

import { normalizeFormatterPackageName } from "./format.mjs";
import { binary, fixture } from "./test-support/fixture.mjs";

function runLintrs(args, cwd, extraEnv = {}) {
  return spawnSync(binary, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...extraEnv },
  });
}

test("normalizeFormatterPackageName matches ESLint's naming rules", () => {
  assert.equal(
    normalizeFormatterPackageName("stylish"),
    "eslint-formatter-stylish",
  );
  assert.equal(
    normalizeFormatterPackageName("eslint-formatter-compact"),
    "eslint-formatter-compact",
  );
  assert.equal(
    normalizeFormatterPackageName("@scope"),
    "@scope/eslint-formatter",
  );
  assert.equal(
    normalizeFormatterPackageName("@scope/eslint-formatter"),
    "@scope/eslint-formatter",
  );
  assert.equal(
    normalizeFormatterPackageName("@scope/bar"),
    "@scope/eslint-formatter-bar",
  );
  assert.equal(
    normalizeFormatterPackageName("@scope/eslint-formatter-bar"),
    "@scope/eslint-formatter-bar",
  );
  assert.equal(
    normalizeFormatterPackageName("@scope\\bar"),
    "@scope/eslint-formatter-bar",
  );
});

test("-o / --output-file writes built-in unix and json reports, creates parent dirs, and suppresses stdout", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error", "no-console": "warn" },
    source: "debugger;\nconsole.log(1);\n",
  });

  const jsonOut = join(f.dir, "reports", "nested", "lint.json");
  const jsonRun = runLintrs(
    ["-c", f.config, "-f", "json", "-o", "reports/nested/lint.json", f.file],
    f.dir,
  );
  assert.equal(jsonRun.status, 1, jsonRun.stderr);
  assert.equal(jsonRun.stdout, "");
  const parsed = JSON.parse(readFileSync(jsonOut, "utf8"));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].filePath, f.file);
  assert.equal(parsed[0].errorCount, 1);
  assert.equal(parsed[0].warningCount, 1);

  const unixRun = runLintrs(
    ["-c", f.config, "--quiet", "--output-file", "reports/quiet.txt", f.file],
    f.dir,
  );
  assert.equal(unixRun.status, 1, unixRun.stderr);
  assert.equal(unixRun.stdout, "");
  const unixText = readFileSync(join(f.dir, "reports", "quiet.txt"), "utf8");
  assert.match(unixText, /\[Error\/no-debugger\]/u);
  assert.doesNotMatch(unixText, /no-console/u);

  // Clean file with -o exits 0 and still writes the output file.
  const cleanFile = join(f.dir, "clean.ts");
  writeFileSync(cleanFile, "export const ok = 1;\n");
  const cleanRun = runLintrs(
    ["-c", f.config, "-f", "json", "-o", "clean/report.json", cleanFile],
    f.dir,
  );
  assert.equal(cleanRun.status, 0, cleanRun.stderr);
  assert.equal(cleanRun.stdout, "");
  assert.equal(
    JSON.parse(readFileSync(join(f.dir, "clean", "report.json"), "utf8"))[0]
      .errorCount,
    0,
  );
});

test("-o / --output-file works with --concurrency 2", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "debugger;\n",
  });
  const second = join(f.dir, "second.ts");
  writeFileSync(second, "debugger;\n");

  const run = runLintrs(
    [
      "-c",
      f.config,
      "--concurrency",
      "2",
      "-f",
      "json",
      "-o",
      "parallel/out.json",
      f.file,
      second,
    ],
    f.dir,
  );
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, "");
  const results = JSON.parse(
    readFileSync(join(f.dir, "parallel", "out.json"), "utf8"),
  );
  assert.equal(results.length, 2);
});

test("-o / --output-file rejects an existing directory path with exit 2", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "export const ok = 1;\n",
  });
  const outDir = join(f.dir, "existing-dir");
  mkdirSync(outDir);

  const run = runLintrs(["-c", f.config, "-o", "existing-dir", f.file], f.dir);
  assert.equal(run.status, 2);
  assert.equal(run.stdout, "");
  assert.match(
    run.stderr,
    /Cannot write to output file path, it is a directory: existing-dir/u,
  );
});

test("-f loads ESLint built-in formatters (stylish, json-with-metadata, html) matching ESLint", async t => {
  const f = fixture(t, {
    rules: {
      "no-debugger": "error",
      "@typescript-eslint/no-explicit-any": "warn",
    },
    source: "debugger;\nexport const x: any = 1;\n",
  });

  const eslint = new ESLint({ cwd: f.dir, overrideConfigFile: f.config });
  const eslintResults = await eslint.lintFiles([f.file]);

  const metaRun = runLintrs(
    ["-c", f.config, "-f", "json-with-metadata", f.file],
    f.dir,
  );
  assert.equal(metaRun.status, 1, metaRun.stderr);
  const actualMeta = JSON.parse(metaRun.stdout);
  const eslintMetaFormatter = await eslint.loadFormatter("json-with-metadata");
  const expectedMeta = JSON.parse(
    await eslintMetaFormatter.format(eslintResults),
  );
  assert.equal(actualMeta.metadata.cwd, expectedMeta.metadata.cwd);
  assert.deepEqual(
    Object.keys(actualMeta.metadata.rulesMeta).sort(),
    Object.keys(expectedMeta.metadata.rulesMeta).sort(),
  );
  assert.equal(
    actualMeta.metadata.rulesMeta["no-debugger"].type,
    expectedMeta.metadata.rulesMeta["no-debugger"].type,
  );
  assert.equal(
    actualMeta.metadata.rulesMeta["@typescript-eslint/no-explicit-any"].docs
      .url,
    expectedMeta.metadata.rulesMeta["@typescript-eslint/no-explicit-any"].docs
      .url,
  );

  // Stylish with zero issues emits empty stdout (matching ESLint).
  const cleanFile = join(f.dir, "clean.ts");
  writeFileSync(cleanFile, "export const y = 2;\n");
  const cleanStylish = runLintrs(
    ["-c", f.config, "-f", "stylish", cleanFile],
    f.dir,
  );
  assert.equal(cleanStylish.status, 0, cleanStylish.stderr);
  assert.equal(cleanStylish.stdout, "");

  // HTML formatter written to -o file.
  const htmlRun = runLintrs(
    ["-c", f.config, "-f", "html", "-o", "out/report.html", f.file],
    f.dir,
  );
  assert.equal(htmlRun.status, 1, htmlRun.stderr);
  assert.equal(htmlRun.stdout, "");
  const html = readFileSync(join(f.dir, "out", "report.html"), "utf8");
  assert.match(html, /<!DOCTYPE html>/u);
  assert.match(html, /no-debugger/u);
});

test("-f loads custom CJS, ESM, async, TypeScript, extensionless, and absolute formatter paths", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "debugger;\n",
  });

  // 1. Relative CommonJS formatter
  writeFileSync(
    join(f.dir, "fmt.cjs"),
    `module.exports = function(results, data) {
  return JSON.stringify({
    kind: "cjs",
    cwd: data.cwd,
    hasSource: typeof results[0].source === "string" && results[0].source.includes("debugger"),
    ruleType: data.rulesMeta["no-debugger"]?.type,
    count: results[0].errorCount,
  });
};\n`,
  );
  const cjsRun = runLintrs(["-c", f.config, "-f", "./fmt.cjs", f.file], f.dir);
  assert.equal(cjsRun.status, 1, cjsRun.stderr);
  assert.deepEqual(JSON.parse(cjsRun.stdout), {
    kind: "cjs",
    cwd: f.dir,
    hasSource: true,
    ruleType: "problem",
    count: 1,
  });

  // 2. Relative ESM async formatter + -o output file (written verbatim without extra newline)
  writeFileSync(
    join(f.dir, "fmt-async.mjs"),
    `export default async function(results, data) {
  await Promise.resolve();
  return \`ASYNC:\${results.length}:\${data.cwd}:\${results[0].messages[0].ruleId}\`;
};\n`,
  );
  const asyncRun = runLintrs(
    ["-c", f.config, "-f", "./fmt-async.mjs", "-o", "out/async.txt", f.file],
    f.dir,
  );
  assert.equal(asyncRun.status, 1, asyncRun.stderr);
  assert.equal(asyncRun.stdout, "");
  assert.equal(
    readFileSync(join(f.dir, "out", "async.txt"), "utf8"),
    `ASYNC:1:${f.dir}:no-debugger`,
  );

  // 3. Extensionless relative path + absolute path
  writeFileSync(
    join(f.dir, "fmt-ext.js"),
    `module.exports = results => "EXT:" + results[0].errorCount;\n`,
  );
  const extRun = runLintrs(["-c", f.config, "-f", "./fmt-ext", f.file], f.dir);
  assert.equal(extRun.status, 1, extRun.stderr);
  assert.equal(extRun.stdout, "EXT:1\n");

  const absRun = runLintrs(
    ["-c", f.config, "-f", resolve(f.dir, "fmt-ext.js"), f.file],
    f.dir,
  );
  assert.equal(absRun.status, 1, absRun.stderr);
  assert.equal(absRun.stdout, "EXT:1\n");

  // 4. TypeScript formatter
  writeFileSync(
    join(f.dir, "fmt.mts"),
    `export default function format(results: Array<{ errorCount: number }>): string {
  return \`TS:\${results[0].errorCount}\`;
}\n`,
  );
  const tsRun = runLintrs(["-c", f.config, "-f", "./fmt.mts", f.file], f.dir);
  assert.equal(tsRun.status, 1, tsRun.stderr);
  assert.equal(tsRun.stdout, "TS:1\n");
});

test("-f resolves eslint-formatter-* and @scope/eslint-formatter-* npm packages from cwd", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "debugger;\n",
  });

  const unscopedDir = join(f.dir, "node_modules", "eslint-formatter-demo");
  mkdirSync(unscopedDir, { recursive: true });
  writeFileSync(
    join(unscopedDir, "package.json"),
    JSON.stringify({ name: "eslint-formatter-demo", main: "index.js" }),
  );
  writeFileSync(
    join(unscopedDir, "index.js"),
    `module.exports = results => "UNSCOPED:" + results[0].errorCount;\n`,
  );

  const scopedDir = join(
    f.dir,
    "node_modules",
    "@acme",
    "eslint-formatter-custom",
  );
  mkdirSync(scopedDir, { recursive: true });
  writeFileSync(
    join(scopedDir, "package.json"),
    JSON.stringify({
      name: "@acme/eslint-formatter-custom",
      main: "index.js",
    }),
  );
  writeFileSync(
    join(scopedDir, "index.js"),
    `module.exports = results => "SCOPED:" + results[0].errorCount;\n`,
  );

  const unscoped = runLintrs(["-c", f.config, "-f", "demo", f.file], f.dir);
  assert.equal(unscoped.status, 1, unscoped.stderr);
  assert.equal(unscoped.stdout, "UNSCOPED:1\n");

  const scoped = runLintrs(
    ["-c", f.config, "-f", "@acme/custom", f.file],
    f.dir,
  );
  assert.equal(scoped.status, 1, scoped.stderr);
  assert.equal(scoped.stdout, "SCOPED:1\n");
});

test("-f reports exit 2 for missing, invalid, and removed ESLint formatters", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "export const ok = 1;\n",
  });

  const missing = runLintrs(
    ["-c", f.config, "-f", "./no-such-formatter.js", f.file],
    f.dir,
  );
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /There was a problem loading formatter/u);

  writeFileSync(join(f.dir, "not-a-fn.cjs"), "module.exports = 42;\n");
  const badExport = runLintrs(
    ["-c", f.config, "-f", "./not-a-fn.cjs", f.file],
    f.dir,
  );
  assert.equal(badExport.status, 2);
  assert.match(badExport.stderr, /Formatter must be a function/u);

  const removed = runLintrs(["-c", f.config, "-f", "compact", f.file], f.dir);
  assert.equal(removed.status, 2);
  assert.match(
    removed.stderr,
    /The compact formatter is no longer part of core ESLint/u,
  );
});

test("-o writes a formatter's output as returned, as ESLint's printResults does", async t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "debugger;\n",
  });
  const clean = join(f.dir, "clean.ts");
  writeFileSync(clean, "export const ok = 1;\n");

  // json: JSON.stringify(results) with no trailing newline.
  const json = runLintrs(
    ["-c", f.config, "-f", "json", "-o", "r.json", f.file],
    f.dir,
  );
  assert.equal(json.status, 1, json.stderr);
  const written = readFileSync(join(f.dir, "r.json"), "utf8");
  assert.ok(written.endsWith("]"), JSON.stringify(written.slice(-3)));
  const eslint = new ESLint({ cwd: f.dir, overrideConfigFile: f.config });
  const formatter = await eslint.loadFormatter("json");
  const expected = await formatter.format(await eslint.lintFiles([f.file]));
  assert.equal(written.endsWith("\n"), expected.endsWith("\n"));

  // unix on a clean run: an empty file, not a newline.
  const unix = runLintrs(["-c", f.config, "-o", "clean.txt", clean], f.dir);
  assert.equal(unix.status, 0, unix.stderr);
  assert.equal(readFileSync(join(f.dir, "clean.txt"), "utf8"), "");

  // A formatter returning undefined cannot be written: exit 2 with
  // ESLint's message.
  writeFileSync(
    join(f.dir, "nothing.cjs"),
    "module.exports = () => undefined;\n",
  );
  const nothing = runLintrs(
    ["-c", f.config, "-f", "./nothing.cjs", "-o", "n.txt", f.file],
    f.dir,
  );
  assert.equal(nothing.status, 2, nothing.stderr);
  assert.match(nothing.stderr, /There was a problem writing the output file/u);

  // A value starting with "-" stays the option's value.
  const dashed = runLintrs(
    ["-c", f.config, "--output-file=-report.txt", f.file],
    f.dir,
  );
  assert.equal(dashed.status, 1, dashed.stderr);
  assert.match(
    readFileSync(join(f.dir, "-report.txt"), "utf8"),
    /\[Error\/no-debugger\]/u,
  );
});

test("--max-warnings enforces warning thresholds, passes maxWarningsExceeded to formatters, and combines with --quiet and --cache flags as in ESLint", t => {
  const f = fixture(t, {
    rules: { "no-console": "warn", "no-debugger": "error" },
    source: "console.log(1);\nconsole.log(2);\n",
  });

  // Exceeding --max-warnings 1 with zero errors prints ESLint's message to stderr and exits 1.
  const exceeded = runLintrs(
    [
      "-c",
      f.config,
      "-f",
      "json-with-metadata",
      "--max-warnings",
      "1",
      "--cache",
      "--cache-location",
      ".eslintcache",
      "--cache-strategy",
      "content",
      f.file,
    ],
    f.dir,
  );
  assert.equal(exceeded.status, 1, exceeded.stderr);
  assert.equal(
    exceeded.stderr,
    "ESLint found too many warnings (maximum: 1).\n",
  );
  const metadataPayload = JSON.parse(exceeded.stdout);
  assert.deepEqual(metadataPayload.metadata.maxWarningsExceeded, {
    maxWarnings: 1,
    foundWarnings: 2,
  });

  // Meeting threshold (--max-warnings 2) or --max-warnings -1 exits 0 with no stderr message.
  for (const limit of ["2", "-1"]) {
    const within = runLintrs(
      ["-c", f.config, "-f", "json", "--max-warnings", limit, f.file],
      f.dir,
    );
    assert.equal(within.status, 0, within.stderr);
    assert.equal(within.stderr, "");
  }

  // With --quiet --max-warnings 0: warn rules still run for the exit threshold, while stdout omits warning-only files.
  const quietExceeded = runLintrs(
    ["-c", f.config, "-f", "json", "--quiet", "--max-warnings", "0", f.file],
    f.dir,
  );
  assert.equal(quietExceeded.status, 1);
  assert.equal(
    quietExceeded.stderr,
    "ESLint found too many warnings (maximum: 0).\n",
  );
  assert.deepEqual(JSON.parse(quietExceeded.stdout), []);

  // When an error is also present, ESLint exits 1 without printing the max-warnings message, and --quiet strips warning messages from the error file.
  const mixedFile = join(f.dir, "mixed.ts");
  writeFileSync(mixedFile, "debugger;\nconsole.log(1);\n");
  const mixedQuiet = runLintrs(
    ["-c", f.config, "-f", "json", "--quiet", "--max-warnings", "0", mixedFile],
    f.dir,
  );
  assert.equal(mixedQuiet.status, 1);
  assert.equal(mixedQuiet.stderr, "");
  const [mixedResult] = JSON.parse(mixedQuiet.stdout);
  assert.equal(mixedResult.errorCount, 1);
  assert.equal(mixedResult.warningCount, 0);
  assert.equal(mixedResult.messages.length, 1);
  assert.equal(mixedResult.messages[0].ruleId, "no-debugger");
});

test("-f loads external CJS formatters that resolve ESLint dependencies via process.argv[1]", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "debugger;\n",
  });
  const extDir = mkdtempSync(join(tmpdir(), "lintrs-external-fmt-"));
  t.after(() => rmSync(extDir, { recursive: true, force: true }));

  // Simulate a non-hoisted package layout where an ESLint-scoped dependency is
  // only resolvable from inside `eslint`'s package directory, not from lintrs's
  // host entry (`process.argv[1]`) or the external formatter's own directory.
  const realEslintDir = dirname(
    createRequire(import.meta.url).resolve("eslint/package.json"),
  );
  const localEslintDir = join(f.dir, "node_modules", "eslint");
  mkdirSync(join(localEslintDir, "node_modules", "eslint-internal-fmt-dep"), {
    recursive: true,
  });
  writeFileSync(
    join(localEslintDir, "package.json"),
    readFileSync(join(realEslintDir, "package.json"), "utf8"),
  );
  symlinkSync(join(realEslintDir, "lib"), join(localEslintDir, "lib"), "dir");
  symlinkSync(join(realEslintDir, "conf"), join(localEslintDir, "conf"), "dir");
  for (const dep of [
    "espree",
    "@eslint",
    "@humanwhocodes",
    "ajv",
    "globals",
    "minimatch",
    "ignore",
  ]) {
    const target = join(realEslintDir, "..", dep);
    try {
      symlinkSync(target, join(localEslintDir, "node_modules", dep), "dir");
    } catch {}
  }
  writeFileSync(
    join(
      localEslintDir,
      "node_modules",
      "eslint-internal-fmt-dep",
      "package.json",
    ),
    JSON.stringify({ name: "eslint-internal-fmt-dep", main: "index.js" }),
  );
  writeFileSync(
    join(localEslintDir, "node_modules", "eslint-internal-fmt-dep", "index.js"),
    'module.exports = { tag: "RESOLVED_VIA_ESLINT_ARGV1" };\n',
  );

  const externalFormatter = join(extDir, "bazel.stylish-formatter.js");
  writeFileSync(
    externalFormatter,
    `const fs = require("node:fs");
const { createRequire } = require("node:module");
const eslintEntry = fs.realpathSync(process.argv[1]);
const helper = createRequire(eslintEntry)("eslint-internal-fmt-dep");
module.exports = results => \`\${helper.tag}:\${results[0].errorCount}\`;
`,
  );

  const run = runLintrs(
    ["-c", f.config, "-f", externalFormatter, f.file],
    f.dir,
  );
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, "RESOLVED_VIA_ESLINT_ARGV1:1\n");
});
