import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { parseTime, timerArgs, parseCpuPressure } from "../bench/measure.mjs";

test("GNU time: seconds and KiB, ignoring linter stderr", () => {
  assert.deepEqual(
    parseTime(
      "warning\nCommand exited with non-zero status 1\nlintrs-bench 1.25 2.10 0.15 524288 17 31\n",
      "linux",
    ),
    {
      wallMs: 1250,
      cpuPercent: 180,
      involuntaryContextSwitches: 17,
      voluntaryContextSwitches: 31,
      userMs: 2100,
      systemMs: 150,
      cpuMs: 2250,
      peakRssMB: 512,
    },
  );
});

test("BSD time: seconds and bytes", () => {
  assert.deepEqual(
    parseTime(
      "warning\n        1.25 real         2.10 user         0.15 sys\n   536870912  maximum resident set size\n 17 involuntary context switches\n 31 voluntary context switches\n",
      "darwin",
    ),
    {
      wallMs: 1250,
      cpuPercent: 180,
      involuntaryContextSwitches: 17,
      voluntaryContextSwitches: 31,
      userMs: 2100,
      systemMs: 150,
      cpuMs: 2250,
      peakRssMB: 512,
    },
  );
});

test("missing measurements and unsupported platforms fail", () => {
  for (const platform of ["linux", "darwin"])
    assert.throws(
      () => parseTime("linter failed", platform),
      /Missing or invalid/u,
    );
  assert.throws(() => timerArgs("win32"), /Unsupported/u);
  assert.throws(() => parseTime("", "win32"), /Unsupported/u);
});

test("installed timer records a process that emits diagnostics and exits 1", () => {
  const result = spawnSync(
    "/usr/bin/time",
    [
      ...timerArgs(),
      process.execPath,
      "-e",
      "console.error('diagnostic'); process.exitCode = 1",
    ],
    { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } },
  );
  assert.equal(result.status, 1);
  const measured = parseTime(result.stderr);
  assert.ok(measured.wallMs >= 0);
  assert.ok(measured.cpuMs >= 0);
  assert.ok(measured.peakRssMB > 0);
  assert.ok(measured.involuntaryContextSwitches >= 0);
  assert.ok(measured.voluntaryContextSwitches >= 0);
});

test("CPU pressure distinguishes unavailable counters from zero pressure", () => {
  assert.equal(parseCpuPressure(""), undefined);
  assert.deepEqual(
    parseCpuPressure("some avg10=0.00 total=12345\nfull avg10=0.00 total=0\n"),
    { someUs: 12345, fullUs: 0 },
  );
});
