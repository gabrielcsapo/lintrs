import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { ESLint } from "eslint";

import {
  MAX_AUTOFIX_PASSES,
  applyFixes,
  createFixPredicate,
  runAutofixLoop,
} from "./fix.mjs";
import {
  binary,
  comparable,
  fixture,
  root,
  run,
} from "./test-support/fixture.mjs";
import { temporaryDirectory } from "./test-support/temporary.mjs";

const hostDir = resolve(import.meta.dirname);
const nativeBin = join(root, "target/lintrs-native/bin/lintrs");
const nativeBinding = join(root, "target/lintrs-native/lib/liblintrs.node");
const fixtureCrate = join(root, "fixtures/native/demo-rules");
const haveNative = existsSync(nativeBin) && existsSync(nativeBinding);
const skipNative =
  !haveNative && process.env.CI === undefined ? "native build missing" : false;

function normalizeLintResult(result) {
  return {
    messages: result.messages.map(comparable),
    suppressedMessages: (result.suppressedMessages ?? []).map(comparable),
    errorCount: result.errorCount,
    fatalErrorCount: result.fatalErrorCount,
    warningCount: result.warningCount,
    fixableErrorCount: result.fixableErrorCount,
    fixableWarningCount: result.fixableWarningCount,
    ...(result.output !== undefined ? { output: result.output } : {}),
    ...(result.source !== undefined ? { source: result.source } : {}),
  };
}

async function eslintParity(f, options = {}) {
  const eslint = new ESLint({
    cwd: f.dir,
    overrideConfigFile: f.config,
    ...options,
  });
  const [result] = await eslint.lintFiles([f.file]);
  return result;
}

test("applyFixes matches ESLint range sorting, overlap skipping, and BOM handling", () => {
  // Overlapping fixes: first applied, second left in remainingMessages.
  const overlap = applyFixes("abcdef", [
    { line: 1, column: 2, fix: { range: [1, 4], text: "X" } },
    { line: 1, column: 3, fix: { range: [2, 5], text: "Y" } },
    { line: 1, column: 6, fix: { range: [5, 6], text: "Z" } },
  ]);
  assert.equal(overlap.fixed, true);
  assert.equal(overlap.output, "aXeZ");
  assert.equal(overlap.messages.length, 1);
  assert.equal(overlap.messages[0].column, 3);

  // Inverted range is rejected.
  const inverted = applyFixes("abc", [
    { line: 1, column: 1, fix: { range: [2, 1], text: "X" } },
  ]);
  assert.equal(inverted.fixed, false);
  assert.equal(inverted.output, "abc");
  assert.equal(inverted.messages.length, 1);

  // Leading BOM is preserved unless explicitly removed.
  const bomPreserved = applyFixes("\uFEFFvar x = 1;", [
    { line: 1, column: 1, fix: { range: [0, 3], text: "const" } },
  ]);
  assert.equal(bomPreserved.fixed, true);
  assert.equal(bomPreserved.output, "\uFEFFconst x = 1;");

  const bomRemoved = applyFixes("\uFEFFvar x = 1;", [
    { line: 1, column: 1, fix: { range: [-1, 0], text: "" } },
  ]);
  assert.equal(bomRemoved.fixed, true);
  assert.equal(bomRemoved.output, "var x = 1;");

  // shouldFix === false returns input untouched.
  const disabled = applyFixes(
    "var x = 1;",
    [{ line: 1, column: 1, fix: { range: [0, 3], text: "const" } }],
    false,
  );
  assert.equal(disabled.fixed, false);
  assert.equal(disabled.output, "var x = 1;");
});

test("createFixPredicate filters by --quiet and --fix-type", () => {
  const metaByRule = new Map([
    ["r-problem", { meta: { type: "problem" } }],
    ["r-suggestion", { meta: { type: "suggestion" } }],
    ["r-layout", { meta: { type: "layout" } }],
    ["r-untyped", { meta: {} }],
  ]);
  const getRule = id => metaByRule.get(id);

  assert.equal(createFixPredicate({ quiet: false, getRule }), true);

  const quietOnly = createFixPredicate({ quiet: true, getRule });
  assert.equal(quietOnly({ ruleId: "r-problem", severity: 2 }), true);
  assert.equal(quietOnly({ ruleId: "r-problem", severity: 1 }), false);
  assert.equal(quietOnly({ ruleId: null, severity: 1 }), false);
  assert.equal(quietOnly({ ruleId: null, severity: 2 }), true);

  const directiveAndLayout = createFixPredicate({
    fixTypes: ["directive", "layout"],
    getRule,
  });
  assert.equal(directiveAndLayout({ ruleId: null, severity: 1 }), true);
  assert.equal(directiveAndLayout({ ruleId: "r-layout", severity: 2 }), true);
  assert.equal(directiveAndLayout({ ruleId: "r-problem", severity: 2 }), false);
  assert.equal(directiveAndLayout({ ruleId: "r-untyped", severity: 2 }), false);
});

