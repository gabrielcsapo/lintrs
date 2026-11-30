import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ESLint } from "eslint";
import { fixture, oracle, run } from "./test-support/fixture.mjs";

const extraConfig = `{
  settings: { lintrs: { quietUnusedDisableDirectives: { curly: false } } }
}`;

async function quietOracle(f) {
  const eslint = new ESLint({
    cwd: f.dir,
    overrideConfigFile: f.config,
    overrideConfig: [{ rules: { curly: "warn" } }],
    ruleFilter: ({ severity }) => severity === 2,
  });
  return (await eslint.lintFiles([f.file]))[0];
}

for (const directive of ["curly", "curly, no-debugger"]) {
  test(`quiet migration retains the existing unused-directive contract for ${directive}`, async t => {
    const f = fixture(t, {
      rules: { curly: "error", "no-debugger": "error" },
      source: `// eslint-disable-next-line ${directive}\nfoo();\n`,
      extraConfig,
    });
    const expected = await quietOracle(f);
    const actual = run(f, ["--quiet"]);
    assert.equal(actual.status, expected.errorCount > 0 ? 1 : 0, actual.stderr);
    assert.deepEqual(
      JSON.parse(actual.stdout),
      expected.errorCount ? [expected] : [],
    );
  });
}

test("an unused-directive exception still enforces and suppresses the migrated rule", async t => {
  const f = fixture(t, {
    rules: { curly: "error" },
    source: "// eslint-disable-next-line curly\nif (a) b();\nif (a) b();\n",
    extraConfig,
  });
  const expected = await oracle(f);
  const actual = run(f, ["--quiet"]);
  assert.equal(actual.status, 1, actual.stderr);
  assert.deepEqual(JSON.parse(actual.stdout)[0], expected);
  assert.equal(expected.messages[0].line, 3);
  assert.equal(expected.suppressedMessages[0].line, 2);
});

test("nonquiet runs retain normal unused-directive reporting", async t => {
  const f = fixture(t, {
    rules: { curly: "error" },
    source: "// eslint-disable-next-line curly\nfoo();\n",
    extraConfig,
  });
  const expected = await oracle(f);
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  assert.deepEqual(JSON.parse(actual.stdout)[0], expected);
});

test("a later file override restores strict quiet unused-directive reporting", async t => {
  const f = fixture(t, {
    rules: { curly: "error" },
    source: "// eslint-disable-next-line curly\nfoo();\n",
    extraConfig: `${extraConfig}, {
      files: ['**/sample.ts'],
      settings: { lintrs: { quietUnusedDisableDirectives: { curly: true } } }
    }`,
  });
  const expected = await oracle(f);
  const actual = run(f, ["--quiet"]);
  assert.equal(actual.status, 1, actual.stderr);
  assert.deepEqual(JSON.parse(actual.stdout)[0], expected);
});

test("parallel workers retain the directive contract", t => {
  const f = fixture(t, {
    rules: { curly: "error" },
    source: "// eslint-disable-next-line curly\nfoo();\n",
    extraConfig,
  });
  const second = join(f.dir, "second.ts");
  writeFileSync(second, f.source);
  const actual = run(f, ["--quiet", "--concurrency", "2", second]);
  assert.equal(actual.status, 0, actual.stderr);
  assert.deepEqual(JSON.parse(actual.stdout), []);
});
