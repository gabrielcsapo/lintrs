import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  projectConfig,
  projectForFile,
  projectName,
} from "./type-services/project.mjs";

test("native project metadata selects ordered explicit roots even with discovery disabled", () => {
  const first = {
    fileNames: ["/first.ts"],
    options: { configFilePath: "/first.json" },
  };
  const second = {
    fileNames: ["/first.ts", "/other.ts"],
    options: { configFilePath: "/second.json" },
  };
  const options = {
    lintrsProjects: [first, second],
    projectService: false,
    project: false,
  };
  assert.equal(projectForFile("/first.ts", options, "/"), first);
  assert.equal(projectForFile("/other.ts", options, "/"), second);
  assert.throws(
    () => projectForFile("/outside.ts", options, "/"),
    /outside the provided native projects/u,
  );
  assert.throws(
    () => projectForFile("/first.ts", { lintrsProjects: [] }, "/"),
    /outside the provided native projects/u,
  );
});

test("native project metadata preserves options and references without config ASTs", () => {
  const configFile = {};
  configFile.parent = configFile;
  const project = {
    fileNames: ["/first.ts", "/ambient.d.ts"],
    options: {
      configFile,
      configFilePath: "/tsconfig.json",
      strictNullChecks: false,
    },
    projectReferences: [{ path: "/lib" }],
  };
  assert.deepEqual(projectConfig(project), {
    fileNames: project.fileNames,
    options: { configFilePath: "/tsconfig.json", strictNullChecks: false },
    projectReferences: project.projectReferences,
  });
  assert.equal(projectName(project), "/tsconfig.json");
  assert.doesNotThrow(() => JSON.stringify(projectConfig(project)));
});

test("equivalent metadata shares a project across flat-config clones while overrides stay distinct", () => {
  const project = {
    fileNames: ["/first.ts", "/second.ts"],
    options: { configFilePath: "/tsconfig.json", strictNullChecks: false },
  };
  const cache = new Map();
  const first = projectForFile(
    "/first.ts",
    { lintrsProjects: [project] },
    "/",
    cache,
  );
  const clone = structuredClone(project);
  assert.equal(
    projectForFile("/second.ts", { lintrsProjects: [clone] }, "/", cache),
    first,
  );
  clone.options.strictNullChecks = true;
  const changed = structuredClone(clone);
  assert.notEqual(
    projectForFile("/second.ts", { lintrsProjects: [changed] }, "/", cache),
    first,
  );
});

test("provided programs select the first containing program and reject excluded files", () => {
  const first = {
    getSourceFile: file => (file === "/first.ts" ? {} : undefined),
  };
  const second = { getSourceFile: () => ({}) };
  assert.equal(
    projectForFile("/first.ts", { programs: [first, second] }, "/"),
    first,
  );
  assert.equal(
    projectForFile("/other.ts", { programs: [first, second] }, "/"),
    second,
  );
  assert.throws(
    () => projectForFile("/other.ts", { programs: [first] }, "/"),
    /outside the provided TypeScript programs/u,
  );
  assert.throws(
    () => projectForFile("/first.ts", { programs: [] }, "/"),
    /outside the provided TypeScript programs/u,
  );
});

test("provided programs preserve runtime compiler overrides, roots, and references without serializing config ASTs", () => {
  const configFile = {};
  configFile.parent = configFile;
  const program = {
    getCompilerOptions: () => ({
      configFile,
      configFilePath: "/tsconfig.json",
      strictNullChecks: false,
      paths: { "@lib/*": ["./lib/*"] },
    }),
    getRootFileNames: () => ["/first.ts", "/ambient.d.ts"],
    getProjectReferences: () => [{ path: "/lib", prepend: false }],
  };
  const result = projectConfig(program);
  assert.deepEqual(result, {
    fileNames: ["/first.ts", "/ambient.d.ts"],
    options: {
      configFilePath: "/tsconfig.json",
      strictNullChecks: false,
      paths: { "@lib/*": ["./lib/*"] },
    },
    projectReferences: [{ path: "/lib", prepend: false }],
  });
  assert.doesNotThrow(() => JSON.stringify(result));
  assert.equal(projectName(program), "/tsconfig.json");
});

