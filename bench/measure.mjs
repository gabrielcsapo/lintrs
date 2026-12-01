export function timerArgs(platform = process.platform) {
  if (platform === "linux") return ["-f", "lintrs-bench %e %U %S %M"];
  if (platform === "darwin") return ["-l"];
  throw new Error(`Unsupported benchmark platform: ${platform}`);
}

export function parseTime(stderr, platform = process.platform) {
  let wall, user, system, rss;
  if (platform === "linux") {
    const match = /^lintrs-bench ([\d.]+) ([\d.]+) ([\d.]+) (\d+)$/mu.exec(
      stderr,
    );
    if (match) [, wall, user, system, rss] = match;
  } else if (platform === "darwin") {
    const match = /([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys/u.exec(stderr);
    if (match) [, wall, user, system] = match;
    rss = /(\d+)\s+maximum resident set size/u.exec(stderr)?.[1];
  } else {
    throw new Error(`Unsupported benchmark platform: ${platform}`);
  }
  if (
    [wall, user, system, rss].some(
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
    userMs,
    systemMs,
    cpuMs: userMs + systemMs,
    peakRssMB: Number(rss) / (platform === "linux" ? 1024 : 2 ** 20),
  };
}
