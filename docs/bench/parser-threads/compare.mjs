import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseTime, timerArgs } from "../../../bench/measure.mjs";

const [before, after, output] = process.argv.slice(2);
if (!before || !after || !output)
  throw new Error(
    "Usage: node compare.mjs <before-host> <after-host> <output.json>",
  );
const root = resolve(import.meta.dirname, "../../..");
const native = resolve(
  process.env.NATIVE_LAYOUT ?? `${root}/target/lintrs-native`,
);
const rounds = Number(process.env.RUNS ?? 9);
if (!Number.isInteger(rounds) || rounds < 1)
  throw new Error("RUNS must be a positive integer");
const hosts = { base: resolve(before), candidate: resolve(after) };
const samples = { base: [], candidate: [] };
let expected;
for (let round = -1; round < rounds; round++) {
  for (const variant of round % 2 === 0
    ? ["candidate", "base"]
    : ["base", "candidate"]) {
    const result = spawnSync(
      "/usr/bin/time",
      [
        ...timerArgs(),
        `${native}/bin/lintrs`,
        "-c",
        process.env.BENCH_CONFIG ?? "eslint.config.mjs",
        "-f",
        "json",
        "src",
      ],
      {
        cwd: `${root}/bench/.work/date-fns`,
        encoding: "utf8",
        maxBuffer: 512 * 1024 * 1024,
        env: {
          ...process.env,
          LINTRS_OXLINT_THREADS: undefined,
          LC_ALL: "C",
          LINTRS_HOST_DIR: hosts[variant],
          LINTRS_IN_PROCESS_BINDING: `${native}/lib/liblintrs.node`,
          LINTRS_TYPED_NATIVE: "1",
          LINTRS_TRUE_BULK: "1",
          LINTRS_CONTEXTUAL_BATCH: "1",
        },
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 1 && result.status !== 0)
      throw new Error(result.stderr);
    const digest = createHash("sha256").update(result.stdout).digest("hex");
    expected ??= digest;
    if (digest !== expected)
      throw new Error(`Diagnostics differ: ${variant} ${round}`);
    const measured = parseTime(result.stderr);
    if (round >= 0) samples[variant].push(measured);
    console.log(round, variant, measured);
  }
}
writeFileSync(
  output,
  JSON.stringify(
    { rounds, warmups: 1, diagnosticSha256: expected, samples },
    null,
    2,
  ) + "\n",
);
