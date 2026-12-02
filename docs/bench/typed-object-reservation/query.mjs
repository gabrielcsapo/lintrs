import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const [bindingPath, filePath] = process.argv.slice(2);
if (!bindingPath || !filePath)
  throw new Error("Usage: query.mjs <binding.node> <fixture.ts>");
const file = resolve(filePath);
const source = readFileSync(file, "utf8");
const binding = createRequire(import.meta.url)(resolve(bindingPath));
const session = binding.createSession(process.cwd());
try {
  const request = (method, params) =>
    JSON.parse(session.request(method, JSON.stringify(params)));
  const created = request("createSnapshot", {
    createPrograms: [
      {
        rootFiles: [file],
        compilerOptions: { strict: true, noLib: true, target: 9 },
      },
    ],
  });
  const context = {
    snapshot: created.snapshot,
    project: created.operation.createdPrograms[0],
  };
  const symbols = [...source.matchAll(/value\d+/gu)].map(match =>
    request("getSymbolAtPosition", { ...context, file, position: match.index }),
  );
  const scenarios = [
    {
      method: "getTypeOfSymbolAtLocation",
      inputs: symbols.map(symbol => ({
        ...context,
        symbol: symbol.reference,
        location: symbol.declarations[0],
      })),
    },
    {
      method: "getTypeAtLocations",
      inputs: symbols.map(symbol => ({
        ...context,
        locations: [symbol.declarations[0]],
      })),
    },
  ];
  const records = [];
  for (const { method, inputs } of scenarios) {
    const expected = inputs.map(params => request(method, params));
    const actual = inputs.map(params => session.requestValue(method, params));
    assert.deepEqual(actual, expected);
    const query = index =>
      session.requestValue(method, inputs[index % inputs.length]);
    for (let i = 0; i < 1000; i++) query(i);
    const before = JSON.parse(session.timing()).totals;
    const cpu = process.cpuUsage();
    const start = performance.now();
    const iterations = 128_000;
    for (let i = 0; i < iterations; i++) query(i);
    const wallMs = performance.now() - start;
    const used = process.cpuUsage(cpu);
    const after = JSON.parse(session.timing()).totals;
    records.push({
      method,
      iterations,
      inputFields: Object.keys(inputs[0]).length,
      wallMs,
      cpuMs: (used.user + used.system) / 1000,
      computeMs: after.totalProcessingTimeMs - before.totalProcessingTimeMs,
      argumentsMs: after.typedArgumentsMs - before.typedArgumentsMs,
      resultsMs: after.typedResultsMs - before.typedResultsMs,
      digest: createHash("sha256").update(JSON.stringify(actual)).digest("hex"),
    });
  }
  console.log(JSON.stringify(records));
} finally {
  session.close();
}
