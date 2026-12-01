import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { parseTime, timerArgs } from "../../../bench/measure.mjs";
import { resolve } from "node:path";
const root = resolve(import.meta.dirname, "../../..");
const host = resolve(process.argv[2] ?? "host");
const output = process.argv[3] ?? "/tmp/lintrs-contention.json";
const samples = { solo: [], competing: [] };
const readOptional = path => {
  try {
    return readFileSync(path, "utf8").trim();
  } catch (error) {
    if (["ENOENT", "EACCES", "EPERM"].includes(error.code)) return undefined;
    throw error;
  }
};
let digest;
const pressure = () =>
  Object.fromEntries(
    readFileSync("/sys/fs/cgroup/cpu.pressure", "utf8")
      .trim()
      .split("\n")
      .map(line => [line.split(" ")[0], Number(/total=(\d+)/.exec(line)[1])]),
  );
for (let round = -1; round < 3; round++)
  for (const mode of round % 2 === 0
    ? ["competing", "solo"]
    : ["solo", "competing"]) {
    let load;
    try {
      if (mode === "competing")
        load = spawn(
          "taskset",
          [
            "-c",
            "0",
            process.execPath,
            "-e",
            "const end=Date.now()+45000; while(Date.now()<end) Math.sqrt(Math.random());",
          ],
          { stdio: "ignore" },
        );
      const start = pressure();
      const r = spawnSync(
        "taskset",
        [
          "-c",
          "0",
          "/usr/bin/time",
          ...timerArgs(),
          `${root}/target/lintrs-native/bin/lintrs`,
          "-c",
          "eslint.config.mjs",
          "-f",
          "json",
          "src",
        ],
        {
          cwd: `${root}/bench/.work/date-fns`,
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
          env: {
            ...process.env,
            LC_ALL: "C",
            LINTRS_HOST_DIR: host,
            LINTRS_IN_PROCESS_BINDING: `${root}/target/lintrs-native/lib/liblintrs.node`,
            LINTRS_TYPED_NATIVE: "1",
            LINTRS_TRUE_BULK: "1",
            LINTRS_CONTEXTUAL_BATCH: "1",
          },
        },
      );
      if (r.status !== 1) throw new Error(r.stderr.slice(-2000));
      const hash = createHash("sha256").update(r.stdout).digest("hex");
      digest ??= hash;
      if (hash !== digest) throw new Error("diagnostics changed");
      const end = pressure();
      const sample = {
        ...parseTime(r.stderr),
        cgroupSomePressureMs: (end.some - start.some) / 1000,
        cgroupFullPressureMs: (end.full - start.full) / 1000,
      };
      if (round >= 0) samples[mode].push(sample);
      console.log(round, mode, JSON.stringify(sample));
    } finally {
      load?.kill("SIGKILL");
    }
  }
writeFileSync(
  output,
  JSON.stringify(
    {
      affinity: "0",
      competingProcesses: 1,
      rounds: 3,
      warmups: 1,
      schedulerStatsEnabled: readOptional("/proc/sys/kernel/sched_schedstats"),
      cpuMax: readOptional("/sys/fs/cgroup/cpu.max"),
      cpuStat: readOptional("/sys/fs/cgroup/cpu.stat"),
      digest,
      samples,
    },
    null,
    2,
  ) + "\n",
);
