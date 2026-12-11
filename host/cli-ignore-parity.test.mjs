// File selection end to end, against ESLint's CLI on the same fixtures:
// explicit files that are not linted (ignore results), unmatched patterns
// (NoFilesFoundError, AllFilesIgnoredError), --no-warn-ignored and
// --no-error-on-unmatched-pattern. Results compare as JSON, errors by the
// message ESLint prints, and both by exit code.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";

import { binary, root } from "./test-support/fixture.mjs";

const eslint = join(root, "node_modules/eslint/bin/eslint.js");

async function run(command, args, cwd) {
  try {
    const { stdout, stderr } = await promisify(execFile)(command, args, {
      cwd,
      env: process.env,
      encoding: "utf8",
    });
    return { status: 0, stdout, stderr };
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    return { status: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

const viaESLint = (cwd, args) =>
  run(process.execPath, [eslint, "-f", "json", ...args], cwd);
const viaLintrs = (cwd, args) => run(binary, ["-f", "json", ...args], cwd);

// The parts of a result ESLint's selection decides.
const compared = results =>
  JSON.parse(results).map(result => ({
    filePath: result.filePath,
    messages: result.messages,
    suppressedMessages: result.suppressedMessages,
    errorCount: result.errorCount,
    warningCount: result.warningCount,
    fatalErrorCount: result.fatalErrorCount,
    fixableErrorCount: result.fixableErrorCount,
    fixableWarningCount: result.fixableWarningCount,
  }));

// ESLint's fatal error report: its version banner, then the message.
function eslintFatalMessage(stderr) {
  const match =
    /^\nOops! Something went wrong! :\(\n\nESLint: [^\n]+\n\n/u.exec(stderr);
  assert.ok(match, stderr);
  return stderr.slice(match[0].length).trimEnd();
}

async function assertParity(cwd, args, lintrsArgs = []) {
  const [expected, actual] = await Promise.all([
    viaESLint(cwd, args),
    viaLintrs(cwd, [...lintrsArgs, ...args]),
  ]);
  assert.equal(
    actual.status,
    expected.status,
    `${args.join(" ")}\nESLint: ${expected.stderr}\nlintrs: ${actual.stderr}`,
  );
  if (expected.status === 2) {
    // lintrs reports a fatal error as `lintrs: Error: <message>`.
    assert.equal(actual.stdout, "");
    assert.ok(
      actual.stderr.startsWith(
        `lintrs: Error: ${eslintFatalMessage(expected.stderr)}\n`,
      ),
      `${args.join(" ")}\nESLint: ${expected.stderr}\nlintrs: ${actual.stderr}`,
    );
    return undefined;
  }
  assert.equal(actual.stderr, expected.stderr, args.join(" "));
  const results = compared(actual.stdout);
  assert.deepEqual(results, compared(expected.stdout), args.join(" "));
  return results;
}

function project() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lintrs-ignore-")));
  const outside = realpathSync(
    mkdtempSync(join(tmpdir(), "lintrs-ignore-outside-")),
  );
  process.on("exit", () => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const files = {
    "package.json": '{"type":"module"}\n',
    "eslint.config.mjs":
      'export default [{ ignores: ["ignored/**", "skip.js"] }, { rules: { "no-debugger": "error", "no-unused-vars": "warn" } }];\n',
    "src/a.js": "debugger;\n",
    "src/b.js": "const unused = 1;\n",
    "skip.js": "debugger;\n",
    "ignored/c.js": "debugger;\n",
    "notes.txt": "notes\n",
    "types.ts": "const typed: number = 1;\n",
    "text/readme.md": "# docs\n",
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  mkdirSync(join(dir, "empty/nested"), { recursive: true });
  // lintrs loads ESLint from the project; no case walks into this.
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(outside, "outside.js"), "debugger;\n");
  return { dir, outside: join(outside, "outside.js") };
}

const { dir, outside } = project();

const CASES = [
  ["an ignored explicit file", ["skip.js"]],
  ["an ignored explicit file with a linted directory", ["skip.js", "src"]],
  ["an ignored explicit file with a linted file", ["src/a.js", "skip.js"]],
  ["an unconfigured explicit file", ["notes.txt"]],
  ["an explicit .ts file with no TypeScript config", ["types.ts", "src/b.js"]],
  ["a file outside the base path", [outside]],
  ["every kind of skipped explicit file", ["types.ts", outside, "skip.js"]],
  ["a missing path", ["missing.js"]],
  ["a missing path with a linted file", ["src/a.js", "missing.js"]],
  ["an empty directory", ["empty"]],
  ["an all-ignored directory", ["ignored"]],
  ["a directory of unconfigured files", ["text"]],
  ["directories failing in order", ["ignored", "empty"]],
  ["a missing path before a failing directory", ["empty", "missing.js"]],
];

describe("file selection matches ESLint's CLI", { concurrency: 4 }, () => {
  for (const [name, args] of CASES)
    for (const flags of [
      [],
      ["--no-warn-ignored"],
      ["--no-error-on-unmatched-pattern"],
    ])
      test(`${name}${flags.length > 0 ? ` (${flags[0]})` : ""}`, () =>
        assertParity(dir, [...flags, ...args]));

  test("ignore results join a multi-threaded run's results in path order", async () => {
    const results = await assertParity(
      dir,
      ["skip.js", "notes.txt", "src", outside],
      ["--concurrency", "2"],
    );
    assert.deepEqual(
      results.map(result => result.filePath),
      [
        outside,
        join(dir, "notes.txt"),
        join(dir, "skip.js"),
        join(dir, "src/a.js"),
        join(dir, "src/b.js"),
      ].sort(),
    );
  });

  test("ignore results count toward --max-warnings", () =>
    assertParity(dir, ["--max-warnings", "0", "skip.js"]));

  test("--quiet drops ignore results", () =>
    assertParity(dir, ["--quiet", "skip.js", "src/a.js"]));

  test("--files-report lists the linted files, not the ignored ones", async t => {
    const report = join(
      realpathSync(mkdtempSync(join(tmpdir(), "lintrs-ignore-report-"))),
      "files.json",
    );
    t.after(() => rmSync(join(report, ".."), { recursive: true, force: true }));
    const result = await viaLintrs(dir, [
      "--files-report",
      report,
      "skip.js",
      "notes.txt",
      "src",
    ]);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(
      compared(result.stdout).map(item => item.filePath),
      ["notes.txt", "skip.js", "src/a.js", "src/b.js"].map(name =>
        join(dir, name),
      ),
    );
    assert.deepEqual(JSON.parse(readFileSync(report, "utf8")), [
      join(dir, "src/a.js"),
      join(dir, "src/b.js"),
    ]);
  });

  test("a symlinked alias of the working directory is outside the base path", async t => {
    const alias = join(tmpdir(), dir.slice(realpathSync(tmpdir()).length));
    if (alias === dir) {
      // No symlinked temporary directory here (macOS has /var -> /private/var).
      const parent = realpathSync(
        mkdtempSync(join(tmpdir(), "lintrs-ignore-alias-")),
      );
      t.after(() => rmSync(parent, { recursive: true, force: true }));
      const link = join(parent, "alias");
      symlinkSync(dir, link, "dir");
      await assertParity(dir, [join(link, "src/a.js")]);
      await assertParity(dir, [join(link, "src")]);
      return;
    }
    await assertParity(dir, [join(alias, "src/a.js")]);
    await assertParity(dir, [join(alias, "src")]);
  });
});
