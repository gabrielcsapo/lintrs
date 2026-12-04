// `--concurrency <n|auto|off>` end-to-end through the built lintrs binary:
// parallel runs must produce byte-identical diagnostics to `off`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { binary } from "./test-support/fixture.mjs";
import { temporaryDirectory } from "./test-support/temporary.mjs";

import { tsrsSdkRoot } from "./type-services/sdk.mjs";

import { checkStolenOutcomes, workerCount } from "./parallel.mjs";
import { countProjectFiles } from "./type-services.mjs";

test("parallel selection evaluates each file configuration once and tolerates empty slices", t => {
  // Resolved: lintrs reports paths against its working directory, which the
  // OS resolves (macOS's temporary directory sits behind /var -> /private/var).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lintrs-selection-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const trace = join(dir, "selection.log");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import {appendFileSync} from 'node:fs';
import {threadId} from 'node:worker_threads';
export default [{files:[file=>{appendFileSync(${JSON.stringify(trace)},threadId+':'+file+'\\n'); return file.endsWith('/c.ts');}],rules:{'no-debugger':'error'}}];`,
  );
  for (const file of ["a.ts", "b.ts", "c.ts", "d.ts"])
    writeFileSync(join(dir, file), "debugger;");
  const result = spawnSync(
    binary,
    ["-f", "json", "--concurrency", "4", "a.ts", "b.ts", "c.ts", "d.ts"],
    {
      cwd: dir,
      env: process.env,
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 1, result.stderr);
  const files = JSON.parse(result.stdout);
  assert.deepEqual(
    files.map(file => file.filePath),
    [join(dir, "c.ts")],
  );
  assert.equal(files[0].messages[0].ruleId, "no-debugger");
  // Each file once: the main thread selects the first slice itself, and
  // never the workers' files.
  const evaluations = readFileSync(trace, "utf8").trim().split("\n");
  assert.equal(evaluations.length, 4, evaluations.join("\n"));
  const byFile = new Map(
    evaluations.map(line => [
      line.slice(line.indexOf(":") + 1),
      line.slice(0, line.indexOf(":")),
    ]),
  );
  assert.equal(byFile.size, 4, evaluations.join("\n"));
  assert.equal(byFile.get(join(dir, "a.ts")), "0", evaluations.join("\n"));
  for (const file of ["b.ts", "c.ts", "d.ts"])
    assert.notEqual(byFile.get(join(dir, file)), "0", evaluations.join("\n"));
});

const root = resolve(import.meta.dirname, "..");
const nativeBin = join(root, "target/lintrs-native/bin/lintrs");
const nativeBinding = join(root, "target/lintrs-native/lib/liblintrs.node");
const haveNative = existsSync(nativeBin) && existsSync(nativeBinding);
const skipNative =
  !haveNative && process.env.CI === undefined ? "native build missing" : false;

const sdk = haveNative ? tsrsSdkRoot(root) : undefined;

test("parallel runs never read files their config ignores", t => {
  // ESLint never opens an ignored file; the inline-comment scan must not
  // either, or an unreadable (here: not UTF-8) ignored file fails the run.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lintrs-ignored-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `export default [{ignores:["**/*.min.js"]},{files:["**/*.js"],rules:{"no-debugger":"error"}}];`,
  );
  mkdirSync(join(dir, "src"));
  for (const file of ["a.js", "b.js", "c.js", "d.js"])
    writeFileSync(
      join(dir, "src", file),
      "/* eslint no-debugger: 1 */\ndebugger;\n",
    );
  writeFileSync(
    join(dir, "src", "legacy.min.js"),
    Buffer.from([0x76, 0x61, 0x72, 0x20, 0x78, 0x3d, 0x22, 0xe9, 0x22, 0x3b]),
  );
  const run = concurrency =>
    spawnSync(binary, ["-f", "json", "--concurrency", concurrency, "src"], {
      cwd: dir,
      env: process.env,
      encoding: "utf8",
    });
  const serial = run("off");
  const parallel = run("2");
  assert.equal(serial.status, 0, serial.stderr);
  assert.equal(parallel.status, 0, parallel.stderr);
  assert.equal(parallel.stdout, serial.stdout);
  const files = JSON.parse(parallel.stdout);
  assert.deepEqual(
    files.map(file => file.filePath),
    ["a.js", "b.js", "c.js", "d.js"].map(file => join(dir, "src", file)),
  );
  // The inline comment applied: warnings, not errors.
  for (const file of files) assert.equal(file.messages[0].severity, 1);
});

test("workerCount follows ESLint's heuristic", () => {
  assert.equal(workerCount(0, "auto", 8), 1);
  assert.equal(workerCount(1, "auto", 8), 1);
  assert.equal(workerCount(50, "auto", 8), 1);
  assert.equal(workerCount(51, "auto", 8), 2);
  assert.equal(workerCount(101, "auto", 8), 3);
  assert.equal(workerCount(500, "auto", 8), 4); // capped at cpus / 2
  assert.equal(workerCount(1000, "auto", 4), 2);
  assert.equal(workerCount(10, "off", 8), 1);
  assert.equal(workerCount(10, 3, 8), 3);
  assert.equal(workerCount(2, 5, 8), 2); // never more workers than files
});

test(
  "--concurrency produces identical diagnostics to off",
  { skip: skipNative },
  t => {
    const dir = mkdtempSync(join(tmpdir(), "lintrs-concurrency-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cache = temporaryDirectory("lintrs-cache-");
    t.after(() => rmSync(cache, { recursive: true, force: true }));
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    for (const entry of readdirSync(join(root, "node_modules"))) {
      if (entry.startsWith(".")) continue;
      try {
        symlinkSync(
          join(root, "node_modules", entry),
          join(dir, "node_modules", entry),
          "dir",
        );
      } catch {}
    }
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ type: "commonjs" }),
    );
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "es2022",
          module: "nodenext",
          skipLibCheck: true,
        },
        include: ["src/**/*.ts"],
      }),
    );
    mkdirSync(join(dir, "src"), { recursive: true });
    // Enough files that `auto` picks more than one worker, with types
    // flowing across file boundaries so slices need cross-file types.
    const count = 60;
    for (let i = 0; i < count; i += 1) {
      const next =
        i + 1 < count ? `import type { T${i + 1} } from "./f${i + 1}";\n` : "";
      const debug = i % 10 === 0 ? "debugger;\n" : "";
      writeFileSync(
        join(dir, "src", `f${i}.ts`),
        `${next}export type T${i} = ${i + 1 < count ? `T${i + 1} | ` : ""}string;
export const v${i}: T${i} = "x";
async function run${i}() { await v${i}; }
run${i}();
${debug}`,
      );
    }
    // Code-unit and locale order disagree here ("Zeta" < "alpha" by code
    // unit), so output order must not depend on --concurrency.
    for (const name of ["Zeta", "alpha"])
      writeFileSync(join(dir, "src", `${name}.ts`), "debugger;\n");
    writeFileSync(
      join(dir, "src", "ops.graphql"),
      `query GoodQuery { greeting }\nquery Bad { greeting }\n`,
    );
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      `import ts from 'typescript-eslint';
import graphql from '@graphql-eslint/eslint-plugin';
export default [
 { files: ['src/**/*.ts'], plugins: { '@typescript-eslint': ts.plugin },
   languageOptions: { parser: ts.parser, parserOptions: { projectService: true } },
   rules: { '@typescript-eslint/await-thenable': 'error', 'no-debugger': 'error' } },
 { files: ['src/**/*.graphql'], plugins: { '@graphql-eslint': graphql },
   languageOptions: { parser: graphql.parser, parserOptions: { schemaSdl: 'type Query { greeting: String }' } },
   rules: { '@graphql-eslint/require-operation-name-suffix': 'off' } },
];\n`,
    );

    const env = {
      ...process.env,
      LINTRS_TSRS_SDK: sdk,
      LINTRS_IN_PROCESS_BINDING: nativeBinding,
      LINTRS_TYPED_NATIVE: "1",
      LINTRS_CACHE_DIR: cache,
    };
    const run = args =>
      spawnSync(nativeBin, args, {
        cwd: dir,
        env,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });

    const off = run(["-f", "json", "src"]);
    assert.equal(off.status, 1, `${off.stderr}\n${off.stdout}`);
    const baseline = JSON.parse(off.stdout);
    assert.ok(baseline.length >= count);
    for (const value of ["2", "3", "auto"]) {
      const result = run(["-f", "json", "--concurrency", value, "src"]);
      assert.equal(result.status, 1, `concurrency ${value}: ${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stdout), baseline);
    }

    const quietOff = run(["-f", "json", "--quiet", "src"]);
    const quietParallel = run([
      "-f",
      "json",
      "--quiet",
      "--concurrency",
      "2",
      "src",
    ]);
    assert.equal(quietOff.status, quietParallel.status);
    assert.deepEqual(
      JSON.parse(quietParallel.stdout),
      JSON.parse(quietOff.stdout),
    );

    for (const value of ["0", "-1", "fast"]) {
      const invalid = run(["--concurrency", value, "src"]);
      assert.equal(invalid.status, 2, `value ${value}`);
      assert.match(invalid.stderr, /concurrency/iu);
    }
  },
);

