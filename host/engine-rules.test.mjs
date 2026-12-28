import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  fixture,
  run,
  oracle,
  comparable,
  binary,
} from "./test-support/fixture.mjs";

test("inline globals preserve declarations, writability and disabled names", async t => {
  for (const [source, count] of [
    [
      "/* global allowed, writable: true, disabled: off -- explanation */\nallowed = 1; writable = 1; disabled;\n",
      2,
    ],
    [
      "/* globals hidden: off */\nconst text = '/* global phantom */'; phantom; hidden;\n",
      2,
    ],
    [
      "/* global repeated: writable */\n/* global repeated: readonly */\nrepeated = 1;\n",
      1,
    ],
  ]) {
    await t.test(source.split("\n")[0], async t => {
      const f = fixture(t, {
        rules: { "no-undef": "error", "no-global-assign": "error" },
        source,
        extraConfig: "{ languageOptions: { globals: { hidden: 'readonly' } } }",
      });
      const expected = await oracle(f);
      assert.equal(expected.messages.length, count);
      const actual = run(f);
      assert.equal(actual.status, 1, actual.stderr);
      assert.deepEqual(
        JSON.parse(actual.stdout)[0].messages.map(comparable),
        expected.messages.map(comparable),
      );
    });
  }
});

test("inline globals retain explicit declaration comments for unused-variable reports", async t => {
  const f = fixture(t, {
    rules: { "no-unused-vars": "error", "no-undef": "error" },
    source: "/* global used, unused */\nused;\n",
  });
  const expected = await oracle(f);
  assert.equal(expected.messages.length, 1);
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  assert.deepEqual(
    JSON.parse(actual.stdout)[0].messages.map(comparable),
    expected.messages.map(comparable),
  );
});

test("inline globals remain isolated between worker files", async t => {
  const f = fixture(t, {
    rules: { "no-undef": "error" },
    source:
      "/* global __dirname: readonly -- CommonJS test location. */\n__dirname;\n",
  });
  const second = join(f.dir, "second.ts");
  writeFileSync(second, "__dirname;\n");
  const expectedFirst = await oracle(f);
  const expectedSecond = await oracle({ ...f, file: second });
  assert.equal(expectedFirst.messages.length, 0);
  assert.equal(expectedSecond.messages.length, 1);
  const actual = run(f, [second, "--concurrency", "2"]);
  assert.equal(actual.status, 1, actual.stderr);
  const results = JSON.parse(actual.stdout);
  for (const expected of [expectedFirst, expectedSecond]) {
    const result = results.find(
      result => result.filePath === expected.filePath,
    );
    assert.ok(result);
    assert.deepEqual(
      result.messages.map(comparable),
      expected.messages.map(comparable),
    );
  }
});

test("configured globals preserve writability and disabled names", async t => {
  const f = fixture(t, {
    rules: { "no-undef": "error", "no-global-assign": "error" },
    source:
      "configuredReadOnly = 1; configuredWritable = 1; configuredLegacy = 1; disabled = 1; globalThis; Promise; console; window;\n",
    extraConfig: `{
      languageOptions: {globals: {
        configuredReadOnly: 'readonly',
        configuredWritable: true,
        configuredLegacy: 'writeable',
        disabled: 'off',
      }},
    }`,
  });
  const expected = await oracle(f);
  assert.equal(expected.messages.length, 4);
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  assert.deepEqual(
    JSON.parse(actual.stdout)[0].messages.map(comparable),
    expected.messages.map(comparable),
  );
});

