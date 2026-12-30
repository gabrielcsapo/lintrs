import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { ESLint } from "eslint";
import tseslint from "typescript-eslint";

import { nativePlugin } from "./native/plugin.mjs";
import { withNativeRules } from "./native/replace.mjs";
import { withNativeTypescriptRules } from "./native/typescript.mjs";
import { temporaryDirectory } from "./test-support/temporary.mjs";

const root = resolve(import.meta.dirname, "..");
const layout = join(root, "target/lintrs-native");
const skipNative =
  !existsSync(join(layout, "rules")) && process.env.CI === undefined
    ? "native build missing"
    : false;
const rules = ["await-thenable", "no-unnecessary-condition"];

// lintrs reports these as syntax errors, as TypeScript does, when a JavaScript
// rule makes it build an ESTree: constants without a value.
const rejected = /^\s*const \w+Promise: [^=]*;$/mu;

// typescript-eslint's fixture projects.
const projects = {
  strict: { strict: true },
  // Not upstream's: `strict` is on by default from TypeScript 6.
  unset: {},
  exactOptionalPropertyTypes: {
    strict: true,
    exactOptionalPropertyTypes: true,
  },
  noUncheckedIndexedAccess: {
    strict: true,
    noUncheckedIndexedAccess: true,
  },
  unstrict: { strict: false },
};

function write(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function lint(dir, native) {
  const result = spawnSync(
    join(layout, "bin/lintrs"),
    ["-c", "eslint.config.mjs", "-f", "json", "cases"],
    {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      env: {
        ...process.env,
        LINTRS_TYPED_NATIVE: "1",
        LINTRS_HOST_DIR: import.meta.dirname,
        LINTRS_IN_PROCESS_BINDING: join(layout, "lib/liblintrs.node"),
        NATIVE_RULES: native ? "1" : "",
      },
    },
  );
  assert.equal(result.status, 1, result.stderr);
  return new Map(
    JSON.parse(result.stdout).map(file => [
      file.filePath.slice(file.filePath.lastIndexOf("/cases/") + 1),
      file.messages,
    ]),
  );
}

test(
  "the Rust rules report what typescript-eslint's tests expect and its rules report",
  { skip: skipNative },
  () => {
    const dir = temporaryDirectory("lintrs-typescript-rules-");
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
    const entries = new Map();
    const cases = new Map();
    for (const rule of rules) {
      const upstream = JSON.parse(
        readFileSync(
          join(
            import.meta.dirname,
            `test-support/typescript-eslint/${rule}.json`,
          ),
          "utf8",
        ),
      );
      if (rule === "no-unnecessary-condition")
        upstream.push({
          code: "declare const s: string;\nif (s === null) {}\ns ?? 1;",
          project: "unset",
          errors: [
            { messageId: "noStrictNullCheck", line: 0, column: 1 },
            { messageId: "neverNullish", line: 3, column: 1 },
          ],
        });
      for (const [index, item] of upstream.entries()) {
        const project = `cases/${rule}/${item.project ?? "strict"}`;
        const options = item.options ?? [];
        const key = JSON.stringify([project, options]);
        if (!entries.has(key))
          entries.set(key, {
            files: [`${project}/${entries.size}/*.ts`],
            rules: { [`@typescript-eslint/${rule}`]: ["error", ...options] },
          });
        const file = entries.get(key).files[0].replace("*", index);
        cases.set(file, item);
        // Each case is a module, so that their declarations stay apart.
        write(join(dir, file), `${item.code}\nexport {};\n`);
        write(
          join(dir, project, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: {
              target: "es5",
              module: "commonjs",
              esModuleInterop: true,
              lib: ["es2015", "es2017", "esnext"],
              types: [],
              experimentalDecorators: true,
              ...projects[item.project ?? "strict"],
            },
            include: ["**/*.ts"],
          }),
        );
      }
    }
    const url = path => JSON.stringify(pathToFileURL(path).href);
    write(
      join(dir, "eslint.config.mjs"),
      `import tseslint from ${url(join(root, "node_modules/typescript-eslint/dist/index.js"))};
import { withNativeTypescriptRules } from ${url(join(import.meta.dirname, "native/typescript.mjs"))};
const config = [
  {
    files: ["**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { "@typescript-eslint": tseslint.plugin },
  },
  ...${JSON.stringify([...entries.values()])},
];
export default process.env.NATIVE_RULES ? withNativeTypescriptRules(config) : config;
`,
    );

    const native = lint(dir, true);
    const javascript = lint(dir, false);
    assert.equal(native.size, cases.size);
    for (const [file, { code, errors = [] }] of cases) {
      const messages = native.get(file);
      // Upstream leaves out what it does not check.
      assert.deepEqual(
        messages.map((message, index) =>
          Object.fromEntries(
            ["messageId", "line", "column", "endLine", "endColumn"]
              .filter(key => errors[index]?.[key] !== undefined)
              .map(key => [key, message[key]]),
          ),
        ),
        errors.map(({ messageId, line, column, endLine, endColumn }) =>
          JSON.parse(
            JSON.stringify({ messageId, line, column, endLine, endColumn }),
          ),
        ),
        `${file}\n${code}`,
      );
      if (rejected.test(code)) continue;
      assert.deepEqual(messages, javascript.get(file), `${file}\n${code}`);
    }
  },
);

