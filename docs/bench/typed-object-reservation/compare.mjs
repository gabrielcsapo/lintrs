import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const [before, after, output] = process.argv.slice(2);
if (!before || !after || !output)
  throw new Error(
    "Usage: compare.mjs <before.node> <after.node> <output.json>",
  );
const root = resolve(import.meta.dirname, "../../..");
const file = resolve(root, "bench/.work/typed-object-reservation.ts");
mkdirSync(dirname(file), { recursive: true });
writeFileSync(
  file,
  Array.from(
    { length: 128 },
    (_, i) =>
      `export const value${i}: ${["number", '"a" | "b"', "readonly [number, string]", "{ x: number }"][i % 4]} = ${[String(i), '"a"', '[1, "a"]', `{ x: ${i} }`][i % 4]};`,
  ).join("\n"),
);
const samples = { before: [], after: [] };
const expected = new Map();
for (let round = 0; round < 7; round++) {
  for (const variant of round % 2 === 0
    ? ["before", "after"]
    : ["after", "before"]) {
    const result = spawnSync(
      process.execPath,
      [
        resolve(import.meta.dirname, "query.mjs"),
        resolve(variant === "before" ? before : after),
        file,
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
    const records = JSON.parse(result.stdout);
    for (const record of records) {
      if (
        expected.has(record.method) &&
        expected.get(record.method) !== record.digest
      )
        throw new Error(`Response mismatch for ${record.method}`);
      expected.set(record.method, record.digest);
    }
    samples[variant].push(records);
    console.log(round, variant, JSON.stringify(records));
  }
}
writeFileSync(
  output,
  JSON.stringify({ rounds: 7, warmups: 1000, samples }, null, 2) + "\n",
);
