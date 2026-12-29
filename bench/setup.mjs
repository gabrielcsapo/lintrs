// Prepares bench/.work: a pinned date-fns checkout with the benchmark configs
// and rules. With --n8n, also a pinned n8n checkout; with --large, a
// generated monorepo and the past lintrs releases measured on it.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { releases } from "./releases.mjs";

const repo = resolve(import.meta.dirname, "..");
const work = join(import.meta.dirname, ".work");
const target = join(work, "date-fns");
const commit = "313b902b9a72c64501074db9bc2b9897d2db5140"; // date-fns v4.1.0

mkdirSync(work, { recursive: true });
if (!existsSync(target)) {
  execFileSync(
    "git",
    [
      "clone",
      "--quiet",
      "--depth",
      "1",
      "--branch",
      "v4.1.0",
      "https://github.com/date-fns/date-fns.git",
      target,
    ],
    { stdio: "inherit" },
  );
}
const head = execFileSync("git", ["-C", target, "rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();
if (head !== commit)
  throw new Error(`${target} is at ${head}, expected ${commit}`);
if (!existsSync(join(work, "node_modules")))
  symlinkSync(join(repo, "node_modules"), join(work, "node_modules"), "dir");
for (const file of readdirSync(join(import.meta.dirname, "fixtures")))
  cpSync(join(import.meta.dirname, "fixtures", file), join(target, file));
const rules = join(target, ".lintrs-bench/rules");
cpSync(join(import.meta.dirname, "rules"), rules, { recursive: true });
const plugin = join(rules, "native.mjs");
writeFileSync(
  plugin,
  readFileSync(plugin, "utf8").replace(
    "__LINTRS_NATIVE__",
    pathToFileURL(join(repo, "host/native/index.mjs")).href,
  ),
);

// oxlint, compared where it runs the same rule code as ESLint and lintrs:
// pinned here (lintrs itself only vendors oxlint's JS plugin runtime,
// vendor/oxlint-runtime). @oxlint/migrate converts n8n's config to find the
// rules oxlint runs as JS plugins.
const oxlintTools = join(work, "oxlint");
const oxlintVersions = {
  oxlint: "1.96.0",
  "@oxlint/migrate": "1.96.0",
  // oxlint's type checker, for its typed rules.
  "oxlint-tsgolint": "7.1.2000",
};
mkdirSync(oxlintTools, { recursive: true });
const oxlintPackage = JSON.stringify(
  { private: true, dependencies: oxlintVersions },
  null,
  2,
);
const oxlintManifest = join(oxlintTools, "package.json");
if (
  !existsSync(oxlintManifest) ||
  readFileSync(oxlintManifest, "utf8") !== oxlintPackage
) {
  writeFileSync(oxlintManifest, oxlintPackage);
  execFileSync("npm", ["install", "--no-audit", "--no-fund"], {
    cwd: oxlintTools,
    stdio: "inherit",
  });
}

// Converts a project's ESLint config to .oxlintrc.bench.json with
// @oxlint/migrate. oxlint loads JS plugins from
// the config's directory, so each one is pointed at the file the ESLint config
// loads it from (`resolveFrom`), or at `shims[specifier]`.
function migrate(cwd, { resolveFrom = cwd, shims = {} } = {}) {
  const out = join(cwd, ".oxlintrc.bench.json");
  execFileSync(
    join(oxlintTools, "node_modules/.bin/migrate"),
    ["--output-file", out, "eslint.config.mjs"],
    { cwd, stdio: ["ignore", "ignore", "inherit"] },
  );
  const config = JSON.parse(readFileSync(out, "utf8"));
  const require = createRequire(join(resolveFrom, "package.json"));
  for (const section of [config, ...(config.overrides ?? [])])
    if (section.jsPlugins !== undefined)
      section.jsPlugins = section.jsPlugins.map(
        specifier => shims[specifier] ?? require.resolve(specifier),
      );
  writeFileSync(out, `${JSON.stringify(config, null, 2)}\n`);
}
// The custom JS rule as an oxlint JS plugin, for the custom-rule suite.
writeFileSync(
  join(target, ".oxlintrc.calls-js.json"),
  `${JSON.stringify(
    {
      jsPlugins: [join(rules, "js.mjs")],
      categories: { correctness: "off" },
      ignorePatterns: [
        "**/test.ts",
        "**/*.test.ts",
        "**/tests/**",
        "**/test/**",
      ],
      rules: { "bench/call-returns-union": "error" },
    },
    null,
    2,
  )}\n`,
);
process.stdout.write(`bench target ready: ${target}\n`);

if (process.argv.includes("--n8n")) setupN8n();
if (process.argv.includes("--large")) setupLarge();

// The generated monorepo, and past lintrs releases to run on it.
function setupLarge() {
  // ESLint runs out of memory with typed rules on the full size.
  for (const [name, projects] of [
    ["large-repo", "1000"],
    ["large-repo-typed", "100"],
  ]) {
    const out = join(work, name);
    execFileSync(
      process.execPath,
      [
        join(import.meta.dirname, "large-repo.mjs"),
        "--projects",
        projects,
        "--out",
        out,
      ],
      { stdio: "inherit" },
    );
    // Its own repository, or oxlint applies this one's .gitignore and finds
    // no files.
    execFileSync("git", ["init", "-q", out], { stdio: "inherit" });
  }
  for (const version of releases) {
    const dir = join(work, "releases", version);
    if (existsSync(join(dir, "node_modules/.bin/lintrs"))) continue;
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      `${JSON.stringify({ private: true, dependencies: { "@lintrs/cli": version } })}\n`,
    );
    execFileSync(
      "npm",
      ["install", "--no-audit", "--no-fund", "--ignore-scripts"],
      { cwd: dir, stdio: "inherit" },
    );
  }
}

// n8n's server package with n8n's own ESLint config, unchanged: a large,
// type-aware project. About 3.6 GB on disk and a few minutes the first time.
function setupN8n() {
  const dir = join(work, "n8n");
  const ref = "n8n@3.4.1";
  const n8nCommit = "12d447ac59a48eef56d7ad27249a862b4fb8db71";
  const ready = join(dir, ".lintrs-bench-ready");
  if (!existsSync(dir))
    execFileSync(
      "git",
      [
        "-c",
        "advice.detachedHead=false",
        "clone",
        "--quiet",
        "--depth",
        "1",
        "--branch",
        ref,
        "https://github.com/n8n-io/n8n.git",
        dir,
      ],
      { stdio: "inherit" },
    );
  const n8nHead = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  if (n8nHead !== n8nCommit)
    throw new Error(`${dir} is at ${n8nHead}, expected ${n8nCommit}`);
  if (!existsSync(ready)) {
    const env = {
      ...process.env,
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      TURBO_TELEMETRY_DISABLED: "1",
      DO_NOT_TRACK: "1",
    };
    const pnpm = (...args) =>
      execFileSync("corepack", ["pnpm", ...args], {
        cwd: dir,
        env,
        stdio: "inherit",
      });
    // Only what packages/cli needs. Lifecycle scripts stay off; the build
    // produces the workspace packages' declarations that typed rules read.
    pnpm(
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--filter",
      "n8n...",
    );
    pnpm(
      "exec",
      "turbo",
      "run",
      "build",
      "--filter=n8n^...",
      "--output-logs=errors-only",
    );
    writeFileSync(ready, `${n8nCommit}\n`);
  }
  // The benchmark-only native no-cycle scenario: its rule crate and config.
  const cli = join(dir, "packages/cli");
  cpSync(
    join(import.meta.dirname, "rules/import-cycle"),
    join(cli, ".lintrs-bench/import-cycle"),
    { recursive: true },
  );
  for (const file of readdirSync(join(import.meta.dirname, "n8n")))
    writeFileSync(
      join(cli, file),
      readFileSync(join(import.meta.dirname, "n8n", file), "utf8").replace(
        "__LINTRS_NATIVE__",
        pathToFileURL(join(repo, "host/native/index.mjs")).href,
      ),
    );
  // n8n's config loads its plugins from @n8n/eslint-config, including its
  // own rules, which @oxlint/migrate names eslint-plugin-n8n-local-rules.
  const eslintConfig = join(dir, "packages/@n8n/eslint-config");
  const localRules = join(cli, ".lintrs-bench/n8n-local-rules.mjs");
  writeFileSync(
    localRules,
    `export { localRulesPlugin as default } from ${JSON.stringify(
      pathToFileURL(join(eslintConfig, "dist/plugin.js")).href,
    )};\n`,
  );
  migrate(cli, {
    resolveFrom: eslintConfig,
    shims: { "eslint-plugin-n8n-local-rules": localRules },
  });
  // The suite all three tools can run: only the rules oxlint runs as JS
  // plugins, applied to every non-test file. bench/n8n/eslint.js-plugins.mjs
  // builds the same configuration for ESLint and lintrs from this file.
  const migrated = JSON.parse(
    readFileSync(join(cli, ".oxlintrc.bench.json"), "utf8"),
  );
  const pluginRules = {};
  for (const section of [migrated, ...(migrated.overrides ?? [])])
    for (const [id, setting] of Object.entries(section.rules ?? {}))
      if (/^(?:lodash|n8n-local-rules|unused-imports|@stylistic)\//u.test(id))
        pluginRules[id] = setting;
  writeFileSync(
    join(cli, ".oxlintrc.js-plugins.json"),
    `${JSON.stringify(
      {
        jsPlugins: migrated.jsPlugins,
        plugins: [],
        categories: Object.fromEntries(
          [
            "correctness",
            "suspicious",
            "pedantic",
            "style",
            "restriction",
            "perf",
            "nursery",
          ].map(category => [category, "off"]),
        ),
        ignorePatterns: ["**/*.test.ts", "**/__tests__/**", "test/**"],
        rules: pluginRules,
      },
      null,
      2,
    )}\n`,
  );
  process.stdout.write(`bench target ready: ${cli}\n`);
}
