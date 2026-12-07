import assert from "node:assert/strict";
import test from "node:test";

import { ESLint } from "eslint";

import { comparable, fixture, oracle, run } from "./test-support/fixture.mjs";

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

// TODO: the JavaScript runtime registers rule slots once, at the start of a
// run, so a rule that only an autofix pass's new inline configuration
// enables does not run in that pass (ESLint runs it). Registering such
// rules then (or linting again with them registered) would fix this.
test(
  "a rule enabled by inline configuration an autofix pass adds runs in the next pass",
  {
    skip: "rule slots are registered once per run (see engine.mjs configForText)",
  },
  async t => {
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
  },
);
