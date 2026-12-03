// Preloaded into every benchmark scenario that runs in Node (NODE_OPTIONS
// --require): records the peak JavaScript heap of the process's main thread,
// sampled every 100 ms, to LINTRS_BENCH_HEAP when the process exits. ESLint
// and lintrs run their rules on that thread. Total memory across every process
// a scenario starts comes from bench/tree-memory.py.
const { isMainThread } = require("node:worker_threads");
const { writeFileSync } = require("node:fs");

const out = process.env.LINTRS_BENCH_HEAP;
if (isMainThread && out) {
  let peak = 0;
  const sample = () => {
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  };
  sample();
  setInterval(sample, 100).unref();
  process.on("exit", () => {
    sample();
    writeFileSync(out, JSON.stringify({ peak }));
  });
}
