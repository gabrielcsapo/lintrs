// LINTRS_TRACE=<file> writes an OpenTelemetry (OTLP/JSON) trace of the run:
// a run span, engine phase spans, and one span per linted file carrying its
// rule times and the process's memory when it finished, plus garbage
// collection pauses as events. Tracing turns on the TIMING profiler, so
// compare traces with traces. Nothing is sent anywhere; load the file into a
// trace viewer, or compare runs with bench/trace-diff.mjs.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { PerformanceObserver } from "node:perf_hooks";
import { isMainThread, threadId } from "node:worker_threads";

const output = process.env.LINTRS_TRACE;
let current;

/** The thread's tracer, or undefined when LINTRS_TRACE is unset. */
export function tracer() {
  if (current === undefined && output !== undefined && output !== "")
    current = createTracer(
      isMainThread ? output : `${output}.thread-${threadId}`,
    );
  return current;
}

const id = bytes => randomBytes(bytes).toString("hex");

function attribute(key, value) {
  if (typeof value === "number")
    return Number.isInteger(value)
      ? { key, value: { intValue: String(value) } }
      : { key, value: { doubleValue: value } };
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  return {
    key,
    value: {
      stringValue: typeof value === "string" ? value : JSON.stringify(value),
    },
  };
}

function createTracer(path) {
  const traceId = id(16);
  const originNs = BigInt(Date.now()) * 1_000_000n;
  const originMs = performance.now();
  const ns = ms => String(originNs + BigInt(Math.round((ms - originMs) * 1e6)));
  const finished = [];
  const stack = [];
  const start = (name, attributes = {}) => {
    const span = {
      name,
      spanId: id(8),
      parentSpanId: stack.at(-1)?.spanId,
      startMs: performance.now(),
      attributes,
      events: [],
    };
    stack.push(span);
    return span;
  };
  const end = (span, attributes = {}) => {
    const index = stack.lastIndexOf(span);
    if (index !== -1) stack.splice(index, 1);
    span.endMs = performance.now();
    Object.assign(span.attributes, attributes);
    finished.push(span);
  };
  const root = start("lintrs.run", {
    "process.pid": process.pid,
    "thread.id": threadId,
  });
  const gc = new PerformanceObserver(list => {
    for (const entry of list.getEntries())
      root.events.push({
        name: "gc",
        timeMs: entry.startTime,
        attributes: {
          "gc.kind": entry.detail?.kind ?? entry.kind,
          "gc.duration_ms": entry.duration,
        },
      });
  });
  gc.observe({ entryTypes: ["gc"] });
  let written = false;
  const write = () => {
    if (written) return;
    written = true;
    gc.disconnect();
    if (root.endMs === undefined) {
      const memory = process.memoryUsage();
      end(root, {
        "memory.rss": memory.rss,
        "memory.heap_used": memory.heapUsed,
      });
    }
    const spans = finished.map(span => ({
      traceId,
      spanId: span.spanId,
      ...(span.parentSpanId === undefined
        ? {}
        : { parentSpanId: span.parentSpanId }),
      name: span.name,
      kind: 1,
      startTimeUnixNano: ns(span.startMs),
      endTimeUnixNano: ns(span.endMs),
      attributes: Object.entries(span.attributes).map(([key, value]) =>
        attribute(key, value),
      ),
      events: span.events.map(event => ({
        name: event.name,
        timeUnixNano: ns(event.timeMs),
        attributes: Object.entries(event.attributes).map(([key, value]) =>
          attribute(key, value),
        ),
      })),
    }));
    writeFileSync(
      path,
      JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: [attribute("service.name", "lintrs")],
            },
            scopeSpans: [{ scope: { name: "lintrs" }, spans }],
          },
        ],
      }),
    );
  };
  process.once("exit", write);
  return {
    start,
    end,
    /** Runs fn inside a span named `name`. */
    span(name, attributes, fn) {
      const span = start(name, attributes);
      try {
        return fn();
      } finally {
        end(span);
      }
    },
    async spanAsync(name, attributes, fn) {
      const span = start(name, attributes);
      try {
        return await fn();
      } finally {
        end(span);
      }
    },
    write,
  };
}
