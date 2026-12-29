// `--concurrency <n|auto|off>` and `--max-concurrency <n>`
// end-to-end through the built lintrs binary: parallel runs must produce
// byte-identical diagnostics to `off`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { binary } from "./test-support/fixture.mjs";
import { temporaryDirectory } from "./test-support/temporary.mjs";

import { tsrsSdkRoot } from "./type-services/sdk.mjs";

import {
  autoMemoryBudget,
  checkStolenOutcomes,
  eagerEstimateLimit,
  memoryLimit,
  parseAutoMemoryLimit,
  projectedMemory,
  seedSmallestFirst,
  startingThreads,
  threadsThatFit,
  threadsToKeep,
  workerCount,
} from "./parallel.mjs";
import { countProjectFiles } from "./type-services.mjs";

test("parallel selection evaluates each file configuration once and tolerates empty slices", t => {
  // Resolved: lintrs reports paths against its working directory, which the
  // OS resolves (macOS's temporary directory sits behind /var -> /private/var).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lintrs-selection-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const trace = join(dir, "selection.log");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import {appendFileSync} from 'node:fs';
import {threadId} from 'node:worker_threads';
export default [{files:[file=>{appendFileSync(${JSON.stringify(trace)},threadId+':'+file+'\\n'); return file.endsWith('/c.ts');}],rules:{'no-debugger':'error'}}];`,
  );
  for (const file of ["a.ts", "b.ts", "c.ts", "d.ts"])
    writeFileSync(join(dir, file), "debugger;");
  const lint = flags =>
    spawnSync(
      binary,
      [
        "-f",
        "json",
        "--concurrency",
        "4",
        ...flags,
        "a.ts",
        "b.ts",
        "c.ts",
        "d.ts",
      ],
      {
        cwd: dir,
        env: process.env,
        encoding: "utf8",
      },
    );
  // As in ESLint, explicit files no config applies to get a warning each,
  // which the main thread decides from their configs.
  const warned = lint([]);
  assert.equal(warned.status, 1, warned.stderr);
  assert.deepEqual(
    JSON.parse(warned.stdout).map(file => [
      file.filePath,
      file.messages[0].ruleId,
      file.warningCount,
    ]),
    [
      [join(dir, "a.ts"), null, 1],
      [join(dir, "b.ts"), null, 1],
      [join(dir, "c.ts"), "no-debugger", 0],
      [join(dir, "d.ts"), null, 1],
    ],
  );
  // Without those warnings the workers alone select their files.
  rmSync(trace);
  const result = lint(["--no-warn-ignored"]);
  assert.equal(result.status, 1, result.stderr);
  const files = JSON.parse(result.stdout);
  assert.deepEqual(
    files.map(file => file.filePath),
    [join(dir, "c.ts")],
  );
  assert.equal(files[0].messages[0].ruleId, "no-debugger");
  // Each file once: the main thread selects the first slice itself, and
  // never the workers' files.
  const evaluations = readFileSync(trace, "utf8").trim().split("\n");
  assert.equal(evaluations.length, 4, evaluations.join("\n"));
  const byFile = new Map(
    evaluations.map(line => [
      line.slice(line.indexOf(":") + 1),
      line.slice(0, line.indexOf(":")),
    ]),
  );
  assert.equal(byFile.size, 4, evaluations.join("\n"));
  assert.equal(byFile.get(join(dir, "a.ts")), "0", evaluations.join("\n"));
  for (const file of ["b.ts", "c.ts", "d.ts"])
    assert.notEqual(byFile.get(join(dir, file)), "0", evaluations.join("\n"));
});

const root = resolve(import.meta.dirname, "..");
const nativeBin = join(root, "target/lintrs-native/bin/lintrs");
const nativeBinding = join(root, "target/lintrs-native/lib/liblintrs.node");
const haveNative = existsSync(nativeBin) && existsSync(nativeBinding);
const skipNative =
  !haveNative && process.env.CI === undefined ? "native build missing" : false;

const sdk = haveNative ? tsrsSdkRoot(root) : undefined;

test("parallel runs never read files their config ignores", t => {
  // ESLint never opens an ignored file; the inline-comment scan must not
  // either, or an unreadable (here: not UTF-8) ignored file fails the run.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lintrs-ignored-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `export default [{ignores:["**/*.min.js"]},{files:["**/*.js"],rules:{"no-debugger":"error"}}];`,
  );
  mkdirSync(join(dir, "src"));
  for (const file of ["a.js", "b.js", "c.js", "d.js"])
    writeFileSync(
      join(dir, "src", file),
      "/* eslint no-debugger: 1 */\ndebugger;\n",
    );
  writeFileSync(
    join(dir, "src", "legacy.min.js"),
    Buffer.from([0x76, 0x61, 0x72, 0x20, 0x78, 0x3d, 0x22, 0xe9, 0x22, 0x3b]),
  );
  const run = concurrency =>
    spawnSync(binary, ["-f", "json", "--concurrency", concurrency, "src"], {
      cwd: dir,
      env: process.env,
      encoding: "utf8",
    });
  const serial = run("off");
  const parallel = run("2");
  assert.equal(serial.status, 0, serial.stderr);
  assert.equal(parallel.status, 0, parallel.stderr);
  assert.equal(parallel.stdout, serial.stdout);
  const files = JSON.parse(parallel.stdout);
  assert.deepEqual(
    files.map(file => file.filePath),
    ["a.js", "b.js", "c.js", "d.js"].map(file => join(dir, "src", file)),
  );
  // The inline comment applied: warnings, not errors.
  for (const file of files) assert.equal(file.messages[0].severity, 1);
});

test("workerCount follows ESLint's heuristic, lowered by maxConcurrency", () => {
  // Unbounded `auto` (default cpus / 2 cap).
  assert.equal(workerCount(0, "auto", 8), 1);
  assert.equal(workerCount(1, "auto", 8), 1);
  assert.equal(workerCount(50, "auto", 8), 1);
  assert.equal(workerCount(51, "auto", 8), 2);
  assert.equal(workerCount(101, "auto", 8), 3);
  assert.equal(workerCount(500, "auto", 8), 4); // capped at cpus / 2
  assert.equal(workerCount(1000, "auto", 4), 2);
  assert.equal(workerCount(1000, "auto", 1), 1);

  // `off` always stays single-threaded.
  assert.equal(workerCount(10, "off", 8), 1);
  assert.equal(workerCount(1000, "off", 14, 4), 1);

  // Explicit integer concurrency.
  assert.equal(workerCount(10, 3, 8), 3);
  assert.equal(workerCount(2, 5, 8), 2); // never more workers than files
  assert.equal(workerCount(10, 4, 2), 4); // explicit count without maxConcurrency
  assert.equal(workerCount(10, 4, 8, 2), 2); // clamped by maxConcurrency
  assert.equal(workerCount(10, 2, 8, 4), 2);
  assert.equal(workerCount(1, 4, 8, 2), 1);

  // `maxConcurrency` only ever lowers ESLint's result.
  assert.equal(workerCount(10, "auto", 14, 4), 1);
  assert.equal(workerCount(75, "auto", 14, 4), 2);
  assert.equal(workerCount(1000, "auto", 14, 4), 4);
  assert.equal(workerCount(1000, "auto", 14, 16), 7); // never above cpus / 2
  assert.equal(workerCount(1000, "auto", 4, 8), 2);
  assert.equal(workerCount(1000, "auto", 14, 1), 1);
});

test("eagerEstimateLimit bounds pre-config walks to the worker cap", () => {
  assert.equal(eagerEstimateLimit("off", 14), 0);
  assert.equal(eagerEstimateLimit("auto", 14), 350);
  assert.equal(eagerEstimateLimit("auto", 1), 0);
  assert.equal(eagerEstimateLimit("auto", 14, 16), 350); // a bound never raises it
  assert.equal(eagerEstimateLimit("auto", 14, 2), 100);
  assert.equal(eagerEstimateLimit("auto", 14, 4), 200);
  assert.equal(eagerEstimateLimit("auto", 14, 1), 0);
  assert.equal(eagerEstimateLimit(4, 14), 4);
  assert.equal(eagerEstimateLimit(4, 14, 2), 2);
  assert.equal(eagerEstimateLimit(1, 14), 0);
});

test("memoryLimit uses a container's limit only when it is below the machine's memory", () => {
  const GB = 2 ** 30;
  assert.equal(memoryLimit(24 * GB, 0), 24 * GB); // no cgroup limit
  assert.equal(memoryLimit(24 * GB, 4 * GB), 4 * GB);
  assert.equal(memoryLimit(24 * GB, 64 * GB), 24 * GB);
  assert.equal(memoryLimit(24 * GB, undefined), 24 * GB);
});

test("LINTRS_AUTO_MEMORY_LIMIT takes megabytes, 0 for no limit, or nothing for the default", () => {
  assert.equal(parseAutoMemoryLimit(undefined), undefined);
  assert.equal(parseAutoMemoryLimit(""), undefined);
  assert.equal(parseAutoMemoryLimit("4096"), 4096);
  assert.equal(parseAutoMemoryLimit("0"), 0);
  for (const value of ["-1", "1.5", "4G", "lots"])
    assert.throws(() => parseAutoMemoryLimit(value), {
      message: `LINTRS_AUTO_MEMORY_LIMIT: expected megabytes, or 0 for no limit, found \`${value}\``,
    });
});

