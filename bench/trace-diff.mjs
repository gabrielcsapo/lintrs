// Compares LINTRS_TRACE traces from two builds or configurations.
//
//   node bench/trace-diff.mjs --a a1.json a2.json --b b1.json b2.json
//
// Each side may have several runs; every metric is the median across that
// side's runs. Prints the run summary (time, garbage collection, peak
// memory), engine phases, rules summed over files, and the files whose time
// changed most. Traces turn on the TIMING profiler, so compare traces with
// traces, never with untraced wall times.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    a: { type: "string", multiple: true },
    b: { type: "string", multiple: true },
    top: { type: "string", default: "12" },
  },
  allowPositionals: true,
  strict: false,
});
// --a and --b take several files; parseArgs keeps the first, so gather the
// rest from argv.
const side = flag => {
  const args = process.argv.slice(2);
  const start = args.indexOf(flag);
  if (start === -1) return [];
  const files = [];
  for (const arg of args.slice(start + 1)) {
    if (arg.startsWith("--")) break;
    files.push(arg);
  }
  return files;
};
const sides = { a: side("--a"), b: side("--b") };
if (sides.a.length === 0 || sides.b.length === 0)
  throw new Error(
    "Usage: trace-diff.mjs --a <trace.json>... --b <trace.json>...",
  );
const top = Number(values.top);

const value = attribute => {
  const v = attribute.value;
  if ("intValue" in v) return Number(v.intValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("boolValue" in v) return v.boolValue;
  return v.stringValue;
};
const attributes = list =>
  Object.fromEntries(list.map(entry => [entry.key, value(entry)]));
const ms = span =>
  Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e6;

function summarize(path) {
  const trace = JSON.parse(readFileSync(path, "utf8"));
  const spans = trace.resourceSpans.flatMap(resource =>
    resource.scopeSpans.flatMap(scope => scope.spans),
  );
  const run = spans.find(span => span.name === "lintrs.run");
  const result = {
    "run ms": run === undefined ? 0 : ms(run),
    "file ms": 0,
    files: 0,
    "gc count": 0,
    "gc pause ms": 0,
    "peak rss MB": 0,
    "peak heap MB": 0,
  };
  const phases = new Map();
  const rules = new Map();
  const files = new Map();
  for (const span of spans) {
    const attrs = attributes(span.attributes ?? []);
    if (span.name === "lintrs.run") {
      for (const event of span.events ?? []) {
        const e = attributes(event.attributes ?? []);
        result["gc count"]++;
        result["gc pause ms"] += e["gc.duration_ms"] ?? 0;
      }
      continue;
    }
    if (span.name === "lintrs.file") {
      const duration = ms(span);
      result["file ms"] += duration;
      result.files++;
      files.set(attrs["file.path"], duration);
      result["peak rss MB"] = Math.max(
        result["peak rss MB"],
        (attrs["memory.rss"] ?? 0) / 1048576,
      );
      result["peak heap MB"] = Math.max(
        result["peak heap MB"],
        (attrs["memory.heap_used"] ?? 0) / 1048576,
      );
      const ruleMs =
        typeof attrs["lintrs.rule_ms"] === "string"
          ? JSON.parse(attrs["lintrs.rule_ms"])
          : {};
      for (const [rule, time] of Object.entries(ruleMs))
        rules.set(rule, (rules.get(rule) ?? 0) + time);
      continue;
    }
    phases.set(span.name, (phases.get(span.name) ?? 0) + ms(span));
  }
  return { result, phases, rules, files };
}

const median = numbers => {
  const sorted = [...numbers].sort((x, y) => x - y);
  return sorted.length === 0 ? 0 : sorted[Math.floor(sorted.length / 2)];
};
// Median of each key across one side's runs.
const combine = (runs, pick) => {
  const keys = new Set(runs.flatMap(run => [...pick(run).keys()]));
  return new Map(
    [...keys].map(key => [
      key,
      median(runs.map(run => pick(run).get(key) ?? 0)),
    ]),
  );
};
const load = paths => {
  const runs = paths.map(summarize);
  return {
    result: combine(runs, run => new Map(Object.entries(run.result))),
    phases: combine(runs, run => run.phases),
    rules: combine(runs, run => run.rules),
    files: combine(runs, run => run.files),
  };
};
const a = load(sides.a);
const b = load(sides.b);

const fixed = n => (Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1));
const percent = (x, y) =>
  x === 0 ? "" : `${y >= x ? "+" : ""}${(((y - x) / x) * 100).toFixed(1)}%`;
function table(
  title,
  left,
  right,
  { limit = Infinity, sortByDelta = false } = {},
) {
  const keys = [...new Set([...left.keys(), ...right.keys()])];
  if (sortByDelta)
    keys.sort(
      (x, y) =>
        Math.abs((right.get(y) ?? 0) - (left.get(y) ?? 0)) -
        Math.abs((right.get(x) ?? 0) - (left.get(x) ?? 0)),
    );
  const rows = keys.slice(0, limit).map(key => {
    const x = left.get(key) ?? 0;
    const y = right.get(key) ?? 0;
    return [
      key,
      fixed(x),
      fixed(y),
      `${y - x >= 0 ? "+" : ""}${fixed(y - x)}`,
      percent(x, y),
    ];
  });
  const widths = [0, 1, 2, 3, 4].map(column =>
    Math.max(
      ["", "a", "b", "b − a", ""][column].length,
      ...rows.map(row => row[column].length),
    ),
  );
  console.log(`\n${title}`);
  console.log(
    [title.split(" (")[0].replace(/s$/u, ""), "a", "b", "b − a", "change"]
      .map((cell, column) =>
        column === 0 ? cell.padEnd(widths[0]) : cell.padStart(widths[column]),
      )
      .join("  "),
  );
  for (const row of rows)
    console.log(
      row
        .map((cell, column) =>
          column === 0 ? cell.padEnd(widths[0]) : cell.padStart(widths[column]),
        )
        .join("  "),
    );
}

console.log(
  `a: ${sides.a.length} run(s), b: ${sides.b.length} run(s); medians per side`,
);
table("Summary", a.result, b.result);
table("Phases (ms)", a.phases, b.phases, { sortByDelta: true });
table(`Rules (ms, top ${top} by change)`, a.rules, b.rules, {
  limit: top,
  sortByDelta: true,
});
table(`Files (ms, top ${top} by change)`, a.files, b.files, {
  limit: top,
  sortByDelta: true,
});
