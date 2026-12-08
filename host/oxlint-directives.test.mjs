import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { comparable, fixture, oracle, run } from "./test-support/fixture.mjs";

const optIn = `{ settings: { lintrs: { directivePrefixes: ["oxlint"] } } }`;

test("Oxlint's eslint/ names match core rules; ESLint directives stay exact", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source:
      "// oxlint-disable-next-line eslint/no-debugger\ndebugger;\ndebugger;\n// eslint-disable-next-line eslint/no-debugger\ndebugger;\n",
    extraConfig: optIn,
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const [result] = JSON.parse(actual.stdout);
  assert.deepEqual(
    result.messages.map(message => [message.ruleId, message.line]),
    [
      ["no-debugger", 3],
      ["eslint/no-debugger", 4],
      ["no-debugger", 5],
    ],
  );
});

for (const [extraConfig, expected] of [
  [optIn, [3]],
  ["", [2, 3]],
  ['{ settings: { lintrs: { directivePrefixes: ["mylint"] } } }', [2, 3]],
]) {
  test(`TypeScript rule aliases require the configured Oxlint prefix: ${extraConfig}`, t => {
    const f = fixture(t, {
      rules: { "@typescript-eslint/no-explicit-any": "error" },
      source:
        "// oxlint-disable-next-line typescript/no-explicit-any\nlet suppressed: any;\nlet reported: any;\n",
      extraConfig,
    });
    const actual = run(f);
    assert.equal(actual.status, 1, actual.stderr);
    const [result] = JSON.parse(actual.stdout);
    assert.deepEqual(
      result.messages.map(message => message.line),
      expected,
    );
  });
}

