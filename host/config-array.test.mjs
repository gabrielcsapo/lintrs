import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";

import {
  applyMatchedGroups,
  configArrayClass,
  exportMatchedGroups,
} from "./config-array.mjs";
import { scopeConfig } from "./config-scope.mjs";

const require = createRequire(import.meta.url);
const eslintRequire = createRequire(require.resolve("eslint"));
const { FlatConfigArray } = eslintRequire("./config/flat-config-array.js");
const OptimizedConfigArray = configArrayClass(eslintRequire);
const root = resolve("/tmp/rule-config-merge");
const file = name => resolve(root, name);

async function configs(Class, entries) {
  const result = new Class(entries, { basePath: root });
  await result.normalize();
  return result;
}

test("rule merges preserve ESLint severities, inherited options, matching and settings", async () => {
  for (const severity of ["off", "warn", "error", 0, 1, 2]) {
    for (const override of [
      severity,
      [severity],
      [severity, { allow: ["error"] }],
    ]) {
      const entries = [
        { ignores: ["ignored/**"] },
        {
          files: ["**/*.js"],
          rules: {
            "no-console": ["error", { allow: ["warn"] }],
            "no-debugger": "warn",
          },
          settings: { nested: { first: true } },
        },
        { files: ["special/**"], rules: { "no-console": override } },
        { settings: { nested: { second: true } } },
        { rules: {} },
        { files: ["special/off.js"], rules: { "no-debugger": "off" } },
      ];
      const before = await configs(FlatConfigArray, entries);
      const after = await configs(OptimizedConfigArray, entries);
      for (const name of [
        "a.js",
        "special/a.js",
        "special/off.js",
        "ignored/a.js",
        "a.ts",
      ])
        assert.deepEqual(
          after.getConfigWithStatus(file(name)),
          before.getConfigWithStatus(file(name)),
        );
      assert.deepEqual(entries[1].rules["no-console"], [
        "error",
        { allow: ["warn"] },
      ]);
    }
  }
});

test("final rule defaults and nested option mutations stay isolated between config combinations", async () => {
  const plugin = {
    rules: {
      example: {
        meta: {
          schema: [{ type: "object", additionalProperties: true }],
          defaultOptions: [{ nested: { defaulted: true } }],
        },
        create: () => ({}),
      },
    },
  };
  for (const Class of [FlatConfigArray, OptimizedConfigArray]) {
    const options = { nested: { explicit: ["initial"] } };
    const entries = [
      {
        files: ["**/*.js"],
        plugins: { local: plugin },
        rules: { "local/example": ["error", options] },
      },
      { files: ["other/**"], settings: { other: true } },
    ];
    const array = await configs(Class, entries);
    const first = array.getConfig(file("a.js"));
    const second = array.getConfig(file("other/a.js"));
    const expected = structuredClone(second.rules);
    first.rules["local/example"][1].nested.explicit.push("changed");
    first.rules["local/example"][1].nested.defaulted = false;
    assert.deepEqual(second.rules, expected);
    assert.deepEqual(options, { nested: { explicit: ["initial"] } });
    assert.deepEqual(plugin.rules.example.meta.defaultOptions, [
      { nested: { defaulted: true } },
    ]);
  }
});

test("matched invalid rule configs retain ESLint errors and unmatched configs stay unevaluated", async () => {
  const cases = [
    [{ rules: null }],
    [{ rules: { "no-debugger": "fatal" } }],
    [{ rules: { "no-console": ["error", { allow: 1 }] } }],
    [{ rules: { "missing-rule": "error" } }],
    [
      { rules: { "no-console": ["error", { allow: () => [] }] } },
      { rules: { "no-console": "off" } },
    ],
    [
      {
        files: ["unmatched/**"],
        rules: { "no-console": ["error", { allow: () => [] }] },
      },
    ],
    [{ rules: JSON.parse('{"__proto__":"error","no-debugger":"warn"}') }],
    [{ rules: { constructor: "off" } }],
    [
      { rules: { "no-console": ["error", { allow: ["warn"] }] } },
      { rules: Object.create({ "no-console": "warn" }) },
    ],
    [
      { rules: { "no-console": ["error", { allow: ["warn"] }] } },
      {
        rules: Object.defineProperty({}, "no-console", {
          value: "warn",
          enumerable: false,
        }),
      },
    ],
  ];
  for (const entries of cases) {
    const outcome = async Class => {
      const array = await configs(Class, [{ files: ["**/*.js"] }, ...entries]);
      try {
        return { rules: array.getConfig(file("a.js")).rules };
      } catch (error) {
        return { name: error.name, message: error.message };
      }
    };
    assert.deepEqual(
      await outcome(OptimizedConfigArray),
      await outcome(FlatConfigArray),
    );
  }
});

