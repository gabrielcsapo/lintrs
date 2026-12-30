// lintrs benchmark: interleaved repeated runs per suite; wall time, CPU, memory and parity vs ESLint, for lintrs and for oxlint.
import { spawn, spawnSync, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseTime, timerArgs, readCpuPressure } from "./measure.mjs";
import { releases } from "./releases.mjs";

const repo = resolve(import.meta.dirname, "..");
const bench = join(import.meta.dirname, ".work");
const target = join(bench, "date-fns");
const { values } = parseArgs({
  options: {
    out: { type: "string", default: join(repo, "docs/bench/results.json") },
    host: { type: "string", default: join(repo, "host") },
    native: { type: "string", default: join(repo, "target/lintrs-native") },
    // Run only these suites and merge them into the existing --out file.
    suite: { type: "string", multiple: true },
  },
});
const native = resolve(values.native);
if (Number(process.versions.node.split(".")[0]) < 24)
  throw new Error("Run the benchmark with Node.js 24 or newer");
const node24 = dirname(process.execPath);
const toolchain = /channel\s*=\s*"([^"]+)"/u.exec(
  readFileSync(join(repo, "rust-toolchain.toml"), "utf8"),
)[1];
const runs = Number(process.env.RUNS ?? 7);
if (!Number.isInteger(runs) || runs < 1)
  throw new Error("RUNS must be a positive integer");
const baseEnv = {
  ...process.env,
  PATH: `${node24}:${process.env.PATH}`,
  LINTRS_HOST_DIR: resolve(values.host),
  LINTRS_IN_PROCESS_BINDING: undefined,
  LC_ALL: "C",
};
const inProcess = binding => ({
  LINTRS_IN_PROCESS_BINDING: binding,
  LINTRS_TYPED_NATIVE: "1",
  LINTRS_TRUE_BULK: "1",
  LINTRS_CONTEXTUAL_BATCH: "1",
});
const nativeEnv = {
  ...inProcess(join(native, "lib/liblintrs.node")),
  LINTRS_CACHE_DIR: join(bench, "cache"),
  RUSTUP_TOOLCHAIN: toolchain,
};
const eslint = join(repo, "node_modules/.bin/eslint");
// oxlint is compared only where it runs the same rule code as ESLint and
// lintrs (the n8n JS-plugin suite and the large repo's JS plugins), on the
// custom typed rule it cannot run, and in the large-repo suites, whose rules
// were picked because oxlint's own versions report the same findings there. On
// date-fns and n8n those versions report different findings. bench/setup.mjs
// installs a pinned oxlint.
const oxlintDir = join(bench, "oxlint/node_modules");
const oxlint = join(oxlintDir, ".bin/oxlint");
const eslintArgs = config => [
  "--no-config-lookup",
  "-c",
  config,
  "-f",
  "json",
  "src/**/*.ts",
];
const lintrsArgs = config => ["-c", config, "-f", "json", "src"];

