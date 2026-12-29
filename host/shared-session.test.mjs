import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

const bindingPath = process.env.LINTRS_IN_PROCESS_BINDING;
const binding =
  bindingPath === undefined
    ? undefined
    : createRequire(import.meta.url)(bindingPath);

function thread(token, params) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      `
      const { workerData, parentPort } = require('node:worker_threads');
      const session = require(workerData.binding).attachSession(workerData.token);
      const request = (method, params) => JSON.parse(session.request(method, JSON.stringify(params)) || 'null');
      const created = request('createSnapshot', workerData.params);
      const context = {snapshot: created.snapshot, project: created.operation.createdPrograms[0]};
      const string = session.requestValue('getStringType', context);
      const number = session.requestValue('getNumberType', context);
      for (let index = 0; index < 100; index++) {
        if (session.requestValue('isTypeAssignableTo', {...context, source:string.id, target:number.id})) throw new Error('Incorrect comparison');
      }
      request('release', {snapshot: created.snapshot});
      session.close();
      parentPort.postMessage({created, string, number});
    `,
      { eval: true, workerData: { binding: bindingPath, token, params } },
    );
    let result;
    worker.on("message", message => {
      result = message;
    });
    worker.on("error", reject);
    worker.on("exit", code =>
      code === 0 && result !== undefined
        ? resolve(result)
        : reject(new Error(`Worker exited ${code}`)),
    );
  });
}

