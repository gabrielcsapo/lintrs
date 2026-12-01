import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  parseTime,
  readCpuPressure,
  timerArgs,
} from "../../../bench/measure.mjs";

const [before, after, output, fixedHost = "host"] = process.argv.slice(2);
if (!before || !after || !output)
  throw new Error(
    "Usage: compare-lint.mjs <before-layout> <after-layout> <output.json> [fixed-host]",
  );
const root = resolve(import.meta.dirname, "../../..");
const layouts = { before: resolve(before), after: resolve(after) };
const runs = Number(process.env.RUNS ?? 5);
if (!Number.isSafeInteger(runs) || runs < 1)
  throw new Error("RUNS must be a positive integer");
const samples = { before: [], after: [] };
let expected;
for (let round = -1; round < runs; round++) {
  for (const variant of round % 2 === 0
    ? ["after", "before"]
    : ["before", "after"]) {
    const layout = layouts[variant];
    const pressure = readCpuPressure();
    const result = spawnSync(
      "/usr/bin/time",
      [
        ...timerArgs(),
        `${layout}/bin/lintrs`,
        "-c",
        "eslint.config.mjs",
        "-f",
        "json",
        "src",
      ],
      {
        cwd: resolve(root, "bench/.work/date-fns"),
        encoding: "utf8",
        maxBuffer: 128 * 1024 * 1024,
        env: {
          ...process.env,
          AI_AGENT: "",
          CLAUDECODE: "",
          CLAUDE_CODE: "",
          TIMING: "",
          LINTRS_TYPE_PROFILE: "",
          LC_ALL: "C",
          LINTRS_HOST_DIR: resolve(fixedHost),
          LINTRS_IN_PROCESS_BINDING: `${layout}/lib/liblintrs.node`,
          LINTRS_TYPED_NATIVE: "1",
          LINTRS_TRUE_BULK: "1",
          LINTRS_CONTEXTUAL_BATCH: "1",
        },
      },
    );
    const afterPressure = readCpuPressure();
    if (result.error) throw result.error;
    if (result.status !== 1) throw new Error(result.stderr.slice(-3000));
    const digest = createHash("sha256").update(result.stdout).digest("hex");
    expected ??= digest;
    if (digest !== expected)
      throw new Error(`Diagnostics differ: ${variant}, round ${round}`);
    const sample = {
      ...parseTime(result.stderr),
      ...(pressure && afterPressure
        ? {
            somePressureMs: (afterPressure.someUs - pressure.someUs) / 1000,
            fullPressureMs: (afterPressure.fullUs - pressure.fullUs) / 1000,
          }
        : {}),
    };
    if (round >= 0) samples[variant].push(sample);
    console.log(round, variant, JSON.stringify(sample));
  }
}
writeFileSync(
  output,
  JSON.stringify(
    {
      runs,
      warmups: 1,
      diagnosticSha256: expected,
      samples,
    },
    null,
    2,
  ) + "\n",
);
