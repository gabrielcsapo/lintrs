import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { loadConfig } from "./config.mjs";
import { loadBuiltinRules, loadSourceCode } from "./eslint-internals.mjs";
import { fixture } from "./test-support/fixture.mjs";
import { projectConfig, projectForFile } from "./type-services/project.mjs";

test("native metadata keeps stable project identities without changing roots, overrides or input configs", async t => {
  const f = fixture(t, { rules: {}, source: "export {};\n" });
  const other = join(f.dir, "other.ts");
  writeFileSync(
    f.config,
    `export const project = Object.freeze({fileNames: ${JSON.stringify([f.file, other])}, options: {configFilePath: ${JSON.stringify(join(f.dir, "tsconfig.json"))}, strictNullChecks: false}, projectReferences: [{path: '/dependency'}]});
const parserOptions = Object.freeze({lintrsProjects: Object.freeze([project]), project: false, projectService: false});
export default [Object.freeze({name: 'first', files: ['sample.ts'], languageOptions: {parserOptions}}), {name: 'other', files: ['other.ts'], languageOptions: {parserOptions}}, {name: 'override', files: ['other.ts'], languageOptions: {parserOptions: {lintrsProjects: [{...project, options: {...project.options, strictNullChecks: true}}]}}}];
`,
  );
  const original = await import(pathToFileURL(f.config).href);
  const { configs } = await loadConfig(f.config);
  const firstOptions = configs.getConfig(f.file).languageOptions.parserOptions;
  const otherOptions = configs.getConfig(other).languageOptions.parserOptions;
  const first = firstOptions.lintrsProjects[0];
  const shared = configs.find(entry => entry.name === "other").languageOptions
    .parserOptions.lintrsProjects[0];
  assert.equal(first, shared);
  assert.notEqual(first, original.project);
  assert.notEqual(Object.getPrototypeOf(first), Object.prototype);
  assert.deepEqual(JSON.parse(JSON.stringify(first)), original.project);
  assert.equal(
    original.default[0].languageOptions.parserOptions.lintrsProjects[0],
    original.project,
  );
  assert.equal(Object.getPrototypeOf(original.project), Object.prototype);
  assert.equal(projectForFile(f.file, firstOptions, f.dir), first);
  assert.equal(firstOptions.project, false);
  assert.equal(firstOptions.projectService, false);
  assert.equal(projectConfig(first).options.strictNullChecks, false);
  assert.equal(
    projectConfig(projectForFile(other, otherOptions, f.dir)).options
      .strictNullChecks,
    true,
  );
  assert.deepEqual(projectConfig(first).projectReferences, [
    { path: "/dependency" },
  ]);
});

test("configuration entries without native metadata retain their identity", async t => {
  const f = fixture(t, { rules: {}, source: "export {};\n" });
  writeFileSync(
    f.config,
    `export default [{name: 'plain', files: ['**/*.ts'], languageOptions: {parserOptions: {projectService: false}}}];\n`,
  );
  const original = await import(pathToFileURL(f.config).href);
  const loaded = await loadConfig(f.config);
  assert.equal(
    loaded.configs.find(entry => entry.name === "plain"),
    original.default[0],
  );
  assert.equal(
    loaded.configs.getConfig(f.file).languageOptions.parserOptions
      .lintrsProjects,
    undefined,
  );
});

for (const [name, value, message] of [
  ["ruleFilter", false, "ruleFilter must be a function"],
]) {
  test(`invalid ${name} exports fail configuration`, async t => {
    const f = fixture(t, { rules: {}, source: "export {};\n" });
    writeFileSync(
      f.config,
      `export const ${name} = ${JSON.stringify(value)};\nexport default [];\n`,
    );
    await assert.rejects(loadConfig(f.config), { message });
  });
}

