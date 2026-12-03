import { useState, type MouseEvent } from "react";
import { useResults } from "./Benchmarks";
import type { Scenario, Suite } from "./benchData";

// The lint process's JavaScript heap over one run of each scenario in a
// suite. The heap is V8's own count, so it stays exact on a machine under
// memory pressure, where resident memory leaves out compressed pages. Colors
// follow the scenario's position in the suite.

type Measure = { key: 1 | 2; title: string; caption: string };

const measures: Measure[] = [
  {
    key: 2,
    title: "JavaScript heap over the run",
    caption:
      "Live and not-yet-collected JavaScript objects on the lint process's main thread.",
  },
];

const width = 640;
const height = 240;
const margin = { top: 14, right: 132, bottom: 30, left: 44 };
const plotWidth = width - margin.left - margin.right;
const plotHeight = height - margin.top - margin.bottom;

const gb = (mb: number) => mb / 1024;
const formatGB = (mb: number) => `${gb(mb).toFixed(1)} GB`;

function niceStep(max: number, target: number) {
  const raw = max / target;
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map(f => f * power).find(step => step >= raw) ?? raw;
}

/** Ticks from 0 up to the first one at or past `max`, so the data fits. */
function ticks(max: number, target: number) {
  const step = niceStep(max, target);
  const out = [0];
  while (out.at(-1)! < max) out.push(out.at(-1)! + step);
  return out;
}

/** The sample at or before `seconds`, or undefined after the run ended. */
function at(timeline: [number, number, number][], seconds: number) {
  if (seconds > timeline.at(-1)![0]) return undefined;
  let found = timeline[0];
  for (const point of timeline) {
    if (point[0] > seconds) break;
    found = point;
  }
  return found;
}

function Chart({
  measure,
  scenarios,
  maxSeconds,
  maxMB,
}: {
  measure: Measure;
  scenarios: Scenario[];
  maxSeconds: number;
  maxMB: number;
}) {
  const [hover, setHover] = useState<number | undefined>();
  const xTicks = ticks(maxSeconds, 6);
  const yTicks = ticks(gb(maxMB), 4);
  const xMax = xTicks.at(-1)!;
  const yMax = yTicks.at(-1)!;
  const x = (seconds: number) => margin.left + (seconds / xMax) * plotWidth;
  const y = (mb: number) =>
    margin.top + plotHeight - (gb(mb) / yMax) * plotHeight;

  const move = (event: MouseEvent<SVGRectElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const fraction = (event.clientX - box.left) / box.width;
    setHover(Math.max(0, Math.min(1, fraction)) * xMax);
  };

  // End labels sit at each line's last point; spread them apart vertically
  // when two would overlap, with a leader back to the line's end.
  const ends = scenarios
    .map((scenario, index) => {
      const last = scenario.memoryTimeline!.at(-1)!;
      return { scenario, index, lineY: y(last[measure.key]), labelY: 0 };
    })
    .sort((a, b) => a.lineY - b.lineY);
  for (const [position, end] of ends.entries())
    end.labelY = Math.max(
      end.lineY,
      position === 0 ? margin.top + 8 : ends[position - 1].labelY + 15,
    );

  const hovered =
    hover === undefined
      ? []
      : scenarios.map((scenario, index) => ({
          scenario,
          index,
          point: at(scenario.memoryTimeline!, hover),
        }));

  return (
    <figure className="lintrs-memory-chart">
      <figcaption>
        <strong>{measure.title}</strong>
        <span>{measure.caption}</span>
      </figcaption>
      <div className="lintrs-memory-plot">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={`${measure.title} over time: ${scenarios
            .map(
              scenario =>
                `${scenario.name} peaks at ${formatGB(
                  Math.max(
                    ...scenario.memoryTimeline!.map(p => p[measure.key]),
                  ),
                )}`,
            )
            .join("; ")}`}
        >
          {yTicks.map(value => (
            <g key={value}>
              <line
                className="lintrs-memory-grid"
                x1={margin.left}
                x2={margin.left + plotWidth}
                y1={y(value * 1024)}
                y2={y(value * 1024)}
              />
              <text
                className="lintrs-memory-tick"
                x={margin.left - 8}
                y={y(value * 1024)}
                textAnchor="end"
                dominantBaseline="middle"
              >
                {value} GB
              </text>
            </g>
          ))}
          {xTicks.map(value => (
            <text
              key={value}
              className="lintrs-memory-tick"
              x={x(value)}
              y={margin.top + plotHeight + 18}
              textAnchor="middle"
            >
              {value} s
            </text>
          ))}
          {scenarios.map((scenario, index) => (
            <path
              key={scenario.id}
              className={`lintrs-memory-line lintrs-memory-series-${index + 1}`}
              d={scenario
                .memoryTimeline!.map(
                  (point, i) =>
                    `${i === 0 ? "M" : "L"}${x(point[0]).toFixed(1)},${y(
                      point[measure.key],
                    ).toFixed(1)}`,
                )
                .join("")}
            />
          ))}
          {ends.map(({ scenario, index, lineY, labelY }) => {
            const endX = x(scenario.memoryTimeline!.at(-1)![0]);
            return (
              <g key={scenario.id}>
                <circle
                  className={`lintrs-memory-end lintrs-memory-series-${index + 1}`}
                  cx={endX}
                  cy={lineY}
                  r={4}
                />
                {Math.abs(labelY - lineY) > 1 && (
                  <line
                    className="lintrs-memory-leader"
                    x1={endX + 5}
                    y1={lineY}
                    x2={endX + 12}
                    y2={labelY}
                  />
                )}
                <text
                  className="lintrs-memory-label"
                  x={endX + 14}
                  y={labelY}
                  dominantBaseline="middle"
                >
                  {scenario.name}
                </text>
              </g>
            );
          })}
          {hover !== undefined && (
            <line
              className="lintrs-memory-crosshair"
              x1={x(hover)}
              x2={x(hover)}
              y1={margin.top}
              y2={margin.top + plotHeight}
            />
          )}
          {hovered.map(
            ({ scenario, index, point }) =>
              point && (
                <circle
                  key={scenario.id}
                  className={`lintrs-memory-end lintrs-memory-series-${index + 1}`}
                  cx={x(point[0])}
                  cy={y(point[measure.key])}
                  r={4}
                />
              ),
          )}
          <rect
            className="lintrs-memory-hit"
            x={margin.left}
            y={margin.top}
            width={plotWidth}
            height={plotHeight}
            onMouseMove={move}
            onMouseLeave={() => setHover(undefined)}
          />
        </svg>
        {hover !== undefined && (
          <div
            className="lintrs-memory-tooltip"
            style={{
              left: `${(x(hover) / width) * 100}%`,
              transform:
                x(hover) > width / 2
                  ? "translateX(calc(-100% - 12px))"
                  : "translateX(12px)",
            }}
          >
            <strong>{hover.toFixed(1)} s</strong>
            {hovered.map(({ scenario, index, point }) => (
              <span key={scenario.id}>
                <i
                  className={`lintrs-memory-key lintrs-memory-series-${index + 1}`}
                />
                {scenario.name}
                <b>
                  {point === undefined
                    ? `done at ${scenario.memoryTimeline!.at(-1)![0].toFixed(0)} s`
                    : formatGB(point[measure.key])}
                </b>
              </span>
            ))}
          </div>
        )}
      </div>
    </figure>
  );
}

