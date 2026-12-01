import { readFileSync } from "node:fs";

export function timerArgs(platform = process.platform) {
  if (platform === "linux") return ["-f", "lintrs-bench %e %U %S %M %c %w"];
  if (platform === "darwin") return ["-l"];
  throw new Error(`Unsupported benchmark platform: ${platform}`);
}

export function parseTime(stderr, platform = process.platform) {
  let wall, user, system, rss, involuntary, voluntary;
  if (platform === "linux") {
    const match =
      /^lintrs-bench ([\d.]+) ([\d.]+) ([\d.]+) (\d+) (\d+) (\d+)$/mu.exec(
        stderr,
      );
    if (match) [, wall, user, system, rss, involuntary, voluntary] = match;
  } else if (platform === "darwin") {
    const match = /([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys/u.exec(stderr);
    if (match) [, wall, user, system] = match;
    rss = /(\d+)\s+maximum resident set size/u.exec(stderr)?.[1];
    involuntary = /(\d+)\s+involuntary context switches/u.exec(stderr)?.[1];
    voluntary = /(\d+)\s+voluntary context switches/u.exec(stderr)?.[1];
  } else {
    throw new Error(`Unsupported benchmark platform: ${platform}`);
  }
  if (
    [wall, user, system, rss, involuntary, voluntary].some(
      value => value === undefined || !Number.isFinite(Number(value)),
    )
  )
    throw new Error(
      `Missing or invalid /usr/bin/time measurements: ${stderr.slice(-2000)}`,
    );
  const userMs = Number(user) * 1000;
  const systemMs = Number(system) * 1000;
  return {
    wallMs: Number(wall) * 1000,
    cpuPercent:
      Number(wall) > 0
        ? ((userMs + systemMs) / (Number(wall) * 1000)) * 100
        : null,
    involuntaryContextSwitches: Number(involuntary),
    voluntaryContextSwitches: Number(voluntary),
    userMs,
    systemMs,
    cpuMs: userMs + systemMs,
    peakRssMB: Number(rss) / (platform === "linux" ? 1024 : 2 ** 20),
  };
}

export function parseCpuPressure(text) {
  const some = /^some .* total=(\d+)$/mu.exec(text)?.[1];
  const full = /^full .* total=(\d+)$/mu.exec(text)?.[1];
  if (some === undefined || full === undefined) return undefined;
  return { someUs: Number(some), fullUs: Number(full) };
}

export function readCpuPressure() {
  if (process.platform !== "linux") return undefined;
  try {
    return parseCpuPressure(
      readFileSync("/sys/fs/cgroup/cpu.pressure", "utf8"),
    );
  } catch (error) {
    if (["ENOENT", "EACCES", "EPERM"].includes(error.code)) return undefined;
    throw error;
  }
}
