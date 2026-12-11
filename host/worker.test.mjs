import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";

import {
  expandFlagFiles,
  parseRequestArgs,
  readJsonObjects,
} from "./persistent-worker.mjs";
import {
  binary,
  comparable,
  fixture,
  oracle,
  root,
} from "./test-support/fixture.mjs";

const hostDir = resolve(import.meta.dirname);

function makeTempDir(t, prefix = ".fixture-worker-") {
  const dir = mkdtempSync(join(hostDir, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  return dir;
}

function runWorkerBatch(flags, input, cwd = root, extraEnv = {}) {
  return spawnSync(binary, flags, {
    cwd,
    input,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...extraEnv },
  });
}

function parseLines(text) {
  const lines = text
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean);
  return lines.map(line => JSON.parse(line));
}

/** An interactive `--worker` session: one request in flight at a time. */
function startWorker(t, cwd, flags = ["--worker"]) {
  const child = spawn(binary, flags, { cwd, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  let stdout = "";
  let stderr = "";
  let waiting;
  child.stderr.on("data", chunk => {
    stderr += chunk.toString();
  });
  child.stdout.on("data", chunk => {
    stdout += chunk.toString();
    const newline = stdout.indexOf("\n");
    if (newline !== -1 && waiting !== undefined) {
      const line = stdout.slice(0, newline);
      stdout = stdout.slice(newline + 1);
      const resolveLine = waiting;
      waiting = undefined;
      resolveLine(JSON.parse(line));
    }
  });
  return {
    request(value) {
      const response = new Promise(resolveLine => {
        waiting = resolveLine;
      });
      child.stdin.write(`${JSON.stringify(value)}\n`);
      return response;
    },
    stderr: () => stderr,
    /** Closes stdin; resolves with the exit code and any unread stdout. */
    async close() {
      child.stdin.end();
      const code = await new Promise(resolveExit =>
        child.once("close", resolveExit),
      );
      return { code, stdout, stderr };
    },
  };
}

/** Rewrites `path` and moves its mtime ahead, so the edit is always seen. */
function edit(path, content) {
  writeFileSync(path, content);
  const future = new Date(Date.now() + 5000);
  utimesSync(path, future, future);
}

const tsConfig = rules => `import ts from "typescript-eslint";
export default [{
  files: ["**/*.ts"],
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: ${JSON.stringify(rules)},
}];
`;

test("--worker NDJSON mode handles sequential requests, cwd/env/config isolation, formats, and errors", t => {
  const pkgA = makeTempDir(t);
  const pkgB = makeTempDir(t);

  writeFileSync(join(pkgA, "clean.ts"), "export const ok = 1;\n");
  writeFileSync(join(pkgA, "problems.ts"), "debugger;\nconsole.log('hi');\n");
  writeFileSync(join(pkgA, "warn-only.ts"), "console.log('warn');\n");
  writeFileSync(
    join(pkgA, "eslint.config.mjs"),
    `import ts from "typescript-eslint";
export default [{
  files: ["**/*.ts"],
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: {
    "no-debugger": "error",
    "no-console": "warn",
  },
}];
`,
  );

  // Separate package with a completely different plugin/rule registry and noisy stdout/stderr.
  writeFileSync(join(pkgB, "bad.ts"), "export const answer = 42;\n");
  writeFileSync(
    join(pkgB, "eslint.config.mjs"),
    `import ts from "typescript-eslint";
const noisyPlugin = {
  rules: {
    "flag-answer": {
      meta: { type: "problem", schema: [] },
      create(context) {
        console.log("NOISY_RULE_STDOUT");
        console.error("NOISY_RULE_STDERR");
        return {
          Identifier(node) {
            if (node.name === "answer") {
              context.report({ node, message: "Avoid answer" });
            }
          },
        };
      },
    },
  },
};
export default [{
  files: ["**/*.ts"],
  plugins: { noisy: noisyPlugin },
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: { "noisy/flag-answer": "error" },
}];
`,
  );

  const requests = [
    JSON.stringify({
      id: "clean",
      cwd: pkgA,
      args: ["-c", "eslint.config.mjs", "clean.ts"],
    }),
    JSON.stringify({
      id: "json-all",
      cwd: pkgA,
      args: ["-c", "eslint.config.mjs", "-f", "json", "problems.ts"],
    }),
    JSON.stringify({
      id: "json-quiet",
      cwd: pkgA,
      args: [
        "-c",
        "eslint.config.mjs",
        "--quiet",
        "--format",
        "json",
        "problems.ts",
      ],
    }),
    JSON.stringify({
      id: "quiet-warn-only",
      cwd: pkgA,
      args: ["-c", "eslint.config.mjs", "--quiet", "warn-only.ts"],
    }),
    JSON.stringify({
      id: "pkg-b-noisy",
      cwd: pkgB,
      args: ["-c", "eslint.config.mjs", "bad.ts"],
    }),
    JSON.stringify({
      id: "bad-flag",
      cwd: pkgA,
      args: ["--definitely-unknown-flag"],
    }),
    "not valid json at all",
    JSON.stringify({
      id: "after-errors",
      cwd: pkgA,
      args: ["-c", "eslint.config.mjs", "clean.ts"],
    }),
  ];

  const proc = runWorkerBatch(["--worker"], `${requests.join("\n")}\n`);
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(proc.stderr, "");

  const responses = parseLines(proc.stdout);
  assert.equal(responses.length, requests.length);

  // 1. Clean lint
  assert.equal(responses[0].id, "clean");
  assert.equal(responses[0].exitCode, 0);
  assert.equal(responses[0].stderr, "");

  // 2. JSON with both error + warning
  assert.equal(responses[1].id, "json-all");
  assert.equal(responses[1].exitCode, 1);
  assert.equal(responses[1].stderr, "");
  const jsonAll = JSON.parse(responses[1].stdout);
  assert.equal(jsonAll.length, 1);
  assert.equal(jsonAll[0].errorCount, 1);
  assert.equal(jsonAll[0].warningCount, 1);

  // 3. --quiet filters out warnings
  assert.equal(responses[2].id, "json-quiet");
  assert.equal(responses[2].exitCode, 1);
  const jsonQuiet = JSON.parse(responses[2].stdout);
  assert.equal(jsonQuiet.length, 1);
  assert.equal(jsonQuiet[0].errorCount, 1);
  assert.equal(jsonQuiet[0].warningCount, 0);

  // 4. --quiet on warning-only file exits 0
  assert.equal(responses[3].id, "quiet-warn-only");
  assert.equal(responses[3].exitCode, 0);

  // 5. Different rule registry + captured console.log/console.error
  assert.equal(responses[4].id, "pkg-b-noisy");
  assert.equal(responses[4].exitCode, 1);
  assert.match(responses[4].stdout, /NOISY_RULE_STDOUT/u);
  assert.match(
    responses[4].stdout,
    /Avoid answer \[Error\/noisy\/flag-answer\]/u,
  );
  assert.match(responses[4].stderr, /NOISY_RULE_STDERR/u);

  // 6. Invalid flag -> exitCode 2, worker keeps running
  assert.equal(responses[5].id, "bad-flag");
  assert.equal(responses[5].exitCode, 2);
  assert.equal(responses[5].stdout, "");
  assert.match(responses[5].stderr, /lintrs:/u);

  // 7. Malformed JSON line -> exitCode 2, worker keeps running
  assert.equal(responses[6].exitCode, 2);
  assert.match(responses[6].stderr, /invalid request JSON/u);

  // 8. Subsequent valid request still succeeds
  assert.equal(responses[7].id, "after-errors");
  assert.equal(responses[7].exitCode, 0);
  assert.equal(responses[7].stderr, "");
});

test("--persistent_worker Bazel JSON mode supports multi-line/concatenated requests, @flagfile, sandboxDir, ignored cancels, and clean stdout framing", t => {
  const dir = makeTempDir(t);
  const sandbox = join(dir, "sandbox-a");
  mkdirSync(sandbox, { recursive: true });
  writeFileSync(
    join(sandbox, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );

  writeFileSync(join(dir, "bad.ts"), "debugger;\n");
  writeFileSync(join(dir, "clean.ts"), "export const x = 1;\n");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import ts from "typescript-eslint";
const chatty = {
  rules: {
    "chatty-check": {
      meta: { type: "problem", schema: [] },
      create() {
        console.log("PLUGIN_LOG_CAPTURED");
        return {};
      },
    },
  },
};
export default [{
  files: ["**/*.ts"],
  plugins: { chatty },
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: {
    "no-debugger": "error",
    "chatty/chatty-check": "error",
  },
}];
`,
  );

  // Bazel-style @params flagfile (multiline format)
  const paramsPath = join(dir, "lint.params");
  writeFileSync(
    paramsPath,
    [
      "-c",
      join(dir, "eslint.config.mjs"),
      "-f",
      "json",
      join(dir, "bad.ts"),
    ].join("\n") + "\n",
  );

  // Sandbox directory with its own config and clean file
  writeFileSync(join(sandbox, "ok.ts"), "export const s = 2;\n");
  writeFileSync(
    join(sandbox, "eslint.config.mjs"),
    `import ts from "typescript-eslint";
export default [{
  files: ["**/*.ts"],
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: { "no-debugger": "error" },
}];
`,
  );

  // Mix pretty-printed multi-line JSON and concatenated JSON objects on stdin.
  const prettyReq1 = JSON.stringify(
    {
      requestId: 1,
      arguments: [`@${paramsPath}`],
    },
    null,
    2,
  );
  const concatCancelAndSandbox =
    JSON.stringify({ requestId: 2, cancel: true }) +
    JSON.stringify({
      requestId: 3,
      sandboxDir: sandbox,
      arguments: ["-c", "eslint.config.mjs", "ok.ts"],
    });
  const badReq = JSON.stringify({
    requestId: 4,
    arguments: ["--bogus-bazel-arg"],
  });
  const cleanReq = JSON.stringify({
    requestId: 5,
    arguments: ["-c", join(dir, "eslint.config.mjs"), join(dir, "clean.ts")],
  });

  const payload = `${prettyReq1}\n${concatCancelAndSandbox}\n${badReq}\n${cleanReq}\n`;
  const proc = runWorkerBatch(["--persistent_worker"], payload, dir);
  assert.equal(proc.status, 0, proc.stderr);

  // Every stdout line must be a valid JSON WorkResponse (zero stdout pollution).
  const responses = parseLines(proc.stdout);
  // The cancel gets no response: request 1 was already answered.
  assert.equal(responses.length, 4, proc.stdout);
  assert.ok(responses.every(response => response.wasCancelled === undefined));

  // 1. @params expansion + console.log captured inside output
  assert.equal(responses[0].requestId, 1);
  assert.equal(responses[0].exitCode, 1);
  assert.match(responses[0].output, /PLUGIN_LOG_CAPTURED/u);
  assert.match(responses[0].output, /"ruleId":"no-debugger"/u);

  // 2. sandboxDir isolation
  assert.equal(responses[1].requestId, 3);
  assert.equal(responses[1].exitCode, 0);

  // 3. invalid argument -> exitCode 2 in WorkResponse, worker stays alive
  assert.equal(responses[2].requestId, 4);
  assert.equal(responses[2].exitCode, 2);
  assert.match(responses[2].output, /lintrs:/u);

  // 4. follow-up clean lint still succeeds
  assert.equal(responses[3].requestId, 5);
  assert.equal(responses[3].exitCode, 0);
  assert.match(responses[3].output, /PLUGIN_LOG_CAPTURED/u);
});

test("a lint thread is reused while the environment is unchanged, re-evaluating factory exports per request with the request's cwd", t => {
  const dir = makeTempDir(t);
  const subA = join(dir, "sub-a");
  const subB = join(dir, "sub-b");
  mkdirSync(subA, { recursive: true });
  mkdirSync(subB, { recursive: true });
  writeFileSync(join(subA, "file.ts"), "debugger;\nconsole.log(1);\n");
  writeFileSync(join(subB, "file.ts"), "debugger;\nconsole.log(1);\n");

  const logFile = join(dir, "side-effects.log");
  const factoryConfig = join(dir, "factory.config.mjs");
  writeFileSync(
    factoryConfig,
    `import { appendFileSync } from "node:fs";
import ts from "typescript-eslint";

appendFileSync(${JSON.stringify(logFile)}, "TOP_LEVEL\\n");

export default function buildConfig() {
  const marker = process.env.LINTRS_TEST_MARKER ?? "unset";
  appendFileSync(${JSON.stringify(logFile)}, \`FACTORY:\${process.cwd()}:\${marker}\\n\`);
  return [{
    files: ["**/*.ts"],
    languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
    rules: marker === "strict"
      ? { "no-debugger": "error", "no-console": "error" }
      : { "no-debugger": "error", "no-console": "off" },
  }];
}
`,
  );

  const requests = [
    {
      id: 1,
      cwd: subA,
      env: { LINTRS_TEST_MARKER: "strict" },
      args: ["-c", factoryConfig, "-f", "json", "file.ts"],
    },
    {
      id: 2,
      cwd: subB,
      // Omit env: LINTRS_TEST_MARKER must be restored to unset!
      args: ["-c", factoryConfig, "-f", "json", "file.ts"],
    },
    {
      id: 3,
      cwd: subA,
      env: { LINTRS_TEST_MARKER: null },
      args: ["-c", factoryConfig, "-f", "json", "file.ts"],
    },
  ];

  const proc = runWorkerBatch(
    ["--worker"],
    `${requests.map(r => JSON.stringify(r)).join("\n")}\n`,
  );
  assert.equal(proc.status, 0, proc.stderr);

  const responses = parseLines(proc.stdout);
  assert.equal(responses.length, 3);

  // Request 1: strict -> 2 errors (no-debugger + no-console)
  assert.equal(responses[0].exitCode, 1);
  assert.equal(JSON.parse(responses[0].stdout)[0].errorCount, 2);

  // Request 2: unset -> 1 error (no-debugger only; env did not leak!)
  assert.equal(responses[1].exitCode, 1);
  assert.equal(JSON.parse(responses[1].stdout)[0].errorCount, 1);

  // Request 3: explicit null -> 1 error
  assert.equal(responses[2].exitCode, 1);
  assert.equal(JSON.parse(responses[2].stdout)[0].errorCount, 1);

  // Request 2 changes the environment, so a fresh thread evaluates the
  // module again; request 3's env changes nothing, so it reuses that thread.
  const events = readFileSync(logFile, "utf8").trim().split("\n");
  assert.deepEqual(events, [
    "TOP_LEVEL",
    `FACTORY:${subA}:strict`,
    "TOP_LEVEL",
    `FACTORY:${subB}:unset`,
    `FACTORY:${subA}:unset`,
  ]);
});

test("edits to the config or a module it imports are seen by the next request", async t => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "sample.ts"), "debugger;\nconsole.log(1);\n");
  const config = join(dir, "eslint.config.mjs");
  const base = join(dir, "base.mjs");
  writeFileSync(base, `export const rules = { "no-debugger": "off" };\n`);
  writeFileSync(
    config,
    `import ts from "typescript-eslint";
import { rules } from "./base.mjs";
export default [{
  files: ["**/*.ts"],
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules,
}];
`,
  );
  const worker = startWorker(t, dir);
  const lintSample = id =>
    worker.request({ id, args: ["-f", "json", "sample.ts"] });
  const ruleIds = response =>
    JSON.parse(response.stdout)[0].messages.map(message => message.ruleId);

  const first = await lintSample(1);
  assert.equal(first.exitCode, 0, first.stderr);
  assert.deepEqual(ruleIds(first), []);

  // Unchanged files reuse the warm thread.
  assert.deepEqual(ruleIds(await lintSample(2)), []);

  edit(base, `export const rules = { "no-debugger": "error" };\n`);
  const second = await lintSample(3);
  assert.equal(second.exitCode, 1, second.stderr);
  assert.deepEqual(ruleIds(second), ["no-debugger"]);

  edit(
    config,
    readFileSync(config, "utf8").replace(
      "rules,",
      `rules: { ...rules, "no-console": "error" },`,
    ),
  );
  const third = await lintSample(4);
  assert.deepEqual(ruleIds(third), ["no-debugger", "no-console"]);

  const { code } = await worker.close();
  assert.equal(code, 0, worker.stderr());
});

test("a config that fails to load recovers once fixed", async t => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "sample.ts"), "debugger;\n");
  const base = join(dir, "base.mjs");
  const config = join(dir, "eslint.config.mjs");
  writeFileSync(base, `throw new Error("BASE_BROKEN");\n`);
  writeFileSync(
    config,
    `import ts from "typescript-eslint";
import "./base.mjs";
import { rules } from "./rules.mjs";
export default [{
  files: ["**/*.ts"],
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules,
}];
`,
  );
  const worker = startWorker(t, dir);
  const lintSample = id => worker.request({ id, args: ["sample.ts"] });

  // ./rules.mjs does not exist yet: linking fails.
  const missing = await lintSample(1);
  assert.equal(missing.exitCode, 2);
  assert.match(missing.stderr, /rules\.mjs/u);

  writeFileSync(
    join(dir, "rules.mjs"),
    `export const rules = { "no-debugger": "error" };\n`,
  );
  // Now base.mjs throws while evaluating.
  const thrown = await lintSample(2);
  assert.equal(thrown.exitCode, 2);
  assert.match(thrown.stderr, /BASE_BROKEN/u);

  edit(base, "export {};\n");
  const fixed = await lintSample(3);
  assert.equal(fixed.exitCode, 1, fixed.stderr);
  assert.match(fixed.stdout, /no-debugger/u);

  const { code } = await worker.close();
  assert.equal(code, 0, worker.stderr());
});

