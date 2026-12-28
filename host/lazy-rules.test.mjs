// Plugin rules resolve lazily, as in ESLint: a plugin whose `rules` is a
// getter loads only when a linted file enables one of its rules or a
// directive names one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { ESLint } from "eslint";

import { binary, root } from "./test-support/fixture.mjs";

function project(t, files, tsxRules = { "p/r": "error" }) {
  const dir = mkdtempSync(join(root, "host", ".fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  writeFileSync(
    join(dir, "heavy.cjs"),
    `require("node:fs").appendFileSync(require("node:path").join(__dirname, "loads.log"), "load\\n");
module.exports = { rules: { r: { meta: { schema: [] }, create(context) {
  return { DebuggerStatement(node) { context.report({ node, message: "p/r saw a debugger" }); } };
} } } };
`,
  );
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import { createRequire } from "node:module";
import ts from "typescript-eslint";
const require = createRequire(import.meta.url);
const p = {
  meta: { name: "p", version: "1.0.0" },
  get rules() { return require("./heavy.cjs").rules; },
};
export default [
  { files: ["**/*.ts", "**/*.tsx"], plugins: { p },
    languageOptions: { parser: ts.parser },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: { "no-debugger": "warn" } },
  { files: ["**/*.tsx"], rules: ${JSON.stringify(tsxRules)} },
];
`,
  );
  for (const [name, source] of Object.entries(files))
    writeFileSync(join(dir, name), source);
  return dir;
}

const loaded = dir => existsSync(join(dir, "loads.log"));

function lintrs(dir, args) {
  const result = spawnSync(
    binary,
    ["-c", "eslint.config.mjs", "-f", "json", ...args],
    { cwd: dir, encoding: "utf8", env: process.env },
  );
  return { ...result, results: result.stdout ? JSON.parse(result.stdout) : [] };
}

async function viaESLint(dir, files) {
  const eslint = new ESLint({
    cwd: dir,
    overrideConfigFile: join(dir, "eslint.config.mjs"),
  });
  const results = await eslint.lintFiles(files.map(file => resolve(dir, file)));
  return results.sort((a, b) => (a.filePath < b.filePath ? -1 : 1));
}

for (const concurrency of ["off", "2"]) {
  test(`a getter-backed plugin no linted file enables never loads (--concurrency ${concurrency})`, async t => {
    const dir = project(t, {
      "a.ts": "debugger;\n",
      "b.ts": "export const b = 1;\n",
    });
    const actual = lintrs(dir, ["--concurrency", concurrency, "a.ts", "b.ts"]);
    assert.equal(actual.status, 0, actual.stderr);
    assert.equal(loaded(dir), false);
    assert.deepEqual(actual.results, await viaESLint(dir, ["a.ts", "b.ts"]));
    assert.equal(loaded(dir), false);
  });

  test(`a getter-backed plugin loads when a linted file enables its rule (--concurrency ${concurrency})`, async t => {
    const dir = project(t, {
      "a.ts": "debugger;\n",
      "c.tsx": "debugger;\n",
    });
    const actual = lintrs(dir, ["--concurrency", concurrency, "a.ts", "c.tsx"]);
    assert.equal(actual.status, 1, actual.stderr);
    assert.equal(loaded(dir), true);
    const expected = await viaESLint(dir, ["a.ts", "c.tsx"]);
    assert.ok(expected[1].messages.some(message => message.ruleId === "p/r"));
    assert.deepEqual(actual.results, expected);
  });

  test(`an enabled rule the plugin does not define fails as in ESLint (--concurrency ${concurrency})`, async t => {
    const dir = project(
      t,
      {
        "a.ts": "export {};\n",
        "b.ts": "export {};\n",
        "c.tsx": "export {};\n",
      },
      { "p/missing": "error" },
    );
    // No linted file enables it, so neither fails.
    const unaffected = lintrs(dir, [
      "--concurrency",
      concurrency,
      "a.ts",
      "b.ts",
    ]);
    assert.equal(unaffected.status, 0, unaffected.stderr);
    assert.deepEqual(
      unaffected.results,
      await viaESLint(dir, ["a.ts", "b.ts"]),
    );
    const { message } = await viaESLint(dir, ["a.ts", "c.tsx"]).then(
      () => assert.fail("ESLint accepted an undefined rule"),
      error => error,
    );
    assert.match(message, /Could not find "missing" in plugin "p"/);
    const actual = lintrs(dir, ["--concurrency", concurrency, "a.ts", "c.tsx"]);
    assert.equal(actual.status, 2, actual.stderr);
    assert.ok(actual.stderr.includes(message), actual.stderr);
  });
}

test("a directive naming a lazily loaded rule resolves it, as ESLint does", async t => {
  const source =
    "// eslint-disable-next-line p/r -- unused here\ndebugger;\n/* eslint-disable-line p/r */\n";
  const dir = project(t, { "a.ts": source });
  const actual = lintrs(dir, ["a.ts"]);
  assert.equal(actual.status, 1, actual.stderr);
  assert.equal(loaded(dir), true);
  const expected = await viaESLint(dir, ["a.ts"]);
  assert.deepEqual(
    expected[0].messages.map(message => message.message),
    [
      "Unused eslint-disable directive (no problems were reported from 'p/r').",
      "Unexpected 'debugger' statement.",
      "Unused eslint-disable directive (no problems were reported from 'p/r').",
    ],
  );
  assert.deepEqual(actual.results, expected);
});

test("directives naming unknown rules report them as ESLint does", async t => {
  const source =
    "// eslint-disable-next-line p/missing, other/rule, 'no-debugger'\ndebugger;\n/* eslint-enable p/nope */\n";
  const dir = project(t, { "a.ts": source });
  const actual = lintrs(dir, ["a.ts"]);
  assert.equal(actual.status, 1, actual.stderr);
  const expected = await viaESLint(dir, ["a.ts"]);
  assert.deepEqual(
    expected[0].messages.map(message => message.message),
    [
      "Definition for rule 'p/missing' was not found.",
      "Definition for rule 'other/rule' was not found.",
      "Definition for rule 'p/nope' was not found.",
    ],
  );
  assert.deepEqual(actual.results, expected);
});

test("--print-config leaves a getter-backed plugin unloaded, as ESLint does", t => {
  const dir = project(t, { "a.ts": "export {};\n" });
  const args = ["-c", "eslint.config.mjs", "--print-config", "a.ts"];
  const eslint = spawnSync(
    process.execPath,
    [join(root, "node_modules/eslint/bin/eslint.js"), ...args],
    { cwd: dir, encoding: "utf8" },
  );
  assert.equal(eslint.status, 0, eslint.stderr);
  assert.equal(loaded(dir), false);
  const actual = spawnSync(binary, args, {
    cwd: dir,
    encoding: "utf8",
    env: process.env,
  });
  assert.equal(actual.status, 0, actual.stderr);
  assert.equal(actual.stdout, eslint.stdout);
  assert.equal(loaded(dir), false);
});

// A project from a config module's source and its files, linted by lintrs
// (serially and in parallel) and by ESLint, whose results must match.
async function matchesESLint(t, config, files, check = () => {}) {
  const dir = mkdtempSync(join(root, "host", ".fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
  writeFileSync(join(dir, "eslint.config.mjs"), config);
  for (const [name, source] of Object.entries(files))
    writeFileSync(join(dir, name), source);
  const names = Object.keys(files);
  const expected = await viaESLint(dir, names);
  check(expected);
  for (const concurrency of ["off", "2"]) {
    const actual = lintrs(dir, ["--concurrency", concurrency, ...names]);
    assert.ok(actual.status < 2, actual.stderr);
    assert.deepEqual(actual.results, expected, concurrency);
  }
}

const reporting = `const rule = message => ({ meta: { schema: [] }, create(context) {
  return { DebuggerStatement(node) { context.report({ node, message }); } };
} });`;

test("rule IDs split into plugin and rule names as ESLint's parseRuleId does", async t => {
  await matchesESLint(
    t,
    `${reporting}
const p = { meta: { name: "p" }, rules: { "a/b": rule("p a/b"), r: rule("p r") } };
const scoped = { meta: { name: "scoped" }, rules: { rule: rule("@scope/plugin rule") } };
const scope = { meta: { name: "scope" }, rules: { rule: rule("@scope rule") } };
export default [{
  files: ["**/*.js"],
  plugins: { p, "@scope/plugin": scoped, "@scope": scope },
  linterOptions: { reportUnusedDisableDirectives: "error" },
  settings: { lintrs: { quietUnusedDisableDirectives: { "p/a/b": true } } },
  rules: { "p/a/b": "error", "@scope/plugin/rule": "error", "@scope/rule": "warn" },
}];
`,
    {
      "a.js": `debugger;
// eslint-disable-next-line p/a/b
debugger;
// eslint-disable-next-line @scope/plugin/rule, @scope/rule, p/r
debugger;
// eslint-disable-next-line p/a/c, @scope/plugin/a/b
foo();
`,
      "b.js": "debugger; // eslint-disable-line p/a/b, @scope/rule\n",
    },
    ([a]) => {
      assert.ok(a.messages.some(message => message.ruleId === "p/a/b"));
      assert.ok(a.suppressedMessages.some(m => m.ruleId === "@scope/rule"));
    },
  );
});

test("a fake directive inside a string never loads a plugin, as in ESLint", async t => {
  await matchesESLint(
    t,
    `const sb = { meta: { name: "sb" }, get rules() { throw new Error("heavy plugin loaded"); } };
export default [
  { files: ["**/*.js"], plugins: { sb }, rules: { "no-debugger": "error" } },
  { files: ["**/*.tsx"], rules: { "sb/x": "error" } },
];
`,
    {
      "a.js": `const code = "// eslint-disable-line sb/x";
// eslint-disable-next-line no-debugger
debugger;
`,
      "b.js": "const other = '/* eslint-disable sb/y */';\ndebugger;\n",
    },
  );
});

test("a directive names only rules of the file's own plugins, as in ESLint", async t => {
  await matchesESLint(
    t,
    `${reporting}
const p = { meta: { name: "p" }, rules: { r: rule("p r") } };
export default [
  { linterOptions: { reportUnusedDisableDirectives: "error" } },
  { files: ["**/*.ts"], plugins: { p }, rules: { "p/r": "error" } },
];
`,
    {
      "a.js": "// eslint-disable-next-line p/r\ndebugger;\n",
      "b.ts": "// eslint-disable-next-line p/r\ndebugger;\n",
    },
    ([a, b]) => {
      assert.deepEqual(
        a.messages.map(message => message.message),
        ["Definition for rule 'p/r' was not found."],
      );
      assert.equal(b.suppressedMessages.length, 1);
    },
  );
});

test("getter-backed disabled rules never load during lint unless re-enabled inline (preserving defaultOptions)", async t => {
  const dir = mkdtempSync(join(root, "host", ".fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `const lazyPlugin = {
  meta: { name: "lazy" },
  rules: {
    get neverLoaded() {
      throw new Error("disabled rule getter should not run");
    },
    get inlineEnabled() {
      return {
        meta: {
          type: "problem",
          defaultOptions: [{ prefix: "DEFAULT" }],
          schema: [{
            type: "object",
            properties: { prefix: { type: "string" }, extra: { type: "string" } },
            required: ["prefix"],
            additionalProperties: false,
          }],
        },
        create(context) {
          const [{ prefix, extra = "" }] = context.options;
          return {
            DebuggerStatement(node) {
              context.report({ node, message: prefix + ":" + extra });
            },
          };
        },
      };
    },
    active: {
      meta: { schema: [] },
      create(context) {
        return {
          EmptyStatement(node) {
            context.report({ node, message: "empty" });
          },
        };
      },
    },
  },
};
export default [{
  files: ["**/*.js"],
  plugins: { lazy: lazyPlugin },
  rules: {
    "lazy/neverLoaded": "off",
    "lazy/inlineEnabled": ["off", { extra: "CFG" }],
    "lazy/active": "error",
  },
}];
`,
  );
  writeFileSync(join(dir, "plain.js"), ";\n");
  writeFileSync(
    join(dir, "inline.js"),
    '/* eslint lazy/inlineEnabled: "error" */\ndebugger;\n',
  );
  for (const concurrency of ["off", "2"]) {
    const actual = lintrs(dir, [
      "--concurrency",
      concurrency,
      "plain.js",
      "inline.js",
    ]);
    assert.equal(actual.status, 1, actual.stderr);
    const byFile = new Map(
      actual.results.map(r => [
        r.filePath.endsWith("plain.js") ? "plain.js" : "inline.js",
        r.messages.map(m => `${m.ruleId}:${m.message}`),
      ]),
    );
    assert.deepEqual(byFile.get("plain.js"), ["lazy/active:empty"]);
    assert.deepEqual(byFile.get("inline.js"), [
      "lazy/inlineEnabled:DEFAULT:CFG",
    ]);
  }
});

test("ruleFilter destructuring and --quiet defer filtered-out rule and plugin getters unless promoted by inline config", t => {
  const dir = mkdtempSync(join(root, "host", ".fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `// Destructures \`{ ruleId, rule }\` without reading properties of \`rule\`.
export const ruleFilter = ({ ruleId, rule }) => {
  void rule;
  return !ruleId.startsWith("drop/");
};
const warnOnlyPlugin = {
  meta: { name: "warnOnly" },
  get rules() {
    throw new Error("warn-only plugin getter should stay deferred under --quiet");
  },
};
const dropPlugin = {
  meta: { name: "drop" },
  rules: {
    get neverLoaded() {
      throw new Error("filtered-out rule getter should stay deferred");
    },
    disabledByDirective: {
      meta: { type: "problem", schema: [] },
      create() {
        throw new Error("filtered-out rule create() should not run");
      },
    },
  },
};
const warnGroupPlugin = {
  meta: { name: "warnGroup" },
  rules: {
    get neverPromoted() {
      throw new Error("unpromoted --quiet warn rule getter should stay deferred");
    },
    get promotedInline() {
      return {
        meta: {
          type: "problem",
          defaultOptions: [{ tag: "DEF" }],
          schema: [{
            type: "object",
            properties: { tag: { type: "string" }, cfg: { type: "string" } },
            required: ["tag"],
            additionalProperties: false,
          }],
        },
        create(context) {
          const [{ tag, cfg = "" }] = context.options;
          return {
            DebuggerStatement(node) {
              context.report({ node, message: tag + ":" + cfg });
            },
          };
        },
      };
    },
  },
};
const keepPlugin = {
  meta: { name: "keep" },
  rules: {
    active: {
      meta: { type: "problem", schema: [] },
      create(context) {
        return {
          EmptyStatement(node) {
            context.report({ node, message: "kept" });
          },
        };
      },
    },
  },
};
export default [{
  files: ["**/*.js"],
  linterOptions: { reportUnusedDisableDirectives: "error" },
  plugins: {
    warnOnly: warnOnlyPlugin,
    drop: dropPlugin,
    warnGroup: warnGroupPlugin,
    keep: keepPlugin,
  },
  rules: {
    "warnOnly/noisy": "warn",
    "drop/neverLoaded": "error",
    "drop/disabledByDirective": "error",
    "warnGroup/neverPromoted": "warn",
    "warnGroup/promotedInline": ["warn", { cfg: "BASE" }],
    "keep/active": "error",
  },
}];
`,
  );
  writeFileSync(
    join(dir, "plain.js"),
    "// eslint-disable-next-line drop/disabledByDirective\n;\n",
  );
  writeFileSync(
    join(dir, "inline.js"),
    '/* eslint warnGroup/promotedInline: "error" */\ndebugger;\n',
  );
  for (const concurrency of ["off", "2"]) {
    const result = spawnSync(
      binary,
      [
        "-c",
        "eslint.config.mjs",
        "-f",
        "json",
        "--quiet",
        "--concurrency",
        concurrency,
        "plain.js",
        "inline.js",
      ],
      { cwd: dir, encoding: "utf8", env: process.env },
    );
    assert.equal(result.status, 1, result.stderr);
    const byFile = new Map(
      JSON.parse(result.stdout).map(r => [
        r.filePath.endsWith("plain.js") ? "plain.js" : "inline.js",
        r.messages.map(m => `${m.ruleId}:${m.message}`),
      ]),
    );
    assert.deepEqual(byFile.get("plain.js"), ["keep/active:kept"]);
    assert.deepEqual(byFile.get("inline.js"), [
      "warnGroup/promotedInline:DEF:BASE",
    ]);
  }
});

test("a ruleFilter may copy a frozen lazily loaded rule, and directives know a Proxy's rules", t => {
  const dir = mkdtempSync(join(root, "host", ".fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `const create = context => ({
  DebuggerStatement(node) { context.report({ node, message: "found" }); },
});
const frozen = Object.freeze({ meta: { type: "problem", schema: [] }, create });
export const ruleFilter = ({ rule }) => ({ ...rule }).meta.type === "problem";
export default [{
  files: ["**/*.js"],
  linterOptions: { reportUnusedDisableDirectives: "off" },
  plugins: {
    lazy: { get rules() { return { frozen }; } },
    proxied: {
      rules: new Proxy({}, { get: (_, id) => id === "known" ? frozen : undefined }),
    },
  },
  rules: { "lazy/frozen": "error" },
}];
`,
  );
  writeFileSync(
    join(dir, "a.js"),
    "// eslint-disable-next-line proxied/known\ndebugger;\n",
  );
  for (const concurrency of ["off", "2"]) {
    const { status, stderr, results } = lintrs(dir, [
      "--concurrency",
      concurrency,
      "a.js",
    ]);
    assert.equal(status, 1, stderr);
    assert.deepEqual(
      results[0].messages.map(m => `${m.ruleId}:${m.message}`),
      ["lazy/frozen:found"],
    );
  }
});