test("configured globals remain isolated between files", async t => {
  const f = fixture(t, {
    rules: { "no-undef": "error" },
    source: "firstOnly; secondOnly;\n",
    extraConfig: `{
      files: ['**/sample.ts'],
      languageOptions: {globals: {firstOnly: false}},
    }, {
      files: ['**/second.ts'],
      languageOptions: {globals: {secondOnly: 'readable'}},
    }`,
  });
  const second = join(f.dir, "second.ts");
  writeFileSync(second, f.source);
  const expectedFirst = await oracle(f);
  const expectedSecond = await oracle({ ...f, file: second });
  assert.equal(expectedFirst.messages.length, 1);
  assert.equal(expectedSecond.messages.length, 1);
  const actual = run(f, [second]);
  assert.equal(actual.status, 1, actual.stderr);
  const results = JSON.parse(actual.stdout);
  for (const expected of [expectedFirst, expectedSecond]) {
    const result = results.find(
      result => result.filePath === expected.filePath,
    );
    assert.ok(result);
    assert.deepEqual(
      result.messages.map(comparable),
      expected.messages.map(comparable),
    );
  }
});

test("JavaScript standard globals follow ECMAScript version and CommonJS source type", async t => {
  for (const [ecmaVersion, sourceType, count] of [
    [5, "script", 5],
    [2015, "module", 4],
    [2024, "module", 3],
    [2024, "commonjs", 1],
  ]) {
    await t.test(`${ecmaVersion} ${sourceType}`, async t => {
      const f = fixture(t, {
        rules: { "no-undef": "error" },
        source: "Promise; globalThis; require; module; window;\n",
      });
      writeFileSync(
        f.config,
        `export default [{files: ['**/*.ts'], languageOptions: {ecmaVersion: ${ecmaVersion}, sourceType: '${sourceType}'}, rules: {'no-undef': 'error'}}];`,
      );
      const expected = await oracle(f);
      assert.equal(expected.messages.length, count);
      const actual = run(f);
      assert.equal(actual.status, 1, actual.stderr);
      assert.deepEqual(
        JSON.parse(actual.stdout)[0].messages.map(comparable),
        expected.messages.map(comparable),
      );
    });
  }
});

test("file reports include clean files hidden by quiet output", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "export const value = 1;\n",
  });
  const report = join(f.dir, "files.json");
  const actual = run(f, ["--quiet", "--files-report", report]);
  assert.equal(actual.status, 0, actual.stderr);
  assert.deepEqual(JSON.parse(actual.stdout), []);
  assert.deepEqual(JSON.parse(readFileSync(report, "utf8")), [f.file]);
});

test("local TypeScript plugins may use syntax that needs transforming", t => {
  // An enum is not erasable: Node runs it only with
  // --experimental-transform-types, which the host keeps for user code.
  const f = fixture(t, {
    rules: {},
    source: "const value = 1;\n",
    extraConfig: `{ plugins: { local: (await import('./plugin.mts')).default },
      rules: { 'local/report': 'error' } }`,
  });
  writeFileSync(
    join(f.dir, "plugin.mts"),
    `enum Message { Found = "found a program" }
export default {
  rules: {
    report: {
      create(context: { report(descriptor: object): void }) {
        return { Program(node: object) { context.report({ node, message: Message.Found }); } };
      },
    },
  },
};
`,
  );
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  assert.deepEqual(
    JSON.parse(actual.stdout)[0].messages.map(message => message.message),
    ["found a program"],
  );
});

test("a rule editing its options in place does not change other files' options", async t => {
  const f = fixture(t, {
    rules: {},
    source: "const first = 1;\n",
    extraConfig: `{plugins: {probe: {rules: {edit: {meta: {schema: false}, create(context) {
      const seen = JSON.stringify(context.options);
      context.options.push('added');
      return {Program(node) { context.report({node, message: seen}); }};
    }}}}}, rules: {'probe/edit': ['warn', 'configured']}}`,
  });
  const second = join(f.dir, "second.ts");
  writeFileSync(second, "const second = 2;\n");
  const expected = [];
  for (const file of [f.file, second].sort())
    expected.push((await oracle({ ...f, file })).messages.map(m => m.message));
  assert.deepEqual(expected, [['["configured"]'], ['["configured"]']]);
  const actual = run(f, [second, "--concurrency", "off"]);
  assert.equal(actual.status, 0, actual.stderr);
  assert.deepEqual(
    JSON.parse(actual.stdout).map(result =>
      result.messages.map(message => message.message),
    ),
    expected,
  );
});

