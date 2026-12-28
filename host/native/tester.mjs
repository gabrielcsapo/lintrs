import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { nativeBinding, nativeHome } from "./home.mjs";

function defaultNodeModules(pluginPath) {
  const candidates = [];
  for (const start of [process.cwd(), dirname(pluginPath)]) {
    let cur = resolve(start);
    for (;;) {
      candidates.push(join(cur, "node_modules"));
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  const enclosing = resolve(import.meta.dirname, "../../../..");
  if (basename(enclosing) === "node_modules") candidates.push(enclosing);
  candidates.push(resolve(import.meta.dirname, "../../node_modules"));

  for (const dir of candidates) {
    if (existsSync(join(dir, "typescript", "package.json"))) return dir;
  }
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return resolve(process.cwd(), "node_modules");
}

// Runs native rule cases through the real lintrs pipeline: a temp project with
// a tsconfig and an eslint.config.mjs that imports the plugin module.
export class NativeRuleTester {
  /**
   * @param {object} config
   * @param {string} config.plugin module specifier of a file default-exporting
   *   the nativePlugin() result (absolute path or file: URL)
   * @param {string} [config.binary] lintrs binary; defaults to LINTRS_BINARY
   *   or the discovered native layout's bin/lintrs
   * @param {object} [config.env] extra environment for the lintrs run
   */
  constructor({ plugin, binary, env, nodeModules } = {}) {
    if (plugin === undefined)
      throw new Error("NativeRuleTester needs the plugin module specifier");
    this.plugin = plugin.startsWith("file:")
      ? fileURLToPath(plugin)
      : resolve(plugin);
    this.binary =
      binary ??
      process.env.LINTRS_BINARY ??
      join(nativeHome(), "bin", "lintrs");
    this.env = env ?? {};
    this.nodeModules = nodeModules ?? defaultNodeModules(this.plugin);
  }

  run(ruleId, { valid = [], invalid = [] } = {}) {
    const pluginName = ruleId.split("/")[0];
    let defaultBinding;
    try {
      const candidate = nativeBinding();
      if (existsSync(candidate)) defaultBinding = candidate;
    } catch {}
    const defaultEnv = {
      LINTRS_HOST_DIR: resolve(import.meta.dirname, ".."),
      ...(defaultBinding === undefined
        ? {}
        : { LINTRS_IN_PROCESS_BINDING: defaultBinding }),
      LINTRS_TYPED_NATIVE: "1",
    };
    const run = cases =>
      cases.map((testCase, index) => {
        const normalized =
          typeof testCase === "string" ? { code: testCase } : testCase;
        const dir = mkdtempSync(join(tmpdir(), "lintrs-ruletest-"));
        try {
          if (existsSync(this.nodeModules))
            symlinkSync(this.nodeModules, join(dir, "node_modules"), "dir");
          const file = join(dir, normalized.filename ?? "case.ts");
          writeFileSync(file, normalized.code);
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
          const options = normalized.options ?? [];
          writeFileSync(
            join(dir, "eslint.config.mjs"),
            `import plugin from ${JSON.stringify(this.plugin)};
export default [{ files: ["**/*.ts"], plugins: { ${JSON.stringify(pluginName)}: plugin },
 languageOptions: { parserOptions: { projectService: true } },
 linterOptions: { reportUnusedDisableDirectives: "error" },
 rules: { ${JSON.stringify(ruleId)}: ["error", ${options.map(item => JSON.stringify(item)).join(",")}] } }];\n`,
          );
          const result = spawnSync(
            this.binary,
            ["-f", "json", normalized.filename ?? "case.ts"],
            {
              cwd: dir,
              encoding: "utf8",
              maxBuffer: 16 * 1024 * 1024,
              env: { ...defaultEnv, ...process.env, ...this.env },
            },
          );
          if (result.status === 2)
            throw new Error(`lintrs failed: ${result.stderr}`);
          const parsed = JSON.parse(result.stdout || "[]");
          return { normalized, result: parsed[0] ?? { messages: [] } };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

    for (const { normalized, result } of run(valid)) {
      assert.deepEqual(
        result.messages,
        [],
        `expected no errors, got ${JSON.stringify(result.messages)} for ` +
          JSON.stringify(normalized.code),
      );
    }
    for (const { normalized, result } of run(invalid)) {
      const expected = normalized.errors;
      const messages = result.messages;
      assert.equal(
        messages.length,
        expected.length,
        `expected ${expected.length} error(s), got ` + JSON.stringify(messages),
      );
      for (const [index, want] of expected.entries()) {
        const got = messages[index];
        assert.equal(got.ruleId, ruleId);
        if (want.message !== undefined) assert.equal(got.message, want.message);
        if (want.messageId !== undefined)
          assert.equal(got.messageId, want.messageId);
        if (want.nodeType !== undefined)
          assert.equal(got.nodeType, want.nodeType);
        if (want.line !== undefined) assert.equal(got.line, want.line);
        if (want.column !== undefined) assert.equal(got.column, want.column);
        if (want.endLine !== undefined) assert.equal(got.endLine, want.endLine);
        if (want.endColumn !== undefined)
          assert.equal(got.endColumn, want.endColumn);
        if (want.suggestions !== undefined) {
          assert.deepEqual(
            (got.suggestions ?? []).map(suggestion => suggestion.desc),
            want.suggestions,
          );
        }
      }
      if (normalized.output !== undefined) {
        const text = normalized.code;
        const fixed = messages
          .filter(message => message.fix !== undefined)
          .sort((a, b) => b.fix.range[0] - a.fix.range[0])
          .reduce(
            (acc, message) =>
              acc.slice(0, message.fix.range[0]) +
              message.fix.text +
              acc.slice(message.fix.range[1]),
            text,
          );
        assert.equal(fixed, normalized.output);
      }
    }
  }
}
