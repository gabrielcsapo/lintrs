import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { ESLint } from "eslint";

import { fixture, run } from "./test-support/fixture.mjs";

function additionalFiles(f) {
  return ["second.ts", "third.ts", "fourth.ts"].map(name => {
    const file = join(f.dir, name);
    writeFileSync(file, f.source);
    return file;
  });
}

for (const relative of [false, true]) {
  test(`-c resolves patterns from the working directory for ${relative ? "a relative" : "an absolute"} config path outside the project, as ESLint does`, async t => {
    const f = fixture(t, { rules: {}, source: "debugger;\n" });
    const extra = additionalFiles(f);
    mkdirSync(join(f.dir, "tooling"));
    const config = join(f.dir, "tooling/eslint.config.mjs");
    writeFileSync(
      config,
      `export default [{ ignores: ['fourth.ts'] }, { files: ['*.ts'], rules: { 'no-debugger': 'error' } }];\n`,
    );
    f.config = relative ? "tooling/eslint.config.mjs" : config;
    const eslint = new ESLint({ cwd: f.dir, overrideConfigFile: config });
    // fourth.ts, given explicitly but ignored, gets ESLint's ignore result.
    const expected = (await eslint.lintFiles([f.file, ...extra]))
      .map(({ filePath, messages }) => ({
        filePath,
        rules: messages.map(({ ruleId }) => ruleId),
      }))
      .sort((a, b) => a.filePath.localeCompare(b.filePath));
    assert.deepEqual(
      expected.map(({ rules }) => rules),
      [[null], ["no-debugger"], ["no-debugger"], ["no-debugger"]],
    );
    for (const concurrency of ["off", "2", "4"]) {
      const result = run(f, ["--concurrency", concurrency, ...extra]);
      assert.equal(result.status, 1, result.stderr);
      assert.deepEqual(
        JSON.parse(result.stdout).map(({ filePath, messages }) => ({
          filePath,
          rules: messages.map(({ ruleId }) => ruleId),
        })),
        expected,
        `concurrency=${concurrency}`,
      );
    }
  });
}

test("--quiet and ruleFilter combine as ESLint's ruleFilter does", t => {
  const source = [
    "debugger;",
    "if (true) {}",
    "// eslint-disable-next-line no-empty",
    "if (true) {}",
    "",
  ].join("\n");
  const f = fixture(t, {
    rules: {
      "no-debugger": "error",
      "no-empty": "warn",
      "no-constant-condition": "error",
    },
    source,
  });
  writeFileSync(
    f.config,
    `${readFileSync(f.config, "utf8")}
export const ruleFilter = ({ ruleId }) => ruleId !== 'no-constant-condition';\n`,
  );
  const extra = additionalFiles(f);
  for (const concurrency of ["off", "2", "4"]) {
    const result = run(f, ["--quiet", "--concurrency", concurrency, ...extra]);
    assert.equal(result.status, 1, result.stderr);
    const reports = JSON.parse(result.stdout);
    assert.equal(reports.length, 4);
    // --quiet skips the warning rule (and its directive is not unused);
    // ruleFilter skips the error rule it excludes.
    for (const report of reports)
      assert.deepEqual(
        report.messages.map(({ ruleId, line }) => ({ ruleId, line })),
        [{ ruleId: "no-debugger", line: 1 }],
        `concurrency=${concurrency}`,
      );
  }
});

test("ruleFilter applies after inline configuration without losing globals or directive ownership", t => {
  const source = [
    "/* global permitted: readonly */",
    '/* eslint no-debugger: "error" */',
    "debugger;",
    "// eslint-disable-next-line no-debugger",
    "debugger;",
    "if (permitted) {}",
    "// eslint-disable-next-line no-empty",
    "if (permitted) {}",
    "// eslint-disable-next-line no-debugger, no-empty",
    "debugger; if (permitted) {}",
    "// eslint-disable-next-line no-empty",
    "permitted;",
    "",
  ].join("\n");
  const f = fixture(t, {
    rules: {
      "no-debugger": "off",
      "no-empty": "error",
      "no-undef": "error",
    },
    source,
  });
  writeFileSync(
    f.config,
    `${readFileSync(f.config, "utf8")}
export function ruleFilter({ ruleId, severity, rule }) {
  if (severity !== 2 || typeof rule.create !== 'function') throw new Error('Invalid rule metadata');
  return ruleId !== 'no-debugger';
}\n`,
  );
  const extra = additionalFiles(f);
  for (const concurrency of ["off", "2", "4"]) {
    const result = run(f, ["--concurrency", concurrency, ...extra]);
    assert.equal(result.status, 1, result.stderr);
    const reports = JSON.parse(result.stdout);
    assert.equal(reports.length, 4);
    for (const report of reports) {
      assert.deepEqual(
        report.messages.map(({ ruleId, line }) => ({ ruleId, line })),
        [
          { ruleId: "no-empty", line: 6 },
          { ruleId: null, line: 11 },
        ],
        `concurrency=${concurrency}`,
      );
      assert.match(
        report.messages[1].message,
        /Unused eslint-disable directive/u,
      );
    }
  }
});