test("stray output between requests and unhandled plugin rejections never corrupt the NDJSON stream", async t => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "sample.ts"), "export const answer = 42;\n");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import ts from "typescript-eslint";
const stray = {
  rules: {
    late: {
      meta: { type: "problem", schema: [] },
      create() {
        setTimeout(() => {
          process.stdout.write("STRAY_STDOUT\\n");
          console.log("STRAY_CONSOLE");
        }, 500);
        return {};
      },
    },
    reject: {
      meta: { type: "problem", schema: [] },
      create() {
        if (process.env.STRAY_MODE === "reject")
          Promise.reject(new Error("PLUGIN_REJECTION"));
        return {};
      },
    },
  },
};
export default [{
  files: ["**/*.ts"],
  plugins: { stray },
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: { "stray/late": "error", "stray/reject": "error" },
}];
`,
  );
  const worker = startWorker(t, dir);
  const first = await worker.request({ id: 1, args: ["sample.ts"] });
  assert.equal(first.exitCode, 0, first.stderr);
  // Let the plugin's timer write between requests.
  const deadline = Date.now() + 10_000;
  while (!/STRAY_CONSOLE/u.test(worker.stderr()) && Date.now() < deadline)
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  assert.match(worker.stderr(), /STRAY_STDOUT/u);
  assert.match(worker.stderr(), /STRAY_CONSOLE/u);

  const second = await worker.request({ id: 2, args: ["sample.ts"] });
  assert.equal(second.id, 2);
  assert.equal(second.exitCode, 0, second.stderr);

  // An unhandled rejection fails its own request; the worker carries on.
  const rejected = await worker.request({
    id: 3,
    env: { STRAY_MODE: "reject" },
    args: ["sample.ts"],
  });
  assert.equal(rejected.id, 3);
  assert.equal(rejected.exitCode, 2);
  assert.match(rejected.stderr, /PLUGIN_REJECTION/u);
  const after = await worker.request({ id: 4, args: ["sample.ts"] });
  assert.equal(after.exitCode, 0, after.stderr);

  const { code, stdout } = await worker.close();
  assert.equal(code, 0, worker.stderr());
  assert.equal(stdout, "");
});

test("startup flags are request defaults that requests can override, and a relative startup --config follows the request's cwd", t => {
  const dir = makeTempDir(t);
  for (const name of ["a", "b"]) {
    const sub = join(dir, name);
    mkdirSync(sub);
    writeFileSync(join(sub, "sample.ts"), "debugger;\nconsole.log(1);\n");
    writeFileSync(
      join(sub, "lint.config.mjs"),
      tsConfig(
        name === "a"
          ? { "no-debugger": "warn", "no-console": "error" }
          : { "no-debugger": "warn", "no-console": "warn" },
      ),
    );
  }
  const requests = [
    { id: "a", cwd: join(dir, "a"), args: ["sample.ts"] },
    { id: "b", cwd: join(dir, "b"), args: ["sample.ts"] },
    { id: "b-loud", cwd: join(dir, "b"), args: ["--no-quiet", "sample.ts"] },
  ];
  const proc = runWorkerBatch(
    ["--worker", "--quiet", "-f", "json", "-c", "lint.config.mjs"],
    `${requests.map(r => JSON.stringify(r)).join("\n")}\n`,
    dir,
  );
  assert.equal(proc.status, 0, proc.stderr);
  const [a, b, loud] = parseLines(proc.stdout);
  assert.equal(a.exitCode, 1, a.stderr);
  assert.deepEqual(
    JSON.parse(a.stdout)[0].messages.map(message => message.ruleId),
    ["no-console"],
  );
  assert.equal(b.exitCode, 0, b.stderr);
  assert.deepEqual(JSON.parse(b.stdout), []);
  assert.equal(loud.exitCode, 0, loud.stderr);
  assert.equal(JSON.parse(loud.stdout)[0].warningCount, 2);
});

test("files a config reads or probes outside the module loader are inputs too", async t => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "sample.ts"), "debugger;\nconsole.log(1);\n");
  const rulesJson = join(dir, "rules.json");
  writeFileSync(rulesJson, JSON.stringify({ "no-debugger": "off" }));
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import { existsSync, readFileSync } from "node:fs";
import ts from "typescript-eslint";
const rules = JSON.parse(readFileSync(new URL("./rules.json", import.meta.url), "utf8"));
let extra = {};
try {
  ({ rules: extra } = await import("./extra.mjs"));
} catch {}
export default () => [{
  files: ["**/*.ts"],
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: {
    ...rules,
    ...extra,
    ...(existsSync("strict.flag") ? { "no-console": "error" } : {}),
  },
}];
`,
  );
  const worker = startWorker(t, dir);
  const ruleIds = async id => {
    const response = await worker.request({
      id,
      args: ["-f", "json", "sample.ts"],
    });
    assert.notEqual(response.exitCode, 2, response.stderr);
    return JSON.parse(response.stdout)[0].messages.map(
      message => message.ruleId,
    );
  };

  assert.deepEqual(await ruleIds(1), []);
  edit(rulesJson, JSON.stringify({ "no-debugger": "error" }));
  assert.deepEqual(await ruleIds(2), ["no-debugger"]);
  // A module the config failed to import, created later.
  writeFileSync(
    join(dir, "extra.mjs"),
    `export const rules = { "no-debugger": "off" };\n`,
  );
  assert.deepEqual(await ruleIds(3), []);
  // A path the config's factory probed, created later.
  writeFileSync(join(dir, "strict.flag"), "");
  assert.deepEqual(await ruleIds(4), ["no-console"]);

  const { code } = await worker.close();
  assert.equal(code, 0, worker.stderr());
});