test("overridden option getters retain ESLint evaluation behavior", async () => {
  const outcome = async Class => {
    let reads = 0;
    const array = await configs(Class, [
      {
        files: ["**/*.js"],
        rules: { "no-console": ["error", { allow: ["warn"] }] },
      },
      {
        rules: {
          "no-console": [
            "warn",
            {
              get allow() {
                reads++;
                return ["error"];
              },
            },
          ],
        },
      },
      { settings: { extra: true } },
    ]);
    return { rules: array.getConfig(file("a.js")).rules, reads };
  };
  assert.deepEqual(
    await outcome(OptimizedConfigArray),
    await outcome(FlatConfigArray),
  );
});

test("scope reconstruction retains optimized config semantics", async () => {
  const entries = [
    {
      files: ["**/*.js"],
      rules: { "no-console": ["error", { allow: ["warn"] }] },
    },
    { files: ["other/**"], rules: { "no-console": "warn" } },
    { files: ["unused/**"], rules: { "no-debugger": "error" } },
  ];
  const original = await configs(FlatConfigArray, entries);
  const optimized = await configs(OptimizedConfigArray, entries);
  const files = [file("a.js"), file("other/a.js")];
  const scoped = await scopeConfig({ configs: optimized, root }, files);
  assert.notEqual(scoped.configs, optimized);
  assert.ok(scoped.configs instanceof OptimizedConfigArray);
  for (const name of files)
    assert.deepEqual(scoped.configs.getConfig(name), original.getConfig(name));
});

test("falls back to ESLint's FlatConfigArray when its internals are missing", () => {
  const missing = specifier => {
    if (specifier === "@eslint/config-array") return {};
    return eslintRequire(specifier);
  };
  assert.equal(configArrayClass(missing), FlatConfigArray);
  assert.notEqual(configArrayClass(eslintRequire), FlatConfigArray);
});

test("compiled glob matching matches ESLint FlatConfigArray across randomized flat configs", async () => {
  const filePool = [
    "src/a.ts",
    "src/b.test.ts",
    "src/deep/x/y.tsx",
    "src/.hidden/z.ts",
    "dist/out.js",
    "dist/sub/out.d.ts",
    "packages/web/src/i.tsx",
    "packages/web/vitest.setup.ts",
    "packages/other/src/i.ts",
    "emoji/😀.ts",
    "src/line\nfile.ts",
    "a.ts",
    "build.ts",
    "../outside.ts",
  ];
  const patternPool = [
    "**/*.ts",
    "**/*.{ts,tsx}",
    "*.ts",
    "src/**",
    "src/*.ts",
    "src/**/*.test.ts",
    "dist/",
    "dist/**",
    "**/dist/",
    "**/vitest.setup.ts",
    "packages/{web,mobile}/**/*.{ts,tsx}",
    "packages/{,lib/}other/**/*.ts",
    "**/.hidden/**",
    "emoji/?.ts",
    "emoji/??.ts",
    "!src/a.ts",
    "!dist/",
    "!dist/out.js",
    "!**/vitest.setup.ts",
    "src/[ab].ts",
    "*",
    "**",
  ];
  let seed = 1337;
  const random = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
  };
  const pick = (pool, count) =>
    Array.from({ length: count }, () => pool[random(pool.length)]);
  const positivePool = patternPool.filter(p => !p.startsWith("!"));
  for (let round = 0; round < 200; round++) {
    const entries = [
      { ignores: pick(patternPool, 1 + random(4)) },
      { ignores: ["**/vitest.setup.ts", "**/dist/"] },
      ...Array.from({ length: 2 + random(5) }, (_, i) => {
        const mode = random(5);
        const entry = { settings: { [`s${i}`]: i } };
        if (mode === 0) {
          entry.files = pick(positivePool, 1 + random(3));
        } else if (mode === 1) {
          entry.files = [
            pick(positivePool, 2),
            positivePool[random(positivePool.length)],
          ];
          entry.ignores = pick(patternPool, 1 + random(3));
        } else if (mode === 2) {
          entry.ignores = pick(patternPool, 1 + random(3));
        } else if (mode === 3) {
          entry.basePath = "packages/web";
          entry.files = ["**/*.{ts,tsx}"];
          entry.ignores = ["vitest.setup.ts"];
        } else {
          entry.files = [f => f.endsWith(".tsx"), "**/*.ts"];
          entry.ignores = [f => f.includes(".hidden")];
        }
        return entry;
      }),
    ];
    const stock = await configs(FlatConfigArray, entries);
    const fast = await configs(OptimizedConfigArray, entries);
    for (const rel of filePool) {
      const target = file(rel);
      assert.deepEqual(
        fast.getConfigWithStatus(target),
        stock.getConfigWithStatus(target),
        `round ${round} file ${rel}`,
      );
    }
  }
});