test("autoMemoryBudget is 60% of the memory limit", () => {
  const GB = 2 ** 30;
  assert.equal(autoMemoryBudget(24 * GB), 14745);
  assert.equal(autoMemoryBudget(4 * GB), 2457);
});

test("two threads start at once under a memory budget", () => {
  assert.equal(startingThreads(7, {}), 2);
  assert.equal(startingThreads(2, {}), 2);
  assert.equal(startingThreads(1, {}), 1);
  assert.equal(startingThreads(7, undefined), 7); // no budget: all of them
});

test("seedSmallestFirst moves the smallest files to the front, keeping the rest in order", () => {
  const files = ["a", "b", "c", "d", "e"];
  const sizes = Int32Array.from([50, 40, 30, 20, 10]);
  seedSmallestFirst(files, sizes, 2);
  assert.deepEqual(files, ["d", "e", "a", "b", "c"]);
  assert.deepEqual([...sizes], [20, 10, 50, 40, 30]);
  const few = ["a"];
  const fewSizes = Int32Array.from([1]);
  seedSmallestFirst(few, fewSizes, 2);
  assert.deepEqual(few, ["a"]);
  assert.deepEqual([...fewSizes], [1]);
});

test("threadsThatFit sizes every thread at twice the largest heap", () => {
  // 1900 MB is not the heaps'; 9000 MB (90% of the budget) leaves 7100 MB,
  // room for three threads of 2 * 1100 MB.
  assert.equal(threadsThatFit(4000, [1000, 1100, 0, 0], 10000), 3);
  assert.equal(threadsThatFit(2400, [100, 100, 0, 0], 10000), 34);
  // At least the main thread.
  assert.equal(threadsThatFit(12000, [5000, 0], 10000), 1);
});