test("retargeting a symlinked config module is seen by the next request", async t => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "sample.ts"), "debugger;\n");
  writeFileSync(
    join(dir, "off.mjs"),
    `export const rules = { "no-debugger": "off" };\n`,
  );
  writeFileSync(
    join(dir, "error.mjs"),
    `export const rules = { "no-debugger": "error" };\n`,
  );
  const link = join(dir, "rules.mjs");
  symlinkSync("off.mjs", link);
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import ts from "typescript-eslint";
import { rules } from "./rules.mjs";
export default [{
  files: ["**/*.ts"],
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules,
}];
`,
  );
  const worker = startWorker(t, dir);
  const first = await worker.request({ id: 1, args: ["sample.ts"] });
  assert.equal(first.exitCode, 0, first.stderr);
  unlinkSync(link);
  symlinkSync("error.mjs", link);
  const second = await worker.request({ id: 2, args: ["sample.ts"] });
  assert.equal(second.exitCode, 1, second.stderr);
  assert.match(second.stdout, /no-debugger/u);
  const { code } = await worker.close();
  assert.equal(code, 0, worker.stderr());
});

test("ordinary request errors keep the warm thread, and a symlinked cwd resolves like a one-shot run", async t => {
  const dir = makeTempDir(t);
  const project = join(dir, "project");
  mkdirSync(project);
  writeFileSync(join(project, "sample.ts"), "debugger;\n");
  writeFileSync(join(project, "notes.txt"), "not linted\n");
  mkdirSync(join(project, "empty"));
  const log = join(dir, "loads.log");
  writeFileSync(
    join(project, "eslint.config.mjs"),
    `import { appendFileSync } from "node:fs";
