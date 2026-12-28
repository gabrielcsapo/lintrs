import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { binary } from "./test-support/fixture.mjs";

// The npm launcher runs the host in-process with the binding's `parseCli`,
// the binary's own clap definition. Parity: for every argument list, the
// binding must report the binary's help/usage output and exit code, or the
// same `runCli` options the binary's host would parse from the arguments it
// is started with.
const bindingPath = process.env.LINTRS_IN_PROCESS_BINDING;
const binding =
  bindingPath === undefined
    ? undefined
    : createRequire(import.meta.url)(bindingPath);

const CASES = [
  [],
  ["-c", "x.mjs"],
  ["-c=x.mjs"],
  ["-cx.mjs"],
  ["--config", "x.mjs"],
  ["--config=x.mjs"],
  ["--config="],
  ["--config", ""],
  ["-c", ""],
  ["-c="],
  ["-c"],
  ["--cache-dir="],
  ["--cache-dir", ""],
  ["--files-report="],
  ["--print-config="],
  ["-c", "-x"],
  ["-f", "json"],
  ["-f=json"],
  ["-fjson"],
  ["--format=json"],
  ["-f", "stylish"],
  ["-f", "./path/to/formatter.js"],
  ["-o", "report.json"],
  ["-o=report.json"],
  ["-oreport.json"],
  ["--output-file", "nested/report.txt"],
  ["--output-file=nested/report.txt"],
  ["--output-file="],
  ["--output-file", ""],
  ["-o", ""],
  ["-o"],
  ["--", "-c", "--quiet"],
  ["src", "--", "--weird", "-f"],
  ["--quiet", "--quiet"],
  ["-c", "a.mjs", "-c", "b.mjs"],
  ["-c", "a.mjs", "--config=b.mjs"],
  ["-f", "json", "--format", "unix"],
  ["--bogus"],
  ["--bogus=1"],
  ["-z"],
  ["--Quiet"],
  ["--quiet=true"],
  ["--concurrency"],
  ["--concurrency", "0"],
  ["--concurrency", "-1"],
  ["--concurrency=-1"],
  ["--concurrency", "abc"],
  ["--concurrency", ""],
  ["--concurrency", "1.5"],
  ["--concurrency", "01"],
  ["--concurrency", "4"],
  ["--concurrency=auto"],
  ["--concurrency", "off"],
  ["--concurrency", "+2"],
  ["--concurrency", "9007199254740992"],
  ["--max-concurrency", "2"],
  ["--max-concurrency=+3"],
  ["--max-concurrency", "9007199254740991"],
  ["--max-concurrency", "9007199254740992"],
  ["--max-concurrency", "0"],
  ["--max-concurrency", "-1"],
  ["--max-concurrency", "abc"],
  ["--max-concurrency="],
  ["--max-concurrency"],
  ["--max-concurrency", "2", "--max-concurrency", "3"],
  ["--concurrency", "auto", "--max-concurrency", "2", "src"],
  ["--print-config", "a.js", "--max-concurrency", "2"],
  ["a.js", "src"],
  [
    "--quiet",
    "a.js",
    "--require-native",
    "--files-report",
    "report.json",
    "b.js",
    "--no-config-lookup",
  ],
  ["--print-config", "a.js"],
  ["--print-config=a.js", "-c", "x.mjs", "--cache-dir", "cache"],
  ["--print-config", "a.js", "b.js"],
  ["b.js", "--print-config", "a.js"],
  ["--print-config", "a.js", "--", "b.js"],
  ["--print-config"],
  ["--warm-cache"],
  ["--warm-cache", "--cache-dir", "cache", "-c", "x.mjs"],
  ["--warm-cache", "--print-config", "a.js"],
  ["--warm-cache=1"],
  ["--fix"],
  ["--fix-dry-run"],
  ["--fix", "--fix-dry-run"],
  ["--fix", "--fix-type", "problem"],
  ["--fix-dry-run", "--fix-type", "problem,layout", "--fix-type", "directive"],
  ["--fix-type", "problem"],
  ["--fix", "--fix-type", "bogus"],
  ["--fix", "--fix-type", ""],
  ["--fix", "--fix-type", "problem,"],
  ["--print-config", "a.js", "--fix"],
  ["--print-config", "a.js", "--fix", "--fix-dry-run"],
  ["--print-config", "a.js", "--fix-type", "layout"],
  ["--warm-cache", "--fix"],
  ["--max-warnings", "0"],
  ["--max-warnings", "-1"],
  ["--max-warnings=+5"],
  ["--max-warnings", "abc"],
  ["--max-warnings", ""],
  ["--no-warn-ignored", "a.js"],
  ["--no-error-on-unmatched-pattern", "a.js"],
  ["--no-inline-config", "a.js"],
  [
    "--cache",
    "--cache-location",
    ".eslintcache",
    "--cache-strategy",
    "metadata",
    "a.js",
  ],
  ["--cache-strategy", "invalid"],
  // Worker modes reject what only one-shot runs take.
  ["--worker", "src"],
  ["--worker", "--print-config", "a.js"],
  ["--worker", "--warm-cache"],
  ["--worker", "--persistent_worker"],
  ["--persistent_worker", "--files-report", "report.json"],
  ["--worker", "--output-file", "report.json"],
  ["--persistent_worker", "-o", "report.json"],
  ["--worker-max-rss", "512"],
  ["--worker", "--worker-max-rss", "0"],
  // LSP mode rejects incompatible flags and positional paths.
  ["--lsp", "src"],
  ["--lsp", "--worker"],
  ["--lsp", "--persistent_worker"],
  ["--lsp", "--print-config", "a.js"],
  ["--lsp", "--warm-cache"],
  ["--lsp", "--files-report", "report.json"],
  ["--lsp", "--output-file", "report.json"],
  ["--lsp", "--worker-max-rss", "512"],
  ["--lsp", "--fix"],
  ["--lsp", "--fix-dry-run"],
  ["--help"],
  ["-h"],
  ["--version"],
  ["-V"],
];