test("threadsToKeep stops the highest threads until the process fits under its budget", () => {
  const keep = (used, heaps, allowed, budget, heapPeak) =>
    threadsToKeep(
      projectedMemory(used, heaps, allowed, heapPeak),
      heaps,
      allowed,
      budget,
    );
  const heaps = [1000, 1000, 1000, 1000];
  // Under the budget: every thread goes on.
  assert.equal(keep(9000, heaps, 4, 10000), 4);
  assert.equal(keep(10000, heaps, 4, 10000), 4);
  // Over it: stop threads until what is left is at most 90% of the budget.
  assert.equal(keep(10500, heaps, 4, 10000), 2);
  assert.equal(keep(9500, [500, 400, 300, 1200], 4, 9000), 2);
  // The main thread never stops.
  assert.equal(keep(50000, heaps, 4, 10000), 1);
  assert.equal(keep(50000, [1000], 1, 10000), 1);
  // Threads already stopping count as freed, so they stop no more threads.
  assert.equal(keep(10500, heaps, 3, 10000), 3);
  assert.equal(keep(11500, [1000, 1000, 2000, 1000], 3, 10000), 2);
  // A thread that exited reports no heap.
  assert.equal(keep(10500, [1000, 1000, 2000, 0], 3, 10000), 2);
  // V8 keeps the pages heaps gave back for the heaps to reuse: memory under
  // the heaps' peak total is free for them.
  assert.equal(keep(10500, [1000, 1000, 0, 0], 2, 10000, 4000), 2);
  assert.equal(keep(10500, [1000, 1000, 0, 0], 2, 10000, 2400), 1);
  assert.equal(keep(10500, [1000, 1000, 1000, 1000], 4, 10000, 3000), 2);
});