test("runAutofixLoop enforces 10-pass cap and stops on circular fixes", () => {
  // 10-pass cap: rule appends "a" on every pass, runs 10 fix passes + 1 final verify pass.
  let passes = 0;
  const capped = runAutofixLoop({
    initialText: "x",
    shouldFix: true,
    keepSource: true,
    lintPass: text => {
      passes++;
      return {
        filePath: "/f.js",
        messages: [
          {
            ruleId: "grow",
            severity: 2,
            line: 1,
            column: 1,
            message: `len=${text.length}`,
            fix: { range: [text.length, text.length], text: "a" },
          },
        ],
        suppressedMessages: [],
        errorCount: 1,
        fatalErrorCount: 0,
        warningCount: 0,
        fixableErrorCount: 1,
        fixableWarningCount: 0,
        usedDeprecatedRules: [],
        source: text,
      };
    },
  });
  assert.equal(passes, MAX_AUTOFIX_PASSES + 1);
  assert.equal(capped.output, `x${"a".repeat(MAX_AUTOFIX_PASSES)}`);
  assert.equal(capped.source, undefined);
  assert.equal(capped.messages[0].message, `len=${1 + MAX_AUTOFIX_PASSES}`);

  // Circular fix: "A" -> "B" -> "A" stops on pass 2 and runs 1 final verify pass.
  let circularPasses = 0;
  const circular = runAutofixLoop({
    initialText: "A",
    shouldFix: true,
    keepSource: true,
    lintPass: text => {
      circularPasses++;
      const next = text === "A" ? "B" : "A";
      return {
        filePath: "/f.js",
        messages: [
          {
            ruleId: "flip",
            severity: 2,
            line: 1,
            column: 1,
            message: `is ${text}`,
            fix: { range: [0, 1], text: next },
          },
        ],
        suppressedMessages: [],
        errorCount: 1,
        fatalErrorCount: 0,
        warningCount: 0,
        fixableErrorCount: 1,
        fixableWarningCount: 0,
        usedDeprecatedRules: [],
        source: text,
      };
    },
  });
  assert.equal(circularPasses, 3);
  assert.equal(circular.output, "A");
  assert.equal(circular.messages[0].message, "is A");
});

test("CLI rejects invalid --fix / --fix-dry-run / --fix-type combinations with exit 2", t => {
  const f = fixture(t, {
    rules: { "no-var": "error" },
    source: "export var x = 1;\n",
  });
  for (const args of [
    ["--fix", "--fix-dry-run"],
    ["--fix-type", "problem"],
    ["--fix", "--fix-type", "invalid"],
    ["--fix", "--fix-type", "problem,bogus"],
    ["--fix", "--fix-type", ""],
    ["--fix", "--warm-cache"],
  ]) {
    const res = spawnSync(binary, ["-c", f.config, ...args, f.file], {
      cwd: f.dir,
      encoding: "utf8",
    });
    assert.equal(res.status, 2, `${args.join(" ")}: ${res.stdout}`);
    assert.ok(res.stderr.length > 0, `expected stderr for ${args.join(" ")}`);
  }
});

test("--print-config ignores the fix options, as ESLint does", t => {
  const f = fixture(t, {
    rules: { "no-var": "error" },
    source: "export var x = 1;\n",
  });
  for (const args of [
    ["--fix"],
    ["--fix-dry-run", "--fix-type", "layout"],
    ["--fix", "--fix-dry-run"],
    ["--fix-type", "problem"],
  ]) {
    const res = spawnSync(
      binary,
      ["-c", f.config, ...args, "--print-config", f.file],
      { cwd: f.dir, encoding: "utf8" },
    );
    assert.equal(res.status, 0, `${args.join(" ")}: ${res.stderr}`);
    assert.deepEqual(JSON.parse(res.stdout).rules["no-var"], [2]);
  }
  assert.equal(readFileSync(f.file, "utf8"), "export var x = 1;\n");
});

test("GraphQL autofix results list messages in ESLint's order", async t => {
  // Validation rules report a whole document at once, rule by rule, so
  // their messages arrive out of line order.
  const f = fixture(t, {
    graphql: true,
    rules: {
      "@graphql-eslint/naming-convention": [
        "error",
        { types: "PascalCase", FieldDefinition: "camelCase" },
      ],
      "@graphql-eslint/known-type-names": "error",
      "@graphql-eslint/alphabetize": [
        "warn",
        { fields: ["ObjectTypeDefinition"] },
      ],
      "@graphql-eslint/require-description": [
        "warn",
        { types: true, FieldDefinition: true },
      ],
    },
    source: `type bad_name {
  zebra: Missing
  Bad_field: Other
  apple: String
}
`,
  });
  const expected = await eslintParity(f, { fix: true });
  const res = run(f, ["--fix-dry-run"]);
  assert.equal(res.status, 1, res.stderr);
  const [actual] = JSON.parse(res.stdout);
  assert.deepEqual(normalizeLintResult(actual), normalizeLintResult(expected));
  const lines = actual.messages.map(message => [message.line, message.column]);
  assert.deepEqual(
    lines,
    [...lines].sort((a, b) => a[0] - b[0] || a[1] - b[1]),
  );
});

