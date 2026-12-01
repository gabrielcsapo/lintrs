import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";

const [bindingPath, filePath] = process.argv.slice(2);
if (!bindingPath || !filePath)
  throw new Error("Usage: node native-query.mjs <binding.node> <fixture.ts>");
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
  const locations = [...source.matchAll(/value\d+/gu)].map(
    match =>
      request("getSymbolAtPosition", {
        ...context,
        file,
        position: match.index,
      }).declarations[0],
  );
  const records = [];
  for (const size of [1, 16, 128]) {
    const params = { ...context, locations: locations.slice(0, size) };
    const iterations = Math.ceil(128_000 / size);
    const query = () => session.requestValue("getTypeAtLocations", params);
    for (let i = 0; i < 100; i++) query();
    const before = JSON.parse(session.timing()).totals;
    const cpu = process.cpuUsage();
    const start = performance.now();
    let result;
    for (let i = 0; i < iterations; i++) result = query();
    const wallMs = performance.now() - start;
    const used = process.cpuUsage(cpu);
    const after = JSON.parse(session.timing()).totals;
    records.push({
      size,
      iterations,
      wallMs,
      cpuMs: (used.user + used.system) / 1000,
      computeMs: after.totalProcessingTimeMs - before.totalProcessingTimeMs,
      argumentsMs: after.typedArgumentsMs - before.typedArgumentsMs,
      resultsMs: after.typedResultsMs - before.typedResultsMs,
      digest: createHash("sha256").update(JSON.stringify(result)).digest("hex"),
    });
  }
  console.log(JSON.stringify(records));
} finally {
  session.close();
}
