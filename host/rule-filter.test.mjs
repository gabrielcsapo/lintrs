import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixture, run } from "./test-support/fixture.mjs";

function additionalFiles(f) {
  return ["second.ts", "third.ts", "fourth.ts"].map(name => {
    const file = join(f.dir, name);
    writeFileSync(file, f.source);
    return file;
  });
}

for (const absolute of [false, true]) {
  test(`configuration basePath supports ${absolute ? "absolute" : "relative"} project roots`, t => {
    const f = fixture(t, { rules: {}, source: "debugger;\n" });
    const extra = additionalFiles(f);
    mkdirSync(join(f.dir, "tooling"));
    f.config = join(f.dir, "tooling/eslint.config.mjs");
    writeFileSync(
      f.config,
      `export const basePath = ${JSON.stringify(absolute ? f.dir : "..")};
export default [{ ignores: ['fourth.ts'] }, { files: ['*.ts'], rules: { 'no-debugger': 'error' } }];\n`,
    );
    for (const concurrency of ["off", "2", "4"]) {
      const result = run(f, ["--concurrency", concurrency, ...extra]);
      assert.equal(result.status, 1, result.stderr);
      assert.deepEqual(
        JSON.parse(result.stdout).map(({ filePath, messages }) => ({
          filePath,
          rules: messages.map(({ ruleId }) => ruleId),
        })),
        [f.file, ...extra.slice(0, 2)].sort().map(filePath => ({
          filePath,
          rules: ["no-debugger"],
        })),
      );
    }
  });
}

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