test("fixes --fix-type declines keep ESLint's message order", async t => {
  // yoda reports the comparison before quotes reports its operand, at the
  // same location; ESLint lists declined fixes by their ranges.
  const f = fixture(t, {
    rules: { yoda: "error", quotes: ["error", "double"] },
    source: "declare const a: string;\nexport const b = 'red' === a;\n",
  });
  const expected = await eslintParity(f, { fix: true, fixTypes: ["problem"] });
  const res = run(f, ["--fix-dry-run", "--fix-type", "problem"]);
  assert.equal(res.status, 1, res.stderr);
  const [actual] = JSON.parse(res.stdout);
  assert.deepEqual(normalizeLintResult(actual), normalizeLintResult(expected));
  assert.deepEqual(
    actual.messages.map(message => message.ruleId),
    ["quotes", "yoda"],
  );
});

test("autofix passes read inline configuration again from the fixed text", async t => {
  // local/flip rewrites the config comments; ESLint lints each pass with
  // the inline configuration of that pass's text.
  const f = fixture(t, {
    rules: { "no-undef": "error" },
    source:
      "/* eslint no-debugger: off */\n/* global foo */\ndebugger;\nfoo;\nbar;\n",
    extraConfig: `{
  files: ['**/*.ts'],
  plugins: { local: { rules: { flip: {
    meta: { type: 'problem', fixable: 'code', schema: [] },
    create(context) {
      return { Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const value = comment.value.trim();
          if (value === 'eslint no-debugger: off')
            context.report({ loc: comment.loc, message: 'flip debugger',
              fix: fixer => fixer.replaceText(comment, '/* eslint no-debugger: error */') });
          else if (value === 'global foo')
            context.report({ loc: comment.loc, message: 'flip global',
              fix: fixer => fixer.replaceText(comment, '/* global bar */') });
        }
      } };
    },
  } } } },
  rules: { 'local/flip': 'error' },
}`,
  });
  const expected = await eslintParity(f, { fix: true });
  const res = run(f, ["--fix-dry-run"]);
  assert.equal(res.status, 1, res.stderr);
  const [actual] = JSON.parse(res.stdout);
  assert.deepEqual(normalizeLintResult(actual), normalizeLintResult(expected));
  assert.equal(
    actual.output,
    "/* eslint no-debugger: error */\n/* global bar */\ndebugger;\nfoo;\nbar;\n",
  );
  assert.deepEqual(
    actual.messages.map(message => message.ruleId),
    ["no-debugger", "no-undef"],
  );
  assert.match(actual.messages[1].message, /'foo'/u);
});