const plugin = nativePlugin({
  name: "demo-rust",
  rules: ["await-thenable", "not-in-the-plugin"],
  crate: "demo",
});

test("withNativeRules keeps a rule's metadata and implementation", () => {
  const original = tseslint.plugin.rules["await-thenable"];
  const [entry] = withNativeTypescriptRules([
    { plugins: { ts: tseslint.plugin } },
  ]);
  const rule = entry.plugins.ts.rules["await-thenable"];
  assert.equal(rule.create, original.create);
  assert.equal(rule.meta.schema, original.meta.schema);
  assert.equal(rule.meta.docs, original.meta.docs);
  assert.equal(rule.meta.lintrs.native, true);
  assert.equal(original.meta.lintrs, undefined);
  assert.equal(entry.plugins.ts.meta, tseslint.plugin.meta);
  assert.equal(
    entry.plugins.ts.rules["no-shadow"],
    tseslint.plugin.rules["no-shadow"],
  );
});

test("withNativeRules replaces a plugin with one object everywhere", () => {
  const other = { rules: {} };
  const config = [
    { rules: {} },
    { files: ["a.ts"], plugins: { ts: tseslint.plugin, other } },
    [{ plugins: { ts: tseslint.plugin } }],
  ];
  const [plain, first, [second]] = withNativeRules(config, {
    "@typescript-eslint/eslint-plugin": plugin,
  });
  assert.equal(plain, config[0]);
  assert.deepEqual(first.files, ["a.ts"]);
  assert.equal(first.plugins.other, other);
  assert.equal(first.plugins.ts, second.plugins.ts);
  assert.equal(first.plugins.ts.rules["not-in-the-plugin"], undefined);
  assert.equal(config[1].plugins.ts, tseslint.plugin);
});

test("withNativeRules leaves lazy rules unread and names plugins it cannot find", () => {
  const demo = {
    meta: { name: "demo" },
    rules: {
      get lazy() {
        throw new Error("read");
      },
      "await-thenable": { meta: { type: "problem" }, create() {} },
    },
  };
  const [entry] = withNativeRules([{ plugins: { demo } }], { demo: plugin });
  assert.equal(entry.plugins.demo.rules["await-thenable"].meta.type, "problem");
  assert.throws(
    () => withNativeRules([{ plugins: { demo } }], { absent: plugin }),
    /no config entry loads absent/u,
  );
});

test("ESLint runs a config with Rust rules using the original rules", async () => {
  const dir = temporaryDirectory("lintrs-typescript-rules-eslint-");
  write(
    join(dir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true }, include: ["*.ts"] }),
  );
  write(join(dir, "a.ts"), "export const f = async () => await 1;\n");
  const eslint = new ESLint({
    cwd: dir,
    overrideConfigFile: true,
    overrideConfig: withNativeTypescriptRules([
      {
        files: ["*.ts"],
        languageOptions: {
          parser: tseslint.parser,
          parserOptions: { projectService: true, tsconfigRootDir: dir },
        },
        plugins: { "@typescript-eslint": tseslint.plugin },
        rules: { "@typescript-eslint/await-thenable": "error" },
      },
    ]),
  });
  const [{ messages }] = await eslint.lintFiles(["a.ts"]);
  assert.deepEqual(
    messages.map(message => message.messageId),
    ["await"],
  );
});
