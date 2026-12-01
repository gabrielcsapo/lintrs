import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "@typescript-eslint/typescript-estree";
import ts from "typescript";

const [hostPath, nativePath] = process.argv.slice(2);
if (!hostPath || !nativePath || !global.gc)
  throw new Error(
    "Usage: node --expose-gc node-maps.mjs <host> <native-layout>",
  );
const host = resolve(hostPath);
const native = resolve(nativePath);
process.env.LINTRS_IN_PROCESS_BINDING = `${native}/lib/liblintrs.node`;
process.env.LINTRS_TYPED_NATIVE = "1";
const { loadSdk } = await import(
  pathToFileURL(`${host}/type-services/sdk.mjs`)
);
const { nodeMaps } = await import(
  pathToFileURL(`${host}/type-services/node-maps.mjs`)
);
const sdk = await loadSdk(process.cwd());
const api = new sdk.api.API({
  cwd: process.cwd(),
  tsserverPath: `${native}/bin/lintrs`,
});
mkdirSync("bench/.work", { recursive: true });
const file = resolve("bench/.work/node-map-ranges.ts");
const source = Array.from(
  { length: 256 },
  (_, index) =>
    `/** Declaration ${index}. */ export const value${index}: number = ${index};`,
).join("\n");
writeFileSync(file, source);
try {
  const snapshot = api.createSnapshot({
    createPrograms: [{ rootFiles: [file], compilerOptions: { noLib: true } }],
  });
  const project = snapshot.getProject(snapshot.operation.createdPrograms[0].id);
  const raw = project.program.getSourceFile(file);
  const ast = parse(source, { range: true, loc: true });
  const identifiers = ast.body.map(
    statement => statement.declaration.declarations[0].id,
  );
  const sourceCode = {
    ast,
    visitorKeys: {},
    getFirstToken: node => ({
      range: [node.range[0], node.range[0] + node.name.length],
    }),
  };
  const adapter = { ts, wrap: value => value, prepareFile() {} };
  const run = () => {
    const maps = nodeMaps(sourceCode, raw, adapter, sdk);
    for (const identifier of identifiers) {
      const mapped = maps.esTreeNodeToTSNodeMap.get(identifier);
      assert.equal(mapped.text, identifier.name);
    }
    return maps;
  };
  for (let i = 0; i < 20; i++) run();
  global.gc();
  const used = process.cpuUsage();
  const start = performance.now();
  let maps;
  const iterations = 1000;
  for (let i = 0; i < iterations; i++) maps = run();
  const wallMs = performance.now() - start;
  const cpu = process.cpuUsage(used);
  maps = undefined;
  global.gc();
  const heap = process.memoryUsage().heapUsed;
  maps = run();
  global.gc();
  const retainedHeapBytes = process.memoryUsage().heapUsed - heap;
  const names = identifiers.map(
    identifier => maps.esTreeNodeToTSNodeMap.get(identifier).text,
  );
  console.log(
    JSON.stringify({
      iterations,
      identifiers: identifiers.length,
      wallMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      retainedHeapBytes,
      digest: createHash("sha256").update(JSON.stringify(names)).digest("hex"),
    }),
  );
} finally {
  api.close();
}
