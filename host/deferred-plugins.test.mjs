import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  LAZY_CONFIG,
  LAZY_PLUGIN,
  isLazyConfig,
  isLazyPlugin,
  lazyConfig,
  lazyPlugin,
  loadConfig,
  materializeConfig,
} from "./config.mjs";
import { binary, root } from "./test-support/fixture.mjs";

const deferredUrl = pathToFileURL(join(root, "host/deferred.mjs")).href;

function workspace(t, prefix = "lintrs-deferred-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  return dir;
}

function runCli(dir, args, env = {}) {
  return spawnSync(binary, args, {
    cwd: dir,
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

test("lazyConfig and lazyPlugin validate arguments and support symbol protocol", () => {
  const cfg = lazyConfig({
    name: "demo",
    basePath: "src",
    files: ["**/*.tsx"],
    ignores: ["**/*.stories.tsx"],
    rules: ["demo/rule"],
    load: () => [],
  });
  assert.equal(isLazyConfig(cfg), true);
  assert.equal(cfg[LAZY_CONFIG], true);
  assert.equal(Object.isFrozen(cfg), true);

  // Raw symbol protocol works without calling the helper.
  assert.equal(isLazyConfig({ [LAZY_CONFIG]: true, load: () => [] }), true);
  assert.equal(isLazyConfig({ [LAZY_CONFIG]: true }), false);
  assert.equal(isLazyConfig(null), false);

  const plug = lazyPlugin(() => ({ rules: {} }), { rules: ["a", "b"] });
  assert.equal(isLazyPlugin(plug), true);
  assert.equal(typeof plug[LAZY_PLUGIN], "function");
  assert.equal(Object.isFrozen(plug), true);
  assert.equal(isLazyPlugin({ [LAZY_PLUGIN]: () => ({}) }), true);
  assert.equal(isLazyPlugin({}), false);

  assert.throws(() => lazyConfig(null), /options object/u);
  assert.throws(() => lazyConfig([]), /options object/u);
  assert.throws(() => lazyConfig({}), /load function/u);
  assert.throws(
    () => lazyConfig({ files: ["**/*.ts"], plugins: {}, load: () => [] }),
    /Unknown lazyConfig option "plugins"/u,
  );
  assert.throws(
    () => lazyConfig({ files: "**/*.ts", load: () => [] }),
    /files must be an array/u,
  );
  assert.throws(
    () => lazyConfig({ ignores: "dist/**", load: () => [] }),
    /ignores must be an array/u,
  );
  assert.throws(
    () => lazyConfig({ basePath: 42, load: () => [] }),
    /basePath must be a string/u,
  );
  assert.throws(
    () => lazyConfig({ name: 42, load: () => [] }),
    /name must be a string/u,
  );
  assert.throws(
    () => lazyConfig({ rules: { "a/b": "error" }, load: () => [] }),
    /array of rule ID strings/u,
  );

  assert.throws(() => lazyPlugin("not-a-fn"), /loader function/u);
  assert.throws(
    () => lazyPlugin(() => ({}), null),
    /options must be an object/u,
  );
  assert.throws(
    () => lazyPlugin(() => ({}), { unknown: true }),
    /Unknown lazyPlugin option "unknown"/u,
  );
  assert.throws(
    () => lazyPlugin(() => ({}), { rules: [123] }),
    /array of rule name strings/u,
  );
});

test("package exports expose ./config from workspace, npm/lintrs, and pack-npm", async () => {
  const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(rootPkg.exports["./config"], "./host/deferred.mjs");

  const cliPkg = JSON.parse(
    readFileSync(join(root, "npm/lintrs/package.json"), "utf8"),
  );
  assert.equal(cliPkg.exports["./config"], "./config.mjs");

  const cliConfig = await import(
    pathToFileURL(join(root, "npm/lintrs/config.mjs")).href
  );
  assert.equal(cliConfig.lazyConfig, lazyConfig);
  assert.equal(cliConfig.lazyPlugin, lazyPlugin);
  assert.equal(cliConfig.LAZY_CONFIG, LAZY_CONFIG);
  assert.equal(cliConfig.LAZY_PLUGIN, LAZY_PLUGIN);

  const packScript = readFileSync(join(root, "scripts/pack-npm.mjs"), "utf8");
  assert.match(packScript, /"\.\/config":\s*"\.\/host\/deferred\.mjs"/u);
});

test("unmatched lazyConfig loaders are never called and matched loaders run once in exact order", async t => {
  const dir = workspace(t);
  const configPath = join(dir, "eslint.config.mjs");
  writeFileSync(
    configPath,
    `import { lazyConfig } from ${JSON.stringify(deferredUrl)};
export const calls = { graphql: 0, tsx: 0, empty: 0, cascade: 0 };
export default [
  { files: ["**/*.ts"], rules: { "no-debugger": "error", eqeqeq: "error" } },
  lazyConfig({
    files: ["**/*.graphql"],
    async load() {
      calls.graphql++;
      throw new Error("graphql loader must not run on .ts files");
    },
  }),
  lazyConfig({
    files: ["**/*.tsx"],
    async load() {
      calls.tsx++;
      return [{ rules: { "no-alert": "error" } }];
    },
  }),
  lazyConfig({
    files: [],
    async load() {
      calls.empty++;
      return [{ rules: { "no-eval": "error" } }];
    },
  }),
  lazyConfig({
    files: ["**/*.ts"],
    async load() {
      calls.cascade++;
      return [{ rules: { "no-debugger": "warn", eqeqeq: "off" } }];
    },
  }),
  { files: ["**/*.ts"], rules: { eqeqeq: "warn" } },
];
`,
  );

  const mod = await import(pathToFileURL(configPath).href);
  const deferred = await loadConfig(configPath, undefined, { defer: true });
  assert.equal(deferred.hasDeferred, true);
  assert.deepEqual(mod.calls, { graphql: 0, tsx: 0, empty: 0, cascade: 0 });

  const tsFiles = [join(dir, "src/a.ts"), join(dir, "src/b.ts")];
  const materialized = await materializeConfig(deferred, tsFiles);
  assert.equal(materialized.hasDeferred, false);
  // Only the .ts cascade block ran, and only once across multiple matching files.
  assert.deepEqual(mod.calls, { graphql: 0, tsx: 0, empty: 0, cascade: 1 });

  const tsConfig = materialized.configs.getConfig(tsFiles[0]);
  // Cascade order: error -> lazy warn (wins); eqeqeq: error -> lazy off -> trailing warn (wins).
  assert.equal(tsConfig.rules["no-debugger"][0], 1);
  assert.equal(tsConfig.rules.eqeqeq[0], 1);
  assert.equal(tsConfig.rules["no-alert"], undefined);

  // Materializing with both .ts and .tsx ensures returned entries without `files`
  // stay scoped to lazyConfig.files and never leak onto .ts files.
  const both = await loadConfig(configPath, undefined, {
    files: [join(dir, "src/a.ts"), join(dir, "src/App.tsx")],
  });
  assert.equal(mod.calls.graphql, 0);
  assert.equal(mod.calls.tsx, 1);
  assert.equal(
    both.configs.getConfig(join(dir, "src/App.tsx")).rules["no-alert"][0],
    2,
  );
  assert.equal(
    both.configs.getConfig(join(dir, "src/a.ts")).rules["no-alert"],
    undefined,
  );
});

test("lazyConfig respects global ignores, reinclusions, entry ignores, basePath, universal patterns, omitted files, and nesting", async t => {
  const dir = workspace(t);
  const configPath = join(dir, "eslint.config.mjs");
  writeFileSync(
    configPath,
    `import { lazyConfig } from ${JSON.stringify(deferredUrl)};
export const calls = {
  graphql: 0,
  web: 0,
  unscoped: 0,
  nestedOuter: 0,
  nestedInner: 0,
  funcMatcher: 0,
};
export default [
  { ignores: ["**/dist/**", "**/*.generated.graphql", "**/gen/**", "!**/gen/", "!**/gen/keep.graphql"] },
  lazyConfig({
    files: ["**/*.graphql"],
    ignores: ["**/vendor/**"],
    async load() {
      calls.graphql++;
      return [{ settings: { graphql: true } }];
    },
  }),
  lazyConfig({
    basePath: "apps/web",
    files: ["**"],
    ignores: ["**/*.stories.tsx"],
    async load() {
      calls.web++;
      return [{ files: ["**/*.tsx"], settings: { webTsx: true } }];
    },
  }),
  lazyConfig({
    ignores: ["**/*.skip.ts"],
    async load() {
      calls.unscoped++;
      return [{ files: ["**/*.ts"], settings: { unscoped: true } }];
    },
  }),
  lazyConfig({
    files: [["apps/**", "**/*.ts"]],
    async load() {
      calls.nestedOuter++;
      return lazyConfig({
        files: ["**/*.special.ts"],
        async load() {
          calls.nestedInner++;
          return { settings: { nested: true } };
        },
      });
    },
  }),
  lazyConfig({
    files: [file => file.endsWith("/custom.ts")],
    async load() {
      calls.funcMatcher++;
      return { settings: { fn: true } };
    },
  }),
];
`,
  );

  const mod = await import(pathToFileURL(configPath).href);
  const reset = () => {
    for (const k of Object.keys(mod.calls)) mod.calls[k] = 0;
  };

  // Globally ignored files and files matching unscoped's own ignores must NOT trigger any loaders.
  await loadConfig(configPath, undefined, {
    files: [
      join(dir, "dist/a.graphql"),
      join(dir, "src/schema.generated.graphql"),
      join(dir, "gen/drop.graphql"),
      join(dir, "src/a.skip.ts"),
    ],
  });
  assert.deepEqual(mod.calls, {
    graphql: 0,
    web: 0,
    unscoped: 0,
    nestedOuter: 0,
    nestedInner: 0,
    funcMatcher: 0,
  });

  // Entry-level ignores on graphql and web prevent those loaders from running,
  // while the files-less `unscoped` block still triggers on non-ignored files.
  await loadConfig(configPath, undefined, {
    files: [
      join(dir, "vendor/a.graphql"),
      join(dir, "apps/web/Btn.stories.tsx"),
    ],
  });
  assert.deepEqual(mod.calls, {
    graphql: 0,
    web: 0,
    unscoped: 1,
    nestedOuter: 0,
    nestedInner: 0,
    funcMatcher: 0,
  });

  // Negated global ignore reinclusion triggers graphql loader.
  reset();
  const reincluded = await loadConfig(configPath, undefined, {
    files: [join(dir, "gen/keep.graphql")],
  });
  assert.equal(mod.calls.graphql, 1);
  assert.equal(mod.calls.unscoped, 1);
  assert.equal(
    reincluded.configs.getConfig(join(dir, "gen/keep.graphql")).settings
      .graphql,
    true,
  );

  // Universal `files: ["**"]` with `basePath: "apps/web"` returning `files: ["**/*.tsx"]`
  // scopes precisely to `apps/web/**/*.tsx` without leaking to `apps/web/util.ts` or `apps/api/App.tsx`.
  reset();
  const webLoaded = await loadConfig(configPath, undefined, {
    files: [
      join(dir, "apps/web/App.tsx"),
      join(dir, "apps/web/util.ts"),
      join(dir, "apps/api/App.tsx"),
    ],
  });
  assert.equal(mod.calls.web, 1);
  assert.equal(mod.calls.nestedOuter, 1);
  assert.equal(mod.calls.nestedInner, 0);
  assert.equal(
    webLoaded.configs.getConfig(join(dir, "apps/web/App.tsx")).settings.webTsx,
    true,
  );
  assert.equal(
    webLoaded.configs.getConfig(join(dir, "apps/web/util.ts")).settings.webTsx,
    undefined,
  );
  assert.equal(
    webLoaded.configs.getConfig(join(dir, "apps/api/App.tsx")),
    undefined,
  );

  // Nested lazyConfig + function matcher trigger only when matching files exist.
  reset();
  const nested = await loadConfig(configPath, undefined, {
    files: [join(dir, "apps/web/x.special.ts"), join(dir, "src/custom.ts")],
  });
  assert.equal(mod.calls.nestedOuter, 1);
  assert.equal(mod.calls.nestedInner, 1);
  assert.equal(mod.calls.funcMatcher, 1);
  assert.equal(
    nested.configs.getConfig(join(dir, "apps/web/x.special.ts")).settings
      .nested,
    true,
  );
  assert.equal(
    nested.configs.getConfig(join(dir, "src/custom.ts")).settings.fn,
    true,
  );
});

test("lazyPlugin defers plugin imports, deduplicates shared markers, and unwraps ESM default exports", async t => {
  const dir = workspace(t);
  const esmPluginPath = join(dir, "esm-plugin.mjs");
  const counterPath = join(dir, "plugin-loads.log");
  writeFileSync(
    esmPluginPath,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(counterPath)}, "loaded\\n");
export default {
  meta: { name: "esm-demo", version: "1.0.0" },
  rules: {
    ban: {
      meta: { type: "problem", schema: [] },
      create(context) {
        return {
          Identifier(node) {
            if (node.name === "forbidden")
              context.report({ node, message: "forbidden identifier" });
          },
        };
      },
    },
  },
};
`,
  );

  const configPath = join(dir, "eslint.config.mjs");
  writeFileSync(
    configPath,
    `import { lazyPlugin } from ${JSON.stringify(deferredUrl)};
export const calls = { shared: 0, globalPlug: 0, offPlug: 0 };
const shared = lazyPlugin(async () => {
  calls.shared++;
  return import(${JSON.stringify(pathToFileURL(esmPluginPath).href)});
});
const globalPlug = lazyPlugin(async () => {
  calls.globalPlug++;
  return { rules: { check: { meta: { schema: [] }, create: () => ({}) } } };
}, { rules: ["check"] });
const offPlug = lazyPlugin(async () => {
  calls.offPlug++;
  return { rules: { disabled: { meta: { schema: [] }, create: () => ({}) } } };
});
export default [
  { plugins: { globalPlug, offPlug } },
  { files: ["**/*.ts"], rules: { "no-debugger": "error", "offPlug/disabled": "error" } },
  { files: ["**/*.ts"], rules: { "offPlug/disabled": "off" } },
  { files: ["apps/a/**/*.tsx"], plugins: { esm: shared }, rules: { "esm/ban": "error" } },
  { files: ["apps/b/**/*.tsx"], plugins: { esm: shared }, rules: { "esm/ban": "warn" } },
  { files: ["**/*.special.ts"], rules: { "globalPlug/check": "error" } },
];
`,
  );

  const mod = await import(pathToFileURL(configPath).href);

  // Only a plain .ts file: NONE of the lazy plugins should load, and declared
  // rules metadata for `globalPlug` still populates `knownRules`.
  const tsOnly = await loadConfig(configPath, undefined, {
    files: [join(dir, "src/plain.ts")],
  });
  assert.deepEqual(mod.calls, { shared: 0, globalPlug: 0, offPlug: 0 });
  assert.equal(existsSync(counterPath), false);
  assert.ok(tsOnly.knownRules.includes("globalPlug/check"));
  assert.ok(tsOnly.unloadedInScopeNamespaces?.has("globalPlug"));

  // Matching both apps/a and apps/b loads `shared` ONCE and unwraps ESM default.
  const tsxLoaded = await loadConfig(configPath, undefined, {
    files: [join(dir, "apps/a/A.tsx"), join(dir, "apps/b/B.tsx")],
  });
  assert.equal(mod.calls.shared, 1);
  assert.equal(mod.calls.globalPlug, 0);
  assert.equal(mod.calls.offPlug, 0);
  assert.equal(readFileSync(counterPath, "utf8").trim().split("\n").length, 1);
  assert.ok(tsxLoaded.rules.has("esm/ban"));

  // Direct loadConfig without `files` or `defer` materializes everything eagerly.
  const eagerAll = await loadConfig(configPath);
  assert.equal(mod.calls.shared, 2);
  assert.equal(mod.calls.globalPlug, 1);
  assert.equal(mod.calls.offPlug, 1);
  assert.ok(eagerAll.rules.has("globalPlug/check"));
});

test("inline directives and knownRules with unloaded lazyConfig and lazyPlugin", t => {
  const dir = workspace(t);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "src/app.ts"),
    `/* eslint-disable unknown-lazy/r1 */
/* eslint-disable declared-lazy/r1 */
/* eslint-disable declared-plug/r2 */
export const ok = 1;
`,
  );
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import { lazyConfig, lazyPlugin } from ${JSON.stringify(deferredUrl)};
export default [
  {
    plugins: {
      "declared-plug": lazyPlugin(
        () => { throw new Error("declared-plug must not load"); },
        { rules: ["r2"] },
      ),
    },
  },
  {
    files: ["**/*.ts"],
    linterOptions: { reportUnusedDisableDirectives: "error" },
    settings: {
      lintrs: {
        quietUnusedDisableDirectives: {
          "declared-lazy/r1": false,
          "declared-plug/r2": false,
        },
      },
    },
    rules: { "no-debugger": "error" },
  },
  lazyConfig({
    files: ["**/*.graphql"],
    load() { throw new Error("unknown-lazy must not load"); },
  }),
  lazyConfig({
    files: ["**/*.tsx"],
    rules: ["declared-lazy/r1"],
    load() { throw new Error("declared-lazy must not load"); },
  }),
];
`,
  );

  const result = runCli(dir, ["-c", "eslint.config.mjs", "-f", "json", "src"]);
  assert.equal(result.status, 1, result.stderr);
  const [file] = JSON.parse(result.stdout);
  const messages = file.messages.map(m => m.message);
  // Without `rules` metadata, an unloaded lazyConfig rule is reported as unknown
  // (matching ESLint when a plugin is only scoped to other files).
  assert.ok(
    messages.some(m =>
      m.includes("Definition for rule 'unknown-lazy/r1' was not found"),
    ),
    JSON.stringify(messages),
  );
  // With `rules` metadata, unloaded lazyConfig and lazyPlugin rules are known:
  // reported as unused disable directives (and accepted by quietUnusedDisableDirectives).
  assert.ok(
    messages.some(
      m =>
        m.includes("Unused eslint-disable directive") &&
        m.includes("declared-lazy/r1"),
    ),
    JSON.stringify(messages),
  );
  assert.ok(
    messages.some(
      m =>
        m.includes("Unused eslint-disable directive") &&
        m.includes("declared-plug/r2"),
    ),
    JSON.stringify(messages),
  );
});

test("inline /* eslint ns/rule: error */ materializes an in-scope lazyPlugin across serial and parallel runs", t => {
  const dir = workspace(t);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "inline-plugin.mjs"),
    `export default {
  rules: {
    "no-magic": {
      meta: { type: "problem", schema: [] },
      create(context) {
        return {
          Literal(node) {
            if (node.value === 42)
              context.report({ node, message: "magic number 42" });
          },
        };
      },
    },
  },
};
`,
  );
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import { lazyPlugin } from ${JSON.stringify(deferredUrl)};
export default [
  { plugins: { inline: lazyPlugin(() => import("./inline-plugin.mjs")) } },
  { files: ["**/*.ts"], rules: { "no-debugger": "error" } },
];
`,
  );
  writeFileSync(
    join(dir, "src/a.ts"),
    `/* eslint inline/no-magic: error */\nexport const x = 42;\n`,
  );
  writeFileSync(join(dir, "src/b.ts"), `export const y = 1;\n`);

  for (const concurrency of ["off", "2"]) {
    const res = runCli(dir, [
      "-c",
      "eslint.config.mjs",
      "-f",
      "json",
      "--concurrency",
      concurrency,
      "src",
    ]);
    assert.equal(res.status, 1, `concurrency=${concurrency}: ${res.stderr}`);
    const files = JSON.parse(res.stdout);
    const a = files.find(f => f.filePath.endsWith("/a.ts"));
    assert.equal(a.messages.length, 1);
    assert.equal(a.messages[0].ruleId, "inline/no-magic");
    assert.equal(a.messages[0].message, "magic number 42");
  }
});

test("end-to-end diagnostics, fixes, suggestions, inline directives, --print-config, and --concurrency match eager config byte-for-byte", t => {
  const dir = workspace(t);
  const loadLog = join(dir, "loads.log");

  // Custom plugin with fixable + suggestion rules, plus a separate unused plugin.
  writeFileSync(
    join(dir, "custom-plugin.mjs"),
    `import { appendFileSync } from "node:fs";
import { threadId } from "node:worker_threads";
appendFileSync(${JSON.stringify(loadLog)}, "custom:" + threadId + "\\n");
export default {
  meta: { name: "custom-plugin", version: "2.0.0" },
  rules: {
    "prefer-ok": {
      meta: {
        type: "suggestion",
        fixable: "code",
        hasSuggestions: true,
        schema: [],
      },
      create(context) {
        return {
          Identifier(node) {
            if (node.name === "badName") {
              context.report({
                node,
                message: "Rename badName",
                fix: fixer => fixer.replaceText(node, "okName"),
                suggest: [
                  {
                    desc: "Rename to safeName",
                    fix: fixer => fixer.replaceText(node, "safeName"),
                  },
                ],
              });
            }
          },
        };
      },
    },
  },
};
`,
  );
  writeFileSync(
    join(dir, "unused-plugin.mjs"),
    `import { appendFileSync } from "node:fs";
import { threadId } from "node:worker_threads";
appendFileSync(${JSON.stringify(loadLog)}, "unused:" + threadId + "\\n");
export default {
  meta: { name: "unused-plugin", version: "1.0.0" },
  rules: {
    nope: { meta: { schema: [] }, create: () => ({}) },
  },
};
`,
  );

  // Polyglot fixture: JS, TS (with tsconfig for typed rules), and GraphQL.
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "es2022",
        module: "nodenext",
        skipLibCheck: true,
      },
      include: ["ts/**/*.ts"],
    }),
  );
  mkdirSync(join(dir, "js"), { recursive: true });
  mkdirSync(join(dir, "ts"), { recursive: true });
  mkdirSync(join(dir, "gql"), { recursive: true });
  mkdirSync(join(dir, "ignored"), { recursive: true });

  for (let i = 0; i < 4; i++) {
    writeFileSync(
      join(dir, "js", `file${i}.js`),
      `// eslint-disable-next-line no-debugger\ndebugger;\nexport const badName = ${i};\ndebugger;\n`,
    );
  }
  writeFileSync(
    join(dir, "ts", "typed.ts"),
    `export async function run(x: string) {\n  await x;\n  debugger;\n}\n`,
  );
  writeFileSync(join(dir, "gql", "query.graphql"), `{ greeting }\n`);
  writeFileSync(
    join(dir, "ignored", "skip.graphql"),
    `query Ignored { greeting }\n`,
  );

  writeFileSync(
    join(dir, "eager.config.mjs"),
    `import ts from "typescript-eslint";
import graphql from "@graphql-eslint/eslint-plugin";
import custom from "./custom-plugin.mjs";
import unused from "./unused-plugin.mjs";

export default [
  { ignores: ["ignored/**"] },
  {
    files: ["js/**/*.js"],
    plugins: { custom },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: { "no-debugger": "error", "custom/prefer-ok": "error" },
  },
  {
    files: ["ts/**/*.ts"],
    plugins: { "@typescript-eslint": ts.plugin },
    languageOptions: {
      parser: ts.parser,
      parserOptions: { projectService: true },
    },
    rules: {
      "@typescript-eslint/await-thenable": "error",
      "no-debugger": "warn",
    },
  },
  {
    files: ["gql/**/*.graphql"],
    plugins: { "@graphql-eslint": graphql },
    languageOptions: {
      parser: graphql.parser,
      parserOptions: { schemaSdl: "type Query { greeting: String }" },
    },
    rules: {
      "@graphql-eslint/no-anonymous-operations": "error",
    },
  },
  {
    files: ["never/**/*.tsx"],
    plugins: { unused },
    rules: { "unused/nope": "error" },
  },
];
`,
  );

  writeFileSync(
    join(dir, "lazy.config.mjs"),
    `import { appendFileSync } from "node:fs";
import { threadId } from "node:worker_threads";
import { lazyConfig, lazyPlugin } from ${JSON.stringify(deferredUrl)};

const log = tag => appendFileSync(${JSON.stringify(loadLog)}, tag + ":" + threadId + "\\n");

export default [
  { ignores: ["ignored/**"] },
  {
    files: ["js/**/*.js"],
    plugins: { custom: lazyPlugin(() => import("./custom-plugin.mjs")) },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: { "no-debugger": "error", "custom/prefer-ok": "error" },
  },
  lazyConfig({
    files: ["ts/**/*.ts"],
    async load() {
      log("ts");
      const ts = (await import("typescript-eslint")).default;
      return [{
        plugins: { "@typescript-eslint": ts.plugin },
        languageOptions: {
          parser: ts.parser,
          parserOptions: { projectService: true },
        },
        rules: {
          "@typescript-eslint/await-thenable": "error",
          "no-debugger": "warn",
        },
      }];
    },
  }),
  lazyConfig({
    files: ["gql/**/*.graphql"],
    async load() {
      log("gql");
      const graphql = (await import("@graphql-eslint/eslint-plugin")).default;
      return [{
        plugins: { "@graphql-eslint": graphql },
        languageOptions: {
          parser: graphql.parser,
          parserOptions: { schemaSdl: "type Query { greeting: String }" },
        },
        rules: {
          "@graphql-eslint/no-anonymous-operations": "error",
        },
      }];
    },
  }),
  lazyConfig({
    files: ["never/**/*.tsx"],
    async load() {
      log("never");
      const unused = (await import("./unused-plugin.mjs")).default;
      return [{ plugins: { unused }, rules: { "unused/nope": "error" } }];
    },
  }),
];
`,
  );

  const clearLog = () => rmSync(loadLog, { force: true });
  const readLoads = () =>
    existsSync(loadLog)
      ? readFileSync(loadLog, "utf8").trim().split("\n").filter(Boolean)
      : [];

  // 1. JS-only with --concurrency off AND --concurrency 2:
  //    Identical diagnostics/fixes/suggestions/directives to eager; ts/gql/unused NEVER load on ANY thread.
  const eagerJs = runCli(dir, ["-c", "eager.config.mjs", "-f", "json", "js"]);
  assert.equal(eagerJs.status, 1, eagerJs.stderr);
  const parsedEagerJs = JSON.parse(eagerJs.stdout);
  assert.equal(parsedEagerJs.length, 4);
  assert.ok(parsedEagerJs[0].messages.some(m => m.fix?.text === "okName"));
  assert.ok(
    parsedEagerJs[0].messages.some(
      m => m.suggestions?.[0]?.desc === "Rename to safeName",
    ),
  );

  for (const concurrency of ["off", "2"]) {
    clearLog();
    const lazyJs = runCli(dir, [
      "-c",
      "lazy.config.mjs",
      "-f",
      "json",
      "--concurrency",
      concurrency,
      "js",
    ]);
    assert.equal(
      lazyJs.status,
      1,
      `js concurrency=${concurrency}: ${lazyJs.stderr}`,
    );
    assert.equal(lazyJs.stdout, eagerJs.stdout);
    const loads = readLoads();
    assert.ok(
      loads.some(line => line.startsWith("custom:")),
      loads.join(","),
    );
    assert.equal(
      loads.some(line => /^(ts|gql|never|unused):/u.test(line)),
      false,
      `unexpected loads under concurrency=${concurrency}: ${loads.join(", ")}`,
    );
  }

  // 2. TS-only (typed rules): matches eager; custom/gql/unused NEVER load.
  const eagerTs = runCli(dir, ["-c", "eager.config.mjs", "-f", "json", "ts"]);
  assert.equal(eagerTs.status, 1, eagerTs.stderr);
  clearLog();
  const lazyTs = runCli(dir, ["-c", "lazy.config.mjs", "-f", "json", "ts"]);
  assert.equal(lazyTs.status, 1, lazyTs.stderr);
  assert.equal(lazyTs.stdout, eagerTs.stdout);
  assert.deepEqual(
    readLoads().map(l => l.split(":")[0]),
    ["ts"],
  );

  // 3. GraphQL-only (custom parser): matches eager; custom/ts/unused NEVER load.
  const eagerGql = runCli(dir, ["-c", "eager.config.mjs", "-f", "json", "gql"]);
  assert.equal(eagerGql.status, 1, eagerGql.stderr);
  clearLog();
  const lazyGql = runCli(dir, ["-c", "lazy.config.mjs", "-f", "json", "gql"]);
  assert.equal(lazyGql.status, 1, lazyGql.stderr);
  assert.equal(lazyGql.stdout, eagerGql.stdout);
  assert.deepEqual(
    readLoads().map(l => l.split(":")[0]),
    ["gql"],
  );

  // 4. All directories together (--concurrency off and 2): matches eager; unused NEVER loads.
  const eagerAll = runCli(dir, [
    "-c",
    "eager.config.mjs",
    "-f",
    "json",
    "js",
    "ts",
    "gql",
  ]);
  assert.equal(eagerAll.status, 1, eagerAll.stderr);
  for (const concurrency of ["off", "2"]) {
    clearLog();
    const lazyAll = runCli(dir, [
      "-c",
      "lazy.config.mjs",
      "-f",
      "json",
      "--concurrency",
      concurrency,
      "js",
      "ts",
      "gql",
    ]);
    assert.equal(
      lazyAll.status,
      1,
      `all concurrency=${concurrency}: ${lazyAll.stderr}`,
    );
    assert.equal(lazyAll.stdout, eagerAll.stdout);
    const loads = readLoads();
    assert.equal(
      loads.some(line => /^(never|unused):/u.test(line)),
      false,
      loads.join(", "),
    );
  }

  // 5. --print-config matches eager byte-for-byte and skips unmatched lazy blocks.
  for (const [target, expectedLoads] of [
    ["js/file0.js", ["custom"]],
    ["ts/typed.ts", ["ts"]],
    ["gql/query.graphql", ["gql"]],
    ["ignored/skip.graphql", []],
    ["README.md", []],
  ]) {
    const eagerPrint = runCli(dir, [
      "-c",
      "eager.config.mjs",
      "--print-config",
      target,
    ]);
    assert.equal(eagerPrint.status, 0, eagerPrint.stderr);
    clearLog();
    const lazyPrint = runCli(dir, [
      "-c",
      "lazy.config.mjs",
      "--print-config",
      target,
    ]);
    assert.equal(lazyPrint.status, 0, lazyPrint.stderr);
    assert.equal(lazyPrint.stdout, eagerPrint.stdout, target);
    assert.deepEqual(
      readLoads().map(l => l.split(":")[0]),
      expectedLoads,
      target,
    );
  }
});