test("--concurrency auto starts and stops workers by its memory budget with output identical to off", t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lintrs-auto-memory-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const trace = join(dir, "files.log");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import {appendFileSync} from 'node:fs';
import {threadId} from 'node:worker_threads';
const trace = {create(context) {
  appendFileSync(${JSON.stringify(trace)}, threadId + '\\n');
  return {};
}};
export default [{files:['src/**/*.ts'], plugins:{t:{rules:{trace}}}, rules:{'t/trace':'error','no-debugger':'error'}}];
`,
  );
  mkdirSync(join(dir, "src"));
  const fileCount = 200;
  for (let i = 0; i < fileCount; i += 1)
    writeFileSync(
      join(dir, "src", `f${String(i).padStart(3, "0")}.ts`),
      i % 10 === 0 ? "debugger;\n" : `export const v${i} = ${i};\n`,
    );
  const run = (args, extraEnv = {}) => {
    rmSync(trace, { force: true });
    const result = spawnSync(binary, ["-f", "json", ...args, "src"], {
      cwd: dir,
      env: {
        ...process.env,
        NODE_DISABLE_COMPILE_CACHE: "1",
        LINTRS_MAX_CONCURRENCY: undefined,
        LINTRS_AUTO_MEMORY_LIMIT: undefined,
        ...extraEnv,
      },
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const perThread = new Map();
    const lines = existsSync(trace) ? readFileSync(trace, "utf8") : "";
    for (const thread of lines.trim().split("\n").filter(Boolean))
      perThread.set(thread, (perThread.get(thread) ?? 0) + 1);
    return { result, perThread };
  };

  const baseline = run(["--concurrency", "off"]);
  assert.equal(baseline.result.status, 1, baseline.result.stderr);
  const auto = ["--concurrency", "auto", "--max-concurrency", "4"];
  const workers = workerCount(fileCount, "auto", availableParallelism(), 4);
  // A 1 MB budget is always exceeded: the first worker lints only the one
  // file it starts with, the others never start, and the main thread lints
  // everything else.
  const starved = run(auto, { LINTRS_AUTO_MEMORY_LIMIT: "1" });
  assert.equal(starved.result.status, 1, starved.result.stderr);
  assert.equal(starved.result.stdout, baseline.result.stdout);
  const started = startingThreads(workers, {});
  assert.equal(starved.perThread.size, started);
  for (const [thread, files] of starved.perThread)
    assert.equal(
      files,
      thread === "0" ? fileCount - (started - 1) : 1,
      `thread ${thread}`,
    );
  // A budget that fits every thread.
  const roomy = run(auto, { LINTRS_AUTO_MEMORY_LIMIT: "1000000" });
  assert.equal(roomy.result.status, 1, roomy.result.stderr);
  assert.equal(roomy.result.stdout, baseline.result.stdout);
  // An explicit count ignores the budget, and 0 turns it off.
  for (const [args, env] of [
    [["--concurrency", String(workers)], { LINTRS_AUTO_MEMORY_LIMIT: "1" }],
    [auto, { LINTRS_AUTO_MEMORY_LIMIT: "0" }],
  ]) {
    const { result } = run(args, env);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, baseline.result.stdout);
  }
  const invalid = run(auto, { LINTRS_AUTO_MEMORY_LIMIT: "4G" });
  assert.equal(invalid.result.status, 2);
  assert.match(
    invalid.result.stderr,
    /LINTRS_AUTO_MEMORY_LIMIT: expected megabytes, or 0 for no limit, found `4G`/u,
  );
});

test("bounded --concurrency auto stays single-threaded on small packages without eager workers", t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lintrs-auto-small-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cache = temporaryDirectory("lintrs-cache-");
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const trace = join(dir, "threads.log");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import {appendFileSync} from 'node:fs';
import {threadId} from 'node:worker_threads';
appendFileSync(${JSON.stringify(trace)}, threadId + '\\n');
export default [{files:['src/**/*.ts'], rules:{'no-debugger':'error'}}];
`,
  );
  mkdirSync(join(dir, "src"));
  for (let i = 0; i < 12; i += 1) {
    writeFileSync(
      join(dir, "src", `f${i}.ts`),
      i % 3 === 0 ? "debugger;\n" : `export const v${i} = ${i};\n`,
    );
  }

  const run = (args, extraEnv = {}) => {
    rmSync(trace, { force: true });
    const result = spawnSync(binary, ["-f", "json", ...args, "src"], {
      cwd: dir,
      env: {
        ...process.env,
        LINTRS_CACHE_DIR: cache,
        LINTRS_MAX_CONCURRENCY: undefined,
        ...extraEnv,
      },
      encoding: "utf8",
    });
    const threads = readFileSync(trace, "utf8").trim().split("\n");
    return { result, threads };
  };

  const baseline = run(["--concurrency", "off"]);
  assert.equal(baseline.result.status, 1, baseline.result.stderr);
  assert.deepEqual(baseline.threads, ["0"]);

  // Warm the compile cache on the first run, then re-run so
  // `canEagerSpawn()` is true; also verify with compile cache disabled.
  const bounded = ["--concurrency", "auto", "--max-concurrency", "4"];
  for (const [args, extraEnv, label] of [
    [bounded, {}, "cold auto + --max-concurrency 4"],
    [bounded, {}, "warm auto + --max-concurrency 4"],
    [
      bounded,
      { NODE_DISABLE_COMPILE_CACHE: "1" },
      "uncached auto + --max-concurrency 4",
    ],
    [
      ["--concurrency", "auto"],
      { NODE_DISABLE_COMPILE_CACHE: "1", LINTRS_MAX_CONCURRENCY: "4" },
      "auto + LINTRS_MAX_CONCURRENCY=4",
    ],
  ]) {
    const { result, threads } = run(args, extraEnv);
    assert.equal(result.status, 1, `${label}: ${result.stderr}`);
    assert.equal(result.stdout, baseline.result.stdout, label);
    assert.deepEqual(
      threads,
      ["0"],
      `${label} must spawn zero workers (saw threads: ${threads.join(",")})`,
    );
  }
});