test("filtered JavaScript rules do not block require-native", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "debugger;\n",
  });
  writeFileSync(
    f.config,
    `${readFileSync(f.config, "utf8")}\nexport const ruleFilter = () => false;\n`,
  );
  const extra = additionalFiles(f);
  for (const concurrency of ["off", "2", "4"]) {
    const result = run(f, [
      "--require-native",
      "--concurrency",
      concurrency,
      ...extra,
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      JSON.parse(result.stdout).map(({ messages }) => messages),
      Array.from({ length: 4 }, () => []),
    );
  }
});

test("filtered native rules do not resolve libraries even when enabled inline", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: '/* eslint "native/skipped": "error" */\ndebugger;\n',
    extraConfig: `{
      plugins: { native: { rules: { skipped: {
        meta: { schema: [], lintrs: {
          native: true, plugin: 'skipped', rule: 'skipped',
          root: import.meta.dirname,
          prebuilt: { 'linux-x64-gnu': 'missing-native-library', 'darwin-arm64': 'missing-native-library' },
        } },
        create() { throw new Error('Filtered rule must not execute'); },
      } } } },
      rules: { 'native/skipped': 'off' },
    }`,
  });
  writeFileSync(
    f.config,
    `${readFileSync(f.config, "utf8")}
export const ruleFilter = ({ rule }) => rule.meta.lintrs?.native !== true;\n`,
  );
  const extra = additionalFiles(f);
  for (const concurrency of ["off", "2", "4"]) {
    const result = run(f, ["--concurrency", concurrency, ...extra]);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(
      JSON.parse(result.stdout).map(({ messages }) =>
        messages.map(({ ruleId }) => ruleId),
      ),
      Array.from({ length: 4 }, () => ["no-debugger"]),
      `concurrency=${concurrency}`,
    );
  }
});

test("parallel runs resolve only native libraries a file runs after its inline settings, as serial runs do", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: '/* eslint "native/unbuilt": "off" */\ndebugger;\n',
    extraConfig: `{
      plugins: { native: { rules: { unbuilt: {
        meta: { schema: [], lintrs: {
          native: true, plugin: 'unbuilt', rule: 'unbuilt',
          root: import.meta.dirname,
          prebuilt: { 'linux-x64-gnu': 'missing-native-library', 'darwin-arm64': 'missing-native-library' },
        } },
        create() { throw new Error('Disabled rule must not execute'); },
      } } } },
      rules: { 'native/unbuilt': 'error' },
    }`,
  });
  const extra = additionalFiles(f);
  for (const concurrency of ["off", "2", "4"]) {
    const result = run(f, ["--concurrency", concurrency, ...extra]);
    assert.equal(
      result.status,
      1,
      `concurrency=${concurrency}: ${result.stderr}`,
    );
    assert.deepEqual(
      JSON.parse(result.stdout).map(({ messages }) =>
        messages.map(({ ruleId }) => ruleId),
      ),
      Array.from({ length: 4 }, () => ["no-debugger"]),
      `concurrency=${concurrency}`,
    );
  }
});

test("--require-native reports every unsupported rule across files at any concurrency", t => {
  const f = fixture(t, {
    rules: {},
    source: "debugger;\n",
    extraConfig: `{ files: ['a/**'], rules: { 'no-debugger': 'error' } },
      { files: ['b/**'], rules: { eqeqeq: 'error' } }`,
  });
  mkdirSync(join(f.dir, "a"));
  mkdirSync(join(f.dir, "b"));
  const files = ["a/one.ts", "a/two.ts", "b/one.ts", "b/two.ts"].map(name => {
    const file = join(f.dir, name);
    writeFileSync(file, "debugger;\n");
    return file;
  });
  for (const concurrency of ["off", "2", "4"]) {
    const result = run(f, [
      "--require-native",
      "--concurrency",
      concurrency,
      ...files,
    ]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(
      result.stderr,
      /--require-native cannot run 2 rule\(s\):\neqeqeq\nno-debugger/u,
      `concurrency=${concurrency}`,
    );
  }
});