test("loadBuiltinRules matches eslint/use-at-your-own-risk without loading ESLint CLI internals", t => {
  const projectRequire = createRequire(import.meta.url);
  const eslintRequire = createRequire(projectRequire.resolve("eslint"));
  const direct = loadBuiltinRules(eslintRequire, projectRequire);
  const upstream = projectRequire("eslint/use-at-your-own-risk").builtinRules;
  assert.equal(direct, upstream);
  assert.deepEqual([...direct.keys()], [...upstream.keys()]);
  assert.equal(direct.get("no-debugger"), upstream.get("no-debugger"));

  // Fallback path when ESLint's internal ./rules subpath is unavailable.
  const fallback = loadBuiltinRules(
    () => {
      throw new Error("missing internal path");
    },
    id => {
      assert.equal(id, "eslint/use-at-your-own-risk");
      return { builtinRules: upstream };
    },
  );
  assert.equal(fallback, upstream);

  // Fresh process: loadConfig + parallel host imports must not evaluate
  // eslint/lib/api.js or eslint/lib/unsupported-api.js.
  const f = fixture(t, {
    rules: { "no-debugger": "error" },
    source: "debugger;\n",
  });
  const configUrl = new URL("./config.mjs", import.meta.url).href;
  const parallelUrl = new URL("./parallel.mjs", import.meta.url).href;
  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      import { createRequire } from "node:module";
      const req = createRequire(process.argv[1]);
      const [{ loadConfig }] = await Promise.all([
        import(process.argv[1]),
        import(process.argv[2]),
      ]);
      const loaded = await loadConfig(process.argv[3]);
      // Rules resolve lazily (only those a linted file enables).
      assert.ok(loaded.lookupRule("no-debugger"));
      assert.equal(req.cache[req.resolve("eslint")], undefined);
      assert.equal(
        req.cache[req.resolve("eslint/use-at-your-own-risk")],
        undefined,
      );
      `,
      configUrl,
      parallelUrl,
      f.config,
    ],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
});

test("loadSourceCode matches require('eslint').SourceCode and supports fallback", () => {
  const projectRequire = createRequire(import.meta.url);
  const eslintRequire = createRequire(projectRequire.resolve("eslint"));
  const direct = loadSourceCode(eslintRequire, projectRequire);
  const upstream = projectRequire("eslint").SourceCode;
  assert.equal(direct, upstream);

  const fallback = loadSourceCode(
    () => {
      throw new Error("missing internal path");
    },
    id => {
      assert.equal(id, "eslint");
      return { SourceCode: upstream };
    },
  );
  assert.equal(fallback, upstream);
});

test("loadConfig and createGraphQLHost fall back to bundled eslint when consumer has no eslint installed", async t => {
  const { mkdirSync, mkdtempSync, rmSync, symlinkSync } =
    await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { dirname } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "lintrs-no-eslint-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  const configFile = join(dir, "eslint.config.mjs");
  const jsFile = join(dir, "sample.js");
  writeFileSync(
    configFile,
    'export default [{ files: ["**/*.js"], rules: { "no-debugger": "error" } }];\n',
  );
  writeFileSync(jsFile, "debugger;\n");

  // Provide `@graphql-eslint/eslint-plugin` in `dir/node_modules` WITHOUT `eslint`.
  const projectRequire = createRequire(import.meta.url);
  const gqlPkgJson = projectRequire.resolve(
    "@graphql-eslint/eslint-plugin/package.json",
  );
  mkdirSync(join(dir, "node_modules/@graphql-eslint"), { recursive: true });
  symlinkSync(
    dirname(gqlPkgJson),
    join(dir, "node_modules/@graphql-eslint/eslint-plugin"),
  );

  const fromTmpRequire = createRequire(join(dir, "package.json"));
  assert.throws(() => fromTmpRequire.resolve("eslint"));

  const loaded = await loadConfig(configFile);
  assert.equal(loaded.configs.getConfig(jsFile).rules["no-debugger"][0], 2);

  const { createGraphQLHost } = await import("./graphql.mjs");
  const lintGraphQL = createGraphQLHost(dir);
  assert.equal(typeof lintGraphQL.prepare, "function");
});