test("--max-concurrency and LINTRS_MAX_CONCURRENCY bound parallelism on >50 files", t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lintrs-auto-bounded-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const trace = join(dir, "threads.log");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import {appendFileSync} from 'node:fs';
import {threadId} from 'node:worker_threads';
appendFileSync(${JSON.stringify(trace)}, threadId + '\\n');
export default [{files:['src/**/*.ts'], rules:{'no-debugger':'error'}}];
`,
  );
  mkdirSync(join(dir, "src"));
  const fileCount = 120;
  for (let i = 0; i < fileCount; i += 1) {
    writeFileSync(
      join(dir, "src", `f${String(i).padStart(3, "0")}.ts`),
      i % 10 === 0 ? "debugger;\n" : `export const v${i} = ${i};\n`,
    );
  }
  for (const name of ["Zeta", "alpha"]) {
    writeFileSync(join(dir, "src", `${name}.ts`), "debugger;\n");
  }
  const totalFiles = fileCount + 2;
  const cpus = availableParallelism();

  const run = (args, extraEnv = {}) => {
    rmSync(trace, { force: true });
    const result = spawnSync(binary, ["-f", "json", ...args, "src"], {
      cwd: dir,
      env: {
        ...process.env,
        NODE_DISABLE_COMPILE_CACHE: "1",
        LINTRS_MAX_CONCURRENCY: undefined,
        ...extraEnv,
      },
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const threads = readFileSync(trace, "utf8").trim().split("\n");
    return { result, threads };
  };

  const baseline = run(["--concurrency", "off"]);
  assert.equal(baseline.result.status, 1, baseline.result.stderr);
  assert.deepEqual(baseline.threads, ["0"]);
  const baselineJson = JSON.parse(baseline.result.stdout);
  assert.equal(baselineJson.length, totalFiles);

  const cases = [
    {
      label: "auto + --max-concurrency 1 stays single-threaded",
      args: ["--concurrency", "auto", "--max-concurrency", "1"],
      env: {},
      expectedWorkers: 1,
    },
    {
      label: "auto + --max-concurrency 2",
      args: ["--concurrency", "auto", "--max-concurrency", "2"],
      env: {},
      expectedWorkers: workerCount(totalFiles, "auto", cpus, 2),
    },
    {
      label: "auto + LINTRS_MAX_CONCURRENCY=2",
      args: ["--concurrency", "auto"],
      env: { LINTRS_MAX_CONCURRENCY: "2" },
      expectedWorkers: workerCount(totalFiles, "auto", cpus, 2),
    },
    {
      label: "explicit 4 + --max-concurrency 2 clamps to 2",
      args: ["--concurrency", "4", "--max-concurrency", "2"],
      env: {},
      expectedWorkers: 2,
    },
    {
      label: "--max-concurrency overrides LINTRS_MAX_CONCURRENCY",
      args: ["--concurrency", "auto", "--max-concurrency", "3"],
      env: { LINTRS_MAX_CONCURRENCY: "1" },
      expectedWorkers: workerCount(totalFiles, "auto", cpus, 3),
    },
    {
      label: "empty LINTRS_MAX_CONCURRENCY is ignored",
      args: ["--concurrency", "2"],
      env: { LINTRS_MAX_CONCURRENCY: "" },
      expectedWorkers: 2,
    },
  ];

  for (const { label, args, env, expectedWorkers } of cases) {
    const { result, threads } = run(args, env);
    assert.equal(result.status, 1, `${label}: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), baselineJson, label);
    const uniqueThreads = new Set(threads);
    assert.equal(
      uniqueThreads.size,
      expectedWorkers,
      `${label}: expected ${expectedWorkers} thread(s), got ${threads.join(",")}`,
    );
    assert.ok(uniqueThreads.has("0"), `${label}: main thread must participate`);
  }
});

