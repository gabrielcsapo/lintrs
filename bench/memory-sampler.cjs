// Preloaded into every benchmark scenario (NODE_OPTIONS --require): samples
// the process's resident memory and the main thread's JavaScript heap every
// 100 ms and writes them to LINTRS_BENCH_MEMORY when the process exits, as
// { samples: [[milliseconds since start, rss bytes, heap used bytes], ...] }.
// ESLint and lintrs both run their lint work in this one process (the lintrs
// command is a launcher that starts it), so the samples cover it all:
// JavaScript, and for lintrs the Rust checker and native rules.
//
// With LINTRS_BENCH_FOOTPRINT=1 on macOS it also records the process's
// lifetime peak memory footprint (bench/footprint.py), which counts pages
// macOS has compressed or swapped out; resident memory leaves them out, so a
// large process on a busy machine reports less than it uses. /usr/bin/time
// reports a footprint only for the command it runs, the lintrs launcher. The
// query starts Python as the process exits, so the harness asks for it only
// on large suites, where it is a small share of the run.
const { isMainThread } = require("node:worker_threads");
const { writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { join } = require("node:path");

const out = process.env.LINTRS_BENCH_MEMORY;
if (isMainThread && out) {
  const start = performance.now();
  const samples = [];
  const sample = () => {
    const { rss, heapUsed } = process.memoryUsage();
    samples.push([Math.round(performance.now() - start), rss, heapUsed]);
  };
  sample();
  setInterval(sample, 100).unref();
  process.on("exit", () => {
    sample();
    let footprint;
    if (
      process.platform === "darwin" &&
      process.env.LINTRS_BENCH_FOOTPRINT === "1"
    )
      footprint = Number(
        execFileSync(
          "python3",
          [join(__dirname, "footprint.py"), String(process.pid)],
          { encoding: "utf8" },
        ).trim(),
      );
    writeFileSync(out, JSON.stringify({ samples, footprint }));
  });
}