import ts from "typescript-eslint";
appendFileSync(${JSON.stringify(log)}, "LOADED\\n");
export default [{
  files: ["**/*.ts"],
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: { "no-debugger": "error" },
}];
`,
  );
  const link = join(dir, "link");
  symlinkSync(project, link);
  const worker = startWorker(t, dir);
  const lint = (id, args) => worker.request({ id, cwd: link, args });

  const first = await lint(1, ["."]);
  assert.equal(first.exitCode, 1, first.stderr);
  assert.match(first.stdout, /no-debugger/u);
  const missing = await lint(2, ["missing.ts"]);
  assert.equal(missing.exitCode, 2);
  const emptyDir = await lint(6, ["--no-warn-ignored", "empty"]);
  assert.equal(emptyDir.exitCode, 2);
  assert.match(emptyDir.stderr, /No files matching the pattern "empty"/u);
  // As in ESLint, an explicit file no config applies to is a warning.
  const unconfigured = await lint(3, ["notes.txt"]);
  assert.equal(unconfigured.exitCode, 0, unconfigured.stderr);
  assert.match(
    unconfigured.stdout,
    /notes\.txt:0:0: File ignored because no matching configuration was supplied\. \[Warning\]/u,
  );
  const quiet = await lint(7, ["--no-warn-ignored", "notes.txt"]);
  assert.equal(quiet.exitCode, 0, quiet.stderr);
  assert.doesNotMatch(quiet.stdout, /notes\.txt/u);
  const badFlag = await lint(4, ["--bogus"]);
  assert.equal(badFlag.exitCode, 2);
  const last = await lint(5, ["sample.ts"]);
  assert.equal(last.exitCode, 1, last.stderr);
  assert.equal(readFileSync(log, "utf8"), "LOADED\n");

  const { code } = await worker.close();
  assert.equal(code, 0, worker.stderr());
});

test("processes writing to fd 1 cannot corrupt either protocol", t => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "sample.ts"), "export const a = 1;\n");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import { spawnSync } from "node:child_process";
import { writeSync } from "node:fs";
import ts from "typescript-eslint";
const loud = {
  rules: {
    spawn: {
      meta: { type: "problem", schema: [] },
      create() {
        spawnSync("sh", ["-c", "echo SPAWNED_CHILD"], { stdio: "inherit" });
        writeSync(1, "RAW_FD_ONE\\n");
        return {};
      },
    },
  },
};
export default [{
  files: ["**/*.ts"],
  plugins: { loud },
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: { "loud/spawn": "error" },
}];
`,
  );
  const ndjson = runWorkerBatch(
    ["--worker"],
    [1, 2, 3]
      .map(id => JSON.stringify({ id, cwd: dir, args: ["sample.ts"] }))
      .join("\n") + "\n",
  );
  assert.equal(ndjson.status, 0, ndjson.stderr);
  const responses = parseLines(ndjson.stdout);
  assert.deepEqual(
    responses.map(response => [response.id, response.exitCode]),
    [
      [1, 0],
      [2, 0],
      [3, 0],
    ],
  );
  assert.match(ndjson.stderr, /SPAWNED_CHILD/u);
  assert.match(ndjson.stderr, /RAW_FD_ONE/u);

  const bazel = runWorkerBatch(
    ["--persistent_worker"],
    [1, 2]
      .map(requestId =>
        JSON.stringify({ requestId, arguments: [join(dir, "sample.ts")] }),
      )
      .join("\n") + "\n",
    dir,
  );
  assert.equal(bazel.status, 0, bazel.stderr);
  assert.deepEqual(
    parseLines(bazel.stdout).map(response => [
      response.requestId,
      response.exitCode,
    ]),
    [
      [1, 0],
      [2, 0],
    ],
  );
});