// LINTRS_MAX_CONCURRENCY: the fallback for lint runs only, after the flag.
const ENV_CASES = [
  [[], "4"],
  [[], "+4"],
  [[], ""],
  [[], "0"],
  [[], "abc"],
  [["--concurrency", "auto"], "-1"],
  [["--max-concurrency", "2"], "abc"],
  [["--max-concurrency", "2"], "8"],
  [["--print-config", "a.js"], "abc"],
  [["--warm-cache"], "abc"],
  [["--bogus"], "abc"],
].map(([argv, max]) => ({ argv, env: { LINTRS_MAX_CONCURRENCY: max } }));

// Options each mode hands the host; the binary starts it with only these.
const MODE_OPTIONS = {
  lint: [
    "config",
    "quiet",
    "maxWarnings",
    "requireNative",
    "noWarnIgnored",
    "noErrorOnUnmatchedPattern",
    "noInlineConfig",
    "fix",
    "fixDryRun",
    "fixType",
    "filesReport",
    "format",
    "outputFile",
    "concurrency",
    "maxConcurrency",
    "printConfig",
    "warmCache",
    "cacheDir",
    "paths",
  ],
  printConfig: ["config", "printConfig", "cacheDir"],
  warmCache: ["config", "warmCache", "cacheDir"],
};

// The host parses argument strings; the binding sends numbers.
function pick(options, keys) {
  return Object.fromEntries(
    keys
      .filter(key => options[key] !== undefined)
      .map(key => [key, String(options[key])]),
  );
}