test("invalid --concurrency and --max-concurrency flags fail cleanly", t => {
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), "lintrs-invalid-flags-")),
  );
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "eslint.config.mjs"), "export default [];\n");
  writeFileSync(join(dir, "a.ts"), "export const x = 1;\n");

  const runBin = (args, extraEnv = {}) =>
    spawnSync(binary, [...args, "a.ts"], {
      cwd: dir,
      env: {
        ...process.env,
        LINTRS_MAX_CONCURRENCY: undefined,
        ...extraEnv,
      },
      encoding: "utf8",
    });

  for (const value of ["0", "-1", "fast", "1.5", "auto:4"]) {
    const result = runBin(["--concurrency", value]);
    assert.equal(result.status, 2, `binary --concurrency ${value}`);
    assert.match(result.stderr, /concurrency/iu);
  }

  for (const value of ["0", "-1", "abc", "1.5", "9007199254740993"]) {
    const result = runBin(["--max-concurrency", value]);
    assert.equal(result.status, 2, `binary --max-concurrency ${value}`);
    assert.match(result.stderr, /max-concurrency/iu);
  }

  for (const value of ["0", "-1", "abc"]) {
    const result = runBin(["--concurrency", "auto"], {
      LINTRS_MAX_CONCURRENCY: value,
    });
    assert.equal(result.status, 2, `binary LINTRS_MAX_CONCURRENCY=${value}`);
    assert.match(result.stderr, /LINTRS_MAX_CONCURRENCY/u);
  }

  // The bound only applies to lint runs: --print-config ignores it.
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  const printed = spawnSync(binary, ["--print-config", "a.ts"], {
    cwd: dir,
    env: { ...process.env, LINTRS_MAX_CONCURRENCY: "0" },
    encoding: "utf8",
  });
  assert.equal(printed.status, 0, printed.stderr);

  // Also verify host/cli.mjs directly rejects invalid values.
  const cliPath = join(root, "host/cli.mjs");
  const runHost = (args, extraEnv = {}) =>
    spawnSync(
      process.execPath,
      [cliPath, "--config", join(dir, "eslint.config.mjs"), ...args, "a.ts"],
      {
        cwd: dir,
        env: {
          ...process.env,
          LINTRS_BINARY: binary,
          LINTRS_MAX_CONCURRENCY: undefined,
          ...extraEnv,
        },
        encoding: "utf8",
      },
    );

  for (const value of ["auto:4", "0", "-1", "1.5"]) {
    const result = runHost(["--concurrency", value]);
    assert.equal(result.status, 2, `host --concurrency ${value}`);
    assert.match(result.stderr, /--concurrency/u);
  }

  for (const value of ["0", "-1", "abc"]) {
    const result = runHost(["--max-concurrency", value]);
    assert.equal(result.status, 2, `host --max-concurrency ${value}`);
    assert.match(result.stderr, /--max-concurrency/u);
  }
});