test("a request env sets LINTRS_MAX_CONCURRENCY as for a one-shot run", t => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "sample.ts"), "debugger;\n");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    tsConfig({ "no-debugger": "error" }),
  );
  const requests = [
    { id: "valid", env: { LINTRS_MAX_CONCURRENCY: "2" } },
    { id: "empty", env: { LINTRS_MAX_CONCURRENCY: "" } },
    { id: "invalid", env: { LINTRS_MAX_CONCURRENCY: "zero" } },
    {
      id: "flag-wins",
      env: { LINTRS_MAX_CONCURRENCY: "zero" },
      extra: ["--max-concurrency", "1"],
    },
  ].map(({ id, env, extra = [] }) =>
    JSON.stringify({
      id,
      cwd: dir,
      env,
      args: [...extra, "--concurrency", "auto", "sample.ts"],
    }),
  );
  const proc = runWorkerBatch(["--worker"], `${requests.join("\n")}\n`);
  assert.equal(proc.status, 0, proc.stderr);
  const [valid, empty, invalid, flagWins] = parseLines(proc.stdout);
  assert.equal(valid.exitCode, 1, valid.stderr);
  assert.equal(empty.exitCode, 1, empty.stderr);
  assert.equal(invalid.exitCode, 2);
  assert.equal(
    invalid.stderr,
    "lintrs: Error: LINTRS_MAX_CONCURRENCY: expected a positive integer, found `zero`\n",
  );
  assert.equal(flagWins.exitCode, 1, flagWins.stderr);
});

test("--worker-max-rss answers every request already received before exiting", t => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "ok.ts"), "export const a = 1;\n");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    tsConfig({ "no-debugger": "error" }),
  );
  const ndjson = runWorkerBatch(
    ["--worker", "--worker-max-rss", "1"],
    [1, 2, 3]
      .map(id => JSON.stringify({ id, cwd: dir, args: ["ok.ts"] }))
      .join("\n") + "\n",
  );
  assert.equal(ndjson.status, 0, ndjson.stderr);
  assert.deepEqual(
    parseLines(ndjson.stdout).map(response => [response.id, response.exitCode]),
    [
      [1, 0],
      [2, 0],
      [3, 0],
    ],
  );
  const bazel = runWorkerBatch(
    ["--persistent_worker", "--worker-max-rss", "1"],
    [1, 2]
      .map(requestId =>
        JSON.stringify({ requestId, arguments: [join(dir, "ok.ts")] }),
      )
      .join(""),
    dir,
  );
  assert.equal(bazel.status, 0, bazel.stderr);
  assert.deepEqual(
    parseLines(bazel.stdout).map(response => response.requestId),
    [1, 2],
  );
});

test("typed rules across multiple projects in one persistent worker have zero state bleed", async t => {
  const first = fixture(t, {
    typed: true,
    rules: {
      "@typescript-eslint/no-unsafe-unary-minus": "error",
      "@typescript-eslint/no-explicit-any": ["error", { fixToUnknown: true }],
    },
    source:
      "export const unsafe: any = 'first';\nexport const text: string = 'text';\n-text;\n",
  });
  const second = fixture(t, {
    typed: true,
    rules: {
      "@typescript-eslint/no-unsafe-unary-minus": "warn",
      "@typescript-eslint/no-explicit-any": ["warn", { fixToUnknown: false }],
    },
    source:
      "export const unsafe: any = 'second';\nexport const num: number = 42;\n-num;\n",
  });

  const sequence = [first, second, first, second];
  const requests = sequence.map((f, index) => ({
    id: index,
    cwd: f.dir,
    args: ["-c", f.config, "-f", "json", f.file],
  }));

  const proc = runWorkerBatch(
    ["--worker"],
    `${requests.map(r => JSON.stringify(r)).join("\n")}\n`,
  );
  assert.equal(proc.status, 0, proc.stderr);

  const responses = parseLines(proc.stdout);
  assert.equal(responses.length, sequence.length);

  const expectedFirst = await oracle(first);
  const expectedSecond = await oracle(second);
  const expectedList = [
    expectedFirst,
    expectedSecond,
    expectedFirst,
    expectedSecond,
  ];

  for (let i = 0; i < sequence.length; i++) {
    const res = responses[i];
    assert.equal(res.id, i);
    assert.equal(res.stderr, "");
    const actual = JSON.parse(res.stdout)[0];
    const expected = expectedList[i];
    assert.equal(res.exitCode, expected.errorCount > 0 ? 1 : 0);
    assert.deepEqual(
      actual.messages.map(comparable),
      expected.messages.map(comparable),
    );
  }
});

