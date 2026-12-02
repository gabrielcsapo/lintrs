import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { fixture, run } from "./test-support/fixture.mjs";

const optIn = `{ settings: { lintrs: { directivePrefixes: ["oxlint"] } } }`;

function lint(t, source, extraConfig = optIn) {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source,
    extraConfig,
  });
  const actual = run(f);
  assert.ok(actual.status === 0 || actual.status === 1, actual.stderr);
  const [result] = JSON.parse(actual.stdout);
  assert.equal(readFileSync(f.file, "utf8"), source);
  if (result.source !== undefined) assert.equal(result.source, source);
  return result;
}

test("Oxlint block and line directives preserve source, Unicode and enable boundaries", t => {
  const result = lint(
    t,
    `const emoji = "😀"; /* oxlint-disable no-debugger -- block exception */
debugger;
/* oxlint-enable no-debugger */
debugger;
// oxlint-disable-next-line no-debugger -- next exception
debugger;
debugger; // oxlint-disable-line no-debugger -- same-line exception
const text = "/* oxlint-disable no-debugger */";
const pattern = /oxlint-disable/;
debugger;
`,
  );
  assert.deepEqual(
    result.messages.map(message => message.line),
    [4, 10],
  );
  assert.deepEqual(
    result.suppressedMessages.map(message => message.line),
    [2, 6, 7],
  );
  assert.deepEqual(
    result.suppressedMessages.map(message => message.suppressions),
    ["block exception", "next exception", "same-line exception"].map(
      justification => [{ kind: "directive", justification }],
    ),
  );
});

test("bare Oxlint block directives suppress all rules until enabled", t => {
  const result = lint(
    t,
    "/* oxlint-disable */\ndebugger;\n/* oxlint-enable */\ndebugger;\n",
  );
  assert.deepEqual(
    result.messages.map(message => message.line),
    [4],
  );
  assert.deepEqual(
    result.suppressedMessages.map(message => message.line),
    [2],
  );
});

for (const order of [
  ["eslint", "oxlint"],
  ["oxlint", "eslint"],
]) {
  test(`paired ${order.join(" and ")} block comments retain ESLint unused checks`, t => {
    const result = lint(
      t,
      `/* ${order[0]}-disable no-debugger */
/* ${order[1]}-disable no-debugger */
debugger;
/* ${order[0]}-enable no-debugger */
/* ${order[1]}-enable no-debugger */
debugger;
`,
    );
    assert.deepEqual(
      result.messages.map(message => [message.ruleId, message.line]),
      [["no-debugger", 6]],
    );
    assert.deepEqual(
      result.suppressedMessages.map(message => message.line),
      [3],
    );
  });
}

test("each directive prefix keeps its own block state", t => {
  const result = lint(
    t,
    `/* oxlint-disable no-debugger */
/* eslint-disable no-debugger */
debugger;
/* eslint-enable no-debugger */
debugger;
/* oxlint-enable no-debugger */
debugger;
`,
  );
  assert.deepEqual(
    result.messages.map(message => message.line),
    [7],
  );
  assert.deepEqual(
    result.suppressedMessages.map(message => message.line),
    [3, 5],
  );
});

test("unknown Oxlint IDs never become disable-all directives or unknown-rule errors", t => {
  const result = lint(
    t,
    `/* oxlint-disable typescript/no-explicit-any */
// oxlint-disable-next-line missing/rule
debugger;
// oxlint-disable-next-line missing/rule, no-debugger
debugger;
debugger;
`,
  );
  assert.deepEqual(
    result.messages.map(message => [message.ruleId, message.line]),
    [
      ["no-debugger", 3],
      ["no-debugger", 6],
    ],
  );
  assert.deepEqual(
    result.suppressedMessages.map(message => message.line),
    [5],
  );
});

test("unused Oxlint comments do not participate in ESLint unused reporting", t => {
  const result = lint(
    t,
    "/* oxlint-enable no-debugger */\n// oxlint-disable-next-line no-debugger\nconst clean = 1;\n",
  );
  assert.deepEqual(result.messages, []);
  assert.deepEqual(result.suppressedMessages, []);
});

