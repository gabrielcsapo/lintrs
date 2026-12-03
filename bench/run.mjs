// lintrs benchmark: interleaved repeated runs per suite; wall time, peak RSS, parity vs ESLint.
import { spawnSync, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseTime, timerArgs, readCpuPressure } from "./measure.mjs";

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
        name: "lintrs",
        description: "lintrs CLI, as the npm package runs it",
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
        name: "lintrs (Rust rule)",
        description:
          "lintrs in-process running the rule written in Rust (library already built and cached)",
        command: join(native, "bin/lintrs"),
        args: lintrsArgs("eslint.calls-native.mjs"),
        env: nativeEnv,
      },
    ],
  },
];

// Every scenario samples its memory over the run (bench/memory-sampler.cjs).
const sampler = join(import.meta.dirname, "memory-sampler.cjs");
const memoryDir = mkdtempSync(join(os.tmpdir(), "lintrs-bench-memory-"));
process.on("exit", () => rmSync(memoryDir, { recursive: true, force: true }));
let memoryRuns = 0;
const MB = 1024 * 1024;

function once(s, cwd, large = false) {
  const pressureBefore = readCpuPressure();
  const memoryFile = join(memoryDir, `${memoryRuns++}.json`);
  const env = { ...baseEnv, ...s.env };
  const r = spawnSync("/usr/bin/time", [...timerArgs(), s.command, ...s.args], {
    cwd,
    env: {
      ...env,
      NODE_OPTIONS: [env.NODE_OPTIONS, `--require ${sampler}`]
        .filter(Boolean)
        .join(" "),
      LINTRS_BENCH_MEMORY: memoryFile,
      ...(large ? { LINTRS_BENCH_FOOTPRINT: "1" } : {}),
    },
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (r.error !== undefined) throw r.error;
  if (r.status !== 1)
    throw new Error(`${s.id} exited ${r.status}\n${r.stderr.slice(-2000)}`);
  const pressureAfter = readCpuPressure();
  const results = JSON.parse(r.stdout);
  // [ms, rss bytes, heap used bytes] rows, and on large suites on macOS the
  // lint process's own peak footprint (bench/memory-sampler.cjs).
  const { samples: memory, footprint } = JSON.parse(
    readFileSync(memoryFile, "utf8"),
  );
  const time = parseTime(r.stderr);
  return {
    ...time,
    // Peak memory: the footprint where recorded, else resident memory.
    peakMemoryMB: footprint === undefined ? time.peakRssMB : footprint / MB,
    peakHeapMB: Math.max(...memory.map(row => row[2])) / MB,
    memory,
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
// Memory over the run whose peak memory is the median: at most 120 points of
// [seconds, rss MB, JavaScript heap MB], each the largest in its time slice so
// peaks survive.
const timeline = runs => {
  const byPeak = [...runs].sort((a, b) => a.peakMemoryMB - b.peakMemoryMB);
  const { memory } = byPeak[Math.floor(byPeak.length / 2)];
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
      Math.round(Math.max(...rows.map(row => row[2])) / MB),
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
// file:line:column:rule -> that rule's messages there, sorted, so several
// messages at one position compare as a set instead of the last one winning.
const keyed = results => {
  const map = new Map();
  for (const f of results)
    for (const m of f.messages) {
      const key = `${f.filePath.replace(/.*\/src\//u, "")}:${m.line}:${m.column}:${m.ruleId}`;
      map.set(key, [...(map.get(key) ?? []), m.message]);
    }
  for (const [key, messages] of map) map.set(key, messages.sort().join("\n"));
  return map;
};

function runSuite(suite) {
  const cwd = suite.cwd ?? target;
  const suiteRuns = suite.runs ?? runs;
  const samples = Object.fromEntries(suite.scenarios.map(s => [s.id, []]));
  const outputs = {};
  for (const s of suite.scenarios) {
    const w = once(s, cwd, suite.large);
    outputs[s.id] = w.results;
    process.stderr.write(
      `${suite.id} warmup ${s.id} ${w.wallMs.toFixed(0)}ms\n`,
    );
  }
  for (let round = 0; round < suiteRuns; round++)
    for (let i = 0; i < suite.scenarios.length; i++) {
      const s = suite.scenarios[(i + round) % suite.scenarios.length];
      const r = once(s, cwd, suite.large);
      samples[s.id].push(r);
      process.stderr.write(
        `${suite.id} round ${round} ${s.id} ${r.wallMs.toFixed(0)}ms wall ${r.cpuMs.toFixed(0)}ms CPU ${r.peakMemoryMB.toFixed(0)}MB\n`,
      );
    }
  const [baseline, ...others] = suite.scenarios;
  const ref = keyed(outputs[baseline.id]);
  const parity = Object.fromEntries(
    others.map(s => {
      const other = keyed(outputs[s.id]);
      const differing = [...ref.keys()].filter(
        k => other.has(k) && other.get(k) !== ref.get(k),
      );
      return [
        s.id,
        {
          onlyBaseline: [...ref.keys()].filter(k => !other.has(k)).length,
          onlyThis: [...other.keys()].filter(k => !ref.has(k)).length,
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
    description: suite.description,
    config: suite.config,
    target: suite.target?.() ?? dateFns(),
    runs: suiteRuns,
    ...(suite.versions === undefined ? {} : { versions: suite.versions() }),
    baseline: baseline.id,
    files: outputs[baseline.id].length,
    scenarios: suite.scenarios.map(s => ({
      id: s.id,
      name: s.name,
      description: s.description,
      messages: samples[s.id][0].messages,
      wallMs: stats(samples[s.id].map(r => r.wallMs)),
      userMs: stats(samples[s.id].map(r => r.userMs)),
      systemMs: stats(samples[s.id].map(r => r.systemMs)),
      cpuMs: stats(samples[s.id].map(r => r.cpuMs)),
      cpuPercent: stats(
        samples[s.id].map(r => r.cpuPercent).filter(value => value !== null),
      ),
      involuntaryContextSwitches: stats(
        samples[s.id].map(r => r.involuntaryContextSwitches),
      ),
      voluntaryContextSwitches: stats(
        samples[s.id].map(r => r.voluntaryContextSwitches),
      ),
      peakRssMB: stats(samples[s.id].map(r => r.peakRssMB)),
      peakMemoryMB: stats(samples[s.id].map(r => r.peakMemoryMB)),
      peakHeapMB: stats(samples[s.id].map(r => r.peakHeapMB)),
      memoryTimeline: timeline(samples[s.id]),
      ...(samples[s.id].every(r => r.cpuPressure !== undefined)
        ? {
            cpuPressure: {
              someMs: stats(samples[s.id].map(r => r.cpuPressure.someMs)),
              fullMs: stats(samples[s.id].map(r => r.cpuPressure.fullMs)),
            },
          }
        : {}),
    })),
    parity,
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
      name: "lintrs",
      description: "lintrs CLI, as the npm package runs it, 16 GB heap limit",
      command: join(native, "bin/lintrs"),
      args: ["-f", "json", "src"],
      env: { ...inProcess(join(native, "lib/liblintrs.node")), ...largeHeap },
    },
    {
      id: "lintrs-native-cycle",
      name: "lintrs + native no-cycle",
      description:
        "lintrs in-process with import-x/no-cycle swapped for a benchmark-only Rust port (bench/rules/import-cycle; not shipped, library built before timing), 16 GB heap limit",
      command: join(native, "bin/lintrs"),
      args: ["-c", "eslint.lintrs-native-cycle.mjs", "-f", "json", "src"],
      env: { ...nativeEnv, ...largeHeap },
    },
  ],
});
// Without --suite, the date-fns suites; large suites need their own setup.
const selected = suite =>
  values.suite === undefined ? !suite.large : values.suite.includes(suite.id);
for (const id of values.suite ?? [])
  if (!suites.some(suite => suite.id === id))
    throw new Error(`Unknown suite: ${id}`);
if (suites.filter(selected).some(suite => suite.cwd && !existsSync(suite.cwd)))
  throw new Error("Run `node bench/setup.mjs --n8n` first");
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
    lintrs: `${git(repo, "rev-parse", "--short", "HEAD")}${git(repo, "status", "--porcelain") ? "+working-tree" : ""}`,
    eslint: pkg("eslint"),
    "typescript-eslint": pkg("typescript-eslint"),
    typescript: pkg("typescript"),
    oxlint: pkg("oxlint"),
    tsrs: "c21a36ef",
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
      suite.scenarios.map(s => [
        s.id,
        s.wallMs.median,
        s.wallMs.min,
        s.wallMs.max,
        s.cpuMs.median,
        s.cpuPercent.median,
        s.involuntaryContextSwitches.median,
        s.voluntaryContextSwitches.median,
        Math.round(s.peakRssMB.median),
        s.messages,
      ]),
    ),
    JSON.stringify(suite.parity),
  );