test("comment patterns and ${...} stay literal, as in minimatch", async () => {
  const cases = [
    // A leading `#` is a minimatch comment: it matches nothing.
    [
      [{ ignores: ["#*"] }, { files: ["**/*.js"] }],
      ["#a.js", "a.js"],
    ],
    [
      [{ files: ["#legacy.js"], rules: { "no-debugger": "error" } }],
      ["#legacy.js"],
    ],
    // `${a,b}` is not a brace expansion.
    [
      [
        {
          files: ["foo${a,b}.js", "**/*.ts"],
          rules: { "no-debugger": "error" },
        },
      ],
      ["foo${a,b}.js", "foo$a.js", "foo$b.js"],
    ],
  ];
  for (const [entries, names] of cases) {
    const before = await configs(FlatConfigArray, entries);
    const after = await configs(OptimizedConfigArray, entries);
    for (const name of names) {
      assert.deepEqual(
        after.getConfigStatus(file(name)),
        before.getConfigStatus(file(name)),
        `${JSON.stringify(entries)} ${name}`,
      );
      assert.deepEqual(
        after.getConfig(file(name))?.rules,
        before.getConfig(file(name))?.rules,
        `${JSON.stringify(entries)} ${name}`,
      );
    }
    const scoped = await scopeConfig(
      { configs: before, root },
      names.map(file),
    );
    for (const name of names)
      assert.deepEqual(
        scoped.configs.getConfig(file(name))?.rules,
        before.getConfig(file(name))?.rules,
        `scoped ${JSON.stringify(entries)} ${name}`,
      );
  }
});

test("repeated function matchers are evaluated at most once per file", async () => {
  let fileMatcherCalls = 0;
  let ignoreMatcherCalls = 0;
  const isTsx = target => {
    fileMatcherCalls++;
    return target.endsWith(".tsx");
  };
  const isHidden = target => {
    ignoreMatcherCalls++;
    return target.includes(".hidden");
  };

  const entries = [
    { ignores: [isHidden] },
    { files: [isTsx, "**/*.ts"], rules: { "no-debugger": "warn" } },
    { files: [[isTsx, "src/**"]], rules: { "no-console": "error" } },
    { files: [isTsx], ignores: [isHidden], settings: { matched: true } },
  ];

  const stock = await configs(FlatConfigArray, entries);
  const expectedTsx = stock.getConfigWithStatus(file("src/App.tsx"));
  const expectedHidden = stock.getConfigWithStatus(file("src/.hidden.tsx"));
  fileMatcherCalls = 0;
  ignoreMatcherCalls = 0;

  const fast = await configs(OptimizedConfigArray, entries);
  const tsxStatus = fast.getConfigWithStatus(file("src/App.tsx"));
  // `isTsx` appears in 3 config entries and evaluates once; `isHidden` runs
  // once for `src/` directory ignore and once for `src/App.tsx` across 2 entries.
  assert.equal(fileMatcherCalls, 1);
  assert.equal(ignoreMatcherCalls, 2);
  assert.deepEqual(tsxStatus, expectedTsx);

  const hiddenStatus = fast.getConfigWithStatus(file("src/.hidden.tsx"));
  assert.equal(fileMatcherCalls, 1);
  assert.equal(ignoreMatcherCalls, 3);
  assert.deepEqual(hiddenStatus, expectedHidden);
});