test("benchmark: deferred loading skips unmatched plugin imports", t => {
  const dir = workspace(t, "lintrs-deferred-bench-");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/index.js"), "export const ok = 1;\n");

  // Simulate realistic polyglot root config with heavy plugins (real
  // typescript-eslint + @graphql-eslint/eslint-plugin + synthetic heavy plugins).
  for (let i = 0; i < 3; i++) {
    writeFileSync(
      join(dir, `heavy-${i}.mjs`),
      `const end = performance.now() + 40;
while (performance.now() < end) {}
export default {
  meta: { name: "heavy-${i}", version: "1.0.0" },
  rules: { check: { meta: { schema: [] }, create: () => ({}) } },
};
`,
    );
  }

  writeFileSync(
    join(dir, "eager.config.mjs"),
    `import ts from "typescript-eslint";
import graphql from "@graphql-eslint/eslint-plugin";
import h0 from "./heavy-0.mjs";
import h1 from "./heavy-1.mjs";
import h2 from "./heavy-2.mjs";
export default [
  { files: ["src/**/*.js"], rules: { "no-debugger": "error" } },
  { files: ["**/*.ts"], plugins: { "@typescript-eslint": ts.plugin }, languageOptions: { parser: ts.parser }, rules: { "@typescript-eslint/no-explicit-any": "error" } },
  { files: ["**/*.graphql"], plugins: { "@graphql-eslint": graphql }, languageOptions: { parser: graphql.parser }, rules: {} },
  { files: ["**/*.jsx"], plugins: { h0 }, rules: { "h0/check": "error" } },
  { files: ["**/*.mdx"], plugins: { h1 }, rules: { "h1/check": "error" } },
  { files: ["**/*.stories.tsx"], plugins: { h2 }, rules: { "h2/check": "error" } },
];
`,
  );

  writeFileSync(
    join(dir, "lazy.config.mjs"),
    `import { lazyConfig } from ${JSON.stringify(deferredUrl)};
export default [
  { files: ["src/**/*.js"], rules: { "no-debugger": "error" } },
  lazyConfig({
    files: ["**/*.ts"],
    async load() {
      const ts = (await import("typescript-eslint")).default;
      return [{ plugins: { "@typescript-eslint": ts.plugin }, languageOptions: { parser: ts.parser }, rules: { "@typescript-eslint/no-explicit-any": "error" } }];
    },
  }),
  lazyConfig({
    files: ["**/*.graphql"],
    async load() {
      const graphql = (await import("@graphql-eslint/eslint-plugin")).default;
      return [{ plugins: { "@graphql-eslint": graphql }, languageOptions: { parser: graphql.parser }, rules: {} }];
    },
  }),
  lazyConfig({
    files: ["**/*.jsx"],
    async load() {
      const h0 = (await import("./heavy-0.mjs")).default;
      return [{ plugins: { h0 }, rules: { "h0/check": "error" } }];
    },
  }),
  lazyConfig({
    files: ["**/*.mdx"],
    async load() {
      const h1 = (await import("./heavy-1.mjs")).default;
      return [{ plugins: { h1 }, rules: { "h1/check": "error" } }];
    },
  }),
  lazyConfig({
    files: ["**/*.stories.tsx"],
    async load() {
      const h2 = (await import("./heavy-2.mjs")).default;
      return [{ plugins: { h2 }, rules: { "h2/check": "error" } }];
    },
  }),
];
`,
  );

  const measure = config => {
    const start = performance.now();
    const res = runCli(dir, ["-c", config, "-f", "json", "src"]);
    const elapsed = performance.now() - start;
    assert.equal(res.status, 0, res.stderr);
    return { elapsed, stdout: res.stdout };
  };

  // Warmup once, then measure median of 3 runs.
  measure("eager.config.mjs");
  measure("lazy.config.mjs");
  const eagerTimes = [];
  const lazyTimes = [];
  let eagerOut;
  let lazyOut;
  for (let i = 0; i < 3; i++) {
    const e = measure("eager.config.mjs");
    const l = measure("lazy.config.mjs");
    eagerTimes.push(e.elapsed);
    lazyTimes.push(l.elapsed);
    eagerOut = e.stdout;
    lazyOut = l.stdout;
  }
  assert.equal(lazyOut, eagerOut);
  const median = arr =>
    [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
  const eagerMs = median(eagerTimes);
  const lazyMs = median(lazyTimes);
  t.diagnostic(
    `deferred-plugins benchmark (JS-only slice of 5-plugin config): eager=${eagerMs.toFixed(1)}ms, lazy=${lazyMs.toFixed(1)}ms, saved=${(eagerMs - lazyMs).toFixed(1)}ms (${((1 - lazyMs / eagerMs) * 100).toFixed(0)}%)`,
  );
  assert.ok(
    lazyMs < eagerMs,
    `expected lazy (${lazyMs.toFixed(1)}ms) to be faster than eager (${eagerMs.toFixed(1)}ms)`,
  );
});