test("autofix finalizes in process, never forking the binary mid-lint", t => {
  // Without LINTRS_IN_PROCESS_BINDING the engine still loads the binding to
  // parse; every helper call after that must run through it, since forking
  // once a parser holds raw-transfer buffers fails on Linux (ENOMEM).
  const f = fixture(t, {
    rules: { "no-var": "error", "prefer-const": "error", semi: "error" },
    source:
      "// eslint-disable-next-line no-var\nvar kept = 1\nvar x = 1\nexport { kept, x }\n",
  });
  const log = join(f.dir, "spawns.log");
  const wrapper = join(f.dir, "lintrs-wrapper.sh");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(binary)} "$@"\n`,
    { mode: 0o755 },
  );
  const script = join(f.dir, "fix.mjs");
  writeFileSync(
    script,
    `const { lint } = await import(${JSON.stringify(pathToFileURL(join(hostDir, "parallel.mjs")).href)});
const results = await lint({
  configPath: ${JSON.stringify(f.config)},
  paths: [${JSON.stringify(f.file)}],
  fixDryRun: true,
  concurrency: "off",
  keepSource: false,
});
process.stdout.write(JSON.stringify(results));\n`,
  );
  const env = { ...process.env, LINTRS_BINARY: wrapper };
  delete env.LINTRS_IN_PROCESS_BINDING;
  delete env.LINTRS_TYPED_NATIVE;
  const res = spawnSync(process.execPath, [script], {
    cwd: f.dir,
    encoding: "utf8",
    env,
  });
  assert.equal(res.status, 0, res.stderr);
  const [result] = JSON.parse(res.stdout);
  assert.equal(
    result.output,
    "// eslint-disable-next-line no-var\nvar kept = 1;\nconst x = 1;\nexport { kept, x };\n",
  );
  const spawned = existsSync(log) ? readFileSync(log, "utf8") : "";
  assert.doesNotMatch(spawned, /--finalize-host/u);
});

test("--fix writes fixed files to disk and returns exit 0 when all errors are fixed", async t => {
  const source = "var greeting = 'hello'\nexport { greeting }\n";
  const f = fixture(t, {
    rules: { "no-var": "error", "prefer-const": "error", semi: "error" },
    source,
  });

  // Check ESLint parity before mutating disk.
  const expected = await eslintParity(f, { fix: true });

  const res = run(f, ["--fix"]);
  assert.equal(res.status, 0, res.stderr);
  const [actual] = JSON.parse(res.stdout);
  assert.deepEqual(normalizeLintResult(actual), normalizeLintResult(expected));
  assert.equal(
    actual.output,
    "const greeting = 'hello';\nexport { greeting };\n",
  );
  assert.equal(actual.source, undefined);
  assert.equal(actual.errorCount, 0);
  assert.equal(
    readFileSync(f.file, "utf8"),
    "const greeting = 'hello';\nexport { greeting };\n",
  );
});

test("--fix returns exit 1 when unfixable errors remain and still writes fixable changes", async t => {
  const source = "var x = 1;\ndebugger;\nexport { x };\n";
  const f = fixture(t, {
    rules: {
      "no-var": "error",
      "prefer-const": "error",
      "no-debugger": "error",
    },
    source,
  });
  const expected = await eslintParity(f, { fix: true });

  const res = run(f, ["--fix"]);
  assert.equal(res.status, 1, res.stderr);
  const [actual] = JSON.parse(res.stdout);
  assert.deepEqual(normalizeLintResult(actual), normalizeLintResult(expected));
  assert.equal(actual.output, "const x = 1;\ndebugger;\nexport { x };\n");
  assert.equal(actual.errorCount, 1);
  assert.equal(actual.messages[0].ruleId, "no-debugger");
  assert.equal(
    readFileSync(f.file, "utf8"),
    "const x = 1;\ndebugger;\nexport { x };\n",
  );
});

test("--fix-dry-run leaves disk untouched while reporting output in JSON (ESLint parity)", async t => {
  const source = "var count = 1\nexport { count }\n";
  const f = fixture(t, {
    rules: { "no-var": "error", "prefer-const": "error", semi: "error" },
    source,
  });
  const expected = await eslintParity(f, { fix: true });

  const res = run(f, ["--fix-dry-run"]);
  assert.equal(res.status, 0, res.stderr);
  const [actual] = JSON.parse(res.stdout);
  assert.deepEqual(normalizeLintResult(actual), normalizeLintResult(expected));
  assert.equal(actual.output, "const count = 1;\nexport { count };\n");
  assert.equal(actual.source, undefined);
  assert.equal(readFileSync(f.file, "utf8"), source);
});

test("--fix-type filters problem, suggestion, layout, and directive fixes (ESLint parity)", async t => {
  // - no-extra-boolean-cast: suggestion
  // - semi: layout
  // - no-unsafe-negation (or custom problem rule): problem
  // - unused eslint-disable-next-line: directive
  const source = [
    "// eslint-disable-next-line no-debugger",
    "export const flag = Boolean(!!1)",
    "export const check = !(a in b)",
    "",
  ].join("\n");
  const rules = {
    "no-extra-boolean-cast": "error",
    semi: "error",
    "no-debugger": "error",
    "custom/fix-problem": "error",
  };
  const extraConfig = `{
    files: ['**/*.ts'],
    plugins: {
      custom: {
        rules: {
          'fix-problem': {
            meta: { type: 'problem', fixable: 'code' },
            create(context) {
              return {
                Identifier(node) {
                  if (node.name === 'a') {
                    context.report({
                      node,
                      message: 'rename a to alpha',
                      fix(fixer) { return fixer.replaceText(node, 'alpha'); },
                    });
                  }
                },
              };
            },
          },
        },
      },
    },
  }`;
  const f = fixture(t, { rules, source, extraConfig });

  for (const [label, args, fixTypes] of [
    ["problem only", ["--fix-dry-run", "--fix-type", "problem"], ["problem"]],
    [
      "suggestion only",
      ["--fix-dry-run", "--fix-type", "suggestion"],
      ["suggestion"],
    ],
    ["layout only", ["--fix-dry-run", "--fix-type", "layout"], ["layout"]],
    [
      "directive only",
      ["--fix-dry-run", "--fix-type", "directive"],
      ["directive"],
    ],
    [
      "comma-separated problem,layout",
      ["--fix-dry-run", "--fix-type", "problem,layout"],
      ["problem", "layout"],
    ],
    [
      "repeated suggestion + directive",
      ["--fix-dry-run", "--fix-type", "suggestion", "--fix-type", "directive"],
      ["suggestion", "directive"],
    ],
  ]) {
    const expected = await eslintParity(f, { fix: true, fixTypes });
    const res = run(f, args);
    const [actual] = JSON.parse(res.stdout);
    assert.deepEqual(
      normalizeLintResult(actual),
      normalizeLintResult(expected),
      label,
    );
    assert.equal(readFileSync(f.file, "utf8"), source, `${label} untouched`);
  }
});

test("--fix removes unused disable directives and respects --quiet", async t => {
  const source = [
    "// eslint-disable-next-line no-console",
    "export const ok = 1;",
    "var bad = 2;",
    "export { bad };",
    "",
  ].join("\n");
  // reportUnusedDisableDirectives is 'warn' here so --quiet --fix must NOT fix the directive,
  // while fixing the error-level no-var!
  const f = fixture(t, {
    rules: { "no-var": "error", "prefer-const": "warn" },
    source,
    extraConfig:
      "{ files: ['**/*.ts'], linterOptions: { reportUnusedDisableDirectives: 'warn' } }",
  });

  // Without --quiet: both unused directive (warn) AND no-var + prefer-const get fixed.
  const expectedAll = await eslintParity(f, { fix: true });
  const resAll = run(f, ["--fix-dry-run"]);
  assert.equal(resAll.status, 0, resAll.stderr);
  assert.deepEqual(
    normalizeLintResult(JSON.parse(resAll.stdout)[0]),
    normalizeLintResult(expectedAll),
  );
  assert.equal(
    JSON.parse(resAll.stdout)[0].output,
    " \nexport const ok = 1;\nconst bad = 2;\nexport { bad };\n",
  );

  // With --quiet: only error-level no-var is fixed (warn prefer-const & warn unused directive stay unfixed).
  const resQuiet = run(f, ["--quiet", "--fix-dry-run"]);
  assert.equal(resQuiet.status, 0, resQuiet.stderr);
  // --quiet filters results with errorCount === 0 from stdout, so test actual --fix on disk too!
  const resQuietWrite = run(f, ["--quiet", "--fix"]);
  assert.equal(resQuietWrite.status, 0, resQuietWrite.stderr);
  assert.equal(
    readFileSync(f.file, "utf8"),
    [
      "// eslint-disable-next-line no-console",
      "export const ok = 1;",
      "let bad = 2;",
      "export { bad };",
      "",
    ].join("\n"),
  );
});

test("multi-pass cascading fixes and overlapping fixes converge identically to ESLint", async t => {
  const source = [
    "export const a = 1;",
    "export const b = 2;",
    "export const c = foo_1 + foo_2;",
    "",
  ].join("\n");
  // Rule 1 renames foo_1 -> bar_1, Rule 2 renames bar_1 -> baz_1 (cascade pass 2),
  // Rule 3 emits two overlapping fixes on foo_2 -> resolved across passes.
  const extraConfig = `{
    files: ['**/*.ts'],
    plugins: {
      cascade: {
        rules: {
          'step-one': {
            meta: { type: 'suggestion', fixable: 'code' },
            create(context) {
              return {
                Identifier(node) {
                  if (node.name === 'foo_1') {
                    context.report({
                      node,
                      message: 'step one',
                      fix: fixer => fixer.replaceText(node, 'bar_1'),
                    });
                  }
                },
              };
            },
          },
          'step-two': {
            meta: { type: 'suggestion', fixable: 'code' },
            create(context) {
              return {
                Identifier(node) {
                  if (node.name === 'bar_1') {
                    context.report({
                      node,
                      message: 'step two',
                      fix: fixer => fixer.replaceText(node, 'baz_1'),
                    });
                  }
                },
              };
            },
          },
          'overlap': {
            meta: { type: 'suggestion', fixable: 'code' },
            create(context) {
              return {
                Identifier(node) {
                  if (node.name === 'foo_2') {
                    context.report({
                      node,
                      message: 'replace prefix',
                      fix: fixer => fixer.replaceTextRange([node.range[0], node.range[0] + 3], 'qux'),
                    });
                    context.report({
                      node,
                      message: 'replace middle',
                      fix: fixer => fixer.replaceTextRange([node.range[0] + 1, node.range[1]], 'x_2'),
                    });
                  }
                },
              };
            },
          },
        },
      },
    },
  }`;
  const f = fixture(t, {
    rules: {
      "cascade/step-one": "error",
      "cascade/step-two": "error",
      "cascade/overlap": "error",
    },
    source,
    extraConfig,
  });

  const expected = await eslintParity(f, { fix: true });
  const res = run(f, ["--fix"]);
  assert.equal(res.status, 0, res.stderr);
  const [actual] = JSON.parse(res.stdout);
  assert.deepEqual(normalizeLintResult(actual), normalizeLintResult(expected));
  assert.match(readFileSync(f.file, "utf8"), /baz_1 \+ qux_2/u);
});

test("UTF-8, emoji, CRLF, and BOM files autofix with exact ESLint parity", async t => {
  const source =
    "\uFEFF// 🚀 café naïve\r\nvar emoji = '🎉😀'\r\nvar next = 2\r\nexport { emoji, next }\r\n";
  const f = fixture(t, {
    rules: { "no-var": "error", "prefer-const": "error", semi: "error" },
    source,
  });

  const expected = await eslintParity(f, { fix: true });
  const res = run(f, ["--fix"]);
  assert.equal(res.status, 0, res.stderr);
  const [actual] = JSON.parse(res.stdout);
  assert.deepEqual(normalizeLintResult(actual), normalizeLintResult(expected));
  const expectedText =
    "\uFEFF// 🚀 café naïve\r\nconst emoji = '🎉😀';\r\nconst next = 2;\r\nexport { emoji, next };\r\n";
  assert.equal(readFileSync(f.file, "utf8"), expectedText);
});

// ESLint's `source` is the file's text as read, BOM included, wherever the
// result comes from: built in the host (no directives), finalized in Rust
// (directives), a parsing error, a file no JavaScript rule runs on, or a
// GraphQL file; and with --fix, when no fix applied.
const BOM_CASES = [
  ["no directives", {}, "debugger;\n"],
  [
    "directives",
    {},
    "// eslint-disable-next-line no-console\nconsole.log(1);\ndebugger;\n",
  ],
  ["a parsing error", {}, "const = ;\n"],
  ["no JavaScript rules", { rules: {} }, "x; // eslint-disable-line\n"],
  ["fixes", { semi: "error" }, "let a = 1\ndebugger;\n"],
  [
    "a GraphQL file",
    {
      graphql: true,
      rules: { "@graphql-eslint/no-anonymous-operations": "error" },
    },
    "# eslint-disable-next-line @graphql-eslint/no-anonymous-operations\n{ greeting }\n{ greeting }\n",
  ],
];

for (const [name, options, text] of BOM_CASES) {
  for (const extra of [[], ["--fix-dry-run"]]) {
    test(`source keeps a BOM, with ${name}${extra.length > 0 ? " and --fix-dry-run" : ""}, as in ESLint`, async t => {
      const { rules, graphql = false, ...more } = options;
      const f = fixture(t, {
        graphql,
        rules: rules ?? {
          "no-debugger": "error",
          "no-console": "error",
          ...more,
        },
        source: `\uFEFF${text}`,
      });
      const expected = await eslintParity(f, { fix: extra.length > 0 });
      const res = run(f, extra);
      assert.notEqual(res.status, 2, res.stderr);
      const [actual] = JSON.parse(res.stdout);
      // typescript-eslint words its parsing errors as TypeScript does.
      const compared = result =>
        name === "a parsing error"
          ? { source: result.source, fatalErrorCount: result.fatalErrorCount }
          : normalizeLintResult(result);
      assert.deepEqual(compared(actual), compared(expected));
      assert.ok((expected.source ?? expected.output).startsWith("\uFEFF"));
    });
  }
}

test("type-aware JS rules autofix across multiple passes with ESLint parity", async t => {
  const source = [
    "var x: number = 1 as number",
    "export const y = x + 1",
    "",
  ].join("\n");
  const f = fixture(t, {
    typed: true,
    rules: {
      "no-var": "error",
      "prefer-const": "error",
      semi: "error",
      "@typescript-eslint/no-unnecessary-type-assertion": "error",
    },
    source,
  });

  const expected = await eslintParity(f, { fix: true });
  const res = run(f, ["--fix"]);
  assert.equal(res.status, 0, res.stderr);
  const [actual] = JSON.parse(res.stdout);
  assert.deepEqual(normalizeLintResult(actual), normalizeLintResult(expected));
  assert.equal(
    readFileSync(f.file, "utf8"),
    ["const x: number = 1;", "export const y = x + 1;", ""].join("\n"),
  );
});

test("--fix works identically under --concurrency 2 and --concurrency auto", t => {
  const dir = mkdtempSync(join(hostDir, ".fixture-fix-parallel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "es2022",
        module: "nodenext",
        skipLibCheck: true,
      },
      include: ["*.ts"],
    }),
  );
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import ts from 'typescript-eslint';
export default [{
  files: ['**/*.ts'],
  plugins: { '@typescript-eslint': ts.plugin },
  languageOptions: { parser: ts.parser, ecmaVersion: 2024, parserOptions: { projectService: true } },
  rules: {
    'no-var': 'error',
    'prefer-const': 'error',
    semi: 'error',
    '@typescript-eslint/no-unnecessary-type-assertion': 'error',
  },
}];\n`,
  );
  const names = ["a.ts", "b.ts", "c.ts", "d.ts"];
  for (const name of names) {
    writeFileSync(
      join(dir, name),
      `var v_${name[0]}: string = 'ok' as string\nexport { v_${name[0]} }\n`,
    );
  }

  // First check --fix-dry-run under --concurrency 2 leaves files untouched.
  const dry = spawnSync(
    binary,
    [
      "-c",
      join(dir, "eslint.config.mjs"),
      "-f",
      "json",
      "--concurrency",
      "2",
      "--fix-dry-run",
      ...names,
    ],
    { cwd: dir, encoding: "utf8" },
  );
  assert.equal(dry.status, 0, dry.stderr);
  const dryResults = JSON.parse(dry.stdout);
  assert.equal(dryResults.length, names.length);
  for (let i = 0; i < names.length; i++) {
    assert.equal(
      dryResults[i].output,
      `const v_${names[i][0]}: string = 'ok';\nexport { v_${names[i][0]} };\n`,
    );
    assert.equal(
      readFileSync(join(dir, names[i]), "utf8"),
      `var v_${names[i][0]}: string = 'ok' as string\nexport { v_${names[i][0]} }\n`,
    );
  }

  // Now run --fix under --concurrency 2 and verify all files are updated on disk.
  const fixed = spawnSync(
    binary,
    [
      "-c",
      join(dir, "eslint.config.mjs"),
      "-f",
      "json",
      "--concurrency",
      "2",
      "--fix",
      ...names,
    ],
    { cwd: dir, encoding: "utf8" },
  );
  assert.equal(fixed.status, 0, fixed.stderr);
  for (const name of names) {
    assert.equal(
      readFileSync(join(dir, name), "utf8"),
      `const v_${name[0]}: string = 'ok';\nexport { v_${name[0]} };\n`,
    );
  }
});