test("work-stealing runs fail unless every file was claimed and linted", () => {
  const outcome = (claimed, count = claimed, extra = {}) => ({
    claimed,
    count,
    selectedCount: count,
    ...extra,
  });
  assert.equal(checkStolenOutcomes([outcome(3), outcome(2)], 5), 5);
  // A thread stopped early (abort flag set between batches): even with
  // matching counts, files nobody claimed were never linted.
  assert.throws(
    () =>
      checkStolenOutcomes([outcome(3), outcome(1, 1, { aborted: true })], 5),
    /stopped before linting every input file/u,
  );
  assert.throws(
    () => checkStolenOutcomes([outcome(3), outcome(1)], 5),
    /every input file exactly once/u,
  );
  assert.throws(
    () =>
      checkStolenOutcomes(
        [outcome(3), { claimed: 2, count: 1, selectedCount: 2 }],
        5,
      ),
    /every input file exactly once/u,
  );
});

test("project file counts follow each file's tsconfig project", t => {
  const dir = mkdtempSync(join(tmpdir(), "lintrs-project-counts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = [];
  for (const project of ["a", "b"]) {
    mkdirSync(join(dir, project, "nested"), { recursive: true });
    writeFileSync(join(dir, project, "tsconfig.json"), "{}");
    for (const name of ["one.ts", "nested/two.ts"])
      files.push(join(dir, project, name));
  }
  files.push(join(dir, "untyped.js"));
  const typed = {
    languageOptions: { parserOptions: { projectService: true } },
  };
  const configs = {
    getConfig: file => (file.endsWith(".js") ? { languageOptions: {} } : typed),
  };
  assert.deepEqual(Object.fromEntries(countProjectFiles(files, configs, dir)), {
    [join(dir, "a", "tsconfig.json")]: 2,
    [join(dir, "b", "tsconfig.json")]: 2,
  });
});

test(
  "--concurrency matches off across projects and untyped files",
  { skip: skipNative },
  t => {
    // Two tsconfig projects and untyped JavaScript: threads claim files of
    // every kind in size order, open both projects, and release each once
    // no thread has files of it left.
    const dir = mkdtempSync(join(tmpdir(), "lintrs-concurrency-projects-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cache = temporaryDirectory("lintrs-cache-");
    t.after(() => rmSync(cache, { recursive: true, force: true }));
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    for (const entry of readdirSync(join(root, "node_modules"))) {
      if (entry.startsWith(".")) continue;
      try {
        symlinkSync(
          join(root, "node_modules", entry),
          join(dir, "node_modules", entry),
          "dir",
        );
      } catch {}
    }
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ type: "commonjs" }),
    );
    for (const project of ["one", "two"]) {
      mkdirSync(join(dir, project), { recursive: true });
      writeFileSync(
        join(dir, project, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            target: "es2022",
            skipLibCheck: true,
          },
          include: ["*.ts"],
        }),
      );
      for (let i = 0; i < 12; i += 1)
        writeFileSync(
          join(dir, project, `f${i}.ts`),
          `export const v${i} = Promise.resolve(${i});\n` +
            `${"// padding\n".repeat(i * 3)}async function run() { await v${i}; }\nrun();\n`,
        );
    }
    mkdirSync(join(dir, "plain"), { recursive: true });
    for (let i = 0; i < 12; i += 1)
      writeFileSync(join(dir, "plain", `p${i}.js`), "debugger;\n");
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      `import ts from 'typescript-eslint';
export default [
 { files: ['**/*.ts'], plugins: { '@typescript-eslint': ts.plugin },
   languageOptions: { parser: ts.parser, parserOptions: { projectService: true } },
   rules: { '@typescript-eslint/no-floating-promises': 'error' } },
 { files: ['**/*.js'], rules: { 'no-debugger': 'error' } },
];\n`,
    );
    const env = {
      ...process.env,
      LINTRS_TSRS_SDK: sdk,
      LINTRS_IN_PROCESS_BINDING: nativeBinding,
      LINTRS_TYPED_NATIVE: "1",
      LINTRS_CACHE_DIR: cache,
    };
    const run = args =>
      spawnSync(nativeBin, args, {
        cwd: dir,
        env,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
    const off = run(["-f", "json", "one", "two", "plain"]);
    assert.equal(off.status, 1, `${off.stderr}\n${off.stdout}`);
    const baseline = JSON.parse(off.stdout);
    assert.equal(baseline.length, 36);
    for (const value of ["2", "3"]) {
      const result = run([
        "-f",
        "json",
        "--concurrency",
        value,
        "one",
        "two",
        "plain",
      ]);
      assert.equal(result.status, 1, `concurrency ${value}: ${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stdout), baseline);
    }
  },
);