test("Oxlint comments cannot hide ESLint unknown-rule or unused-directive errors", t => {
  const result = lint(
    t,
    `/* oxlint-disable */
// eslint-disable-next-line missing/rule
const clean = 1;
// eslint-disable-next-line no-debugger
const alsoClean = 2;
debugger;
`,
  );
  assert.deepEqual(
    result.messages.map(message => message.line),
    [2, 4],
  );
  assert.match(
    result.messages[0].message,
    /Definition for rule 'missing\/rule' was not found/u,
  );
  assert.match(result.messages[1].message, /Unused eslint-disable directive/u);
  assert.deepEqual(
    result.suppressedMessages.map(message => message.line),
    [6],
  );
});

test("Oxlint block toggles in line comments follow ESLint's block-only contract", t => {
  const result = lint(
    t,
    "// oxlint-disable no-debugger\ndebugger;\n// oxlint-enable no-debugger\n",
  );
  assert.deepEqual(
    result.messages.map(message => message.line),
    [2],
  );
  assert.deepEqual(result.suppressedMessages, []);
});

for (const syntax of ["eslint", "oxlint"]) {
  test(`${syntax} directives retain the noInlineConfig fail-closed contract`, t => {
    const f = fixture(t, {
      rules: { "no-debugger": "error" },
      source: `// ${syntax}-disable-next-line no-debugger\ndebugger;\n`,
      extraConfig: `{ linterOptions: { noInlineConfig: true }, settings: { lintrs: { directivePrefixes: ["oxlint"] } } }`,
    });
    const actual = run(f);
    assert.equal(actual.status, 2, actual.stderr);
    assert.match(actual.stderr, /unsupported inline configuration/u);
    assert.equal(actual.stdout, "");
  });
}

test("Oxlint comments are ignored unless settings.lintrs.directivePrefixes opts in", t => {
  const result = lint(
    t,
    "/* oxlint-disable */\n// oxlint-disable-next-line no-debugger\ndebugger;\n",
    "",
  );
  assert.deepEqual(
    result.messages.map(message => [message.ruleId, message.line]),
    [["no-debugger", 3]],
  );
  assert.deepEqual(result.suppressedMessages, []);
});

test("without opting in, noInlineConfig ignores Oxlint comments", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "// oxlint-disable-next-line no-debugger\ndebugger;\n",
    extraConfig: "{ linterOptions: { noInlineConfig: true } }",
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const [result] = JSON.parse(actual.stdout);
  assert.deepEqual(
    result.messages.map(message => [message.ruleId, message.line]),
    [["no-debugger", 2]],
  );
});

test("any configured prefix uses the ESLint directive grammar", t => {
  const result = lint(
    t,
    `// mylint-disable-next-line no-debugger -- why
debugger;
// oxlint-disable-next-line no-debugger
debugger;
/* mylint-disable */
debugger;
/* mylint-enable */
debugger;
`,
    `{ settings: { lintrs: { directivePrefixes: ["mylint"] } } }`,
  );
  assert.deepEqual(
    result.messages.map(message => message.line),
    [4, 8],
  );
  assert.deepEqual(
    result.suppressedMessages.map(message => [
      message.line,
      message.suppressions,
    ]),
    [
      [2, [{ kind: "directive", justification: "why" }]],
      [6, [{ kind: "directive", justification: "" }]],
    ],
  );
});

for (const [value, pattern] of [
  ['"oxlint"', /must be an array of lowercase prefixes/u],
  ['["oxlint-"]', /must be an array of lowercase prefixes/u],
  ['["eslint"]', /must not include "eslint"/u],
]) {
  test(`settings.lintrs.directivePrefixes rejects ${value}`, t => {
    const f = fixture(t, {
      rules: { "no-debugger": "error" },
      source: "debugger;\n",
      extraConfig: `{ settings: { lintrs: { directivePrefixes: ${value} } } }`,
    });
    const actual = run(f);
    assert.equal(actual.status, 2, actual.stderr);
    assert.match(actual.stderr, pattern);
  });
}