export function MemoryTimeline({ suite: id }: { suite: string }) {
  const data = useResults();
  const suite: Suite | undefined = data?.suites.find(item => item.id === id);
  const scenarios =
    suite?.scenarios.filter(scenario => scenario.memoryTimeline?.length) ?? [];
  if (suite === undefined || scenarios.length === 0) return null;
  const maxSeconds = Math.max(
    ...scenarios.map(scenario => scenario.memoryTimeline!.at(-1)![0]),
  );
  const maxMB = Math.max(
    ...scenarios.flatMap(scenario => scenario.memoryTimeline!.map(p => p[2])),
  );
  return (
    <div className="lintrs-memory rp-not-doc">
      <ul className="lintrs-memory-legend">
        {scenarios.map((scenario, index) => (
          <li key={scenario.id}>
            <i
              className={`lintrs-memory-key lintrs-memory-series-${index + 1}`}
            />
            {scenario.name}
          </li>
        ))}
      </ul>
      {measures.map(measure => (
        <Chart
          key={measure.key}
          measure={measure}
          scenarios={scenarios}
          maxSeconds={maxSeconds}
          maxMB={maxMB}
        />
      ))}
      <details className="lintrs-bench-raw">
        <summary>Peak memory as a table</summary>
        <div className="lintrs-bench-table-wrap">
          <table className="lintrs-bench-table">
            <thead>
              <tr>
                <th>Scenario</th>
                <th>Peak memory (median)</th>
                <th>Peak JavaScript heap (median)</th>
                <th>Wall time (median)</th>
              </tr>
            </thead>
            <tbody>
              {scenarios.map(scenario => (
                <tr key={scenario.id}>
                  <td>{scenario.name}</td>
                  <td>{formatGB(scenario.peakMemoryMB.median)}</td>
                  <td>
                    {scenario.peakHeapMB
                      ? formatGB(scenario.peakHeapMB.median)
                      : "–"}
                  </td>
                  <td>{(scenario.wallMs.median / 1000).toFixed(1)} s</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

export default MemoryTimeline;