test("exportMatchedGroups lets worker configs skip glob and function re-matching", async () => {
  let workerFnCalls = 0;
  const makeEntries = onCall => [
    { ignores: ["ignored/**"] },
    {
      files: [
        target => {
          onCall?.();
          return target.endsWith(".js");
        },
      ],
      rules: { "no-debugger": "warn" },
    },
    { files: ["special/**"], rules: { "no-console": "error" } },
  ];

  const mainConfigs = await configs(OptimizedConfigArray, makeEntries());
  const files = [
    file("a.js"),
    file("special/a.js"),
    file("ignored/a.js"),
    file("unconfigured.ts"),
    resolve("/tmp/outside-project/a.js"),
  ];

  // Match all except one file on the main thread to exercise partial snapshots too.
  for (const target of files.slice(0, -1)) {
    mainConfigs.getConfigWithStatus(target);
  }
  const allTargets = [...files, file("special/unseen.js")];
  for (const target of files) {
    mainConfigs.getConfigWithStatus(target);
  }
  const snapshot = exportMatchedGroups(mainConfigs, allTargets);
  assert.ok(snapshot !== undefined);

  const workerConfigs = await configs(
    OptimizedConfigArray,
    makeEntries(() => {
      workerFnCalls++;
    }),
  );
  // Clone via structuredClone to match worker postMessage semantics.
  applyMatchedGroups(workerConfigs, allTargets, structuredClone(snapshot));

  for (const target of files) {
    assert.deepEqual(
      workerConfigs.getConfigWithStatus(target),
      mainConfigs.getConfigWithStatus(target),
    );
  }
  assert.equal(
    workerFnCalls,
    0,
    "pre-matched files should not invoke worker matchers",
  );

  // An unseen file falls back cleanly to normal matching.
  assert.deepEqual(
    workerConfigs.getConfigWithStatus(file("special/unseen.js")),
    mainConfigs.getConfigWithStatus(file("special/unseen.js")),
  );
  assert.equal(workerFnCalls, 1);
});

test("getConfigStatus avoids finalizing configs and reuses recorded matches on subsequent getConfig", async () => {
  let fastGetterCalls = 0;
  let upstreamGetterCalls = 0;
  let fnMatcherCalls = 0;
  const makeEntries = onPluginGetter => [
    { ignores: ["ignored/**"] },
    {
      files: [
        target => {
          fnMatcherCalls++;
          return target.endsWith(".js");
        },
      ],
      plugins: {
        lazy: {
          get rules() {
            onPluginGetter();
            return {
              check: { meta: { schema: [] }, create: () => ({}) },
            };
          },
        },
      },
      rules: { "lazy/check": "error" },
    },
  ];
  const fast = await configs(
    OptimizedConfigArray,
    makeEntries(() => {
      fastGetterCalls++;
    }),
  );
  const upstream = await configs(
    FlatConfigArray,
    makeEntries(() => {
      upstreamGetterCalls++;
    }),
  );
  const candidates = [
    file("a.js"),
    file("ignored/a.js"),
    file("unconfigured.ts"),
    resolve("/tmp/outside-project/a.js"),
  ];
  for (const target of candidates) {
    assert.equal(
      fast.getConfigStatus(target),
      upstream.getConfigStatus(target),
      target,
    );
  }
  assert.equal(
    fastGetterCalls,
    0,
    "getConfigStatus must not finalize configs or invoke plugin getters",
  );
  assert.ok(upstreamGetterCalls > 0);
  const callsAfterStatus = fnMatcherCalls;
  // Subsequent getConfig on the matched file reuses the recorded match indices.
  const resolved = fast.getConfig(file("a.js"));
  assert.equal(resolved.rules["lazy/check"][0], 2);
  assert.equal(
    fnMatcherCalls,
    callsAfterStatus,
    "getConfig after getConfigStatus should not re-run function matchers",
  );
});