test("typed rules with the in-process native binding release sessions cleanly across requests", async t => {
  const nativeBin = join(root, "target/lintrs-native/bin/lintrs");
  const nativeLib = join(root, "target/lintrs-native/lib/liblintrs.node");
  let exists = false;
  try {
    readFileSync(nativeLib);
    exists = true;
  } catch {}
  if (!exists) {
    t.skip("native binding not built");
    return;
  }

  const projA = fixture(t, {
    typed: true,
    rules: {
      "@typescript-eslint/no-unsafe-unary-minus": "error",
      "@typescript-eslint/no-explicit-any": ["error", { fixToUnknown: true }],
    },
    source:
      "export const unsafe: any = 'a';\nexport const s: string = 's';\n-s;\n",
  });
  const projB = fixture(t, {
    typed: true,
    rules: {
      "@typescript-eslint/no-unsafe-unary-minus": "error",
    },
    source: "export const n: number = 10;\nexport const neg = -n;\n",
  });

  const requests = [
    {
      id: "a1",
      cwd: projA.dir,
      args: ["-c", projA.config, "-f", "json", projA.file],
    },
    {
      id: "b1",
      cwd: projB.dir,
      args: ["-c", projB.config, "-f", "json", projB.file],
    },
    {
      id: "a2",
      cwd: projA.dir,
      args: ["-c", projA.config, "-f", "json", projA.file],
    },
    {
      id: "b2",
      cwd: projB.dir,
      args: ["-c", projB.config, "-f", "json", projB.file],
    },
  ];

  const proc = spawnSync(nativeBin, ["--worker"], {
    cwd: root,
    input: `${requests.map(r => JSON.stringify(r)).join("\n")}\n`,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env },
  });
  assert.equal(proc.status, 0, proc.stderr);

  const responses = parseLines(proc.stdout);
  assert.equal(responses.length, 4);

  const expectedA = await oracle(projA);
  const expectedB = await oracle(projB);

  for (const [index, expected] of [
    expectedA,
    expectedB,
    expectedA,
    expectedB,
  ].entries()) {
    const res = responses[index];
    assert.equal(res.stderr, "");
    assert.equal(res.exitCode, expected.errorCount > 0 ? 1 : 0);
    const actual = JSON.parse(res.stdout)[0];
    assert.deepEqual(
      actual.messages.map(comparable),
      expected.messages.map(comparable),
    );
  }
});

test("--worker supports --print-config and --concurrency without corrupting framing", t => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "a.ts"), "debugger;\n");
  writeFileSync(join(dir, "b.ts"), "export const b = 2;\n");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import ts from "typescript-eslint";
export default [{
  files: ["**/*.ts"],
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: { "no-debugger": "error" },
}];
`,
  );

  const requests = [
    {
      id: "print",
      cwd: dir,
      args: ["-c", "eslint.config.mjs", "--print-config", "a.ts"],
    },
    {
      id: "print-invalid",
      cwd: dir,
      args: ["-c", "eslint.config.mjs", "--print-config", "a.ts", "b.ts"],
    },
    {
      id: "parallel",
      cwd: dir,
      args: [
        "-c",
        "eslint.config.mjs",
        "--concurrency",
        "2",
        "-f",
        "json",
        "a.ts",
        "b.ts",
      ],
    },
  ];

  const proc = runWorkerBatch(
    ["--worker"],
    `${requests.map(r => JSON.stringify(r)).join("\n")}\n`,
  );
  assert.equal(proc.status, 0, proc.stderr);

  const responses = parseLines(proc.stdout);
  assert.equal(responses.length, 3);

  assert.equal(responses[0].id, "print");
  assert.equal(responses[0].exitCode, 0);
  const printed = JSON.parse(responses[0].stdout);
  assert.deepEqual(printed.rules["no-debugger"], [2]);

  assert.equal(responses[1].id, "print-invalid");
  assert.equal(responses[1].exitCode, 2);
  assert.match(
    responses[1].stderr,
    /--print-config option must be used with exactly one file name/u,
  );

  assert.equal(responses[2].id, "parallel");
  assert.equal(responses[2].exitCode, 1);
  const parallelResults = JSON.parse(responses[2].stdout);
  assert.equal(parallelResults.length, 2);
  assert.equal(parallelResults[0].errorCount, 1);
  assert.equal(parallelResults[1].errorCount, 0);
});

test("--worker-max-rss exits cleanly right after finishing a response even while stdin stays open", async t => {
  const dir = makeTempDir(t);
  writeFileSync(join(dir, "ok.ts"), "export const a = 1;\n");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import ts from "typescript-eslint";
export default [{
  files: ["**/*.ts"],
  languageOptions: { parser: ts.parser, ecmaVersion: 2024 },
  rules: { "no-debugger": "error" },
}];
`,
  );

  for (const [modeFlag, requestLine, checkResponse] of [
    [
      "--worker",
      JSON.stringify({
        id: "rss-1",
        cwd: dir,
        args: ["-c", "eslint.config.mjs", "ok.ts"],
      }),
      res => {
        assert.equal(res.id, "rss-1");
        assert.equal(res.exitCode, 0);
      },
    ],
    [
      "--persistent_worker",
      JSON.stringify({
        requestId: 7,
        arguments: ["-c", join(dir, "eslint.config.mjs"), join(dir, "ok.ts")],
      }),
      res => {
        assert.equal(res.requestId, 7);
        assert.equal(res.exitCode, 0);
      },
    ],
  ]) {
    // 1 MiB threshold is guaranteed below Node's baseline RSS (~50+ MiB).
    const child = spawn(binary, [modeFlag, "--worker-max-rss", "1"], {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", chunk => {
      stderr += chunk.toString();
    });

    // Write request WITHOUT closing stdin; the worker must exit on its own.
    child.stdin.write(`${requestLine}\n`);

    const code = await new Promise((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectExit(
          new Error(`${modeFlag} did not recycle on --worker-max-rss`),
        );
      }, 15_000);
      child.once("close", exitCode => {
        clearTimeout(timer);
        resolveExit(exitCode);
      });
    });

    assert.equal(code, 0, `${modeFlag} stderr: ${stderr}`);
    const responses = parseLines(stdout);
    assert.equal(responses.length, 1);
    checkResponse(responses[0]);
  }
});

