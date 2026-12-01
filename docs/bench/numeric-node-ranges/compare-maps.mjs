import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const [before, after, native, output] = process.argv.slice(2);
if (!before || !after || !native || !output)
  throw new Error(
    "Usage: compare-maps.mjs <before-host> <after-host> <native-layout> <output.json>",
  );
const root = resolve(import.meta.dirname, "../../..");
const samples = { before: [], after: [] };
let expected;
for (let round = 0; round < 7; round++) {
  for (const variant of round % 2 === 0
    ? ["before", "after"]
    : ["after", "before"]) {
    const result = spawnSync(
      process.execPath,
      [
        "--expose-gc",
        "--conditions=@typescript/source",
        "--experimental-transform-types",
        resolve(import.meta.dirname, "node-maps.mjs"),
        resolve(variant === "before" ? before : after),
        resolve(native),
      ],
      {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        env: {
          ...process.env,
          AI_AGENT: "",
          CLAUDECODE: "",
          CLAUDE_CODE: "",
          TIMING: "",
          LINTRS_TYPE_PROFILE: "",
        },
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr);
    const sample = JSON.parse(result.stdout);
    expected ??= sample.digest;
    if (sample.digest !== expected) throw new Error("Mapped node names differ");
    samples[variant].push(sample);
    console.log(round, variant, JSON.stringify(sample));
  }
}
writeFileSync(
  output,
  JSON.stringify({ rounds: 7, warmups: 20, samples }, null, 2) + "\n",
);
