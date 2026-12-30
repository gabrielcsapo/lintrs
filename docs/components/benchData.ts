export interface Distribution {
  median: number;
  min: number;
  max: number;
  samples: number[];
}

export interface Scenario {
  id: string;
  name: string;
  description?: string;
  /** Why the tool cannot run this scenario; such a scenario has no
   * measurements, only its id, name, description and this reason. */
  unsupported?: string;
  messages: number;
  wallMs: Distribution;
  peakRssMB: Distribution;
  /** Peak memory: the footprint on macOS (counting compressed and swapped
   * pages), resident memory on Linux. Older results have only peakRssMB;
   * `normalize` fills this in from it. */
  peakMemoryMB: Distribution;
  /** Peak JavaScript heap of the lint process's main thread. */
  peakHeapMB?: Distribution;
  /** [seconds, MB] of memory across every process the tool started, over the
   * run with the median wall time. */
  memoryTimeline?: [number, number][];
}

export interface Parity {
  onlyBaseline: number;
  onlyThis: number;
  /** The same rule in the same file, reported at another position. */
  atDifferentPosition?: number;
  messageTextDifferences: number;
}

export interface Target {
  repo: string;
  ref: string;
  commit: string;
}

export interface Suite {
  id: string;
  title: string;
  description: string;
  config: string;
  /** Compares lintrs releases with each other rather than with other tools. */
  history?: boolean;
  /** The lintrs commit measured; older results have only the top-level one. */
  lintrs?: string;
  /** The project linted; older results have only the top-level target. */
  target?: Target;
  /** Timed runs per scenario, when a suite differs from the top-level count. */
  runs?: number;
  /** Tool versions the suite's project brings, such as its own ESLint. */
  versions?: Record<string, string>;
  baseline: string;
  files: number;
  scenarios: Scenario[];
  parity: Record<string, Parity>;
}

export interface BenchmarkResults {
  generatedAt: string;
  machine: { cpu: string; cores: number; memoryGB: number; os: string };
  versions: Record<string, string>;
  target: Target;
  method: {
    runs: number;
    warmups: number;
    interleaved: boolean;
    timer: string;
    cache: string;
  };
  suites: Suite[];
}

// docs/bench/results.json is bundled at build time so the numbers are in the
// prerendered HTML. The context is empty when the file is absent; callers then
// fall back to fetching the copy in public/ (see scripts/prepare-bench.mjs) or
// render nothing.
function load(): BenchmarkResults | null {
  try {
    const context = (
      import.meta as unknown as {
        webpackContext: (
          directory: string,
          options: { recursive: boolean; regExp: RegExp },
        ) => { keys(): string[]; (key: string): unknown };
      }
    ).webpackContext("../bench", {
      recursive: false,
      regExp: /^\.\/results\.json$/,
    });
    const key = context.keys()[0];
    return key === undefined ? null : (context(key) as BenchmarkResults);
  } catch {
    return null;
  }
}

/** Results recorded before peak memory footprints: their peak memory is
 * resident memory. */
export function normalize(data: BenchmarkResults): BenchmarkResults {
  for (const suite of data.suites)
    for (const scenario of suite.scenarios)
      if (scenario.unsupported === undefined)
        scenario.peakMemoryMB ??= scenario.peakRssMB;
  return data;
}

const loaded = load();
export const bundledResults = loaded === null ? null : normalize(loaded);

/** The scenarios with measurements: all but those the tool cannot run. */
export function measuredOf(suite: Suite) {
  return suite.scenarios.filter(scenario => scenario.unsupported === undefined);
}

export function baselineOf(suite: Suite) {
  return suite.scenarios.find(scenario => scenario.id === suite.baseline);
}

/** The scenario with the lowest median wall time, other than the baseline. */
export function fastestOf(suite: Suite) {
  return suite.scenarios
    .filter(scenario => scenario.id !== suite.baseline)
    .sort((a, b) => a.wallMs.median - b.wallMs.median)[0];
}