test("readJsonObjects handles arbitrary chunk splits, strings with braces, and concatenated objects", async () => {
  const input =
    '  {\n  "requestId": 1,\n  "arguments": ["a { } \\"}\\" b"]\n}' +
    '{"requestId":2,"arguments":["c"]}\n';
  // Split into tiny 3-byte chunks to exercise incremental framing.
  const chunks = [];
  for (let i = 0; i < input.length; i += 3) {
    chunks.push(input.slice(i, i + 3));
  }
  const stream = Readable.from(chunks);
  const items = [];
  for await (const item of readJsonObjects(stream)) {
    items.push(item);
  }
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], {
    ok: true,
    value: { requestId: 1, arguments: ['a { } "}" b'] },
  });
  assert.deepEqual(items[1], {
    ok: true,
    value: { requestId: 2, arguments: ["c"] },
  });
});

test("expandFlagFiles reads Bazel multiline flagfiles verbatim", t => {
  const dir = makeTempDir(t);
  writeFileSync(
    join(dir, "lint.params"),
    "-c\neslint.config.mjs\n\n'quoted.ts'\n@scope/x.ts\n@@double.ts\n",
  );
  const expanded = expandFlagFiles(
    ["@lint.params", "@@literal-at", "extra.ts"],
    dir,
  );
  assert.deepEqual(expanded, [
    "-c",
    "eslint.config.mjs",
    "",
    "'quoted.ts'",
    "@scope/x.ts",
    "@@double.ts",
    "@literal-at",
    "extra.ts",
  ]);
});

test("worker requests parse --concurrency and --max-concurrency as the CLI does", () => {
  assert.equal(parseRequestArgs(["--concurrency", "+2"]).concurrency, 2);
  assert.equal(parseRequestArgs([]).concurrency, "off");
  assert.equal(
    parseRequestArgs([], { concurrency: "auto" }).concurrency,
    "auto",
  );
  assert.throws(
    () => parseRequestArgs(["--concurrency", "auto:4"]),
    /--concurrency/u,
  );
  assert.equal(parseRequestArgs([], { maxConcurrency: 3 }).maxConcurrency, 3);
  assert.equal(
    parseRequestArgs(["--max-concurrency", "2"], { maxConcurrency: 3 })
      .maxConcurrency,
    2,
  );
  assert.throws(
    () => parseRequestArgs(["--max-concurrency", "0"]),
    /--max-concurrency/u,
  );
});

test("worker requests negate only --quiet and --require-native", () => {
  assert.equal(parseRequestArgs(["--no-quiet"], { quiet: true }).quiet, false);
  assert.equal(parseRequestArgs(["--no-quiet", "--quiet"]).quiet, true);
  assert.equal(
    parseRequestArgs(["--no-require-native"], { requireNative: true })
      .requireNative,
    false,
  );
  assert.doesNotThrow(() => parseRequestArgs(["--no-config-lookup"]));
  assert.throws(() => parseRequestArgs(["--no-no-config-lookup"]), /Unknown/u);
  assert.throws(() => parseRequestArgs(["--no-format"]), /Unknown/u);
  assert.equal(parseRequestArgs(["--max-warnings", "-1"]).maxWarnings, -1);
  assert.equal(parseRequestArgs(["--max-warnings", "0"]).maxWarnings, 0);
  assert.equal(
    parseRequestArgs(["--warn-ignored"], { noWarnIgnored: true }).noWarnIgnored,
    false,
  );
  assert.equal(
    parseRequestArgs(["--inline-config"], { noInlineConfig: true })
      .noInlineConfig,
    false,
  );
  assert.equal(
    parseRequestArgs(["--error-on-unmatched-pattern"], {
      noErrorOnUnmatchedPattern: true,
    }).noErrorOnUnmatchedPattern,
    false,
  );
  assert.doesNotThrow(() =>
    parseRequestArgs([
      "--cache",
      "--cache-location",
      ".eslintcache",
      "--cache-strategy",
      "content",
    ]),
  );
  assert.throws(
    () => parseRequestArgs(["--cache-strategy", "bogus"]),
    /cache-strategy/u,
  );
});

test("a request env's LINTRS_MAX_CONCURRENCY applies unless --max-concurrency is given", () => {
  const env = value => ({ LINTRS_MAX_CONCURRENCY: value });
  assert.equal(parseRequestArgs([], {}, env("3")).maxConcurrency, 3);
  assert.equal(
    parseRequestArgs([], { maxConcurrency: 4 }, env("")).maxConcurrency,
    undefined,
  );
  assert.equal(
    parseRequestArgs([], { maxConcurrency: 4 }, env(null)).maxConcurrency,
    undefined,
  );
  assert.equal(
    parseRequestArgs([], { maxConcurrency: 4 }, {}).maxConcurrency,
    4,
  );
  assert.equal(
    parseRequestArgs(["--max-concurrency", "2"], {}, env("x")).maxConcurrency,
    2,
  );
  assert.throws(
    () => parseRequestArgs([], {}, env("0")),
    /LINTRS_MAX_CONCURRENCY: expected a positive integer, found `0`/u,
  );
});

test("worker requests parse -o/--output-file and custom -f/--format", () => {
  const parsed = parseRequestArgs([
    "-f",
    "./tools/formatter.js",
    "-o",
    "out/report.txt",
    "src/a.ts",
  ]);
  assert.equal(parsed.format, "./tools/formatter.js");
  assert.equal(parsed.outputFile, "out/report.txt");
  assert.deepEqual(parsed.paths, ["src/a.ts"]);

  assert.equal(
    parseRequestArgs(["--output-file=report.json"]).outputFile,
    "report.json",
  );
  assert.throws(() => parseRequestArgs(["-f", ""]), /--format/u);
  assert.throws(() => parseRequestArgs(["-o", ""]), /--output-file/u);
});

test("persistent worker supports -o/--output-file, custom formatters, and formatter hot reload", async t => {
  const dir = makeTempDir(t, ".fixture-worker-fmt-");
  const config = join(dir, "eslint.config.mjs");
  writeFileSync(
    config,
    `export default [{ files: ['**/*.js'], rules: { 'no-debugger': 'error' } }];\n`,
  );
  writeFileSync(join(dir, "bad.js"), "debugger;\n");
  const formatterPath = join(dir, "custom-fmt.mjs");
  writeFileSync(
    formatterPath,
    `export default (results, data) => \`v1:\${results[0].errorCount}:\${typeof results[0].source}:\${data.rulesMeta['no-debugger']?.type}\`;\n`,
  );

  const worker = startWorker(t, dir);
  const first = await worker.request({
    id: 1,
    cwd: dir,
    args: [
      "-c",
      "eslint.config.mjs",
      "-f",
      "./custom-fmt.mjs",
      "-o",
      "nested/out.txt",
      "bad.js",
    ],
  });
  assert.equal(first.exitCode, 1, first.stderr);
  assert.equal(first.stdout, "");
  assert.equal(
    readFileSync(join(dir, "nested", "out.txt"), "utf8"),
    "v1:1:string:problem",
  );

  // Editing the custom formatter file on disk retires the lint thread so the
  // next request picks up the updated formatter.
  writeFileSync(
    formatterPath,
    `export default results => \`v2:\${results[0].errorCount}\`;\n`,
  );
  const future = new Date(Date.now() + 2000);
  utimesSync(formatterPath, future, future);

  const second = await worker.request({
    id: 2,
    cwd: dir,
    args: ["-c", "eslint.config.mjs", "-f", "./custom-fmt.mjs", "bad.js"],
  });
  assert.equal(second.exitCode, 1, second.stderr);
  assert.equal(second.stdout, "v2:1\n");

  const { code } = await worker.close();
  assert.equal(code, 0);
});