test("Oxlint TypeScript aliases retain independent block boundaries", t => {
  const f = fixture(t, {
    rules: { "@typescript-eslint/no-explicit-any": "error" },
    source: `/* oxlint-disable typescript/no-explicit-any */
let first: any;
/* eslint-disable @typescript-eslint/no-explicit-any */
let second: any;
/* oxlint-enable typescript/no-explicit-any */
let third: any;
/* eslint-enable @typescript-eslint/no-explicit-any */
let fourth: any;
`,
    extraConfig: optIn,
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const [result] = JSON.parse(actual.stdout);
  assert.deepEqual(
    result.messages.map(message => message.line),
    [8],
  );
  assert.deepEqual(
    result.suppressedMessages.map(message => message.line),
    [2, 4, 6],
  );
});

test("extra-prefix rule IDs match rules of that name in any plugin, as in Oxlint", t => {
  const f = fixture(t, {
    rules: { "@typescript-eslint/no-explicit-any": "error" },
    source:
      "/* oxlint-disable typescript/no-explicit-any */\nlet value: any;\n",
    extraConfig: `{ settings: { lintrs: { directivePrefixes: ["oxlint"] } },
      plugins: { typescript: { rules: { "no-explicit-any": {
        meta: { schema: [] }, create(context) { return { TSAnyKeyword(node) { context.report({node, message: "custom exact rule"}); } }; }
      } } } }, rules: { "typescript/no-explicit-any": "error" } }`,
  });
  const actual = run(f);
  assert.equal(actual.status, 0, actual.stderr);
  const [result] = JSON.parse(actual.stdout);
  assert.deepEqual(result.messages, []);
  assert.deepEqual(
    result.suppressedMessages.map(message => message.ruleId).sort(),
    ["@typescript-eslint/no-explicit-any", "typescript/no-explicit-any"],
  );
});

test("named Oxlint line directives match inside a multi-line report", async t => {
  // Oxlint reports the index signature; typescript-eslint reports the interface.
  const source = `const emoji = "😀";
export interface Suppressed {
  // oxlint-disable-next-line typescript/consistent-indexed-object-style -- preserve schema interface
  [name: string]: string;
}

export interface Reported {
  [name: string]: string;
}

export interface Bare {
  // oxlint-disable-next-line
  [name: string]: string;
}

export interface OtherRule {
  // oxlint-disable-next-line typescript/no-explicit-any
  [name: string]: string;
}

// oxlint-disable-next-line typescript/consistent-indexed-object-style

export interface Outside {
  [name: string]: string;
}

export interface Eslint {
  // eslint-disable-next-line @typescript-eslint/consistent-indexed-object-style
  [name: string]: string;
}
`;
  const f = fixture(t, {
    rules: { "@typescript-eslint/consistent-indexed-object-style": "error" },
    source,
    extraConfig: optIn,
  });
  const expected = await oracle(f);
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const [result] = JSON.parse(actual.stdout);
  assert.equal(readFileSync(f.file, "utf8"), source);
  assert.equal(result.source, source);
  assert.deepEqual(
    result.messages.map(message => [message.ruleId, message.line]),
    [
      ["@typescript-eslint/consistent-indexed-object-style", 7],
      ["@typescript-eslint/consistent-indexed-object-style", 11],
      ["@typescript-eslint/consistent-indexed-object-style", 16],
      ["@typescript-eslint/consistent-indexed-object-style", 23],
      ["@typescript-eslint/consistent-indexed-object-style", 27],
      [null, 28],
    ],
  );
  assert.match(result.messages[5].message, /Unused eslint-disable directive/u);
  assert.equal(result.suppressedMessages.length, 1);
  const [{ suppressions, ...suppressed }] = result.suppressedMessages;
  assert.equal(suppressed.line, 2);
  assert.deepEqual(suppressions, [
    { kind: "directive", justification: "preserve schema interface" },
  ]);
  // Locations, suggestions and UTF-16 fix ranges stay typescript-eslint's.
  const reports = [suppressed, ...result.messages.slice(0, 5)];
  assert.deepEqual(
    reports.map(comparable),
    expected.messages
      .filter(message => message.ruleId !== null)
      .map(comparable),
  );
});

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

test("ESLint directives under noInlineConfig are warnings that apply nothing, as in ESLint", async t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "// eslint-disable-next-line no-debugger\ndebugger;\n",
    extraConfig: `{ linterOptions: { noInlineConfig: true }, settings: { lintrs: { directivePrefixes: ["oxlint"] } } }`,
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const [result] = JSON.parse(actual.stdout);
  assert.deepEqual(result, await oracle(f));
  assert.deepEqual(
    result.messages.map(message => [message.ruleId, message.severity]),
    [
      [null, 1],
      ["no-debugger", 2],
    ],
  );
});

for (const syntax of ["oxlint", "mylint"]) {
  test(`${syntax} directives are ignored when noInlineConfig is enabled`, async t => {
    const f = fixture(t, {
      rules: { "no-debugger": "error" },
      source: `/* ${syntax}-disable no-debugger */
debugger;
/* ${syntax}-enable no-debugger */
// ${syntax}-disable-next-line no-debugger
debugger;
debugger; // ${syntax}-disable-line no-debugger
`,
      extraConfig: `{ linterOptions: { noInlineConfig: true }, settings: { lintrs: { directivePrefixes: ["${syntax}"] } } }`,
    });
    const actual = run(f);
    assert.equal(actual.status, 1, actual.stderr);
    const [result] = JSON.parse(actual.stdout);
    assert.deepEqual(result, await oracle(f));
    assert.deepEqual(
      result.messages.map(message => [message.ruleId, message.line]),
      [
        ["no-debugger", 2],
        ["no-debugger", 5],
        ["no-debugger", 6],
      ],
    );
    assert.deepEqual(result.suppressedMessages, []);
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
  for (const noInlineConfig of [false, true]) {
    test(`settings.lintrs.directivePrefixes rejects ${value} with noInlineConfig=${noInlineConfig}`, t => {
      const f = fixture(t, {
        rules: { "no-debugger": "error" },
        source: "debugger;\n",
        extraConfig: `{ linterOptions: { noInlineConfig: ${noInlineConfig} }, settings: { lintrs: { directivePrefixes: ${value} } } }`,
      });
      const actual = run(f);
      assert.equal(actual.status, 2, actual.stderr);
      assert.match(actual.stderr, pattern);
    });
  }
}