test(
  "shared sessions reuse one snapshot across threads and retain it after a worker releases",
  { skip: binding === undefined },
  async t => {
    const directory = mkdtempSync(join(tmpdir(), "lintrs-shared-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, "sample.ts");
    writeFileSync(file, "export const value: string = 'hello';\n");
    const owner = binding.createSession(directory);
    t.after(() => owner.close());
    const token = owner.share();
    const params = {
      createPrograms: [
        { rootFiles: [file], compilerOptions: { strict: true, target: 9 } },
      ],
    };
    const results = await Promise.all(
      Array.from({ length: 4 }, () => thread(token, params)),
    );
    for (const result of results) assert.deepEqual(result, results[0]);
    assert.equal(JSON.parse(owner.timing()).shared.snapshotCount, 1);
    assert.deepEqual(await thread(token, params), results[0]);
    const attached = binding.attachSession(token);
    t.after(() => attached.close());
    assert.throws(() => attached.share(), /owning/u);
    assert.throws(
      () => attached.request("release", '{"snapshot":999999999}'),
      /Unknown shared/u,
    );
    assert.throws(() => binding.attachSession("expired"), /Unknown/u);
    owner.close();
    assert.throws(() => binding.attachSession(token), /closed/u);
    assert.throws(() => attached.request("initialize", "null"), /closed/u);
    assert.throws(
      () =>
        attached.requestValue("getStringType", {
          snapshot: results[0].created.snapshot,
          project: results[0].created.operation.createdPrograms[0],
        }),
      /closed/u,
    );
    attached.close();
    attached.close();
  },
);

test(
  "attached sessions get checker lanes of their own unless LINTRS_CHECKER_LANES=0",
  { skip: binding === undefined },
  async t => {
    const directory = mkdtempSync(join(tmpdir(), "lintrs-lanes-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const owner = binding.createSession(directory);
    t.after(() => owner.close());
    const token = owner.share();
    const lane = session => JSON.parse(session.timing()).checkerLane;
    const first = binding.attachSession(token);
    const second = binding.attachSession(token);
    t.after(() => {
      first.close();
      second.close();
    });
    assert.equal(lane(owner), 0);
    assert.notEqual(lane(first), 0);
    assert.notEqual(lane(second), 0);
    assert.notEqual(lane(first), lane(second));
    // A lane's Rust registry records only what its own client was sent.
    first.setCompactKnownTypes(true);

    const previous = process.env.LINTRS_CHECKER_LANES;
    process.env.LINTRS_CHECKER_LANES = "0";
    t.after(() => {
      if (previous === undefined) delete process.env.LINTRS_CHECKER_LANES;
      else process.env.LINTRS_CHECKER_LANES = previous;
    });
    const shared = binding.attachSession(token);
    t.after(() => shared.close());
    assert.equal(lane(shared), 0);
    assert.throws(() => shared.setCompactKnownTypes(true), /checker lane/u);
  },
);

test(
  "shared finalizers accept concurrent pushes from worker threads and sort deterministically",
  { skip: binding === undefined },
  async t => {
    const owner = binding.createFinalizer(
      JSON.stringify(["no-debugger"]),
      true,
    );
    t.after(() => owner.close());
    const token = owner.share();
    const pushFromWorker = (filePath, text) =>
      new Promise((resolve, reject) => {
        const worker = new Worker(
          `
          const { workerData, parentPort } = require('node:worker_threads');
          const fin = require(workerData.binding).attachFinalizer(workerData.token);
          fin.push(JSON.stringify({
            filePath: workerData.filePath,
            text: workerData.text,
            usedDeprecatedRules: [],
            skippedRules: [],
            noInlineConfig: false,
            reportUnusedDisableDirectives: 0,
            reportUnusedInlineConfigs: 0,
            messages: [{
              ruleId: 'no-debugger',
              severity: 2,
              message: "Unexpected 'debugger' statement.",
              line: 1,
              column: 1,
              endLine: 1,
              endColumn: 10,
            }],
          }));
          fin.close();
          parentPort.postMessage('ok');
        `,
          {
            eval: true,
            workerData: { binding: bindingPath, token, filePath, text },
          },
        );
        worker.on("message", resolve);
        worker.on("error", reject);
        worker.on("exit", code => {
          if (code !== 0) reject(new Error(`Worker exited ${code}`));
        });
      });

    await Promise.all([
      pushFromWorker("/tmp/z.js", "debugger;"),
      pushFromWorker("/tmp/a.js", "debugger;"),
      pushFromWorker("/tmp/m.js", "debugger;"),
    ]);

    const attached = binding.attachFinalizer(token);
    assert.throws(() => attached.share(), /owning/u);
    assert.throws(() => attached.finishJson(), /owning/u);
    attached.close();

    const parsed = JSON.parse(owner.finishJson());
    assert.deepEqual(
      parsed.map(file => file.filePath),
      ["/tmp/a.js", "/tmp/m.js", "/tmp/z.js"],
    );
    for (const file of parsed) {
      assert.equal(file.errorCount, 1);
      assert.equal(file.source, "debugger;");
    }
    owner.close();
    assert.throws(() => binding.attachFinalizer(token), /Unknown|closed/u);
  },
);

test(
  "rawParseStream parses pushed batches incrementally in order",
  { skip: binding === undefined },
  t => {
    const directory = mkdtempSync(join(tmpdir(), "lintrs-stream-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const a = join(directory, "a.ts");
    const b = join(directory, "b.ts");
    writeFileSync(a, "export const a = 1;\n");
    writeFileSync(b, "export const b = 2;\n");

    const parser = binding.rawParseStream();
    t.after(() => parser.close());
    parser.push(
      JSON.stringify([{ path: a, sourceType: "module", earlyErrors: false }]),
    );
    const first = parser.next();
    assert.ok(Array.isArray(first));
    assert.equal(typeof first[0], "number");

    parser.push(
      JSON.stringify([{ path: b, sourceType: "module", earlyErrors: false }]),
    );
    parser.end();
    const second = parser.next();
    assert.ok(Array.isArray(second));
    assert.equal(typeof second[0], "number");
    assert.equal(parser.next(), null);
  },
);

test(
  "pushCleanBatch accepts direct string arrays and respects dropClean",
  { skip: binding === undefined },
  t => {
    const keepFin = binding.createFinalizer(
      JSON.stringify(["no-debugger"]),
      false,
      false,
    );
    t.after(() => keepFin.close());
    assert.equal(keepFin.dropsClean(), false);
    keepFin.pushCleanBatch(["/b.ts", "/a.ts"]);
    keepFin.pushCleanBatch(JSON.stringify(["/c.ts"]));
    const kept = JSON.parse(keepFin.finishJson());
    assert.deepEqual(
      kept.map(r => [r.filePath, r.errorCount, r.warningCount]),
      [
        ["/a.ts", 0, 0],
        ["/b.ts", 0, 0],
        ["/c.ts", 0, 0],
      ],
    );

    const dropFin = binding.createFinalizer(
      JSON.stringify(["no-debugger"]),
      false,
      true,
    );
    t.after(() => dropFin.close());
    assert.equal(dropFin.dropsClean(), true);
    dropFin.pushCleanBatch(["/b.ts", "/a.ts"]);
    assert.deepEqual(JSON.parse(dropFin.finishJson()), []);
  },
);

test(
  "releaseSharedSnapshot frees shared snapshots idempotently",
  { skip: binding === undefined },
  t => {
    const directory = mkdtempSync(join(tmpdir(), "lintrs-release-shared-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, "mod.ts");
    writeFileSync(file, "export const n: number = 42;\n");

    const owner = binding.createSession(directory);
    t.after(() => owner.close());
    const token = owner.share();
    const attached = binding.attachSession(token);
    t.after(() => attached.close());

    const params = JSON.stringify({
      createPrograms: [
        { rootFiles: [file], compilerOptions: { strict: true, target: 9 } },
      ],
    });
    const created = JSON.parse(attached.request("createSnapshot", params));
    assert.equal(JSON.parse(owner.timing()).shared.snapshotCount, 1);

    // First releaseSharedSnapshot frees the snapshot; repeated calls are no-ops.
    attached.releaseSharedSnapshot(created.snapshot);
    attached.releaseSharedSnapshot(created.snapshot);
    owner.releaseSharedSnapshot(created.snapshot);
    assert.equal(JSON.parse(owner.timing()).shared.snapshotCount, 0);

    // Re-requesting after release creates a fresh usable snapshot.
    const recreated = JSON.parse(attached.request("createSnapshot", params));
    assert.notEqual(recreated.snapshot, created.snapshot);
    assert.equal(JSON.parse(owner.timing()).shared.snapshotCount, 1);
  },
);