test("enum members and bodiless module declarations have ESLint's shape", async t => {
  // build/lintrs.patch in vendor/oxlint-runtime adds both to the runtime's
  // AST; a rebuilt runtime without the patch fails here.
  const f = fixture(t, {
    rules: {},
    source: 'enum Color { Red, Green }\ndeclare module "virtual";\n',
    extraConfig: `{plugins: {probe: {rules: {shape: {meta: {schema: []}, create(context) {
      return {
        TSEnumDeclaration(node) { context.report({node, message: 'members ' + node.members.map(member => member.id.name).join(',')}); },
        TSModuleDeclaration(node) { context.report({node, message: 'body ' + (node.body ?? 'absent')}); },
      };
    }}}}}, rules: {'probe/shape': 'warn'}}`,
  });
  const expected = await oracle(f);
  assert.deepEqual(
    expected.messages.map(message => message.message),
    ["members Red,Green", "body absent"],
  );
  const actual = run(f);
  assert.equal(actual.status, 0, actual.stderr);
  assert.deepEqual(
    JSON.parse(actual.stdout)[0].messages.map(comparable),
    expected.messages.map(comparable),
  );
});

test("text a plugin prints while linting comes before the report", t => {
  // Large enough that an asynchronous stdout (a pipe on macOS) still holds
  // part of it when linting ends.
  const printed = `${"printed by the plugin ".repeat(200_000)}\n`;
  const f = fixture(t, {
    rules: {},
    source: "const value = 1;\n",
    extraConfig: `{
      plugins: { probe: { rules: { print: { create() {
        return { Program() { process.stdout.write(${JSON.stringify(printed)}); } };
      } } } } },
      rules: { 'probe/print': 'warn' },
    }`,
  });
  const actual = run(f);
  assert.equal(actual.status, 0, actual.stderr);
  assert.ok(actual.stdout.startsWith(printed));
  const results = JSON.parse(actual.stdout.slice(printed.length));
  assert.deepEqual(
    results.map(result => result.filePath),
    [f.file],
  );
});

test("native-only enforcement rejects JS rules, including inline enables and workers", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "off" },
    source: "/* eslint no-debugger: error */\ndebugger;\n",
  });
  const second = join(f.dir, "second.ts");
  writeFileSync(second, "export {};\n");
  for (const args of [[], ["--concurrency", "2", second]]) {
    const result = run(f, ["--require-native", ...args]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(
      result.stderr,
      /--require-native cannot run 1 rule\(s\):\nno-debugger/u,
    );
  }
});

test("native-only enforcement honors quiet warnings and disabled rules", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "warn", "no-unused-vars": "off" },
    source: "debugger;\n",
  });
  const warning = run(f, ["--require-native"]);
  assert.equal(warning.status, 2, warning.stderr);
  const quiet = run(f, ["--require-native", "--quiet"]);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.deepEqual(JSON.parse(quiet.stdout), []);
});

