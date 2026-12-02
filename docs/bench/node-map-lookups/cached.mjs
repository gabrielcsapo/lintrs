import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "../../..");
const [first, second, third, output] = process.argv.slice(2);
if (first !== "--sample") {
  if (!first || !second || !third || !output)
    throw new Error(
      "Usage: cached.mjs <before-host> <after-host> <native-layout> <output.json>",
    );
  const samples = { before: [], after: [] };
  let digest;
  for (let round = 0; round < 7; round++) {
    for (const variant of round % 2 === 0
      ? ["before", "after"]
      : ["after", "before"]) {
      const result = spawnSync(
        process.execPath,
        [
          "--conditions=@typescript/source",
          "--experimental-transform-types",
          import.meta.filename,
          "--sample",
          resolve(variant === "before" ? first : second),
          resolve(third),
        ],
        {
          cwd: root,
          encoding: "utf8",
          maxBuffer: 1024 * 1024,
          env: {
            ...process.env,
            AI_AGENT: "",
            CLAUDECODE: "",
            CLAUDE_CODE: "",
            TIMING: "",
            LINTRS_TYPE_PROFILE: "",
          },
        },
      );
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(result.stderr);
      const sample = JSON.parse(result.stdout);
      digest ??= sample.digest;
      assert.equal(sample.digest, digest);
      samples[variant].push(sample);
      console.log(round, variant, JSON.stringify(sample));
    }
  }
  writeFileSync(output, JSON.stringify({ rounds: 7, samples }, null, 2) + "\n");
} else {
  process.env.LINTRS_IN_PROCESS_BINDING = `${third}/lib/liblintrs.node`;
  process.env.LINTRS_TYPED_NATIVE = "1";
  const [{ loadSdk }, { nodeMaps }, { parse }, { default: ts }] =
    await Promise.all([
      import(pathToFileURL(`${second}/type-services/sdk.mjs`)),
      import(pathToFileURL(`${second}/type-services/node-maps.mjs`)),
      import("@typescript-eslint/typescript-estree"),
      import("typescript"),
    ]);
  const sdk = await loadSdk(root);
  const api = new sdk.api.API({
    cwd: root,
    tsserverPath: `${third}/bin/lintrs`,
  });
  const source = Array.from(
    { length: 256 },
    (_, index) => `export const value${index} = ${index};`,
  ).join("\n");
  const file = resolve(root, "bench/.work/cached-node-map.ts");
  mkdirSync(resolve(root, "bench/.work"), { recursive: true });
  writeFileSync(file, source);
  try {
    const snapshot = api.createSnapshot({
      createPrograms: [{ rootFiles: [file], compilerOptions: { noLib: true } }],
    });
    const project = snapshot.getProject(
      snapshot.operation.createdPrograms[0].id,
    );
    const raw = project.program.getSourceFile(file);
    const ast = parse(source, { range: true, loc: true });
    const identifiers = ast.body.map(
      statement => statement.declaration.declarations[0].id,
    );
    const maps = nodeMaps(
      { ast, visitorKeys: {} },
      raw,
      { ts, wrap: value => value, prepareFile() {} },
      sdk,
    );
    const get = maps.esTreeNodeToTSNodeMap.get;
    const expected = identifiers.map(identifier => get(identifier));
    let last;
    const run = rounds => {
      for (let i = 0; i < rounds; i++)
        for (const identifier of identifiers) last = get(identifier);
    };
    const warmupRounds = 10_000;
    const rounds = 100_000;
    run(warmupRounds);
    const cpu = process.cpuUsage();
    const start = performance.now();
    run(rounds);
    const wallMs = performance.now() - start;
    const used = process.cpuUsage(cpu);
    assert.equal(last, expected.at(-1));
    const names = identifiers.map((identifier, index) => {
      assert.equal(get(identifier), expected[index]);
      assert.equal(expected[index].text, identifier.name);
      return expected[index].text;
    });
    console.log(
      JSON.stringify({
        warmupLookups: warmupRounds * identifiers.length,
        lookups: rounds * identifiers.length,
        wallMs,
        cpuMs: (used.user + used.system) / 1000,
        digest: createHash("sha256")
          .update(JSON.stringify(names))
          .digest("hex"),
      }),
    );
  } finally {
    api.close();
  }
}