test(
  "--concurrency produces identical diagnostics to off",
  { skip: skipNative },
  t => {
    const dir = mkdtempSync(join(tmpdir(), "lintrs-concurrency-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cache = temporaryDirectory("lintrs-cache-");
    t.after(() => rmSync(cache, { recursive: true, force: true }));
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    for (const entry of readdirSync(join(root, "node_modules"))) {
      if (entry.startsWith(".")) continue;
      try {
        symlinkSync(
          join(root, "node_modules", entry),
          join(dir, "node_modules", entry),
          "dir",
        );
      } catch {}
    }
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
        include: ["src/**/*.ts"],
      }),
    );
    mkdirSync(join(dir, "src"), { recursive: true });
    // Enough files that `auto` picks more than one worker, with types
    // flowing across file boundaries so slices need cross-file types.
    const count = 60;
    for (let i = 0; i < count; i += 1) {
      const next =
        i + 1 < count ? `import type { T${i + 1} } from "./f${i + 1}";\n` : "";
      const debug = i % 10 === 0 ? "debugger;\n" : "";
      writeFileSync(
        join(dir, "src", `f${i}.ts`),
        `${next}export type T${i} = ${i + 1 < count ? `T${i + 1} | ` : ""}string;
export const v${i}: T${i} = "x";
async function run${i}() { await v${i}; }
run${i}();
${debug}`,
      );
    }
    // Code-unit and locale order disagree here ("Zeta" < "alpha" by code
    // unit), so output order must not depend on --concurrency.
    for (const name of ["Zeta", "alpha"])
      writeFileSync(join(dir, "src", `${name}.ts`), "debugger;\n");
    writeFileSync(
      join(dir, "src", "ops.graphql"),
      `query GoodQuery { greeting }\nquery Bad { greeting }\n`,
    );
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      `import ts from 'typescript-eslint';
import graphql from '@graphql-eslint/eslint-plugin';
export default [
 { files: ['src/**/*.ts'], plugins: { '@typescript-eslint': ts.plugin },
   languageOptions: { parser: ts.parser, parserOptions: { projectService: true } },
   rules: { '@typescript-eslint/await-thenable': 'error', 'no-debugger': 'error' } },
 { files: ['src/**/*.graphql'], plugins: { '@graphql-eslint': graphql },
   languageOptions: { parser: graphql.parser, parserOptions: { schemaSdl: 'type Query { greeting: String }' } },
   rules: { '@graphql-eslint/require-operation-name-suffix': 'off' } },
];\n`,
    );

    const env = {
      ...process.env,
      LINTRS_TSRS_SDK: sdk,
      LINTRS_IN_PROCESS_BINDING: nativeBinding,
      LINTRS_TYPED_NATIVE: "1",
      LINTRS_CACHE_DIR: cache,
    };
    const run = args =>
      spawnSync(nativeBin, args, {
        cwd: dir,
        env,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });

    const off = run(["-f", "json", "src"]);
    assert.equal(off.status, 1, `${off.stderr}\n${off.stdout}`);
    const baseline = JSON.parse(off.stdout);
    assert.ok(baseline.length >= count);
    for (const value of ["2", "3", "+2", "auto"]) {
      const result = run(["-f", "json", "--concurrency", value, "src"]);
      assert.equal(result.status, 1, `concurrency ${value}: ${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stdout), baseline);
    }

    const quietOff = run(["-f", "json", "--quiet", "src"]);
    const quietParallel = run([
      "-f",
      "json",
      "--quiet",
      "--concurrency",
      "2",
      "src",
    ]);
    assert.equal(quietOff.status, quietParallel.status);
    assert.deepEqual(
      JSON.parse(quietParallel.stdout),
      JSON.parse(quietOff.stdout),
    );

    for (const value of ["0", "-1", "fast"]) {
      const invalid = run(["--concurrency", value, "src"]);
      assert.equal(invalid.status, 2, `value ${value}`);
      assert.match(invalid.stderr, /concurrency/iu);
    }
  },
);

test("work-stealing runs fail unless every file was claimed and linted", () => {
  const outcome = (claimed, count = claimed, extra = {}) => ({
    claimed,
    count,
    selectedCount: count,
    ...extra,
  });
  assert.equal(checkStolenOutcomes([outcome(3), outcome(2)], 5), 5);
  // A thread stopped early (abort flag set between batches): even with
  // matching counts, files nobody claimed were never linted.
  assert.throws(
    () =>
      checkStolenOutcomes([outcome(3), outcome(1, 1, { aborted: true })], 5),
    /stopped before linting every input file/u,
  );
  assert.throws(
    () => checkStolenOutcomes([outcome(3), outcome(1)], 5),
    /every input file exactly once/u,
  );
  assert.throws(
    () =>
      checkStolenOutcomes(
        [outcome(3), { claimed: 2, count: 1, selectedCount: 2 }],
        5,
      ),
    /every input file exactly once/u,
  );
});

test("project file counts follow each file's tsconfig project", t => {
  const dir = mkdtempSync(join(tmpdir(), "lintrs-project-counts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = [];
  for (const project of ["a", "b"]) {
    mkdirSync(join(dir, project, "nested"), { recursive: true });
    writeFileSync(join(dir, project, "tsconfig.json"), "{}");
    for (const name of ["one.ts", "nested/two.ts"])
      files.push(join(dir, project, name));
  }
  files.push(join(dir, "untyped.js"));
  const typed = {
    languageOptions: { parserOptions: { projectService: true } },
  };
  const configs = {
    getConfig: file => (file.endsWith(".js") ? { languageOptions: {} } : typed),
  };
  assert.deepEqual(Object.fromEntries(countProjectFiles(files, configs, dir)), {
    [join(dir, "a", "tsconfig.json")]: 2,
    [join(dir, "b", "tsconfig.json")]: 2,
  });
});

test(
  "--concurrency matches off across projects and untyped files",
  { skip: skipNative },
  t => {
    // Two tsconfig projects and untyped JavaScript: threads claim files of
    // every kind in size order, open both projects, and release each once
    // no thread has files of it left.
    const dir = mkdtempSync(join(tmpdir(), "lintrs-concurrency-projects-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cache = temporaryDirectory("lintrs-cache-");
    t.after(() => rmSync(cache, { recursive: true, force: true }));
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    for (const entry of readdirSync(join(root, "node_modules"))) {
      if (entry.startsWith(".")) continue;
      try {
        symlinkSync(
          join(root, "node_modules", entry),
          join(dir, "node_modules", entry),
          "dir",
        );
      } catch {}
    }
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ type: "commonjs" }),
    );
    for (const project of ["one", "two"]) {
      mkdirSync(join(dir, project), { recursive: true });
      writeFileSync(
        join(dir, project, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            target: "es2022",
            skipLibCheck: true,
          },
          include: ["*.ts"],
        }),
      );
      for (let i = 0; i < 12; i += 1)
        writeFileSync(
          join(dir, project, `f${i}.ts`),
          `export const v${i} = Promise.resolve(${i});\n` +
            `${"// padding\n".repeat(i * 3)}async function run() { await v${i}; }\nrun();\n`,
        );
    }
    mkdirSync(join(dir, "plain"), { recursive: true });
    for (let i = 0; i < 12; i += 1)
      writeFileSync(join(dir, "plain", `p${i}.js`), "debugger;\n");
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      `import ts from 'typescript-eslint';
export default [
 { files: ['**/*.ts'], plugins: { '@typescript-eslint': ts.plugin },
   languageOptions: { parser: ts.parser, parserOptions: { projectService: true } },
   rules: { '@typescript-eslint/no-floating-promises': 'error' } },
 { files: ['**/*.js'], rules: { 'no-debugger': 'error' } },
];\n`,
    );
    const env = {
      ...process.env,
      LINTRS_TSRS_SDK: sdk,
      LINTRS_IN_PROCESS_BINDING: nativeBinding,
      LINTRS_TYPED_NATIVE: "1",
      LINTRS_CACHE_DIR: cache,
    };
    const run = args =>
      spawnSync(nativeBin, args, {
        cwd: dir,
        env,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
    const off = run(["-f", "json", "one", "two", "plain"]);
    assert.equal(off.status, 1, `${off.stderr}\n${off.stdout}`);
    const baseline = JSON.parse(off.stdout);
    assert.equal(baseline.length, 36);
    for (const value of ["2", "3"]) {
      const result = run([
        "-f",
        "json",
        "--concurrency",
        value,
        "one",
        "two",
        "plain",
      ]);
      assert.equal(result.status, 1, `concurrency ${value}: ${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stdout), baseline);
    }
  },
);

test("a worker whose config evaluates to other entries matches its own files", t => {
  const dir = temporaryDirectory("lintrs-worker-config-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import {isMainThread} from 'node:worker_threads';
export default [
  ...(isMainThread ? [] : [{files: ['**/*.none'], rules: {}}]),
  {files: ['**/*.js'], rules: {'no-debugger': 'error'}},
];\n`,
  );
  mkdirSync(join(dir, "src"));
  for (let i = 0; i < 120; i++)
    writeFileSync(join(dir, "src", `f${i}.js`), "debugger;\n");
  const result = spawnSync(
    binary,
    ["-f", "json", "--concurrency", "3", "src"],
    { cwd: dir, encoding: "utf8", maxBuffer: 1 << 26 },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout).map(file => file.messages.length),
    Array(120).fill(1),
  );
});