test("unchanged rules preserve diagnostics, fixes, suggestions, selectors, scopes, and code paths", async t => {
  const f = fixture(t, {
    rules: {
      "no-debugger": "error",
      "no-async-promise-executor": "error",
      "no-unsafe-finally": "error",
      "no-unused-vars": ["warn", { args: "none" }],
      "@typescript-eslint/no-explicit-any": ["error", { fixToUnknown: true }],
      "no-restricted-syntax": [
        "error",
        {
          selector: "Identifier[name='selected']",
          message: "Selected identifier",
        },
      ],
    },
    source:
      'const emoji = "😀";\u2028debugger;\nnew Promise(async () => {});\nfunction cleanup() { try { return 1; } finally { return 2; } }\nlet selected: any;\n',
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const result = JSON.parse(actual.stdout)[0];
  const expected = await oracle(f);
  assert.deepEqual(
    result.messages.map(comparable),
    expected.messages.map(comparable),
  );
  assert.equal(result.errorCount, expected.errorCount);
  assert.equal(result.warningCount, expected.warningCount);
  assert.equal(result.fixableErrorCount, expected.fixableErrorCount);
});

test("Rust applies disables using original rule IDs and retains suggestions", async t => {
  const f = fixture(t, {
    rules: {
      "no-debugger": "error",
      "@typescript-eslint/no-explicit-any": "error",
    },
    source:
      "// eslint-disable-next-line no-debugger -- intentional\ndebugger;\n// eslint-disable-next-line @typescript-eslint/no-explicit-any\nlet value: any;\n// eslint-disable-next-line no-debugger\nconst clean = 1;\n",
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const result = JSON.parse(actual.stdout)[0];
  const expected = await oracle(f);
  assert.deepEqual(
    result.messages.map(comparable),
    expected.messages.map(comparable),
  );
  assert.deepEqual(
    result.suppressedMessages.map(comparable),
    expected.suppressedMessages.map(comparable),
  );
});

test("per-file options and severities come from resolved configuration", async t => {
  const f = fixture(t, {
    rules: { "@typescript-eslint/no-explicit-any": "error" },
    source: "let value: any;\n",
    extraConfig: `{ files: ['sample.ts'], rules: { '@typescript-eslint/no-explicit-any': ['warn', {fixToUnknown: true}] } }`,
  });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  const actual = JSON.parse(result.stdout)[0];
  const expected = await oracle(f);
  assert.deepEqual(
    actual.messages.map(comparable),
    expected.messages.map(comparable),
  );
  const quiet = run(f, ["--quiet"]);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.deepEqual(JSON.parse(quiet.stdout), []);
});

test("single-thread runs load a configuration factory once", t => {
  const f = fixture(t, { rules: {}, source: "debugger;\n" });
  writeFileSync(
    f.config,
    `let loads = 0; export default () => {
    if (++loads > 1) throw new Error('Configuration was loaded twice');
    return [{files: ['**/*.ts'], rules: {'no-debugger': 'error'}}];
  };\n`,
  );
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const result = JSON.parse(actual.stdout)[0];
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].ruleId, "no-debugger");
});

test("explicit report locations preserve points, ranges, and file-level line zero", async t => {
  const f = fixture(t, {
    rules: {},
    source: "const value = 1;\n",
    extraConfig: `{plugins: {local: {rules: {locations: {meta: {schema: []}, create(context) {return {Program(node) {
      context.report({loc: {start: {line: 0, column: 0}, end: {line: 0, column: 0}}, message: 'File-level'});
      context.report({node, loc: {line: 1, column: 6}, message: 'Point'});
      context.report({node, loc: {start: {line: 1, column: 6}, end: {line: 1, column: 11}}, message: 'Range'});
    }};}}}}}, rules: {'local/locations': 'error'}}`,
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  assert.deepEqual(JSON.parse(actual.stdout)[0], await oracle(f));
});

test("suggestion data follows retained iterator fixes", async t => {
  const f = fixture(t, {
    rules: {},
    source: "const value = 1;\n",
    extraConfig: `{
      plugins: { local: { rules: { suggestions: {
        meta: { schema: [], hasSuggestions: true, messages: { report: 'Change it', change: 'Change {{value}}' } },
        create(context) { return { 'Literal[value=1]'(node) {
          context.report({ node, messageId: 'report', suggest: [
            { messageId: 'change', data: { value: 'discarded' }, fix() { return null; } },
            { messageId: 'change', data: { value: 'retained' }, *fix(fixer) { yield fixer.replaceText(node, '2'); } }
          ] });
        } }; }
      } } } }, rules: { 'local/suggestions': 'error' }
    }`,
  });
  const result = run(f);
  assert.equal(result.status, 1, result.stderr);
  const expected = await oracle(f);
  assert.deepEqual(
    JSON.parse(result.stdout)[0].messages.map(comparable),
    expected.messages.map(comparable),
  );
});

test("ignored invalid files are removed before the Rust parser runs", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "const clean = 1;\n",
    extraConfig: `{ ignores: ['ignored/**', '*.mjs'] }`,
  });
  mkdirSync(join(f.dir, "ignored"));
  writeFileSync(join(f.dir, "ignored/broken.ts"), "const = ;");
  const result = spawnSync(binary, ["-c", f.config, "-f", "json", f.dir], {
    cwd: f.dir,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).length, 1);
});

test("syntax-only parser services support rules that do not query types", async t => {
  const f = fixture(t, {
    rules: { "@typescript-eslint/consistent-type-imports": "error" },
    source:
      "import { Value } from './dependency';\nexport const item: Value = { value: 'text' };\n",
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  assert.deepEqual(JSON.parse(actual.stdout)[0], await oracle(f));
});

test("inline configuration enables original rules and retains configured options", async t => {
  const f = fixture(t, {
    rules: { "no-unused-vars": ["warn", { varsIgnorePattern: "^ignored" }] },
    source: `/* eslint no-debugger: "error", no-unused-vars: "error" -- inline options */\ndebugger;\nconst ignoredValue = 1;\n`,
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  assert.deepEqual(JSON.parse(actual.stdout)[0], await oracle(f));
});

test("oxlint-disable comments are ignored like ESLint", async t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: `// oxlint-disable-next-line no-debugger\ndebugger;\n`,
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const result = JSON.parse(actual.stdout)[0];
  assert.deepEqual(
    result.messages.map(message => [message.ruleId, message.line]),
    [["no-debugger", 2]],
  );
  assert.equal(result.suppressedMessages.length, 0);
});

test("invalid syntax is the file's fatal parsing error, as in ESLint", t => {
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "const = ;",
  });
  const result = run(f);
  assert.equal(result.status, 1, result.stderr);
  const [file] = JSON.parse(result.stdout);
  assert.equal(file.fatalErrorCount, 1);
  assert.deepEqual(
    file.messages.map(({ ruleId, fatal, line, column }) => ({
      ruleId,
      fatal,
      line,
      column,
    })),
    [{ ruleId: null, fatal: true, line: 1, column: 7 }],
  );
});

test("a run leaves nothing in the temporary directory, whether it succeeds or fails", t => {
  const temporary = mkdtempSync(join(tmpdir(), "lintrs-tmpdir-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const clean = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "const clean = 1;\n",
  });
  const broken = fixture(t, {
    rules: {},
    source: "const broken = 1;\n",
    extraConfig: `{plugins: {broken: {rules: {fail: {meta: {schema: []},
      create() { return {Program() { throw new Error('rule failed'); }}; }}}}},
      rules: {'broken/fail': 'error'}}`,
  });
  const environment = { TMPDIR: temporary, TMP: temporary, TEMP: temporary };
  const passed = run(clean, [], environment);
  assert.equal(passed.status, 0, passed.stderr);
  const failed = run(broken, [], environment);
  assert.equal(failed.status, 2, failed.stderr);
  assert.deepEqual(readdirSync(temporary), []);
});

test("each file gets a new rule context that keeps answering for its own file", async t => {
  // A context kept past its file still reports that file's options and id,
  // and report works when destructured, as in ESLint. (Its sourceCode is
  // the runtime's, which always describes the file being linted, so a context
  // kept past its file does not keep its file's source.)
  const f = fixture(t, {
    rules: {},
    source: "const first = 1;\n",
    extraConfig: `{
      plugins: { probe: { rules: { check: { meta: { schema: [{ type: 'string' }] }, create(context) {
        const seen = (globalThis.__probeContexts ??= []);
        seen.push(context);
        const { report } = context;
        return { Program(node) {
          const previous = seen.at(-2);
          report({ node, message: JSON.stringify({
            files: seen.length,
            sameAsPrevious: previous === context,
            previousOptions: previous?.options,
            id: context.id,
            text: context.getSourceCode().text,
          }) });
        } };
      } } } } },
      rules: { 'probe/check': ['warn', 'first'] },
    }, { files: ['second.ts'], rules: { 'probe/check': ['warn', 'second'] } }`,
  });
  const second = join(f.dir, "second.ts");
  writeFileSync(second, "const second = 2;\n");
  const { ESLint } = await import("eslint");
  const eslint = new ESLint({ cwd: f.dir, overrideConfigFile: f.config });
  // One file at a time, in lintrs's (sorted) order: given several files,
  // ESLint does not promise an order, and the probe counts files.
  const expected = [];
  for (const file of [f.file, second].sort())
    expected.push(
      (await eslint.lintFiles([file]))[0].messages.map(
        message => message.message,
      ),
    );
  delete globalThis.__probeContexts;
  const actual = run(f, [second]);
  assert.equal(actual.status, 0, actual.stderr);
  const results = JSON.parse(actual.stdout).sort((a, b) =>
    a.filePath.localeCompare(b.filePath),
  );
  assert.deepEqual(
    results.map(result => result.messages.map(message => message.message)),
    expected,
  );
});

test("compiled attribute selectors match ESLint across operators and nested paths", async t => {
  const selectors = [
    "FunctionDeclaration[async=true]",
    "FunctionDeclaration[async!=true]",
    "Identifier[name=/^foo/]",
    "Identifier[name!=/^foo/]",
    "Literal[value=type(number)]",
    "Literal[value!=type(string)]",
    "Literal[value=0]",
    "Literal[value>1]",
    "Literal[value>=2]",
    "Literal[value<2]",
    "Literal[value<=1]",
    "CallExpression[callee.name='foo']",
    "CallExpression[callee.object.name='a']",
    "CallExpression[callee.object.object.name='root']",
    "CallExpression[callee.property]",
    "CallExpression[arguments.length=2]",
    "CallExpression[arguments.length>=2]",
    "VariableDeclarator[init]",
  ];
  const f = fixture(t, {
    rules: {},
    source: [
      "async function fooBar(a, b) {",
      "  const x = 0;",
      "  const y = 1;",
      "  const z = 2;",
      "  const s = 'hi';",
      "  let empty;",
      "  foo(x, y);",
      "  a.b(z);",
      "  root.mid.leaf(s, x);",
      "  return empty;",
      "}",
      "function plain() { return fooBar(1, 2); }",
    ].join("\n"),
    extraConfig: `{
      plugins: { sel: { rules: { probe: { meta: { schema: [] }, create(context) {
        const visitors = {};
        for (const selector of ${JSON.stringify(selectors)}) {
          visitors[selector] = node => {
            context.report({ node, message: selector + '@' + node.range.join(':') });
          };
        }
        return visitors;
      } } } } },
      rules: { 'sel/probe': 'warn' },
    }`,
  });
  const { ESLint } = await import("eslint");
  const eslint = new ESLint({ cwd: f.dir, overrideConfigFile: f.config });
  const expected = (await eslint.lintFiles([f.file]))[0].messages
    .map(message => message.message)
    .sort();
  const actual = run(f);
  assert.equal(actual.status, 0, actual.stderr);
  const actualMessages = JSON.parse(actual.stdout)[0]
    .messages.map(message => message.message)
    .sort();
  assert.deepEqual(actualMessages, expected);
});

for (const [mode, typed, environment] of [
  ["typed services", true, {}],
  ["TIMING", false, { TIMING: "1" }],
]) {
  test(`unreachable code-path listeners receive the segment and node (${mode})`, async t => {
    const f = fixture(t, {
      typed,
      rules: {},
      source: "function f() {\n  return 1;\n  f();\n}\nexport { f };\n",
      extraConfig: `{ plugins: { probe: { rules: { unreachable: {
        meta: { schema: [], messages: { found: '{{type}} {{segment}}' } },
        create(context) {
          return {
            onUnreachableCodePathSegmentStart(segment, node) {
              context.report({ node, messageId: 'found',
                data: { type: node.type, segment: typeof segment.id } });
            },
          };
        },
      } } } }, rules: { 'probe/unreachable': 'error' } }`,
    });
    const actual = run(f, [], environment);
    assert.equal(actual.status, 1, actual.stderr);
    const [result] = JSON.parse(actual.stdout);
    assert.deepEqual(result, await oracle(f));
    assert.deepEqual(
      result.messages.map(message => message.message),
      ["ExpressionStatement string"],
    );
  });
}

// ESLint names each replacement in usedDeprecatedRules by the plugin's
// shorthand (lib/shared/naming.js getShorthandName) and the rule's name.
test("usedDeprecatedRules names replacements as ESLint does", async t => {
  const replacement = (plugin, rule) => ({
    ...(plugin === undefined ? {} : { plugin: { name: plugin } }),
    ...(rule === undefined ? {} : { rule: { name: rule } }),
  });
  const deprecated = {
    message: "Use the replacements.",
    replacedBy: [
      replacement("@stylistic/eslint-plugin", "semi"),
      replacement("@scope/eslint-plugin-extra", "a"),
      replacement("eslint-plugin-plain", "b"),
      replacement("eslint-plugin", "c"),
      replacement("unprefixed", "d"),
      replacement("@scope/other", "e"),
      replacement(undefined, "f"),
      replacement("@scope/eslint-plugin"),
    ],
  };
  const rule = meta =>
    `{ meta: ${JSON.stringify({ type: "problem", schema: [], ...meta })}, create: () => ({}) }`;
  const f = fixture(t, {
    rules: { semi: "error", "no-extra-semi": "warn" },
    source: "export const a = 1;\n",
    extraConfig: `{ files: ['**/*.ts'], plugins: { d: { rules: {
  current: ${rule({ deprecated })},
  legacy: ${rule({ deprecated: true, replacedBy: ["d/current"] })},
  bare: ${rule({ deprecated: true })},
  empty: ${rule({ deprecated: {} })},
} } }, rules: { 'd/current': 'error', 'd/legacy': 'error', 'd/bare': 'error', 'd/empty': 'error' } }`,
  });
  const result = run(f);
  assert.equal(result.status, 0, result.stderr);
  const [actual] = JSON.parse(result.stdout);
  const expected = await oracle(f);
  assert.equal(expected.usedDeprecatedRules.length, 6);
  // As ESLint's JSON formatter writes them (without `info: undefined`).
  assert.deepEqual(
    actual.usedDeprecatedRules,
    JSON.parse(JSON.stringify(expected.usedDeprecatedRules)),
  );
});

test("report descriptors with negative start column, omitted end location, or legacy positional loc match ESLint without RangeError", async t => {
  const f = fixture(t, {
    rules: {},
    source: "// eslint-disable no-console\nexport const x = 1;\n",
    extraConfig: `{ files: ['**/*.ts'], plugins: { probe: { rules: { edgeLocs: {
      meta: { type: 'problem', schema: [] },
      create(context) {
        return {
          Program(node) {
            context.report({
              loc: { start: { line: 1, column: -1 }, end: { line: 1, column: 10 } },
              message: 'negative-start-col',
            });
            context.report({
              loc: { start: { line: 2, column: 0 }, end: null },
              message: 'null-end-loc',
            });
            context.report(node, { line: 1, column: -1 }, 'legacy-positional-loc');
          },
        };
      },
    } } } }, rules: { 'probe/edgeLocs': 'error' } }`,
  });
  const actual = run(f);
  assert.equal(actual.status, 1, actual.stderr);
  const [result] = JSON.parse(actual.stdout);
  assert.deepEqual(result, await oracle(f));
});