test("compileFastGlob handles @(a|b) extglobs and >64 brace branches identically to Minimatch", async () => {
  const { compileFastGlob } = await import("./glob-match.mjs");
  const patterns = [
    "**/*.stories.@(ts|tsx|js|jsx|mjs|cjs)",
    ".storybook/main.@(js|cjs|mjs|ts)",
    "{apps,packages,scripts}/**/*.{sandbox,e2e,smoke}.spec.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  ];
  for (const pattern of patterns) {
    assert.notEqual(
      compileFastGlob(pattern),
      null,
      `expected fast glob for ${pattern}`,
    );
  }
  const entries = patterns.map((pattern, idx) => ({
    files: [pattern],
    settings: { [`m${idx}`]: true },
  }));
  const fast = await configs(OptimizedConfigArray, entries);
  const upstream = await configs(FlatConfigArray, entries);
  for (const rel of [
    "src/Button.stories.tsx",
    "Button.stories.mjs",
    "src/Button.stories.css",
    ".storybook/main.ts",
    "packages/web/.storybook/main.ts",
    "packages/web/tests/login.e2e.spec.tsx",
    "scripts/check.smoke.spec.mjs",
    "other/tests/login.e2e.spec.tsx",
  ]) {
    const target = file(rel);
    assert.deepEqual(
      fast.getConfigWithStatus(target),
      upstream.getConfigWithStatus(target),
      rel,
    );
  }
});

test("disableTypeChecked and null overrides clear inherited lintrsProjects and programs", async () => {
  const project = {
    fileNames: [file("src/typed.ts")],
    options: { configFilePath: file("tsconfig.json") },
  };
  const entries = [
    {
      files: ["**/*.{ts,js}"],
      languageOptions: {
        parserOptions: {
          lintrsProjects: [project],
          programs: [{ id: 1 }],
          projectService: false,
          project: false,
        },
      },
    },
    {
      files: ["**/*.js"],
      languageOptions: {
        parserOptions: { program: null, project: false, projectService: false },
      },
    },
    {
      files: ["src/generated.ts"],
      languageOptions: {
        parserOptions: { lintrsProjects: null, programs: null },
      },
    },
  ];
  const fast = await configs(OptimizedConfigArray, entries);
  assert.equal(
    fast.getConfig(file("src/typed.ts")).languageOptions.parserOptions
      .lintrsProjects.length,
    1,
  );
  assert.equal(
    fast.getConfig(file("scripts/build.js")).languageOptions.parserOptions
      .lintrsProjects,
    undefined,
  );
  assert.equal(
    fast.getConfig(file("scripts/build.js")).languageOptions.parserOptions
      .programs,
    undefined,
  );
  assert.equal(
    fast.getConfig(file("src/generated.ts")).languageOptions.parserOptions
      .lintrsProjects,
    undefined,
  );
  assert.equal(
    fast.getConfig(file("src/generated.ts")).languageOptions.parserOptions
      .programs,
    undefined,
  );
});

test("prematchFiles batch-matches chunked RegexSet globs, function matchers, and directory ignores with exact ESLint parity", async () => {
  const { exportMatchedGroups, prematchFiles } =
    await import("./config-array.mjs");
  let gatedFnCalls = 0;
  const entries = [
    {
      ignores: ["vendor/", "!vendor/keep/", "**/generated/**", "!**/*.keep.ts"],
    },
    { files: ["**/*.{ts,tsx,js}"], settings: { base: true } },
    {
      files: [target => target.endsWith("mod-0.ts")],
      settings: { specialFn: true },
    },
    {
      files: [
        [
          "packages/pkg-5/**/*.ts",
          target => {
            gatedFnCalls++;
            return target.includes("mod-1");
          },
        ],
      ],
      settings: { gatedAndGroup: true },
    },
  ];
  // Exceed the 500-pattern RegexSet chunk threshold to exercise parallel Rayon compilation.
  for (let i = 0; i < 650; i++) {
    entries.push({
      files: [`packages/pkg-${i}/**/*.{ts,tsx}`],
      ignores: [`packages/pkg-${i}/**/*.stories.@(ts|tsx)`],
      settings: { pkg: i },
    });
  }

  const fast = await configs(OptimizedConfigArray, entries);
  const upstream = await configs(FlatConfigArray, entries);

  const targets = [
    file("../outside.ts"),
    file("vendor/keep/still-ignored-under-ignored-parent.ts"),
    file("packages/pkg-0/src/generated/skip.ts"),
    file("packages/pkg-0/src/generated/allowed.keep.ts"),
    file("unmatched.md"),
  ];
  for (let i = 0; i < 120; i++) {
    const pkg = (i * 5) % 650;
    targets.push(file(`packages/pkg-${pkg}/src/mod-${i}.ts`));
    targets.push(file(`packages/pkg-${pkg}/src/mod-${i}.stories.tsx`));
  }

  prematchFiles(fast, targets);
  assert.ok(
    gatedFnCalls > 0 && gatedFnCalls <= 4,
    `AND-group function matcher should only run on files matching lead glob, got ${gatedFnCalls}`,
  );
  const exported = exportMatchedGroups(fast, targets);
  assert.notEqual(exported, undefined);
  assert.equal(
    exported.groupByFile.includes(-4),
    false,
    "every target should be recorded by prematchFiles",
  );

  for (const target of targets) {
    assert.deepEqual(
      fast.getConfigWithStatus(target),
      upstream.getConfigWithStatus(target),
      target,
    );
  }
});

test("prematchFiles matches `?` against UTF-16 units as minimatch does", async () => {
  const { prematchFiles } = await import("./config-array.mjs");
  const entries = [
    { ignores: ["skip-?/", "gone-??/"] },
    { files: ["**/*.js"] },
    { files: ["**/?.js"], settings: { one: true } },
    { files: ["**/??.js"], settings: { two: true } },
  ];
  const fast = await configs(OptimizedConfigArray, entries);
  const upstream = await configs(FlatConfigArray, entries);
  const targets = [];
  for (const dir of ["src", "skip-a", "skip-😀", "gone-ab", "gone-😀"]) {
    for (const name of ["a", "é", "😀", "ab", "a😀"]) {
      targets.push(file(`${dir}/${name}.js`));
    }
  }
  prematchFiles(fast, targets);
  for (const target of targets) {
    assert.deepEqual(
      fast.getConfigWithStatus(target),
      upstream.getConfigWithStatus(target),
      target,
    );
  }
});

test("compactWorkerGroups narrows keptIndices to matched entries and remaps groups", async () => {
  const {
    applyMatchedGroups,
    compactWorkerGroups,
    exportMatchedGroups,
    prematchFiles,
  } = await import("./config-array.mjs");
  const { scopeConfigByIndices } = await import("./config-scope.mjs");
  const loaded = {
    root,
    configs: await configs(OptimizedConfigArray, [
      { files: ["**/*.ts"], rules: { "no-debugger": "error" } },
      { files: ["unused-a/**/*.ts"], settings: { unusedA: true } },
      { files: ["pkg-1/**/*.ts"], settings: { pkg: 1 } },
      { files: ["unused-b/**/*.ts"], settings: { unusedB: true } },
      { files: ["pkg-2/**/*.ts"], settings: { pkg: 2 } },
    ]),
  };
  const targets = [file("pkg-1/a.ts"), file("pkg-2/b.ts"), file("notes.md")];
  const scoped = await scopeConfig(loaded, targets);
  prematchFiles(scoped.configs, targets);
  for (const target of targets) {
    scoped.configs.getConfigStatus(target);
  }
  const snapshot = exportMatchedGroups(scoped.configs, targets);
  const compacted = compactWorkerGroups(scoped.scopedIndices, snapshot);
  assert.ok(compacted.keptIndices.length < loaded.configs.length);
  assert.equal(
    compacted.prematchedGroups.configLength,
    compacted.keptIndices.length,
  );

  const workerLoaded = await scopeConfigByIndices(
    loaded,
    compacted.keptIndices,
  );
  applyMatchedGroups(workerLoaded.configs, targets, compacted.prematchedGroups);
  for (const target of targets) {
    assert.deepEqual(
      workerLoaded.configs.getConfigWithStatus(target),
      scoped.configs.getConfigWithStatus(target),
      target,
    );
  }

  // Unknown match status (-4) preserves uncompacted indices safely.
  const originalIndices = new Int32Array([10, 20, 30, 40, 50]);
  const partialSnapshot = {
    configLength: 5,
    groups: [[0, 2]],
    groupByFile: new Int32Array([0, -4]),
  };
  const fallback = compactWorkerGroups(originalIndices, partialSnapshot);
  assert.deepEqual([...fallback.keptIndices], [10, 20, 30, 40, 50]);
  assert.equal(fallback.prematchedGroups, partialSnapshot);
});

test("cross-config rule memoization and fast rules.merge preserve AJV defaults, key order, and unknown off rules", async () => {
  const { enableLazyOffRules } = await import("./config-array.mjs");
  const plugin = {
    rules: {
      withAjvDefaults: {
        meta: {
          schema: [
            {
              type: "object",
              properties: {
                mode: { type: "string", default: "strict" },
                tags: { type: "array", default: ["base"] },
              },
              additionalProperties: false,
            },
          ],
          defaultOptions: [{ tags: ["default-tag"] }],
        },
        create: () => ({}),
      },
      plain: {
        meta: { schema: [] },
        create: () => ({}),
      },
    },
  };

  const entries = [
    {
      files: ["**/*.ts"],
      plugins: { custom: plugin },
      rules: {
        "custom/withAjvDefaults": ["error", {}],
        "custom/plain": "warn",
        "no-debugger": "error",
        "uninstalled-plugin/some-rule": "off",
      },
    },
    {
      files: ["pkg-a/**/*.ts"],
      settings: { pkg: "a" },
      rules: { "no-console": ["error", { allow: ["warn"] }] },
    },
    {
      files: ["pkg-b/**/*.ts"],
      settings: { pkg: "b" },
      rules: { "no-console": ["warn", { allow: ["error"] }] },
    },
    {
      files: ["**/*.ts"],
      rules: {
        "custom/plain": "error",
        "another-missing/rule": 0,
      },
    },
  ];

  const fast = enableLazyOffRules(await configs(OptimizedConfigArray, entries));
  const upstream = await configs(FlatConfigArray, entries);
  const fileA = file("pkg-a/index.ts");
  const fileB = file("pkg-b/index.ts");

  const fastA = fast.getConfig(fileA);
  const fastB = fast.getConfig(fileB);
  const upA = upstream.getConfig(fileA);
  const upB = upstream.getConfig(fileB);

  assert.deepEqual(fastA.rules, upA.rules);
  assert.deepEqual(fastB.rules, upB.rules);
  assert.deepEqual(Object.keys(fastA.rules), Object.keys(upA.rules));
  assert.deepEqual(Object.keys(fastB.rules), Object.keys(upB.rules));

  // Mutating finalized options on pkg-a must never bleed into cached templates or pkg-b.
  fastA.rules["custom/withAjvDefaults"][1].tags.push("mutated");
  fastA.rules["custom/withAjvDefaults"][1].mode = "mutated";
  const fastC = fast.getConfig(file("root.ts"));
  assert.deepEqual(fastC.rules, upstream.getConfig(file("root.ts")).rules);
  assert.deepEqual(fastB.rules["custom/withAjvDefaults"], [
    2,
    { mode: "strict", tags: ["default-tag"] },
  ]);
});
