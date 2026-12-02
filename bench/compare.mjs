import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { parseTime, readCpuPressure, timerArgs } from "./measure.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    before: { type: "string" },
    after: { type: "string" },
    native: { type: "string" },
    out: { type: "string" },
  },
});
for (const name of ["before", "after", "native", "out"])
  assert.ok(values[name], `--${name} is required`);
assert.ok(positionals.length, "Pass lint arguments after --");
const runs = Number(process.env.RUNS ?? 7);
assert.ok(Number.isSafeInteger(runs) && runs > 0, "RUNS must be positive");
const layout = resolve(values.native);
const binary = join(layout, "bin/lintrs");
const temporary = mkdtempSync(join(tmpdir(), "lintrs-compare-"));
const coverage = join(temporary, "files.json");
const digest = value => createHash("sha256").update(value).digest("hex");
const samples = { before: [], after: [] };
let expected;

try {
  for (let round = -1; round < runs; round++) {
    for (const side of round % 2 === 0
      ? ["after", "before"]
      : ["before", "after"]) {
      const host = resolve(values[side]);
      rmSync(coverage, { force: true });
      const pressure = readCpuPressure();
      const result = spawnSync(
        "/usr/bin/time",
        [
          ...timerArgs(),
          binary,
          ...positionals,
          "--format",
          "json",
          "--files-report",
          coverage,
        ],
        {
          encoding: "utf8",
          maxBuffer: 512 * 1024 * 1024,
          env: {
            ...process.env,
            AI_AGENT: "",
            CLAUDECODE: "",
            CLAUDE_CODE: "",
            TIMING: "",
            LINTRS_TYPE_PROFILE: "",
            LC_ALL: "C",
            LINTRS_HOST_DIR: host,
            LINTRS_BINARY: binary,
            LINTRS_NATIVE_HOME: layout,
            LINTRS_IN_PROCESS_BINDING: join(layout, "lib/liblintrs.node"),
            LINTRS_NATIVE_MODULE: pathToFileURL(join(host, "native/index.mjs"))
              .href,
          },
        },
      );
      const afterPressure = readCpuPressure();
      if (result.error) throw result.error;
      assert.ok(
        result.status === 0 || result.status === 1,
        result.stderr.slice(-3000),
      );
      const results = JSON.parse(result.stdout);
      const files = JSON.parse(readFileSync(coverage, "utf8")).sort();
      const parity = {
        exitCode: result.status,
        diagnosticsSha256: digest(result.stdout),
        coverageSha256: digest(JSON.stringify(files)),
      };
      expected ??= parity;
      assert.deepEqual(
        parity,
        expected,
        `${side}, round ${round}: lint output or coverage changed`,
      );
      const sample = {
        ...parseTime(result.stderr),
        lintedFiles: files.length,
        reportedFiles: results.length,
        errors: results.reduce((n, file) => n + file.errorCount, 0),
        warnings: results.reduce((n, file) => n + file.warningCount, 0),
        fatalErrors: results.reduce((n, file) => n + file.fatalErrorCount, 0),
        ...(pressure && afterPressure
          ? {
              somePressureMs: (afterPressure.someUs - pressure.someUs) / 1000,
              fullPressureMs: (afterPressure.fullUs - pressure.fullUs) / 1000,
            }
          : {}),
      };
      if (round >= 0) samples[side].push(sample);
      console.log(JSON.stringify({ round, side, ...sample }));
    }
  }
  writeFileSync(
    values.out,
    JSON.stringify({ runs, warmups: 1, ...expected, samples }, null, 2) + "\n",
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