const suites = [
  {
    id: "typescript-eslint",
    title: "typescript-eslint recommendedTypeChecked",
    description: "An existing typed ESLint config, unchanged.",
    config:
      "typescript-eslint recommendedTypeChecked on src/**/*.ts (tests excluded), parserOptions.project",
    scenarios: [
      {
        id: "eslint",
        name: "ESLint",
        description: "eslint CLI, no cache",
        command: eslint,
        args: eslintArgs("eslint.config.mjs"),
        env: {},
      },
      {
        id: "lintrs-in-process",
        name: "lintrs (JS rules)",
        description:
          "lintrs CLI, as the npm package runs it: typescript-eslint's own rules, in JavaScript",
        command: join(native, "bin/lintrs"),
        args: lintrsArgs("eslint.config.mjs"),
        env: inProcess(join(native, "lib/liblintrs.node")),
      },
    ],
  },
  {
    id: "custom-typed-rule",
    title: "One custom typed rule: JS vs Rust",
    description:
      "A single rule that asks the checker for the type of every call expression and reports unions, written once in JS and once in Rust.",
    config:
      "bench/call-returns-union on src/**/*.ts (tests excluded), parserOptions.project",
    scenarios: [
      {
        id: "eslint-js",
        name: "ESLint (JS rule)",
        description: "eslint CLI running the JS rule",
        command: eslint,
        args: eslintArgs("eslint.calls-js.mjs"),
        env: {},
      },
      {
        id: "lintrs-js",
        name: "lintrs (JS rule)",
        description: "lintrs in-process running the same JS rule",
        command: join(native, "bin/lintrs"),
        args: lintrsArgs("eslint.calls-js.mjs"),
        env: nativeEnv,
      },
      {
        id: "lintrs-rust",
        name: "lintrs (native rule)",
        description:
          "lintrs in-process running the rule written in Rust (library already built and cached)",
        command: join(native, "bin/lintrs"),
        args: lintrsArgs("eslint.calls-native.mjs"),
        env: nativeEnv,
      },
      {
        id: "oxlint-js",
        name: "oxlint (JS rule)",
        description: "oxlint running the JS rule as a JS plugin",
        command: oxlint,
        args: ["-c", ".oxlintrc.calls-js.json", "-f", "json", "src"],
        output: "oxlint",
        unsupported: {
          pattern: /Error running JS plugin[\s\S]*getTypeChecker/u,
          reason:
            "oxlint gives JS plugins no type information (parserServices is an empty object), so the rule cannot reach a type checker.",
        },
      },
    ],
  },
];

// Memory: bench/tree-memory.py samples every process a scenario starts (all
// of them summed: oxlint runs its typed rules in a separate process), and
// bench/memory-sampler.cjs records the JavaScript heap of a Node tool's main
// thread.
const treeSampler = join(import.meta.dirname, "tree-memory.py");
const heapSampler = join(import.meta.dirname, "memory-sampler.cjs");
const memoryDir = mkdtempSync(join(os.tmpdir(), "lintrs-bench-memory-"));
process.on("exit", () => rmSync(memoryDir, { recursive: true, force: true }));
let memoryRuns = 0;
const MB = 1024 * 1024;
const pause = ms =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// oxlint's own JSON report as ESLint results, for message counts and parity.
const oxlintResults = (report, cwd) => {
  const files = new Map();
  for (const d of report.diagnostics) {
    const span = d.labels?.[0]?.span;
    const filePath = resolve(cwd, d.filename);
    if (!files.has(filePath)) files.set(filePath, []);
    files.get(filePath).push({
      ruleId: d.code ?? null,
      message: d.message,
      line: span?.line,
      column: span?.column,
    });
  }
  return [...files].map(([filePath, messages]) => ({ filePath, messages }));
};