test("countProjectFilesWithMap indexes large lintrsProjects lists and records fallback native projects", async () => {
  const { countProjectFilesWithMap } = await import("./type-services.mjs");
  const disabledSym = Symbol.for("lintrs.disabledLintrsProjects");
  const projects = Array.from({ length: 200 }, (_, i) => ({
    fileNames: [`/repo/pkg-${i}/a.ts`, `/repo/pkg-${i}/sub/b.ts`],
    options: { configFilePath: `/repo/pkg-${i}/tsconfig.json` },
  }));
  const typedConfig = {
    languageOptions: { parserOptions: { lintrsProjects: projects } },
  };
  const fallbackConfig = {
    languageOptions: {
      parserOptions: {
        project: false,
        projectService: false,
        [disabledSym]: projects,
      },
    },
  };
  const fakeConfigs = {
    getConfig(file) {
      if (file.includes("pkg-199")) return fallbackConfig;
      if (file.includes("untyped")) return { languageOptions: {} };
      return typedConfig;
    },
  };
  const files = [
    "/repo/pkg-5/a.ts",
    "/repo/pkg-5/sub/b.ts",
    "/repo/pkg-199/a.ts",
    "/repo/untyped/x.ts",
  ];

  const withoutNative = countProjectFilesWithMap(files, fakeConfigs, "/repo", {
    nativeRules: false,
  });
  assert.equal(withoutNative.counts.get("/repo/pkg-5/tsconfig.json"), 2);
  assert.equal(withoutNative.counts.has("/repo/pkg-199/tsconfig.json"), false);

  const withNative = countProjectFilesWithMap(files, fakeConfigs, "/repo", {
    nativeRules: true,
  });
  assert.equal(withNative.counts.get("/repo/pkg-5/tsconfig.json"), 2);
  assert.equal(withNative.counts.get("/repo/pkg-199/tsconfig.json"), 1);
  assert.equal(
    withNative.fileProjects.get("/repo/pkg-199/a.ts"),
    "/repo/pkg-199/tsconfig.json",
  );
  assert.equal(withNative.fileProjects.has("/repo/untyped/x.ts"), false);
});

test("disableTypeChecked on projectService configs synthesizes syntax-only fallback projects for native rules", async () => {
  const { createRequire } = await import("node:module");
  const eslintRequire = createRequire(
    createRequire(import.meta.url).resolve("eslint"),
  );
  const { configArrayClass } = await import("./config-array.mjs");
  const { countProjectFilesWithMap, hasFallbackNativeProjects } =
    await import("./type-services.mjs");
  const FastConfigArray = configArrayClass(eslintRequire);
  const configs = new FastConfigArray(
    [
      {
        files: ["**/*.ts"],
        languageOptions: { parserOptions: { projectService: true } },
      },
      {
        files: ["**/heavy-template.ts"],
        languageOptions: {
          parserOptions: {
            program: null,
            project: false,
            projectService: false,
          },
        },
      },
      {
        files: ["**/explicit-clear.ts"],
        languageOptions: {
          parserOptions: {
            lintrsProjects: null,
            project: false,
            projectService: false,
          },
        },
      },
    ],
    { basePath: "/repo" },
  );
  await configs.normalize();
  const disabledCfg = configs.getConfig("/repo/src/heavy-template.ts");
  assert.equal(hasFallbackNativeProjects(disabledCfg), true);
  const clearedCfg = configs.getConfig("/repo/src/explicit-clear.ts");
  assert.equal(hasFallbackNativeProjects(clearedCfg), false);

  const mapped = countProjectFilesWithMap(
    ["/repo/src/heavy-template.ts", "/repo/src/explicit-clear.ts"],
    configs,
    "/repo",
    { nativeRules: true },
  );
  assert.equal(
    mapped.fileProjects.get("/repo/src/heavy-template.ts"),
    "<syntax-only:/repo/src/heavy-template.ts>",
  );
  assert.equal(
    mapped.counts.get("<syntax-only:/repo/src/heavy-template.ts>"),
    1,
  );
  assert.equal(mapped.fileProjects.has("/repo/src/explicit-clear.ts"), false);
});

test("a project glob is matched again by the next run in the same process", t => {
  const dir = mkdtempSync(join(tmpdir(), "lintrs-project-glob-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { project: ["./tsconfig*.json"], tsconfigRootDir: dir };
  const file = join(dir, "a.ts");
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  assert.equal(
    projectForFile(file, options, dir, new Map()),
    join(dir, "tsconfig.json"),
  );
  rmSync(join(dir, "tsconfig.json"));
  writeFileSync(join(dir, "tsconfig.lint.json"), "{}");
  assert.equal(
    projectForFile(file, options, dir, new Map()),
    join(dir, "tsconfig.lint.json"),
  );
});