test(
  "parseCli matches the lintrs binary's argument handling",
  { skip: binding === undefined && "LINTRS_IN_PROCESS_BINDING is unset" },
  async t => {
    // A stand-in host that prints the options the real host would parse.
    const dir = mkdtempSync(join(tmpdir(), "lintrs-cli-parse-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cli = pathToFileURL(join(import.meta.dirname, "cli.mjs")).href;
    writeFileSync(
      join(dir, "cli.mjs"),
      `import { hostOptions } from ${JSON.stringify(cli)};
process.stdout.write(JSON.stringify(hostOptions(process.argv.slice(2))));
`,
    );

    const cases = [
      ...CASES.map(argv => ({
        argv,
        env: { LINTRS_MAX_CONCURRENCY: undefined },
      })),
      ...ENV_CASES,
    ];
    const saved = process.env.LINTRS_MAX_CONCURRENCY;
    t.after(() => {
      if (saved === undefined) delete process.env.LINTRS_MAX_CONCURRENCY;
      else process.env.LINTRS_MAX_CONCURRENCY = saved;
    });
    for (const { argv, env } of cases) {
      await t.test(JSON.stringify({ argv, ...env }), () => {
        // parseCli reads this process's environment.
        const max = env.LINTRS_MAX_CONCURRENCY;
        if (max === undefined) delete process.env.LINTRS_MAX_CONCURRENCY;
        else process.env.LINTRS_MAX_CONCURRENCY = max;
        const parsed = JSON.parse(binding.parseCli(JSON.stringify(argv)));
        const actual = spawnSync(binary, argv, {
          cwd: dir,
          env: { ...process.env, ...env, LINTRS_HOST_DIR: dir },
          encoding: "utf8",
        });
        if (parsed.mode === "exit") {
          assert.equal(actual.status, parsed.exitCode, actual.stderr);
          assert.equal(actual[parsed.stream], parsed.message);
          assert.equal(
            actual[parsed.stream === "stdout" ? "stderr" : "stdout"],
            "",
          );
          return;
        }
        const keys = MODE_OPTIONS[parsed.mode];
        assert.ok(keys !== undefined, `unexpected mode ${parsed.mode}`);
        assert.equal(actual.status, 0, actual.stderr);
        assert.deepEqual(
          pick(parsed.options, keys),
          pick(JSON.parse(actual.stdout), keys),
        );
      });
    }
  },
);

test(
  "parseCli hands helper modes to the binary",
  { skip: binding === undefined && "LINTRS_IN_PROCESS_BINDING is unset" },
  () => {
    for (const argv of [
      ["--api"],
      ["--inline-comments"],
      ["--directive-rule-ids"],
      ["--parse-graphql"],
      ["--finalize-host"],
      ["src", "--api"],
    ])
      assert.deepEqual(JSON.parse(binding.parseCli(JSON.stringify(argv))), {
        mode: "delegate",
      });
  },
);

test(
  "parseCli hands worker modes to the binary, which starts the host with the startup flags",
  { skip: binding === undefined && "LINTRS_IN_PROCESS_BINDING is unset" },
  async t => {
    const dir = mkdtempSync(join(tmpdir(), "lintrs-cli-parse-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cli = pathToFileURL(join(import.meta.dirname, "cli.mjs")).href;
    writeFileSync(
      join(dir, "cli.mjs"),
      `import { hostOptions } from ${JSON.stringify(cli)};
process.stdout.write(JSON.stringify(hostOptions(process.argv.slice(2))));
`,
    );
    for (const [argv, expected] of [
      [["--worker"], { worker: true, persistentWorker: false }],
      [
        ["--persistent_worker", "--quiet", "-f", "json", "-c", "x.mjs"],
        {
          worker: false,
          persistentWorker: true,
          quiet: true,
          format: "json",
          config: "x.mjs",
        },
      ],
      [
        [
          "--persistent-worker",
          "--worker-max-rss",
          "512",
          "--concurrency",
          "2",
          "--max-concurrency",
          "3",
        ],
        {
          persistentWorker: true,
          workerMaxRss: "512",
          concurrency: "2",
          maxConcurrency: "3",
        },
      ],
      [["--lsp"], { lsp: true, worker: false, persistentWorker: false }],
      [
        ["--lsp", "-c", "custom.mjs", "--quiet", "--require-native"],
        {
          lsp: true,
          config: "custom.mjs",
          quiet: true,
          requireNative: true,
        },
      ],
    ]) {
      await t.test(JSON.stringify(argv), () => {
        assert.deepEqual(JSON.parse(binding.parseCli(JSON.stringify(argv))), {
          mode: "delegate",
        });
        const actual = spawnSync(binary, argv, {
          cwd: dir,
          env: {
            ...process.env,
            LINTRS_MAX_CONCURRENCY: "",
            LINTRS_HOST_DIR: dir,
          },
          input: "",
          encoding: "utf8",
        });
        assert.equal(actual.status, 0, actual.stderr);
        // The host's stdout is the binary's stderr: stdout is the protocol's.
        assert.equal(actual.stdout, "");
        const options = JSON.parse(actual.stderr);
        for (const [key, value] of Object.entries(expected))
          assert.equal(options[key], value, key);
      });
    }
  },
);

test(
  "@flagfile response files expand in both parseCli and CLI execution while preserving @@ and @scope values",
  { skip: binding === undefined && "LINTRS_IN_PROCESS_BINDING is unset" },
  t => {
    const dir = mkdtempSync(join(import.meta.dirname, ".fixture-flagfile-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
    writeFileSync(
      join(dir, "eslint.config.mjs"),
      'export default [{ files: ["**/*.js"], rules: { "no-debugger": "error" } }];\n',
    );
    writeFileSync(join(dir, "bad.js"), "debugger;\n");
    writeFileSync(
      join(dir, "lint.args"),
      "--quiet\n-f\njson\n--config=eslint.config.mjs\nbad.js\n",
    );

    const parsed = JSON.parse(
      binding.parseCli(
        JSON.stringify([`@${join(dir, "lint.args")}`, "@@literal.js"]),
      ),
    );
    assert.equal(parsed.mode, "lint");
    assert.equal(parsed.options.quiet, true);
    assert.equal(parsed.options.format, "json");
    assert.deepEqual(parsed.options.paths, ["bad.js", "@literal.js"]);

    // `-f @scope/formatter` treats `@scope/formatter` as `-f`'s value, not a flagfile.
    const scopedFmt = JSON.parse(
      binding.parseCli(JSON.stringify(["-f", "@scope/formatter", "bad.js"])),
    );
    assert.equal(scopedFmt.options.format, "@scope/formatter");

    const run = spawnSync(binary, ["@lint.args"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(run.status, 1, run.stderr);
    const results = JSON.parse(run.stdout);
    assert.equal(results.length, 1);
    assert.equal(results[0].errorCount, 1);
    assert.equal(results[0].messages[0].ruleId, "no-debugger");
  },
);

test("large @flagfile path lists (> 64 KiB) spill through --paths-file without E2BIG and normalize process.argv", t => {
  const dir = mkdtempSync(join(import.meta.dirname, ".fixture-paths-file-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  const longDir = join(
    dir,
    "packages",
    "nested-component-library-with-a-very-long-directory-name",
    "src",
  );
  spawnSync("mkdir", ["-p", longDir]);
  const targetA = join(longDir, "first-module-entry-point.js");
  const targetB = join(longDir, "second-module-entry-point.js");
  writeFileSync(targetA, "debugger;\n");
  writeFileSync(targetB, "export const ok = 1;\n");
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `if (process.argv.some(arg => arg.startsWith("--paths-file"))) {
  throw new Error("--paths-file leaked into process.argv");
}
if (!process.argv.includes(${JSON.stringify(targetA)})) {
  throw new Error("positional paths missing from process.argv");
}
export default [{ files: ["**/*.js"], rules: { "no-debugger": "error" } }];
`,
  );
  const repeatedPaths = [];
  let totalBytes = 0;
  while (totalBytes < 80 * 1024) {
    const pick = repeatedPaths.length % 2 === 0 ? targetA : targetB;
    repeatedPaths.push(pick);
    totalBytes += pick.length + 1;
  }
  writeFileSync(
    join(dir, "many.args"),
    ["-f", "json", "--concurrency", "off", ...repeatedPaths].join("\n") + "\n",
  );
  const run = spawnSync(binary, ["@many.args"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(run.status, 1, run.stderr);
  const results = JSON.parse(run.stdout);
  assert.equal(results.length, 2);
  const errors = results.reduce((sum, r) => sum + r.errorCount, 0);
  assert.equal(errors, 1);
});

test("a path list past the argument spread limit lints, and its temporary file is deleted", t => {
  const dir = mkdtempSync(join(import.meta.dirname, ".fixture-paths-file-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const temp = join(dir, "tmp");
  mkdirSync(temp);
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  // The config loads after the list is read, so the file is already gone.
  writeFileSync(
    join(dir, "eslint.config.mjs"),
    `import { readdirSync } from "node:fs";
const left = readdirSync(${JSON.stringify(temp)}).filter(name => name.startsWith("lintrs-paths-"));
if (left.length > 0) throw new Error("left behind: " + left);
export default [{ files: ["**/*.js"], rules: { "no-debugger": "error" } }];
`,
  );
  writeFileSync(join(dir, "a.js"), "debugger;\n");
  writeFileSync(
    join(dir, "many.args"),
    "-f\njson\n" + "a.js\n".repeat(150_000),
  );
  const run = spawnSync(binary, ["@many.args"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, TMPDIR: temp },
  });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(JSON.parse(run.stdout)[0].errorCount, 1);
});