function once(s, cwd) {
  const pressureBefore = readCpuPressure();
  const run = memoryRuns++;
  const treeFile = join(memoryDir, `${run}.tree.json`);
  const heapFile = join(memoryDir, `${run}.heap.json`);
  const tree = spawn(
    "python3",
    [treeSampler, String(process.pid), "0.1", treeFile],
    { stdio: "ignore" },
  );
  const env = { ...baseEnv, ...s.env };
  const r = spawnSync("/usr/bin/time", [...timerArgs(), s.command, ...s.args], {
    cwd,
    env: {
      ...env,
      NODE_OPTIONS: [env.NODE_OPTIONS, `--require ${heapSampler}`]
        .filter(Boolean)
        .join(" "),
      LINTRS_BENCH_HEAP: heapFile,
    },
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  tree.kill("SIGTERM");
  for (let waited = 0; !existsSync(treeFile); waited += 20) {
    if (waited > 10_000) throw new Error("bench/tree-memory.py did not finish");
    pause(20);
  }
  if (r.error !== undefined) throw r.error;
  if (s.unsupported !== undefined) return { output: r.stdout + r.stderr };
  if (r.status !== 1)
    throw new Error(`${s.id} exited ${r.status}\n${r.stderr.slice(-2000)}`);
  const pressureAfter = readCpuPressure();
  const report = JSON.parse(r.stdout);
  const results = s.output === "oxlint" ? oxlintResults(report, cwd) : report;
  const time = parseTime(r.stderr);
  const memory = JSON.parse(readFileSync(treeFile, "utf8"));
  // oxlint's main thread only hands work to native code: its heap says
  // nothing about the run.
  const heap =
    s.output !== "oxlint" && existsSync(heapFile)
      ? JSON.parse(readFileSync(heapFile, "utf8")).peak
      : undefined;
  return {
    ...time,
    // The sampled total, or the largest single process when the run was too
    // short for the sampler to catch its peak.
    peakMemoryMB: Math.max(memory.peak / MB, time.peakRssMB),
    ...(heap === undefined ? {} : { peakHeapMB: heap / MB }),
    memory: memory.samples,
    ...(pressureBefore === undefined || pressureAfter === undefined
      ? {}
      : {
          cpuPressure: {
            someMs: (pressureAfter.someUs - pressureBefore.someUs) / 1000,
            fullMs: (pressureAfter.fullUs - pressureBefore.fullUs) / 1000,
          },
        }),
    messages: results.reduce((n, f) => n + f.messages.length, 0),
    results,
  };
}
// Total memory over the run whose wall time is the median, so the chart's
// time axis matches the reported times: at most 120 points of [seconds, MB],
// each the largest in its time slice so peaks survive.
const timeline = runs => {
  const byWall = [...runs].sort((a, b) => a.wallMs - b.wallMs);
  const { memory } = byWall[Math.floor(byWall.length / 2)];
  if (memory.length === 0) return [];
  const end = memory.at(-1)[0];
  const slices = Math.min(120, memory.length);
  const points = [];
  for (let slice = 0; slice < slices; slice++) {
    const from = (slice * end) / slices;
    const to = ((slice + 1) * end) / slices;
    const rows = memory.filter(
      row => row[0] >= from && (row[0] < to || slice === slices - 1),
    );
    if (rows.length === 0) continue;
    points.push([
      +(rows.at(-1)[0] / 1000).toFixed(2),
      Math.round(Math.max(...rows.map(row => row[1])) / MB),
    ]);
  }
  return points;
};
const stats = xs => {
  const s = [...xs].sort((a, b) => a - b);
  return {
    median: s[Math.floor(s.length / 2)],
    min: s[0],
    max: s.at(-1),
    samples: xs,
  };
};
// A rule's name without its plugin, so oxlint's "typescript(no-explicit-any)"
// and ESLint's "@typescript-eslint/no-explicit-any" compare as one rule.
const ruleName = id =>
  id === null || id === undefined
    ? "(no rule)"
    : id.replace(/^.*\//u, "").replace(/^[^(]*\((.*)\)$/u, "$1");
// file:line:column:rule -> that rule's messages there, sorted, so several
// messages at one position compare as a set instead of the last one winning.
const keyed = (results, cwd, rule = id => id) => {
  const map = new Map();
  for (const f of results)
    for (const m of f.messages) {
      const key = `${relative(cwd, f.filePath)}:${m.line}:${m.column}:${rule(m.ruleId)}`;
      map.set(key, [...(map.get(key) ?? []), m.message]);
    }
  for (const [key, messages] of map) map.set(key, messages.sort().join("\n"));
  return map;
};

function runSuite(suite) {
  const cwd = suite.cwd ?? target;
  const suiteRuns = suite.runs ?? runs;
  // A scenario the tool cannot run is checked once, for the expected
  // failure, and listed with its reason instead of measurements.
  for (const s of suite.scenarios.filter(s => s.unsupported !== undefined)) {
    const { output } = once(s, cwd);
    if (!s.unsupported.pattern.test(output))
      throw new Error(
        `${s.id} no longer fails as expected; measure it like the other scenarios\n${output.slice(-2000)}`,
      );
    process.stderr.write(`${suite.id} ${s.id} unsupported, as expected\n`);
  }
  const measured = suite.scenarios.filter(s => s.unsupported === undefined);
  const samples = Object.fromEntries(measured.map(s => [s.id, []]));
  const outputs = {};
  for (const s of measured) {
    const w = once(s, cwd);
    outputs[s.id] = w.results;
    process.stderr.write(
      `${suite.id} warmup ${s.id} ${w.wallMs.toFixed(0)}ms\n`,
    );
  }
  for (let round = 0; round < suiteRuns; round++)
    for (let i = 0; i < measured.length; i++) {
      const s = measured[(i + round) % measured.length];
      const r = once(s, cwd);
      samples[s.id].push(r);
      process.stderr.write(
        `${suite.id} round ${round} ${s.id} ${r.wallMs.toFixed(0)}ms wall ${r.cpuMs.toFixed(0)}ms CPU ${r.peakMemoryMB.toFixed(0)}MB\n`,
      );
    }
  const [baseline, ...others] = measured;
  const parity = Object.fromEntries(
    others.map(s => {
      // Another linter names rules its own way: compare rule names.
      const rule = s.output === "oxlint" ? ruleName : undefined;
      const ref = keyed(outputs[baseline.id], cwd, rule);
      const other = keyed(outputs[s.id], cwd, rule);
      const differing = [...ref.keys()].filter(
        k => other.has(k) && other.get(k) !== ref.get(k),
      );
      const onlyRef = [...ref.keys()].filter(k => !other.has(k));
      const onlyOther = [...other.keys()].filter(k => !ref.has(k));
      // The same rule in the same file, reported at another position, is
      // the same finding located differently, not one missed and one extra.
      const fileRule = key => key.replace(/:\d+:\d+:/u, ":");
      const unmatched = new Map();
      for (const key of onlyOther)
        unmatched.set(fileRule(key), (unmatched.get(fileRule(key)) ?? 0) + 1);
      let moved = 0;
      for (const key of onlyRef)
        if (unmatched.get(fileRule(key)) > 0) {
          unmatched.set(fileRule(key), unmatched.get(fileRule(key)) - 1);
          moved++;
        }
      return [
        s.id,
        {
          onlyBaseline: onlyRef.length - moved,
          onlyThis: onlyOther.length - moved,
          atDifferentPosition: moved,
          messageTextDifferences: differing.length,
          // Up to five differing messages, so a difference can be diagnosed
          // from results.json (only present when there are any).
          ...(differing.length === 0
            ? {}
            : {
                examples: differing.slice(0, 5).map(location => ({
                  location,
                  baseline: ref.get(location),
                  [s.id]: other.get(location),
                })),
              }),
        },
      ];
    }),
  );
  return {
    id: suite.id,
    title: suite.title,
    ...(suite.history === true ? { history: true } : {}),
    description: suite.description,
    config: suite.config,
    // --suite keeps other suites' results, which can be from another build.
    lintrs: lintrsVersion(),
    target: suite.target?.() ?? dateFns(),
    runs: suiteRuns,
    ...(suite.versions === undefined ? {} : { versions: suite.versions() }),
    baseline: baseline.id,
    files: outputs[baseline.id].length,
    scenarios: suite.scenarios.map(s =>
      s.unsupported !== undefined
        ? {
            id: s.id,
            name: s.name,
            description: s.description,
            unsupported: s.unsupported.reason,
          }
        : measuredScenario(s, samples[s.id]),
    ),
    parity,
  };
}

function measuredScenario(s, runs) {
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    messages: runs[0].messages,
    wallMs: stats(runs.map(r => r.wallMs)),
    userMs: stats(runs.map(r => r.userMs)),
    systemMs: stats(runs.map(r => r.systemMs)),
    cpuMs: stats(runs.map(r => r.cpuMs)),
    cpuPercent: stats(
      runs.map(r => r.cpuPercent).filter(value => value !== null),
    ),
    involuntaryContextSwitches: stats(
      runs.map(r => r.involuntaryContextSwitches),
    ),
    voluntaryContextSwitches: stats(runs.map(r => r.voluntaryContextSwitches)),
    peakRssMB: stats(runs.map(r => r.peakRssMB)),
    peakMemoryMB: stats(runs.map(r => r.peakMemoryMB)),
    ...(runs.every(r => r.peakHeapMB !== undefined)
      ? { peakHeapMB: stats(runs.map(r => r.peakHeapMB)) }
      : {}),
    memoryTimeline: timeline(runs),
    ...(runs.every(r => r.cpuPressure !== undefined)
      ? {
          cpuPressure: {
            someMs: stats(runs.map(r => r.cpuPressure.someMs)),
            fullMs: stats(runs.map(r => r.cpuPressure.fullMs)),
          },
        }
      : {}),
  };
}

// n8n's server package with n8n's own config and ESLint, unchanged. Opt in
// with --suite n8n-cli after `node bench/setup.mjs --n8n`.
const n8nDir = join(bench, "n8n");
const n8nCli = join(n8nDir, "packages/cli");
// ESLint runs out of memory on this project at Node's default 4 GB heap;
// both tools get the same larger limit.
const largeHeap = { NODE_OPTIONS: "--max-old-space-size=16384" };
suites.push({
  id: "n8n-cli",
  title: "n8n's server package: a large project's own ESLint config",
  description:
    "n8n's type-aware flat config, unchanged: typescript-eslint recommendedTypeChecked, import-x with its TypeScript resolver, unicorn, lodash and n8n's own rules, on packages/cli/src.",
  config: "n8n packages/cli/eslint.config.mjs on src, projectService",
  cwd: n8nCli,
  runs: Number(process.env.RUNS_LARGE ?? 3),
  large: true,
  versions: () =>
    Object.fromEntries(
      ["eslint", "typescript-eslint", "eslint-plugin-import-x"].map(name => [
        name,
        JSON.parse(
          readFileSync(
            // From the package that loads them: bench/.work/node_modules
            // links lintrs's own dependencies, which a walk up would find.
            createRequire(
              join(n8nDir, "packages/@n8n/eslint-config/package.json"),
            ).resolve(`${name}/package.json`),
            "utf8",
          ),
        ).version,
      ]),
    ),
  target: () => ({
    repo: "https://github.com/n8n-io/n8n",
    ref: "n8n@3.4.1",
    commit: git(n8nDir, "rev-parse", "HEAD"),
  }),
  scenarios: [
    {
      id: "eslint",
      name: "ESLint",
      description: "n8n's own eslint CLI, no cache, 16 GB heap limit",
      command: join(n8nDir, "node_modules/.bin/eslint"),
      args: ["-f", "json", "src"],
      env: largeHeap,
    },
    {
      id: "lintrs-in-process",
      name: "lintrs (JS rules)",
      description:
        "lintrs CLI, as the npm package runs it: n8n's rules, in JavaScript, 16 GB heap limit",
      command: join(native, "bin/lintrs"),
      args: ["-f", "json", "src"],
      env: { ...inProcess(join(native, "lib/liblintrs.node")), ...largeHeap },
    },
    {
      id: "lintrs-native-cycle",
      name: "lintrs (native no-cycle)",
      description:
        "lintrs in-process with import-x/no-cycle swapped for a benchmark-only Rust port (bench/rules/import-cycle; not shipped, library built before timing), 16 GB heap limit",
      command: join(native, "bin/lintrs"),
      args: ["-c", "eslint.lintrs-native-cycle.mjs", "-f", "json", "src"],
      env: { ...nativeEnv, ...largeHeap },
    },
  ],
});
// The rules of n8n's config that oxlint runs as JS plugins, which all three
// tools can run as the same JavaScript (bench/n8n/eslint.js-plugins.mjs).
suites.push({
  id: "n8n-js-plugins",
  title: "n8n's JS-plugin rules: ESLint, lintrs and oxlint on the same rules",
  description:
    "The rules of n8n's config that oxlint can only run as JS plugins (lodash, @stylistic, unused-imports and n8n's own rules), on every non-test file of packages/cli/src, untyped: the same JavaScript rule code in all three tools.",
  config:
    "n8n packages/cli: 33 rules from n8n's config, bench/n8n/eslint.js-plugins.mjs and .oxlintrc.js-plugins.json",
  cwd: n8nCli,
  large: true,
  versions: () => ({
    eslint: JSON.parse(
      readFileSync(
        createRequire(
          join(n8nDir, "packages/@n8n/eslint-config/package.json"),
        ).resolve("eslint/package.json"),
        "utf8",
      ),
    ).version,
    oxlint: JSON.parse(
      readFileSync(join(oxlintDir, "oxlint/package.json"), "utf8"),
    ).version,
  }),
  target: () => ({
    repo: "https://github.com/n8n-io/n8n",
    ref: "n8n@3.4.1",
    commit: git(n8nDir, "rev-parse", "HEAD"),
  }),
  scenarios: [
    {
      id: "eslint",
      name: "ESLint",
      description: "n8n's own eslint CLI, no cache",
      command: join(n8nDir, "node_modules/.bin/eslint"),
      args: ["-c", "eslint.js-plugins.mjs", "-f", "json", "src"],
      env: {},
    },
    {
      id: "lintrs-in-process",
      name: "lintrs (JS rules)",
      description: "lintrs CLI, as the npm package runs it",
      command: join(native, "bin/lintrs"),
      args: ["-c", "eslint.js-plugins.mjs", "-f", "json", "src"],
      env: inProcess(join(native, "lib/liblintrs.node")),
    },
    {
      id: "oxlint",
      name: "oxlint (JS plugins)",
      description: "oxlint running the same rules as JS plugins",
      command: oxlint,
      args: ["-c", ".oxlintrc.js-plugins.json", "-f", "json", "src"],
      env: {},
      output: "oxlint",
    },
  ],
});
// A synthetic monorepo (bench/large-repo.mjs) with rules all three tools report
// alike, each tool using its own threads. After `node bench/setup.mjs --large`.
const largeRepo = join(bench, "large-repo");
const large = {
  cwd: largeRepo,
  runs: Number(process.env.RUNS_LARGE ?? 3),
  large: true,
  setup: "--large",
  target: () => ({
    repo: "https://github.com/gabrielcsapo/lintrs",
    ref: "bench/large-repo.mjs",
    commit: git(repo, "rev-parse", "HEAD"),
  }),
};
// oxlint finds its type checker, tsgolint, on PATH.
const oxlintEnv = {
  PATH: `${join(oxlintDir, ".bin")}:${baseEnv.PATH}`,
};
const inPackages = (config, ...args) => [
  "-c",
  config,
  "-f",
  "json",
  ...args,
  "packages",
];
const auto = ["--concurrency", "auto"];
suites.push({
  ...large,
  id: "large-repo",
  title: "A large monorepo: the same rules in all three tools",
  description:
    "13 syntax rules on 1,000 generated tsconfig projects, with one config entry per project. ESLint, lintrs and the first oxlint row run the same JavaScript rules; the last row is oxlint's own Rust versions of them.",
  config: "bench/large-repo.mjs: eslint.shared.mjs, untyped",
  scenarios: [
    {
      id: "eslint",
      name: "ESLint",
      description: "eslint CLI, --concurrency auto, no cache",
      command: eslint,
      args: inPackages("eslint.shared.mjs", ...auto),
      env: largeHeap,
    },
    {
      id: "lintrs-in-process",
      name: "lintrs (JS rules)",
      description: "lintrs CLI, --concurrency auto",
      command: join(native, "bin/lintrs"),
      args: inPackages("eslint.shared.mjs", ...auto),
      env: inProcess(join(native, "lib/liblintrs.node")),
    },
    {
      id: "lintrs-one-thread",
      name: "lintrs (1 thread)",
      description: "lintrs CLI, --concurrency off, its default",
      command: join(native, "bin/lintrs"),
      args: inPackages("eslint.shared.mjs"),
      env: inProcess(join(native, "lib/liblintrs.node")),
    },
    {
      id: "oxlint",
      name: "oxlint (JS plugins)",
      description: "oxlint running the same JavaScript rules, default threads",
      command: oxlint,
      args: inPackages(".oxlintrc.js.json"),
      env: {},
      output: "oxlint",
    },
    {
      id: "oxlint-rust",
      name: "oxlint (Rust rules)",
      description: "oxlint's own Rust versions of the rules, default threads",
      command: oxlint,
      args: inPackages(".oxlintrc.rust.json"),
      env: {},
      output: "oxlint",
    },
  ],
});
const typedScenarios = eslintLimits => [
  {
    id: "eslint",
    name: "ESLint",
    description: "eslint CLI, no cache, 16 GB heap limit",
    command: eslint,
    args: inPackages("eslint.shared-typed.mjs"),
    env: largeHeap,
    ...eslintLimits,
  },
  {
    id: "lintrs-in-process",
    name: "lintrs (JS rules)",
    description: "lintrs CLI, --concurrency auto",
    command: join(native, "bin/lintrs"),
    args: inPackages("eslint.shared-typed.mjs", ...auto),
    env: inProcess(join(native, "lib/liblintrs.node")),
  },
  {
    id: "lintrs-rust",
    name: "lintrs (Rust rules)",
    description:
      "lintrs CLI, --concurrency auto, with the two typed rules it ships in Rust",
    command: join(native, "bin/lintrs"),
    args: inPackages("eslint.shared-typed-rust.mjs", ...auto),
    env: inProcess(join(native, "lib/liblintrs.node")),
  },
  {
    id: "lintrs-one-thread",
    name: "lintrs (1 thread)",
    description: "lintrs CLI, --concurrency off, its default",
    command: join(native, "bin/lintrs"),
    args: inPackages("eslint.shared-typed.mjs"),
    env: inProcess(join(native, "lib/liblintrs.node")),
  },
  {
    id: "oxlint-rust",
    name: "oxlint (own rules)",
    description: "oxlint --type-aware with tsgolint, default threads",
    command: oxlint,
    args: ["--type-aware", ...inPackages(".oxlintrc.typed.json")],
    env: oxlintEnv,
    output: "oxlint",
  },
];
suites.push({
  ...large,
  cwd: join(bench, "large-repo-typed"),
  id: "large-repo-typed",
  title: "A monorepo ESLint can finish: typed rules",
  description:
    "Four rules that need type information and five syntax rules on 100 generated tsconfig projects. ESLint and lintrs run typescript-eslint's rules; oxlint runs its own versions, in Rust and in a separate Go type checker.",
  config:
    "bench/large-repo.mjs --projects 100: eslint.shared-typed.mjs, projectService",
  scenarios: typedScenarios(),
});
suites.push({
  ...large,
  id: "large-repo-typed-full",
  title: "A large monorepo: typed rules",
  description:
    "The same typed rules on all 1,000 projects. ESLint keeps every project it opens in memory and does not finish, so the baseline is lintrs.",
  config: "bench/large-repo.mjs: eslint.shared-typed.mjs, projectService",
  scenarios: typedScenarios({
    unsupported: {
      pattern: /heap out of memory/u,
      reason: "runs out of memory with a 16 GB heap",
    },
  }),
});
// The same runs with past releases from npm, oldest first, against this build.
const release = version => ({
  id: version,
  name: version,
  description: `@lintrs/cli ${version} from npm, --concurrency auto`,
  command: join(bench, "releases", version, "node_modules/.bin/lintrs"),
  env: { LINTRS_HOST_DIR: undefined },
});
for (const [id, title, config] of [
  ["large-repo-history", "Syntax rules, by release", "eslint.shared.mjs"],
  [
    "large-repo-typed-history",
    "Typed rules, by release",
    "eslint.shared-typed.mjs",
  ],
])
  suites.push({
    ...large,
    id,
    title,
    history: true,
    description:
      "The first release of each minor version from npm, and this build, on the same 1,000 projects, machine and Node.js.",
    config: `bench/large-repo.mjs: ${config}`,
    scenarios: [
      ...releases.map(release),
      {
        id: "current",
        name: "This build",
        description: "lintrs built from this commit, --concurrency auto",
        command: join(native, "bin/lintrs"),
        env: inProcess(join(native, "lib/liblintrs.node")),
      },
    ].map(scenario => ({ ...scenario, args: inPackages(config, ...auto) })),
  });
// Without --suite, the date-fns suites; large suites need their own setup.
const selected = suite =>
  values.suite === undefined ? !suite.large : values.suite.includes(suite.id);
for (const id of values.suite ?? [])
  if (!suites.some(suite => suite.id === id))
    throw new Error(`Unknown suite: ${id}`);
for (const suite of suites.filter(selected))
  if (suite.cwd && !existsSync(suite.cwd))
    throw new Error(
      `Run \`node bench/setup.mjs ${suite.setup ?? "--n8n"}\` first`,
    );
if (!existsSync(oxlint)) throw new Error("Run `node bench/setup.mjs` first");
// With --suite, keep the other suites already in --out.
const merged = ran => {
  if (values.suite === undefined || !existsSync(values.out)) return ran;
  const previous = JSON.parse(readFileSync(values.out, "utf8")).suites;
  return [
    ...previous.map(old => ran.find(suite => suite.id === old.id) ?? old),
    ...ran.filter(suite => !previous.some(old => old.id === suite.id)),
  ];
};

const pkg = name =>
  JSON.parse(
    readFileSync(join(repo, "node_modules", name, "package.json"), "utf8"),
  ).version;
const git = (dir, ...args) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
const sources = [
  "host",
  "src",
  "crates",
  "lintrs-node",
  "vendor",
  "Cargo.toml",
  "Cargo.lock",
];
// The last commit that changed what runs, not the harness or the docs.
const lintrsVersion = () =>
  `${git(repo, "log", "-1", "--format=%h", "--", ...sources)}${git(repo, "status", "--porcelain", "--", ...sources) ? "+working-tree" : ""}`;
const dateFns = () => ({
  repo: "https://github.com/date-fns/date-fns",
  ref: "v4.1.0",
  commit: git(target, "rev-parse", "HEAD"),
});
const out = {
  generatedAt: new Date().toISOString(),
  machine: {
    cpu: os.cpus()[0].model,
    cores: os.cpus().length,
    memoryGB: Math.round(os.totalmem() / 2 ** 30),
    os: `${os.type()} ${os.release()} ${os.arch()}`,
  },
  versions: {
    node: execFileSync(join(node24, "node"), ["-v"], {
      encoding: "utf8",
    }).trim(),
    lintrs: lintrsVersion(),
    eslint: pkg("eslint"),
    "typescript-eslint": pkg("typescript-eslint"),
    typescript: pkg("typescript"),
    // The oxlint JS plugin runtime lintrs vendors (vendor/oxlint-runtime).
    "oxlint runtime": JSON.parse(
      readFileSync(
        join(repo, "vendor/oxlint-runtime/build/upstream.json"),
        "utf8",
      ),
    ).tag,
    tsrs: "c21a36ef",
    // The oxlint compared against, separate from the one lintrs runs on.
    ...Object.fromEntries(
      ["oxlint", "@oxlint/migrate", "oxlint-tsgolint"].map(name => [
        `${name} (compared)`,
        JSON.parse(readFileSync(join(oxlintDir, name, "package.json"), "utf8"))
          .version,
      ]),
    ),
  },
  target: dateFns(),
  method: {
    runs,
    warmups: 1,
    interleaved: true,
    timer: `/usr/bin/time ${timerArgs().join(" ")} (wall, user/system CPU, maximum resident set size)`,
    cpuPressure:
      "Linux cgroup mount-root CPU PSI deltas when readable; includes other processes in that cgroup",
    cache:
      "ESLint --cache off; lintrs's Rust rule library prebuilt in its cache before timing",
  },
  suites: merged(suites.filter(selected).map(runSuite)),
};
writeFileSync(values.out, JSON.stringify(out, null, 2) + "\n");
for (const suite of out.suites)
  console.log(
    suite.id,
    JSON.stringify(
      suite.scenarios.map(s =>
        s.unsupported !== undefined
          ? [s.id, "unsupported"]
          : [
              s.id,
              s.wallMs.median,
              s.wallMs.min,
              s.wallMs.max,
              s.cpuMs.median,
              s.cpuPercent.median,
              s.involuntaryContextSwitches.median,
              s.voluntaryContextSwitches.median,
              Math.round(s.peakMemoryMB.median),
              s.messages,
            ],
      ),
    ),
    JSON.stringify(suite.parity),
  );