test("bazel --persistent_worker supports -f custom formatter and -o output file via @flagfile", t => {
  const dir = makeTempDir(t, ".fixture-worker-bazel-fmt-");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `export default [{ files: ['**/*.js'], rules: { 'no-debugger': 'error' } }];\n`,
  );
  writeFileSync(join(dir, "bad.js"), "debugger;\n");
  writeFileSync(
    join(dir, "fmt.cjs"),
    `module.exports = results => "BAZEL:" + results[0].messages[0].ruleId;\n`,
  );
  writeFileSync(
    join(dir, "flags.txt"),
    [
      "-c",
      "eslint.config.mjs",
      "-f",
      "./fmt.cjs",
      "-o",
      "bazel-out/report.txt",
      "bad.js",
      "",
    ].join("\n"),
  );

  const run = runWorkerBatch(
    ["--persistent_worker"],
    `${JSON.stringify({ requestId: 7, arguments: ["@flags.txt"], sandboxDir: dir })}\n`,
    dir,
  );
  assert.equal(run.status, 0, run.stderr);
  const [response] = parseLines(run.stdout);
  assert.equal(response.requestId, 7);
  assert.equal(response.exitCode, 1);
  assert.equal(response.output, "");
  assert.equal(
    readFileSync(join(dir, "bazel-out", "report.txt"), "utf8"),
    "BAZEL:no-debugger",
  );
});

test("--worker supports --fix, --fix-dry-run, --fix-type, and flag negations", async t => {
  assert.deepEqual(
    parseRequestArgs(["--fix", "--fix-type", "problem,layout", "a.js"]),
    {
      config: "eslint.config.mjs",
      format: "unix",
      outputFile: undefined,
      quiet: false,
      maxWarnings: undefined,
      requireNative: false,
      noWarnIgnored: false,
      noErrorOnUnmatchedPattern: false,
      noInlineConfig: false,
      fix: true,
      fixDryRun: false,
      fixType: ["problem", "layout"],
      filesReport: undefined,
      concurrency: "off",
      maxConcurrency: undefined,
      printConfig: undefined,
      paths: ["a.js"],
    },
  );
  assert.deepEqual(
    parseRequestArgs(["--no-fix", "--fix-dry-run", "--no-fix-type", "a.js"], {
      fix: true,
      fixType: ["problem"],
    }),
    {
      config: "eslint.config.mjs",
      format: "unix",
      outputFile: undefined,
      quiet: false,
      maxWarnings: undefined,
      requireNative: false,
      noWarnIgnored: false,
      noErrorOnUnmatchedPattern: false,
      noInlineConfig: false,
      fix: false,
      fixDryRun: true,
      fixType: undefined,
      filesReport: undefined,
      concurrency: "off",
      maxConcurrency: undefined,
      printConfig: undefined,
      paths: ["a.js"],
    },
  );
  assert.throws(
    () => parseRequestArgs(["--fix", "--fix-dry-run", "a.js"]),
    /cannot be used together/u,
  );
  assert.throws(
    () => parseRequestArgs(["--fix-type", "problem", "a.js"]),
    /requires either --fix or --fix-dry-run/u,
  );
  // A request turning fixing off drops the startup fix types with it.
  const unfixed = parseRequestArgs(["--no-fix", "a.js"], {
    fix: true,
    fixType: ["layout"],
  });
  assert.equal(unfixed.fix, false);
  assert.equal(unfixed.fixDryRun, false);
  assert.equal(unfixed.fixType, undefined);
  // So does a request that only prints a config, as in ESLint.
  assert.equal(
    parseRequestArgs(["--print-config", "a.js"], {
      fix: true,
      fixType: ["layout"],
    }).printConfig,
    "a.js",
  );
  assert.equal(
    parseRequestArgs(["--print-config", "a.js", "--fix", "--fix-dry-run"])
      .printConfig,
    "a.js",
  );

  const dir = makeTempDir(t, ".fixture-worker-fix-");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    tsConfig({ "no-var": "error", "prefer-const": "error", semi: "error" }),
  );
  const filePath = join(dir, "sample.ts");
  writeFileSync(filePath, "var answer = 42\nexport { answer }\n");

  const worker = startWorker(t, dir);

  const dry = await worker.request({
    id: 1,
    cwd: dir,
    args: [
      "-c",
      "eslint.config.mjs",
      "-f",
      "json",
      "--fix-dry-run",
      "--fix-type",
      "layout",
      "sample.ts",
    ],
  });
  assert.equal(dry.exitCode, 1, dry.stderr);
  const [dryResult] = JSON.parse(dry.stdout);
  assert.equal(dryResult.output, "var answer = 42;\nexport { answer };\n");
  assert.equal(dryResult.source, undefined);
  assert.equal(
    readFileSync(filePath, "utf8"),
    "var answer = 42\nexport { answer }\n",
  );

  const fixed = await worker.request({
    id: 2,
    cwd: dir,
    args: ["-c", "eslint.config.mjs", "-f", "json", "--fix", "sample.ts"],
  });
  assert.equal(fixed.exitCode, 0, fixed.stderr);
  const [fixedResult] = JSON.parse(fixed.stdout);
  assert.equal(fixedResult.output, "const answer = 42;\nexport { answer };\n");
  assert.equal(fixedResult.errorCount, 0);
  assert.equal(
    readFileSync(filePath, "utf8"),
    "const answer = 42;\nexport { answer };\n",
  );

  const invalid = await worker.request({
    id: 3,
    cwd: dir,
    args: ["-c", "eslint.config.mjs", "--fix-type", "layout", "sample.ts"],
  });
  assert.equal(invalid.exitCode, 2);
  assert.match(invalid.stderr, /--fix-type/u);

  const { code } = await worker.close();
  assert.equal(code, 0);
});