test(
  "native Rust rules support --fix, --fix-dry-run, --fix-type via meta, and pass-2 typed re-evaluation",
  { skip: skipNative },
  () => {
    const dir = temporaryDirectory("lintrs-native-fix-");
    const cache = temporaryDirectory("lintrs-native-fix-cache-");
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
    const crateDir = join(dir, "rules");
    cpSync(fixtureCrate, crateDir, { recursive: true });
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "es2022",
          module: "esnext",
        },
        include: ["**/*.ts"],
      }),
    );
    // Pass 1: demo/rename-value renames `oldName` -> `value` (suggestion fix).
    // Pass 2: demo/value-is-string sees the updated virtual overlay snapshot where
    // `value` now has type `string` and reports an unfixable error!
    writeFileSync(
      join(dir, "sample.ts"),
      "export const oldName: string = 'hello';\n",
    );
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      `import { nativePlugin } from ${JSON.stringify(`file://${join(root, "host/native/index.mjs")}`)};
export default [{
  files: ['**/*.ts'],
  plugins: {
    demo: nativePlugin({
      name: 'demo',
      rules: ['rename-value', 'value-is-string'],
      crate: ${JSON.stringify(crateDir)},
      meta: {
        'rename-value': { type: 'suggestion', fixable: 'code' },
        'value-is-string': { type: 'problem' },
      },
    }),
  },
  languageOptions: { parserOptions: { projectService: true } },
  rules: {
    'demo/rename-value': ['error', { match: 'oldName', replacement: 'value' }],
    'demo/value-is-string': 'error',
  },
}];\n`,
    );

    const runNative = args =>
      spawnSync(nativeBin, ["-f", "json", ...args, "sample.ts"], {
        cwd: dir,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          LINTRS_TYPED_NATIVE: "1",
          LINTRS_IN_PROCESS_BINDING: nativeBinding,
          LINTRS_BINARY: nativeBin,
          LINTRS_CACHE_DIR: cache,
        },
      });

    // --fix-type layout does NOT fix suggestion-typed native rule.
    const layoutOnly = runNative(["--fix-dry-run", "--fix-type", "layout"]);
    assert.equal(layoutOnly.status, 1, layoutOnly.stderr);
    const [layoutRes] = JSON.parse(layoutOnly.stdout);
    assert.equal(layoutRes.output, undefined);
    assert.equal(layoutRes.messages.length, 1);
    assert.equal(layoutRes.messages[0].ruleId, "demo/rename-value");

    // --fix-type suggestion DOES fix native rule AND Pass 2 runs demo/value-is-string
    // on the updated tsrs overlay snapshot!
    const suggestionFix = runNative(["--fix", "--fix-type", "suggestion"]);
    assert.equal(suggestionFix.status, 1, suggestionFix.stderr);
    const [fixedRes] = JSON.parse(suggestionFix.stdout);
    assert.equal(fixedRes.filePath, join(realpathSync(dir), "sample.ts"));
    assert.equal(fixedRes.output, "export const value: string = 'hello';\n");
    assert.equal(fixedRes.source, undefined);
    assert.equal(fixedRes.messages.length, 1);
    assert.equal(fixedRes.messages[0].ruleId, "demo/value-is-string");
    assert.equal(
      readFileSync(join(dir, "sample.ts"), "utf8"),
      "export const value: string = 'hello';\n",
    );
  },
);

test(
  "a native rule runs without type checking only when its meta says it reads no types",
  { skip: skipNative },
  () => {
    const dir = temporaryDirectory("lintrs-native-untyped-");
    const cache = temporaryDirectory("lintrs-native-untyped-cache-");
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
    const crateDir = join(dir, "rules");
    cpSync(fixtureCrate, crateDir, { recursive: true });
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({ include: ["**/*.ts"] }),
    );
    writeFileSync(join(dir, "sample.ts"), "export const oldName = 'a';\n");
    const lintWith = meta => {
      writeFileSync(
        join(dir, "eslint.config.mjs"),
        `import { nativePlugin } from ${JSON.stringify(`file://${join(root, "host/native/index.mjs")}`)};
export default [
  {
    files: ['**/*.ts'],
    plugins: {
      demo: nativePlugin({
        name: 'demo',
        rules: ['rename-value'],
        crate: ${JSON.stringify(crateDir)},
        meta: { 'rename-value': ${JSON.stringify(meta)} },
      }),
    },
    languageOptions: { parserOptions: { projectService: true } },
    rules: { 'demo/rename-value': ['error', { match: 'oldName', replacement: 'value' }] },
  },
  {
    files: ['**/*.ts'],
    languageOptions: { parserOptions: { program: null, project: false, projectService: false } },
  },
];\n`,
      );
      return spawnSync(nativeBin, ["-f", "json", "sample.ts"], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          LINTRS_TYPED_NATIVE: "1",
          LINTRS_IN_PROCESS_BINDING: nativeBinding,
          LINTRS_BINARY: nativeBin,
          LINTRS_CACHE_DIR: cache,
        },
      });
    };

    const syntaxOnly = lintWith({
      type: "suggestion",
      fixable: "code",
      docs: { requiresTypeChecking: false },
    });
    assert.equal(syntaxOnly.status, 1, syntaxOnly.stderr);
    assert.equal(JSON.parse(syntaxOnly.stdout)[0].messages.length, 1);

    for (const meta of [{}, { docs: { requiresTypeChecking: true } }]) {
      const typed = lintWith(meta);
      assert.equal(typed.status, 2, typed.stdout);
      assert.match(
        typed.stderr,
        /Native rule demo\/rename-value needs type information, but type checking is turned off for .*sample\.ts/u,
      );
    }
  },
);

// With only native rules configured, no JavaScript rule needs the runtime
// until a native fix adds inline configuration that turns one on; ESLint
// runs it in the next pass.
test(
  "a JavaScript rule a native fix's inline configuration turns on runs in the next pass",
  { skip: skipNative },
  () => {
    const dir = temporaryDirectory("lintrs-native-inline-");
    const cache = temporaryDirectory("lintrs-native-inline-cache-");
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
    const crateDir = join(dir, "rules");
    cpSync(fixtureCrate, crateDir, { recursive: true });
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, target: "es2022", module: "esnext" },
        include: ["**/*.ts"],
      }),
    );
    writeFileSync(
      join(dir, "sample.ts"),
      "export const before = 1;\ndebugger;\n",
    );
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      `import { nativePlugin } from ${JSON.stringify(`file://${join(root, "host/native/index.mjs")}`)};
export default [{
  files: ['**/*.ts'],
  plugins: {
    demo: nativePlugin({
      name: 'demo',
      rules: ['rename-value'],
      crate: ${JSON.stringify(crateDir)},
      meta: { 'rename-value': { type: 'suggestion', fixable: 'code' } },
    }),
  },
  languageOptions: { parserOptions: { projectService: true } },
  rules: {
    'demo/rename-value': ['error', { match: 'before', replacement: 'after /* eslint no-debugger: "error" */' }],
  },
}];\n`,
    );
    const result = spawnSync(
      nativeBin,
      ["-f", "json", "--fix-dry-run", "sample.ts"],
      {
        cwd: dir,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          LINTRS_TYPED_NATIVE: "1",
          LINTRS_IN_PROCESS_BINDING: nativeBinding,
          LINTRS_BINARY: nativeBin,
          LINTRS_CACHE_DIR: cache,
        },
      },
    );
    assert.equal(result.status, 1, result.stderr);
    const [fixed] = JSON.parse(result.stdout);
    assert.equal(
      fixed.output,
      'export const after /* eslint no-debugger: "error" */ = 1;\ndebugger;\n',
    );
    assert.deepEqual(
      fixed.messages.map(({ ruleId, line }) => [ruleId, line]),
      [["no-debugger", 2]],
    );
  },
);
